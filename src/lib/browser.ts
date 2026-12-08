import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

/**
 * Opens a web address in the default browser without a shell, so characters in the address cannot
 * run anything. Callers pass only addresses already checked with addressOnServer().
 */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[] } | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
  const href = parsed.href;
  if (platform === 'win32') {
    // Full path: Windows would otherwise look in the current (theme) folder for the program first.
    const root = env['SystemRoot'] || env['SYSTEMROOT'] || 'C:\\Windows';
    return { command: path.win32.join(root, 'System32', 'rundll32.exe'), args: ['url.dll,FileProtocolHandler', href] };
  }
  if (platform === 'darwin') return { command: '/usr/bin/open', args: [href] };
  return { command: 'xdg-open', args: [href] };
}

export function openBrowser(url: string): void {
  const run = browserCommand(url);
  if (!run) return;
  try {
    const child = spawn(run.command, run.args, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      cwd: os.homedir(), // never the theme folder
    });
    child.on('error', () => {
      // The address is also printed, so nothing more is needed.
    });
    child.unref();
  } catch {
    // as above
  }
}
