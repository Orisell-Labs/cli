/** The built program (dist/bin.js), started the way a developer starts it. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FAKE_TOKEN, FakeServer } from './fake-server.js';
import { SAMPLE_THEME, removeDir, signIn, tempDir, until, writeFiles } from './helpers.js';

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const bin = path.join(project, 'dist', 'bin.js');

let dir: string;
let server: FakeServer;

beforeEach(async () => {
  dir = await tempDir();
  server = await new FakeServer().listen();
});
afterEach(async () => {
  await server.close();
  await removeDir(dir);
});

function start(args: string[]) {
  const child = spawn(process.execPath, [bin, ...args], {
    cwd: dir,
    env: { ...process.env, ORISELL_CONFIG_DIR: path.join(dir, 'config'), ORISELL_SERVER: server.url, ORISELL_CLI_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const exit = new Promise<number | null>((resolve) => child.on('close', (code) => resolve(code)));
  return { child, exit, output: () => output };
}

test('commands finish by themselves with the right exit code and no token in the output', async () => {
  await signIn(path.join(dir, 'config'), server);
  for (const [args, code, expected] of [
    [['--version'], 0, /^\d+\.\d+\.\d+/],
    [['whoami'], 0, /dev@example\.com/],
    [['store', 'list'], 0, /blue-lamp-test/],
    [['theme', 'init', 'fresh'], 0, /Created fresh\//],
    [['bogus'], 2, /Unknown command/],
    [['logout'], 0, /Signed out/],
    [['whoami'], 1, /not signed in/],
  ] as const) {
    const run = start([...args]);
    assert.equal(await run.exit, code, `${args.join(' ')}: ${run.output()}`);
    assert.match(run.output(), expected);
    assert.ok(!run.output().includes(FAKE_TOKEN));
    assert.doesNotMatch(run.output(), /Warning:|at .*\(.*:\d+:\d+\)/);
  }
});

test('theme dev runs as a program and picks up a save', async () => {
  await signIn(path.join(dir, 'config'), server);
  await writeFiles(dir, SAMPLE_THEME);
  const run = start(['theme', 'dev', '--no-open']);
  try {
    await until(() => run.output().includes('Watching for changes'), 'the start', 20_000);
    await writeFiles(dir, { 'sections/hero.ori': 'from the program' });
    await until(() => /updated\s+sections\/hero\.ori\s+reloaded/.test(run.output()), 'the save', 20_000);
  } finally {
    run.child.kill('SIGINT');
    await run.exit;
  }
  if (process.platform !== 'win32') assert.match(run.output(), /Stopped\./);
});
