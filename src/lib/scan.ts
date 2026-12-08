import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { CliError } from './errors.js';
import {
  LIMITS,
  PACKAGE_ONLY,
  THEME_FOLDERS,
  checkThemePath,
  isIgnoredName,
  maxBytesFor,
  secretReason,
} from './paths.js';

/**
 * Reads a theme folder. Symbolic links (and Windows junctions) are never followed: a crafted theme
 * could otherwise make the tool upload private files from somewhere else on the computer.
 */

export interface ScannedFile {
  size: number;
  hash: string;
}

export interface Skipped {
  path: string;
  reason: string;
}

export interface Scan {
  /** Files that may be sent, by path with forward slashes. */
  files: Map<string, ScannedFile>;
  /** Files that look like theme files but are not sent, with the reason. */
  skipped: Skipped[];
  /** Top-level names that are not part of a theme (README, package.json and so on). */
  outside: string[];
  /** True when the path still exists but could not be sent: the server's copy must not be deleted. */
  isHeld(rel: string): boolean;
  totalBytes: number;
}

interface CacheEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  hash: string;
  secret: string | undefined;
}

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export class ThemeFolder {
  /** The folder with theme.json, with links resolved. */
  readonly root: string;
  readonly #cache = new Map<string, CacheEntry>();

  private constructor(root: string) {
    this.root = root;
  }

  static async open(root: string): Promise<ThemeFolder> {
    return new ThemeFolder(await realpath(root));
  }

  /** Forget the remembered hash of a path, so that the next scan reads it again. */
  invalidate(rel: string): void {
    this.#cache.delete(rel);
  }

  /** Reads one file safely. Returns undefined when it is gone or is not a plain file inside the folder. */
  async read(rel: string): Promise<Buffer | undefined> {
    const full = path.join(this.root, ...rel.split('/'));
    const info = await lstat(full).catch(missing);
    if (!info || !info.isFile()) return undefined;
    const real = await realpath(full).catch(missing);
    // A folder on the way may be a link even when the file itself is not.
    if (!real || !inside(this.root, real) || !samePath(real, full)) return undefined;
    const noFollow = constants.O_NOFOLLOW ?? 0;
    const handle = await open(full, constants.O_RDONLY | noFollow).catch(missing);
    if (!handle) return undefined;
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size > maxBytesFor(rel)) return undefined;
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  }

  async scan(): Promise<Scan> {
    const files = new Map<string, ScannedFile>();
    const skipped: Skipped[] = [];
    const outside: string[] = [];
    const heldPaths = new Set<string>();
    const heldPrefixes: string[] = [];
    const lowerCase = new Map<string, string>();
    let totalBytes = 0;

    const hold = (rel: string, reason: string) => {
      heldPaths.add(rel);
      skipped.push({ path: rel, reason });
    };

    const addFile = async (rel: string, info: Stats) => {
      const verdict = checkThemePath(rel);
      if (!verdict.ok) {
        if (verdict.reason) skipped.push({ path: rel, reason: verdict.reason });
        return;
      }
      const lower = rel.toLowerCase();
      const twin = lowerCase.get(lower);
      if (twin !== undefined) {
        hold(rel, `only the capital letters differ from ${twin}; the platform keeps one of them`);
        return;
      }
      lowerCase.set(lower, rel);
      const limit = maxBytesFor(rel);
      if (info.size > limit) {
        hold(rel, `it is larger than ${formatBytes(limit)}`);
        return;
      }
      let entry = this.#cache.get(rel);
      if (
        !entry ||
        entry.size !== info.size ||
        entry.mtimeMs !== info.mtimeMs ||
        entry.ctimeMs !== info.ctimeMs ||
        entry.ino !== info.ino
      ) {
        let data: Buffer | undefined;
        try {
          data = await this.read(rel);
        } catch (error) {
          hold(rel, `it cannot be read right now (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
          return;
        }
        if (!data) return;
        entry = {
          size: info.size,
          mtimeMs: info.mtimeMs,
          ctimeMs: info.ctimeMs,
          ino: info.ino,
          hash: sha256(data),
          secret: secretReason(rel, data),
        };
        this.#cache.set(rel, entry);
      }
      if (entry.secret) {
        hold(rel, entry.secret);
        return;
      }
      totalBytes += entry.size;
      files.set(rel, { size: entry.size, hash: entry.hash });
      if (files.size > LIMITS.files) {
        throw new CliError(`The theme has more than ${LIMITS.files} files, which is the most the platform accepts.`);
      }
      if (totalBytes > LIMITS.totalBytes) {
        throw new CliError(`The theme is larger than ${formatBytes(LIMITS.totalBytes)}, which is the most the platform accepts.`);
      }
    };

    const walk = async (relDir: string, depth: number): Promise<void> => {
      let names: string[];
      try {
        names = await readdir(path.join(this.root, ...relDir.split('/')));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        heldPrefixes.push(`${relDir}/`);
        skipped.push({ path: relDir, reason: 'the folder cannot be read right now' });
        return;
      }
      for (const name of names.sort()) {
        if (isIgnoredName(name)) continue;
        const rel = `${relDir}/${name}`;
        const info = await lstat(path.join(this.root, ...rel.split('/'))).catch(missing);
        if (!info) continue;
        if (info.isSymbolicLink()) {
          heldPrefixes.push(`${rel}/`);
          hold(rel, 'it is a link, and links are never followed');
        } else if (info.isDirectory()) {
          if (depth < 32) await walk(rel, depth + 1);
        } else if (info.isFile()) {
          await addFile(rel, info);
        }
      }
    };

    const top = (await readdir(this.root)).sort();
    for (const name of top) {
      if (isIgnoredName(name)) continue;
      const info = await lstat(path.join(this.root, name)).catch(missing);
      if (!info) continue;
      const known = name === 'theme.json' || THEME_FOLDERS.includes(name);
      if (info.isSymbolicLink()) {
        if (known) {
          heldPrefixes.push(`${name}/`);
          hold(name, 'it is a link, and links are never followed');
        }
        continue;
      }
      if (name === 'theme.json' && info.isFile()) await addFile(name, info);
      else if (THEME_FOLDERS.includes(name) && info.isDirectory()) await walk(name, 1);
      else if (!PACKAGE_ONLY.includes(name)) outside.push(info.isDirectory() ? `${name}/` : name);
    }

    // Forget files that are gone.
    for (const key of this.#cache.keys()) {
      if (!files.has(key) && !heldPaths.has(key)) this.#cache.delete(key);
    }

    return {
      files,
      skipped,
      outside,
      totalBytes,
      isHeld: (rel) => heldPaths.has(rel) || heldPrefixes.some((prefix) => rel.startsWith(prefix)),
    };
  }
}

function samePath(a: string, b: string): boolean {
  const x = path.normalize(a);
  const y = path.normalize(b);
  // Windows and macOS usually ignore capitals; realpath may report the spelling stored on disk.
  return process.platform === 'linux' ? x === y : x.toLowerCase() === y.toLowerCase();
}

function missing(error: unknown): undefined {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return undefined;
  throw error;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}
