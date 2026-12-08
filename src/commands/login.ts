import { ApiClient, type LoginToken } from '../lib/api.js';
import { connect, osName, type Context } from '../lib/context.js';
import { ApiError, CliError, isTemporary } from '../lib/errors.js';
import { clean, redact } from '../lib/output.js';
import { addressOnServer } from '../lib/server.js';

const cancelled = () => new CliError('Sign-in cancelled.', { exitCode: 130 });

/**
 * Browser approval of a short code (like signing in on a television). No password is ever typed in
 * the terminal; the developer signs in on the Orisell website and approves this computer there.
 */
export async function login(context: Context, options: { noOpen?: boolean } = {}): Promise<void> {
  const { out } = context;
  const connection = await connect(context);
  const { server, api, credentials } = connection;
  const previous = await credentials.get(server);

  const start = await api.loginStart({ name: context.computerName, os: osName() }, context.signal).catch((error) => {
    if (error instanceof ApiError && error.status === 404) {
      throw new CliError(`${server} does not offer sign-in for the command line tool.`, {
        hint: 'Check the server address. It may not be switched on for this server.',
      });
    }
    throw error;
  });
  redact(start.deviceCode);
  const page = addressOnServer(start.verificationUrl, server);
  if (!page) {
    throw new CliError(`The server gave an approval page that is not on ${server}, so it was not opened.`);
  }

  const open = !options.noOpen;
  out.line(`${open ? 'Opening' : 'Open this page:'} ${out.style('cyan', page)}`);
  out.line(`Type this code on that page:   ${out.style('bold', start.userCode)}`);
  const minutes = Math.max(1, Math.round(start.expiresIn / 60));
  out.line(`Only approve if you started this yourself. The code expires in ${minutes} minute${minutes === 1 ? '' : 's'}.`);
  if (open) context.openBrowser(page);
  out.line('Waiting for approval...');

  const result = await waitForApproval(context, api, start.deviceCode, start.interval, start.expiresIn);
  redact(result.token);

  let account = result.account;
  let expiresAt = result.expiresAt;
  if (!account) {
    const me = await new ApiClient({ server, machineId: connection.machineId, token: result.token })
      .me()
      .catch(() => undefined);
    account = me?.account;
    expiresAt ??= me?.expiresAt;
  }
  await credentials.save(server, {
    token: result.token,
    computer: context.computerName,
    ...(account ? { account } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  });

  // A replaced sign-in of this computer is removed on the server too. Best effort.
  if (previous && previous.token !== result.token) {
    await new ApiClient({ server, machineId: connection.machineId, token: previous.token }).logout().catch(() => {});
  }

  out.line(
    `${out.style('green', 'Signed in')}${account ? ` as ${clean(account)}` : ''}. This computer: ${clean(context.computerName)}.`,
  );
  if (context.env['ORISELL_CLI_TOKEN']) {
    out.line('Note: ORISELL_CLI_TOKEN is set, and it is used instead of this sign-in.');
  }
}

async function waitForApproval(
  context: Context,
  api: ApiClient,
  deviceCode: string,
  interval: number,
  expiresIn: number,
): Promise<LoginToken> {
  const deadline = Date.now() + expiresIn * 1000;
  let seconds = interval;
  let troubled = false;
  const expired = () => new CliError('The code expired before it was approved.', { hint: 'Run: orisell login' });
  for (;;) {
    await context.sleep(seconds * 1000, context.signal);
    if (context.signal.aborted) throw cancelled();
    try {
      return await api.loginToken(deviceCode, context.signal);
    } catch (error) {
      if (context.signal.aborted) throw cancelled();
      const code = error instanceof ApiError ? error.code : '';
      if (code === 'DENIED' || code === 'ACCESS_DENIED') {
        throw new CliError('The request was denied in the browser. Nothing was signed in.');
      }
      if (code === 'EXPIRED' || code === 'EXPIRED_TOKEN') throw expired();
      if (code === 'SLOW_DOWN') {
        seconds = Math.min(seconds + 3, 60);
      } else if (error instanceof ApiError && error.status === 429) {
        seconds = Math.min(Math.max(seconds + 3, error.retryAfterSeconds ?? 0), 60);
      } else if (isTemporary(error)) {
        if (!troubled) context.out.line('Cannot reach the server right now; still waiting...');
        troubled = true;
      } else if (code !== 'AUTHORIZATION_PENDING') {
        throw error;
      }
    }
    if (Date.now() >= deadline) throw expired();
  }
}
