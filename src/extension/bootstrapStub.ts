import { writeBootstrapPayload } from '../common/bootstrapPayload.js';

/**
 * Hidden bootstrap stub, bundled separately to `dist/bootstrapStub.js` and launched by
 * `envCapture.captureBootstrapEnv` in a transient terminal with the VS Code / Electron
 * binary (`ELECTRON_RUN_AS_NODE=1`). It dumps the environment and argv that VS Code
 * prepares for integrated terminals (which includes resolved shell variables, proxy
 * settings, Remote/WSL env, etc.) to the JSON file given as the first argument.
 */
const outPath = process.argv[2];

if (typeof outPath === 'string' && outPath.length > 0) {
  try {
    const payload = JSON.stringify({ env: process.env, argv: process.argv.slice(2) });
    writeBootstrapPayload(outPath, payload);
  } catch {
    process.exit(1);
  }
}

process.exit(0);
