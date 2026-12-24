// =============================================================================
// quota.ts — declarative quota reading and formatting
// =============================================================================
//
// PURE. No I/O, no timers, no pi API, no side effects beyond the values it
// returns. Everything that touches the network lives in `quota-probe.ts`, and
// everything that touches a session lives in `index.ts`. This split is what lets
// the whole quota feature be tested from plain objects, and what keeps the
// header path (the cheap one) free of any scheduling machinery.
//
// Two entry points read a document and produce the same normalized
// `QuotaSnapshot`:
//
//   readSnapshotFromHeaders  a response header map  (`after_provider_response`)
//   readSnapshotFromBody     a parsed JSON usage body (an endpoint probe)
//
// Both walk the SAME `QuotaBucketConfig[]`, so a provider that exposes both
// sources does not need two configurations.
//
// COST DISCIPLINE: `index.ts` imports this module STATICALLY — it does no
// top-level work, so loading it costs nothing — while the PROBE module
// (`quota-probe.ts`) is the one dynamically imported, because that is where the
// network lives.

import type { QuotaInterpolation } from "./types.ts";
import type {
	QuotaBucket,
	QuotaBucketConfig,
	QuotaConfig,
	QuotaFieldValue,
	QuotaPath,
	QuotaResetFormat,
	QuotaSnapshot,
	QuotaSource,
} from "./types.ts";

/** Default freshness window for an endpoint snapshot. */
export const DEFAULT_TTL_MS = 60_000;

/** Default hard cap on one probe attempt. */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Default number of entries a pass probes at once. */
export const DEFAULT_CONCURRENCY = 8;

/** Most entries a pass may probe at once, whatever the config asks for. */
export const MAX_CONCURRENCY = 32;

/**
 * Effective probe concurrency for a pool, 1..`MAX_CONCURRENCY`.
 *
 * Lives here, not in quota-probe.ts, because `refreshQuota` needs the number
 * before deciding whether to load the probe engine at all. The config loader
 * already clamps; this clamps again so a config built in code (tests) cannot ask
 * for an unbounded pool of workers.
 */
export function endpointConcurrency(cfg: QuotaConfig): number {
	const value = cfg.endpoint?.concurrency;
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_CONCURRENCY;
	return Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(value)));
}

/** How far an on-disk timestamp may sit in the future before it is not believed. */
export const CLOCK_SKEW_MS = 60_000;

/** Between two forced session-start passes, a reading younger than this is not re-read. */
export const FORCED_PASS_FLOOR_MS = 15_000;

/**
 * Replace `{{key}}`, `{{credential.<path>}}` and `{{env.<NAME>}}` in a string.
 *
 * Credential interpolation is what makes the OAuth providers expressible:
 * Gemini's quota call needs a project id that lives in the credential blob, and
 * without this the config could not describe it.
 *
 * An unresolved token is replaced with an EMPTY string, never left literal — a
 * literal `{{credential.x}}` in a URL would be sent to the provider.
 *
 * Lives here (re-exported by quota-probe.ts) because `refreshQuota` needs it to
 * name an endpoint's origin before deciding whether the probe module has to load.
 */
export function interpolate(template: string, ctx: QuotaInterpolation): string {
	return template.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_match, token: string) => {
		if (token === "key") return ctx.key ?? "";
		if (token.startsWith("env.")) return ctx.env?.[token.slice(4)] ?? "";
		if (token.startsWith("credential.")) {
			let current: unknown = ctx.credential;
			for (const segment of token.slice("credential.".length).split(".")) {
				if (current === null || typeof current !== "object") return "";
				current = (current as Record<string, unknown>)[segment];
			}
			return typeof current === "string" || typeof current === "number" ? String(current) : "";
		}
		return "";
	});
}

/** Effective TTL for a pool's probe. */
export function endpointTtl(cfg: QuotaConfig): number {
	const ttl = cfg.endpoint?.ttlMs;
	return typeof ttl === "number" && ttl >= 0 ? ttl : DEFAULT_TTL_MS;
}

/** Effective timeout for a pool's probe. */
export function endpointTimeout(cfg: QuotaConfig): number {
	const timeout = cfg.endpoint?.timeoutMs;
	return typeof timeout === "number" && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
}

/** Whether an epoch-ms instant is inside `windowMs` before `now` (and not absurdly in the future). */
function withinWindow(at: number | undefined, now: number, windowMs: number): boolean {
	return at !== undefined && at <= now + CLOCK_SKEW_MS && now - at < windowMs;
}

/** What the shared cache says about one entry. */
export type CacheVerdict = "probe" | "skip-fresh" | "skip-attempted" | "skip-floor";

/**
 * Whether an entry needs the network, judged only from what is already known —
 * its reading (this process's, after seeding from the cache) and the last attempt
 * ANY session made (from the cache file, so it works across processes).
 *
 *   - not forced: an attempt within the TTL throttles (success or failure alike,
 *     which is what keeps a broken endpoint on the TTL instead of one request per
 *     turn); a fresh reading FROM THE ENDPOINT also skips, while a header reading
 *     never vetoes the probe (see `shouldProbe`). TTL 0 always probes.
 *   - forced (session start, `--all`): the TTL is bypassed — the owner asked for
 *     numbers — but a forced session-start pass still honours a short FLOOR, so N
 *     sessions opened in the same minute do not stampede one bucket. `--all` is an
 *     explicit request and bypasses the floor too.
 *
 * Cooldowns and live claims are not decided here: the first belongs to the probe
 * engine, the second is an IO question answered at dispatch.
 */
export function cacheVerdict(input: {
	force: boolean;
	all: boolean;
	ttlMs: number;
	now: number;
	snapshot: QuotaSnapshot | undefined;
	attemptedAt: number | undefined;
}): CacheVerdict {
	const { now } = input;
	const endpointReading = input.snapshot?.source === "endpoint" ? input.snapshot.fetchedAt : undefined;
	if (input.force) {
		if (input.all) return "probe";
		return withinWindow(endpointReading, now, FORCED_PASS_FLOOR_MS) ||
			withinWindow(input.attemptedAt, now, FORCED_PASS_FLOOR_MS)
			? "skip-floor"
			: "probe";
	}
	if (input.ttlMs <= 0) return "probe";
	if (withinWindow(input.attemptedAt, now, input.ttlMs)) return "skip-attempted";
	if (withinWindow(endpointReading, now, input.ttlMs)) return "skip-fresh";
	return "probe";
}

/** Most retries a probe may make after its first attempt. */
export const MAX_ONERROR_RETRIES = 8;

/** Default total time one probe may spend sleeping between attempts. */
export const DEFAULT_ONERROR_WAIT_MS = 60_000;

/** Ceiling for that total, whatever the config asks for. */
export const MAX_ONERROR_WAIT_MS = 300_000;

/** One parsed entry of onerror.retryUsing. */
export type RetryStep = { kind: "direct" } | { kind: "wait"; ms?: number };

/**
 * Parse "250ms", "30s", "1m" or a bare number of seconds into milliseconds.
 * Anything else (fractions, other units, signs, blanks) is undefined.
 */
export function parseWaitDuration(text: string): number | undefined {
	const match = /^(\d+)(ms|s|m)?$/.exec(text);
	if (!match) return undefined;
	const amount = Number(match[1]);
	const unit = match[2];
	const ms = unit === "ms" ? amount : unit === "m" ? amount * 60_000 : amount * 1000;
	return Number.isFinite(ms) ? ms : undefined;
}

/** Parse one retryUsing token (case-sensitive). Undefined means not a valid step. */
export function parseRetryStep(token: string): RetryStep | undefined {
	const trimmed = token.trim();
	if (trimmed === "direct") return { kind: "direct" };
	if (trimmed === "wait") return { kind: "wait" };
	if (trimmed.startsWith("wait:")) {
		const ms = parseWaitDuration(trimmed.slice("wait:".length));
		return ms === undefined ? undefined : { kind: "wait", ms };
	}
	return undefined;
}

/** A pool's retry policy with defaults and clamps applied. */
export interface RetryPolicy {
	maxRetries: number;
	steps: readonly RetryStep[];
	maxWaitMs: number;
}

/**
 * The effective retry policy, or undefined when a failed probe must not be
 * retried: no onerror block, maxRetries 0, or no usable step. The loader already
 * validates; this clamps again so a config built in code cannot ask for more.
 */
export function retryPolicy(cfg: QuotaConfig): RetryPolicy | undefined {
	const onerror = cfg.endpoint?.onerror;
	if (!onerror) return undefined;
	const requested = onerror.maxRetries;
	const maxRetries =
		typeof requested === "number" && Number.isFinite(requested)
			? Math.min(MAX_ONERROR_RETRIES, Math.max(0, Math.floor(requested)))
			: 0;
	if (maxRetries === 0) return undefined;
	const steps: RetryStep[] = [];
	for (const token of onerror.retryUsing ?? ["wait"]) {
		const step = typeof token === "string" ? parseRetryStep(token) : undefined;
		if (step) steps.push(step);
	}
	if (steps.length === 0) return undefined;
	const wait = onerror.maxWaitMs;
	const maxWaitMs =
		typeof wait === "number" && Number.isFinite(wait)
			? Math.min(MAX_ONERROR_WAIT_MS, Math.max(0, Math.floor(wait)))
			: DEFAULT_ONERROR_WAIT_MS;
	return { maxRetries, steps, maxWaitMs };
}

/**
 * How long a 429 says to wait, in ms, or undefined when it says nothing.
 *
 * The Retry-After header wins (delta-seconds or an HTTP date); the body is a
 * fallback because several providers only write the delay into the error text
 * ("try again in 41 s"). Capped at EXHAUSTION_CAP_MS so a provider cannot bench a
 * pool for a day with one header, for the same reason an exhausted bucket cannot.
 */
export function parseRetryAfterMs(
	header: string | null | undefined,
	body: string | undefined,
	now: number,
): number | undefined {
	let ms: number | undefined;
	const raw = header?.trim();
	if (raw) {
		if (/^\d+$/.test(raw)) {
			ms = Number(raw) * 1000;
		} else if (/[A-Za-z]/.test(raw)) {
			// Letters are required: Date.parse accepts surprising bare numbers.
			const date = Date.parse(raw);
			if (Number.isFinite(date)) ms = Math.max(0, date - now);
		}
	}
	if (ms === undefined && body) {
		const match = /try again in (\d+)\s*s/i.exec(body);
		if (match?.[1]) ms = Number(match[1]) * 1000;
	}
	return ms === undefined ? undefined : Math.min(ms, EXHAUSTION_CAP_MS);
}

/**
 * Upper bound `index.ts` hands to `exhaustionDeadline`.
 *
 * A provider that reports a reset a week out must not bench an entry for a week
 * on the strength of ONE stale reading: the exclusion expires within this window
 * and the next reading gets to disagree with it.
 */
export const EXHAUSTION_CAP_MS = 15 * 60_000;

/** Width of the progress bar, in cells. */
export const BAR_WIDTH = 14;

/**
 * One row of `/keyrouter quota` output. Defined here (not in index.ts) so the
 * formatter can be tested without building a runtime.
 */
export interface QuotaRow {
	/** Pool entry name. */
	name: string;
	/** Whether this entry is the one currently in effect. */
	active: boolean;
	/** Latest reading, when one exists. */
	snapshot?: QuotaSnapshot | undefined;
	/** Why the last probe produced nothing, when it failed. */
	error?: string | undefined;
}

/**
 * The sources a config asks for, normalized to a list.
 *
 * Returned in a fixed order — "headers" first — so callers do not need to care
 * how the user wrote the field. The order is also the freshness preference:
 * a header map describes the response that just happened, so it always wins over
 * an older endpoint body.
 */
export function quotaSources(cfg: QuotaConfig): QuotaSource[] {
	return (["headers", "endpoint"] as const).filter((source) => quotaHasSource(cfg, source));
}

/**
 * Whether a config asks for one source.
 *
 * The same membership test `quotaSources` makes, without the two arrays it
 * allocates: this is what the response path asks (`captureHeaderQuota`), on
 * every provider response, where the answer is a boolean and the allocation is
 * pure overhead. `quotaSources` delegates here so the normalisation of `from`
 * still lives in exactly one place.
 */
export function quotaHasSource(cfg: QuotaConfig, source: QuotaSource): boolean {
	const wanted = cfg.from;
	return typeof wanted === "string" ? wanted === source : wanted.includes(source);
}

/**
 * Resolve one path against a document.
 *
 * Grammar, deliberately tiny:
 *
 *   "a.b"          nested property
 *   "a.b[0].c"     array index (also works on objects with numeric keys)
 *   ["a.b", "c"]   fallbacks: the first path that RESOLVES wins, even if the
 *                  value is falsy but valid (0, false, "") — "resolves" means
 *                  the walk reached a non-undefined value
 *
 * Returns `undefined` when nothing resolves. Never throws: a malformed path or a
 * null in the middle of the chain is a miss, not an error, because this runs on
 * user-supplied header maps and provider payloads.
 *
 * This is the no-narrowing form of `resolveMetric`: one walker serves both, so the
 * fallback-list and array-index rules cannot drift between the exported predicate
 * and the code that actually reads buckets.
 */
export function pickValue(root: unknown, path: QuotaPath | undefined): unknown {
	return resolveMetric(root, path, undefined);
}

/**
 * Split a dotted path into segments, dropping the brackets of `[n]` so the walk
 * above is a plain property lookup on the current value.
 *
 * `"a.b[0].c"` -> `["a", "b", "0", "c"]`. Exported for tests.
 */
export function splitPath(path: string): string[] {
	return path
		.replace(/\[(\d+)\]/g, ".$1")
		.split(".")
		.filter((segment) => segment.length > 0);
}

/**
 * The element of an array matching `pick`, or the value itself when it is not an
 * array. `pick` is property-equality only — enough for `balance_infos[currency=USD]`
 * and `buckets[modelId=...]`, and small enough to stay a closed form.
 *
 * Returns `undefined` when the array has no match, so a config that names a
 * currency the account does not have reads as "no reading" rather than as zero.
 */
export function pickElement(value: unknown, pick: Record<string, string | number> | undefined): unknown {
	if (!pick || !Array.isArray(value)) return value;
	// `pick` narrows an array of OBJECTS by property equality. An array holding no
	// object at all cannot be narrowed by it, so it is returned whole rather than
	// lost: a metric path pointing at such an array is rejected downstream by
	// `toNumber` anyway, while a custom `fields` path - a list of model ids, say -
	// needs the array itself and would otherwise become a silent miss.
	if (!value.some((element) => element !== null && typeof element === "object")) return value;
	return value.find((element) =>
		element !== null &&
		typeof element === "object" &&
		Object.entries(pick).every(
			([key, expected]) => (element as Record<string, unknown>)[key] === expected,
		),
	);
}

/** Coerce a provider number to `number`. Handles numeric strings ("110.00"), never throws. */
export function toNumber(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.length === 0) return undefined;
		const parsed = Number(trimmed);
		return Number.isFinite(parsed) ? parsed : undefined;
	}
	return undefined;
}

/**
 * Normalize a provider's reset field to an absolute epoch-ms instant.
 *
 * This is where most of the provider zoo collapses into one number. With
 * `"auto"` the formats are tried most-specific-first:
 *
 *   number           > 1e11 is epoch ms, otherwise epoch seconds
 *   "1789..."        the same, as a string
 *   "6m0s", "20ms"   a Go duration — a DELTA, so it is added to `now`
 *   "2026-01-15"     a bare date — local midnight. Tried BEFORE ISO, because
 *                    Date.parse accepts it and some providers send only a day.
 *   ISO 8601         `Date.parse`
 *
 * Returns `undefined` for "no reset" (a balance), not 0: `0` is a real instant
 * and would read as "1970" in a formatter.
 */
export function normalizeReset(
	value: unknown,
	format: QuotaResetFormat | undefined,
	now: number,
): number | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	const mode = format ?? "auto";
	if (mode === "duration") return parseDuration(value, now);
	if (mode === "epochMs") return coerceEpoch(value, 1000);
	if (mode === "epochSec") return coerceEpoch(value, 1);
	if (mode === "date") return parseDateOnly(value);
	if (mode === "iso") return parseIso(value);
	// `parseIso` must never see a bare date: Date.parse reads it as UTC midnight,
	// while every provider that sends one means its own local day.
	return autoEpoch(value) ?? parseDuration(value, now) ?? parseDateOnly(value) ?? parseIso(value);
}

/** Parse a Go-style duration ("1h30m", "20ms", "1m2.4s") as a DELTA, returning `now + delta`. */
export function parseDuration(value: unknown, now: number): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? now + value * 1000 : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	// Bare number as a string means seconds, not a duration literal.
	if (/^-?\d+(\.\d+)?$/.test(trimmed)) return now + Number(trimmed) * 1000;
	const pattern = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h|d)/g;
	const scales: Record<string, number> = {
		ns: 1e-6,
		us: 1e-3,
		"µs": 1e-3,
		ms: 1,
		s: 1000,
		m: 60_000,
		h: 3_600_000,
		d: 86_400_000,
	};
	let total = 0;
	let matched = false;
	for (const match of trimmed.matchAll(pattern)) {
		matched = true;
		const amount = Number(match[1]);
		const unit = match[2] as string;
		const scale = scales[unit];
		if (scale === undefined) return undefined;
		total += amount * scale;
	}
	// ns/us scale to fractions of a millisecond; rounding keeps a real 1500us
	// from truncating to "no time at all".
	return matched ? now + Math.round(total) : undefined;
}

/** Parse `Date.parse`-able absolute strings (ISO 8601 and friends). */
export function parseIso(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (trimmed.length === 0) return undefined;
	// A bare number string is an epoch, not an ISO instant.
	if (/^-?\d+(\.\d+)?$/.test(trimmed)) return undefined;
	const parsed = Date.parse(trimmed);
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parse a bare calendar date ("2026-01-15") as LOCAL midnight. */
export function parseDateOnly(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
	if (!match) return undefined;
	const parsed = new Date(
		Number(match[1]),
		Number(match[2]) - 1,
		Number(match[3]),
		0,
		0,
		0,
		0,
	).getTime();
	return Number.isFinite(parsed) ? parsed : undefined;
}

/** Convert a numeric epoch (seconds or ms, number or numeric string) to epoch ms. */
export function autoEpoch(value: unknown): number | undefined {
	const numeric = toNumber(value);
	if (numeric === undefined) return undefined;
	// 1e11 ms is 1973; 1e11 s is year 5138. Providers in the wild are on one side
	// or the other of this by decades, so magnitude is a safe discriminator.
	return numeric > 1e11 ? numeric : numeric * 1000;
}

/** Convert an epoch to epoch ms with an explicit scale (`1` = seconds, `1000` = ms). */
export function coerceEpoch(value: unknown, divisor: number): number | undefined {
	const numeric = toNumber(value);
	if (numeric === undefined) return undefined;
	return divisor === 1 ? numeric * 1000 : numeric;
}

/**
 * Build a snapshot from ONE bucket config and a document.
 *
 * Returns `undefined` when the document says nothing this bucket can use, so a
 * header map that omits every rate-limit header produces "no reading" instead of
 * a snapshot full of zeroes. A zero would be indistinguishable from "0% used",
 * which is the one wrong answer that could skew ordering.
 *
 * `usedPct` is derived in this precedence order:
 *   explicit `usedPct` field   (scaled by `scale`)
 *   `used` + `limit`           (percentage)
 *   `limit` + `remaining`      (percentage)
 *   `remaining` alone          (kept as `remaining`; no percentage is invented)
 */
export function readBucket(
	bucket: QuotaBucketConfig,
	root: unknown,
	now: number,
): QuotaBucket | undefined {
	const pick = bucket.pick;
	const kind = bucket.kind ?? "window";
	const unit = bucket.unit ?? (kind === "balance" ? "usd" : "percent");
	const used = toNumber(resolveMetric(root, bucket.used, pick));
	const limit = toNumber(resolveMetric(root, bucket.limit, pick));
	const remaining = toNumber(resolveMetric(root, bucket.remaining, pick));

	const rawUsedPct = toNumber(resolveMetric(root, bucket.usedPct, pick));
	let usedPct = rawUsedPct === undefined ? undefined : scalePercent(rawUsedPct, bucket, unit);
	if (usedPct === undefined && limit !== undefined && limit > 0) {
		// A lone `remaining` deliberately produces no percentage: without a cap
		// there is no denominator, and inventing one would order entries wrong.
		if (used !== undefined) usedPct = (used / limit) * 100;
		else if (remaining !== undefined) usedPct = ((limit - remaining) / limit) * 100;
	}

	const resetAt =
		kind === "balance"
			? undefined
			: normalizeReset(resolveMetric(root, bucket.resetAt, pick), bucket.resetFormat, now);
	const unlimited = toFlag(resolveMetric(root, bucket.unlimited, pick)) === true;
	// An explicit provider answer wins, `false` included; the derived reading is
	// only the fallback for providers that report numbers and nothing else.
	const declaredExhausted = toFlag(resolveMetric(root, bucket.exhausted, pick));
	// `unlimited` OUTRANKS both. Providers legitimately report the flag beside
	// legacy numeric fields that read as spent (Copilot's premium_interactions
	// does exactly that), so an unlimited bucket is never `exhausted` — not by an
	// explicit flag and not by a derived reading. Both facts stay on the bucket,
	// because both are true of the provider's answer, but `exhausted` is
	// suppressed: `exhaustionDeadline` already refuses to bench `unlimited`, and a
	// consumer that looks at `exhausted` alone must not be misled either.
	const exhausted = unlimited ? false : declaredExhausted ?? derivedExhausted(usedPct, limit, remaining);

	if (
		usedPct === undefined &&
		used === undefined &&
		limit === undefined &&
		remaining === undefined &&
		resetAt === undefined &&
		!unlimited &&
		!exhausted
	) {
		return undefined;
	}

	// Custom fields ride along with a reading; they never ARE one. A bucket whose
	// metrics resolved nothing is dropped above even if `fields` would have
	// printed something, so a bucket can never enter the snapshot carrying only
	// decoration for a reading nobody took.
	const fields = readFields(bucket.fields, root, pick);

	return {
		id: bucket.id,
		kind,
		unit,
		...(usedPct !== undefined ? { usedPct: clampPercent(usedPct) } : {}),
		...(used !== undefined ? { used } : {}),
		...(limit !== undefined ? { limit } : {}),
		...(remaining !== undefined ? { remaining } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
		...(unlimited ? { unlimited: true } : {}),
		...(exhausted ? { exhausted: true } : {}),
		...(fields !== undefined ? { fields } : {}),
	};
}

/**
 * Read a bucket's `fields` map.
 *
 * Returns `undefined` when nothing resolved, so the bucket carries no empty map:
 * an absent field and a field that resolved to nothing are the same thing to a
 * template, and `renderToken` already treats them identically.
 */
function readFields(
	paths: Record<string, QuotaPath> | undefined,
	root: unknown,
	pick: Record<string, string | number> | undefined,
): Record<string, QuotaFieldValue> | undefined {
	if (!paths) return undefined;
	const fields: Record<string, QuotaFieldValue> = {};
	let any = false;
	for (const [name, path] of Object.entries(paths)) {
		const value = toFieldValue(resolveMetric(root, path, pick));
		if (value === undefined) continue;
		fields[name] = value;
		any = true;
	}
	return any ? fields : undefined;
}

/**
 * Coerce a document value into something a template can print.
 *
 * Only shapes with an obvious rendering survive: scalars, and arrays of scalars.
 * An object, a `null` or a non-finite number is dropped rather than stringified,
 * so no template can dump raw JSON into the footer. An array whose every element
 * was unprintable is likewise a miss rather than an empty list — "we could not
 * read this" and "the provider sent an empty list" are different answers, and
 * only the second is worth printing as nothing.
 */
export function toFieldValue(value: unknown): QuotaFieldValue | undefined {
	if (typeof value === "string") return value;
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (Array.isArray(value)) {
		const items: (string | number)[] = [];
		for (const item of value) {
			if (typeof item === "string") items.push(item);
			else if (typeof item === "number" && Number.isFinite(item)) items.push(item);
		}
		return items.length === 0 && value.length > 0 ? undefined : items;
	}
	return undefined;
}

/** Render a custom field for a status line. Arrays join with ", ". */
export function formatFieldValue(value: QuotaFieldValue): string {
	// Scalars are checked before the array branch on purpose: `Array.isArray` does
	// not narrow a `readonly` array, so testing it first would leave the union
	// unresolved here and force a cast.
	if (typeof value === "boolean") return value ? "true" : "false";
	if (typeof value === "string" || typeof value === "number") return formatScalar(value);
	return value.map(formatScalar).join(", ");
}

/** One scalar of a custom field: integers verbatim, fractions rounded to 2 decimals. */
function formatScalar(value: string | number): string {
	if (typeof value === "string") return value;
	return Number.isInteger(value) ? String(value) : String(Math.round(value * 100) / 100);
}

/** Apply `scale` (or the unit's default) to a raw percentage/ratio. */
export function scalePercent(value: number, bucket: QuotaBucketConfig, unit: string): number {
	const scale = bucket.scale ?? (unit === "ratio" ? "ratio" : "percent");
	return scale === "ratio" ? value * 100 : value;
}

/** Clamp a percentage into 0-100. Providers occasionally report 101 or -1. */
export function clampPercent(value: number): number {
	return Math.min(100, Math.max(0, value));
}

/**
 * True when the reading itself says the allowance is spent.
 *
 * Only a SPENT READING counts: 100% used, or a remaining of zero or below, and
 * only when that number is actually present. A `limit` of zero or below is
 * deliberately NOT a spent reading: in this domain a zero limit means "no cap
 * configured" (OpenRouter sends `null`, providers without a budget commonly send
 * 0), so treating it as exhaustion would bench a perfectly healthy credential.
 * `limit` stays in the signature because every caller already passes it, but it
 * is a denominator, never a verdict.
 */
export function derivedExhausted(
	usedPct: number | undefined,
	limit: number | undefined,
	remaining: number | undefined,
): boolean {
	// `limit` is deliberately not consulted: a limit of 0 usually means "no cap
	// configured" rather than "nothing allowed", and treating it as spent benched
	// healthy credentials. It stays in the signature because the reading's limit is
	// what a caller naturally has to hand.
	void limit;
	if (usedPct !== undefined && usedPct >= 100) return true;
	if (remaining !== undefined && remaining <= 0) return true;
	return false;
}

/**
 * Interpret a provider flag.
 *
 * `undefined` means the document said nothing usable, which is what lets a
 * bucket fall back to a derived answer instead of reading an absent flag as
 * `false` — the same missing-versus-zero rule the numbers follow.
 */
function toFlag(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (value === "true" || value === "1") return true;
	if (value === "false" || value === "0") return false;
	if (typeof value === "number") return value !== 0;
	return undefined;
}

/**
 * Resolve ONE metric path, applying the bucket's `pick` to every array the walk
 * crosses.
 *
 * This is what makes one bucket definition serve both sources and both shapes:
 * OpenAI's header map is flat, while DeepSeek's `balance_infos` and Gemini's
 * `buckets` are arrays of objects keyed by `currency` / `modelId`. Narrowing is
 * applied per METRIC, so `used` and `remaining` may each point into a different
 * array, and it happens at the point the walk enters the array — a path such as
 * `"balance_infos.total_balance"` reaches into the picked element rather than
 * stopping at the array itself.
 *
 * A `pick` that matches nothing yields `undefined`: "no reading", never zero.
 */
function resolveMetric(
	root: unknown,
	path: QuotaPath | undefined,
	pick: Record<string, string | number> | undefined,
): unknown {
	if (path === undefined) return undefined;
	if (Array.isArray(path)) {
		for (const candidate of path) {
			const value = resolveMetric(root, candidate as string, pick);
			if (value !== undefined) return value;
		}
		return undefined;
	}
	let current: unknown = root;
	for (const segment of splitPath(path as string)) {
		if (Array.isArray(current)) current = pickElement(current, pick);
		if (current === null || typeof current !== "object") return undefined;
		current = (current as Record<string, unknown>)[segment];
	}
	return Array.isArray(current) ? pickElement(current, pick) : current;
}

/**
 * Read every bucket in `cfg` from a JSON body.
 *
 * `source` is stamped on the snapshot so callers can tell a header reading from
 * an endpoint reading.
 */
export function readSnapshotFromBody(
	cfg: QuotaConfig,
	body: unknown,
	now: number,
): QuotaSnapshot | undefined {
	return assembleSnapshot(cfg, body, "endpoint", now);
}

/**
 * Read every bucket in `cfg` from a RESPONSE HEADER MAP.
 *
 * Header names are matched case-insensitively: the config names the header as the
 * provider documents it, and the map may be any casing. The result is projected
 * onto the config's aliases so buckets reference `"fiveHourUsed"`, not the long
 * provider header name — and so one bucket can read from either source with the
 * same path.
 */
export function readSnapshotFromHeaders(
	cfg: QuotaConfig,
	headers: Record<string, string> | undefined,
	now: number,
): QuotaSnapshot | undefined {
	if (!headers || !cfg.headers) return undefined;
	const lower = new Map<string, string>();
	for (const [name, value] of Object.entries(headers)) lower.set(name.toLowerCase(), value);
	const scope: Record<string, string> = {};
	let found = false;
	for (const [alias, header] of Object.entries(cfg.headers)) {
		const value = lower.get(header.toLowerCase());
		if (value === undefined) continue;
		scope[alias] = value;
		found = true;
	}
	if (!found) return undefined;
	return assembleSnapshot(cfg, scope, "headers", now);
}

/** Shared tail of both readers: read every bucket, drop the misses, pick `primary`. */
function assembleSnapshot(
	cfg: QuotaConfig,
	root: unknown,
	source: QuotaSource,
	now: number,
): QuotaSnapshot | undefined {
	const buckets: QuotaBucket[] = [];
	for (const bucketCfg of cfg.quotas) {
		const bucket = readBucket(bucketCfg, root, now);
		// Stamp provenance PER BUCKET. A merged snapshot holds buckets from both
		// sources, so the snapshot's `source` alone cannot say which reading
		// produced which bucket; `mergeSnapshots` uses this to tell a freshly read
		// header bucket from one only an older endpoint response knows. Stamped
		// here rather than threaded through `readBucket`, so the reader itself
		// stays source-agnostic and its signature stable.
		if (bucket) buckets.push({ ...bucket, source });
	}
	if (buckets.length === 0) return undefined;
	// The DECLARED primary is named even when it produced no reading. That is the
	// difference between "this pool has no primary" (enforcement falls back
	// positionally) and "the primary exists but this source did not report it"
	// (enforcement must claim nothing) — and only the second is safe, because a
	// header map that carries the 5-hour window must never bench an entry on the
	// weekly bucket the config actually nominated. See `exhaustionDeadline`.
	const declared = cfg.quotas.find((bucket) => bucket.primary === true);
	return {
		buckets,
		...(declared ? { primary: declared.id } : {}),
		source,
		fetchedAt: now,
	};
}

/**
 * Whether a reading says this allowance is spent.
 *
 * The ONE definition, because getting it wrong in any copy benches a healthy
 * credential: `unlimited` outranks every numeric signal, since providers report
 * the flag beside legacy fields that read as exhausted (Copilot's
 * `premium_interactions` does exactly that). `exhausted` is authoritative when
 * present; otherwise a percentage at 100 or nothing remaining will do.
 *
 * Not used by `exhaustionDeadline`, which deliberately demands an explicit
 * `exhausted` AND a known reset instant before it removes an entry — a policy
 * this predicate cannot express.
 */
export function isBucketSpent(bucket: QuotaBucket | undefined): boolean {
	if (!bucket) return false;
	if (bucket.unlimited === true) return false;
	// The numeric rule is `derivedExhausted` - the same function that DECIDED the
	// flag at read time - instead of a second copy of the comparisons, so the two
	// cannot drift apart and disagree about a credential.
	return bucket.exhausted === true || derivedExhausted(bucket.usedPct, bucket.limit, bucket.remaining);
}

/**
 * Whether a reading is something an ordering can actually rank.
 *
 * The one definition, because two callers ask this question and a disagreement
 * between them would show a table in an order the picker would never take: the
 * quota table decides with it whether it has an order to show at all, and
 * `compareQuotaUrgency` (rotation.ts) delegates its tiers to it.
 *
 *   - a spent allowance cannot be ranked: there is nothing left to spend;
 *   - a `balance` is ranked by what is left, so it needs `remaining`;
 *   - a window is ranked by when it refills, so it needs a `resetAt` still
 *     in the FUTURE. A reset instant at or before `now` belongs to a window
 *     that has already rolled over; its reading is stale and must not sort
 *     ahead of fresh windows as if it were the most urgent.
 *
 * False for an absent bucket as well: "no reading" is the least rankable state
 * there is, and saying so here keeps every caller from spelling that case out.
 */
export function isRankableBucket(bucket: QuotaBucket | undefined, now: number = Date.now()): boolean {
	if (!bucket) return false;
	if (isBucketSpent(bucket)) return false;
	if (bucket.kind === "balance") return bucket.remaining !== undefined;
	return bucket.resetAt !== undefined && bucket.resetAt > now;
}

/** The bucket used for ordering, footer and exhaustion checks. */
export function primaryBucket(snapshot: QuotaSnapshot | undefined): QuotaBucket | undefined {
	if (!snapshot || snapshot.buckets.length === 0) return undefined;
	if (snapshot.primary) {
		const named = snapshot.buckets.find((bucket) => bucket.id === snapshot.primary);
		if (named) return named;
	}
	return snapshot.buckets[0];
}

/** Look a bucket up by id. */
export function bucketById(snapshot: QuotaSnapshot | undefined, id: string): QuotaBucket | undefined {
	return snapshot?.buckets.find((bucket) => bucket.id === id);
}

/**
 * Merge a newer reading into an older one, bucket by bucket.
 *
 * A pool may declare BOTH sources, and they answer different questions: the
 * header map describes the response that just happened but only carries the few
 * allowances the provider puts in headers, while the endpoint knows every bucket
 * the provider has but was asked minutes ago. Replacing wholesale (which is what
 * a plain assignment does) throws away whichever half is not in hand: the first
 * header response would erase every bucket only the endpoint could see, and a
 * partial header map would erase buckets a fuller one had already reported.
 *
 * The rule is per BUCKET ID:
 *   - a bucket the newer reading contains REPLACES that id entirely;
 *   - a bucket only the older reading knows is KEPT, with its own `source` and
 *     its own age left intact so a reader can tell how old it is;
 *   - ids are the join key, which is why a bucket id must stay stable.
 *
 * `snapshot.source` becomes the newer reading's source — it answers "what did we
 * learn most recently", not "where did every bucket come from" — and the
 * declared `primary` survives a newer reading that declined to name one.
 */
export function mergeSnapshots(
	previous: QuotaSnapshot | undefined,
	next: QuotaSnapshot,
	now: number,
): QuotaSnapshot {
	if (!previous) return next;
	// Newest first, so the list opens with what the latest reading actually saw
	// (the order the config declares); buckets the newer reading could not see are
	// appended in their old order. A same-id bucket is replaced, source and all —
	// the newer reading IS its source now. A bucket only `previous` holds keeps
	// its own `source`, which is how a reader tells it was not re-read, and its
	// numbers are therefore older than `fetchedAt`.
	const merged = new Map<string, QuotaBucket>();
	for (const bucket of next.buckets) merged.set(bucket.id, bucket);
	for (const bucket of previous.buckets) {
		if (!merged.has(bucket.id)) merged.set(bucket.id, bucket);
	}
	// A newer reading that declined to name a primary must not erase the one the
	// pool declared earlier; `primaryBucket` would otherwise fall back positionally
	// and the display (or an enforcement check) would silently switch buckets.
	const primary = next.primary ?? previous.primary;
	return {
		buckets: [...merged.values()],
		...(primary !== undefined ? { primary } : {}),
		source: next.source,
		fetchedAt: Math.max(previous.fetchedAt, now),
	};
}

/** Whether a snapshot is young enough to use. `ttlMs` <= 0 always refreshes. */
export function isSnapshotFresh(
	snapshot: QuotaSnapshot | undefined,
	ttlMs: number,
	now: number,
): boolean {
	if (!snapshot) return false;
	if (ttlMs <= 0) return false;
	return now - snapshot.fetchedAt < ttlMs;
}

/**
 * The epoch-ms deadline until which an entry should be treated as having no
 * quota, or 0 when it should not be excluded.
 *
 * This is the ONLY place a reading is allowed to remove an entry, so the policy
 * is in one readable spot:
 *
 *   - only the PRIMARY bucket counts (a spent secondary window must not bench an
 *     entry that still has its primary allowance);
 *   - only the DECLARED primary is consulted: when the snapshot names a primary
 *     and that bucket has no reading, the snapshot makes NO claim and nothing is
 *     benched. The positional fallback `primaryBucket` applies to display only —
 *     see the asymmetry note below;
 *   - only an explicit `exhausted`, and only while a reset instant is known —
 *     an entry excluded forever with no way back is worse than a 429;
 *   - the deadline is capped at `now + capMs`, so a provider that reports a reset
 *     a week out cannot bench an entry for a week on a stale reading;
 *   - an `unlimited` bucket never excludes.
 */
export function exhaustionDeadline(
	snapshot: QuotaSnapshot | undefined,
	now: number,
	capMs: number,
): number {
	// ENFORCEMENT reads the DECLARED primary only, while `primaryBucket` falls back
	// positionally for DISPLAY. The asymmetry is deliberate: showing `buckets[0]`
	// when the declared primary produced no reading misleads nobody, but BENCHING
	// on it removes a credential on the strength of a bucket the config never
	// nominated — a weekly primary whose header map reported only the 5-hour
	// window would otherwise bench the entry on the 5-hour bucket. So a declared
	// primary with no reading means "no claim", never "borrow the first bucket".
	// The positional fallback stays for a snapshot that never declared a primary.
	const declared = snapshot?.primary;
	const bucket = declared === undefined ? primaryBucket(snapshot) : bucketById(snapshot, declared);
	if (!bucket || bucket.unlimited || !bucket.exhausted) return 0;
	if (bucket.resetAt === undefined) return 0;
	const deadline = Math.min(bucket.resetAt, now + capMs);
	return deadline > now ? deadline : 0;
}

// -----------------------------------------------------------------------------
// Formatting
// -----------------------------------------------------------------------------

/** Render a percentage as a filled/empty bar of `width` cells. */
export function formatBar(pct: number | undefined, width: number = BAR_WIDTH): string {
	if (pct === undefined) return "░".repeat(width);
	const clamped = clampPercent(pct);
	const filled = Math.round((clamped / 100) * width);
	return "█".repeat(filled) + "░".repeat(width - filled);
}

/**
 * Render a duration as a compact span: "3h12m", "45m", "12s", "now".
 *
 * `ms` is a DELTA (already subtracted); negative renders as "now" so a formatter
 * racing a reset never prints a negative countdown.
 */
export function formatRemaining(ms: number | undefined): string {
	if (ms === undefined) return "";
	if (ms <= 0) return "now";
	const seconds = Math.max(1, Math.floor(ms / 1000));
	const days = Math.floor(seconds / 86_400);
	const hours = Math.floor((seconds % 86_400) / 3_600);
	const minutes = Math.floor((seconds % 3_600) / 60);
	if (days > 0) return `${days}d${hours ? `${hours}h` : ""}`;
	if (hours > 0) return `${hours}h${minutes ? `${minutes}m` : ""}`;
	if (minutes > 0) return `${minutes}m`;
	return `${seconds}s`;
}

/** Format a concrete number with a unit, e.g. "$12.40", "82%", "1.2k reqs". */
export function formatAmount(value: number | undefined, unit: string): string {
	if (value === undefined) return "—";
	if (unit === "usd") return `$${value.toFixed(2)}`;
	if (unit === "percent" || unit === "ratio") return `${Math.round(value)}%`;
	if (value >= 1000) return `${(value / 1000).toFixed(value >= 10_000 ? 0 : 1)}k`;
	return String(Math.round(value * 100) / 100);
}

/**
 * Choose the default footer template from the primary bucket's SHAPE.
 *
 * The usedPct default assumes a percentage exists. A remaining-only bucket — a
 * plain balance, or a provider that reports a balance and no cap — would render a
 * dangling percent (`███░░  % · 3h`), so that shape gets the amount instead. An
 * explicit template is never touched: the user asked for those tokens verbatim.
 */
function defaultFooterTemplate(primary: QuotaBucket | undefined): string {
	if (primary?.usedPct === undefined && primary?.remaining !== undefined) {
		return "{{primary.bar}} {{primary.remaining}} left · {{primary.resetIn}} · {{primary.exhausted}}";
	}
	// `requests` and `exhausted` are separate segments ON PURPOSE: a segment whose
	// tokens all render nothing is dropped whole, so a pool that declares no
	// `requests` field loses the number and keeps the line. Wrapping one in
	// literals (`({{primary.requests}})`) would defeat that — the parentheses would
	// survive as `()` — which is why the default does not use them even though the
	// original tokenharbor footer did.
	return "{{primary.bar}} {{primary.usedPct}}% · {{primary.requests}} · {{primary.resetIn}} · {{primary.exhausted}}";
}

/**
 * Render the footer template for a snapshot.
 *
 * Template grammar is a closed set of tokens — no expressions, no conditionals.
 * Every token is `{{head.field}}`, where `head` is `primary` or a bucket id:
 *
 *   usedPct   bar       used        limit      remaining
 *   resetIn   resetAt   id          unit       kind
 *   exhausted unlimited
 *
 * plus any name the bucket declared in its `fields` map, which is how a pool
 * shows a provider number no metric uses — `{{primary.requests}}`,
 * `{{primary.models}}`. `{{count}}` (no head) is the number of buckets with a
 * reading.
 *
 * A token that resolves to nothing renders as an empty string rather than echoing
 * `{{...}}` at the user, and SEGMENTS ARE DROPPED WHOLE: the template is split on
 * `·` and a segment left empty is removed with its separator, so an optional
 * token can sit in the line without leaving a dangling `·`. That is why the
 * default template puts `requests` and `exhausted` in segments of their own.
 * A token wrapped in literals (`({{primary.requests}})`) does NOT vanish when it
 * is missing — the parentheses remain — so the default avoids that form even
 * though the original tokenharbor footer used it.
 *
 * Returns `undefined` when nothing renders, so the caller clears the status line
 * instead of printing an empty one.
 */
export function formatQuotaFooter(
	snapshot: QuotaSnapshot | undefined,
	template: string | undefined,
	now: number,
): string | undefined {
	if (!snapshot) return undefined;
	const text = template ?? defaultFooterTemplate(primaryBucket(snapshot));
	const rendered = text.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (_match, token: string) => {
		return renderToken(snapshot, token, now) ?? "";
	});
	// A token that renders nothing leaves its separator behind ("42% · "), so the
	// literals between tokens are re-joined instead of only trimmed.
	const parts = rendered
		.split("·")
		.map((part) => part.replace(/\s+/g, " ").trim())
		.filter((part) => part.length > 0);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** Render one `{{bucket.field}}` token, or `undefined` when it has no value. */
export function renderToken(
	snapshot: QuotaSnapshot,
	token: string,
	now: number,
): string | undefined {
	if (token === "count") return String(snapshot.buckets.length);
	const [head, field] = token.includes(".")
		? [token.slice(0, token.indexOf(".")), token.slice(token.indexOf(".") + 1)]
		: [token, ""];
	const bucket = head === "primary" ? primaryBucket(snapshot) : bucketById(snapshot, head);
	if (!bucket) return undefined;
	switch (field) {
		case "usedPct":
			return bucket.usedPct === undefined ? undefined : String(Math.round(bucket.usedPct));
		case "bar":
			return formatBar(bucket.usedPct);
		case "remaining":
			return bucket.remaining === undefined ? undefined : formatAmount(bucket.remaining, bucket.unit);
		case "limit":
			return bucket.limit === undefined ? undefined : formatAmount(bucket.limit, bucket.unit);
		case "used":
			return bucket.used === undefined ? undefined : formatAmount(bucket.used, bucket.unit);
		case "resetIn":
			return bucket.resetAt === undefined ? undefined : formatRemaining(bucket.resetAt - now);
		case "resetAt":
			return bucket.resetAt === undefined
				? undefined
				: new Date(bucket.resetAt).toLocaleString([], { hour12: false });
		case "id":
			return bucket.id;
		case "unit":
			return bucket.unit;
		case "kind":
			return bucket.kind;
		case "exhausted":
			return bucket.exhausted ? "exhausted" : undefined;
		case "unlimited":
			return bucket.unlimited ? "unlimited" : undefined;
		default: {
			// Not a built-in: a value this pool declared with `fields`, so a template
			// can show a provider number no metric uses (a request counter, a model
			// list) without a new built-in token existing for it. Built-ins are
			// matched first on purpose — config validation refuses to let a custom
			// name shadow one, so a token always means exactly one thing.
			// `Object.hasOwn` is not decoration: `fields` is a plain object, so a token
			// naming an inherited member (`{{primary.constructor}}`) would otherwise
			// hand `formatFieldValue` a function and throw inside the footer render -
			// which the caller's blanket catch would then swallow, freezing the line.
			const fields = bucket.fields;
			const custom = fields !== undefined && Object.hasOwn(fields, field) ? fields[field] : undefined;
			return custom === undefined ? undefined : formatFieldValue(custom);
		}
	}
}

/**
 * Render the `/keyrouter quota` table.
 *
 * One line per entry, the active one marked `▶` — the same shape `/keyrouter
 * status` uses, so the two read alike. A failed probe prints its reason rather
 * than an empty row, because "we asked and it broke" is information.
 */
export function formatQuotaTable(rows: readonly QuotaRow[], now: number): string[] {
	const lines: string[] = [];
	const width = rows.reduce((max, row) => Math.max(max, row.name.length), 0);
	for (const row of rows) {
		const mark = row.active ? "▶" : " ";
		if (!row.snapshot) {
			lines.push(`${mark} ${row.name.padEnd(width)} ${row.error ? `ERR: ${row.error}` : "no reading yet"}`);
			continue;
		}
		const primary = primaryBucket(row.snapshot);
		const extras = row.snapshot.buckets
			.filter((bucket) => bucket.id !== primary?.id)
			.map((bucket) => `${bucket.id} ${bucket.usedPct === undefined ? formatAmount(bucket.remaining, bucket.unit) : `${Math.round(bucket.usedPct)}%`}`)
			.join("  ");
		const headline =
			primary === undefined
				? "no bucket"
				: primary.usedPct !== undefined
					? `${formatBar(primary.usedPct)} ${String(Math.round(primary.usedPct)).padStart(3)}%`
					: `remaining ${formatAmount(primary.remaining, primary.unit)}`;
		const reset =
			primary?.resetAt === undefined ? "" : `  resets in ${formatRemaining(primary.resetAt - now)}`;
		lines.push(
			`${mark} ${row.name.padEnd(width)} ${headline}${extras ? `  ${extras}` : ""}${reset}` +
				`${primary?.exhausted ? "  EXHAUSTED" : ""}${primary?.unlimited ? "  unlimited" : ""}` +
				`  [${row.snapshot.source}]`,
		);
	}
	return lines;
}