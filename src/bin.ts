#!/usr/bin/env node
import { run } from './cli.js';
import { openBrowser } from './lib/browser.js';
import { computerName, sleep, type Context } from './lib/context.js';
import { Output } from './lib/output.js';

const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
if (major < 22) {
  process.stderr.write(`Orisell needs Node.js 22 or newer. You have ${process.versions.node}.\n`);
  process.exit(1);
}

const stop = new AbortController();
let interrupts = 0;
const interrupt = () => {
  interrupts += 1;
  if (interrupts > 1) process.exit(130); // a second Ctrl+C stops at once
  stop.abort();
};
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);

const context: Context = {
  env: process.env,
  cwd: process.cwd(),
  out: new Output({ out: process.stdout, err: process.stderr, env: process.env }),
  signal: stop.signal,
  openBrowser,
  sleep,
  computerName: computerName(),
};

const code = await run(process.argv.slice(2), context);
// Let open connections close by themselves; do not cut off buffered output.
if (code !== 0) process.exitCode = code;
