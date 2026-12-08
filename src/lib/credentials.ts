import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CliError } from './errors.js';

/**
 * The developer's own files, outside every theme folder:
 *   config.json       settings the developer may edit (only "server" today)
 *   credentials.json  sign-in tokens, one per server, and this computer's random id
 */

export interface Credential {
  token: string;
  expiresAt?: string;
  account?: string;
  computer?: string;
}

interface CredentialFile {
  version: 1;
  machineId: string;
  servers: Record<string, Credential>;
}

export function configDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const override = env['ORISELL_CONFIG_DIR'];
  if (override) return path.resolve(override);
  const home = env['HOME'] || env['USERPROFILE'] || os.homedir();
  if (platform === 'win32') {
    return path.join(env['APPDATA'] || path.join(home, 'AppData', 'Roaming'), 'orisell');
  }
  const xdg = env['XDG_CONFIG_HOME'];
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.config'), 'orisell');
}

/** A random id for this computer. It is not secret and says nothing about the machine. */
function newMachineId(): string {
  return randomBytes(16).toString('hex');
}

export class CredentialStore {
  readonly dir: string;
  readonly file: string;
  readonly #platform: NodeJS.Platform;

  constructor(dir: string, platform: NodeJS.Platform = process.platform) {
    this.dir = dir;
    this.file = path.join(dir, 'credentials.json');
    this.#platform = platform;
  }

  /** The server address from the developer's own config.json, if any. */
  async configuredServer(): Promise<string | undefined> {
    const file = path.join(this.dir, 'config.json');
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new CliError(`Cannot read ${file}: ${(error as Error).message}`);
    }
    try {
      const value = (JSON.parse(text.replace(/^\uFEFF/, '')) as { server?: unknown }).server;
      return typeof value === 'string' && value ? value : undefined;
    } catch {
      throw new CliError(`${file} is not valid JSON.`, { hint: 'Fix the file or delete it.' });
    }
  }

  async get(server: string): Promise<Credential | undefined> {
    const data = await this.#read();
    return data?.servers[server];
  }

  /** Servers this computer is signed in to. */
  async signedInServers(): Promise<string[]> {
    const data = await this.#read();
    return data ? Object.keys(data.servers) : [];
  }

  async machineId(): Promise<string> {
    const data = await this.#read();
    if (data) return data.machineId;
    const fresh: CredentialFile = { version: 1, machineId: newMachineId(), servers: {} };
    await this.#write(fresh);
    return fresh.machineId;
  }

  async save(server: string, credential: Credential): Promise<void> {
    const data = (await this.#read()) ?? { version: 1 as const, machineId: newMachineId(), servers: {} };
    data.servers[server] = credential;
    await this.#write(data);
  }

  async remove(server: string): Promise<void> {
    const data = await this.#read();
    if (!data || !data.servers[server]) return;
    delete data.servers[server];
    await this.#write(data);
  }

  async #read(): Promise<CredentialFile | undefined> {
    let text: string;
    try {
      const info = await lstat(this.file);
      if (!info.isFile()) {
        throw new CliError(`${this.file} is not a normal file.`, { hint: 'Delete it and run "orisell login" again.' });
      }
      // Tighten a file that someone else made readable.
      if (this.#platform !== 'win32' && (info.mode & 0o077) !== 0) await chmod(this.file, 0o600);
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if (error instanceof CliError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new CliError(`Cannot read ${this.file}: ${(error as Error).message}`);
    }
    try {
      const data = JSON.parse(text) as Partial<CredentialFile>;
      if (data.version !== 1 || typeof data.machineId !== 'string' || typeof data.servers !== 'object' || !data.servers) {
        throw new Error('unexpected content');
      }
      return data as CredentialFile;
    } catch {
      // The parse error is not shown: it can quote the file, and the file holds a token.
      throw new CliError(`${this.file} is damaged.`, { hint: 'Delete it and run "orisell login" again.' });
    }
  }

  /** Writes a new private file and moves it into place, so a crash never leaves half a file. */
  async #write(data: CredentialFile): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    if (this.#platform !== 'win32') await chmod(this.dir, 0o700).catch(() => {});
    const temp = path.join(this.dir, `.credentials-${randomBytes(6).toString('hex')}.tmp`);
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, 'utf8');
    } finally {
      await handle.close();
    }
    try {
      await replaceFile(temp, this.file);
    } catch (error) {
      await rm(temp, { force: true });
      throw new CliError(`Cannot save ${this.file}: ${(error as Error).message}`);
    }
  }
}

/** rename() with a few retries: on Windows a virus scanner can hold the target for a moment. */
export async function replaceFile(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}
