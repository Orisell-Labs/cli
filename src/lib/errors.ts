/** A problem that is explained to the developer in plain English, without a stack trace. */
export class CliError extends Error {
  readonly hint: string | undefined;
  readonly exitCode: number;

  constructor(message: string, options: { hint?: string; exitCode?: number } = {}) {
    super(message);
    this.name = 'CliError';
    this.hint = options.hint;
    this.exitCode = options.exitCode ?? 1;
  }
}

/** The server answered with an error. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds: number | undefined;
  readonly body: unknown;

  constructor(
    status: number,
    code: string,
    message: string,
    options: { retryAfterSeconds?: number; body?: unknown } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.body = options.body;
  }
}

/** The server could not be reached, or the connection broke. Safe to try again. */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

/** True for failures that may go away by themselves. */
export function isTemporary(error: unknown): boolean {
  if (error instanceof NetworkError) return true;
  if (error instanceof ApiError) {
    if (error.code === 'CLI_DISABLED') return false; // switched off: retrying does not help
    return error.status === 429 || error.status === 408 || (error.status >= 500 && error.status !== 501);
  }
  return false;
}
