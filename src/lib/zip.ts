import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync, zipSync, type Zippable } from 'fflate';
import { CliError } from './errors.js';
import { LIMITS, checkThemePath, extensionOf, isIgnoredName, maxBytesFor, unsafePathReason } from './paths.js';

/** Formats that are already compressed: storing them as they are is faster and just as small. */
const PACKED = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.woff', '.woff2']);

/**
 * Builds the upload ZIP. Names use forward slashes and there are no folder entries or links.
 * The platform refuses archives that compress more than 100 times (a zip bomb guard), so a theme
 * that compresses unusually well is stored without compression.
 */
export function makeZip(files: ReadonlyArray<{ path: string; data: Uint8Array }>): Uint8Array {
  const build = (level: 0 | 6) => {
    const entries: Zippable = {};
    for (const file of files) {
      entries[file.path] = [file.data, { level: PACKED.has(extensionOf(file.path)) ? 0 : level }];
    }
    return zipSync(entries);
  };
  const total = files.reduce((sum, file) => sum + file.data.byteLength, 0);
  let zip = build(6);
  if (total / Math.max(zip.byteLength, 1) > 50) zip = build(0);
  if (zip.byteLength > LIMITS.zipBytes) {
    throw new CliError(`The theme is larger than ${LIMITS.zipBytes / (1024 * 1024)} MB when packed, which is the most the platform accepts.`, {
      hint: 'Make large pictures smaller, or remove files the theme does not use.',
    });
  }
  return zip;
}

export interface ExtractResult {
  written: string[];
  ignored: string[];
}

/**
 * Unpacks the starter theme into an empty folder. The archive is treated as untrusted: only theme
 * files with safe relative names are written, sizes are capped and nothing is overwritten.
 */
export async function extractThemeZip(zip: Uint8Array, destination: string): Promise<ExtractResult> {
  let declared = 0;
  let count = 0;
  const ignored: string[] = [];
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(zip, {
      filter(entry) {
        if (entry.name.endsWith('/')) return false;
        count += 1;
        declared += entry.originalSize;
        if (count > LIMITS.files + 64 || declared > LIMITS.totalBytes) {
          throw new CliError('The starter theme from the server is unexpectedly large. Nothing was written.');
        }
        return true;
      },
    });
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('The starter theme from the server is not a readable ZIP file.');
  }

  let names = Object.keys(entries);
  for (const name of names) {
    // A wrong path is not skipped but refused: a correct starter never has one.
    if (unsafePathReason(name) && !name.split('/').some(isIgnoredName)) {
      throw new CliError('The starter theme from the server contains an unsafe file name. Nothing was written.');
    }
    if (name.split('/').some((part) => part === '..') || name.startsWith('/') || name.includes('\\')) {
      throw new CliError('The starter theme from the server contains an unsafe file name. Nothing was written.');
    }
  }

  // One wrapper folder around the theme is accepted and removed, as the platform does.
  let prefix = '';
  if (!names.includes('theme.json')) {
    const tops = new Set(names.filter((n) => !n.split('/').some(isIgnoredName)).map((n) => n.split('/')[0]!));
    if (tops.size === 1) prefix = `${[...tops][0]}/`;
  }
  names = names.sort();

  const wanted: Array<{ rel: string; data: Uint8Array }> = [];
  for (const name of names) {
    const rel = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    const data = entries[name]!;
    if (!checkThemePath(rel).ok || data.byteLength > maxBytesFor(rel)) {
      ignored.push(rel);
      continue;
    }
    wanted.push({ rel, data });
  }
  if (!wanted.some((file) => file.rel === 'theme.json')) {
    throw new CliError('The starter theme from the server has no theme.json. Nothing was written.');
  }

  const root = path.resolve(destination);
  const written: string[] = [];
  for (const { rel, data } of wanted) {
    const target = path.join(root, ...rel.split('/'));
    const within = path.relative(root, target);
    if (within.startsWith('..') || path.isAbsolute(within)) {
      throw new CliError('The starter theme from the server contains an unsafe file name.');
    }
    await mkdir(path.dirname(target), { recursive: true });
    // "wx": fail instead of overwriting or following something that already exists.
    await writeFile(target, data, { flag: 'wx' });
    written.push(rel);
  }
  return { written, ignored };
}
