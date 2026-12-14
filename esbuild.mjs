import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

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
  if (watch) {
    const [extCtx, daemonCtx] = await Promise.all([
      esbuild.context(extensionConfig),
      esbuild.context(daemonConfig),
    ]);
    await Promise.all([extCtx.watch(), daemonCtx.watch()]);
    console.log('[esbuild] watching extension and daemon bundles...');
    return;
  }

  await Promise.all([
    esbuild.build(extensionConfig),
    esbuild.build(daemonConfig),
  ]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
