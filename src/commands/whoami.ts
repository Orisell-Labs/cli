import { connectSignedIn, type Context } from '../lib/context.js';
import { clean } from '../lib/output.js';
import { version } from '../lib/version.js';

export function isOlder(current: string, lowest: string): boolean {
  const parts = (v: string) => v.split(/[.+-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
  const a = parts(current);
  const b = parts(lowest);
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}

export async function whoami(context: Context): Promise<void> {
  const { out } = context;
  const { api, server, credential, fromEnvironment } = await connectSignedIn(context);
  const me = await api.me(context.signal);
  const account = me.account ?? credential.account;
  const expires = me.expiresAt ?? credential.expiresAt;
  out.line(`Account   ${account ? clean(account) : 'unknown'}`);
  out.line(`Server    ${server}`);
  if (fromEnvironment) out.line('Sign-in   from ORISELL_CLI_TOKEN');
  else if (credential.computer) out.line(`Computer  ${clean(credential.computer)}`);
  if (expires) out.line(`Expires   ${clean(expires.slice(0, 10))} (also after 30 days without use)`);
  if (me.minCliVersion && isOlder(version(), me.minCliVersion)) {
    out.line(`This tool is too old for the server. Update with: npm install -g @orisell/cli@latest`);
  }
}
