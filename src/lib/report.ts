import { ApiError, CliError, NetworkError } from './errors.js';
import type { Output } from './output.js';
import { clean } from './output.js';

/** Turns any failure into a few plain lines. No stack traces, no internal details. */
export function explain(error: unknown, server?: string): { message: string; hint?: string } {
  if (error instanceof CliError) {
    return { message: error.message, ...(error.hint ? { hint: error.hint } : {}) };
  }
  if (error instanceof NetworkError) {
    return { message: error.message, hint: 'Check your internet connection and the server address.' };
  }
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return {
        message: 'Your sign-in is no longer valid (it expired or was removed).',
        hint: `Run: orisell login${server ? ` --server ${server}` : ''}`,
      };
    }
    if (error.status === 426) {
      return {
        message: 'This version of the tool is too old for the server.',
        hint: 'Update with: npm install -g @orisell/cli@latest',
      };
    }
    if (error.status === 429) {
      const wait = error.retryAfterSeconds;
      return { message: `Too many requests. Try again ${wait ? `in ${wait} seconds` : 'in a few minutes'}.` };
    }
    // These two come with a message written for the developer.
    if (error.code === 'CLI_DISABLED' || error.code === 'INSUFFICIENT_STORAGE') return { message: clean(error.message) };
    if (error.status >= 500) return { message: `The server had a problem (${error.status}). Try again shortly.` };
    return { message: clean(error.message) };
  }
  return { message: `Unexpected error: ${clean((error as Error)?.message ?? error)}` };
}

export function printError(out: Output, error: unknown, server?: string): void {
  const { message, hint } = explain(error, server);
  out.error(`${out.style('red', 'Error:')} ${clean(message)}`);
  if (hint) out.error(`       ${clean(hint)}`);
}
