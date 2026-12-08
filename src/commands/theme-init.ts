import { lstat, mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { connectSignedIn, type Context } from '../lib/context.js';
import { CliError } from '../lib/errors.js';
import { clean } from '../lib/output.js';
import { extractThemeZip } from '../lib/zip.js';

/** Creates a new theme folder from the starter that the server ships, so it always matches the platform. */
export async function themeInit(context: Context, folder: string): Promise<void> {
  const { out } = context;
  const target = path.resolve(context.cwd, folder);
  const existing = await lstat(target).catch(() => undefined);
  if (existing) {
    if (!existing.isDirectory()) throw new CliError(`${folder} already exists and is not a folder.`);
    if ((await readdir(target)).length > 0) {
      throw new CliError(`${folder} already exists and is not empty.`, { hint: 'Choose a new folder name.' });
    }
  }
  const { api } = await connectSignedIn(context);
  const zip = await api.starter();

  await mkdir(target, { recursive: true });
  let written: string[];
  try {
    ({ written } = await extractThemeZip(zip, target));
  } catch (error) {
    // Only remove what this command made: the folder was new or empty before.
    if (!existing) await rm(target, { recursive: true, force: true });
    throw error;
  }

  const shown = clean(folder);
  out.line(`Created ${shown}/ from the current Orisell starter theme (${written.length} files).`);
  out.line(`Next:  cd ${/\s/.test(shown) ? `"${shown}"` : shown} && orisell theme dev --store <test-store>`);
}
