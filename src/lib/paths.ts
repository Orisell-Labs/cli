/**
 * Which files belong to a theme. These are the platform's public upload rules, used to decide what
 * may leave this computer. The real checks always happen on the server; the theme engine and theme
 * checker are not part of this tool.
 */

export const THEME_FOLDERS = ['layouts', 'sections', 'blocks', 'snippets', 'templates', 'groups', 'assets', 'locales'];

/** Parts of a downloaded theme package that development sync does not send. */
export const PACKAGE_ONLY = ['customization', 'manifest.json'];

const EXTENSIONS = new Set([
  '.ori', '.html', '.json', '.css', '.js', '.svg', '.png', '.jpg', '.jpeg',
  '.webp', '.gif', '.ico', '.woff', '.woff2', '.txt', '.md',
]);

const MAX_PATH_BYTES = 200;

export const LIMITS = {
  files: 1000,
  totalBytes: 32 * 1024 * 1024,
  zipBytes: 16 * 1024 * 1024,
  templateBytes: 512 * 1024,
  jsonBytes: 1024 * 1024,
  otherBytes: 8 * 1024 * 1024,
  batchFiles: 200,
  /** One change batch, leaving room for the multipart framing under the server's 16 MB. */
  batchBytes: 15 * 1024 * 1024,
} as const;

const RESERVED = new Set([
  'con', 'prn', 'aux', 'nul',
  'com0', 'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt0', 'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
]);

export function extensionOf(rel: string): string {
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

export function maxBytesFor(rel: string): number {
  const ext = extensionOf(rel);
  if (ext === '.ori' || ext === '.html') return LIMITS.templateBytes;
  if (ext === '.json') return LIMITS.jsonBytes;
  return LIMITS.otherBytes;
}

/** Files and folders that are never part of a theme and are skipped without a message. */
export function isIgnoredName(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    name.startsWith('.') ||
    lower === 'node_modules' ||
    lower === '__macosx' ||
    lower === 'thumbs.db' ||
    lower === 'desktop.ini' ||
    name.endsWith('~') ||
    (name.startsWith('#') && name.endsWith('#')) ||
    lower.endsWith('.swp') ||
    lower.endsWith('.swx') ||
    lower.endsWith('.swo') ||
    lower.endsWith('.tmp') ||
    lower.endsWith('___jb_tmp___') ||
    lower.endsWith('___jb_old___')
  );
}

/** Why a relative path (with forward slashes) is unsafe, or undefined when it is fine. */
export function unsafePathReason(rel: string): string | undefined {
  if (rel === '' || Buffer.byteLength(rel, 'utf8') > MAX_PATH_BYTES) return 'the path is empty or longer than 200 characters';
  if (rel.startsWith('/') || rel.includes('\\') || rel.includes(':')) return 'the name has a colon or a backslash';
  if (/[\u0000-\u001F\u007F-\u009F]/.test(rel)) return 'the name has a control character';
  // Characters that some systems forbid, and invisible ones that can disguise a name.
  if (/[<>"|?*\p{Cf}\p{Zl}\p{Zp}]/u.test(rel)) return 'the name has a character that is not allowed in a file name';
  for (const part of rel.split('/')) {
    if (part.startsWith(' ')) return 'a name starts with a space';
    if (part === '' || part === '.' || part === '..') return 'the path is not a plain relative path';
    if (part.endsWith('.') || part.endsWith(' ')) return 'a name ends with a dot or a space';
    const stem = part.toLowerCase().split('.')[0]!.trimEnd();
    if (RESERVED.has(stem)) return 'the name is reserved by Windows';
  }
  return undefined;
}

export type PathVerdict =
  | { ok: true }
  /** reason is undefined for things that are expected and not worth a message. */
  | { ok: false; reason?: string };

/** May this path, relative to the theme folder, be sent to the server? */
export function checkThemePath(rel: string): PathVerdict {
  const parts = rel.split('/');
  if (parts.some(isIgnoredName)) return { ok: false };
  const unsafe = unsafePathReason(rel);
  if (unsafe) return { ok: false, reason: unsafe };
  const top = parts[0]!;
  if (parts.length === 1) {
    return top === 'theme.json' ? { ok: true } : { ok: false };
  }
  if (!THEME_FOLDERS.includes(top)) return { ok: false };
  if (!EXTENSIONS.has(extensionOf(rel))) return { ok: false, reason: 'this file type is not allowed in a theme' };
  return { ok: true };
}

/**
 * A last safety net: content that looks like a secret is never sent, whatever the file is called.
 * Files in assets/ are public once uploaded.
 */
export function secretReason(rel: string, data: Uint8Array): string | undefined {
  const name = rel.slice(rel.lastIndexOf('/') + 1).toLowerCase();
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.|$)/.test(name)) return 'it looks like a private key';
  if (name === 'credentials.json') return 'a file with this name usually holds passwords or keys';
  const content = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('latin1');
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(content)) return 'it contains a private key';
  if (/orisell_cli_[A-Za-z0-9]{8}_[A-Za-z0-9_-]{20,}/.test(content)) return 'it contains an Orisell sign-in token';
  return undefined;
}
