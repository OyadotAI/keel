// Stage the phone page beside the app. The gateway serves it to a phone on the same network
// (crates/keel/src/gateway/page.rs), so it ships as a resource. Its source and build are the
// relay's (relay/phone), because the relay serves the same page for 4G.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const relay = fileURLToPath(new URL('../../relay/', import.meta.url));
const out = fileURLToPath(new URL('../src-tauri/phone/', import.meta.url));
const windows = process.platform === 'win32';

// The relay is its own package: a checkout that has only built the desktop has not installed it.
// `pnpm.cmd` is a batch file, and Node runs one only through the shell.
if (!existsSync(`${relay}node_modules/esbuild`)) {
  execFileSync(windows ? 'pnpm.cmd' : 'pnpm', ['install', '--frozen-lockfile', '--silent'], { cwd: relay, stdio: 'inherit', shell: windows });
}
// Node itself never through the shell: on Windows it lives in `C:\Program Files`, and the shell
// splits that path at the space ("'C:\Program' is not recognized", the 0.4.110 build).
execFileSync(process.execPath, ['phone/build.mjs'], { cwd: relay, stdio: 'inherit' });
rmSync(out, { recursive: true, force: true });
cpSync(`${relay}public`, out, { recursive: true });
