// Stage the phone page beside the app. The gateway serves it to a phone on the same network
// (crates/keel/src/gateway/page.rs), so it ships as a resource. Its source and build are the
// relay's (relay/phone), because the relay serves the same page for 4G.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const relay = fileURLToPath(new URL('../../relay/', import.meta.url));
const out = fileURLToPath(new URL('../src-tauri/phone/', import.meta.url));
const pnpm = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
const run = (command, args) => execFileSync(command, args, { cwd: relay, stdio: 'inherit', shell: process.platform === 'win32' });

// The relay is its own package: a checkout that has only built the desktop has not installed it.
if (!existsSync(`${relay}node_modules/esbuild`)) run(pnpm, ['install', '--frozen-lockfile', '--silent']);
run(process.execPath, ['phone/build.mjs']);
rmSync(out, { recursive: true, force: true });
cpSync(`${relay}public`, out, { recursive: true });
