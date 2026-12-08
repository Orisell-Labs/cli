import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { themeDev, type DevOptions } from '../src/commands/theme-dev.js';
import { ApiClient } from '../src/lib/api.js';
import { followEvents } from '../src/lib/events.js';
import { ThemeFolder } from '../src/lib/scan.js';
import { SyncSession } from '../src/lib/sync.js';
import { FAKE_TOKEN, FakeServer } from './fake-server.js';
import { SAMPLE_THEME, removeDir, signIn, tempDir, testContext, until, writeFiles, type TestContext } from './helpers.js';

const STORE = 'blue-lamp-test';

let dir: string;
let theme: string;
let config: string;
let server: FakeServer;
let running: Array<{ t: TestContext; done: Promise<unknown> }> = [];

beforeEach(async () => {
  dir = await tempDir();
  theme = path.join(dir, 'my-theme');
  config = path.join(dir, 'config');
  await writeFiles(theme, SAMPLE_THEME);
  server = await new FakeServer().listen();
  await signIn(config, server);
  running = [];
});
afterEach(async () => {
  for (const session of running) {
    session.t.abort();
    await session.done.catch(() => {});
  }
  await server.close();
  await removeDir(dir);
});

async function startDev(options: DevOptions = {}): Promise<{ t: TestContext; done: Promise<unknown> }> {
  const t = testContext({ config, server: server.url, cwd: theme });
  const done = themeDev(t.context, { quietMs: 60, ...options });
  done.catch(() => {});
  const session = { t, done };
  running.push(session);
  await Promise.race([t.waitFor('Watching for changes'), done.then(() => delay(100))]);
  return session;
}

const save = (rel: string, text: string) => writeFiles(theme, { [rel]: text });
const served = (rel: string) => server.theme()?.served.get(rel)?.toString('utf8');
const working = (rel: string) => server.theme()?.working.get(rel)?.toString('utf8');
const changes = () => server.requests.filter((r) => r.path.endsWith('/changes'));

test('first run uploads one ZIP, prints the preview and opens it', async () => {
  const { t, done } = await startDev();
  assert.equal(server.count(`PUT /stores/${STORE}/dev-theme`), 1);
  const upload = server.requests.find((r) => r.method === 'PUT')!;
  assert.deepEqual([...upload.zip!.keys()].sort(), Object.keys(SAMPLE_THEME).sort());
  assert.match(t.output(), /Store {6}blue-lamp-test \(test store\)/);
  assert.match(t.output(), /Theme {6}Development \(TEST-PC\), only you can see it/);
  assert.match(t.output(), /Uploading {2}8 files/);
  assert.deepEqual(t.opened, [`${server.url}/s/${STORE}/?dev=development-test`]);
  assert.match(t.output(), /Press Ctrl\+C to stop/);
  assert.equal(JSON.parse(await readFile(path.join(theme, '.orisell.json'), 'utf8')).store, STORE);
  await until(() => server.openStreams === 1, 'the event stream');

  t.abort();
  await done;
  assert.match(t.output(), /Stopped\. The development theme is kept for next time\./);
  assert.ok(!t.output().includes(FAKE_TOKEN));
});

test('--no-open and a preview address on another site never start the browser', async () => {
  const first = await startDev({ noOpen: true });
  assert.deepEqual(first.t.opened, []);
  first.t.abort();
  await first.done;
  server.previewUrl = 'https://evil.example/s/x';
  const second = await startDev();
  assert.deepEqual(second.t.opened, []);
  assert.ok(!second.t.output().includes('evil.example'));
});

test('saving sends only what changed; images, deletes and renames arrive together', async () => {
  const { t } = await startDev();
  await save('sections/hero.ori', '<h1>New</h1>');
  await t.waitFor(/updated\s+sections\/hero\.ori\s+reloaded/);
  assert.equal(changes().length, 1);
  assert.deepEqual([...changes()[0]!.files!.keys()], ['sections/hero.ori']);
  assert.equal(served('sections/hero.ori'), '<h1>New</h1>');

  // A binary file, unchanged on the way.
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 13, 10, 26, 10]);
  await Promise.all([save('assets/theme.css', 'body{}'), writeFiles(theme, { 'assets/logo.png': png })]);
  await until(() => server.theme()!.served.get('assets/logo.png')?.equals(png) === true, 'the picture');
  await until(() => served('assets/theme.css') === 'body{}', 'the stylesheet');

  const before = changes().length;
  await rename(path.join(theme, 'sections', 'footer.ori'), path.join(theme, 'sections', 'footer.html'));
  await until(() => served('sections/footer.html') !== undefined, 'the rename');
  assert.equal(served('sections/footer.ori'), undefined);
  assert.equal(changes().length, before + 1, 'a rename is one batch');
  assert.deepEqual(changes().at(-1)!.meta!.delete, ['sections/footer.ori']);

  await mkdir(path.join(theme, 'blocks'));
  await save('blocks/badge.ori', 'x');
  await until(() => served('blocks/badge.ori') === 'x', 'a file in a new folder');
  await rm(path.join(theme, 'blocks'), { recursive: true });
  await until(() => served('blocks/badge.ori') === undefined, 'the folder removal');
});

test('an unchanged save and a file that is not part of the theme send nothing', async () => {
  const { t } = await startDev();
  await save('sections/hero.ori', SAMPLE_THEME['sections/hero.ori']!);
  await save('.env', 'SECRET=1');
  await save('notes.md', 'x');
  await save('assets/.hidden', 'x');
  await delay(600);
  assert.equal(changes().length, 0);
  await save('assets/deploy.txt', '-----BEGIN OPENSSH PRIVATE KEY-----');
  await t.waitFor('assets/deploy.txt is not sent: it contains a private key');
  await delay(200);
  assert.equal(changes().length, 0);
});

test('a broken theme is reported, the preview keeps the last version, and the fix reloads', async () => {
  const { t } = await startDev();
  await save('sections/hero.ori', 'BROKEN');
  await t.waitFor('The preview still shows the last version that worked.');
  assert.match(t.output(), /ERROR\s+sections\/hero\.ori:12 {2}"if" is never closed/);
  assert.equal(served('sections/hero.ori'), '<h1>Hello</h1>');
  assert.equal(working('sections/hero.ori'), 'BROKEN');

  await save('sections/hero.ori', '<h1>TITEL</h1>');
  await t.waitFor('fixed, reloaded');
  await t.waitFor(/warning\s+sections\/hero\.ori:3 {2}unknown variable "titel"/);

  // The same warning is not repeated on the next save.
  const count = () => t.output().split('unknown variable').length;
  const before = count();
  await save('assets/theme.css', 'a{}');
  await t.waitFor(/updated\s+assets\/theme\.css/);
  assert.equal(count(), before);
});

test('render problems from the event stream are shown; a removed theme stops the command', async () => {
  const { t, done } = await startDev();
  await until(() => server.openStreams === 1, 'the event stream');
  server.emit('render', {
    revision: 1,
    page: 'home',
    path: '/',
    problems: [
      { severity: 'warn', file: 'sections/hero.ori', rule: 'RENDER', message: `unknown variable "x" ${String.fromCharCode(27)}[2J` },
      { severity: 'error', file: '', rule: 'RENDER', message: 'a page part could not be drawn' },
    ],
  });
  await t.waitFor(/warning\s+home page {2}sections\/hero\.ori {2}unknown variable "x"/);
  await t.waitFor(/ERROR\s+home page {2}a page part could not be drawn/);
  assert.ok(!t.output().includes(String.fromCharCode(27)));

  // The stream is opened again after it breaks, and when the server asks for a new one.
  server.dropStreams();
  await until(() => server.openStreams === 1, 'the stream to come back');
  const opened = server.count(`GET /stores/${STORE}/dev-theme/events`);
  server.emit('reconnect', {});
  await until(() => server.count(`GET /stores/${STORE}/dev-theme/events`) > opened, 'a new stream');
  await until(() => server.openStreams >= 1, 'the new stream');

  server.emit('removed', {});
  await assert.rejects(done, /removed on the server/);
});

test('a silent event stream is opened again', async () => {
  const api = new ApiClient({ server: server.url, token: FAKE_TOKEN, machineId: 'test-machine' });
  await new SyncSession({ api, store: STORE, folder: await ThemeFolder.open(theme) }).start();
  const stop = new AbortController();
  const done = followEvents({
    api,
    store: STORE,
    signal: stop.signal,
    onEvent: () => {},
    sleep: () => delay(10),
    idleMs: 80,
  });
  await until(() => server.count(`GET /stores/${STORE}/dev-theme/events`) >= 3, 'reconnects');
  stop.abort();
  await done;
});

test('network loss: it retries, merges later saves and catches up', async () => {
  const { t } = await startDev();
  server.down = true;
  await save('sections/hero.ori', '<h1>offline 1</h1>');
  await t.waitFor('offline');
  await save('assets/theme.css', 'body{color:red}');
  await delay(300);
  server.down = false;
  await t.waitFor('Connected again.');
  await until(() => served('sections/hero.ori') === '<h1>offline 1</h1>', 'the first change');
  await until(() => served('assets/theme.css') === 'body{color:red}', 'the second change');
  assert.equal(t.output().split('Your changes are kept').length, 2, 'the offline message appears once');
});

test('a rate limit is honoured and the change is sent later', async () => {
  const { t } = await startDev();
  server.fail(`POST /stores/${STORE}/dev-theme/changes`, {
    status: 429,
    code: 'RATE_LIMITED',
    headers: { 'retry-after': '2' },
  });
  await save('sections/hero.ori', '<h1>later</h1>');
  await t.waitFor('slow down. Sending again in 2 s');
  await until(() => served('sections/hero.ori') === '<h1>later</h1>', 'the change');
});

test('a revision conflict reads the server again and the disk wins', async () => {
  const { t } = await startDev();
  // Someone else changed the development theme.
  const remote = server.theme()!;
  remote.working.set('assets/theme.css', Buffer.from('other terminal'));
  remote.revision += 5;
  await save('sections/hero.ori', '<h1>mine</h1>');
  await until(() => served('sections/hero.ori') === '<h1>mine</h1>', 'the change');
  await until(() => served('assets/theme.css') === SAMPLE_THEME['assets/theme.css'], 'the disk to win');
  await t.waitFor('reloaded');
});

test('a server refusal is shown and the next save is tried again', async () => {
  const { t } = await startDev();
  server.fail(`POST /stores/${STORE}/dev-theme/changes`, {
    status: 422,
    code: 'VALIDATION_FAILED',
    message: 'sections/hero.ori: this file type is not allowed',
  });
  await save('sections/hero.ori', 'one');
  await t.waitFor('Nothing was changed on the server');
  await save('sections/hero.ori', 'two');
  await until(() => served('sections/hero.ori') === 'two', 'the next change');
});

test('theme removed between saves, or a revoked sign-in, stops with a clear message', async () => {
  const first = await startDev();
  server.themes.clear();
  await save('sections/hero.ori', 'x');
  await assert.rejects(first.done, /removed on the server/);

  const second = await startDev();
  server.tokens.clear();
  await save('sections/hero.ori', 'y');
  await assert.rejects(second.done, (error: any) => error.status === 401);
});

test('without theme.json nothing is deleted on the server', async () => {
  const { t } = await startDev();
  await rename(path.join(theme, 'theme.json'), path.join(theme, 'theme.json.bak'));
  await t.waitFor('theme.json is missing');
  assert.equal(changes().length, 0);
  await rename(path.join(theme, 'theme.json.bak'), path.join(theme, 'theme.json'));
  await save('sections/hero.ori', 'back');
  await until(() => served('sections/hero.ori') === 'back', 'sync to continue');
});

test('the second run sends only the differences; --reset and big differences upload everything', async () => {
  let run = await startDev();
  run.t.abort();
  await run.done;

  run = await startDev();
  assert.match(run.t.output(), /Up to date/);
  assert.equal(server.count(`PUT /stores/${STORE}/dev-theme`), 1);
  run.t.abort();
  await run.done;

  await save('sections/hero.ori', 'changed while stopped');
  run = await startDev();
  assert.match(run.t.output(), /Updated {4}1 file since last time/);
  assert.equal(server.count(`PUT /stores/${STORE}/dev-theme`), 1);
  run.t.abort();
  await run.done;

  run = await startDev({ reset: true });
  assert.equal(server.count(`PUT /stores/${STORE}/dev-theme`), 2);
  run.t.abort();
  await run.done;

  for (const rel of Object.keys(SAMPLE_THEME).slice(1)) await save(rel, `rewritten ${rel}`);
  run = await startDev();
  assert.equal(server.count(`PUT /stores/${STORE}/dev-theme`), 3);
});

test('a first upload that does not load is reported and fixed by saving', async () => {
  await save('sections/hero.ori', 'BROKEN');
  const { t } = await startDev();
  assert.match(t.output(), /ERROR\s+sections\/hero\.ori:12/);
  assert.match(t.output(), /The preview shows these errors until the theme loads\./);
  await save('sections/hero.ori', 'fine');
  await t.waitFor('fixed, reloaded');
});

test('a first upload that the server refuses keeps watching and uploads again after a fix', async () => {
  server.fail(`PUT /stores/${STORE}/dev-theme`, {
    status: 422,
    code: 'PACKAGE_REJECTED',
    message: 'The theme was refused.',
    details: { problems: [{ file: 'theme.json', message: 'name is required' }] },
  });
  const { t } = await startDev();
  assert.match(t.output(), /theme\.json {2}name is required/);
  assert.deepEqual(t.opened, []);
  await save('theme.json', '{"name":"Fixed"}');
  await until(() => server.theme() !== undefined, 'the upload');
  await t.waitFor('Preview ');
});

test('running again on a theme that does not load says so again', async () => {
  const first = await startDev();
  await save('sections/hero.ori', 'BROKEN');
  await first.t.waitFor('last version that worked');
  first.t.abort();
  await first.done;

  const second = await startDev();
  assert.match(second.t.output(), /Up to date/);
  assert.match(second.t.output(), /ERROR\s+sections\/hero\.ori:12 {2}"if" is never closed/);
  assert.match(second.t.output(), /last version that worked/);
  await save('sections/hero.ori', 'fine');
  await second.t.waitFor('fixed, reloaded');
});

test('a switched-off command line is reported, not retried for ever', async () => {
  const { t, done } = await startDev();
  server.fail(`POST /stores/${STORE}/dev-theme/changes`, {
    status: 503,
    code: 'CLI_DISABLED',
    message: 'The theme command line is switched off on this server.',
  });
  await save('sections/hero.ori', 'x');
  await assert.rejects(done, /switched off/);
  assert.equal(changes().length, 1);
  assert.doesNotMatch(t.output(), /offline/);
});

test('which store: remembered, the only one, or ask', async () => {
  server.stores = [
    { slug: 'one-test', name: 'One' },
    { slug: 'two-test', name: 'Two' },
  ];
  const t = testContext({ config, server: server.url, cwd: theme });
  await assert.rejects(themeDev(t.context), /more than one test store/);
  await assert.rejects(themeDev(t.context, { store: 'a-live-store' }), /not one of your test stores/);
  await assert.rejects(themeDev(t.context, { store: '../x' }), /not a store name/);

  const run = await startDev({ store: 'two-test' });
  assert.ok(server.theme('two-test'));
  run.t.abort();
  await run.done;
  const again = await startDev();
  assert.match(again.t.output(), /Store {6}two-test/);
});

test('the layout with a theme/ folder works', async () => {
  await rm(theme, { recursive: true });
  await writeFiles(path.join(theme, 'theme'), SAMPLE_THEME);
  await writeFile(path.join(theme, 'README.md'), 'x');
  const { t } = await startDev();
  assert.equal(server.theme()!.served.size, 8);
  await writeFiles(path.join(theme, 'theme'), { 'sections/hero.ori': 'nested' });
  await t.waitFor('reloaded');
  assert.equal(served('sections/hero.ori'), 'nested');
});

test('polling mode sees changes too', async () => {
  const { t } = await startDev({ poll: true });
  await delay(200);
  await save('sections/hero.ori', '<h1>polled change</h1>');
  await t.waitFor('reloaded');
});

test('many changes at once become a full upload instead of an oversized batch', async () => {
  const api = new ApiClient({ server: server.url, token: FAKE_TOKEN, machineId: 'test-machine' });
  const folder = await ThemeFolder.open(theme);
  const session = new SyncSession({ api, store: STORE, folder });
  await session.start();
  const many: Record<string, string> = {};
  for (let i = 0; i < 201; i += 1) many[`assets/n${i}.txt`] = String(i);
  await writeFiles(theme, many);
  const push = await session.push();
  assert.equal(push.full, true);
  assert.equal(server.count(`PUT /stores/${STORE}/dev-theme`), 2);
  assert.equal(changes().length, 0);
});
