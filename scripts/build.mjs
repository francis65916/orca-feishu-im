import { existsSync } from 'node:fs';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { larkSdkHandshakePatch } from '../src/feishu/lark-sdk-handshake-patch.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(scriptDir, '..');
const checkOnly = process.argv.includes('--check');

function resolveBuildNodeModules() {
  const candidates = [
    process.env.ORCA_FEISHU_BUILD_NODE_MODULES,
    join(rootDir, 'node_modules'),
    join(homedir(), '.cache', 'orca-feishu-im-build', 'node_modules'),
    join(tmpdir(), 'orca-feishu-im-deps', 'node_modules'),
    '/tmp/orca-feishu-im-deps/node_modules',
  ].filter(Boolean);

  for (const dir of candidates) {
    if (existsSync(join(dir, 'esbuild', 'package.json'))
      && existsSync(join(dir, '@larksuiteoapi', 'node-sdk', 'package.json'))
      && existsSync(join(dir, 'qrcode', 'package.json'))) {
      return dir;
    }
  }
  throw new Error(
    'Build dependencies (esbuild, @larksuiteoapi/node-sdk, qrcode) not found.\n'
    + 'Run `npm run deps:install` (installs outside the plugin directory so Orca stays under its 50 MiB limit)\n'
    + 'or run `npm install` temporarily before building and remove `node_modules` afterward.',
  );
}

const nodeModulesDir = resolveBuildNodeModules();
const req = createRequire(join(nodeModulesDir, '_resolver.js'));
const { build } = req('esbuild');

const workerOut = resolve(rootDir, 'dist/worker.mjs');
const panelOut = resolve(rootDir, 'panel/app.js');

const workerBuildOptions = {
  entryPoints: [resolve(rootDir, 'src/worker/index.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: ['node22'],
  mainFields: ['module', 'main'],
  nodePaths: [nodeModulesDir],
  plugins: [larkSdkHandshakePatch],
  outfile: workerOut,
  banner: {
    js: [
      "import { createRequire as __orcaFeishuCreateRequire } from 'node:module';",
      "import { dirname as __orcaFeishuDirname } from 'node:path';",
      "import { fileURLToPath as __orcaFeishuFileURLToPath } from 'node:url';",
      'const require = __orcaFeishuCreateRequire(import.meta.url);',
      'const __filename = __orcaFeishuFileURLToPath(import.meta.url);',
      'const __dirname = __orcaFeishuDirname(__filename);',
    ].join('\n'),
  },
  sourcemap: false,
  minify: true,
  legalComments: 'eof',
};

const panelBuildOptions = {
  entryPoints: [resolve(rootDir, 'src/panel/app.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  nodePaths: [nodeModulesDir],
  outfile: panelOut,
  sourcemap: false,
  minify: true,
  legalComments: 'eof',
};

if (checkOnly) {
  const [workerResult, panelResult] = await Promise.all([
    build({ ...workerBuildOptions, write: false }),
    build({ ...panelBuildOptions, write: false }),
  ]);

  const targets = [
    { label: 'dist/worker.mjs', path: workerOut, expected: Buffer.from(workerResult.outputFiles[0].contents) },
    { label: 'panel/app.js', path: panelOut, expected: Buffer.from(panelResult.outputFiles[0].contents) },
  ];

  const drifts = [];
  for (const target of targets) {
    if (!existsSync(target.path)) {
      drifts.push(`${target.label}: missing on disk (expected ${target.expected.length} bytes)`);
      continue;
    }
    const actual = await readFile(target.path);
    if (Buffer.compare(actual, target.expected) !== 0) {
      drifts.push(
        `${target.label}: out of sync with src/ (disk=${actual.length} bytes, fresh=${target.expected.length} bytes)`,
      );
    }
  }

  if (drifts.length > 0) {
    console.error('Build freshness check FAILED:\n' + drifts.map((d) => `  - ${d}`).join('\n'));
    console.error('Run `npm run build` to refresh build artifacts.');
    process.exit(1);
  }
  console.log('Build freshness check OK: dist/worker.mjs and panel/app.js match src/ byte-for-byte.');
  process.exit(0);
}

await mkdir(dirname(workerOut), { recursive: true });
await mkdir(dirname(panelOut), { recursive: true });

await build(workerBuildOptions);
await build(panelBuildOptions);

const workerStats = await stat(workerOut);
const panelStats = await stat(panelOut);
console.log(
  `Built dist/worker.mjs (${(workerStats.size / 1024).toFixed(1)} KiB) and panel/app.js (${(panelStats.size / 1024).toFixed(1)} KiB)`,
);
