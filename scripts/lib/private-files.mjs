/**
 * A backup holds pupils' work and staff addresses, so only its owner may read
 * it. `chmod` after creating, because a mode passed to open or mkdir is still
 * cut down by whatever umask the shell happens to have.
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Creates the folder and any missing parent as 0700. Existing ones are left alone. */
export function privateDir(path) {
  if (existsSync(path)) return;
  privateDir(dirname(path));
  mkdirSync(path);
  chmodSync(path, 0o700);
}

export function privateWrite(path, data) {
  writeFileSync(path, data, { mode: 0o600 });
  chmodSync(path, 0o600);
}
