// Patch: shorten the terminal-colour query timeout that blocks interactive startup.
//
// Why: `InteractiveThemeController.waitForTerminalColors()` awaits `ui.queryTerminalColors(...)`
// and `init()` calls `await this.themeController.waitForTerminalColors()` before building the
// startup header. The query settles when the terminal answers its DA1/palette probe, or after
// `TERMINAL_QUERY_TIMEOUT_MS` — which upstream sets to 100 ms. Terminals that do not answer (dumb
// ptys, some multiplexers) therefore stall startup for the full 100 ms on every launch.
//
// This is safe to shorten because a late reply is NOT dropped: `requestTerminalColors` passes
// `onLateReply: apply`, so if the terminal answers after the timeout the colours are still applied
// (the first frame just renders with the default palette and updates). We lower the wait to 40 ms,
// which keeps fast terminals (they answer in a few ms) unchanged and still catches anything that
// responds within 40 ms.
//
// Applied in two shapes, because pi ships both:
//   * `dist/modes/interactive/theme/theme-controller.js` — readable source (keel / library consumers).
//   * `dist/bundle/chunks/*.js`                         — the minified bundle the `pi` CLI loads.
//
// Revert is a transform (not a backup restore), so a later pi upgrade that keeps our marker can
// still be cleaned without losing unrelated upstream changes.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { candidatePiDirs, matchingChunks, readTextCached } from "../_shared/pi-packages.js";

const MARKER = "PATCH(pi-tui-fast-v1)";
const TIMEOUT_MS = 40;
const CORE_REL = ["dist", "modes", "interactive", "theme", "theme-controller.js"];

const SRC_OLD = `const TERMINAL_QUERY_TIMEOUT_MS = 100;`;
const SRC_NEW = `const TERMINAL_QUERY_TIMEOUT_MS = ${TIMEOUT_MS}; // ${MARKER}`;

const BUNDLE_OLD = `var TERMINAL_QUERY_TIMEOUT_MS=100;`;
const BUNDLE_NEW = `var TERMINAL_QUERY_TIMEOUT_MS=${TIMEOUT_MS};/*${MARKER}*/`;

const hasSourceSite = (c) => c.includes(SRC_OLD) || c.includes(MARKER);
const hasBundleSite = (c) => c.includes(BUNDLE_OLD) || c.includes(MARKER);

export default {
  id: "pi-tui-fast",
  name: "Shorten interactive terminal-colour wait",
  description:
    "Lowers TERMINAL_QUERY_TIMEOUT_MS from 100ms to 40ms so interactive startup stops stalling on terminals that never answer the colour probe; late replies still apply, so colours are unaffected.",
  version: "1.0.0",
  tags: ["pi", "startup", "performance", "tui"],
  params: [],

  targets(ctx) {
    const out = [];
    for (const dir of candidatePiDirs(ctx)) {
      const core = join(dir, ...CORE_REL);
      if (existsSync(core)) {
        const content = readTextCached(core);
        if (content !== undefined && hasSourceSite(content)) {
          out.push({ file: core, content, required: false, label: "theme-controller.js" });
        }
      }
      for (const chunk of matchingChunks(dir, hasBundleSite)) {
        out.push({ ...chunk, required: false, label: `chunk ${chunk.label}` });
      }
    }
    return out;
  },

  transform(ctx, file, content) {
    if (content.includes(MARKER)) {
      return { unchanged: true, summary: "terminal-colour wait already shortened" };
    }
    if (content.includes(SRC_OLD)) {
      return { content: content.replace(SRC_OLD, SRC_NEW), summary: `terminal-colour wait 100ms -> ${TIMEOUT_MS}ms` };
    }
    if (content.includes(BUNDLE_OLD)) {
      return { content: content.replace(BUNDLE_OLD, BUNDLE_NEW), summary: `terminal-colour wait 100ms -> ${TIMEOUT_MS}ms (bundle)` };
    }
    return { unchanged: true, missingAnchor: true, summary: `no TERMINAL_QUERY_TIMEOUT_MS=100 in ${file} (pi version changed?)` };
  },

  revert(ctx, file, content) {
    if (!content.includes(MARKER)) return { unchanged: true, summary: "nothing to revert in this file" };
    let next = content;
    if (next.includes(SRC_NEW)) next = next.replace(SRC_NEW, SRC_OLD);
    if (next.includes(BUNDLE_NEW)) next = next.replace(BUNDLE_NEW, BUNDLE_OLD);
    if (next === content) {
      return { unchanged: true, missingAnchor: true, summary: "marker present but the injected code no longer matches" };
    }
    return { content: next, summary: "restored 100ms terminal-colour wait" };
  },
};