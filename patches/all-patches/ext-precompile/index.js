// Patch: precompile selected TypeScript extensions into a single JS bundle (task / build step).
//
// Why: pi loads every extension through jiti. For TypeScript extensions with many files
// (pi-subagents-lite: 90 files) or many import specifiers, jiti's per-file resolution + transform
// + eval is synchronous and cannot be overlapped (measured: Promise.all imports and a shared jiti
// instance both fail to help; node's compile cache regresses). The only reliable win is to hand pi
// *one* JS file per extension instead of a graph of TS files.
//
// This bundles each listed package's `pi.extensions` entry with esbuild:
//   * `packages: "external"` keeps every bare import (`@earendil-works/pi-coding-agent`, `typebox`,
//     `yaml`, `node:*`, …) external, so it still resolves through pi's jiti alias/virtual-module
//     machinery exactly as before — no shim is needed and the host module instance is preserved.
//   * Output is ESM (`.mjs`, format: "esm"), NOT CJS. pi loads extensions through jiti with a
//     prefix-based alias map that maps `@earendil-works/pi-ai` to `pi-ai-extension-view.js`.
//     A CJS bundle's `require("@earendil-works/pi-coding-agent")` pulls `settings-defaults.js`
//     through jiti's CJS pipeline, and its `@earendil-works/pi-ai/utils/retry` subpath gets
//     mangled to `pi-ai-extension-view.js/utils/retry` (module not found). An ESM bundle's
//     top-level `import` statements go through jiti's ESM path where pi-ai subpaths resolve
//     normally — same speed win, no broken extensions.
//     The `.mjs` extension is required because some target packages have no `"type": "module"`.
//   * `import.meta.url` is native to ESM (no CJS shim needed). `__dirname`/`__filename` are
//     mapped to Node's `import.meta.dirname`/`import.meta.filename`.
// The package's `pi.extensions` is repointed at `./dist/pi-ext-bundle.mjs`; the original entry is
// stored in `.pi-ext-bundle.json` so revert is exact. Each package is rebuilt only when its sources
// are newer than the bundle (or when an older CJS/format-1 bundle is found), so normal startups
// are no-ops.
//
// Excluded by design: extensions whose entry is not a single `.ts` file. (CJS used to also break
// packages whose default export didn't survive CJS interop, e.g. pi-md-export; ESM output
// preserves default exports, so that restriction no longer applies.)
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { agentDirOf } from "../_shared/pi-packages.js";

const BUNDLE_REL = ["dist", "pi-ext-bundle.mjs"];
const BUNDLE_POINT = "./dist/pi-ext-bundle.mjs";
const LEGACY_BUNDLE_REL = ["dist", "pi-ext-bundle.js"];
const BUNDLE_FORMAT = "esm";
const SIDECAR = ".pi-ext-bundle.json";

// Packages validated to bundle and load cleanly (relative to <agentDir>/npm/node_modules).
// Add absolute paths (or npm names) via the `packages` param to cover more, e.g. keel's extensions.
const DEFAULT_PACKAGES = [
  "pi-subagents-lite",
  "pi-better-btw-plus",
  "pi-updater",
  "@k3_2o/pi-move",
  "pi-image-view",
  "@jeryjs/pi-keyrouter",
  "pi-ephemeral",
  "@arcanemachine/pi-stash",
];

function resolveEsbuild() {
  const req = createRequire(import.meta.url);
  return req.resolve("esbuild");
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function resolvePackages(ctx) {
  const agentDir = agentDirOf(ctx);
  const names = ctx?.params?.packages?.length ? ctx.params.packages : DEFAULT_PACKAGES;
  const out = [];
  const seen = new Set();
  for (const name of names) {
    if (!name) continue;
    const dir = isAbsolute(name) ? resolve(name) : join(agentDir, "npm", "node_modules", name);
    const key = dir.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (existsSync(join(dir, "package.json"))) out.push(dir);
  }
  return out;
}

function newestMtime(dir) {
  let newest = 0;
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git" || entry.name === "package.json" || entry.name === SIDECAR) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        try {
          newest = Math.max(newest, statSync(full).mtimeMs);
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(dir);
  return newest;
}

function stateOf(pkgDir) {
  const pjFile = join(pkgDir, "package.json");
  const json = readJson(pjFile);
  if (!json) return { ok: false, reason: "no package.json" };
  const sidecarFile = join(pkgDir, SIDECAR);
  const sidecar = readJson(sidecarFile);
  const bundled = Array.isArray(json.pi?.extensions) && json.pi.extensions.length === 1 && json.pi.extensions[0] === BUNDLE_POINT;
  const entryRel = sidecar?.entry ?? (!bundled ? json.pi?.extensions?.[0] : undefined);
  if (!entryRel) return { ok: false, reason: "no pi.extensions entry" };
  if (!entryRel.endsWith(".ts")) return { ok: false, reason: `entry is not .ts (${entryRel})`, skip: true };
  const entry = resolve(pkgDir, entryRel);
  if (!existsSync(entry)) return { ok: false, reason: `entry missing (${entryRel})`, skip: true };
  const bundle = join(pkgDir, ...BUNDLE_REL);
  const hasBundle = existsSync(bundle);
  const stale = !hasBundle || newestMtime(pkgDir) > statSync(bundle).mtimeMs;
  const formatOk = sidecar?.format === BUNDLE_FORMAT;
  return { ok: bundled && hasBundle && !stale && sidecar !== null && formatOk, bundled, hasBundle, stale, formatOk, entry, entryRel, sidecarFile, sidecar, pjFile, json };
}

function build(pkgDir, st, esbuild) {
  const out = join(pkgDir, ...BUNDLE_REL);
  mkdirSync(dirname(out), { recursive: true });
  esbuild.buildSync({
    entryPoints: [st.entry],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    packages: "external",
    outfile: out,
    logLevel: "silent",
    define: { __dirname: "import.meta.dirname", __filename: "import.meta.filename" },
  });
  const originalExtensions = st.sidecar?.originalExtensions ?? st.json.pi.extensions;
  writeFileSync(
    st.sidecarFile,
    JSON.stringify({ entry: st.entryRel, originalExtensions, format: BUNDLE_FORMAT }, null, 2) + "\n",
  );
  const json = st.json;
  json.pi = { ...(json.pi ?? {}), extensions: [BUNDLE_POINT] };
  writeFileSync(st.pjFile, `${JSON.stringify(json, null, 2)}\n`);
  // Clean up a previous CJS bundle so it can't be loaded by mistake.
  rmSync(join(pkgDir, ...LEGACY_BUNDLE_REL), { force: true });
  return out;
}

function revert(pkgDir) {
  const sidecarFile = join(pkgDir, SIDECAR);
  const sidecar = readJson(sidecarFile);
  if (!sidecar) return false;
  const pjFile = join(pkgDir, "package.json");
  const json = readJson(pjFile);
  if (json) {
    json.pi = { ...(json.pi ?? {}), extensions: sidecar.originalExtensions };
    writeFileSync(pjFile, `${JSON.stringify(json, null, 2)}\n`);
  }
  rmSync(join(pkgDir, ...BUNDLE_REL), { force: true });
  rmSync(join(pkgDir, ...LEGACY_BUNDLE_REL), { force: true });
  rmSync(sidecarFile, { force: true });
  return true;
}

export default {
  id: "ext-precompile",
  name: "Precompile selected TypeScript extensions",
  description:
    "Bundles listed TypeScript extensions into one ESM JS file each (bare imports stay external) and repoints pi.extensions at it, so pi loads one file instead of a jiti TS graph. Measured ~40% off extension load on this machine.",
  version: "1.1.0",
  tags: ["pi", "startup", "performance", "extensions"],
  params: [{ key: "packages", env: "PI_EXT_PRECOMPILE_PACKAGES", default: [], type: "list" }],
  taskLabel: "precompile",

  // Pure build step: no file of pi's own is transformed here.
  targets() {
    return [];
  },

  async task(ctx) {
    const packages = resolvePackages(ctx);
    if (!packages.length) return { changed: false, summary: "no target extension packages found" };
    let esbuild;
    if (ctx.mode !== "revert") {
      try {
        esbuild = await import(pathToFileURL(resolveEsbuild()).href);
      } catch (err) {
        throw new Error(`esbuild not found — install it in the patches dir or set PI_ESBUILD_FROM: ${err.message}`);
      }
    }

    const notes = [];
    let changed = false;
    for (const pkgDir of packages) {
      const name = basename(pkgDir);
      if (ctx.mode === "revert") {
        if (revert(pkgDir)) {
          notes.push(`${name}: restored original entry`);
          changed = true;
        }
        continue;
      }
      const st = stateOf(pkgDir);
      if (st.skip) {
        notes.push(`${name}: skipped (${st.reason})`);
        continue;
      }
      if (!st.json) {
        notes.push(`${name}: skipped (${st.reason})`);
        continue;
      }
      if (ctx.mode === "verify") {
        if (!st.ok) {
          notes.push(`${name}: ${st.bundled ? "bundle stale/missing/legacy format" : "not precompiled"}`);
          changed = true;
        }
        continue;
      }
      if (st.ok) {
        notes.push(`${name}: up to date`);
        continue;
      }
      const out = build(pkgDir, st, esbuild);
      notes.push(`${name}: bundled -> ${BUNDLE_POINT} (${Math.round(statSync(out).size / 1024)}KB)`);
      changed = true;
    }
    return { changed, summary: notes.join("; ") || "nothing to do" };
  },
};