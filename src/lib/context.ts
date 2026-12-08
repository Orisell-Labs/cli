import { setTimeout as delay } from 'node:timers/promises';
import os from 'node:os';
import { ApiClient } from './api.js';
import { CredentialStore, configDir, type Credential } from './credentials.js';
import { CliError } from './errors.js';
import { clean, redact, type Output } from './output.js';
import { resolveServer } from './server.js';

/** Everything a command needs from the outside world, so tests can supply their own. */
export interface Context {
  env: NodeJS.ProcessEnv;
  cwd: string;
  out: Output;
  /** Aborted on Ctrl+C. */
  signal: AbortSignal;
  openBrowser(url: string): void;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** This computer's name, shown on the approval page. */
  computerName: string;
  serverFlag?: string;
}

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  try {
    await delay(ms, undefined, signal ? { signal } : {});
  } catch (error) {
    if ((error as Error).name !== 'AbortError') throw error;
  }
}

export function computerName(): string {
  return clean(os.hostname(), 64) || 'unknown computer';
}

export function osName(): string {
  const names: Partial<Record<NodeJS.Platform, string>> = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
  return `${names[process.platform] ?? process.platform} ${clean(os.release(), 40)}`;
}

export interface Connection {
  server: string;
  credentials: CredentialStore;
  machineId: string;
  /** The token in use: ORISELL_CLI_TOKEN, or the one saved for this server. */
  credential?: Credential;
  fromEnvironment: boolean;
  api: ApiClient;
}

export async function connect(context: Context): Promise<Connection> {
  const credentials = new CredentialStore(configDir(context.env));
  const server = resolveServer(context.serverFlag, context.env, await credentials.configuredServer());
  const machineId = await credentials.machineId();
  const fromEnv = context.env['ORISELL_CLI_TOKEN']?.trim();
  if (fromEnv && !/^[\x21-\x7E]+$/.test(fromEnv)) {
    redact(fromEnv);
    throw new CliError('ORISELL_CLI_TOKEN has spaces or unusual characters in it.');
  }
  const saved = await credentials.get(server);
  const credential = fromEnv ? { token: fromEnv } : saved;
  redact(credential?.token);
  redact(saved?.token);
  return {
    server,
    credentials,
    machineId,
    fromEnvironment: Boolean(fromEnv),
    ...(credential ? { credential } : {}),
    api: new ApiClient({ server, machineId, ...(credential ? { token: credential.token } : {}) }),
  };
}

/** Like connect(), but fails with a helpful message when not signed in to this server. */
export async function connectSignedIn(context: Context): Promise<Connection & { credential: Credential }> {
  const connection = await connect(context);
  if (!connection.credential) {
    const others = await connection.credentials.signedInServers();
    throw new CliError(`You are not signed in to ${connection.server}.`, {
      hint: others.length
        ? `You are signed in to ${others.join(', ')}. Add --server <address>, or run: orisell login`
        : 'Run: orisell login',
    });
  }
  return connection as Connection & { credential: Credential };
}
