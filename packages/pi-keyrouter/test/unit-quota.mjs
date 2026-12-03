#!/usr/bin/env node
// =============================================================================
// unit-quota.mjs — the quota reader, its formatters, the probe bookkeeping and
// the config that feeds them
// =============================================================================
//
// WHY these cases and not others:
//
//   Every number the quota feature orders pools by was typed by a PROVIDER into
//   a field with no schema: a reset instant in six possible encodings, a
//   percentage that is sometimes a ratio, a balance that is sometimes a string,
//   an array keyed by currency. Two failure modes matter here, and both are
//   silent:
//
//     a field that does not parse has to become "no reading", never 0. A zero
//     reads as "0% used", so `quota-first` would sort that entry FIRST and spend
//     the account that reports nothing — the opposite of the intent;
//
//     a config typo has to cost ONE field, never the pool. Worse, a quota block
//     that survives half-parsed is a pool that believes it knows its limits and
//     does not.
//
//   So most cases below state both halves: the value that reads, and the junk
//   that must read as absent. `now` is always passed in, because these modules
//   are pure and a duration test that reads the clock tests nothing.
//
//   The probe cases inject a fake `fetch`, so nothing here opens a socket and no
//   server is started. What they protect is the bookkeeping AROUND the request:
//   one request per entry at a time (a turn boundary can arrive mid-probe), a
//   hard bound on a transport that never answers, and a failed attempt that
//   throttles the next one on the TTL instead of retrying on every turn.
//
//   One caveat: `config.ts` is the only module here that pulls pi's SDK in, so a
//   broken or version-skewed install of `@earendil-works/pi-coding-agent` makes
//   the IMPORT fail before any assertion can run. That case is reported as a
//   SKIPPED section — loudly, and only for module-resolution errors — because a
//   green summary over 60 phantom failures would be worse than an honest skip.
//
// Run: node test/unit-quota.mjs
// =============================================================================

const {
	DEFAULT_TIMEOUT_MS,
	EXHAUSTION_CAP_MS,
	bucketById,
	derivedExhausted,
	exhaustionDeadline,
	formatQuotaFooter,
	formatQuotaTable,
	isSnapshotFresh,
	mergeSnapshots,
	normalizeReset,
	pickValue,
	primaryBucket,
	quotaSources,
	readBucket,
	readSnapshotFromBody,
	readSnapshotFromHeaders,
	splitPath,
} = await import("../quota.ts");
const {
	QuotaProbes,
	buildRequest,
	endpointTimeout,
	endpointTtl,
	interpolate,
	probeKey,
	resolveCredential,
} = await import("../quota-probe.ts");
const { pickNextKey, pickStrategyNext, waitForNextKey } = await import("../rotation.ts");
// config.ts is the only module this file needs that pulls pi's SDK in, and this
// is a plain `node` process. If THAT import fails for an environment reason — a
// version-skewed install of @earendil-works/pi-coding-agent whose dist imports a
// name the hoisted @earendil-works/pi-codemode does not ship — the parser cases
// below have nothing to run against, so they are skipped with a line that says
// why, rather than reported as dozens of phantom failures. Any OTHER import
// failure is a real regression (a syntax error in config.ts, a bad import path)
// and is allowed to fail this run, so the guard cannot hide one.
let normalizeQuota;
let normalizeStrategy;
let configImportError;
try {
	({ normalizeQuota, normalizeStrategy } = await import("../config.ts"));
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	if (!/does not provide an export named|ERR_MODULE_NOT_FOUND|Cannot find (module|package)/.test(message)) {
		throw error;
	}
	configImportError = message;
}

let checks = 0;
let failures = 0;
const check = (label, ok, detail) => {
	checks += 1;
	if (ok) {
		console.log(`PASS  ${label}`);
	} else {
		failures += 1;
		console.log(`FAIL  ${label}${detail ? `  (${detail})` : ""}`);
	}
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** A fixed instant every case is expressed against. Never `Date.now()`. */
const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 3_600_000;

const closeTo = (actual, expected, epsilon = 1e-9) =>
	typeof actual === "number" && Math.abs(actual - expected) < epsilon;

/** Structural comparison that ignores key ORDER (the parsers build literals). */
const canon = (value) => {
	if (value === undefined) return "undefined";
	if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
	if (value !== null && typeof value === "object") {
		const keys = Object.keys(value).sort();
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canon(value[key])}`).join(",")}}`;
	}
	return JSON.stringify(value);
};
const sameShape = (actual, expected) => canon(actual) === canon(expected);

/**
 * Run `fn` with `process.env.TZ` pinned.
 *
 * A bare date means LOCAL midnight, so that assertion only means something when
 * the test's own zone is known. Pinning it keeps the case from passing by
 * accident on a UTC box (where local midnight IS UTC midnight).
 */
const withTimezone = (zone, fn) => {
	const saved = process.env.TZ;
	process.env.TZ = zone;
	try {
		return fn();
	} finally {
		if (saved === undefined) delete process.env.TZ;
		else process.env.TZ = saved;
	}
};

/** Parse a config with a fresh warnings array, the way config.ts calls it. */
const norm = (raw, name = "pool") => {
	const warnings = [];
	const cfg = normalizeQuota(raw, name, warnings);
	return { cfg, warnings };
};

/** A config that only needs to be structurally valid, for the reader cases. */
const headerCfg = () => ({
	from: "headers",
	headers: {
		fiveHourUsed: "anthropic-ratelimit-unified-5h-utilization",
		fiveHourReset: "anthropic-ratelimit-unified-5h-reset",
	},
	quotas: [
		{
			id: "five_hour",
			primary: true,
			unit: "ratio",
			usedPct: "fiveHourUsed",
			resetAt: "fiveHourReset",
		},
	],
});

// ---------------------------------------------------------------------------
// 1. normalizeReset — every format, then "auto" over all of them
// ---------------------------------------------------------------------------

check(
	"iso: an ISO instant with an offset parses to the exact epoch ms",
	normalizeReset("2026-05-04T09:49:59.888578+00:00", "iso", NOW) ===
		Date.UTC(2026, 4, 4, 9, 49, 59, 888),
	String(normalizeReset("2026-05-04T09:49:59.888578+00:00", "iso", NOW)),
);
check(
	"auto: the same ISO instant (the real x-ratelimit-reset-overrides value)",
	normalizeReset("2026-05-04T09:49:59.888578+00:00", "auto", NOW) ===
		Date.UTC(2026, 4, 4, 9, 49, 59, 888),
);
check(
	"auto: an ISO instant with a Z suffix",
	normalizeReset("2026-05-04T09:49:59Z", "auto", NOW) === Date.UTC(2026, 4, 4, 9, 49, 59),
);

withTimezone("Asia/Kolkata", () => {
	const localMidnight = new Date(2026, 0, 15).getTime();
	const utcMidnight = Date.UTC(2026, 0, 15);
	check(
		"auto: a bare date is LOCAL midnight",
		normalizeReset("2026-01-15", "auto", NOW) === localMidnight,
		`${normalizeReset("2026-01-15", "auto", NOW)} vs ${localMidnight}`,
	);
	check(
		"auto: a bare date is NOT read as UTC midnight",
		normalizeReset("2026-01-15", "auto", NOW) !== utcMidnight,
		`got ${normalizeReset("2026-01-15", "auto", NOW)}, UTC midnight is ${utcMidnight}`,
	);
	check(
		'format "date": a bare date is local midnight',
		normalizeReset("2026-01-15", "date", NOW) === localMidnight,
	);
});
withTimezone("UTC", () => {
	check(
		"the bare-date case discriminates: in UTC the two midnights coincide",
		normalizeReset("2026-01-15", "auto", NOW) === Date.UTC(2026, 0, 15),
	);
});

check(
	'duration: "6m0s" is a DELTA (the real x-ratelimit-reset-requests value)',
	normalizeReset("6m0s", "duration", NOW) === NOW + 6 * MINUTE,
	String(normalizeReset("6m0s", "duration", NOW) - NOW),
);
check('auto: "6m0s"', normalizeReset("6m0s", "auto", NOW) === NOW + 6 * MINUTE);
check('auto: "20ms"', normalizeReset("20ms", "auto", NOW) === NOW + 20);
check('auto: "1m2.4s"', normalizeReset("1m2.4s", "auto", NOW) === NOW + 62_400);
check('auto: "1h30m"', normalizeReset("1h30m", "auto", NOW) === NOW + 90 * MINUTE);
check(
	"auto: microseconds do not truncate to zero",
	normalizeReset("1500us", "auto", NOW) === NOW + 2,
	`got +${normalizeReset("1500us", "auto", NOW) - NOW}ms`,
);
check("auto: microseconds are not 'no reset'", normalizeReset("1500us", "auto", NOW) !== undefined);

check(
	"auto: an epoch-seconds number",
	normalizeReset(1_768_471_200, "auto", NOW) === 1_768_471_200_000,
);
check(
	"auto: an epoch-ms number",
	normalizeReset(1_768_471_200_000, "auto", NOW) === 1_768_471_200_000,
);
check(
	"auto: an epoch-seconds numeric STRING",
	normalizeReset("1768471200", "auto", NOW) === 1_768_471_200_000,
);
check(
	"auto: an epoch-ms numeric STRING",
	normalizeReset("1768471200000", "auto", NOW) === 1_768_471_200_000,
);
check(
	'format "epochSec": seconds',
	normalizeReset(1_768_471_200, "epochSec", NOW) === 1_768_471_200_000,
);
check(
	'format "epochMs": milliseconds',
	normalizeReset(1_768_471_200_000, "epochMs", NOW) === 1_768_471_200_000,
);
check(
	"epoch 0 is a real instant, not 'no reset'",
	normalizeReset(0, "auto", NOW) === 0,
	String(normalizeReset(0, "auto", NOW)),
);

for (const junk of ["daily", null, "", {}, undefined, []]) {
	const got = normalizeReset(junk, "auto", NOW);
	check(
		`auto: ${JSON.stringify(junk) ?? String(junk)} reads as 'no reset' (undefined, not 0)`,
		got === undefined,
		String(got),
	);
}

// ---------------------------------------------------------------------------
// 2. pickValue / splitPath — paths into provider documents
// ---------------------------------------------------------------------------

check("a dotted path resolves", pickValue({ a: { b: 7 } }, "a.b") === 7);
check(
	"an array index resolves",
	pickValue({ buckets: [{ x: 1 }, { x: 2 }] }, "buckets[1].x") === 2,
);
check("splitPath drops the brackets", sameShape(splitPath("a.b[0].c"), ["a", "b", "0", "c"]));
check(
	"a fallback list takes the first path that MISSES and the second that hits",
	pickValue({ b: "hit" }, ["a", "b"]) === "hit",
);
check(
	"a fallback list stops at a falsy-but-valid 0",
	pickValue({ a: 0, b: 5 }, ["a", "b"]) === 0,
);
check(
	"a fallback list stops at a falsy-but-valid false",
	pickValue({ a: false, b: true }, ["a", "b"]) === false,
);
check(
	"a fallback list stops at a falsy-but-valid empty string",
	pickValue({ a: "", b: "later" }, ["a", "b"]) === "",
);
check("a missing path is undefined", pickValue({ a: 1 }, "a.b") === undefined);
check("a non-object mid-path is a miss", pickValue({ a: "str" }, "a.b") === undefined);
check("a null mid-path is a miss", pickValue({ a: null }, "a.b") === undefined);
check("an undefined path is a miss", pickValue({ a: 1 }, undefined) === undefined);

let threw = false;
try {
	for (const malformed of ["a..b", "a[", "]", "a[0", ".", "a b", "[1]"]) {
		pickValue({ a: [{ b: 1 }] }, malformed);
	}
} catch (error) {
	threw = String(error);
}
check("a malformed path never throws — it reads as a miss", threw === false, threw || "");

// ---------------------------------------------------------------------------
// 3. readBucket — precedence, clamping, and no invented zeros
// ---------------------------------------------------------------------------

const readOne = (bucket, root) => readBucket(bucket, root, NOW);

const explicit = readOne({ id: "a", usedPct: "p" }, { p: 42 });
check("explicit usedPct is used as-is", explicit?.usedPct === 42);

const withUsedLimit = readOne({ id: "a", used: "u", limit: "l" }, { u: 30, l: 100 });
check("used + limit derives a percentage", closeTo(withUsedLimit?.usedPct, 30));

const withLimitRemaining = readOne({ id: "a", limit: "l", remaining: "r" }, { l: 100, r: 25 });
check("limit + remaining derives a percentage", closeTo(withLimitRemaining?.usedPct, 75));

const loneRemaining = readOne({ id: "a", remaining: "r" }, { r: 25 });
check(
	"a lone remaining invents no percentage",
	loneRemaining?.usedPct === undefined,
	String(loneRemaining?.usedPct),
);
check("a lone remaining is still KEPT", loneRemaining?.remaining === 25);

const explicitPctWins = readOne(
	{ id: "a", usedPct: "p", used: "u", limit: "l" },
	{ p: 10, u: 90, l: 100 },
);
check(
	"explicit usedPct beats a derivable used/limit",
	closeTo(explicitPctWins?.usedPct, 10),
	String(explicitPctWins?.usedPct),
);

const declaredNotExhausted = readOne(
	{ id: "a", used: "u", limit: "l", exhausted: "e" },
	{ u: 100, l: 100, e: false },
);
check(
	'an explicit exhausted:false overrides a derived "100% used"',
	declaredNotExhausted?.exhausted === undefined,
	JSON.stringify(declaredNotExhausted),
);

const derivedByGap = readOne({ id: "a", used: "u", limit: "l" }, { u: 100, l: 100 });
check("without a flag, 100% used derives exhausted", derivedByGap?.exhausted === true);

// The DIRECT predicate. `limit` is a denominator, never a verdict: a zero limit
// beside a healthy balance means "no cap configured", not "spent".
check("derivedExhausted: limit 0 with remaining 500 is NOT exhausted", derivedExhausted(undefined, 0, 500) === false);
check("derivedExhausted: remaining 0 IS exhausted", derivedExhausted(undefined, 100, 0) === true);
check("derivedExhausted: a negative remaining is exhausted", derivedExhausted(undefined, 100, -1) === true);
check("derivedExhausted: usedPct 100 IS exhausted", derivedExhausted(100, undefined, undefined) === true);
check("derivedExhausted: usedPct 99.9 is not", derivedExhausted(99.9, undefined, undefined) === false);
check("derivedExhausted: nothing known is not spent", derivedExhausted(undefined, undefined, undefined) === false);

const unlimited = readOne({ id: "a", usedPct: "p", unlimited: "u" }, { p: 0, u: true });
check("unlimited is carried onto the reading", unlimited?.unlimited === true);
check("an unlimited empty bucket is not 'exhausted'", unlimited?.exhausted === undefined);
check(
	"unlimited suppresses a DERIVED exhaustion (100% used)",
	readOne({ id: "a", usedPct: "p", unlimited: "u" }, { p: 100, u: true })?.exhausted === undefined,
);
check(
	"unlimited suppresses even an EXPLICIT exhausted flag",
	readOne(
		{ id: "a", usedPct: "p", unlimited: "u", exhausted: "e" },
		{ p: 100, u: true, e: true },
	)?.exhausted === undefined,
);

check("usedPct is clamped down from 101", readOne({ id: "a", usedPct: "p" }, { p: 101 })?.usedPct === 100);
check("usedPct is clamped up from -1", readOne({ id: "a", usedPct: "p" }, { p: -1 })?.usedPct === 0);

const ratio = readOne({ id: "a", unit: "ratio", usedPct: "p" }, { p: 0.08 });
check('unit "ratio" scales 0.08 to 8%', closeTo(ratio?.usedPct, 8), String(ratio?.usedPct));

const balance = readOne(
	{ id: "b", kind: "balance", unit: "usd", remaining: "bal", resetAt: "reset" },
	{ bal: 12.5, reset: "2027-01-01T00:00:00Z" },
);
check("a balance keeps its remaining", balance?.remaining === 12.5);
check("a balance defaults to usd", balance?.unit === "usd");
check("a balance NEVER carries a resetAt", balance?.resetAt === undefined, String(balance?.resetAt));

const usedOnly = readOne({ id: "a", used: "u" }, { u: 7 });
check(
	"a lone used keeps its amount but invents no percentage",
	usedOnly?.used === 7 && usedOnly?.usedPct === undefined,
	JSON.stringify(usedOnly),
);
check(
	"remaining 0 derives exhausted",
	readOne({ id: "a", limit: "l", remaining: "r" }, { l: 100, r: 0 })?.exhausted === true,
);
check(
	'the string flag "false" also wins over a derived true',
	readOne({ id: "a", used: "u", limit: "l", exhausted: "e" }, { u: 100, l: 100, e: "false" })?.exhausted ===
		undefined,
);
check(
	"a numeric flag of 1 counts as unlimited",
	readOne({ id: "a", usedPct: "p", unlimited: "u" }, { p: 0, u: 1 })?.unlimited === true,
);

const nothing = readOne({ id: "a", usedPct: "p" }, { unrelated: 1 });
check("nothing resolvable reads as ONE undefined bucket, not a zeroed one", nothing === undefined);

// DeepSeek: an array keyed by currency, string amounts.
const deepseekCfg = {
	from: "endpoint",
	endpoint: { url: "https://api.deepseek.com/user/balance" },
	quotas: [
		{
			id: "balance",
			primary: true,
			kind: "balance",
			unit: "usd",
			remaining: "balance_infos.total_balance",
			pick: { currency: "USD" },
		},
	],
};
const deepseekBody = {
	balance_infos: [
		{ currency: "CNY", total_balance: "700.00" },
		{ currency: "USD", total_balance: "110.00" },
	],
};
const deepseekSnap = readSnapshotFromBody(deepseekCfg, deepseekBody, NOW);
check(
	"DeepSeek: pick {currency:USD} reads the string balance",
	deepseekSnap?.buckets[0]?.remaining === 110,
	String(deepseekSnap?.buckets[0]?.remaining),
);
check(
	"DeepSeek: a balance bucket still reports no percentage",
	deepseekSnap?.buckets[0]?.usedPct === undefined,
);
check(
	"DeepSeek: the snapshot names its source and instant",
	deepseekSnap?.source === "endpoint" && deepseekSnap?.fetchedAt === NOW,
);

const noMatchCfg = {
	...deepseekCfg,
	quotas: [{ ...deepseekCfg.quotas[0], pick: { currency: "EUR" } }],
};
const noMatchSnap = readSnapshotFromBody(noMatchCfg, deepseekBody, NOW);
check(
	"a pick that matches NOTHING yields no bucket — never remaining 0",
	noMatchSnap === undefined,
	JSON.stringify(noMatchSnap),
);
check(
	"a pick that matches NOTHING yields no remaining at the bucket level either",
	readBucket(noMatchCfg.quotas[0], deepseekBody, NOW) === undefined,
);

// ---------------------------------------------------------------------------
// 4. readSnapshotFromHeaders — aliases, casing, partial maps
// ---------------------------------------------------------------------------

const isoReset = "2026-05-04T11:00:00Z";
const mixedCase = {
	"Anthropic-RateLimit-Unified-5H-Utilization": "0.08",
	"ANTHROPIC-RATELIMIT-UNIFIED-5H-RESET": isoReset,
};
const fromMixed = readSnapshotFromHeaders(headerCfg(), mixedCase, NOW);
check("headers: names are matched case-insensitively", fromMixed !== undefined);
check(
	"headers: the bucket path went through the ALIAS, scaled as a ratio",
	closeTo(fromMixed?.buckets[0]?.usedPct, 8),
	String(fromMixed?.buckets[0]?.usedPct),
);
check(
	"headers: the reset alias resolves to an instant",
	fromMixed?.buckets[0]?.resetAt === Date.parse(isoReset),
	String(fromMixed?.buckets[0]?.resetAt),
);
check(
	"headers: the snapshot records source 'headers' and the given instant",
	fromMixed?.source === "headers" && fromMixed?.fetchedAt === NOW,
);

const reversed = headerCfg();
reversed.headers = {
	fiveHourUsed: "Anthropic-RateLimit-Unified-5H-Utilization",
	fiveHourReset: "Anthropic-RateLimit-Unified-5H-Reset",
};
check(
	"headers: the reverse direction (config name long, map name short) also matches",
	closeTo(
		readSnapshotFromHeaders(reversed, { "anthropic-ratelimit-unified-5h-utilization": "0.5" }, NOW)
			?.buckets[0]?.usedPct,
		50,
	),
);

const partial = readSnapshotFromHeaders(
	headerCfg(),
	{ "anthropic-ratelimit-unified-5h-utilization": "0.25" },
	NOW,
);
check("headers: a map with only SOME headers still reads the bucket it can", partial?.buckets.length === 1);
check("headers: the missing reset is simply absent", partial?.buckets[0]?.resetAt === undefined);

check(
	"headers: a map with NONE of the aliases is 'no reading', not a zeroed snapshot",
	readSnapshotFromHeaders(headerCfg(), { "x-other": "1" }, NOW) === undefined,
);
check("headers: an empty map is 'no reading'", readSnapshotFromHeaders(headerCfg(), {}, NOW) === undefined);
check(
	"headers: an absent map is 'no reading'",
	readSnapshotFromHeaders(headerCfg(), undefined, NOW) === undefined,
);
const noHeaderMap = { from: "endpoint", endpoint: { url: "https://x" }, quotas: headerCfg().quotas };
check(
	"headers: a config with no headers map cannot read a header map at all",
	readSnapshotFromHeaders(noHeaderMap, mixedCase, NOW) === undefined,
);

// ---------------------------------------------------------------------------
// 5. primaryBucket / bucketById / exhaustionDeadline
// ---------------------------------------------------------------------------

const twoBucketCfg = {
	from: "headers",
	headers: { used: "x-used", reset: "x-reset" },
	quotas: [
		{ id: "declared", primary: true, usedPct: "missing_alias" },
		{ id: "real", usedPct: "used", resetAt: "reset" },
	],
};
const twoBucketSnap = readSnapshotFromHeaders(
	twoBucketCfg,
	{ "x-used": "20", "x-reset": "2026-05-04T12:00:00Z" },
	NOW,
);
check(
	"the DECLARED primary is named even when that bucket produced no reading",
	twoBucketSnap?.primary === "declared",
	String(twoBucketSnap?.primary),
);
check(
	"primaryBucket still falls back positionally for DISPLAY",
	primaryBucket(twoBucketSnap)?.id === "real",
	String(primaryBucket(twoBucketSnap)?.id),
);
check("bucketById finds a bucket by id", bucketById(twoBucketSnap, "real")?.id === "real");
check("bucketById on an unknown id is undefined", bucketById(twoBucketSnap, "nope") === undefined);
check("primaryBucket of undefined is undefined", primaryBucket(undefined) === undefined);

// ENFORCEMENT is deliberately asymmetric with display. A declared primary that
// produced no reading makes NO claim, so a DIFFERENT bucket at 100% must not
// borrow its verdict and bench the entry — the same wrong-bucket bench the fix
// wave removed. `primaryBucket` WOULD pick that bucket for the status line,
// which is exactly why `exhaustionDeadline` does not use it when a primary is
// declared.
const unseenPrimarySpentOther = {
	buckets: [{ id: "other", kind: "window", unit: "percent", usedPct: 100, exhausted: true, resetAt: NOW + HOUR }],
	primary: "declared",
	source: "headers",
	fetchedAt: NOW,
};
check(
	"exhaustion: a declared-but-unseen primary claims nothing, even when ANOTHER bucket is spent",
	exhaustionDeadline(unseenPrimarySpentOther, NOW, EXHAUSTION_CAP_MS) === 0,
);
check(
	"exhaustion: the same spent bucket DOES bench when it is the declared primary",
	exhaustionDeadline({ ...unseenPrimarySpentOther, primary: "other" }, NOW, EXHAUSTION_CAP_MS) > 0,
);

// The same contract through the REAL reader, which is where the old code went
// wrong: it declined to name a declared primary whose alias produced no reading,
// so `exhaustionDeadline` fell back to `buckets[0]` and benched on a bucket the
// config never nominated. This snapshot is produced exactly that way.
const unseenSpentCfg = {
	from: "headers",
	headers: { used: "x-used", spent: "x-spent", reset: "x-reset" },
	quotas: [
		{ id: "declared", primary: true, usedPct: "missing_alias" },
		{ id: "other", usedPct: "used", exhausted: "spent", resetAt: "reset" },
	],
};
const unseenSpentSnap = readSnapshotFromHeaders(
	unseenSpentCfg,
	{ "x-used": "100", "x-spent": "true", "x-reset": "2099-01-01T00:00:00Z" },
	NOW,
);
check("the reader names the unseen declared primary", unseenSpentSnap?.primary === "declared");
check(
	"exhaustion: the unseen primary claims nothing even though `other` reads 100% and exhausted",
	exhaustionDeadline(unseenSpentSnap, NOW, EXHAUSTION_CAP_MS) === 0,
);

const snapOf = (bucket) => ({ buckets: [bucket], source: "headers", fetchedAt: NOW });

// --- mergeSnapshots: the union of two sources, bucket by bucket -------------
{
	const older = {
		buckets: [
			{ id: "endpoint_only", kind: "window", unit: "percent", usedPct: 40, resetAt: NOW + HOUR, source: "endpoint" },
			{ id: "hdr", kind: "window", unit: "percent", usedPct: 10, source: "endpoint" },
		],
		primary: "endpoint_only",
		source: "endpoint",
		fetchedAt: NOW,
	};
	const newer = {
		buckets: [{ id: "hdr", kind: "window", unit: "percent", usedPct: 55, source: "headers" }],
		primary: "hdr",
		source: "headers",
		fetchedAt: NOW + 1000,
	};
	const merged = mergeSnapshots(older, newer, NOW + 1000);
	check("merge: the newer reading wins per bucket id", bucketById(merged, "hdr")?.usedPct === 55);
	check("merge: ...and its source replaces the older one", bucketById(merged, "hdr")?.source === "headers");
	check(
		"merge: a bucket only the OLDER reading knew is kept",
		bucketById(merged, "endpoint_only")?.usedPct === 40,
	);
	check(
		"merge: ...with ITS OWN source (it was not re-read)",
		bucketById(merged, "endpoint_only")?.source === "endpoint",
	);
	check("merge: the snapshot source is the newer reading's", merged.source === "headers");
	check("merge: fetchedAt is the newer instant", merged.fetchedAt === NOW + 1000);
	check("merge: the result carries both buckets", merged.buckets.length === 2);

	const declined = mergeSnapshots(
		older,
		{
			buckets: [{ id: "hdr", kind: "window", unit: "percent", usedPct: 55, source: "headers" }],
			source: "headers",
			fetchedAt: NOW + 500,
		},
		NOW + 500,
	);
	check(
		"merge: primary survives a newer reading that declined to name one",
		declined.primary === "endpoint_only",
		String(declined.primary),
	);
	check(
		"merge: fetchedAt is monotonic (never moves backwards)",
		mergeSnapshots(older, newer, NOW - 5000).fetchedAt === NOW,
	);
	check("merge: no previous reading simply returns the new one", mergeSnapshots(undefined, newer, NOW + 1000) === newer);
}


check(
	"exhaustion: an exhausted bucket with no reset instant never benches (no way back)",
	exhaustionDeadline(
		snapOf({ id: "a", kind: "window", unit: "percent", exhausted: true }),
		NOW,
		EXHAUSTION_CAP_MS,
	) === 0,
);
check(
	"exhaustion: a far reset is capped at now + capMs",
	exhaustionDeadline(
		snapOf({ id: "a", kind: "window", unit: "percent", exhausted: true, resetAt: NOW + HOUR }),
		NOW,
		EXHAUSTION_CAP_MS,
	) === NOW + EXHAUSTION_CAP_MS,
	String(
		exhaustionDeadline(
			snapOf({ id: "a", kind: "window", unit: "percent", exhausted: true, resetAt: NOW + HOUR }),
			NOW,
			EXHAUSTION_CAP_MS,
		) - NOW,
	),
);
check(
	"exhaustion: a near reset is used as-is",
	exhaustionDeadline(
		snapOf({ id: "a", kind: "window", unit: "percent", exhausted: true, resetAt: NOW + MINUTE }),
		NOW,
		EXHAUSTION_CAP_MS,
	) === NOW + MINUTE,
);
check(
	"exhaustion: a reset already in the past does not bench",
	exhaustionDeadline(
		snapOf({ id: "a", kind: "window", unit: "percent", exhausted: true, resetAt: NOW - MINUTE }),
		NOW,
		EXHAUSTION_CAP_MS,
	) === 0,
);
check(
	"exhaustion: an unlimited bucket never benches",
	exhaustionDeadline(
		snapOf({
			id: "a",
			kind: "window",
			unit: "percent",
			exhausted: true,
			unlimited: true,
			resetAt: NOW + MINUTE,
		}),
		NOW,
		EXHAUSTION_CAP_MS,
	) === 0,
);
check(
	"exhaustion: a healthy bucket does not bench",
	exhaustionDeadline(
		snapOf({ id: "a", kind: "window", unit: "percent", usedPct: 10, resetAt: NOW + MINUTE }),
		NOW,
		EXHAUSTION_CAP_MS,
	) === 0,
);
const spentSecondary = {
	buckets: [
		{ id: "primary", kind: "window", unit: "percent", usedPct: 10, resetAt: NOW + MINUTE },
		{ id: "secondary", kind: "window", unit: "percent", exhausted: true, resetAt: NOW + HOUR },
	],
	primary: "primary",
	source: "headers",
	fetchedAt: NOW,
};
check(
	"exhaustion: a spent SECONDARY bucket does not bench the entry",
	exhaustionDeadline(spentSecondary, NOW, EXHAUSTION_CAP_MS) === 0,
);
// The regression the fix wave closed: a secondary at 100% used must not outvote a
// healthy primary. `primaryBucket` would return `buckets[0]`; enforcement reads
// the DECLARED primary, so this stays a no-claim.
check(
	"exhaustion: ...even when the secondary reads 100% and the primary is healthy",
	exhaustionDeadline(
		{
			...spentSecondary,
			buckets: [
				{ id: "primary", kind: "window", unit: "percent", usedPct: 20, resetAt: NOW + MINUTE },
				{ id: "secondary", kind: "window", unit: "percent", usedPct: 100, exhausted: true, resetAt: NOW + HOUR },
			],
		},
		NOW,
		EXHAUSTION_CAP_MS,
	) === 0,
);
check(
	"exhaustion: the same pool with the primary spent DOES bench",
	exhaustionDeadline({ ...spentSecondary, primary: "secondary" }, NOW, EXHAUSTION_CAP_MS) > 0,
);
check("isSnapshotFresh: an absent snapshot is never fresh", isSnapshotFresh(undefined, 1000, NOW) === false);
check(
	"isSnapshotFresh: a snapshot inside the TTL is fresh",
	isSnapshotFresh({ ...spentSecondary, fetchedAt: NOW }, 1000, NOW + 999) === true,
);
check(
	"isSnapshotFresh: a ttl of 0 always refreshes",
	isSnapshotFresh({ ...spentSecondary, fetchedAt: NOW }, 0, NOW) === false,
);

// ---------------------------------------------------------------------------
// 6. Formatting — footer tokens and the /keyrouter quota table
// ---------------------------------------------------------------------------

const footerSnap = {
	buckets: [
		{
			id: "five_hour",
			kind: "window",
			unit: "percent",
			usedPct: 42,
			used: 42,
			limit: 100,
			remaining: 58,
			resetAt: NOW + 45 * MINUTE,
		},
		{ id: "seven_day", kind: "window", unit: "percent", usedPct: 80, resetAt: NOW + 24 * HOUR },
	],
	primary: "five_hour",
	source: "headers",
	fetchedAt: NOW,
};
const token = (template) => formatQuotaFooter(footerSnap, template, NOW);

check("footer: {{primary.usedPct}} renders the rounded percentage", token("{{primary.usedPct}}") === "42");
check(
	"footer: {{primary.bar}} renders 6 of 14 cells at 42%",
	token("{{primary.bar}}") === "██████░░░░░░░░",
	token("{{primary.bar}}"),
);
check("footer: {{primary.remaining}} uses the unit", token("{{primary.remaining}}") === "58%");
check("footer: {{primary.limit}} uses the unit", token("{{primary.limit}}") === "100%");
check("footer: {{primary.used}} uses the unit", token("{{primary.used}}") === "42%");
check("footer: {{primary.resetIn}} renders the countdown", token("{{primary.resetIn}}") === "45m");
check("footer: {{primary.id}} renders the id", token("{{primary.id}}") === "five_hour");
check("footer: {{primary.unit}} renders the unit", token("{{primary.unit}}") === "percent");
check(
	"footer: {{primary.resetAt}} renders a local timestamp",
	(typeof token("{{primary.resetAt}}") === "string" && token("{{primary.resetAt}}").length > 0),
);
check("footer: {{count}} counts the buckets with a reading", token("{{count}}") === "2");
const counterSnap = snapOf({ id: "calls", kind: "count", unit: "count", used: 3 });
check(
	"footer: {{<id>.kind}} renders the kind",
	formatQuotaFooter(counterSnap, "{{primary.kind}}", NOW) === "count",
);
check(
	"footer: {{<id>.unlimited}} renders only when the bucket is unlimited",
	formatQuotaFooter(counterSnap, "{{primary.unlimited}}", NOW) === undefined &&
		formatQuotaFooter(
			snapOf({ id: "a", kind: "window", unit: "percent", unlimited: true }),
			"{{primary.unlimited}}",
			NOW,
		) === "unlimited",
);
check(
	"footer: {{<bucketId>.usedPct}} reaches a non-primary bucket",
	token("{{seven_day.usedPct}}") === "80",
);
check(
	"footer: a balance renders as currency",
	formatQuotaFooter(
		snapOf({ id: "balance", kind: "balance", unit: "usd", remaining: 12.5 }),
		"{{primary.remaining}}",
		NOW,
	) === "$12.50",
);

const unknown = token("used {{primary.usedPct}}% {{bogus}}");
check("footer: an unknown token renders as EMPTY", unknown === "used 42%", unknown);
check(
	"footer: an unknown token never echoes the braces",
	!String(unknown).includes("{{") && !String(unknown).includes("}}"),
);
check(
	"footer: an absent field renders as empty, not as a word",
	token("x{{primary.exhausted}}") === "x",
	token("x{{primary.exhausted}}"),
);
check(
	"footer: leftover separators and whitespace collapse",
	token("{{primary.usedPct}}% · {{nope}} · {{primary.resetIn}}") === "42% · 45m",
	token("{{primary.usedPct}}% · {{nope}} · {{primary.resetIn}}"),
);
check("footer: inner whitespace collapses", token("  a   {{primary.id}}  ") === "a five_hour");
check("footer: no snapshot is undefined (the caller clears the line)", formatQuotaFooter(undefined, "x", NOW) === undefined);
check(
	"footer: a template that renders nothing is undefined, not an empty line",
	token("{{bogus}}") === undefined,
	String(token("{{bogus}}")),
);
check(
	"footer: the default template is bar, percentage and countdown",
	token(undefined) === "██████░░░░░░░░ 42% · 45m",
	token(undefined),
);

// A remaining-only primary has no denominator, so the percentage default would
// print a dangling "%" ("███  % · 3h"). The default adapts to the shape; an
// explicit template is never touched.
const remainingOnlySnap = snapOf({ id: "balance", kind: "balance", unit: "usd", remaining: 12.5 });
const remainingOnlyDefault = formatQuotaFooter(remainingOnlySnap, undefined, NOW);
check(
	"footer: the default adapts to a remaining-only primary (no dangling '%')",
	remainingOnlyDefault === "░░░░░░░░░░░░░░ $12.50 left",
	remainingOnlyDefault,
);
check("footer: ...and never prints a bare percent sign", !String(remainingOnlyDefault).includes("%"));
check(
	"footer: an EXPLICIT template is still honoured verbatim for that shape",
	formatQuotaFooter(remainingOnlySnap, "{{primary.remaining}}", NOW) === "$12.50",
);

const table = formatQuotaTable(
	[
		{ name: "personal", active: true, snapshot: footerSnap },
		{ name: "backup", active: false, error: "HTTP 401" },
		{ name: "third", active: false },
	],
	NOW,
);
check("table: one line per row", table.length === 3);
check("table: the active row is marked ▶", table[0].startsWith("▶ personal "), table[0]);
check(
	"table: the rest of the pool is aligned to the widest name",
	table[1] === "  backup   ERR: HTTP 401",
	JSON.stringify(table[1]),
);
check("table: a failed probe prints its reason", table[1].includes("ERR: HTTP 401"));
check("table: a row with no reading yet says so", table[2] === "  third    no reading yet", JSON.stringify(table[2]));
check(
	"table: the snapshot row shows the bar, the percentage and the source",
	table[0] === "▶ personal ██████░░░░░░░░  42%  seven_day 80%  resets in 45m  [headers]",
	JSON.stringify(table[0]),
);
check(
	"table: exhausted and unlimited are called out",
	formatQuotaTable(
		[
			{
				name: "p",
				active: false,
				snapshot: snapOf({
					id: "a",
					kind: "window",
					unit: "percent",
					usedPct: 100,
					exhausted: true,
					resetAt: NOW + MINUTE,
				}),
			},
			{
				name: "q",
				active: false,
				snapshot: snapOf({ id: "a", kind: "window", unit: "percent", unlimited: true, resetAt: NOW + MINUTE }),
			},
		],
		NOW,
	)[0].includes("EXHAUSTED"),
);
check(
	"table: an unlimited row says 'unlimited'",
	formatQuotaTable(
		[
			{
				name: "q",
				active: false,
				snapshot: snapOf({ id: "a", kind: "window", unit: "percent", unlimited: true, resetAt: NOW + MINUTE }),
			},
		],
		NOW,
	)[0].includes("unlimited"),
);
check(
	"table: a stale row is marked, so an old reading never looks live",
	formatQuotaTable(
		[
			{
				name: "p",
				active: false,
				stale: true,
				snapshot: snapOf({ id: "a", kind: "window", unit: "percent", usedPct: 42, resetAt: NOW + MINUTE }),
			},
		],
		NOW,
	)[0].includes("(stale)"),
);
check(
	"table: a snapshot with no buckets says so instead of printing an empty row",
	formatQuotaTable([{ name: "z", active: false, snapshot: { buckets: [], source: "headers", fetchedAt: NOW } }], NOW)[0] ===
		"  z no bucket  [headers]",
);
check(
	"table: a balance-only row leads with its remaining amount",
	formatQuotaTable([{ name: "b", active: false, snapshot: snapOf({ id: "x", kind: "balance", unit: "usd", remaining: 12.5 }) }], NOW)[0].includes(
		"remaining $12.50",
	),
);

// ---------------------------------------------------------------------------
// 7. quota-probe — built requests, injected transport, single-flight
// ---------------------------------------------------------------------------

/** A fetch that records calls and answers from `responder`. */
const fakeFetch = (responder) => {
	const calls = [];
	const impl = (url, init) => {
		calls.push({ url, init });
		return Promise.resolve(responder(url, init, calls.length));
	};
	return { impl, calls };
};
const jsonResponse = (payload, status = 200) => ({
	ok: status >= 200 && status < 300,
	status,
	json: async () => payload,
	text: async () => JSON.stringify(payload),
});

const tokenharborCfg = {
	from: "endpoint",
	endpoint: { url: "https://tokenharbor.example/api/cli/free-tier", timeoutMs: 50, ttlMs: 1000 },
	quotas: [
		{
			id: "free",
			primary: true,
			unit: "percent",
			usedPct: "used_pct",
			resetAt: "reset_at",
			exhausted: "exhausted",
		},
		{
			id: "pass",
			unit: "percent",
			usedPct: "plan_used_pct",
			resetAt: "reset_at",
			exhausted: "plan_exhausted",
		},
	],
};
const tokenharborBody = {
	used_pct: 42,
	plan_used_pct: 5,
	reset_at: "2027-01-01T00:00:00Z",
	exhausted: false,
	plan_exhausted: false,
};
const keyCtx = (cfg = tokenharborCfg, entry = { name: "primary", value: "sk-live" }, poolKind = "keys") => ({
	providerId: "tokenharbor",
	poolKind,
	entry,
	cfg,
});

{
	const transport = fakeFetch(() => jsonResponse(tokenharborBody));
	const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	const result = await probes.probe(keyCtx(), NOW);
	check("probe: a 200 with a tokenharbor body produces a snapshot", result.snapshot !== undefined);
	check("probe: both buckets are read", result.snapshot?.buckets.length === 2);
	check("probe: the declared primary bucket is named", result.snapshot?.primary === "free");
	check("probe: the snapshot source is 'endpoint'", result.snapshot?.source === "endpoint");
	check("probe: the reading carries the attempt instant", result.snapshot?.fetchedAt === NOW);
	check("probe: no error is reported on success", result.error === undefined, String(result.error));
	check(
		"probe: the entry's own key is sent as a bearer credential",
		transport.calls[0]?.init.headers.Authorization === "Bearer sk-live",
		JSON.stringify(transport.calls[0]?.init.headers),
	);
	check("probe: the request is a GET against the configured url", transport.calls[0]?.url === tokenharborCfg.endpoint.url && transport.calls[0]?.init.method === "GET");
	check("probe: the result is remembered for diagnostics", probes.lastResult("tokenharbor", "primary") !== undefined);
}

{
	const transport = fakeFetch(() => jsonResponse({ error: "nope" }, 401));
	const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	let threw = false;
	let result;
	try {
		result = await probes.probe(keyCtx(), NOW);
	} catch (error) {
		threw = String(error);
	}
	check("probe: a 401 does not throw", threw === false, threw || "");
	check("probe: a 401 reports 'HTTP 401'", result?.error === "HTTP 401", String(result?.error));
	check("probe: a 401 keeps no snapshot", result?.snapshot === undefined);
}

{
	const transport = fakeFetch(() => ({
		ok: true,
		status: 200,
		json: async () => ({}),
		text: async () => "<html>proxy interstitial</html>",
	}));
	const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	const result = await probes.probe(keyCtx(), NOW);
	check(
		"probe: a non-JSON body reports a JSON problem, not a SyntaxError",
		typeof result.error === "string" && /JSON/.test(result.error) && !/Unexpected token/.test(result.error),
		String(result.error),
	);
	check("probe: a non-JSON body keeps no snapshot", result.snapshot === undefined);
}

{
	// Single-flight: two turns can ask while the first request is still open.
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const transport = fakeFetch(async () => {
		await gate;
		return jsonResponse(tokenharborBody);
	});
	const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	const first = probes.probe(keyCtx(), NOW);
	const second = probes.probe(keyCtx(), NOW);
	check("probe: a joining caller receives the SAME promise", first === second);
	check("probe: only one request is in flight for an entry", transport.calls.length === 1);
	release();
	const [a, b] = await Promise.all([first, second]);
	check("probe: exactly ONE fetch for two concurrent calls", transport.calls.length === 1, String(transport.calls.length));
	check("probe: both callers see the same result", a === b && a.snapshot !== undefined);
}

{
	// A transport that ignores its signal must still be bounded.
	const transport = fakeFetch(() => new Promise(() => {}));
	const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	const started = Date.now();
	const result = await probes.probe(keyCtx(), NOW);
	const elapsed = Date.now() - started;
	check("probe: a fetch that never resolves is reported as timed out", result.error === "timed out", String(result.error));
	check(
		"probe: the timeout fires near the configured bound, not later",
		elapsed >= 40 && elapsed < 1500,
		`${elapsed}ms for a 50ms timeout`,
	);
	check("probe: a timed-out attempt keeps no snapshot", result.snapshot === undefined);
}

{
	// A 200 whose body the config cannot read is a config problem, not a reading.
	const transport = fakeFetch(() => jsonResponse({ unrelated: 1 }));
	const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	const result = await probes.probe(keyCtx(), NOW);
	check(
		"probe: a 200 with no recognisable fields reports exactly that",
		result.error === "endpoint returned no recognisable quota fields",
		String(result.error),
	);
	check("probe: ...and keeps no snapshot", result.snapshot === undefined);
}

{
	// A transport failure is reported with its own wording, not as a timeout.
	const transport = fakeFetch(() => {
		throw new Error("ECONNREFUSED");
	});
	const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	const result = await probes.probe(keyCtx(), NOW);
	check("probe: a throwing transport does not throw either", result.error === "ECONNREFUSED", String(result.error));
}

{
	const transport = fakeFetch(() => jsonResponse(tokenharborBody));
	const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	await probes.probe(keyCtx(), NOW);
	const before = probes.lastResult("tokenharbor", "primary") !== undefined;
	probes.clear();
	check(
		"probe: clear() drops the cached result",
		before && probes.lastResult("tokenharbor", "primary") === undefined,
	);
}

{
	const transport = fakeFetch(() => jsonResponse(tokenharborBody));
	const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	let release;
	const gate = new Promise((resolve) => {
		release = resolve;
	});
	const slow = new QuotaProbes({
		fetchImpl: (url, init) => {
			transport.calls.push({ url, init });
			return gate.then(() => jsonResponse(tokenharborBody));
		},
		env: {},
	});
	const pending = slow.probe(keyCtx(), NOW);
	check(
		"shouldProbe: false while an attempt is in flight",
		slow.shouldProbe("tokenharbor", "primary", tokenharborCfg, undefined, NOW) === false,
	);
	release();
	await pending;

	// A FAILED attempt throttles exactly like a successful one.
	const failing = new QuotaProbes({ fetchImpl: fakeFetch(() => jsonResponse({}, 500)).impl, env: {} });
	await failing.probe(keyCtx(), NOW);
	check(
		"shouldProbe: false while the last FAILED attempt is younger than the TTL",
		failing.shouldProbe("tokenharbor", "primary", tokenharborCfg, undefined, NOW + 999) === false,
	);
	check(
		"shouldProbe: true once the TTL elapses after a failed attempt",
		failing.shouldProbe("tokenharbor", "primary", tokenharborCfg, undefined, NOW + 1000) === true,
	);
	check(
		"shouldProbe: true long after the TTL, still without a snapshot",
		failing.shouldProbe("tokenharbor", "primary", tokenharborCfg, undefined, NOW + 5000) === true,
	);

	const fresh = new QuotaProbes({ fetchImpl: fakeFetch(() => jsonResponse(tokenharborBody)).impl, env: {} });
	// The regression the old gate caused: a FAILED probe stores no snapshot, so a
	// gate that asked "is my reading young" said yes on every turn and turned a
	// broken endpoint into one request per turn. The gate is now the recorded
	// ATTEMPT (success or failure), which is why a SUCCESSFUL attempt throttles too.
	await fresh.probe(keyCtx(), NOW);
	check(
		"shouldProbe: false after a SUCCESSFUL attempt younger than the TTL (attempt time, not the reading)",
		fresh.shouldProbe("tokenharbor", "primary", tokenharborCfg, undefined, NOW + 999) === false,
	);
	check(
		"shouldProbe: true once the TTL elapses after a successful attempt",
		fresh.shouldProbe("tokenharbor", "primary", tokenharborCfg, undefined, NOW + 1000) === true,
	);
	check(
		"shouldProbe: true long after the TTL, still without a snapshot argument",
		fresh.shouldProbe("tokenharbor", "primary", tokenharborCfg, undefined, NOW + 5000) === true,
	);

	// A header-sourced reading is a DIFFERENT source answering a different
	// question. It must not veto an endpoint probe — otherwise a pool that
	// declares both sources would never ask the endpoint at all, because headers
	// arrive on every response and stay "fresh" forever.
	const headerSnapshot = { ...footerSnap, source: "headers", fetchedAt: NOW };
	const untouched = new QuotaProbes({ fetchImpl: fakeFetch(() => jsonResponse(tokenharborBody)).impl, env: {} });
	check(
		"shouldProbe: a fresh HEADERS snapshot alone does not veto the endpoint probe",
		untouched.shouldProbe("tokenharbor", "primary", tokenharborCfg, headerSnapshot, NOW + 500) === true,
	);
	const always = { ...tokenharborCfg, endpoint: { ...tokenharborCfg.endpoint, ttlMs: 0 } };
	check(
		"shouldProbe: a ttl of 0 means always",
		untouched.shouldProbe("tokenharbor", "primary", always, headerSnapshot, NOW) === true,
	);
	check(
		"shouldProbe: entries are keyed independently",
		untouched.shouldProbe("tokenharbor", "other", tokenharborCfg, undefined, NOW) === true,
	);
	check("probeKey is stable per (provider, entry)", probeKey("p", "e") === "p\u0000e");
}

// Auth resolution: the default is derived from the pool kind, never guessed.
{
	const oauthEntry = {
		name: "personal",
		value: "",
		credential: { type: "oauth", access: "tok-1", refresh: "r", expires: 1 },
	};
	const oauthCfg = {
		from: "endpoint",
		endpoint: { url: "https://api.anthropic.example/api/oauth/usage", authFrom: "oauth" },
		quotas: [{ id: "a", usedPct: "p" }],
	};
	check(
		"auth: an oauth pool sends credential.access",
		resolveCredential(oauthCfg, "oauth", oauthEntry, {}) === "tok-1",
	),
	check(
		"auth: buildRequest puts it behind the default 'Bearer ' prefix",
		buildRequest(keyCtx(oauthCfg, oauthEntry, "oauth"), {})?.init.headers.Authorization === "Bearer tok-1",
	);
	check(
		"auth: a keys pool defaults to its key",
		resolveCredential(tokenharborCfg, "keys", { name: "primary", value: "sk-live" }, {}) === "sk-live",
	);
	const noneCfg = {
		...tokenharborCfg,
		endpoint: { ...tokenharborCfg.endpoint, authFrom: "none" },
	};
	const noneRequest = buildRequest(keyCtx(noneCfg, { name: "primary", value: "" }), {});
	check("auth: authFrom 'none' still builds a request with no credential", noneRequest !== undefined);
	check(
		"auth: authFrom 'none' sends no auth header",
		noneRequest?.init.headers.Authorization === undefined,
		JSON.stringify(noneRequest?.init.headers),
	);
	const envCfg = {
		...tokenharborCfg,
		endpoint: { ...tokenharborCfg.endpoint, authFrom: "env", authEnv: "QUOTA_TOKEN" },
	};
	check(
		"auth: a keys pool with authFrom 'env' reads the named variable",
		buildRequest(keyCtx(envCfg), { QUOTA_TOKEN: "env-tok" })?.init.headers.Authorization === "Bearer env-tok",
	);
	check(
		"auth: authFrom 'env' with the variable unset refuses to send an anonymous call",
		buildRequest(keyCtx(envCfg), {}) === undefined,
	);
	check(
		"auth: authFrom 'env' with an EMPTY variable is missing, not a blank credential",
		resolveCredential(envCfg, "keys", { name: "primary", value: "sk-live" }, { QUOTA_TOKEN: "" }) === undefined,
	);
	check(
		"auth: ...and buildRequest returns undefined (never 'Bearer ')",
		buildRequest(keyCtx(envCfg), { QUOTA_TOKEN: "" }) === undefined,
	);
	check(
		"auth: authFrom 'env' with a WHITESPACE-ONLY variable is missing too",
		buildRequest(keyCtx(envCfg), { QUOTA_TOKEN: "   \t " }) === undefined,
	);
	check(
		"auth: a pool that cannot supply the configured credential builds nothing",
		buildRequest(keyCtx(tokenharborCfg, { name: "primary", value: "" }), {}) === undefined,
	);
	const customHeader = {
		...tokenharborCfg,
		endpoint: { ...tokenharborCfg.endpoint, authHeader: "X-Api-Key", authPrefix: "" },
	};
	check(
		"auth: authHeader/authPrefix are honoured",
		buildRequest(keyCtx(customHeader), {})?.init.headers["X-Api-Key"] === "sk-live",
	);
}

// buildRequest: interpolation, methods and the GET-with-body refusal.
{
	const geminiCfg = {
		from: "endpoint",
		endpoint: {
			url: "https://gemini.example/v1/projects/{{credential.project}}/usage",
			method: "POST",
			authFrom: "oauth",
			headers: { "X-Org": "{{env.ORG}}" },
			body: { project: "{{credential.project}}", model: "{{env.MODEL}}", fixed: 3 },
		},
		quotas: [{ id: "a", usedPct: "p" }],
	};
	const geminiEntry = {
		name: "personal",
		value: "",
		credential: { type: "oauth", access: "tok-1", refresh: "r", expires: 1, project: "proj-9" },
	};
	const request = buildRequest(keyCtx(geminiCfg, geminiEntry, "oauth"), { ORG: "org-1", MODEL: "flash" });
	check(
		"buildRequest: the url interpolates {{credential.<path>}}",
		request?.url === "https://gemini.example/v1/projects/proj-9/usage",
		String(request?.url),
	);
	check("buildRequest: POST is used as configured", request?.init.method === "POST");
	check(
		"buildRequest: a POST body is sent as JSON",
		request?.init.body === JSON.stringify({ project: "proj-9", model: "flash", fixed: 3 }),
		String(request?.init.body),
	);
	check(
		"buildRequest: Content-Type is added for a JSON body",
		request?.init.headers["Content-Type"] === "application/json",
	);
	check("buildRequest: {{env.NAME}} interpolates into a header", request?.init.headers["X-Org"] === "org-1");

	const unresolvedCfg = {
		...geminiCfg,
		endpoint: { ...geminiCfg.endpoint, url: "https://gemini.example/v1/{{credential.missing}}/usage" },
	};
	const unresolved = buildRequest(keyCtx(unresolvedCfg, geminiEntry, "oauth"), {});
	check(
		"buildRequest: an unresolved token becomes EMPTY, never sent literally",
		unresolved?.url === "https://gemini.example/v1//usage",
		String(unresolved?.url),
	);
	check("buildRequest: no '{{' survives into the url", !String(unresolved?.url).includes("{{"));
	check(
		"interpolate: nested credential paths resolve",
		interpolate("{{credential.a.b}}", { credential: { a: { b: "v" } } }) === "v",
	);
	check("interpolate: an unknown namespace becomes empty", interpolate("x{{nope}}y", {}) === "xy");

	const getWithBody = {
		...tokenharborCfg,
		endpoint: { ...tokenharborCfg.endpoint, method: "GET", body: { asked: true } },
	};
	check(
		"buildRequest: a GET body is dropped, not sent",
		buildRequest(keyCtx(getWithBody), {})?.init.body === undefined,
	);
	const bodyTransport = fakeFetch(() => jsonResponse(tokenharborBody));
	const bodyProbes = new QuotaProbes({ fetchImpl: bodyTransport.impl, env: {} });
	const bodyResult = await bodyProbes.probe(keyCtx(getWithBody), NOW);
	check(
		"probe: GET with a body is refused and named",
		typeof bodyResult.error === "string" && /GET/.test(bodyResult.error),
		String(bodyResult.error),
	);
	check("probe: a refused GET-with-body sends nothing", bodyTransport.calls.length === 0);
	check(
		"probe: an unusable endpoint reports a config problem",
		(
			await new QuotaProbes({ fetchImpl: bodyTransport.impl, env: {} }).probe(
				keyCtx({ ...tokenharborCfg, endpoint: { url: "https://x" }, from: "endpoint" }, { name: "p", value: "" }),
				NOW,
			)
		).error === "quota endpoint is not usable (missing url or credential)",
	);
	check(
		"endpointTtl / endpointTimeout expose the documented defaults",
		endpointTtl({ from: "headers", quotas: [] }) === 60_000 &&
			endpointTimeout({ from: "headers", quotas: [] }) === DEFAULT_TIMEOUT_MS,
	);
}

// ---------------------------------------------------------------------------
// 8. rotation — quota benches and the quota-first ordering
// ---------------------------------------------------------------------------

const slot = (name, extra = {}) => ({
	name,
	value: name,
	lastStatus: "untried",
	cooldownUntil: 0,
	overloadedUntil: 0,
	uses: 0,
	failures: 0,
	...extra,
});
const windowSnap = (resetIn, usedPct, extra = {}) => ({
	buckets: [{ id: "primary", kind: "window", unit: "percent", usedPct, resetAt: NOW + resetIn, ...extra }],
	source: "headers",
	fetchedAt: NOW,
});
const remainingWindowSnap = (resetIn, remaining) => ({
	buckets: [{ id: "primary", kind: "window", unit: "count", remaining, resetAt: NOW + resetIn }],
	source: "headers",
	fetchedAt: NOW,
});
const balanceSnap = (remaining) => ({
	buckets: [{ id: "primary", kind: "balance", unit: "usd", remaining }],
	source: "headers",
	fetchedAt: NOW,
});

{
	const benched = [slot("a", { quotaExhaustedUntil: NOW + MINUTE }), slot("b")];
	check("rotation: a quota-benched entry is skipped", pickNextKey(benched, 0, NOW) === 1);
	check(
		"rotation: the same entry is picked again once the deadline passes",
		pickNextKey(benched, 0, NOW + MINUTE) === 0,
	);
	check(
		"rotation: a bench on entry 0 does not shadow a preferred entry 1",
		pickNextKey(benched, 1, NOW) === 1,
	);
	check(
		"waitForNextKey: reports the quota deadline, not the (zero) cooldown",
		waitForNextKey([slot("a", { quotaExhaustedUntil: NOW + 5 * MINUTE }), slot("b", { quotaExhaustedUntil: NOW + 800 })], NOW) === 800,
	);
	check("waitForNextKey: 0 when any entry is free of a quota claim", waitForNextKey(benched, NOW) === 0);
	check(
		"waitForNextKey: takes the LATER of cooldown and quota claim",
		waitForNextKey(
			[slot("a", { quotaExhaustedUntil: NOW + 5 * MINUTE }), slot("b", { cooldownUntil: NOW + 2 * MINUTE })],
			NOW,
		) === 2 * MINUTE,
	);
	check(
		"rotation: with every entry benched, the soonest one is returned",
		pickNextKey(
			[slot("a", { quotaExhaustedUntil: NOW + 9 * MINUTE }), slot("b", { quotaExhaustedUntil: NOW + MINUTE })],
			0,
			NOW,
		) === 1,
	);
}

{
	const windows = [
		slot("one_hour", { quota: windowSnap(HOUR, 10) }),
		slot("five_min", { quota: windowSnap(5 * MINUTE, 10) }),
		slot("two_hour", { quota: windowSnap(2 * HOUR, 10) }),
	];
	check(
		"quota-first: the window resetting soonest wins (1h/5m/2h -> 5m)",
		pickStrategyNext(windows, 0, "quota-first", NOW) === 1,
		String(pickStrategyNext(windows, 0, "quota-first", NOW)),
	);

	const equalResets = [
		slot("thirty", { quota: windowSnap(HOUR, 30) }),
		slot("eighty", { quota: windowSnap(HOUR, 80) }),
	];
	check(
		"quota-first: equal resets drain the FULLER window first (80 over 30)",
		pickStrategyNext(equalResets, 0, "quota-first", NOW) === 1,
	);
	const tie = [
		slot("first", { quota: windowSnap(HOUR, 30) }),
		slot("second", { quota: windowSnap(HOUR, 30) }),
	];
	check(
		"quota-first: a full tie rotates away from the current entry",
		pickStrategyNext(tie, 1, "quota-first", NOW) === 0,
	);
	check(
		"quota-first: ...and from the other side too (never pins to the lowest index)",
		pickStrategyNext(tie, 0, "quota-first", NOW) === 1,
	);

	// `remaining`-only readings, equal resets: the more-SPENT window (the smaller
	// balance) is the one to spend, not the one with the most left.
	const remainingOnly = [
		slot("nearly_spent", { quota: remainingWindowSnap(HOUR, 5) }),
		slot("plenty_left", { quota: remainingWindowSnap(HOUR, 50) }),
	];
	check(
		"quota-first: equal resets spend the more-spent remaining-only window",
		pickStrategyNext(remainingOnly, 1, "quota-first", NOW) === 0,
		String(pickStrategyNext(remainingOnly, 1, "quota-first", NOW)),
	);

	const noReadings = [slot("a"), slot("b"), slot("c")];
	check(
		"quota-first: with no readings at all it behaves like round-robin",
		pickStrategyNext(noReadings, 1, "quota-first", NOW) ===
			pickStrategyNext(noReadings, 1, "round-robin", NOW),
	);
	check("quota-first: ...which here is the next entry in cycle order", pickStrategyNext(noReadings, 1, "quota-first", NOW) === 2);

	const balances = [slot("small", { quota: balanceSnap(5) }), slot("large", { quota: balanceSnap(50) })];
	check(
		"quota-first: a balance-only pool spends the LARGEST remaining first",
		pickStrategyNext(balances, 0, "quota-first", NOW) === 1,
	);
	const mixed = [slot("balance", { quota: balanceSnap(999) }), slot("window", { quota: windowSnap(HOUR, 10) })];
	check(
		"quota-first: a window with room outranks any balance (the window's remainder expires)",
		pickStrategyNext(mixed, 0, "quota-first", NOW) === 1,
	);

	check(
		"quota-first: a leased best candidate yields the next best",
		pickStrategyNext(windows, 0, "quota-first", NOW, new Set([1])) === 0,
		String(pickStrategyNext(windows, 0, "quota-first", NOW, new Set([1]))),
	);
	check(
		"quota-first: when EVERY candidate is leased, a best one is still returned",
		pickStrategyNext(windows, 0, "quota-first", NOW, new Set([0, 1, 2])) === 1,
	);

	const exhaustedFirst = [
		slot("spent", { quota: windowSnap(MINUTE, 100, { exhausted: true }) }),
		slot("roomy", { quota: windowSnap(2 * HOUR, 10) }),
	];
	check(
		"quota-first: an exhausted window is skipped, however soon it resets",
		pickStrategyNext(exhaustedFirst, 0, "quota-first", NOW) === 1,
	);

	const unlimitedEarly = [
		slot("unlimited", { quota: windowSnap(MINUTE, undefined, { unlimited: true }) }),
		slot("metered", { quota: windowSnap(HOUR, 50) }),
	];
	check(
		"quota-first: an unlimited early-reset window still ranks by its reset",
		pickStrategyNext(unlimitedEarly, 0, "quota-first", NOW) === 0,
	);

	const benchedBest = [
		slot("later", { quota: windowSnap(2 * HOUR, 10) }),
		slot("best", { quota: windowSnap(MINUTE, 10), quotaExhaustedUntil: NOW + HOUR }),
	];
	check(
		"quota-first: never selects an entry the provider says is spent",
		pickStrategyNext(benchedBest, 0, "quota-first", NOW) === 0,
	);
}

// ---------------------------------------------------------------------------
// 9. config.ts — the two realistic blocks, then every way to get one wrong
// ---------------------------------------------------------------------------

// Guarded as a block, not per assertion: a skipped section has to be visible in
// the summary, and the assertions themselves cannot be weakened into no-ops.
if (configImportError !== undefined) {
	console.log(`SKIP  9. config.ts section — config.ts could not be imported in this environment: ${configImportError}`);
} else {
	// The tokenharbor recipe: one request, two buckets sharing one 7-day window.
	const tokenharborRaw = {
		from: "endpoint",
		endpoint: { url: "https://tokenharbor.ai/api/cli/free-tier" },
		quotas: [
			{ id: "free", primary: true, unit: "percent", usedPct: "used_pct", resetAt: "reset_at", exhausted: "exhausted" },
			{ id: "pass", unit: "percent", usedPct: "plan_used_pct", resetAt: "reset_at", exhausted: "plan_exhausted" },
		],
		status: "{{free.bar}} free {{free.usedPct}}% · pass {{pass.usedPct}}% · {{free.resetIn}}",
		footer: true,
	};
	{
		const { cfg, warnings } = norm(tokenharborRaw, "tokenharbor");
		check("config: the tokenharbor block parses cleanly", cfg !== undefined && warnings.length === 0, warnings.join(" | "));
		check(
			"config: tokenharbor normalizes to the documented shape",
			sameShape(cfg, {
				from: ["endpoint"],
				endpoint: { url: "https://tokenharbor.ai/api/cli/free-tier" },
				headers: undefined,
				quotas: [
					{ id: "free", unit: "percent", usedPct: "used_pct", resetAt: "reset_at", exhausted: "exhausted", primary: true },
					{ id: "pass", unit: "percent", usedPct: "plan_used_pct", resetAt: "reset_at", exhausted: "plan_exhausted" },
				],
				status: tokenharborRaw.status,
				footer: true,
			}),
			JSON.stringify(cfg),
		);
		check("config: a single \"from\" is normalized to a list", sameShape(cfg?.from, ["endpoint"]));
		check(
			"config: no kind means the documented default, not an invented one",
			cfg?.quotas[0]?.kind === undefined,
		);
		check("config: footer:true survives", cfg?.footer === true);
	}

	// The Anthropic recipe: two windows over an OAuth usage endpoint.
	const anthropicRaw = {
		from: "endpoint",
		endpoint: {
			url: "https://api.anthropic.com/api/oauth/usage",
			authFrom: "oauth",
			headers: {
				"anthropic-version": "2023-06-01",
				"anthropic-beta": "oauth-2025-04-20",
				Accept: "application/json",
			},
			scope: "all",
		},
		quotas: [
			{ id: "five_hour", primary: true, unit: "percent", usedPct: "five_hour.utilization", resetAt: "five_hour.resets_at" },
			{ id: "seven_day", unit: "percent", usedPct: "seven_day.utilization", resetAt: "seven_day.resets_at" },
		],
	};
	{
		const { cfg, warnings } = norm(anthropicRaw, "anthropic");
		check("config: the two-bucket Anthropic block parses cleanly", cfg !== undefined && warnings.length === 0, warnings.join(" | "));
		check("config: both windows survive", cfg?.quotas.length === 2);
		check("config: the five-hour window is primary", cfg?.quotas[0]?.primary === true);
		check(
			"config: dotted paths are preserved verbatim",
			cfg?.quotas[0]?.resetAt === "five_hour.resets_at" && cfg?.quotas[1]?.usedPct === "seven_day.utilization",
		);
		check("config: authFrom 'oauth' survives", cfg?.endpoint?.authFrom === "oauth");
		check("config: scope 'all' survives (quota-first needs every account)", cfg?.endpoint?.scope === "all");
		check(
			"config: static endpoint headers survive",
			cfg?.endpoint?.headers?.["anthropic-beta"] === "oauth-2025-04-20",
		);
		check("config: an unset method stays unset so the probe defaults to GET", cfg?.endpoint?.method === undefined);
		check(
			"quotaSources: 'headers' is ordered before 'endpoint' whatever the user wrote",
			sameShape(quotaSources({ ...cfg, from: ["endpoint", "headers"], headers: { a: "b" } }), ["headers", "endpoint"]),
		);
	}

	{
		// Enums: a bad value costs the FIELD, never the bucket.
		const { cfg, warnings } = norm({
			from: "endpoint",
			endpoint: { url: "https://x.example/usage" },
			quotas: [{ id: "a", kind: "windowz", unit: "percentz", resetFormat: "whenever", scale: "half", usedPct: "p" }],
		});
		const bucket = cfg?.quotas[0];
		check("config: a bad kind is dropped, the bucket survives", bucket?.id === "a" && bucket.kind === undefined);
		check("config: a bad unit is dropped", bucket?.unit === undefined);
		check("config: a bad resetFormat is dropped", bucket?.resetFormat === undefined);
		check("config: a bad scale is dropped", bucket?.scale === undefined);
		check("config: each bad enum warns", warnings.length === 4, `${warnings.length}: ${warnings.join(" | ")}`);
	}
	{
		const { cfg, warnings } = norm({
			from: "endpoint",
			endpoint: { url: "https://x.example/usage", method: "PUT", authFrom: "robot", scope: "some" },
			quotas: [{ id: "a", usedPct: "p" }],
		});
		check("config: a bad method is dropped", cfg?.endpoint?.method === undefined);
		check("config: a bad authFrom is dropped", cfg?.endpoint?.authFrom === undefined);
		check("config: a bad scope is dropped", cfg?.endpoint?.scope === undefined);
		check("config: each bad endpoint enum warns", warnings.length === 3, String(warnings.length));
	}
	{
		const { cfg, warnings } = norm({ from: "sideways", quotas: [{ id: "a", usedPct: "p" }] });
		check("config: an unknown source ignores the whole block", cfg === undefined);
		check("config: ...and warns about the source", warnings.some((w) => w.includes("names no usable source")), warnings.join(" | "));
	}
	{
		const { cfg } = norm({ quotas: [{ id: "a", usedPct: "p" }] });
		check("config: a missing 'from' ignores the whole block", cfg === undefined);
	}
	{
		const { cfg, warnings } = norm({
			from: "endpoint",
			endpoint: { url: "https://x.example/usage" },
			quotas: [
				{ id: "dup", usedPct: "p" },
				{ id: "dup", usedPct: "q" },
			],
		});
		check("config: a duplicate bucket id is dropped, the first kept", cfg?.quotas.length === 1 && cfg.quotas[0].usedPct === "p");
		check("config: ...with a warning naming the repeat", warnings.some((w) => w.includes("repeats id")), warnings.join(" | "));
	}
	{
		const { cfg, warnings } = norm({
			from: "endpoint",
			endpoint: { url: "https://x.example/usage" },
			quotas: [{ id: "named", resetAt: "r" }],
		});
		check("config: a bucket naming no metric is dropped", cfg === undefined);
		check("config: ...and says why", warnings.some((w) => w.includes('names no "used"')), warnings.join(" | "));
		check("config: a block with no usable bucket is ignored entirely", warnings.some((w) => w.includes("no usable bucket")));
	}
	{
		const { cfg, warnings } = norm({ from: "endpoint", endpoint: {}, quotas: [{ id: "a", usedPct: "p" }] });
		check("config: an endpoint with no url drops that source", cfg === undefined);
		check("config: ...and warns", warnings.some((w) => w.includes("endpoint is unusable")), warnings.join(" | "));
	}
	{
		const { cfg, warnings } = norm({
			from: "endpoint",
			endpoint: { url: "https://x.example/usage", method: "GET", body: { asked: true } },
			quotas: [{ id: "a", usedPct: "p" }],
		});
		check("config: a GET body is dropped", cfg?.endpoint?.body === undefined);
		check("config: ...and warns rather than sending it", warnings.some((w) => w.includes('only sent with method "POST"')), warnings.join(" | "));
		check("config: the block survives a dropped body", cfg?.quotas.length === 1);
	}
	{
		const { cfg, warnings } = norm({ from: "headers", quotas: [{ id: "a", usedPct: "p" }] });
		check("config: a headers source with no headers map is dropped", cfg === undefined);
		check("config: ...and warns", warnings.some((w) => w.includes("maps no header name")), warnings.join(" | "));
	}
	{
		const { cfg, warnings } = norm({
			from: "endpoint",
			endpoint: { url: "https://x.example/usage", authFrom: "env" },
			quotas: [{ id: "a", usedPct: "p" }],
		});
		check("config: authFrom 'env' without authEnv keeps the source but warns", cfg?.endpoint?.authFrom === "env" && warnings.some((w) => w.includes('"authEnv" names no variable')), warnings.join(" | "));
	}
	{
		const { cfg } = norm({
			from: ["headers", "headers"],
			headers: { used: "x-used" },
			quotas: [{ id: "a", usedPct: "used" }],
		});
		check("config: duplicate sources are deduped (no doubled probe)", sameShape(cfg?.from, ["headers"]));
	}
	{
		const { cfg, warnings } = norm({
			from: "endpoint",
			endpoint: { url: "https://x.example/usage", timeoutMs: 999_999, ttlMs: -1 },
			quotas: [{ id: "a", usedPct: "p" }],
		});
		check("config: an over-long timeout is clamped", cfg?.endpoint?.timeoutMs === 60_000, String(cfg?.endpoint?.timeoutMs));
		check("config: a negative ttl falls back to the default (unset)", cfg?.endpoint?.ttlMs === undefined);
		check("config: both endpoint bounds warn", warnings.length === 2, String(warnings.length));
	}
	{
		const { cfg, warnings } = norm({
			from: "endpoint",
			endpoint: { url: "https://x.example/usage" },
			quotas: [
				{ id: "a", primary: true, usedPct: "p" },
				{ id: "b", primary: true, usedPct: "q" },
			],
			status: 42,
			footer: "yes",
		});
		check("config: a second primary is demoted, not dropped", cfg?.quotas.length === 2 && cfg.quotas[0].primary === true && cfg.quotas[1].primary === undefined);
		check("config: a non-string status is dropped", cfg?.status === undefined);
		check("config: a non-boolean footer is dropped", cfg?.footer === undefined);
		check("config: presentation fields warn", warnings.some((w) => w.includes('already the primary')) && warnings.some((w) => w.includes('"quota.status"')) && warnings.some((w) => w.includes('"quota.footer"')), warnings.join(" | "));
	}
	{
		const { cfg, warnings } = norm({
			from: "endpoint",
			endpoint: { url: "https://x.example/usage" },
			quotas: [{ id: "a", usedPct: "p", pick: "USD" }],
		});
		check("config: a non-object pick is dropped", cfg?.quotas[0]?.pick === undefined && warnings.some((w) => w.includes('must be an object')), warnings.join(" | "));
	}
	{
		const { cfg, warnings } = norm({ from: "endpoint", endpoint: { url: "https://x" }, quotas: "a" });
		check("config: a non-array quotas block ignores the whole thing", cfg === undefined);
		check("config: ...and warns", warnings.some((w) => w.includes("non-empty array")), warnings.join(" | "));
	}
	{
		const { cfg, warnings } = norm("not an object");
		check("config: a non-object quota block ignores the whole thing", cfg === undefined && warnings.length === 1, warnings.join(" | "));
	}
	{
		const warnings = [];
		check("config: an absent quota block is simply undefined", normalizeQuota(undefined, "p", warnings) === undefined && warnings.length === 0);
	}

	// normalizeStrategy: the quota gate, and the degradation that already existed.
	{
		const warnings = [];
		check(
			"strategy: 'quota-first' degrades to round-robin without a quota block",
			normalizeStrategy("quota-first", "keys", "pool", warnings) === "round-robin",
		);
		check(
			"strategy: ...with a warning that says why",
			warnings.some((w) => w.includes('declares no "quota" block')),
			warnings.join(" | "),
		);
		check(
			"strategy: 'quota-first' stays quota-first WITH a quota block",
			normalizeStrategy("quota-first", "keys", "pool", [], { hasQuota: true }) === "quota-first",
		);
		check(
			"strategy: 'quota-first' stays quota-first for an oauth pool too",
			normalizeStrategy("quota-first", "oauth", "pool", [], { hasQuota: true }) === "quota-first",
		);

		// `quota-first` needs a reading for EVERY entry. An endpoint-only block on
		// the default `scope: "active"` probes just the entry in effect, so the
		// strategy would quietly pin the pool — warn, but do NOT degrade: widening
		// the scope costs a request per entry and is the operator's call.
		const oneEntryQuota = {
			from: ["endpoint"],
			endpoint: { url: "https://x.example/usage", scope: "active" },
			quotas: [{ id: "a", usedPct: "p" }],
		};
		const narrowWarnings = [];
		check(
			"strategy: 'quota-first' + endpoint-only WITHOUT scope 'all' does not degrade",
			normalizeStrategy("quota-first", "keys", "pool", narrowWarnings, { quota: oneEntryQuota }) ===
				"quota-first",
			narrowWarnings.join(" | "),
		);
		check(
			"strategy: ...and warns that only the entry in effect would be probed",
			narrowWarnings.some((w) => w.includes("scope") && w.includes("active")),
			narrowWarnings.join(" | "),
		);

		const wideWarnings = [];
		const wideQuota = { ...oneEntryQuota, endpoint: { ...oneEntryQuota.endpoint, scope: "all" } };
		check(
			"strategy: ...with scope 'all' it does not warn",
			normalizeStrategy("quota-first", "keys", "pool", wideWarnings, { quota: wideQuota }) === "quota-first" &&
				wideWarnings.length === 0,
			wideWarnings.join(" | "),
		);

		const headerWarnings = [];
		const headerQuota = {
			from: ["headers", "endpoint"],
			headers: { used: "x-used" },
			endpoint: { url: "https://x.example/usage", scope: "active" },
			quotas: [{ id: "a", usedPct: "used" }],
		};
		check(
			"strategy: ...a headers source keeps it from warning too",
			normalizeStrategy("quota-first", "keys", "pool", headerWarnings, { quota: headerQuota }) === "quota-first" &&
				headerWarnings.length === 0,
			headerWarnings.join(" | "),
		);
		check(
			"strategy: hasQuota:false still degrades",
			normalizeStrategy("quota-first", "keys", "pool", [], { hasQuota: false }) === "round-robin",
		);

		const staleWarnings = [];
		check(
			"strategy: 'stalest-first' still degrades to round-robin on a keys pool",
			normalizeStrategy("stalest-first", "keys", "pool", staleWarnings) === "round-robin",
		);
		check("strategy: ...with the existing warning", staleWarnings.some((w) => w.includes("token expiry")), staleWarnings.join(" | "));
		check(
			"strategy: 'stalest-first' is kept on an oauth pool",
			normalizeStrategy("stalest-first", "oauth", "pool", []) === "stalest-first",
		);
		const badWarnings = [];
		check("strategy: an unknown value falls back to failover", normalizeStrategy("nope", "keys", "pool", badWarnings) === "failover");
		check("strategy: ...and warns", badWarnings.some((w) => w.includes("is not one of")), badWarnings.join(" | "));
		check("strategy: an absent value is failover, silently", normalizeStrategy(undefined, "keys", "pool", []) === "failover");
	}
}

console.log(
	`\n${checks - failures}/${checks} quota checks pass` +
		(configImportError === undefined ? "" : " (section 9, config.ts, was SKIPPED — see above)"),
);
if (failures > 0) process.exit(1);