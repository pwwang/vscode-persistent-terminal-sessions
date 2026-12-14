import fs from 'node:fs';
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');
const daemonOnly = process.argv.includes('--daemon-only');

/** @type {esbuild.BuildOptions} */
const sharedOptions = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

/** @type {esbuild.BuildOptions} */
const extensionConfig = {
  ...sharedOptions,
  entryPoints: ['src/extension/extension.ts'],
  outfile: 'dist/extension.js',
  external: ['vscode'],
};

/** @type {esbuild.BuildOptions} */
const daemonConfig = {
  ...sharedOptions,
  entryPoints: ['src/daemon/main.ts'],
  outfile: 'dist/daemon.js',
  external: ['node-pty'],
};

async function main() {
  const configs = [daemonConfig];
  if (!daemonOnly && fs.existsSync('src/extension/extension.ts')) {
    configs.unshift(extensionConfig);
  }

  if (watch) {
    const contexts = await Promise.all(configs.map((cfg) => esbuild.context(cfg)));
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    console.log('[esbuild] watching bundles...');
    return;
  }

  await Promise.all(configs.map((cfg) => esbuild.build(cfg)));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
