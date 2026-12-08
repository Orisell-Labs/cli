import path from 'node:path';
import { parseProblems, type ApiClient, type Problem } from '../lib/api.js';
import { connectSignedIn, type Context } from '../lib/context.js';
import { ApiError, CliError, NetworkError, isTemporary } from '../lib/errors.js';
import { followEvents, type ServerEvent } from '../lib/events.js';
import { clean } from '../lib/output.js';
import { findThemeFolder, isStoreSlug, readProjectStore, writeProjectStore } from '../lib/project-config.js';
import { explain } from '../lib/report.js';
import { ThemeFolder, formatBytes, type Scan } from '../lib/scan.js';
import { addressOnServer } from '../lib/server.js';
import { SyncSession, ThemeRemoved, type Push } from '../lib/sync.js';
import { watchTheme } from '../lib/watch.js';

export interface DevOptions {
  store?: string;
  path?: string;
  noOpen?: boolean;
  reset?: boolean;
  poll?: boolean;
  /** Timings, changed only by tests. */
  quietMs?: number;
}

const QUIET_MS = 200;
const LONGEST_WAIT_MS = 2000;
const FIRST_PAUSE_MS = 1000;
const LONGEST_PAUSE_MS = 30_000;
const FIRST_CONTACT_ATTEMPTS = 4;
const PROBLEMS_SHOWN = 10;

export async function themeDev(context: Context, options: DevOptions = {}): Promise<void> {
  const { out, signal } = context;
  const base = path.resolve(context.cwd, options.path ?? '.');
  const root = await findThemeFolder(base);
  const folder = await ThemeFolder.open(root);
  const { api, server } = await connectSignedIn(context);

  const store = await chooseStore(context, api, server, root, options.store);
  out.line(`Store      ${store} (test store)`);

  // Watch before the first upload, so that a save made while uploading is not lost.
  const changes = new Changes();
  const watcher = await watchTheme({
    root: folder.root,
    ...(options.poll ? { poll: true } : {}),
    onChange: (rel) => {
      folder.invalidate(rel);
      changes.add();
    },
    onError: (error) => {
      out.event('warning', `File watching problem: ${clean(error.message)}. Try --poll.`, 'yellow');
    },
  });

  const stop = new AbortController();
  const stopped = AbortSignal.any([signal, stop.signal]);
  let fatal: Error | undefined;
  const halt = (error: Error) => {
    fatal ??= error;
    stop.abort();
  };

  const session = new SyncSession({
    api,
    store,
    folder,
    signal: stopped,
    onUpload: (files, bytes) => {
      out.line(`Uploading  ${files} file${files === 1 ? '' : 's'}, ${formatBytes(bytes)} ...`);
    },
  });
  const reporter = new Reporter(context);
  let events: Promise<void> | undefined;
  const listen = () => {
    if (events || !session.exists) return;
    events = followEvents({
      api,
      store,
      signal: stopped,
      sleep: context.sleep,
      onEvent: (event) => reporter.serverEvent(event, halt),
      onGiveUp: (error) => {
        if (error instanceof ApiError && (error.status === 401 || error.status === 426)) halt(error);
        else out.event('warning', 'Messages about page errors are not available right now.', 'yellow');
        events = undefined;
      },
    });
  };

  try {
    // --- first synchronisation -------------------------------------------------------------
    const started = Date.now();
    let first: Push | undefined;
    let pause = FIRST_PAUSE_MS;
    for (let attempt = 1; !first && !stopped.aborted; attempt += 1) {
      try {
        first = await session.start(options.reset ? { reset: true } : {});
      } catch (error) {
        if (stopped.aborted) break;
        if (isTemporary(error) && attempt < FIRST_CONTACT_ATTEMPTS) {
          const wait = Math.max(pause, ((error as ApiError).retryAfterSeconds ?? 0) * 1000);
          out.line(`${explain(error).message} Trying again in ${Math.ceil(wait / 1000)} s...`);
          await context.sleep(wait, stopped);
          pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
          continue;
        }
        if (reporter.refused(error)) break; // the server refused the theme: wait for a fix
        throw error;
      }
    }

    if (!stopped.aborted) {
      await writeProjectStore(root, store);
      const name = session.themeName ?? session.themeKey ?? `Development (${context.computerName})`;
      out.line(`Theme      ${clean(name)}, only you can see it`);
      if (first) {
        if (first.full) out.line(`           done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
        else if (first.result) out.line(`Updated    ${fileCount(first.changed.length + first.deleted.length)} since last time`);
        else out.line('Up to date, nothing to upload.');
        reporter.skipped(first.scan);
        reporter.outside(first.scan);
        if (first.result) reporter.firstResult(first, session.neverLoaded);
        // Nothing was sent, but what the server has does not load: say so again.
        else if (session.loadError) reporter.stillBroken(session.loadError, session.neverLoaded);
      }
      const preview = previewAddress(server, store, session);
      if (preview) {
        out.line(`Preview    ${out.style('cyan', preview)}`);
        if (!options.noOpen && session.exists) context.openBrowser(preview);
      }
      out.line('Watching for changes. Press Ctrl+C to stop.');
      out.line('');
      listen();
    }

    // --- every save ------------------------------------------------------------------------
    pause = FIRST_PAUSE_MS;
    let offline = false;
    let needRefresh = false;
    while (!stopped.aborted) {
      await changes.next(stopped, options.quietMs ?? QUIET_MS, LONGEST_WAIT_MS);
      if (stopped.aborted) break;
      try {
        if (needRefresh) {
          const had = session.exists;
          if (!(await session.refresh()) && had) throw new ThemeRemoved();
          needRefresh = false;
        }
        const existed = session.exists;
        const push = await session.push();
        if (offline) {
          offline = false;
          out.event('online', 'Connected again.', 'green');
        }
        pause = FIRST_PAUSE_MS;
        reporter.skipped(push.scan);
        if (push.result) {
          reporter.push(push, session.neverLoaded);
          if (!existed) {
            const preview = previewAddress(server, store, session);
            if (preview) out.line(`Preview    ${out.style('cyan', preview)}`);
          }
        }
        listen();
      } catch (error) {
        if (stopped.aborted) break;
        if (error instanceof ThemeRemoved) throw error;
        // Something the developer can fix (theme.json gone, theme too large): keep watching.
        if (error instanceof CliError) {
          reporter.once(`local:${error.message}`, () => {
            out.event('ERROR', clean(error.message), 'red');
            if (error.hint) out.detail(clean(error.hint));
          });
          continue;
        }
        if (isTemporary(error)) {
          const limited = error instanceof ApiError && error.status === 429;
          const wait = Math.max(pause, ((error as ApiError).retryAfterSeconds ?? 0) * 1000);
          if (limited) {
            out.event('waiting', `The server asks to slow down. Sending again in ${Math.ceil(wait / 1000)} s.`, 'yellow');
          } else if (!offline) {
            offline = true;
            const reason = error instanceof NetworkError ? error.message : explain(error).message;
            out.event('offline', `${clean(reason)} Your changes are kept and sent when it is back.`, 'yellow');
          }
          needRefresh = !limited;
          await context.sleep(wait, stopped);
          pause = Math.min(pause * 2, LONGEST_PAUSE_MS);
          changes.add(); // try again
          continue;
        }
        if (reporter.refused(error)) continue;
        // A local file system hiccup (a locked or vanishing file) is not a reason to stop.
        const code = (error as NodeJS.ErrnoException).code;
        if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) {
          out.event('warning', `Could not read the theme folder (${code}). Save again to retry.`, 'yellow');
          continue;
        }
        throw error;
      }
    }
    if (fatal) throw fatal;
  } finally {
    stop.abort();
    await watcher.close();
    await events?.catch(() => {});
  }
  out.line('Stopped. The development theme is kept for next time.');
}

async function chooseStore(
  context: Context,
  api: ApiClient,
  server: string,
  root: string,
  flag: string | undefined,
): Promise<string> {
  const wanted = flag ?? (await readProjectStore(root));
  if (wanted !== undefined && !isStoreSlug(wanted)) {
    throw new CliError(`"${wanted}" is not a store name.`, { hint: 'See your test stores with: orisell store list' });
  }
  const stores = await api.stores(context.signal);
  if (stores.length === 0) {
    throw new CliError('You have no test stores yet.', { hint: `Make one at ${server}/developers/sandboxes` });
  }
  const names = stores.map((store) => store.slug).join(', ');
  if (wanted !== undefined) {
    if (!stores.some((store) => store.slug === wanted)) {
      throw new CliError(`"${wanted}" is not one of your test stores. This command works only with test stores.`, {
        hint: `Yours: ${names}`,
      });
    }
    return wanted;
  }
  if (stores.length === 1) {
    const only = stores[0]!.slug;
    if (!isStoreSlug(only)) throw new CliError('The server sent a store name this tool does not understand.');
    return only;
  }
  throw new CliError('You have more than one test store. Say which one to use.', {
    hint: `orisell theme dev --store <name>. Yours: ${names}`,
  });
}

function previewAddress(server: string, store: string, session: SyncSession): string | undefined {
  if (session.previewUrl) return addressOnServer(session.previewUrl, server);
  if (!session.themeKey) return undefined;
  return addressOnServer(`${server}/s/${encodeURIComponent(store)}/?dev=${encodeURIComponent(session.themeKey)}`, server);
}

const fileCount = (n: number) => `${n} file${n === 1 ? '' : 's'}`;

function listFiles(paths: string[]): string {
  const shown = paths.slice(0, 3).map((p) => clean(p, 120));
  const rest = paths.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
}

function where(problem: Problem): string {
  if (!problem.file) return '';
  return `${clean(problem.file, 200)}${problem.line ? `:${problem.line}` : ''}  `;
}

const problemKey = (p: Problem) => `${p.severity}|${p.file ?? ''}|${p.line ?? ''}|${p.rule ?? ''}|${p.message}`;

/** Prints results, without repeating what the developer has already been told. */
class Reporter {
  readonly #context: Context;
  #known = new Set<string>();
  #broken = false;
  #skipped = new Set<string>();
  #said = new Set<string>();
  #pageMessages = new Set<string>();

  constructor(context: Context) {
    this.#context = context;
  }

  once(key: string, print: () => void): void {
    if (this.#said.has(key)) return;
    this.#said.add(key);
    print();
  }

  skipped(scan: Scan): void {
    const now = new Set(scan.skipped.map((item) => `${item.path}|${item.reason}`));
    for (const item of scan.skipped) {
      if (this.#skipped.has(`${item.path}|${item.reason}`)) continue;
      this.#context.out.event('skipped', `${clean(item.path, 200)} is not sent: ${item.reason}.`, 'yellow');
    }
    this.#skipped = now;
  }

  outside(scan: Scan): void {
    if (scan.outside.length === 0) return;
    this.#context.out.line(`Not part of the theme, not sent: ${listFiles(scan.outside)}`);
  }

  firstResult(push: Push, neverLoaded: boolean): void {
    const result = push.result!;
    this.#broken = !result.applied;
    if (!result.applied) {
      this.#loadFailure(result.problems, neverLoaded);
    } else {
      this.#findings(result.problems);
    }
  }

  stillBroken(error: Problem, neverLoaded: boolean): void {
    this.#broken = true;
    this.#loadFailure([error], neverLoaded);
  }

  push(push: Push, neverLoaded: boolean): void {
    const { out } = this.#context;
    const result = push.result!;
    this.#said.clear();
    this.#pageMessages.clear();
    if (!result.applied) {
      this.#broken = true;
      this.#loadFailure(result.problems, neverLoaded);
      return;
    }
    const outcome = this.#broken ? 'fixed, reloaded' : 'reloaded';
    this.#broken = false;
    if (push.full) {
      out.event('updated', `${`all ${fileCount(push.changed.length)}`.padEnd(40)} ${outcome}`, 'green');
    } else {
      if (push.changed.length) out.event('updated', `${listFiles(push.changed).padEnd(40)} ${outcome}`, 'green');
      if (push.deleted.length) out.event('removed', `${listFiles(push.deleted).padEnd(40)} ${outcome}`, 'green');
    }
    this.#findings(result.problems);
  }

  /** The server refused what was sent (not a temporary failure). Returns false for other errors. */
  refused(error: unknown): boolean {
    if (!(error instanceof ApiError)) return false;
    if (![400, 413, 415, 422].includes(error.status)) return false;
    const { out } = this.#context;
    out.event('ERROR', clean(error.message), 'red');
    for (const problem of problemsFromError(error.body).slice(0, PROBLEMS_SHOWN)) {
      out.detail(`${where(problem)}${clean(problem.message)}`);
    }
    out.detail('Nothing was changed on the server. Fix this and save again.');
    this.#broken = true;
    return true;
  }

  /** "removed" stops the command; "render" lists the problems of a page that was just drawn. */
  serverEvent(event: ServerEvent, halt: (error: Error) => void): void {
    if (event.event === 'removed') {
      halt(new ThemeRemoved());
      return;
    }
    // "ready" and "state" repeat what the sync answers already say.
    if (event.event !== 'render') return;
    let data: Record<string, unknown>;
    try {
      const value: unknown = JSON.parse(event.data);
      if (typeof value !== 'object' || value === null) return;
      data = value as Record<string, unknown>;
    } catch {
      return;
    }
    const page = typeof data['page'] === 'string' && data['page'] ? `${clean(data['page'], 80)} page  ` : '';
    const fresh = parseProblems(data['problems']).filter((problem) => {
      const key = `${page}${problemKey(problem)}`;
      if (this.#pageMessages.has(key)) return false;
      this.#pageMessages.add(key);
      return true;
    });
    for (const problem of fresh.slice(0, PROBLEMS_SHOWN)) {
      const error = problem.severity === 'error';
      this.#context.out.event(
        error ? 'ERROR' : 'warning',
        `${page}${where(problem)}${clean(problem.message)}`,
        error ? 'red' : 'yellow',
      );
    }
    if (fresh.length > PROBLEMS_SHOWN) this.#context.out.detail(`and ${fresh.length - PROBLEMS_SHOWN} more page problems.`);
  }

  #loadFailure(problems: Problem[], neverLoaded: boolean): void {
    const { out } = this.#context;
    const errors = problems.filter((p) => p.severity === 'error');
    // The loader and the theme checker can both report the same place: say it once.
    const places = new Set<string>();
    const shown = (errors.length ? errors : problems)
      .filter((p) => {
        if (!p.file || !p.line) return true;
        const place = `${p.file}:${p.line}`;
        if (places.has(place)) return false;
        places.add(place);
        return true;
      })
      .slice(0, PROBLEMS_SHOWN);
    const [head, ...rest] = shown;
    out.event('ERROR', head ? `${where(head)}${clean(head.message)}` : 'The theme cannot load.', 'red');
    if (head?.fix) out.detail(`Fix: ${clean(head.fix)}`);
    for (const problem of rest) out.detail(`${where(problem)}${clean(problem.message)}`);
    out.detail(
      neverLoaded
        ? 'The preview shows these errors until the theme loads.'
        : 'The preview still shows the last version that worked.',
    );
    this.#known = new Set(problems.map(problemKey));
  }

  /** Theme check findings do not block the preview; only new ones are printed. */
  #findings(problems: Problem[]): void {
    const { out } = this.#context;
    const fresh = problems.filter((p) => p.severity !== 'info' && !this.#known.has(problemKey(p)));
    fresh.sort((a, b) => Number(b.severity === 'error') - Number(a.severity === 'error'));
    for (const problem of fresh.slice(0, PROBLEMS_SHOWN)) {
      const error = problem.severity === 'error';
      out.event(error ? 'error' : 'warning', `${where(problem)}${clean(problem.message)}`, error ? 'red' : 'yellow');
      if (problem.fix) out.detail(`Fix: ${clean(problem.fix)}`);
    }
    if (fresh.length > PROBLEMS_SHOWN) out.detail(`and ${fresh.length - PROBLEMS_SHOWN} more problems.`);
    this.#known = new Set(problems.map(problemKey));
  }
}

function problemsFromError(body: unknown): Problem[] {
  const outer = (typeof body === 'object' && body !== null ? body : {}) as Record<string, any>;
  const inner = (typeof outer['error'] === 'object' && outer['error'] !== null ? outer['error'] : outer) as Record<string, any>;
  return parseProblems(inner['details']?.['problems'] ?? inner['problems'] ?? outer['problems'], 'error');
}

/** Collects file changes and hands them over once they have been quiet for a moment. */
class Changes {
  #pending = false;
  #last = 0;
  #wake: (() => void) | undefined;

  add(): void {
    this.#pending = true;
    this.#last = Date.now();
    this.#wake?.();
  }

  async next(signal: AbortSignal, quietMs: number, longestMs: number): Promise<void> {
    if (!this.#pending) {
      await new Promise<void>((resolve) => {
        const done = () => {
          signal.removeEventListener('abort', done);
          this.#wake = undefined;
          resolve();
        };
        if (signal.aborted) return done();
        signal.addEventListener('abort', done, { once: true });
        this.#wake = done;
      });
    }
    const first = Date.now();
    while (!signal.aborted) {
      const quietFor = Date.now() - this.#last;
      if (quietFor >= quietMs || Date.now() - first >= longestMs) break;
      await new Promise((resolve) => setTimeout(resolve, quietMs - quietFor));
    }
    this.#pending = false;
  }
}
