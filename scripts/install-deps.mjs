import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(scriptDir, '..');
const cacheDir = join(homedir(), '.cache', 'orca-feishu-im-build');

mkdirSync(cacheDir, { recursive: true });
copyFileSync(join(rootDir, 'package.json'), join(cacheDir, 'package.json'));

const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const res = spawnSync(npmBin, ['install', '--prefix', cacheDir, '--no-bin-links'], {
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

if (res.error) {
  console.error(`Failed to run ${npmBin}:`, res.error.message);
  process.exit(1);
}
process.exit(res.status ?? 0);
