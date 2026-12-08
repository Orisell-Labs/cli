import { lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CliError } from './errors.js';

/**
 * .orisell.json in the theme folder remembers the test store, nothing else. It may have come with a
 * downloaded theme, so it is never used for anything that decides where the token is sent.
 */
export const PROJECT_FILE = '.orisell.json';

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62})$/;

export function isStoreSlug(value: string): boolean {
  return SLUG.test(value);
}

/** theme.json in the given folder, else in ./theme (the layout of the public starter repository). */
export async function findThemeFolder(base: string): Promise<string> {
  const start = path.resolve(base);
  const info = await lstat(start).catch(() => undefined);
  if (!info) throw new CliError(`There is no folder ${start}.`);
  if (!info.isDirectory() && !info.isSymbolicLink()) throw new CliError(`${start} is not a folder.`);
  if (await isFile(path.join(start, 'theme.json'))) return start;
  const nested = path.join(start, 'theme');
  const nestedInfo = await lstat(nested).catch(() => undefined);
  // A "theme" link could point anywhere on the computer, so it is not followed.
  if (nestedInfo?.isDirectory() && (await isFile(path.join(nested, 'theme.json')))) return nested;
  throw new CliError(`No theme found in ${start} (there is no theme.json).`, {
    hint: 'Run this inside your theme folder, use --path <folder>, or start one with: orisell theme init my-theme',
  });
}

async function isFile(file: string): Promise<boolean> {
  const info = await lstat(file).catch(() => undefined);
  return Boolean(info?.isFile());
}

export async function readProjectStore(folder: string): Promise<string | undefined> {
  const file = path.join(folder, PROJECT_FILE);
  if (!(await isFile(file))) return undefined;
  try {
    const text = await readFile(file, 'utf8');
    if (text.length > 4096) return undefined;
    const store = (JSON.parse(text.replace(/^\uFEFF/, '')) as { store?: unknown }).store;
    return typeof store === 'string' && isStoreSlug(store) ? store : undefined;
  } catch {
    return undefined;
  }
}

/** Saves the store name. Returns false when it could not be saved; that is not an error. */
export async function writeProjectStore(folder: string, store: string): Promise<boolean> {
  const file = path.join(folder, PROJECT_FILE);
  const info = await lstat(file).catch(() => undefined);
  if (info && !info.isFile()) return false; // never write through a link
  try {
    await writeFile(file, `${JSON.stringify({ store }, null, 2)}\n`, { encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}
