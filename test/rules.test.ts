import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventParser, type ServerEvent } from '../src/lib/events.js';
import { Output, clean, redact } from '../src/lib/output.js';
import { checkThemePath, secretReason, unsafePathReason } from '../src/lib/paths.js';
import { addressOnServer, normalizeServer, resolveServer } from '../src/lib/server.js';
import { browserCommand } from '../src/lib/browser.js';
import { isUnwatched } from '../src/lib/watch.js';
import path from 'node:path';

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const RLO = String.fromCharCode(0x202e);

test('only theme files may be sent', () => {
  for (const rel of [
    'theme.json',
    'layouts/base.ori',
    'sections/hero.ori',
    'sections/old.html',
    'blocks/a.ori',
    'snippets/deep/er.ori',
    'templates/home.json',
    'groups/header.json',
    'assets/logo.PNG',
    'assets/font.woff2',
    'locales/en.json',
  ]) {
    assert.deepEqual(checkThemePath(rel), { ok: true }, rel);
  }
});

test('secrets, hidden files, tools and other things are never sent', () => {
  for (const rel of [
    '.env',
    'assets/.env',
    '.git/config',
    '.orisell.json',
    'node_modules/x/index.js',
    'assets/node_modules/x.js',
    'package.json',
    'README.md',
    'manifest.json',
    'customization/draft.json',
    'secret/key.json',
    'assets/server.pem',
    'assets/server.key',
    'assets/a.exe',
    'assets/video.mp4',
    'assets/.DS_Store',
    'assets/Thumbs.db',
    'sections/hero.ori~',
    'sections/.hero.ori.swp',
    'sections/hero.ori.tmp',
    'sections/#hero.ori#',
    'assets/../../outside.css',
    '../theme.json',
    '/etc/passwd',
    'assets/con.css',
    'assets/a\\b.css',
    'assets/a:b.css',
    'assets/trailing.css ',
    'assets/ leading.css',
    'assets/what?.css',
    'assets/a|b.css',
    `assets/in${String.fromCharCode(0x200d)}visible.css`,
    `assets/line${String.fromCharCode(0x2028)}sep.css`,
    `assets/${'a'.repeat(200)}.css`,
    'assets/new\nline.css',
  ]) {
    assert.equal(checkThemePath(rel).ok, false, JSON.stringify(rel));
  }
  assert.ok(unsafePathReason(`assets/${'a'.repeat(260)}.css`));
});

test('content that looks like a secret is held back', () => {
  const data = (text: string) => Buffer.from(text);
  assert.ok(secretReason('assets/notes.txt', data('-----BEGIN RSA PRIVATE KEY-----\nabc')));
  assert.ok(secretReason('assets/notes.txt', data('-----BEGIN PRIVATE KEY-----')));
  assert.ok(secretReason('assets/id_rsa.txt', data('x')));
  assert.ok(secretReason('assets/credentials.json', data('{}')));
  assert.ok(secretReason('assets/a.js', data(`const t = "orisell_cli_abcd1234_${'x'.repeat(43)}"`)));
  assert.equal(secretReason('assets/theme.css', data('.private-key { color: red }')), undefined);
  assert.equal(secretReason('sections/hero.ori', data('<h1>orisell_cli_ docs</h1>')), undefined);
});

test('the watcher looks only at theme files', () => {
  const root = path.resolve('some-theme');
  const watched = (rel: string) => !isUnwatched(root, path.join(root, ...rel.split('/')));
  assert.ok(watched('theme.json'));
  assert.ok(watched('assets'));
  assert.ok(watched('sections/hero.ori'));
  assert.equal(watched('node_modules'), false);
  assert.equal(watched('.git/HEAD'), false);
  assert.equal(watched('README.md'), false);
  assert.equal(watched('sections/.hero.ori.swp'), false);
  assert.equal(isUnwatched(root, root), false);
});

test('https is required except on this computer', () => {
  assert.equal(normalizeServer('https://admin.orisell.com/'), 'https://admin.orisell.com');
  assert.equal(normalizeServer('http://localhost:8080'), 'http://localhost:8080');
  assert.equal(normalizeServer('http://127.0.0.1:9'), 'http://127.0.0.1:9');
  assert.equal(normalizeServer('http://[::1]:9'), 'http://[::1]:9');
  for (const bad of [
    'http://admin.orisell.com',
    'http://localhost.evil.example',
    'http://127.0.0.1.evil.example',
    'ftp://admin.orisell.com',
    'https://user:pass@admin.orisell.com',
    'https://admin.orisell.com/path',
    'https://admin.orisell.com/?x=1',
    'admin.orisell.com',
  ]) {
    assert.throws(() => normalizeServer(bad), Error, bad);
  }
});

test('the server address comes from the flag, the environment or the own config, in that order', () => {
  assert.equal(resolveServer(undefined, {}, undefined), 'https://admin.orisell.com');
  assert.equal(resolveServer(undefined, {}, 'https://c.example'), 'https://c.example');
  assert.equal(resolveServer(undefined, { ORISELL_SERVER: 'https://e.example' }, 'https://c.example'), 'https://e.example');
  assert.equal(resolveServer('https://f.example', { ORISELL_SERVER: 'https://e.example' }, undefined), 'https://f.example');
});

test('only pages on the configured server are opened', () => {
  const server = 'https://admin.orisell.com';
  assert.equal(addressOnServer(`${server}/developers/cli/approve`, server), `${server}/developers/cli/approve`);
  assert.equal(addressOnServer('/s/a/?dev=b', server), `${server}/s/a/?dev=b`);
  for (const bad of [
    'https://evil.example/approve',
    'http://admin.orisell.com/approve',
    'https://admin.orisell.com.evil.example/',
    'https://admin.orisell.com:444/',
    'https://x@admin.orisell.com/',
    '//evil.example/x',
    'javascript:alert(1)',
    'file:///c:/windows',
    '',
    undefined,
    5,
  ]) {
    const got = addressOnServer(bad, server);
    assert.ok(got === undefined || (bad === '' && got === `${server}/`), String(bad));
  }
  // A local server: the admin app may run on another port of this computer.
  assert.equal(addressOnServer('http://localhost:5173/x', 'http://localhost:8080'), 'http://localhost:5173/x');
  assert.equal(addressOnServer('https://evil.example/x', 'http://localhost:8080'), undefined);
});

test('the browser is started without a shell', () => {
  const address = 'https://admin.orisell.com/s/a/?dev=b&x=1';
  const windows = browserCommand(address, 'win32', { SystemRoot: 'C:\\Windows' })!;
  assert.equal(windows.command, 'C:\\Windows\\System32\\rundll32.exe');
  assert.deepEqual(windows.args, ['url.dll,FileProtocolHandler', address]);
  assert.equal(browserCommand(address, 'darwin')!.command, '/usr/bin/open');
  assert.equal(browserCommand(address, 'linux')!.command, 'xdg-open');
  assert.equal(browserCommand('file:///etc/passwd', 'linux'), undefined);
});

test('server text cannot control the terminal', () => {
  assert.equal(clean(`a${ESC}[2Jb${ESC}]0;title${BEL}c\r\nd${RLO}e`), 'abc de');
  let written = '';
  const out = new Output({ out: { write: (t: string) => (written += t), isTTY: true }, err: { write: () => {} } });
  out.line(`${out.style('red', `x${ESC}[2Ky`)} z${ESC}[1A${ESC}[999D`);
  assert.ok(!written.includes(`${ESC}[2K`) && !written.includes(`${ESC}[1A`) && !written.includes('999D'));
  assert.ok(written.includes('xy'));
});

test('tokens are never written out', () => {
  let written = '';
  const sink = { write: (t: string) => (written += t) };
  const out = new Output({ out: sink, err: sink });
  redact('plain-secret-value');
  out.line('a plain-secret-value b');
  out.error(`orisell_cli_abcd1234_${'s'.repeat(43)}`);
  assert.equal(written, 'a [hidden] b\n[hidden]\n');
});

test('event stream parser handles split chunks, comments and CRLF', () => {
  const events: ServerEvent[] = [];
  const feed = eventParser((event) => events.push(event));
  const text = ': ping\r\n\r\nevent: problem\r\ndata: {"a":1}\r\n\r\ndata: x\ndata: y\n\n';
  for (const ch of text) feed(ch);
  assert.deepEqual(events, [
    { event: 'problem', data: '{"a":1}' },
    { event: 'message', data: 'x\ny' },
  ]);
});
