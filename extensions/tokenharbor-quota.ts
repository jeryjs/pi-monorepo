/**
 * TokenHarbor Quota — footer status for the active pi-keyrouter tokenharbor key.
 *
 * - Only visible while the current model's provider is `tokenharbor`.
 * - Resolves the active account from `~/.pi/agent/pi-keyrouter.json` on every
 *   refresh (keyrouter rewrites `active` on rotation).
 * - Lazy: first fetch on demand, then a 60s TTL background refresh on turn
 *   start. No polling while another provider is active.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "tokenharbor-quota";
const TTL_MS = 60_000;
const CONFIG_PATH = join(homedir(), ".pi", "agent", "pi-keyrouter.json");
const FREE_TIER_URL = "https://tokenharbor.ai/api/cli/free-tier";

function isTokenHarbor(ctx: ExtensionContext): boolean {
  return ctx.model?.provider === "tokenharbor";
}

function resolveActiveKey(): { name: string; value: string } | undefined {
  let raw: string;
  try {
    raw = readFileSync(CONFIG_PATH, "utf8");
  } catch {
    return undefined;
  }
  let cfg: {
    providers?: { name?: string; active?: string; keys?: { name: string; value: string }[] }[];
  };
  try {
    cfg = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const provider = cfg.providers?.find((p) => p.name === "tokenharbor");
  if (!provider?.keys?.length) return undefined;
  const entry =
    provider.keys.find((k) => k.name === provider.active) ?? provider.keys[0];
  let value = entry.value;
  if (value.startsWith("$")) value = process.env[value.slice(1)] ?? "";
  if (!value) return undefined;
  return { name: entry.name, value };
}

async function fetchQuota(key: string): Promise<Record<string, unknown>> {
  const res = await fetch(FREE_TIER_URL, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function formatRemaining(iso: unknown): string {
  if (typeof iso !== "string") return "";
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return "resetting";
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h}h${m ? ` ${m}m` : ""}` : `${m}m`;
}

const BAR_WIDTH = 14;

function formatBar(pct: number): string {
  const p = Math.min(100, Math.max(0, pct));
  const filled = Math.round((p / 100) * BAR_WIDTH);
  return "█".repeat(filled) + "░".repeat(BAR_WIDTH - filled);
}

export default function (pi: ExtensionAPI) {
  let lastFetch = 0;
  let inFlight = false;
  let cached: Record<string, unknown> | undefined;

  const render = (ctx: ExtensionContext) => {
    const key = resolveActiveKey();
    if (!key) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const theme = ctx.ui.theme;
    if (!cached) {
      ctx.ui.setStatus(STATUS_KEY, theme.fg("dim", "..."));
      return;
    }
    const pct = Math.round((cached.used_pct as number) ?? 0);
    const reqs = typeof cached.req_used === "number" ? cached.req_used : 0;
    const parts = [`${formatBar(pct)} ${pct}% (${reqs})`];
    const remaining = formatRemaining(cached.reset_at);
    if (remaining) parts.push(` · ${remaining}`);
    if (cached.exhausted) parts.push(" exhausted");
    ctx.ui.setStatus(STATUS_KEY, theme.fg("dim", parts.join("")));
  };

  const refresh = async (ctx: ExtensionContext) => {
    if (inFlight) return;
    inFlight = true;
    try {
      const key = resolveActiveKey();
      if (key) {
        cached = await fetchQuota(key.value);
        lastFetch = Date.now();
      }
    } catch {
      /* keep previous cache; stay silent */
    } finally {
      inFlight = false;
    }
    if (isTokenHarbor(ctx)) render(ctx);
  };

  const onProviderCheck = (ctx: ExtensionContext) => {
    if (!isTokenHarbor(ctx)) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    if (Date.now() - lastFetch >= TTL_MS) {
      void refresh(ctx).then(() => undefined);
    } else {
      render(ctx);
    }
  };

  pi.on("session_start", async (_e, ctx) => {
    lastFetch = 0;
    cached = undefined;
    onProviderCheck(ctx);
    // Lazy first fetch only when tokenharbor is the current provider.
    if (isTokenHarbor(ctx)) void refresh(ctx).then(() => undefined);
  });

  pi.on("model_select", async (_e, ctx) => {
    onProviderCheck(ctx);
  });

  pi.on("turn_start", async (_e, ctx) => {
    // Cheap path: re-render from cache, lazy refresh if stale.
    onProviderCheck(ctx);
  });
}
