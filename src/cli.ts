import { parseArgs } from 'node:util';
import { login } from './commands/login.js';
import { logout } from './commands/logout.js';
import { storeList } from './commands/store-list.js';
import { themeDev } from './commands/theme-dev.js';
import { themeInit } from './commands/theme-init.js';
import { whoami } from './commands/whoami.js';
import type { Context } from './lib/context.js';
import { CliError } from './lib/errors.js';
import { printError } from './lib/report.js';
import { version } from './lib/version.js';

export const HELP = `Orisell command line tool for theme developers

Usage: orisell <command> [options]

  orisell login                    Sign in by approving a short code in your browser
  orisell logout                   Sign this computer out
  orisell whoami                   Show the account, server and expiry
  orisell store list               Show your test stores
  orisell theme init <folder>      Start a new theme from the Orisell starter theme
  orisell theme dev                Upload the theme and preview it live on a test store

Options for "theme dev":
  --store <name>     The test store to use (remembered in .orisell.json)
  --path <folder>    The theme folder (default: this folder, or ./theme)
  --no-open          Do not open the browser
  --reset            Replace the development theme with everything in the folder
  --poll             Check files on a timer (network drives, some virtual machines)

Options for every command:
  --server <url>     Orisell server (default https://admin.orisell.com, or ORISELL_SERVER)
  --help             Show this help
  --version          Show the version

Test stores only. Visitors and your active theme are never affected.
No usage data is collected.`;

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  server: { type: 'string' },
  store: { type: 'string' },
  path: { type: 'string' },
  'no-open': { type: 'boolean' },
  reset: { type: 'boolean' },
  poll: { type: 'boolean' },
} as const;

const GLOBAL = ['help', 'version', 'server'];
const ALLOWED: Record<string, string[]> = {
  login: ['no-open'],
  logout: [],
  whoami: [],
  'store list': [],
  'theme init': [],
  'theme dev': ['store', 'path', 'no-open', 'reset', 'poll'],
};

function usage(message: string): CliError {
  return new CliError(message, { hint: 'See: orisell --help', exitCode: 2 });
}

/** Runs one command and returns the exit code. */
export async function run(argv: string[], context: Context): Promise<number> {
  try {
    let parsed;
    try {
      parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
    } catch (error) {
      const message = (error as Error).message.split('. ')[0] ?? 'Unknown option';
      throw usage(`${message.replace(/\.$/, '')}.`);
    }
    const { values, positionals } = parsed;
    if (values.version) {
      context.out.line(version());
      return 0;
    }
    if (values.help || positionals.length === 0 || positionals[0] === 'help') {
      for (const line of HELP.split('\n')) context.out.line(line);
      return 0;
    }

    const [first, second, ...rest] = positionals;
    const two = first === 'store' || first === 'theme';
    const name = two ? `${first} ${second ?? ''}`.trim() : first!;
    const args = two ? rest : positionals.slice(1);
    const allowed = ALLOWED[name];
    if (!allowed) throw usage(`Unknown command: ${name}`);
    for (const key of Object.keys(values)) {
      if (!GLOBAL.includes(key) && !allowed.includes(key)) throw usage(`"orisell ${name}" has no --${key} option.`);
    }
    const wanted = name === 'theme init' ? 1 : 0;
    if (args.length > wanted) throw usage(`Too many words after "orisell ${name}": ${args.slice(wanted).join(' ')}`);
    if (args.length < wanted) throw usage('Say which folder to create: orisell theme init my-theme');

    const withServer: Context = { ...context, ...(values.server ? { serverFlag: values.server } : {}) };
    switch (name) {
      case 'login':
        await login(withServer, { noOpen: values['no-open'] === true });
        break;
      case 'logout':
        await logout(withServer);
        break;
      case 'whoami':
        await whoami(withServer);
        break;
      case 'store list':
        await storeList(withServer);
        break;
      case 'theme init':
        await themeInit(withServer, args[0]!);
        break;
      case 'theme dev':
        await themeDev(withServer, {
          ...(values.store !== undefined ? { store: values.store } : {}),
          ...(values.path !== undefined ? { path: values.path } : {}),
          noOpen: values['no-open'] === true,
          reset: values.reset === true,
          poll: values.poll === true,
        });
        break;
    }
    return 0;
  } catch (error) {
    if (context.signal.aborted) return 130;
    printError(context.out, error);
    return error instanceof CliError ? error.exitCode : 1;
  }
}
