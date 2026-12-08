import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Context } from '../src/lib/context.js';
import { sleep } from '../src/lib/context.js';
import { CredentialStore } from '../src/lib/credentials.js';
import { Output } from '../src/lib/output.js';
import { FAKE_TOKEN, type FakeServer } from './fake-server.js';

export async function tempDir(): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), 'orisell-test-'));
}

export async function removeDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export async function writeFiles(root: string, files: Record<string, string | Uint8Array>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, ...rel.split('/'));
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

export const SAMPLE_THEME: Record<string, string> = {
  'theme.json': '{"name":"Sample"}',
  'layouts/base.ori': '<html>{! content !}</html>',
  'sections/hero.ori': '<h1>Hello</h1>',
  'sections/footer.ori': '<footer></footer>',
  'snippets/price.ori': '<span></span>',
  'templates/home.json': '{"sections":[]}',
  'assets/theme.css': 'body { margin: 0; }',
  'locales/en.json': '{}',
};

export interface TestContext {
  context: Context;
  config: string;
  opened: string[];
  output(): string;
  errors(): string;
  abort(): void;
  /** Waits until the output contains the text (or matches). */
  waitFor(text: string | RegExp, timeoutMs?: number): Promise<void>;
}

export function testContext(options: {
  config: string;
  server?: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): TestContext {
  let out = '';
  let err = '';
  const opened: string[] = [];
  const stop = new AbortController();
  const env: NodeJS.ProcessEnv = {
    ORISELL_CONFIG_DIR: options.config,
    ...(options.server ? { ORISELL_SERVER: options.server } : {}),
    ...options.env,
  };
  const context: Context = {
    env,
    cwd: options.cwd,
    out: new Output({
      out: { write: (text: string) => (out += text) },
      err: { write: (text: string) => (err += text) },
      env,
    }),
    signal: stop.signal,
    openBrowser: (url) => opened.push(url),
    // Tests do not need to wait for real pauses.
    sleep: (ms, signal) => sleep(Math.min(ms, 20), signal),
    computerName: 'TEST-PC',
  };
  return {
    context,
    config: options.config,
    opened,
    output: () => out,
    errors: () => err,
    abort: () => stop.abort(),
    async waitFor(text, timeoutMs = 10_000) {
      const until = Date.now() + timeoutMs;
      const found = () => (typeof text === 'string' ? (out + err).includes(text) : text.test(out + err));
      while (!found()) {
        if (Date.now() > until) throw new Error(`Timed out waiting for ${text}. Output so far:\n${out}${err}`);
        await delay(20);
      }
    },
  };
}

export async function signIn(config: string, server: FakeServer): Promise<void> {
  await new CredentialStore(config).save(server.url, {
    token: FAKE_TOKEN,
    account: 'dev@example.com',
    computer: 'TEST-PC',
  });
}

export async function until(check: () => boolean, what: string, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await delay(20);
  }
}
