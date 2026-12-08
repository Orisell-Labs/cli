import assert from 'node:assert/strict';
import { lstat, mkdir, readFile, readdir, rm, stat, symlink, writeFile, chmod } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { CredentialStore, configDir } from '../src/lib/credentials.js';
import { findThemeFolder, readProjectStore, writeProjectStore } from '../src/lib/project-config.js';
import { ThemeFolder } from '../src/lib/scan.js';
import { extractThemeZip, makeZip } from '../src/lib/zip.js';
import { SAMPLE_THEME, removeDir, tempDir, writeFiles } from './helpers.js';
import { starterZip } from './fake-server.js';

let dir: string;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await removeDir(dir);
});

/** Directory links need no special rights on Windows when made as junctions. */
const linkDir = (target: string, link: string) => symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');

async function linkFile(target: string, link: string): Promise<boolean> {
  try {
    await symlink(target, link, 'file');
    return true;
  } catch (error) {
    // Windows without developer mode refuses file links.
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  }
}

test('scanning sends theme files only, with forward slashes', async () => {
  const theme = path.join(dir, 'theme');
  await writeFiles(theme, {
    ...SAMPLE_THEME,
    '.env': 'KEY=1',
    '.orisell.json': '{}',
    'node_modules/a/index.js': 'x',
    'README.md': 'x',
    'package.json': '{}',
    'manifest.json': '{}',
    'assets/.hidden.css': 'x',
    'assets/server.pem': 'x',
    'assets/key.txt': '-----BEGIN PRIVATE KEY-----',
    'sections/hero.ori~': 'x',
  });
  const scan = await (await ThemeFolder.open(theme)).scan();
  assert.deepEqual([...scan.files.keys()].sort(), Object.keys(SAMPLE_THEME).sort());
  assert.deepEqual(scan.outside.sort(), ['README.md', 'package.json']);
  assert.deepEqual(scan.skipped.map((s) => s.path).sort(), ['assets/key.txt', 'assets/server.pem']);
  assert.ok(scan.isHeld('assets/key.txt'), 'a held file must not be deleted on the server');
});

test('links out of the folder are never followed', async () => {
  const theme = path.join(dir, 'theme');
  const outside = path.join(dir, 'private');
  await writeFiles(theme, SAMPLE_THEME);
  await writeFiles(outside, { 'secret.txt': 'top secret', 'more.css': 'x' });
  await linkDir(outside, path.join(theme, 'assets', 'linked'));
  await linkDir(outside, path.join(theme, 'blocks'));
  const fileLinked = await linkFile(path.join(outside, 'secret.txt'), path.join(theme, 'assets', 'note.txt'));

  const folder = await ThemeFolder.open(theme);
  const scan = await folder.scan();
  assert.deepEqual([...scan.files.keys()].sort(), Object.keys(SAMPLE_THEME).sort());
  assert.ok(scan.skipped.some((s) => s.path === 'assets/linked' && /link/.test(s.reason)));
  assert.ok(scan.skipped.some((s) => s.path === 'blocks'));
  // Reading through a link by name is refused too.
  assert.equal(await folder.read('assets/linked/secret.txt'), undefined);
  assert.equal(await folder.read('blocks/more.css'), undefined);
  if (fileLinked) assert.equal(await folder.read('assets/note.txt'), undefined);
  assert.equal(await folder.read('../private/secret.txt'), undefined);
});

test('files that are too large are held back, not deleted', async () => {
  await writeFiles(dir, {
    ...SAMPLE_THEME,
    'sections/big.ori': 'a'.repeat(512 * 1024 + 1),
    'templates/big.json': 'a'.repeat(1024 * 1024 + 1),
    'assets/ok.css': 'a'.repeat(1024 * 1024 + 1),
  });
  const scan = await (await ThemeFolder.open(dir)).scan();
  assert.ok(!scan.files.has('sections/big.ori'));
  assert.ok(!scan.files.has('templates/big.json'));
  assert.ok(scan.files.has('assets/ok.css'));
  assert.ok(scan.isHeld('sections/big.ori'));
});

test('a theme with too many files is refused', async () => {
  const many: Record<string, string> = { ...SAMPLE_THEME };
  for (let i = 0; i < 1000; i += 1) many[`assets/f${i}.txt`] = 'x';
  await writeFiles(dir, many);
  await assert.rejects((await ThemeFolder.open(dir)).scan(), /more than 1000 files/);
});

test('a changed file gets a new hash, also when the size stays the same', async () => {
  await writeFiles(dir, SAMPLE_THEME);
  const folder = await ThemeFolder.open(dir);
  const first = (await folder.scan()).files.get('sections/hero.ori')!.hash;
  await writeFile(path.join(dir, 'sections', 'hero.ori'), '<h1>Howdy</h1>');
  folder.invalidate('sections/hero.ori');
  assert.notEqual((await folder.scan()).files.get('sections/hero.ori')!.hash, first);
});

test('the upload ZIP has plain forward-slash names and is not refused as a bomb', () => {
  const files = [
    { path: 'theme.json', data: strToU8('{}') },
    { path: 'assets/big.css', data: new Uint8Array(4 * 1024 * 1024) },
  ];
  const zip = makeZip(files);
  assert.deepEqual(Object.keys(unzipSync(zip)).sort(), ['assets/big.css', 'theme.json']);
  assert.ok((4 * 1024 * 1024) / zip.byteLength <= 100, 'compression ratio must stay under the platform limit');
});

test('the starter is unpacked, with a wrapper folder removed and strangers left out', async () => {
  const target = path.join(dir, 'new');
  const result = await extractThemeZip(starterZip('starter/'), target);
  assert.ok(result.written.includes('theme.json'));
  assert.ok((await stat(path.join(target, 'layouts', 'base.ori'))).isFile());

  const other = path.join(dir, 'other');
  const zip = zipSync({ 'theme.json': strToU8('{}'), '.env': strToU8('x'), 'run.sh': strToU8('x') });
  const second = await extractThemeZip(zip, other);
  assert.deepEqual(await readdir(other), ['theme.json']);
  assert.deepEqual(second.ignored.sort(), ['.env', 'run.sh']);
});

test('a hostile starter archive writes nothing', async () => {
  for (const name of ['../evil.css', 'assets/../../evil.css', '/abs.css', 'assets\\evil.css', 'C:/evil.css']) {
    const target = path.join(dir, 'target');
    const zip = zipSync({ 'theme.json': strToU8('{}'), [name]: strToU8('x') });
    await assert.rejects(extractThemeZip(zip, target), /unsafe file name/, name);
    await assert.rejects(lstat(target), { code: 'ENOENT' }, name);
  }
  await assert.rejects(extractThemeZip(strToU8('not a zip'), path.join(dir, 't')), /not a readable ZIP/);
  await assert.rejects(extractThemeZip(zipSync({ 'a.css': strToU8('x'), 'b/c.css': strToU8('x') }), path.join(dir, 't')), /no theme\.json/);
});

test('unpacking never overwrites a file', async () => {
  await writeFiles(dir, { 'theme.json': 'mine' });
  await assert.rejects(extractThemeZip(starterZip(), dir));
  assert.equal(await readFile(path.join(dir, 'theme.json'), 'utf8'), 'mine');
});

test('the theme folder is this one or ./theme', async () => {
  await writeFiles(dir, { 'repo/theme/theme.json': '{}', 'plain/theme.json': '{}', 'empty/a.txt': 'x' });
  assert.equal(await findThemeFolder(path.join(dir, 'plain')), path.join(dir, 'plain'));
  assert.equal(await findThemeFolder(path.join(dir, 'repo')), path.join(dir, 'repo', 'theme'));
  await assert.rejects(findThemeFolder(path.join(dir, 'empty')), /No theme found/);
  await mkdir(path.join(dir, 'trap'));
  await linkDir(path.join(dir, 'plain'), path.join(dir, 'trap', 'theme'));
  await assert.rejects(findThemeFolder(path.join(dir, 'trap')), /No theme found/);
});

test('.orisell.json remembers only a store name', async () => {
  await writeProjectStore(dir, 'blue-lamp-test');
  assert.equal(await readProjectStore(dir), 'blue-lamp-test');
  await writeFile(path.join(dir, '.orisell.json'), JSON.stringify({ store: '../../x', server: 'https://evil.example' }));
  assert.equal(await readProjectStore(dir), undefined);
  await rm(path.join(dir, '.orisell.json'));
  assert.equal(await readProjectStore(dir), undefined);
});

test('credentials are private, per server, and survive a rewrite', async () => {
  const config = path.join(dir, 'config');
  const store = new CredentialStore(config);
  const id = await store.machineId();
  assert.match(id, /^[0-9a-f]{32}$/);
  await store.save('https://a.example', { token: 'token-a-000000' });
  await store.save('https://b.example', { token: 'token-b-000000' });
  assert.equal(await store.machineId(), id);
  assert.equal((await store.get('https://a.example'))!.token, 'token-a-000000');
  assert.equal(await store.get('https://c.example'), undefined);
  await store.remove('https://a.example');
  assert.deepEqual(await store.signedInServers(), ['https://b.example']);
  assert.deepEqual(await readdir(config), ['credentials.json'], 'no temporary files are left');
  if (process.platform !== 'win32') {
    assert.equal((await stat(store.file)).mode & 0o777, 0o600);
    assert.equal((await stat(config)).mode & 0o777, 0o700);
    await chmod(store.file, 0o644);
    await store.get('https://b.example');
    assert.equal((await stat(store.file)).mode & 0o777, 0o600);
  }
});

test('a damaged credentials file does not echo its content', async () => {
  const store = new CredentialStore(dir);
  await writeFile(store.file, '{"token":"orisell_cli_zzzz');
  await assert.rejects(store.get('https://a.example'), (error: Error) => {
    assert.match(error.message, /damaged/);
    assert.doesNotMatch(error.message, /orisell_cli/);
    return true;
  });
});

test('the config folder is in the home directory on every system', () => {
  assert.equal(configDir({ APPDATA: '/a/Roaming' }, 'win32'), path.join('/a/Roaming', 'orisell'));
  assert.equal(configDir({ HOME: '/home/u' }, 'linux'), path.join('/home/u', '.config', 'orisell'));
  assert.equal(configDir({ HOME: '/Users/u' }, 'darwin'), path.join('/Users/u', '.config', 'orisell'));
  assert.equal(configDir({ HOME: '/home/u', XDG_CONFIG_HOME: 'relative' }, 'linux'), path.join('/home/u', '.config', 'orisell'));
  assert.equal(configDir({ ORISELL_CONFIG_DIR: '/x' }, 'linux'), path.resolve('/x'));
});
