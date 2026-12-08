import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { run } from '../src/cli.js';
import { CredentialStore } from '../src/lib/credentials.js';
import { FAKE_DEVICE_CODE, FAKE_TOKEN, FakeServer } from './fake-server.js';
import { removeDir, signIn, tempDir, testContext, writeFiles } from './helpers.js';

let dir: string;
let config: string;
let server: FakeServer;

beforeEach(async () => {
  dir = await tempDir();
  config = path.join(dir, 'config');
  server = await new FakeServer().listen();
});
afterEach(async () => {
  await server.close();
  await removeDir(dir);
});

const context = (env: NodeJS.ProcessEnv = {}) => testContext({ config, server: server.url, cwd: dir, env });

function assertNoSecrets(text: string): void {
  assert.ok(!text.includes(FAKE_TOKEN), 'the token was printed');
  assert.ok(!text.includes('SECRETsecret'), 'part of the token was printed');
  assert.ok(!text.includes(FAKE_DEVICE_CODE), 'the device code was printed');
}

test('login shows the code, opens the approval page, waits and saves the token', async () => {
  server.loginSteps = [
    { status: 400, code: 'AUTHORIZATION_PENDING' },
    { status: 400, code: 'SLOW_DOWN' },
    'drop',
    { status: 503, code: 'INTERNAL' },
    { status: 429, code: 'RATE_LIMITED', headers: { 'retry-after': '1' } },
  ];
  const t = context();
  assert.equal(await run(['login'], t.context), 0, t.errors());
  assert.match(t.output(), /Type this code on that page: {3}WDJF-MKTR/);
  assert.match(t.output(), /Only approve if you started this yourself\. The code expires in 10 minutes\./);
  assert.match(t.output(), /Signed in as dev@example\.com\. This computer: TEST-PC\./);
  assert.deepEqual(t.opened, [`${server.url}/developers/cli/approve`]);
  assertNoSecrets(t.output() + t.errors());
  assert.equal((await new CredentialStore(config).get(server.url))!.token, FAKE_TOKEN);

  const start = server.requests.find((r) => r.path === '/login/start')!;
  assert.deepEqual(Object.keys(start.json).sort(), ['cli_version', 'client_name', 'os']);
  assert.equal(start.json.client_name, 'TEST-PC');
  assert.equal(start.headers.authorization, undefined);
  assert.ok(start.headers['x-orisell-machine']);
  assert.equal(server.count('POST /login/token'), 6);
});

test('login does not open the browser with --no-open', async () => {
  const t = context();
  assert.equal(await run(['login', '--no-open'], t.context), 0);
  assert.deepEqual(t.opened, []);
  assert.match(t.output(), /Open this page:/);
});

test('login refuses an approval page on another site', async () => {
  server.verificationUrl = 'https://evil.example/approve';
  const t = context();
  assert.equal(await run(['login'], t.context), 1);
  assert.deepEqual(t.opened, []);
  assert.ok(!t.output().includes('evil.example'));
  assert.match(t.errors(), /not on/);
  assert.equal(server.count('POST /login/token'), 0);
});

for (const [code, expected] of [
  ['DENIED', /denied in the browser/],
  ['EXPIRED', /expired before it was approved/],
] as const) {
  test(`login reports ${code}`, async () => {
    server.loginSteps = [{ status: 400, code }];
    const t = context();
    assert.equal(await run(['login'], t.context), 1);
    assert.match(t.errors(), expected);
    assert.equal(await new CredentialStore(config).get(server.url), undefined);
  });
}

test('logging in again removes the old sign-in on the server', async () => {
  const old = 'orisell_cli_oldold00_OLDsecretOLDsecretOLDsecretOLDsecretOLDsecret12';
  server.tokens.add(old);
  await new CredentialStore(config).save(server.url, { token: old });
  const t = context();
  assert.equal(await run(['login'], t.context), 0);
  assert.ok(!server.tokens.has(old));
  assert.ok(server.tokens.has(FAKE_TOKEN));
});

test('whoami, store list and logout', async () => {
  await signIn(config, server);
  let t = context();
  assert.equal(await run(['whoami'], t.context), 0, t.errors());
  assert.match(t.output(), /Account {3}dev@example\.com/);
  assert.match(t.output(), /Computer {2}TEST-PC/);

  t = context();
  assert.equal(await run(['store', 'list'], t.context), 0);
  assert.match(t.output(), /blue-lamp-test {2}Blue Lamp/);

  t = context();
  assert.equal(await run(['logout'], t.context), 0);
  assert.match(t.output(), /Signed out/);
  assert.equal(server.tokens.size, 0);
  assert.equal(await new CredentialStore(config).get(server.url), undefined);
  assertNoSecrets(t.output() + t.errors());

  t = context();
  assert.equal(await run(['whoami'], t.context), 1);
  assert.match(t.errors(), /not signed in/);
});

test('logout removes the local sign-in even when the server cannot be told', async () => {
  await signIn(config, server);
  server.down = true;
  const t = context();
  const before = process.exitCode;
  await run(['logout'], t.context);
  process.exitCode = before;
  assert.match(t.output(), /server could not be told/);
  assert.equal(await new CredentialStore(config).get(server.url), undefined);
});

test('a token is only sent to the server that issued it', async () => {
  await signIn(config, server);
  const other = await new FakeServer().listen();
  try {
    const t = context();
    assert.equal(await run(['whoami', '--server', other.url], t.context), 1);
    assert.match(t.errors(), /not signed in/);
    assert.equal(other.requests.length, 0);
  } finally {
    await other.close();
  }
});

test('the theme folder cannot choose the server', async () => {
  await signIn(config, server);
  await writeFiles(dir, { '.orisell.json': JSON.stringify({ server: 'https://evil.example' }), 'theme.json': '{}' });
  const t = context();
  assert.equal(await run(['whoami'], t.context), 0);
});

test('the server can come from the own config file, and ORISELL_CLI_TOKEN overrides the saved token', async () => {
  await writeFiles(config, { 'config.json': JSON.stringify({ server: server.url }) });
  const t = testContext({ config, cwd: dir, env: { ORISELL_CLI_TOKEN: FAKE_TOKEN } });
  assert.equal(await run(['whoami'], t.context), 0, t.errors());
  assert.match(t.output(), /from ORISELL_CLI_TOKEN/);
  assertNoSecrets(t.output());
});

test('a revoked token gives a clear message without secrets', async () => {
  await signIn(config, server);
  server.tokens.clear();
  const t = context();
  assert.equal(await run(['store', 'list'], t.context), 1);
  assert.match(t.errors(), /sign-in is no longer valid/);
  assertNoSecrets(t.errors());
});

test('a server message that echoes the token is not printed', async () => {
  await signIn(config, server);
  server.fail('GET /stores', { status: 400, code: 'INVALID', message: `bad token ${FAKE_TOKEN}` });
  const t = context();
  assert.equal(await run(['store', 'list'], t.context), 1);
  assert.match(t.errors(), /\[hidden\]/);
  assertNoSecrets(t.errors());
});

test('an old version is told to update', async () => {
  await signIn(config, server);
  server.fail('GET /stores', { status: 426, code: 'UPGRADE_REQUIRED' });
  const t = context();
  assert.equal(await run(['store', 'list'], t.context), 1);
  assert.match(t.errors(), /npm install -g @orisell\/cli@latest/);
});

test('redirects are not followed', async () => {
  await signIn(config, server);
  server.fail('GET /stores', { status: 302, code: 'FOUND', headers: { location: 'https://evil.example/' } });
  const t = context();
  assert.equal(await run(['store', 'list'], t.context), 1);
  assert.match(t.errors(), /redirect/);
});

test('theme init writes the starter into a new folder only', async () => {
  await signIn(config, server);
  let t = context();
  assert.equal(await run(['theme', 'init', 'my-theme'], t.context), 0, t.errors());
  assert.match(t.output(), /Created my-theme\//);
  assert.match(t.output(), /orisell theme dev --store <test-store>/);
  const target = path.join(dir, 'my-theme');
  assert.deepEqual((await readdir(target)).sort(), ['assets', 'layouts', 'locales', 'sections', 'templates', 'theme.json']);

  await writeFile(path.join(target, 'theme.json'), 'changed');
  t = context();
  assert.equal(await run(['theme', 'init', 'my-theme'], t.context), 1);
  assert.match(t.errors(), /not empty/);
  assert.equal(await readFile(path.join(target, 'theme.json'), 'utf8'), 'changed');
});

test('theme init leaves nothing behind when the download is bad', async () => {
  await signIn(config, server);
  server.starter = new TextEncoder().encode('<html>oops</html>');
  const t = context();
  assert.equal(await run(['theme', 'init', 'my-theme'], t.context), 1);
  assert.ok(!(await readdir(dir)).includes('my-theme'));
});

test('help, version and wrong use', async () => {
  let t = context();
  assert.equal(await run(['--help'], t.context), 0);
  assert.match(t.output(), /orisell theme dev/);
  assert.doesNotMatch(t.output(), /npx orisell/);

  t = context();
  assert.equal(await run(['--version'], t.context), 0);
  assert.match(t.output(), /^\d+\.\d+\.\d+/);

  for (const argv of [['nonsense'], ['theme'], ['theme', 'init'], ['login', '--store', 'x'], ['whoami', 'extra'], ['--bogus']]) {
    t = context();
    assert.equal(await run(argv, t.context), 2, argv.join(' '));
    assert.match(t.errors(), /orisell --help/);
  }
});

test('plain http to another computer is refused before anything is sent', async () => {
  const t = testContext({ config, cwd: dir });
  assert.equal(await run(['login', '--server', 'http://admin.orisell.com'], t.context), 1);
  assert.match(t.errors(), /https/);
});
