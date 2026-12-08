import { styleText } from 'node:util';

/**
 * Everything the tool prints goes through here, for two safety rules:
 *  - text that came from the server (or from a file name) cannot move the cursor, change the window
 *    title or fake a line of output: control characters are removed;
 *  - secrets that were registered with redact() are never written, even inside an error message.
 */

// Escape sequences first (so their payload goes too), then any other control or direction-override character.
const ANSI = /(?:\u001B\][\s\S]*?(?:\u0007|\u001B\\|$))|(?:\u001B\[[0-?]*[ -/]*[@-~])|(?:\u001B[@-_])/g;
const CONTROL = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;
const TOKEN_SHAPE = /orisell_cli_[A-Za-z0-9_-]{8,}/g;

const secrets = new Set<string>();

export function redact(secret: string | undefined): void {
  if (secret && secret.length >= 6) secrets.add(secret);
}

/** Removes control characters; line breaks and tabs become one space. */
export function clean(value: unknown, maxLength = 2000): string {
  const text = String(value ?? '')
    .replace(ANSI, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL, '');
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

function hideSecrets(text: string): string {
  let result = text;
  for (const secret of secrets) result = result.split(secret).join('[hidden]');
  return result.replace(TOKEN_SHAPE, '[hidden]');
}

export type Style = 'bold' | 'dim' | 'red' | 'green' | 'yellow' | 'cyan';

export interface Writer {
  write(text: string): unknown;
  isTTY?: boolean;
}

export class Output {
  readonly #out: Writer;
  readonly #err: Writer;
  readonly #color: boolean;
  readonly #now: () => Date;

  constructor(options: { out: Writer; err: Writer; env?: NodeJS.ProcessEnv; now?: () => Date }) {
    this.#out = options.out;
    this.#err = options.err;
    this.#now = options.now ?? (() => new Date());
    const env = options.env ?? {};
    this.#color = Boolean(options.out.isTTY) && !env['NO_COLOR'] && env['TERM'] !== 'dumb';
  }

  /**
   * Styles a piece of text. The text is cleaned first, so server text can be styled safely;
   * line() keeps only the colour codes that this method produced.
   */
  style(style: Style, text: string): string {
    const safe = clean(text);
    return this.#color ? styleText(style, safe, { validateStream: false }) : safe;
  }

  line(text = ''): void {
    this.#out.write(`${this.#safeLine(text)}\n`);
  }

  error(text: string): void {
    this.#err.write(`${this.#safeLine(text)}\n`);
  }

  /** A line that starts with the time of day, as used while watching. */
  event(label: string, text: string, style?: Style): void {
    const now = this.#now();
    const two = (n: number) => String(n).padStart(2, '0');
    const time = `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`;
    const padded = label.padEnd(8);
    this.line(`${time}  ${style ? this.style(style, padded) : padded} ${text}`);
  }

  /** A follow-up line, lined up under the text of event(). */
  detail(text: string): void {
    this.line(`${' '.repeat(19)}${text}`);
  }

  #safeLine(text: string): string {
    // Only simple colour codes (ESC [ digits m) survive; every other control character is dropped.
    const parts = text.split(/(\u001B\[\d{1,3}m)/);
    const safe = parts
      .map((part, i) => (i % 2 === 1 ? (this.#color ? part : '') : part.replace(ANSI, '').replace(CONTROL, ' ')))
      .join('');
    return hideSecrets(safe);
  }
}
