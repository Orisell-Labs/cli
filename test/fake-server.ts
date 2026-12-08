/**
 * A small stand-in for the Orisell server, for tests only. It follows the published formats of
 * /api/cli/v1. It has no template engine: a template containing "BROKEN" does not "load", and one
 * containing "TITEL" gets a warning.
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { strToU8, unzipSync, zipSync } from 'fflate';

export const FAKE_TOKEN = 'orisell_cli_abcd1234_SECRETsecretSECRETsecretSECRETsecretSECRET1';
export const FAKE_DEVICE_CODE = 'device-code-that-must-never-be-printed';

export interface Recorded {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  json?: any;
  meta?: { base_revision: number; delete: string[]; files: Array<{ part: string; path: string }> };
  files?: Map<string, Buffer>;
  zip?: Map<string, Buffer>;
  partNames?: string[];
}

export type Fault =
  | { status: number; code: string; message?: string; headers?: Record<string, string>; details?: unknown }
  | 'drop';

export interface DevTheme {
  key: string;
  revision: number;
  servedRevision: number;
  loadError: Record<string, unknown> | null;
  working: Map<string, Buffer>;
  served: Map<string, Buffer>;
}

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export function starterZip(prefix = ''): Uint8Array {
  const files: Record<string, string> = {
    'theme.json': '{"name":"Starter","version":"1.0.0"}',
    'layouts/base.ori': '<html>{! content !}</html>',
    'sections/hero.ori': '<h1>Hello</h1>',
    'templates/home.json': '{"sections":[]}',
    'assets/theme.css': 'body { margin: 0; }',
    'locales/en.json': '{}',
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [prefix + name, strToU8(text)])));
}

export class FakeServer {
  requests: Recorded[] = [];
  themes = new Map<string, DevTheme>();
  stores = [{ slug: 'blue-lamp-test', name: 'Blue Lamp' }];
  tokens = new Set([FAKE_TOKEN]);
  /** Answers for /login/token, used in order; when empty the token is issued. */
  loginSteps: Fault[] = [];
  /** Faults by "METHOD /path" below /api/cli/v1, used once each in order. */
  faults = new Map<string, Fault[]>();
  starter: Uint8Array = starterZip();
  verificationUrl: string | undefined;
  previewUrl: string | undefined;
  /** When true the server is "down": every connection is cut. */
  down = false;

  #server: Server;
  #streams = new Set<ServerResponse>();
  url = '';

  constructor() {
    this.#server = createServer((req, res) => {
      this.#handle(req, res).catch((error) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'INTERNAL', message: String(error) } }));
      });
    });
  }

  async listen(): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async close(): Promise<void> {
    for (const stream of this.#streams) stream.destroy();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  get openStreams(): number {
    return this.#streams.size;
  }

  emit(event: string, data: unknown): void {
    for (const stream of this.#streams) stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  dropStreams(): void {
    for (const stream of this.#streams) stream.destroy();
    this.#streams.clear();
  }

  fail(route: string, ...faults: Fault[]): void {
    this.faults.set(route, [...(this.faults.get(route) ?? []), ...faults]);
  }

  count(route: string): number {
    return this.requests.filter((r) => `${r.method} ${r.path}` === route).length;
  }

  theme(store = 'blue-lamp-test'): DevTheme | undefined {
    return this.themes.get(store);
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    if (this.down) {
      req.socket.destroy();
      return;
    }
    const url = new URL(req.url ?? '/', this.url);
    const path = url.pathname.replace(/^\/api\/cli\/v1/, '');
    const record: Recorded = { method: req.method ?? 'GET', path, headers: req.headers };
    const type = req.headers['content-type'] ?? '';
    if (type.startsWith('application/json') && body.length) record.json = JSON.parse(body.toString('utf8'));
    if (type.startsWith('multipart/form-data')) {
      const form = await new Response(body, { headers: { 'content-type': type } }).formData();
      const names: string[] = [];
      form.forEach((_value, key) => names.push(key));
      record.partNames = names;
      const meta = form.get('meta');
      if (typeof meta === 'string') {
        record.meta = JSON.parse(meta);
        record.files = new Map();
        for (const file of record.meta!.files) {
          const part = form.get(file.part) as unknown as Blob;
          record.files.set(file.path, Buffer.from(await part.arrayBuffer()));
        }
      }
      const upload = form.get('file');
      if (upload && typeof upload !== 'string') {
        const entries = unzipSync(new Uint8Array(await (upload as Blob).arrayBuffer()));
        record.zip = new Map(Object.entries(entries).map(([name, data]) => [name, Buffer.from(data)]));
      }
    }
    this.requests.push(record);

    const send = (status: number, value?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const problem = (fault: Exclude<Fault, 'drop'>) =>
      send(
        fault.status,
        { error: { code: fault.code, message: fault.message ?? fault.code, ...(fault.details ? { details: fault.details } : {}) } },
        fault.headers,
      );

    const fault = this.faults.get(`${record.method} ${path}`)?.shift();
    if (fault === 'drop') {
      req.socket.destroy();
      return;
    }
    if (fault) return problem(fault);

    // Like the real server: unknown JSON fields are refused.
    const allowedFields: Record<string, string[]> = {
      '/login/start': ['client_name', 'os', 'cli_version'],
      '/login/token': ['device_code'],
    };
    if (allowedFields[path] && Object.keys(record.json ?? {}).some((key) => !allowedFields[path]!.includes(key))) {
      return problem({ status: 400, code: 'INVALID_JSON' });
    }

    if (path === '/login/start' && record.method === 'POST') {
      return send(200, {
        device_code: FAKE_DEVICE_CODE,
        user_code: 'WDJF-MKTR',
        verification_url: this.verificationUrl ?? `${this.url}/developers/cli/approve`,
        interval: 1,
        expires_in: 600,
      });
    }
    if (path === '/login/token' && record.method === 'POST') {
      if (record.json?.device_code !== FAKE_DEVICE_CODE) return problem({ status: 400, code: 'EXPIRED' });
      const step = this.loginSteps.shift();
      if (step === 'drop') {
        req.socket.destroy();
        return;
      }
      if (step) return problem(step);
      return send(200, {
        token: FAKE_TOKEN,
        expires_at: '2027-03-08T10:00:00Z',
        idle_expires_at: '2027-01-07T10:00:00Z',
        scopes: ['themes:dev'],
        computer_name: 'TEST-PC',
        account: { id: 'u1', name: 'Dev', email: 'dev@example.com' },
      });
    }

    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token || !this.tokens.has(token)) return problem({ status: 401, code: 'UNAUTHENTICATED' });
    if (path === '/me') {
      return send(200, {
        account: { id: 'u1', name: 'Dev', email: 'dev@example.com' },
        token: { computer_name: 'TEST-PC', scopes: ['themes:dev'], expires_at: '2027-03-08T10:00:00Z' },
        min_cli_version: '0.1.0',
      });
    }
    if (path === '/logout') {
      this.tokens.delete(token);
      res.writeHead(204).end();
      return;
    }
    if (path === '/stores') return send(200, { stores: this.stores });
    if (path === '/starter') {
      res.writeHead(200, { 'content-type': 'application/zip' });
      res.end(Buffer.from(this.starter));
      return;
    }

    const match = /^\/stores\/([^/]+)\/dev-theme(\/changes|\/events)?$/.exec(path);
    if (!match) return problem({ status: 404, code: 'NOT_FOUND' });
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(req.headers['x-orisell-machine'] ?? ''))) {
      return problem({ status: 400, code: 'MACHINE_REQUIRED' });
    }
    const store = decodeURIComponent(match[1]!);
    if (!this.stores.some((s) => s.slug === store)) return problem({ status: 404, code: 'NOT_FOUND' });
    const missing = () => problem({ status: 404, code: 'DEV_THEME_NOT_FOUND' });
    const theme = this.themes.get(store);
    const preview = () => this.previewUrl ?? `${this.url}/s/${store}/?dev=development-test`;

    if (match[2] === '/events') {
      if (!theme) return missing();
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      const ready = { theme: { key: theme.key }, preview_url: preview(), ...this.#view(theme) };
      res.write(`retry: 3000\n\nevent: ready\ndata: ${JSON.stringify(ready)}\n\n: ping\n\n`);
      this.#streams.add(res);
      res.on('close', () => this.#streams.delete(res));
      return;
    }

    if (match[2] === '/changes') {
      if (record.partNames?.[0] !== 'meta') return problem({ status: 400, code: 'INVALID' });
      if (!theme) return missing();
      const count = record.meta!.files.length + record.meta!.delete.length;
      if (count < 1 || count > 200) return problem({ status: 400, code: 'INVALID' });
      if (record.meta!.base_revision !== theme.revision) {
        return problem({ status: 409, code: 'REVISION_CONFLICT', details: { revision: theme.revision } });
      }
      for (const name of record.meta!.delete) theme.working.delete(name);
      for (const [name, data] of record.files!) theme.working.set(name, data);
      const result = this.#load(theme);
      this.emit('state', this.#view(theme));
      return send(200, { theme: { key: theme.key, name: 'Development (TEST-PC)' }, ...result, preview_url: preview() });
    }

    if (record.method === 'GET') {
      if (!theme) return missing();
      return send(200, {
        theme: { key: theme.key, name: 'Development (TEST-PC)' },
        revision: theme.revision,
        served_revision: theme.servedRevision,
        applied: theme.servedRevision === theme.revision,
        error: theme.loadError,
        preview_url: preview(),
        files: Object.fromEntries([...theme.working].map(([name, data]) => [name, hash(data)])),
      });
    }
    if (record.method === 'PUT') {
      if (record.partNames?.join() !== 'file') return problem({ status: 400, code: 'INVALID' });
      const next: DevTheme = theme ?? {
        key: 'development-test',
        revision: 0,
        servedRevision: 0,
        loadError: null,
        working: new Map(),
        served: new Map(),
      };
      next.working = new Map(record.zip);
      this.themes.set(store, next);
      return send(theme ? 200 : 201, {
        ...this.#load(next),
        created: !theme,
        theme: { key: next.key, name: 'Development (TEST-PC)' },
        preview_url: preview(),
      });
    }
    if (record.method === 'DELETE') {
      if (!theme) return missing();
      this.themes.delete(store);
      res.writeHead(204).end();
      return;
    }
    return problem({ status: 405, code: 'INVALID' });
  }

  #view(theme: DevTheme) {
    return {
      revision: theme.revision,
      served_revision: theme.servedRevision,
      ok: theme.servedRevision === theme.revision,
      error: theme.loadError,
    };
  }

  #load(theme: DevTheme) {
    const problems: Array<Record<string, unknown>> = [];
    let loads = true;
    for (const [name, data] of theme.working) {
      if (!/\.(ori|html)$/.test(name)) continue;
      const text = data.toString('utf8');
      if (text.includes('BROKEN')) {
        loads = false;
        problems.unshift({ severity: 'error', file: name, line: 12, col: 1, rule: 'LOAD', message: '"if" is never closed' });
      }
      if (text.includes('TITEL')) {
        problems.push({ severity: 'warn', file: name, line: 3, rule: 'unknown', message: 'unknown variable "titel"' });
      }
    }
    // Every accepted change raises the revision; the served one only follows when the theme loads.
    theme.revision += 1;
    theme.loadError = loads ? null : problems[0]!;
    if (loads) {
      theme.served = new Map(theme.working);
      theme.servedRevision = theme.revision;
    }
    return { revision: theme.revision, served_revision: theme.servedRevision, applied: loads, problems };
  }
}
