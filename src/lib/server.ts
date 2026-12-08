import { CliError } from './errors.js';

/**
 * Which server the tool talks to. The address only ever comes from the --server flag, the
 * ORISELL_SERVER environment variable or the developer's own config file. It is never read from the
 * theme folder, so that a downloaded theme cannot send the sign-in token somewhere else.
 */
export const DEFAULT_SERVER = 'https://admin.orisell.com';

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '[::1]' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

/** Returns the origin (scheme, host, port) of a server address, or explains why it is not allowed. */
export function normalizeServer(input: string): string {
  const text = input.trim();
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new CliError(`"${text}" is not a server address.`, { hint: `Use a full address such as ${DEFAULT_SERVER}` });
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new CliError('The server address must start with https://');
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    throw new CliError('The server address must use https://. Plain http is only allowed for localhost.');
  }
  if (url.username || url.password) {
    throw new CliError('The server address must not contain a user name or password.');
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new CliError('The server address must not have a path or query. Use only the scheme, host and port.');
  }
  return url.origin;
}

export function resolveServer(flag: string | undefined, env: NodeJS.ProcessEnv, configured: string | undefined): string {
  return normalizeServer(flag || env['ORISELL_SERVER'] || configured || DEFAULT_SERVER);
}

/**
 * Checks an address that the server asked us to show or open (the approval page, the preview).
 * It must be on the configured server: the same https origin. For a server on this computer any
 * loopback address is accepted, because the admin app and the API often use different ports.
 * Returns the normalised address, or undefined when it must not be trusted.
 */
export function addressOnServer(address: unknown, server: string): string | undefined {
  if (typeof address !== 'string' || address.length > 2000) return undefined;
  let url: URL;
  let base: URL;
  try {
    base = new URL(server);
    url = new URL(address, base);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  if (isLoopbackHost(base.hostname)) {
    if (!isLoopbackHost(url.hostname) || (url.protocol !== 'http:' && url.protocol !== 'https:')) return undefined;
    return url.href;
  }
  if (url.protocol !== 'https:' || url.origin !== base.origin) return undefined;
  return url.href;
}
