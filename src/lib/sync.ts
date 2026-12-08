import type { ApiClient, ChangedFile, Problem, SyncResult } from './api.js';
import { ApiError, CliError } from './errors.js';
import { LIMITS, secretReason } from './paths.js';
import { type Scan, type ThemeFolder, sha256 } from './scan.js';
import { makeZip } from './zip.js';

/**
 * Keeps the development theme on the server equal to the folder on disk. The disk always wins:
 * after a conflict the server's file list is read again and the differences are sent.
 */

export interface Push {
  /** True when everything was uploaded as one ZIP. */
  full: boolean;
  changed: string[];
  deleted: string[];
  bytes: number;
  /** Undefined when there was nothing to send. */
  result?: SyncResult;
  scan: Scan;
}

export interface Difference {
  changed: string[];
  deleted: string[];
}

export function difference(local: Scan, remote: ReadonlyMap<string, string>): Difference {
  const changed = [...local.files.entries()]
    .filter(([path, file]) => remote.get(path) !== file.hash)
    .map(([path]) => path)
    .sort();
  const deleted = [...remote.keys()].filter((path) => !local.files.has(path) && !local.isHeld(path)).sort();
  return { changed, deleted };
}

export class SyncSession {
  readonly #api: ApiClient;
  readonly #store: string;
  readonly #folder: ThemeFolder;
  readonly #signal: AbortSignal | undefined;
  readonly #onUpload: ((files: number, bytes: number) => void) | undefined;

  #remote = new Map<string, string>();
  #revision = 0;
  #exists = false;
  #servedRevision: number | undefined;

  /** Why the files on the server do not load, as reported by the last refresh(). */
  loadError: Problem | undefined;
  themeKey: string | undefined;
  themeName: string | undefined;
  previewUrl: string | undefined;

  constructor(options: {
    api: ApiClient;
    store: string;
    folder: ThemeFolder;
    signal?: AbortSignal;
    /** Called just before a full upload. */
    onUpload?: (files: number, bytes: number) => void;
  }) {
    this.#api = options.api;
    this.#store = options.store;
    this.#folder = options.folder;
    this.#signal = options.signal;
    this.#onUpload = options.onUpload;
  }

  get revision(): number {
    return this.#revision;
  }

  /** True once the server has a development theme for this folder. */
  get exists(): boolean {
    return this.#exists;
  }

  /** True while the theme has never loaded, so there is no working version to fall back on. */
  get neverLoaded(): boolean {
    return this.#servedRevision === 0;
  }

  /** Reads what the server has. Returns false when there is no development theme yet. */
  async refresh(): Promise<boolean> {
    const theme = await this.#api.devTheme(this.#store, this.#signal);
    if (!theme) {
      this.#exists = false;
      this.#remote = new Map();
      this.#revision = 0;
      this.#servedRevision = undefined;
      this.loadError = undefined;
      return false;
    }
    this.#exists = true;
    this.#remote = new Map(theme.files);
    this.#revision = theme.revision;
    this.#servedRevision = theme.servedRevision;
    this.loadError = theme.applied ? undefined : (theme.loadError ?? { severity: 'error', message: 'The theme cannot load.' });
    this.#remember(theme);
    return true;
  }

  /**
   * The first synchronisation. Uploads everything when there is no development theme, when more
   * than half of the files differ, or when asked to (--reset); otherwise sends only differences.
   */
  async start(options: { reset?: boolean } = {}): Promise<Push> {
    const found = await this.refresh();
    const scan = await this.#scan();
    if (!found || options.reset) return this.#uploadAll(scan);
    const diff = difference(scan, this.#remote);
    const largest = Math.max(scan.files.size, this.#remote.size);
    if (diff.changed.length + diff.deleted.length > largest / 2) return this.#uploadAll(scan);
    return this.push(scan);
  }

  /** Sends what differs from the server. */
  async push(scanned?: Scan): Promise<Push> {
    let scan = scanned ?? (await this.#scan());
    for (let attempt = 0; ; attempt += 1) {
      if (!this.#exists) return this.#uploadAll(scan);
      const diff = difference(scan, this.#remote);
      if (diff.changed.length === 0 && diff.deleted.length === 0) {
        return { full: false, changed: [], deleted: [], bytes: 0, scan };
      }
      const bytes = diff.changed.reduce((sum, path) => sum + (scan.files.get(path)?.size ?? 0), 0);
      if (diff.changed.length + diff.deleted.length > LIMITS.batchFiles || bytes > LIMITS.batchBytes) {
        return this.#uploadAll(scan);
      }
      const files = await this.#readFiles(diff.changed);
      if (files.length === 0 && diff.deleted.length === 0) {
        return { full: false, changed: [], deleted: [], bytes: 0, scan };
      }
      try {
        const result = await this.#api.sendChanges(this.#store, this.#revision, files, diff.deleted, this.#signal);
        for (const path of diff.deleted) this.#remote.delete(path);
        for (const file of files) this.#remote.set(file.path, sha256(file.data));
        this.#accept(result);
        return {
          full: false,
          changed: files.map((file) => file.path),
          deleted: diff.deleted,
          bytes: files.reduce((sum, file) => sum + file.data.byteLength, 0),
          result,
          scan,
        };
      } catch (error) {
        if (!(error instanceof ApiError) || attempt >= 2) throw error;
        if (error.status === 409) {
          // Another terminal, or the theme was rebuilt: read the file list again and resend.
          await this.refresh();
        } else if (error.code === 'DEV_THEME_NOT_FOUND') {
          // The development theme is gone. The caller decides what to do.
          if (await this.refresh()) {
            // it exists after all: try once more
          } else {
            throw new ThemeRemoved();
          }
        } else {
          throw error;
        }
        scan = await this.#scan();
      }
    }
  }

  async #uploadAll(scan: Scan): Promise<Push> {
    const files = await this.#readFiles([...scan.files.keys()].sort());
    if (!files.some((file) => file.path === 'theme.json')) {
      throw new LocalProblem('theme.json cannot be sent, so nothing was uploaded.');
    }
    const zip = makeZip(files);
    const bytes = files.reduce((sum, file) => sum + file.data.byteLength, 0);
    this.#onUpload?.(files.length, bytes);
    const result = await this.#api.replaceDevTheme(this.#store, zip, this.#signal);
    this.#remote = new Map(files.map((file) => [file.path, sha256(file.data)]));
    this.#exists = true;
    this.#accept(result);
    return {
      full: true,
      changed: files.map((file) => file.path),
      deleted: [],
      bytes,
      result,
      scan,
    };
  }

  async #scan(): Promise<Scan> {
    const scan = await this.#folder.scan();
    // Without theme.json (moved folder, half-saved file) nothing must be deleted on the server.
    if (!scan.files.has('theme.json')) {
      const why = scan.skipped.find((item) => item.path === 'theme.json')?.reason;
      throw new LocalProblem(
        why ? `theme.json is not sent: ${why}.` : 'theme.json is missing. Nothing is sent until it is back.',
      );
    }
    return scan;
  }

  async #readFiles(paths: string[]): Promise<ChangedFile[]> {
    const files: ChangedFile[] = [];
    for (const path of paths) {
      const data = await this.#folder.read(path);
      // Gone or changed into something else since the scan: the next change event handles it.
      if (!data || secretReason(path, data)) {
        this.#folder.invalidate(path);
        continue;
      }
      files.push({ path, data });
    }
    return files;
  }

  #remember(theme: { themeKey?: string; themeName?: string; previewUrl?: string }): void {
    if (theme.themeKey) this.themeKey = theme.themeKey;
    if (theme.themeName) this.themeName = theme.themeName;
    if (theme.previewUrl) this.previewUrl = theme.previewUrl;
  }

  #accept(result: SyncResult): void {
    this.#revision = result.revision;
    this.#servedRevision = result.servedRevision;
    if (result.applied) this.loadError = undefined;
    this.#remember(result);
  }
}

/** Something wrong in the local folder; fixed by the developer, after which sync continues. */
export class LocalProblem extends CliError {}

export class ThemeRemoved extends CliError {
  constructor() {
    super('The development theme was removed on the server.', { hint: 'Run "orisell theme dev" again to create it.' });
  }
}
