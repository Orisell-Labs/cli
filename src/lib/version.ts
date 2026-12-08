import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

let cached: string | undefined;

/** The version from package.json, which sits two folders above this file in the installed package. */
export function version(): string {
  if (cached) return cached;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i += 1) {
    try {
      const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (pkg.name === '@orisell/cli' && pkg.version) {
        cached = pkg.version;
        return cached;
      }
    } catch {
      // keep looking one folder up
    }
    dir = path.dirname(dir);
  }
  cached = '0.0.0';
  return cached;
}
