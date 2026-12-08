import path from 'node:path';
import { watch as chokidarWatch } from 'chokidar';
import { THEME_FOLDERS, isIgnoredName } from './paths.js';

export interface Watcher {
  close(): Promise<void>;
}

export interface WatchOptions {
  root: string;
  /** Check files on a timer instead of using system notifications (network drives, some VMs and WSL). */
  poll?: boolean;
  onChange(rel: string): void;
  onError(error: Error): void;
}

/** True for paths that can never be sent, so they are not watched at all. */
export function isUnwatched(root: string, full: string): boolean {
  const rel = path.relative(root, full);
  if (rel === '') return false;
  const parts = rel.split(path.sep);
  if (parts.some(isIgnoredName)) return true;
  const top = parts[0]!;
  return !(top === 'theme.json' ? parts.length === 1 : THEME_FOLDERS.includes(top));
}

/** Watches the theme folder. Resolves once the watcher is ready. */
export async function watchTheme(options: WatchOptions): Promise<Watcher> {
  const watcher = chokidarWatch(options.root, {
    ignoreInitial: true,
    followSymlinks: false,
    ignorePermissionErrors: true,
    usePolling: options.poll === true,
    ...(options.poll ? { interval: 500, binaryInterval: 1000 } : {}),
    ignored: (full: string) => isUnwatched(options.root, full),
  });
  const report = (full: string) => options.onChange(path.relative(options.root, full).split(path.sep).join('/'));
  watcher.on('add', report);
  watcher.on('change', report);
  watcher.on('unlink', report);
  watcher.on('addDir', report);
  watcher.on('unlinkDir', report);
  // Listen for errors from the start: an unhandled one would end the program.
  watcher.on('error', (error) => options.onError(error as Error));
  await new Promise<void>((resolve) => {
    watcher.once('ready', () => resolve());
  });
  return { close: () => watcher.close() };
}
