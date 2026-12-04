// Builds the phone page into `relay/public/`, which the Worker serves at `/pair`.
//
// Hashed file names so the script and styles can be cached for good while the page itself is
// never cached, and a size budget: this is loaded over a phone's connection, on the way to
// approving something that is waiting.
import { build } from "esbuild";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
/** `--app`: the build the phone app bundles (`mobile/dist`, opened as `index.html`), rather than
 *  the one the relay and the gateway serve at `/pair`. Same source, same budget. */
const app = process.argv.includes("--app");
const out = app ? join(here, "..", "..", "mobile", "dist") : join(here, "..", "public");
/** The most the script and styles together may weigh, gzipped. */
const BUDGET = 60 * 1024;
/** What of the desktop app this page is built from, and nothing else of it. */
const SHARED = [/^\.\.\/desktop\/src\/reduce\.ts$/, /^\.\.\/desktop\/src\/delivery\/model\.ts$/, /^\.\.\/desktop\/src\/design\/tokens\.css$/, /^\.\.\/desktop\/src\/fonts\/[^/]+\.woff2$/];

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const result = await build({
  absWorkingDir: join(here, ".."),
  entryPoints: { app: app ? "phone/src/app.tsx" : "phone/src/main.tsx", style: "phone/src/app.css" },
  bundle: true,
  minify: true,
  format: "esm",
  target: ["es2022", "safari16", "chrome110"],
  jsx: "automatic",
  jsxImportSource: "preact",
  loader: { ".woff2": "file" },
  outdir: join(out, "assets"),
  entryNames: "[name]-[hash]",
  assetNames: "[name]-[hash]",
  metafile: true,
  logLevel: "warning",
});

const outputs = Object.keys(result.metafile.outputs);
const named = (suffix) => "/" + relative(out, join(here, "..", outputs.find((file) => file.endsWith(suffix)))).replaceAll("\\", "/");
// The app is an app: a tap is never a zoom, as in any native one. The web page keeps pinch-zoom,
// which a browser reader may need and expects.
const viewport = app ? "width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" : "width=device-width, initial-scale=1, viewport-fit=cover";
const page = readFileSync(join(here, "pair.html"), "utf8").replace("__JS__", named(".js")).replace("__CSS__", named(".css")).replace(/(<meta name="viewport" content=")[^"]*/, `$1${viewport}`);
writeFileSync(join(out, app ? "index.html" : "pair.html"), page);

const strays = Object.keys(result.metafile.inputs).filter((input) => input.startsWith("../") && !SHARED.some((allowed) => allowed.test(input)));
if (strays.length) throw new Error(`The phone page may not be built from: ${strays.join(", ")}`);
// The browser page runs where there is no app around it: a native import builds and then fails.
const native = app ? [] : Object.keys(result.metafile.inputs).filter((input) => input.includes("@tauri-apps"));
if (native.length) throw new Error(`The browser page may not import the app's native code: ${native.join(", ")}`);
const weight = outputs.filter((file) => /\.(js|css)$/.test(file)).reduce((sum, file) => sum + gzipSync(readFileSync(join(here, "..", file))).length, 0);
if (weight > BUDGET) throw new Error(`The phone page is ${weight} bytes gzipped; its budget is ${BUDGET}.`);
console.log(`phone page: ${(weight / 1024).toFixed(1)} KB gzipped of ${BUDGET / 1024}`);
