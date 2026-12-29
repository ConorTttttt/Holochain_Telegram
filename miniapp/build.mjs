/**
 * Rebuilds a Mini App's dist folder from source.
 * Usage: node miniapp/build.mjs <checkout of coasys/holo-web-conductor at d120a111, after `npm ci`> [folder, such as battleship]
 */
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const hwc = resolve(process.argv[2] ?? "");
const here = dirname(fileURLToPath(import.meta.url));
const appFolder = resolve(process.argv[3] ?? here);
const dist = join(appFolder, "dist");
const fromHwc = createRequire(join(hwc, "packages/extension/package.json"));
const { build } = await import(pathToFileURL(join(dirname(fromHwc.resolve("vite/package.json")), "dist/node/index.js")).href);

const modules = join(hwc, "node_modules");
const alias = [
  { find: "@hwc/extension", replacement: join(hwc, "packages/extension/src") },
  { find: "@hwc/shared", replacement: join(hwc, "packages/shared/src") },
  { find: "@hwc/core", replacement: join(hwc, "packages/core/src") },
  { find: "@holo-host/lair", replacement: join(hwc, "packages/lair/src") },
  { find: /^libsodium-wrappers$/, replacement: join(modules, "libsodium-wrappers/dist/modules/libsodium-wrappers.js") },
  { find: /^@holochain\/client$/, replacement: join(hwc, "packages/core/node_modules/@holochain/client/lib/index.js") },
  { find: /^pako$/, replacement: join(modules, "pako/dist/pako.esm.mjs") },
  { find: /^@noble\/hashes\/sha2\.js$/, replacement: join(modules, "@noble/hashes/sha2.js") },
  { find: /^@msgpack\/msgpack$/, replacement: join(modules, "@msgpack/msgpack/dist.esm/index.mjs") },
];

/** Small changes to HWC's source. Each must match exactly, so an update can't silently drop one. */
const patches = [
  {
    // HWC silently falls back to temporary storage, so make the worker say which kind it got
    file: "extension/src/offscreen/ribosome-worker.ts",
    find: "  // Create schema\n  db.exec(SCHEMA_SQL);",
    replace: "  self.postMessage({ type: 'STORAGE', persistent: usingOpfs });\n  db.exec(SCHEMA_SQL);",
    count: 1,
  },
  {
    // The gateway returns these fields in alphabetical order, but they were signed in this order.
    // Without this, every app entry looks forged and history can't be recovered.
    file: "core/src/recovery/chain-recovery.ts",
    find: "entry_type: content.entry_type as SerializableEntryType,",
    replace: `entry_type: ((type: any) => type?.App
            ? { App: { entry_index: type.App.entry_index, zome_index: type.App.zome_index, visibility: type.App.visibility } }
            : type)(content.entry_type) as SerializableEntryType,`,
    count: 2,
  },
  {
    // HWC would send the contents of private entries to the network, not only the fact that they exist
    file: "core/src/dht/produce-ops.ts",
    find: "  const entry = extractEntryFromRecord(record);\n  const signedAction: SignedAction = { data: action, signature };\n  const opEntry = opEntryFromRecordEntry(record.entry);",
    replace: `  const isPrivate = /"visibility":"Private"|"Cap(Grant|Claim)"/.test(
    JSON.stringify(action, (_, value) => (typeof value === "bigint" ? String(value) : value)),
  );
  const entry = isPrivate ? undefined : extractEntryFromRecord(record);
  const signedAction: SignedAction = { data: action, signature };
  const opEntry = isPrivate ? opEntryHidden() : opEntryFromRecordEntry(record.entry);`,
    count: 1,
  },
  {
    // An app's own network seed was used for the network's address, but the app itself was shown the default one
    file: "extension/src/lib/happ-context-manager.ts",
    find: "          manifest: runtimeManifest,",
    replace: "          manifest: { ...runtimeManifest, network_seed: effectiveNetworkSeed },",
    count: 1,
  },
];
const applied = new Set();
const patchHwc = {
  name: "patch-hwc",
  enforce: "pre",
  transform(code, id) {
    for (const patch of patches) {
      if (id !== join(hwc, "packages", patch.file)) continue;
      const pieces = code.split(patch.find);
      if (pieces.length !== patch.count + 1) throw new Error(`${patch.file} has changed; update build.mjs`);
      code = pieces.join(patch.replace);
      applied.add(patch);
    }
    return code;
  },
};

const bundle = (entry, name, output) =>
  build({
    configFile: false,
    logLevel: "warn",
    define: { __BROWSER__: JSON.stringify("firefox") },
    resolve: { alias },
    plugins: [patchHwc],
    build: {
      outDir: dist,
      emptyOutDir: false,
      target: "es2020",
      minify: true,
      lib: { entry, name, formats: ["iife"], fileName: () => output },
    },
  });

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "offscreen"), { recursive: true });
await bundle(join(appFolder, "page/main.ts"), "MiniApp", "main.js");
await bundle(join(hwc, "packages/extension/src/offscreen/ribosome-worker.ts"), "HwcRibosomeWorker", "offscreen/ribosome-worker.js");
copyFileSync(join(modules, "@sqlite.org/sqlite-wasm/sqlite-wasm/jswasm/sqlite3.wasm"), join(dist, "offscreen/sqlite3.wasm"));
for (const file of readdirSync(join(appFolder, "page"))) {
  if (/\.(html|css)$/.test(file)) copyFileSync(join(appFolder, "page", file), join(dist, file));
}
// The joining and settings screens look the same everywhere
copyFileSync(join(here, "page/style.css"), join(dist, "style.css"));
if (applied.size !== patches.length) throw new Error("A patch wasn't applied; update build.mjs");
