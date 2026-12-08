import { ApiClient } from '../lib/api.js';
import { connect, type Context } from '../lib/context.js';
import { ApiError } from '../lib/errors.js';
import { redact } from '../lib/output.js';

/** Revokes this computer's sign-in on the server and deletes it here. */
export async function logout(context: Context): Promise<void> {
  const { out } = context;
  const { server, credentials, machineId, fromEnvironment } = await connect(context);
  const saved = await credentials.get(server);
  if (fromEnvironment) {
    out.line('Note: ORISELL_CLI_TOKEN is set. Logout only removes the sign-in saved on this computer.');
  }
  if (!saved) {
    out.line(`You are not signed in to ${server} on this computer.`);
    return;
  }
  redact(saved.token);
  let revoked = true;
  try {
    await new ApiClient({ server, machineId, token: saved.token }).logout();
  } catch (error) {
    // 401: the server no longer knows this sign-in, which is what we wanted.
    revoked = error instanceof ApiError && error.status === 401;
  }
  await credentials.remove(server);
  if (revoked) {
    out.line(`Signed out of ${server}.`);
  } else {
    out.line('Removed the sign-in from this computer, but the server could not be told.');
    out.line(`Remove this computer on ${server}/developers/cli so the old sign-in cannot be used.`);
    process.exitCode = 1;
  }
}
