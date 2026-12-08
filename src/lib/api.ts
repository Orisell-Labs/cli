import { ApiError, CliError, NetworkError } from './errors.js';
import { version } from './version.js';

/**
 * The only place that talks to the network, and only to the configured server, under /api/cli/v1.
 * Redirects are never followed, so the token cannot be forwarded to another address.
 */

export const API_PREFIX = '/api/cli/v1';

const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_STARTER_BYTES = 16 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;

export interface LoginStart {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  interval: number;
  expiresIn: number;
}

export interface LoginToken {
  token: string;
  expiresAt?: string;
  account?: string;
}

export interface Me {
  account?: string;
  expiresAt?: string;
  minCliVersion?: string;
}

export interface Store {
  slug: string;
  name: string;
}

export interface Problem {
  severity: 'error' | 'warning' | 'info';
  file?: string;
  line?: number;
  col?: number;
  rule?: string;
  message: string;
  fix?: string;
}

export interface SyncResult {
  themeKey?: string;
  themeName?: string;
  revision: number;
  previewUrl?: string;
  /** False when the theme does not load: the preview keeps the last version that worked. */
  applied: boolean;
  /** The last revision that loaded and that the preview shows; 0 when it never loaded. */
  servedRevision?: number;
  problems: Problem[];
}

export interface DevTheme {
  themeKey?: string;
  themeName?: string;
  revision: number;
  previewUrl?: string;
  /** Path to lower-case hex SHA-256 of every file in the server's working copy. */
  files: Map<string, string>;
  /** False when the files on the server do not load. */
  applied: boolean;
  servedRevision?: number;
  /** Why they do not load. */
  loadError?: Problem;
}

export interface ChangedFile {
  path: string;
  data: Uint8Array;
}

export interface ApiOptions {
  server: string;
  token?: string;
  machineId: string;
  fetch?: typeof fetch;
}

interface RequestOptions {
  json?: unknown;
  form?: FormData;
  auth?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  accept?: string;
}

type Json = Record<string, unknown>;

// Files are never in shared memory; this only narrows the type for Blob.
const blobPart = (data: Uint8Array) => data as Uint8Array<ArrayBuffer>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
const whole = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : undefined;

function accountName(value: unknown): string | undefined {
  if (typeof value === 'string') return text(value);
  if (isObject(value)) return text(value['email']) ?? text(value['name']);
  return undefined;
}

export function parseProblems(value: unknown, fallbackSeverity: Problem['severity'] = 'warning'): Problem[] {
  if (!Array.isArray(value)) return [];
  const problems: Problem[] = [];
  for (const item of value.slice(0, 500)) {
    if (!isObject(item)) continue;
    const message = text(item['message']);
    if (!message) continue;
    // The theme checker calls its middle level "warn".
    const severity = item['severity'] === 'warn' ? 'warning' : item['severity'];
    problems.push({
      severity: severity === 'error' || severity === 'warning' || severity === 'info' ? severity : fallbackSeverity,
      message,
      ...(text(item['file']) ? { file: text(item['file'])! } : {}),
      ...(whole(item['line']) ? { line: whole(item['line'])! } : {}),
      ...(whole(item['col']) ? { col: whole(item['col'])! } : {}),
      ...(text(item['rule']) ? { rule: text(item['rule'])! } : {}),
      ...(text(item['fix']) ? { fix: text(item['fix'])! } : {}),
    });
  }
  return problems;
}

function themeFields(body: Json): { themeKey?: string; themeName?: string; revision: number; previewUrl?: string } {
  const theme = body['theme'];
  const themeKey = typeof theme === 'string' ? text(theme) : isObject(theme) ? text(theme['key']) : undefined;
  const themeName = isObject(theme) ? text(theme['name']) : undefined;
  const revision = whole(body['revision']);
  if (revision === undefined) throw unexpected('the answer has no revision number');
  const previewUrl = text(body['preview_url']);
  return {
    revision,
    ...(themeKey ? { themeKey } : {}),
    ...(themeName ? { themeName } : {}),
    ...(previewUrl ? { previewUrl } : {}),
  };
}

function unexpected(detail: string): CliError {
  return new CliError(`The server sent an answer this version does not understand (${detail}).`, {
    hint: 'Update the tool with: npm install -g @orisell/cli@latest',
  });
}

function parseSync(body: Json): SyncResult {
  const applied = body['applied'] !== false;
  const served = whole(body['served_revision']);
  return {
    ...themeFields(body),
    applied,
    problems: parseProblems(body['problems'], applied ? 'warning' : 'error'),
    ...(served !== undefined ? { servedRevision: served } : {}),
  };
}

function retryAfter(headers: Headers): number | undefined {
  const value = headers.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(seconds, 600));
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, Math.min(Math.ceil((date - Date.now()) / 1000), 600));
}

async function readLimited(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel().catch(() => {});
      throw new CliError('The server sent far more data than expected. Stopped.');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** A short reason for a failed connection, without internal details. */
function networkReason(error: unknown): string {
  const cause = (error as { cause?: { code?: string } }).cause;
  if ((error as Error).name === 'TimeoutError') return 'the server did not answer in time';
  switch (cause?.code) {
    case 'ECONNREFUSED':
      return 'the connection was refused';
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'the server name could not be found';
    case 'ECONNRESET':
    case 'UND_ERR_SOCKET':
      return 'the connection was closed';
    case 'CERT_HAS_EXPIRED':
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return 'the server certificate is not trusted';
    default:
      return cause?.code ? `network error ${cause.code}` : 'network error';
  }
}

export class ApiClient {
  readonly server: string;
  readonly #token: string | undefined;
  readonly #machineId: string;
  readonly #fetch: typeof fetch;

  constructor(options: ApiOptions) {
    this.server = options.server;
    this.#token = options.token;
    this.#machineId = options.machineId;
    this.#fetch = options.fetch ?? fetch;
  }

  async loginStart(client: { name: string; os: string }, signal?: AbortSignal): Promise<LoginStart> {
    const body = await this.#json('POST', '/login/start', {
      json: { client_name: client.name, os: client.os, cli_version: version() },
      auth: false,
      ...(signal ? { signal } : {}),
    });
    const deviceCode = text(body['device_code']);
    const userCode = text(body['user_code']);
    const verificationUrl = text(body['verification_url']);
    if (!deviceCode || !userCode || !verificationUrl) throw unexpected('the sign-in answer is incomplete');
    return {
      deviceCode,
      userCode,
      verificationUrl,
      interval: Math.min(Math.max(whole(body['interval']) ?? 3, 1), 60),
      expiresIn: Math.min(Math.max(whole(body['expires_in']) ?? 600, 30), 3600),
    };
  }

  async loginToken(deviceCode: string, signal?: AbortSignal): Promise<LoginToken> {
    const body = await this.#json('POST', '/login/token', {
      json: { device_code: deviceCode },
      auth: false,
      ...(signal ? { signal } : {}),
    });
    const token = text(body['token']);
    if (!token) {
      // Some servers report a waiting state with a 2xx status; treat it like the error form.
      const code = text(body['status']) ?? text(body['code']);
      if (code) throw new ApiError(400, code.toUpperCase(), code);
      throw unexpected('no token');
    }
    const account = accountName(body['account']);
    const expiresAt = text(body['expires_at']);
    return { token, ...(account ? { account } : {}), ...(expiresAt ? { expiresAt } : {}) };
  }

  async me(signal?: AbortSignal): Promise<Me> {
    const body = await this.#json('GET', '/me', signal ? { signal } : {});
    const account = accountName(body['account']) ?? accountName(body['email']);
    const token = isObject(body['token']) ? body['token'] : undefined;
    const expiresAt = text(body['expires_at']) ?? text(token?.['expires_at']);
    const minCliVersion = text(body['min_cli_version']) ?? text(body['lowest_cli_version']);
    return {
      ...(account ? { account } : {}),
      ...(expiresAt ? { expiresAt } : {}),
      ...(minCliVersion ? { minCliVersion } : {}),
    };
  }

  async logout(): Promise<void> {
    await this.#send('POST', '/logout', {});
  }

  async stores(signal?: AbortSignal): Promise<Store[]> {
    const body = await this.#json('GET', '/stores', signal ? { signal } : {});
    const list = body['stores'];
    if (!Array.isArray(list)) throw unexpected('no list of stores');
    return list.filter(isObject).flatMap((item) => {
      const slug = text(item['slug']);
      return slug ? [{ slug, name: text(item['name']) ?? slug }] : [];
    });
  }

  async starter(): Promise<Uint8Array> {
    const response = await this.#send('GET', '/starter', { accept: 'application/zip', timeoutMs: UPLOAD_TIMEOUT_MS });
    try {
      return await readLimited(response, MAX_STARTER_BYTES);
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new NetworkError('The download was interrupted.');
    }
  }

  /** The development theme of this computer on a store, or undefined when there is none yet. */
  async devTheme(store: string, signal?: AbortSignal): Promise<DevTheme | undefined> {
    let body: Json;
    try {
      body = await this.#json('GET', this.#devPath(store), signal ? { signal } : {});
    } catch (error) {
      // Any other 404 is about the store, not about the development theme.
      if (error instanceof ApiError && error.code === 'DEV_THEME_NOT_FOUND') return undefined;
      throw error;
    }
    const files = new Map<string, string>();
    const listed = body['files'];
    if (isObject(listed)) {
      for (const [name, hash] of Object.entries(listed)) {
        if (typeof hash === 'string') files.set(name, hash.toLowerCase().replace(/^sha256[:-]/, ''));
      }
    }
    const [loadError] = parseProblems(body['error'] ? [body['error']] : [], 'error');
    const served = whole(body['served_revision']);
    return {
      ...themeFields(body),
      files,
      applied: body['applied'] !== false,
      ...(served !== undefined ? { servedRevision: served } : {}),
      ...(loadError ? { loadError } : {}),
    };
  }

  /** Creates the development theme, or replaces everything in it, from a ZIP. */
  async replaceDevTheme(store: string, zip: Uint8Array, signal?: AbortSignal): Promise<SyncResult> {
    const form = new FormData();
    form.append('file', new Blob([blobPart(zip)], { type: 'application/zip' }), 'theme.zip');
    return parseSync(
      await this.#json('PUT', this.#devPath(store), {
        form,
        timeoutMs: UPLOAD_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      }),
    );
  }

  /** One batch of changed and deleted files, applied together. */
  async sendChanges(
    store: string,
    baseRevision: number,
    files: ChangedFile[],
    deleted: string[],
    signal?: AbortSignal,
  ): Promise<SyncResult> {
    const form = new FormData();
    const meta = {
      base_revision: baseRevision,
      delete: deleted,
      files: files.map((file, i) => ({ part: `f${i}`, path: file.path })),
    };
    form.append('meta', JSON.stringify(meta));
    files.forEach((file, i) => {
      form.append(`f${i}`, new Blob([blobPart(file.data)], { type: 'application/octet-stream' }), `f${i}`);
    });
    return parseSync(
      await this.#json('POST', `${this.#devPath(store)}/changes`, {
        form,
        timeoutMs: UPLOAD_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      }),
    );
  }

  /** The long-lived event stream. The caller reads the body and aborts with the signal. */
  async openEvents(store: string, signal: AbortSignal): Promise<Response> {
    return this.#send('GET', `${this.#devPath(store)}/events`, {
      accept: 'text/event-stream',
      timeoutMs: 0,
      signal,
    });
  }

  #devPath(store: string): string {
    return `/stores/${encodeURIComponent(store)}/dev-theme`;
  }

  async #json(method: string, path: string, options: RequestOptions): Promise<Json> {
    const response = await this.#send(method, path, options);
    let raw: Uint8Array;
    try {
      raw = await readLimited(response, MAX_JSON_BYTES);
    } catch (error) {
      if (error instanceof CliError) throw error;
      throw new NetworkError('The connection broke while reading the answer.');
    }
    if (raw.byteLength === 0) return {};
    try {
      const value: unknown = JSON.parse(Buffer.from(raw).toString('utf8'));
      if (isObject(value)) return value;
    } catch {
      // handled below
    }
    throw unexpected('it is not JSON');
  }

  async #send(method: string, path: string, options: RequestOptions): Promise<Response> {
    const headers: Record<string, string> = {
      'user-agent': `orisell-cli/${version()} (node ${process.versions.node}; ${process.platform})`,
      'x-orisell-cli-version': version(),
      'x-orisell-machine': this.#machineId,
      accept: options.accept ?? 'application/json',
    };
    if (options.auth !== false) {
      if (!this.#token) throw new CliError('You are not signed in.', { hint: 'Run: orisell login' });
      headers['authorization'] = `Bearer ${this.#token}`;
    }
    let body: BodyInit | undefined;
    if (options.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.json);
    } else if (options.form) {
      body = options.form;
    }

    const signals: AbortSignal[] = [];
    if (options.signal) signals.push(options.signal);
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (timeoutMs > 0) signals.push(AbortSignal.timeout(timeoutMs));

    let response: Response;
    try {
      response = await this.#fetch(`${this.server}${API_PREFIX}${path}`, {
        method,
        headers,
        redirect: 'manual',
        ...(body !== undefined ? { body } : {}),
        ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new NetworkError(`Cannot reach ${this.server}: ${networkReason(error)}.`);
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new CliError(`${this.server} answered with a redirect, which the tool does not follow.`, {
        hint: 'Check the server address.',
      });
    }
    if (response.ok) return response;
    throw await this.#error(response);
  }

  async #error(response: Response): Promise<ApiError> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(await readLimited(response, 1024 * 1024)).toString('utf8'));
    } catch {
      parsed = undefined;
    }
    const outer = isObject(parsed) ? parsed : {};
    const inner = isObject(outer['error']) ? outer['error'] : outer;
    const code = text(inner['code']) ?? text(outer['error']) ?? `HTTP_${response.status}`;
    const message = text(inner['message']) ?? `The server answered ${response.status}.`;
    const wait = retryAfter(response.headers);
    return new ApiError(response.status, code.toUpperCase(), message, {
      body: parsed,
      ...(wait !== undefined ? { retryAfterSeconds: wait } : {}),
    });
  }
}
