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
	formatFieldValue,
	formatQuotaFooter,
	formatQuotaTable,
	isBucketSpent,
	isRankableBucket,
	isSnapshotFresh,
	mergeSnapshots,
	normalizeReset,
	pickElement,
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
const { compareQuotaUrgency, pickNextKey, pickStrategyNext, waitForNextKey } = await import("../rotation.ts");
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

// `pickElement` is the other half of that walk: `pick` narrows an array by
// property equality on the way through it. An array holding NO object can never be
// narrowed that way, so `find` would miss every element and the array would be LOST
// — and an array of strings is exactly what a custom field points at (a model list;
// see the `pick` + `models` case in section 10). Returning it whole cannot invent a
// reading either: `toNumber` rejects an array, so a metric pointing at one is a miss
// either way. Only a custom field can use that array, and only if it survives.
const pickedArray = [
	{ modelId: "gpt-4", used_pct: 10 },
	{ modelId: "other", used_pct: 90 },
];
check(
	"pickElement narrows an array of objects to the matching one",
	pickElement(pickedArray, { modelId: "other" }) === pickedArray[1],
	JSON.stringify(pickElement(pickedArray, { modelId: "other" })),
);
check(
	"pickElement: no match among objects is a MISS, never a fallback to the first",
	pickElement(pickedArray, { modelId: "nope" }) === undefined,
);
check(
	"pickElement: an array of scalars is returned WHOLE (nothing there could match)",
	sameShape(pickElement(["m1", "m2"], { modelId: "m1" }), ["m1", "m2"]),
);
// The boundary of that rule: ONE object is enough to make the array narrowable, so
// the guard above is "no object at all", not "scalars only".
const mixedPickArray = [{ modelId: "a" }, "x"];
check(
	"pickElement: an array with any object in it is still narrowed",
	pickElement(mixedPickArray, { modelId: "a" }) === mixedPickArray[0],
);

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
// `QuotaRow.stale` and its `(stale)` suffix are GONE: a reading is described by
// what it reports, not by an age the row cannot act on. What is left to pin is the
// absence, and the strongest form of it is that a caller still passing the removed
// property cannot bring the marker back — a re-added rendering would otherwise be
// silent here.
const staleRow = {
	name: "p",
	active: false,
	snapshot: snapOf({ id: "a", kind: "window", unit: "percent", usedPct: 42, resetAt: NOW + MINUTE }),
};
const rowWithLeftoverStaleFlag = formatQuotaTable([{ ...staleRow, stale: true }], NOW)[0];
const rowWithout = formatQuotaTable([staleRow], NOW)[0];
check(
	"table: NO row ever shows a stale marker (the field is gone)",
	rowWithLeftoverStaleFlag === rowWithout && !rowWithLeftoverStaleFlag.toLowerCase().includes("stale"),
	JSON.stringify(rowWithLeftoverStaleFlag),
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

	// THE REGRESSION `isBucketSpent` WAS EXTRACTED FOR, asserted through the REAL
	// PICKER rather than through the comparator: a provider reports `unlimited: true`
	// BESIDE a legacy figure that reads 100% used (GitHub Copilot's
	// `premium_interactions` is exactly this shape). `pickQuotaFirst` used to ask
	// `(bucket.usedPct ?? 0) >= 100` inline and skipped such an entry, benching the one
	// credential the flag exists to protect. Reverting that call site to the inline
	// comparison makes this case fail.
	//
	// The `unlimitedEarly` case above cannot catch that: its bucket has NO `usedPct`,
	// so the old expression read `0 >= 100` and let it through for the wrong reason —
	// which is precisely why the call site needs its own case.
	const unlimitedFullEarly = [
		slot("unlimited_full", { quota: windowSnap(MINUTE, 100, { unlimited: true }) }),
		slot("metered", { quota: windowSnap(HOUR, 50) }),
	];
	check(
		"quota-first: an unlimited entry reading usedPct 100 is still SERVED (sooner reset wins)",
		pickStrategyNext(unlimitedFullEarly, 0, "quota-first", NOW) === 0,
		String(pickStrategyNext(unlimitedFullEarly, 0, "quota-first", NOW)),
	);
	check(
		"quota-first: ...and the metered entry is not preferred over it by a spent penalty",
		pickStrategyNext(unlimitedFullEarly, 1, "quota-first", NOW) === 0,
		String(pickStrategyNext(unlimitedFullEarly, 1, "quota-first", NOW)),
	);

	const benchedBest = [
		slot("later", { quota: windowSnap(2 * HOUR, 10) }),
		slot("best", { quota: windowSnap(MINUTE, 10), quotaExhaustedUntil: NOW + HOUR }),
	];
	check(
		"quota-first: never selects an entry the provider says is spent",
		pickStrategyNext(benchedBest, 0, "quota-first", NOW) === 0,
	);

	// A reading can outlive its window: a cached snapshot from before a rollover
	// carries a resetAt in the past, which used to sort FIRST and make the key
	// whose window had just rolled over look like the most urgent entry. A stale
	// window must be unranked exactly like a missing resetAt, not treated as
	// "resetting soonest".
	const staleVsFresh = [
		slot("stale_soonest", { quota: windowSnap(-MINUTE, 90) }),
		slot("fresh_later", { quota: windowSnap(2 * HOUR, 10) }),
	];
	check(
		"quota-first: an expired resetAt is stale and does not beat a fresh window",
		pickStrategyNext(staleVsFresh, 0, "quota-first", NOW) === 1,
		String(pickStrategyNext(staleVsFresh, 0, "quota-first", NOW)),
	);
	const freshThenStale = [
		slot("fresh", { quota: windowSnap(2 * HOUR, 10) }),
		slot("stale", { quota: windowSnap(-MINUTE, 90) }),
	];
	check(
		"quota-first: ...even when the stale entry is current and the fresh one is earlier in pool order",
		pickStrategyNext(freshThenStale, 1, "quota-first", NOW) === 0,
		String(pickStrategyNext(freshThenStale, 1, "quota-first", NOW)),
	);
	const boundaryStale = [
		slot("just_reset", { quota: windowSnap(0, 99) }),
		slot("fresh", { quota: windowSnap(HOUR, 10) }),
	];
	check(
		"quota-first: resetAt == now is already stale (the window has rolled over)",
		pickStrategyNext(boundaryStale, 0, "quota-first", NOW) === 1,
		String(pickStrategyNext(boundaryStale, 0, "quota-first", NOW)),
	);
	const allStale = [
		slot("stale_a", { quota: windowSnap(-2 * MINUTE, 10) }),
		slot("stale_b", { quota: windowSnap(-MINUTE, 10) }),
	];
	check(
		"quota-first: when every window is stale it falls back to round-robin",
		pickStrategyNext(allStale, 0, "quota-first", NOW) ===
			pickStrategyNext(allStale, 0, "round-robin", NOW),
		String(pickStrategyNext(allStale, 0, "quota-first", NOW)),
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
	//
	// `scope` is deliberately ABSENT: the field was removed from the schema, so this
	// block is the "never mentioned it" half of the migration case right below.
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

	// MIGRATION: `quota.endpoint.scope` was removed. A config that still carries it
	// must LOAD, IGNORE the field, and say so exactly ONCE. Both halves of that are
	// asserted separately on purpose: the warning is the only thing that tells a user
	// their knob stopped turning, and "otherwise identical" is what proves the value
	// was not quietly honoured (a config still steering the probe would be worse than
	// one that failed to load).
	{
		const withScope = { ...anthropicRaw, endpoint: { ...anthropicRaw.endpoint, scope: "all" } };
		const scoped = norm(withScope, "anthropic");
		const clean = norm(anthropicRaw, "anthropic");
		check(
			"config: a removed 'scope' warns exactly once, naming the field",
			scoped.warnings.length === 1 &&
				scoped.warnings[0].includes("quota.endpoint.scope") &&
				scoped.warnings[0].includes("removed"),
			scoped.warnings.join(" | "),
		);
		check(
			"config: ...while the same block without it warns not at all",
			clean.warnings.length === 0,
			clean.warnings.join(" | "),
		);
		check(
			"config: ...and the normalised block is IDENTICAL either way (the value is not read)",
			sameShape(scoped.cfg, clean.cfg),
			`${canon(scoped.cfg)}\n  vs ${canon(clean.cfg)}`,
		);
		check(
			"config: ...so the endpoint carries no 'scope' key at all",
			scoped.cfg !== undefined && !Object.hasOwn(scoped.cfg.endpoint, "scope"),
			canon(scoped.cfg?.endpoint),
		);
		// The value is not even validated: the field is gone, so ANY leftover value is
		// the same migration warning rather than a second "bad value" one.
		const junk = norm({ ...withScope, endpoint: { ...withScope.endpoint, scope: "nonsense" } }, "anthropic");
		check(
			"config: ...a leftover junk value is not a second 'bad enum' complaint",
			junk.warnings.length === 1 && sameShape(junk.cfg, clean.cfg),
			junk.warnings.join(" | "),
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
			endpoint: { url: "https://x.example/usage", method: "PUT", authFrom: "robot" },
			quotas: [{ id: "a", usedPct: "p" }],
		});
		check("config: a bad method is dropped", cfg?.endpoint?.method === undefined);
		check("config: a bad authFrom is dropped", cfg?.endpoint?.authFrom === undefined);
		check("config: each bad endpoint enum warns", warnings.length === 2, warnings.join(" | "));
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

		// `quota-first` used to warn when an endpoint-only block on the default
		// `scope: "active"` would only ever read the entry in effect. Both the field and
		// that warning are gone: the strategy needs a reading per entry, and the probe
		// rule itself now takes care of it (each entry once, under `quota-first`). What
		// is left to pin is that such a block neither degrades the strategy nor warns.
		const oneEntryQuota = {
			from: ["endpoint"],
			endpoint: { url: "https://x.example/usage" },
			quotas: [{ id: "a", usedPct: "p" }],
		};
		const narrowWarnings = [];
		check(
			"strategy: 'quota-first' + endpoint-only does not degrade and does not warn",
			normalizeStrategy("quota-first", "keys", "pool", narrowWarnings, { quota: oneEntryQuota }) ===
				"quota-first" && narrowWarnings.length === 0,
			narrowWarnings.join(" | "),
		);

		const headerWarnings = [];
		const headerQuota = {
			from: ["headers", "endpoint"],
			headers: { used: "x-used" },
			endpoint: { url: "https://x.example/usage" },
			quotas: [{ id: "a", usedPct: "used" }],
		};
		check(
			"strategy: ...same for a headers+endpoint block",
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

// ---------------------------------------------------------------------------
// 10. custom fields — a bucket key the loader does not know is a PATH into the
//     provider document, carried into the reading as a DISPLAY value and
//     rendered by name
// ---------------------------------------------------------------------------
//
// Nothing here is provider-aware: `requests` and `models` are words this loader
// never learns, so a pool declares them as flat bucket keys and a template reads
// them back. What the cases below pin down is the SHAPE of that contract — a
// name is present exactly when the document had a usable value at its path, and
// the value is reduced to something a footer can print rather than stringified
// blind.

// Custom fields are read through a CONFIG, so this half is guarded like section
// 9: without config.ts there is no `normalizeQuota` to build one with.
if (configImportError !== undefined) {
	console.log(
		`SKIP  10. custom fields — config.ts could not be imported in this environment: ${configImportError}`,
	);
} else {
	// The declaration is FLAT: `requests` sits beside `usedPct`, not inside a
	// nested `fields` wrapper. The loader collects every key it does not read
	// itself.
	const customCfg = norm({
		from: "endpoint",
		endpoint: { url: "https://x.example/usage" },
		quotas: [
			{
				id: "free",
				primary: true,
				usedPct: "used_pct",
				requests: "req_used",
				models: "models",
			},
		],
	});
	check(
		"custom: a key the loader does not read lands in `fields` as a path",
		sameShape(customCfg.cfg?.quotas[0]?.fields, { models: "models", requests: "req_used" }),
		JSON.stringify(customCfg.cfg?.quotas[0]?.fields),
	);
	// The declaration becomes a `fields` ENTRY and nothing else, so the bucket holds
	// exactly the keys the loader reads itself plus that one map. Asserting the WHOLE
	// key set (rather than "`requests` is not a key") is what makes this case detect
	// the bug it names: `quotas[0].requests === undefined` was also true with the whole
	// collection reverted, where it proved nothing at all.
	check(
		"custom: the bucket holds exactly the loader's own keys plus `fields`",
		sameShape(Object.keys(customCfg.cfg?.quotas[0] ?? {}).sort(), ["fields", "id", "primary", "usedPct"]),
		JSON.stringify(Object.keys(customCfg.cfg?.quotas[0] ?? {}).sort()),
	);
	// ...and the declaration is CLEAN: no warning, both names present with their
	// paths. The `fields` half is what makes "no warnings" worth asserting — a
	// reverted collector warns about nothing either, and stays silent about a config
	// it did not load.
	check(
		"custom: the declaration is clean — no warning, both names in the map",
		customCfg.warnings.length === 0 &&
			sameShape(customCfg.cfg?.quotas[0]?.fields, { models: "models", requests: "req_used" }),
		`${customCfg.warnings.join(" | ")} fields=${JSON.stringify(customCfg.cfg?.quotas[0]?.fields)}`,
	);

	const customBody = { used_pct: 42, req_used: 128, models: ["a", "b"] };
	const customSnap = readSnapshotFromBody(customCfg.cfg, customBody, NOW);
	const customBucket = customSnap?.buckets[0];
	check(
		"custom: a numeric field reads as a number",
		customBucket?.fields?.requests === 128,
		JSON.stringify(customBucket?.fields),
	);
	check(
		"custom: an array field reads as an array, order preserved",
		sameShape(customBucket?.fields?.models, ["a", "b"]),
		JSON.stringify(customBucket?.fields?.models),
	);

	const stringBucket = readSnapshotFromBody(customCfg.cfg, { ...customBody, req_used: "128" }, NOW)
		?.buckets[0];
	check(
		'custom: a numeric STRING is kept as a string ("128"), not coerced to a number',
		stringBucket?.fields?.requests === "128" && typeof stringBucket?.fields?.requests === "string",
		JSON.stringify(stringBucket?.fields?.requests),
	);

	// A path that resolves nothing is the SAME thing as an undeclared field, so
	// the name must be absent rather than bound to `undefined`/0/"". A present-
	// but-empty name is the one answer a template could not tell from a real zero.
	const missingBucket = readSnapshotFromBody(customCfg.cfg, { used_pct: 42, models: ["a"] }, NOW)
		?.buckets[0];
	check(
		"custom: a path that resolves nothing leaves the NAME ABSENT",
		missingBucket?.fields !== undefined && "requests" in missingBucket.fields === false,
		JSON.stringify(missingBucket?.fields),
	);
	check(
		"custom: the sibling field that DID resolve is still there",
		sameShape(missingBucket?.fields?.models, ["a"]),
	);

	// A `pick` and a custom field on the SAME bucket, which is where the array rule
	// earns its keep: `pick` narrows every array the walk crosses, and a field may
	// point at an array of STRINGS (a model list) that property equality can never
	// match. Narrowing it anyway turned the field into a silent miss — a declaration
	// the user can see in their config and never in their footer — while the pick must
	// still narrow the array the METRIC comes from.
	const pickedCfg = norm({
		from: "endpoint",
		endpoint: { url: "https://x.example/usage" },
		quotas: [
			{
				id: "free",
				primary: true,
				usedPct: "buckets.used_pct",
				pick: { modelId: "gpt-4" },
				models: "models",
			},
		],
	}).cfg;
	const pickedBucket = readSnapshotFromBody(
		pickedCfg,
		{
			buckets: [
				{ modelId: "gpt-4", used_pct: 10 },
				{ modelId: "other", used_pct: 90 },
			],
			models: ["m1", "m2"],
		},
		NOW,
	)?.buckets[0];
	check(
		"custom: `pick` still narrows the array the METRIC comes from",
		pickedBucket?.usedPct === 10,
		JSON.stringify(pickedBucket),
	);
	check(
		"custom: ...and a string-array field on the same bucket SURVIVES the pick",
		sameShape(pickedBucket?.fields?.models, ["m1", "m2"]),
		JSON.stringify(pickedBucket?.fields),
	);

	// Every printable shape, and every shape that is NOT printable. The bucket
	// keeps a metric of its own so it can never be dropped for another reason.
	const shapeCfg = norm({
		from: "endpoint",
		endpoint: { url: "https://x.example/usage" },
		quotas: [
			{
				id: "free",
				primary: true,
				usedPct: "used_pct",
				obj: "obj_val",
				nul: "null_val",
				arr_obj: "arr_obj",
				mixed: "mixed",
				flag: "flag",
				frac: "frac",
				int: "int",
				list: "list",
			},
		],
	}).cfg;
	const shapeBody = {
		used_pct: 10,
		obj_val: { a: 1 },
		null_val: null,
		arr_obj: [{ a: 1 }],
		mixed: ["x", { a: 1 }, 7, null],
		flag: true,
		frac: 3.14159,
		int: 7,
		list: ["a", "b"],
	};
	const shapeFields = readSnapshotFromBody(shapeCfg, shapeBody, NOW)?.buckets[0]?.fields;
	check("custom: an object is DROPPED (never '[object Object]')", shapeFields !== undefined && !("obj" in shapeFields));
	check("custom: a null is DROPPED (a miss, never a zero)", !("nul" in shapeFields));
	check(
		"custom: an array of objects is a miss, not an empty list",
		!("arr_obj" in shapeFields),
		JSON.stringify(shapeFields?.arr_obj),
	);
	check(
		"custom: an array mixing scalars and objects keeps ONLY the scalars",
		sameShape(shapeFields?.mixed, ["x", 7]),
		JSON.stringify(shapeFields?.mixed),
	);
	check("custom: a boolean renders 'true'", formatFieldValue(shapeFields.flag) === "true");
	check(
		"custom: a fractional number rounds to 2dp",
		formatFieldValue(shapeFields.frac) === "3.14",
		formatFieldValue(shapeFields.frac),
	);
	check("custom: an integer prints verbatim", formatFieldValue(shapeFields.int) === "7");
	check("custom: an array joins with ', '", formatFieldValue(shapeFields.list) === "a, b");

	// A token has to mean exactly ONE thing, so a name the renderer already
	// answers is refused — the built-in keeps rendering, the declaration warns.
	const reserved = norm({
		from: "endpoint",
		endpoint: { url: "https://x.example/usage" },
		quotas: [
			{
				id: "free",
				primary: true,
				usedPct: "used_pct",
				resetAt: "reset_at",
				bar: "barish",
				count: "countish",
				resetIn: "resetish",
			},
		],
	});
	check(
		"custom: a reserved token name warns for EACH of bar/count/resetIn",
		["bar", "count", "resetIn"].every((name) =>
			reserved.warnings.some((w) => w.includes(`.${name}"`) && w.includes("built-in wins")),
		),
		reserved.warnings.join(" | "),
	);
	check(
		"custom: a bucket whose only extras were reserved keeps no fields map",
		reserved.cfg?.quotas[0]?.fields === undefined,
		JSON.stringify(reserved.cfg?.quotas[0]?.fields),
	);
	// The refusal above is a CONFIG decision, so on its own it says nothing about the
	// RENDERER — and the renderer is where "the built-in wins" has to be true, because
	// a bucket can carry any `fields` map at all (a snapshot built by hand, a map from
	// an older config, or the loader's reserved-name rule being relaxed later). The
	// snapshot below therefore carries a `fields` map that tries to take over all three
	// names, and every case asks for the BUILT-IN value: with the switch consulting
	// `fields` first, `bar` and `resetIn` each render "SHADOW" and fail (verified by
	// reverting it). `count` is asserted for a smaller reason and is labelled as much:
	// it is answered before the bucket is even looked up, so the only way a bucket
	// field could take it over is that early return moving, and this case notices.
	const shadowedSnap = snapOf({
		id: "free",
		kind: "window",
		unit: "percent",
		usedPct: 42,
		resetAt: NOW + 45 * MINUTE,
		fields: { bar: "SHADOW", count: "SHADOW", resetIn: "SHADOW" },
	});
	check(
		"custom: a `fields` map can never take over the built-in bar",
		formatQuotaFooter(shadowedSnap, "{{free.bar}}", NOW) === "██████░░░░░░░░",
		formatQuotaFooter(shadowedSnap, "{{free.bar}}", NOW),
	);
	check(
		"custom: ...nor the snapshot-level count, which is answered before any bucket field",
		formatQuotaFooter(shadowedSnap, "{{count}}", NOW) === "1",
		formatQuotaFooter(shadowedSnap, "{{count}}", NOW),
	);
	check(
		"custom: ...nor resetIn",
		formatQuotaFooter(shadowedSnap, "{{free.resetIn}}", NOW) === "45m",
		formatQuotaFooter(shadowedSnap, "{{free.resetIn}}", NOW),
	);

	// `fields` is a plain object, so a lookup BY NAME also answers INHERITED members:
	// `constructor`, `toString`, `valueOf`, `hasOwnProperty` and `__proto__`. Left
	// alone, a token naming one of those hands `formatFieldValue` a FUNCTION, which
	// throws on `.map(...)` while the status line is being rendered — and the caller's
	// blanket catch swallows the throw, so the line simply freezes with no diagnostic
	// anywhere. `Object.hasOwn` is the fix: the token renders NOTHING, and never
	// throws.
	//
	// The bucket under test is the one read above from `customCfg`, whose `fields` map
	// is POPULATED (requests/models). It has to be: with an empty map every one of
	// these cases would pass for the wrong reason.
	check(
		"custom: the inherited-member cases run against a bucket that HAS fields",
		customBucket?.fields !== undefined && Object.keys(customBucket.fields).length === 2,
		JSON.stringify(customBucket?.fields),
	);
	let inheritedThrew = false;
	const inheritedRendered = [];
	try {
		for (const name of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
			inheritedRendered.push(formatQuotaFooter(customSnap, `{{free.${name}}}`, NOW));
		}
	} catch (error) {
		inheritedThrew = String(error);
	}
	check(
		"custom: a token naming an inherited member renders NOTHING (and never throws)",
		inheritedThrew === false && inheritedRendered.every((text) => text === undefined),
		inheritedThrew || JSON.stringify(inheritedRendered),
	);

	// The two remaining refusals: a name that is nothing, and a value that is not
	// a path. Both cost the field and warn; the bucket survives on its metric.
	const malformed = norm({
		from: "endpoint",
		endpoint: { url: "https://x.example/usage" },
		quotas: [
			{ id: "free", primary: true, usedPct: "used_pct", "": "empty_val", weird_num: 5, weird_obj: { a: 1 } },
		],
	});
	check(
		"custom: an empty-name key warns and is ignored",
		malformed.warnings.some((w) => w.includes("empty name")),
		malformed.warnings.join(" | "),
	);
	check(
		"custom: a numeric value is not a path — warns and is ignored",
		malformed.warnings.some((w) => w.includes("quota.quotas[0].weird_num") && w.includes("must be a string")),
		malformed.warnings.join(" | "),
	);
	check(
		"custom: an object value is not a path — warns and is ignored",
		malformed.warnings.some((w) => w.includes("quota.quotas[0].weird_obj") && w.includes("must be a string")),
		malformed.warnings.join(" | "),
	);
	check(
		"custom: none of the malformed extras survives into the config",
		malformed.cfg?.quotas[0]?.fields === undefined,
		JSON.stringify(malformed.cfg?.quotas[0]?.fields),
	);

	// The other half of that rule: a name the RENDERER could not address back with ONE
	// meaning is refused at load, one warning each. The dot is the sharp case — a token
	// is split on its FIRST dot, so `{{free.a.b}}` reads as bucket `free` + field
	// `a.b`, while a dotted BUCKET id (which the loader allows) needs that very same
	// spelling for the `host.name` + `usedPct`. One spelling cannot carry both, so a
	// dotted field name is refused rather than sitting in a config meaning one thing or
	// the other depending on the ids beside it. The asymmetry with dotted PATHS is
	// deliberate: the walker splits paths (every metric path is dotted), the renderer
	// splits a token exactly once. `__proto__` and `constructor` are refused from the
	// same side: a plain-object lookup answers them from the PROTOTYPE, so a bucket
	// assigning one would store nothing the reader could ever look up again.
	const unaddressable = norm({
		from: "endpoint",
		endpoint: { url: "https://x.example/usage" },
		quotas: [
			{
				id: "free",
				primary: true,
				usedPct: "used_pct",
				"req-used": "ok_val",
				"a.b": "dotted_val",
				"with space": "space_val",
				"·": "middle_dot_val",
				"": "empty_val",
				["__proto__"]: "proto_val",
				constructor: "ctor_val",
			},
		],
	});
	check(
		"custom: each unusable name is refused with EXACTLY one warning",
		unaddressable.warnings.length === 6,
		unaddressable.warnings.join(" | "),
	);
	check(
		"custom: ...a dotted name is refused (a dot is read as the bucket separator)",
		unaddressable.warnings.filter((w) => w.includes('.a.b"') && w.includes("bucket separator")).length === 1,
		unaddressable.warnings.join(" | "),
	);
	check(
		"custom: ...a space, a middle dot and the empty name likewise",
		["with space", "·"].every((name) =>
			unaddressable.warnings.some((w) => w.includes(`.${name}"`) && w.includes("bucket separator")),
		) && unaddressable.warnings.some((w) => w.includes("empty name")),
		unaddressable.warnings.join(" | "),
	);
	check(
		"custom: ...and a prototype member is refused as unreadable",
		["__proto__", "constructor"].every((name) =>
			unaddressable.warnings.some(
				(w) => w.includes(`.${name}"`) && w.includes("built-in JavaScript object member"),
			),
		),
		unaddressable.warnings.join(" | "),
	);
	// The grammar's ACCEPT side is asserted in the same case, so a refusal cannot pass
	// by rejecting everything: `req-used` is addressable and is the only survivor.
	check(
		"custom: none of the refused names reaches `fields` — only the addressable one does",
		sameShape(unaddressable.cfg?.quotas[0]?.fields, { "req-used": "ok_val" }),
		JSON.stringify(unaddressable.cfg?.quotas[0]?.fields),
	);
	// A custom field is DECORATION for a reading, never a reading. A bucket whose
	// metric did not resolve is dropped even though its fields would have printed
	// — otherwise a bucket could enter the snapshot carrying nothing but garnish
	// for a measurement nobody took.
	const phantomCfg = norm({
		from: "endpoint",
		endpoint: { url: "https://x.example/usage" },
		quotas: [
			{ id: "phantom", primary: true, usedPct: "missing_metric", requests: "req_used", models: "models" },
		],
	}).cfg;
	const phantomBody = { req_used: 128, models: ["a", "b"] };
	check(
		"custom: a bucket naming only a MISSING metric still keeps its declared fields",
		phantomCfg?.quotas[0]?.usedPct === "missing_metric" &&
			sameShape(phantomCfg?.quotas[0]?.fields, { models: "models", requests: "req_used" }),
	);
	const phantomRead =
		phantomCfg === undefined ? "config-dropped" : readBucket(phantomCfg.quotas[0], phantomBody, NOW);
	check(
		"custom: ...but the bucket is DROPPED — custom fields never ARE a reading",
		phantomRead === undefined,
		JSON.stringify(phantomRead),
	);
	check(
		"custom: ...so the snapshot carries no bucket at all",
		phantomCfg === undefined || readSnapshotFromBody(phantomCfg, phantomBody, NOW) === undefined,
	);
}

// ---------------------------------------------------------------------------
// 11. the default footer and the segment rule
// ---------------------------------------------------------------------------
//
// The default template is chosen by the primary bucket's shape, and its
// optional tokens are placed so that a MISSING field takes its separator with
// it. That is a property of `formatQuotaFooter`, not of the token renderer: the
// template is split on `·` and an empty segment is removed whole.

const requestsSnap = snapOf({
	id: "free",
	kind: "window",
	unit: "percent",
	usedPct: 42,
	resetAt: NOW + 45 * MINUTE,
	exhausted: true,
	fields: { requests: 128 },
});
const requestsDefault = formatQuotaFooter(requestsSnap, undefined, NOW);
check(
	"default: a requests field and exhausted:true render in their own segments",
	requestsDefault === "██████░░░░░░░░ 42% · 128 · 45m · exhausted",
	requestsDefault,
);
check(
	"default: ...including the request count and the word 'exhausted'",
	typeof requestsDefault === "string" && requestsDefault.includes("128") && requestsDefault.includes("exhausted"),
);

// The same shape WITHOUT the field: the count's segment has to vanish, separator
// and all. This is the case the `({{...}})` form would fail — the parentheses
// would survive as `()`.
const noRequestsSnap = snapOf({ id: "free", kind: "window", unit: "percent", usedPct: 42, resetAt: NOW + 45 * MINUTE });
const noRequestsDefault = formatQuotaFooter(noRequestsSnap, undefined, NOW);
check(
	"default: with NO requests field the line is bar · percentage · countdown",
	noRequestsDefault === "██████░░░░░░░░ 42% · 45m",
	noRequestsDefault,
);
check(
	"default: ...no double separator, no trailing separator, no empty segment",
	typeof noRequestsDefault === "string" &&
		!noRequestsDefault.includes("·  ·") &&
		!noRequestsDefault.endsWith(" · ") &&
		!noRequestsDefault.includes("()") &&
		!/\s·\s*$/.test(noRequestsDefault),
	noRequestsDefault,
);

// A remaining-only primary has no denominator, so the percentage default would
// leave a dangling `%`; the adaptive default prints the amount and `left`.
const remainingFooterSnap = snapOf({ id: "balance", kind: "balance", unit: "usd", remaining: 12.5 });
const remainingFooterDefault = formatQuotaFooter(remainingFooterSnap, undefined, NOW);
check(
	"default: a remaining-only primary renders '<n> left'",
	remainingFooterDefault === "░░░░░░░░░░░░░░ $12.50 left",
	remainingFooterDefault,
);
check(
	"default: ...and does not print a dangling '%'",
	typeof remainingFooterDefault === "string" && !remainingFooterDefault.includes("%"),
	remainingFooterDefault,
);

// An EXPLICIT template is honoured verbatim: the user's literal punctuation is
// theirs, so an optional token wrapped in literals does NOT vanish. The honest
// behaviour is asserted rather than the tidier one: `[]` stays when `models` is
// missing, which is why the DEFAULT never wraps a token in literals.
const explicitBoth = snapOf({
	id: "free",
	kind: "window",
	unit: "percent",
	usedPct: 42,
	resetAt: NOW + 45 * MINUTE,
	fields: { requests: 128, models: ["a", "b"] },
});
const explicitTemplate =
	"{{free.bar}} {{free.usedPct}}% ({{free.requests}}) · {{free.resetIn}} [{{free.models}}]";
const explicitRendered = formatQuotaFooter(explicitBoth, explicitTemplate, NOW);
check(
	"template: an explicit template renders its literals verbatim",
	typeof explicitRendered === "string" && explicitRendered.includes("(128)") && explicitRendered.includes("[a, b]"),
	explicitRendered,
);
const explicitMissing = snapOf({
	id: "free",
	kind: "window",
	unit: "percent",
	usedPct: 42,
	resetAt: NOW + 45 * MINUTE,
	fields: { requests: 128 },
});
const explicitMissingRendered = formatQuotaFooter(explicitMissing, explicitTemplate, NOW);
check(
	"template: literals AROUND an optional token do not vanish — '[]' is kept",
	typeof explicitMissingRendered === "string" && explicitMissingRendered.includes("[]"),
	explicitMissingRendered,
);
check(
	"template: an unknown token still renders as nothing",
	formatQuotaFooter(noRequestsSnap, "x{{bogus}}y", NOW) === "xy",
	formatQuotaFooter(noRequestsSnap, "x{{bogus}}y", NOW),
);
check(
	"template: a template of only unknown tokens returns undefined",
	formatQuotaFooter(noRequestsSnap, "{{bogus}}", NOW) === undefined,
	String(formatQuotaFooter(noRequestsSnap, "{{bogus}}", NOW)),
);

// ---------------------------------------------------------------------------
// 12. quota urgency — compareQuotaUrgency and the ONE 'spent' predicate
// ---------------------------------------------------------------------------
//
// `compareQuotaUrgency` is the order `/keyrouter quota` lists under
// `quota-first`, built from the comparison the PICKER selects with. The last
// case is the regression the fix wave closed: an `unlimited` bucket also reading
// `usedPct: 100` (GitHub Copilot's `premium_interactions` shape) was treated as
// spent downstream, benching the very credential the flag exists to protect.

const quotaBucket = (extra) => ({ id: "a", kind: "window", unit: "percent", ...extra });
const resetsOf = (buckets) => buckets.map((bucket) => bucket.resetAt);
// Every ordering check below passes the fixed NOW explicitly: a stale-window rule
// that consulted the wall clock would start failing these fixtures once NOW is in
// the past, and a unit test must not depend on when it is run.
const urgency = (a, b) => compareQuotaUrgency(a, b, NOW);

const byReset = [
	quotaBucket({ resetAt: NOW + 3 * HOUR, usedPct: 10 }),
	quotaBucket({ resetAt: NOW + HOUR, usedPct: 10 }),
	quotaBucket({ resetAt: NOW + 5 * MINUTE, usedPct: 10 }),
];
check(
	"urgency: windows sort by soonest reset (3h/1h/5m -> 5m, 1h, 3h)",
	sameShape(resetsOf([...byReset].sort(urgency)), [NOW + 5 * MINUTE, NOW + HOUR, NOW + 3 * HOUR]),
	JSON.stringify(resetsOf([...byReset].sort(urgency))),
);

const equalResets = [
	quotaBucket({ resetAt: NOW + HOUR, usedPct: 30 }),
	quotaBucket({ resetAt: NOW + HOUR, usedPct: 80 }),
];
check(
	"urgency: equal resets put the higher usedPct first",
	urgency(equalResets[0], equalResets[1]) > 0 &&
		urgency(equalResets[1], equalResets[0]) < 0,
);
check(
	"urgency: ...so the sort keeps the FULLER window in front",
	sameShape([...equalResets].sort(urgency).map((bucket) => bucket.usedPct), [80, 30]),
);

const equalRemaining = [
	quotaBucket({ resetAt: NOW + HOUR, remaining: 50 }),
	quotaBucket({ resetAt: NOW + HOUR, remaining: 5 }),
];
check(
	"urgency: equal resets with NO usedPct put the smaller remaining first",
	urgency(equalRemaining[0], equalRemaining[1]) > 0 &&
		sameShape([...equalRemaining].sort(urgency).map((bucket) => bucket.remaining), [5, 50]),
);

const window = quotaBucket({ resetAt: NOW + HOUR, usedPct: 10 });
const balanceBucket = quotaBucket({ kind: "balance", unit: "usd", remaining: 999 });
check(
	"urgency: any usable window sorts before any balance",
	urgency(window, balanceBucket) < 0 && urgency(balanceBucket, window) > 0,
);
const smallBalance = quotaBucket({ kind: "balance", unit: "usd", remaining: 5 });
const largeBalance = quotaBucket({ kind: "balance", unit: "usd", remaining: 50 });
check(
	"urgency: balances put the LARGER remaining first",
	urgency(smallBalance, largeBalance) > 0 &&
		sameShape([smallBalance, largeBalance].sort(urgency).map((bucket) => bucket.remaining), [50, 5]),
);

// Spent, however soon it resets: a soon reset is not a reason to serve an
// allowance with nothing left in it.
const spentByFlag = quotaBucket({ resetAt: NOW + MINUTE, usedPct: 100, exhausted: true });
const spentByPercent = quotaBucket({ resetAt: NOW + MINUTE, usedPct: 100 });
const roomy = quotaBucket({ resetAt: NOW + 2 * HOUR, usedPct: 10 });
check(
	"urgency: a spent bucket sorts AFTER a usable one whose reset is later",
	urgency(spentByFlag, roomy) > 0 && urgency(spentByPercent, roomy) > 0,
);
check(
	"urgency: ...so the usable window leads the sort",
	[spentByFlag, roomy].sort(urgency)[0] === roomy,
);

// The regression: unlimited outranks the 100% reading, so the bucket races.
const unlimitedFull = quotaBucket({ resetAt: NOW + MINUTE, usedPct: 100, unlimited: true });
const meteredLate = quotaBucket({ resetAt: NOW + HOUR, usedPct: 50 });
check(
	"urgency: unlimited:true with usedPct:100 is NOT spent — it sorts among the usable by reset",
	urgency(unlimitedFull, meteredLate) < 0 && urgency(meteredLate, unlimitedFull) > 0,
);
check(
	"urgency: ...and still outranks a metered bucket at the same reset (no spent penalty)",
	urgency(
		quotaBucket({ resetAt: NOW + MINUTE, usedPct: 100, unlimited: true }),
		quotaBucket({ resetAt: NOW + MINUTE, usedPct: 50 }),
	) < 0,
);

check(
	"urgency: undefined (no reading) sorts last",
	urgency(undefined, roomy) > 0 && urgency(roomy, undefined) < 0,
);
check("urgency: two absent readings compare equal", urgency(undefined, undefined) === 0);
const noReset = quotaBucket({ usedPct: 10 });
check(
	"urgency: a window with no resetAt sorts with the unrankable, never first",
	urgency(noReset, roomy) > 0 &&
		urgency(roomy, noReset) < 0 &&
		urgency(noReset, undefined) < 0,
);

check(
	"isBucketSpent: unlimited outranks an exhausted flag",
	isBucketSpent(quotaBucket({ unlimited: true, exhausted: true })) === false,
);
check(
	"isBucketSpent: unlimited outranks usedPct 100",
	isBucketSpent(quotaBucket({ unlimited: true, usedPct: 100 })) === false,
);
check("isBucketSpent: exhausted IS spent", isBucketSpent(quotaBucket({ exhausted: true })) === true);
check("isBucketSpent: usedPct 100 IS spent", isBucketSpent(quotaBucket({ usedPct: 100 })) === true);
check("isBucketSpent: remaining 0 IS spent", isBucketSpent(quotaBucket({ remaining: 0 })) === true);
check("isBucketSpent: remaining 5 is NOT spent", isBucketSpent(quotaBucket({ remaining: 5 })) === false);
	check("isBucketSpent: no reading is not spent", isBucketSpent(undefined) === false);

	// ONE predicate, two callers: `derivedExhausted` decides the flag when a reading is
	// BUILT, `isBucketSpent` is what the picker and the comparator ask later. A drift
	// between them is exactly how a healthy credential gets benched, so the numeric
	// table below asserts the expected verdict AND that both agree on it. `limit` is
	// the field that separates "spent" from "full": a limit of 0 means "no cap
	// configured", so on its own it is never a verdict — while it must not SUPPRESS a
	// verdict the percentage or the remainder already gave.
	const spentCases = [
		{ usedPct: 100, limit: undefined, remaining: undefined, spent: true },
		{ usedPct: 99.9, limit: undefined, remaining: undefined, spent: false },
		{ usedPct: undefined, limit: 0, remaining: 500, spent: false },
		{ usedPct: undefined, limit: 0, remaining: undefined, spent: false },
		{ usedPct: 100, limit: 0, remaining: 500, spent: true },
		{ usedPct: undefined, limit: 100, remaining: 0, spent: true },
		{ usedPct: undefined, limit: 100, remaining: -1, spent: true },
		{ usedPct: 0, limit: 0, remaining: 0, spent: true },
		{ usedPct: undefined, limit: undefined, remaining: undefined, spent: false },
	];
	const spentMismatch = spentCases.filter(
		(c) =>
			derivedExhausted(c.usedPct, c.limit, c.remaining) !== c.spent ||
			isBucketSpent(quotaBucket({ usedPct: c.usedPct, limit: c.limit, remaining: c.remaining })) !== c.spent,
	);
	check(
		"isBucketSpent agrees with derivedExhausted on every numeric shape (a limit of 0 is never a verdict)",
		spentMismatch.length === 0,
		JSON.stringify(spentMismatch),
	);

	// `isRankableBucket` is the ONE answer to "can an ordering rank this reading".
	// Two callers ask it — the `/keyrouter quota` table (which shows an order only
	// with TWO or more rankable readings) and `compareQuotaUrgency`'s tier — so a
	// disagreement between them would be a table in an order the picker would never
	// take. The last block pins the delegation itself against the tier rule the
	// comparator applied before it started delegating.
	const rankableWindow = quotaBucket({ resetAt: NOW + HOUR, usedPct: 10 });
	const unrankableWindow = quotaBucket({ usedPct: 10 });
	const staleWindow = quotaBucket({ resetAt: NOW - MINUTE, usedPct: 90 });
	const boundaryWindow = quotaBucket({ resetAt: NOW, usedPct: 10 });
	const rankableBalance = quotaBucket({ kind: "balance", unit: "usd", remaining: 5 });
	const unrankableBalance = quotaBucket({ kind: "balance", unit: "usd" });
	const spentWithReset = quotaBucket({ resetAt: NOW + MINUTE, usedPct: 100, exhausted: true });
	const spentByPercentOnly = quotaBucket({ resetAt: NOW + MINUTE, usedPct: 100 });
	check("isRankableBucket: a window with a FUTURE resetAt is rankable", isRankableBucket(rankableWindow, NOW) === true);
	check("isRankableBucket: a window with NO resetAt is not", isRankableBucket(unrankableWindow, NOW) === false);
	check(
		"isRankableBucket: a window whose resetAt is already past is stale and not rankable",
		isRankableBucket(staleWindow, NOW) === false,
	);
	check(
		"isRankableBucket: resetAt == now is stale too (the window has rolled over)",
		isRankableBucket(boundaryWindow, NOW) === false,
	);
	check("isRankableBucket: a balance with a remaining is rankable", isRankableBucket(rankableBalance, NOW) === true);
	check("isRankableBucket: a balance with no remaining is not", isRankableBucket(unrankableBalance, NOW) === false);
	check(
		"isRankableBucket: a spent bucket is not rankable, however soon it resets",
		isRankableBucket(spentWithReset, NOW) === false && isRankableBucket(spentByPercentOnly, NOW) === false,
	);
	check("isRankableBucket: a bucket with neither signal is not", isRankableBucket(quotaBucket({}), NOW) === false);
	check("isRankableBucket: 'no reading at all' is not rankable", isRankableBucket(undefined, NOW) === false);
	check(
		"isRankableBucket: unlimited outranks usedPct 100, so it IS rankable",
		isRankableBucket(unlimitedFull, NOW) === true,
	);
	check(
		"urgency: an expired window sorts after a fresh one, even though its old resetAt is sooner",
		urgency(staleWindow, rankableWindow) > 0 &&
			urgency(rankableWindow, staleWindow) < 0 &&
			[staleWindow, rankableWindow].sort(urgency)[0] === rankableWindow,
	);

	// The tier `compareQuotaUrgency` used BEFORE it delegated to `isRankableBucket`,
	// spelled out from the rule the comparator documents: 1 for anything an ordering
	// cannot rank (spent, a balance with no remaining, a window with no reset instant
	// or one already in the past), 0 otherwise. A change to the delegation that is not
	// a change to this rule would reorder the quota table without failing a single
	// ordering case above, so the equivalence is asserted here rather than assumed.
	const referenceTier = (bucket) => {
		if (isBucketSpent(bucket)) return 1;
		if (bucket.kind === "balance") return bucket.remaining === undefined ? 1 : 0;
		return bucket.resetAt === undefined || bucket.resetAt <= NOW ? 1 : 0;
	};
	const tieredSet = [
		rankableWindow,
		unrankableWindow,
		staleWindow,
		boundaryWindow,
		rankableBalance,
		unrankableBalance,
		spentWithReset,
		spentByPercentOnly,
		unlimitedFull,
		meteredLate,
		noReset,
	];
	check(
		"isRankableBucket: agrees with the documented tier rule on every shape",
		tieredSet.every((bucket) => isRankableBucket(bucket, NOW) === (referenceTier(bucket) === 0)),
		JSON.stringify(tieredSet.map((bucket) => [bucket.kind, bucket.resetAt, bucket.remaining, isRankableBucket(bucket, NOW)])),
	);
	const tierMismatches = [];
	for (const a of tieredSet) {
		for (const b of tieredSet) {
			const expected = Math.sign(referenceTier(a) - referenceTier(b));
			// Only pairs the TIERS separate: within a tier the comparator ranks by reset,
			// usedPct or remaining, which is what the cases above already pin.
			if (expected === 0) continue;
			if (Math.sign(urgency(a, b)) !== expected) {
				tierMismatches.push([a.kind, a.resetAt, b.kind, b.resetAt, expected, Math.sign(urgency(a, b))]);
			}
		}
	}
	check(
		"urgency: ...so every bucket the tier ranks first is exactly the one the comparator sorts first",
		tierMismatches.length === 0,
		JSON.stringify(tierMismatches),
	);
	const sortedTiers = [...tieredSet].sort(urgency).map(referenceTier);
	check(
		"urgency: ...and a full sort never lets a rankable bucket follow an unrankable one",
		sortedTiers.every((tier, index) => index === 0 || sortedTiers[index - 1] <= tier),
		JSON.stringify(sortedTiers),
	);

// ---------------------------------------------------------------------------
// 11: endpoint.concurrency — config normalisation and the effective value
// ---------------------------------------------------------------------------

if (configImportError === undefined) {
	const { endpointConcurrency, DEFAULT_CONCURRENCY, MAX_CONCURRENCY } = await import("../quota.ts");
	const withConcurrency = (value) =>
		norm({
			from: "endpoint",
			endpoint: { url: "https://x.example/usage", ...(value === undefined ? {} : { concurrency: value }) },
			quotas: [{ id: "a", usedPct: "p" }],
		});
	const concurrencyWarnings = (result) => result.warnings.filter((w) => /concurrency/.test(w));

	const absent = withConcurrency(undefined);
	check("concurrency: absent is left unset (the reader applies 8)", absent.cfg?.endpoint?.concurrency === undefined && concurrencyWarnings(absent).length === 0);
	const text = withConcurrency("8");
	check("concurrency: a string warns and falls back to the default", text.cfg?.endpoint?.concurrency === undefined && concurrencyWarnings(text).length === 1, JSON.stringify(text.warnings));
	const infinite = withConcurrency(Infinity);
	check("concurrency: a non-finite number warns and falls back to the default", infinite.cfg?.endpoint?.concurrency === undefined && concurrencyWarnings(infinite).length === 1);
	const zero = withConcurrency(0);
	check("concurrency: 0 is serial (1) and is not a mistake worth a warning", zero.cfg?.endpoint?.concurrency === 1 && concurrencyWarnings(zero).length === 0, JSON.stringify(zero.warnings));
	const negative = withConcurrency(-3);
	check("concurrency: a negative number clamps to 1 with a warning", negative.cfg?.endpoint?.concurrency === 1 && concurrencyWarnings(negative).length === 1, JSON.stringify(negative.warnings));
	const huge = withConcurrency(99);
	check("concurrency: above the cap clamps to 32 with a warning", huge.cfg?.endpoint?.concurrency === 32 && concurrencyWarnings(huge).length === 1 && /clamped/.test(huge.warnings.join()), JSON.stringify(huge.warnings));
	const fraction = withConcurrency(2.9);
	check("concurrency: a fraction is floored", fraction.cfg?.endpoint?.concurrency === 2 && concurrencyWarnings(fraction).length === 0);
	const sliver = withConcurrency(0.4);
	check("concurrency: a fraction below 1 is serial", sliver.cfg?.endpoint?.concurrency === 1 && concurrencyWarnings(sliver).length === 0);
	check("concurrency: 32 itself is accepted unchanged", withConcurrency(32).cfg?.endpoint?.concurrency === 32 && concurrencyWarnings(withConcurrency(32)).length === 0);

	const ep = (concurrency) => ({ endpoint: { url: "https://x.example/usage", ...(concurrency === undefined ? {} : { concurrency }) } });
	check("endpointConcurrency: unset is the default", endpointConcurrency(ep(undefined)) === DEFAULT_CONCURRENCY && DEFAULT_CONCURRENCY === 8);
	check("endpointConcurrency: a configured value is used", endpointConcurrency(ep(5)) === 5);
	check("endpointConcurrency: never above the cap, even from a config built in code", endpointConcurrency(ep(500)) === MAX_CONCURRENCY && MAX_CONCURRENCY === 32);
	check("endpointConcurrency: 0, negative and fractions below 1 are serial", [0, -4, 0.2].every((v) => endpointConcurrency(ep(v)) === 1));
	check("endpointConcurrency: a non-number is the default", endpointConcurrency(ep("3")) === DEFAULT_CONCURRENCY);
}

// ---------------------------------------------------------------------------
// 12: endpoint.onerror — retry grammar, Retry-After, cooldown, the retry loop
// ---------------------------------------------------------------------------

{
	const { parseRetryStep, parseWaitDuration, parseRetryAfterMs, retryPolicy } = await import("../quota.ts");

	check(
		"onerror: wait durations parse (ms, s, m, bare seconds)",
		parseWaitDuration("250ms") === 250 && parseWaitDuration("30s") === 30_000 && parseWaitDuration("1m") === 60_000 && parseWaitDuration("5") === 5000,
	);
	check(
		"onerror: wait durations refuse other units, fractions, signs and blanks",
		["1h", "1.5s", "-1s", "", "s", "abc"].every((text) => parseWaitDuration(text) === undefined),
	);
	check(
		"onerror: the step grammar is direct / wait / wait:<duration>, case-sensitive",
		sameShape(parseRetryStep("direct"), { kind: "direct" }) &&
			sameShape(parseRetryStep("wait"), { kind: "wait" }) &&
			sameShape(parseRetryStep("wait:30s"), { kind: "wait", ms: 30_000 }) &&
			sameShape(parseRetryStep(" wait:1m "), { kind: "wait", ms: 60_000 }) &&
			["proxy", "Wait", "WAIT", "wait:", "wait:abc", "direct:1"].every((token) => parseRetryStep(token) === undefined),
	);

	const NOW_S = NOW;
	check("onerror: Retry-After in seconds", parseRetryAfterMs("30", undefined, NOW_S) === 30_000);
	check("onerror: Retry-After as an HTTP date", parseRetryAfterMs(new Date(NOW_S + 5000).toUTCString(), undefined, NOW_S) === 5000);
	check("onerror: the header wins over the body", parseRetryAfterMs("30", "try again in 7 s", NOW_S) === 30_000);
	check("onerror: the body is the fallback", parseRetryAfterMs(null, "Too many allowance checks from this address. Please try again in 12 s.", NOW_S) === 12_000);
	check("onerror: nothing stated is undefined, never invented", parseRetryAfterMs(undefined, "nope", NOW_S) === undefined && parseRetryAfterMs("", undefined, NOW_S) === undefined);
	check("onerror: a fraction is not mistaken for a date", parseRetryAfterMs("1.5", undefined, NOW_S) === undefined);
	check("onerror: a provider cannot bench the pool past the exhaustion cap", parseRetryAfterMs("999999", undefined, NOW_S) === EXHAUSTION_CAP_MS);

	const policyOf = (onerror) => retryPolicy({ ...tokenharborCfg, endpoint: { ...tokenharborCfg.endpoint, ...(onerror === undefined ? {} : { onerror }) } });
	check("onerror: no block means no policy", policyOf(undefined) === undefined);
	check("onerror: maxRetries 0 means no policy", policyOf({ maxRetries: 0, retryUsing: ["wait"] }) === undefined);
	check(
		"onerror: defaults are [wait] and 60s",
		sameShape(policyOf({ maxRetries: 2 }), { maxRetries: 2, steps: [{ kind: "wait" }], maxWaitMs: 60_000 }),
	);
	check("onerror: no usable step means no policy", policyOf({ maxRetries: 2, retryUsing: ["proxy"] }) === undefined);
	check("onerror: a config built in code is clamped to 8 retries and 300s", sameShape([policyOf({ maxRetries: 50, maxWaitMs: 9e9 })?.maxRetries, policyOf({ maxRetries: 50, maxWaitMs: 9e9 })?.maxWaitMs], [8, 300_000]));
}

if (configImportError === undefined) {
	const onerrorOf = (onerror) =>
		norm({ from: "endpoint", endpoint: { url: "https://x.example/usage", ...(onerror === undefined ? {} : { onerror }) }, quotas: [{ id: "a", usedPct: "p" }] });
	const onerrorWarnings = (result) => result.warnings.filter((w) => /onerror/.test(w));

	const absent = onerrorOf(undefined);
	check("onerror config: absent stays absent without a warning", absent.cfg?.endpoint?.onerror === undefined && absent.warnings.length === 0);
	const full = onerrorOf({ maxRetries: 3, retryUsing: ["direct", "wait", "wait:30s"], maxWaitMs: 20_000 });
	check("onerror config: a valid block is kept as written", sameShape(full.cfg?.endpoint?.onerror, { maxRetries: 3, retryUsing: ["direct", "wait", "wait:30s"], maxWaitMs: 20_000 }) && onerrorWarnings(full).length === 0, JSON.stringify(full.warnings));
	const mixed = onerrorOf({ maxRetries: 2, retryUsing: ["wait", "proxy", "wait:xyz", 7, " wait:1m "] });
	check("onerror config: bad tokens are dropped one by one, each with a warning", sameShape(mixed.cfg?.endpoint?.onerror?.retryUsing, ["wait", "wait:1m"]) && onerrorWarnings(mixed).length === 3, JSON.stringify(mixed.warnings));
	const none = onerrorOf({ maxRetries: 2, retryUsing: ["proxy", "nope"] });
	check("onerror config: no usable token disables onerror and says so", none.cfg?.endpoint?.onerror === undefined && /no usable step/.test(none.warnings.join()), JSON.stringify(none.warnings));
	check("onerror config: an empty list disables onerror", onerrorOf({ retryUsing: [] }).cfg?.endpoint?.onerror === undefined);
	check("onerror config: retryUsing absent is left absent for the reader's default", onerrorOf({ maxRetries: 2 }).cfg?.endpoint?.onerror?.retryUsing === undefined);
	const textRetries = onerrorOf({ maxRetries: "3" });
	check("onerror config: a non-number maxRetries warns and falls back", textRetries.cfg?.endpoint?.onerror?.maxRetries === undefined && onerrorWarnings(textRetries).length === 1);
	check("onerror config: maxRetries above 8 clamps with a warning", onerrorOf({ maxRetries: 50 }).cfg?.endpoint?.onerror?.maxRetries === 8 && onerrorWarnings(onerrorOf({ maxRetries: 50 })).length === 1);
	check("onerror config: a negative maxRetries clamps to 0 with a warning", onerrorOf({ maxRetries: -1 }).cfg?.endpoint?.onerror?.maxRetries === 0 && onerrorWarnings(onerrorOf({ maxRetries: -1 })).length === 1);
	check("onerror config: maxRetries is floored", onerrorOf({ maxRetries: 2.9 }).cfg?.endpoint?.onerror?.maxRetries === 2);
	check("onerror config: maxWaitMs above 300000 clamps with a warning", onerrorOf({ maxWaitMs: 999_999 }).cfg?.endpoint?.onerror?.maxWaitMs === 300_000 && onerrorWarnings(onerrorOf({ maxWaitMs: 999_999 })).length === 1);
	check("onerror config: a negative maxWaitMs falls back to the default with a warning", onerrorOf({ maxWaitMs: -5 }).cfg?.endpoint?.onerror?.maxWaitMs === undefined && onerrorWarnings(onerrorOf({ maxWaitMs: -5 })).length === 1);
	const notObject = onerrorOf("wait");
	check("onerror config: a non-object is ignored with a warning, and the endpoint survives", notObject.cfg?.endpoint?.url === "https://x.example/usage" && notObject.cfg.endpoint.onerror === undefined && onerrorWarnings(notObject).length === 1);
}

{
	const respond429 = (retryAfter, body = { error: "rate_limited" }) => ({
		ok: false,
		status: 429,
		headers: { get: (name) => (name.toLowerCase() === "retry-after" ? (retryAfter ?? null) : null) },
		json: async () => body,
		text: async () => JSON.stringify(body),
	});
	const withOnError = (onerror, endpointExtra = {}) => ({
		...tokenharborCfg,
		endpoint: { ...tokenharborCfg.endpoint, ...(onerror === undefined ? {} : { onerror }), ...endpointExtra },
	});
	const other = { name: "other", value: "sk-other" };

	// No onerror: one attempt, an informative error, and a pool-wide pause.
	{
		const transport = fakeFetch(() => respond429("30"));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const result = await probes.probe(keyCtx(), NOW);
		check("429: without onerror there is exactly one attempt", transport.calls.length === 1);
		check("429: the error names the delay instead of a bare HTTP 429", result.snapshot === undefined && result.error === "HTTP 429 rate limited (retry in 30s)", result.error);
		check("429: the pause is pool-wide — another entry is not probed either", probes.shouldProbe("tokenharbor", "other", tokenharborCfg, undefined, Date.now()) === false);
		check("429: ...and another provider is untouched", probes.shouldProbe("someone-else", "other", tokenharborCfg, undefined, Date.now()) === true);
		const forced = await probes.probe(keyCtx(tokenharborCfg, other), NOW);
		check("429: a FORCED probe during the pause sends nothing and reports why", transport.calls.length === 1 && /rate limited \(retry in \d+s\)/.test(forced.error ?? ""), forced.error);
		probes.clear();
		check("429: a config reload forgets the pause", probes.shouldProbe("tokenharbor", "other", tokenharborCfg, undefined, Date.now()) === true);
	}
	// A bare 429 states nothing, so nothing is invented.
	{
		const transport = fakeFetch(() => respond429(undefined));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const result = await probes.probe(keyCtx(), NOW);
		check("429: a bare 429 reads 'rate limited' with no made-up delay", result.error === "HTTP 429 rate limited", result.error);
		check("429: ...and sets no pause", probes.shouldProbe("tokenharbor", "other", tokenharborCfg, undefined, Date.now()) === true);
	}
	// The body is the fallback source of the delay.
	{
		const transport = fakeFetch(() => respond429(undefined, { error: "rate_limited", message: "Too many allowance checks from this address. Please try again in 7 s." }));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const result = await probes.probe(keyCtx(), NOW);
		check("429: the delay is read from the body when no header carries it", result.error === "HTTP 429 rate limited (retry in 7s)", result.error);
	}
	// A waiting policy retries to success, and is exempt from the pause.
	{
		const cfg = withOnError({ maxRetries: 2, retryUsing: ["wait:20ms"], maxWaitMs: 500 });
		const transport = fakeFetch((_url, _init, n) => (n < 3 ? respond429("30") : jsonResponse(tokenharborBody)));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const started = Date.now();
		const result = await probes.probe(keyCtx(cfg), NOW);
		const elapsed = Date.now() - started;
		check("onerror: two 429s then success is three attempts and a reading", transport.calls.length === 3 && result.snapshot !== undefined, JSON.stringify({ calls: transport.calls.length, error: result.error }));
		check("onerror: each retry slept its fixed wait first", elapsed >= 35, "elapsed=" + elapsed);
		check("onerror: a waiting pool is not stopped by the pause it will sleep out", probes.cooldownBlocks("tokenharbor", cfg, Date.now()) === 0 && probes.shouldProbe("tokenharbor", "other", cfg, undefined, Date.now()) === true);
		check("onerror: ...while the same pause stops a pool with no wait step", probes.cooldownBlocks("tokenharbor", tokenharborCfg, Date.now()) > 0);
	}
	// Exhaustion.
	{
		const cfg = withOnError({ maxRetries: 2, retryUsing: ["wait:5ms"], maxWaitMs: 500 });
		const transport = fakeFetch(() => respond429(undefined));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const result = await probes.probe(keyCtx(cfg), NOW);
		check("onerror: exhausted retries report rate limited and no reading", transport.calls.length === 3 && result.snapshot === undefined && result.error === "HTTP 429 rate limited", JSON.stringify({ calls: transport.calls.length, error: result.error }));
	}
	// Cycling.
	{
		const cfg = withOnError({ maxRetries: 4, retryUsing: ["direct", "wait:10ms"], maxWaitMs: 500 });
		const transport = fakeFetch(() => respond429(undefined));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const started = Date.now();
		await probes.probe(keyCtx(cfg), NOW);
		const elapsed = Date.now() - started;
		check("onerror: retryUsing cycles — four retries are five attempts", transport.calls.length === 5, "calls=" + transport.calls.length);
		check("onerror: ...and only the two wait steps of the four slept", elapsed >= 18, "elapsed=" + elapsed);
	}
	// Final statuses are never retried.
	for (const status of [401, 403, 500]) {
		const cfg = withOnError({ maxRetries: 3, retryUsing: ["direct"] });
		const transport = fakeFetch(() => jsonResponse({ error: "x" }, status));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const result = await probes.probe(keyCtx(cfg), NOW);
		check("onerror: HTTP " + status + " is final — one attempt, no retry of a rejected credential", transport.calls.length === 1 && result.error === "HTTP " + status, JSON.stringify({ calls: transport.calls.length, error: result.error }));
	}
	{
		const cfg = withOnError({ maxRetries: 3, retryUsing: ["direct"] });
		const transport = fakeFetch(() => ({ ok: true, status: 200, json: async () => ({}), text: async () => "<html>" }));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const result = await probes.probe(keyCtx(cfg), NOW);
		check("onerror: a 200 that is not JSON is final", transport.calls.length === 1 && result.error === "response was not JSON");
	}
	// Transport errors are retryable.
	{
		const cfg = withOnError({ maxRetries: 2, retryUsing: ["direct"] });
		const transport = fakeFetch((_url, _init, n) => (n === 1 ? Promise.reject(new Error("socket hang up")) : jsonResponse(tokenharborBody)));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const result = await probes.probe(keyCtx(cfg), NOW);
		check("onerror: a transport error is retried", transport.calls.length === 2 && result.snapshot !== undefined, JSON.stringify({ calls: transport.calls.length, error: result.error }));
		const bare = fakeFetch(() => Promise.reject(new Error("socket hang up")));
		const noPolicy = new QuotaProbes({ fetchImpl: bare.impl, env: {} });
		const failed = await noPolicy.probe(keyCtx(), NOW);
		check("onerror: without a policy a transport error is one attempt, reported as before", bare.calls.length === 1 && failed.error === "socket hang up", failed.error);
	}
	// The sleeping budget.
	{
		const cfg = withOnError({ maxRetries: 3, retryUsing: ["wait"], maxWaitMs: 100 });
		const transport = fakeFetch(() => respond429("30"));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const started = Date.now();
		const result = await probes.probe(keyCtx(cfg), NOW);
		check("onerror: a Retry-After longer than the budget ends the retries without sleeping", transport.calls.length === 1 && Date.now() - started < 400 && result.error === "HTTP 429 rate limited (retry in 30s)", JSON.stringify({ calls: transport.calls.length, error: result.error }));
	}
	{
		const cfg = withOnError({ maxRetries: 5, retryUsing: ["wait"], maxWaitMs: 30 });
		const transport = fakeFetch(() => respond429(undefined));
		const probes = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
		const started = Date.now();
		await probes.probe(keyCtx(cfg), NOW);
		check("onerror: backoff spends the whole budget once, then stops", transport.calls.length === 2 && Date.now() - started < 600, "calls=" + transport.calls.length);
	}
}

// ---------------------------------------------------------------------------
// 13: the shared quota cache — verdicts, the on-disk record, claims, prune
// ---------------------------------------------------------------------------

{
	const { cacheVerdict, FORCED_PASS_FLOOR_MS } = await import("../quota.ts");
	const snap = (fetchedAt, source = "endpoint") => ({ buckets: [{ id: "a", kind: "window", unit: "percent", usedPct: 1 }], source, fetchedAt });
	const verdict = (over) => cacheVerdict({ force: false, all: false, ttlMs: 60_000, now: NOW, snapshot: undefined, attemptedAt: undefined, ...over });
	check("verdict: nothing known means probe", verdict({}) === "probe");
	check("verdict: a fresh endpoint reading skips", verdict({ snapshot: snap(NOW - 10_000) }) === "skip-fresh");
	check("verdict: a stale endpoint reading probes", verdict({ snapshot: snap(NOW - 120_000) }) === "probe");
	check("verdict: a fresh HEADER reading never vetoes the probe", verdict({ snapshot: snap(NOW - 1000, "headers") }) === "probe");
	check("verdict: another session's recent attempt throttles, even a failed one with no reading", verdict({ attemptedAt: NOW - 10_000 }) === "skip-attempted");
	check("verdict: an old attempt does not", verdict({ attemptedAt: NOW - 90_000 }) === "probe");
	check("verdict: TTL 0 always probes", verdict({ ttlMs: 0, snapshot: snap(NOW), attemptedAt: NOW }) === "probe");
	check("verdict: an attempt time from the future is garbage, not a throttle", verdict({ attemptedAt: NOW + HOUR }) === "probe");
	check("verdict: forced, a reading inside the floor skips", verdict({ force: true, snapshot: snap(NOW - 5000) }) === "skip-floor" && FORCED_PASS_FLOOR_MS === 15_000);
	check("verdict: forced, an attempt inside the floor skips too", verdict({ force: true, attemptedAt: NOW - 5000 }) === "skip-floor");
	check("verdict: forced bypasses the TTL once past the floor", verdict({ force: true, snapshot: snap(NOW - 20_000) }) === "probe");
	check("verdict: forced, a header reading does not count toward the floor", verdict({ force: true, snapshot: snap(NOW - 1000, "headers") }) === "probe");
	check("verdict: --all (forced + all) bypasses the floor", verdict({ force: true, all: true, snapshot: snap(NOW - 1000), attemptedAt: NOW - 1000 }) === "probe");
}

{
	const probes = new QuotaProbes({ fetchImpl: fakeFetch(() => jsonResponse(tokenharborBody)).impl, env: {} });
	const transport = fakeFetch(() => jsonResponse(tokenharborBody));
	const seeded = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	check("seedCooldown: nothing known is 0", probes.cooldownUntil("tokenharbor") === 0);
	seeded.seedCooldown("tokenharbor", Date.now() - 1000);
	check("seedCooldown: a pause already over is not adopted", seeded.cooldownUntil("tokenharbor") === 0);
	seeded.seedCooldown("tokenharbor", Date.now() + 30_000);
	const until = seeded.cooldownUntil("tokenharbor");
	check("seedCooldown: a pause another session saw is adopted", until > Date.now() + 25_000 && until <= Date.now() + 30_000);
	check("seedCooldown: ...and stops a normal probe", seeded.shouldProbe("tokenharbor", "x", tokenharborCfg, undefined, Date.now()) === false);
	const forced = await seeded.probe(keyCtx(), NOW);
	check("seedCooldown: ...a forced probe sends nothing and says why", transport.calls.length === 0 && /rate limited/.test(forced.error ?? ""), forced.error);
	const far = new QuotaProbes({ fetchImpl: transport.impl, env: {} });
	far.seedCooldown("tokenharbor", Date.now() + 24 * HOUR);
	check("seedCooldown: a pause from a file is capped like any other", far.cooldownUntil("tokenharbor") <= Date.now() + EXHAUSTION_CAP_MS + 50);
}

if (configImportError === undefined) {
	const fsm = await import("node:fs");
	const osm = await import("node:os");
	const pathm = await import("node:path");
	const { spawn, spawnSync } = await import("node:child_process");
	const { QuotaCacheStore, endpointOrigin, claimTtlMs, cleanError } = await import("../quota-cache.ts");
	const dir = fsm.mkdtempSync(pathm.join(osm.tmpdir(), "kr-qcache-"));
	// A second, genuinely live process: the claim cases need an owner that is not us.
	const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
	const dead = spawnSync(process.execPath, ["-e", ""]).pid;
	try {
		const ORIGIN = "https://tokenharbor.example";
		const rec = (over = {}) => ({
			v: 1,
			providerId: "tokenharbor",
			entry: "k 1",
			origin: ORIGIN,
			snapshot: { buckets: [{ id: "free", kind: "window", unit: "percent", usedPct: 42 }], primary: "free", source: "endpoint", fetchedAt: NOW },
			attemptedAt: NOW,
			...over,
		});
		const store = new QuotaCacheStore(dir);
		check("cache: save succeeds", store.save(rec()) === true);
		check("cache: the record round-trips", sameShape(store.load("tokenharbor", "k 1", ORIGIN, NOW + 1000), rec()));
		const names = fsm.readdirSync(dir);
		check("cache: named like a lease (percent-encoded), no temp file left behind", names.includes("tokenharbor.k%201.quota-cache.json") && !names.some((n) => n.endsWith(".tmp")), JSON.stringify(names));
		check("cache: the file holds the origin and numbers only", sameShape(Object.keys(JSON.parse(fsm.readFileSync(store.recordFile("tokenharbor", "k 1"), "utf8"))).sort(), ["attemptedAt", "entry", "origin", "providerId", "snapshot", "v"]));
		check("cache: a different origin ignores the record (endpoint reconfigured)", store.load("tokenharbor", "k 1", "https://elsewhere.example", NOW) === null);
		fsm.copyFileSync(store.recordFile("tokenharbor", "k 1"), store.recordFile("tokenharbor", "k 2"));
		check("cache: a record that names another entry is ignored", store.load("tokenharbor", "k 2", ORIGIN, NOW) === null);
		check("cache: so is one that names another provider", store.load("other", "k 1", ORIGIN, NOW) === null);
		check("cache: a missing record is null", store.load("tokenharbor", "nobody", ORIGIN, NOW) === null);
		fsm.writeFileSync(store.recordFile("tokenharbor", "bad"), "{nope");
		check("cache: corrupt JSON is null", store.load("tokenharbor", "bad", ORIGIN, NOW) === null);
		fsm.writeFileSync(store.recordFile("tokenharbor", "bad"), JSON.stringify([1, 2]));
		check("cache: a JSON array is null", store.load("tokenharbor", "bad", ORIGIN, NOW) === null);
		store.save(rec({ entry: "v2", v: 2 }));
		check("cache: an unknown version is ignored", store.load("tokenharbor", "v2", ORIGIN, NOW) === null);
		store.save(rec({ entry: "fut", snapshot: { ...rec().snapshot, fetchedAt: NOW + HOUR } }));
		const future = store.load("tokenharbor", "fut", ORIGIN, NOW);
		check("cache: a snapshot from the future is dropped, the attempt time is kept", future !== null && future.snapshot === undefined && future.attemptedAt === NOW);
		store.save(rec({ entry: "empty", snapshot: { buckets: [], source: "endpoint", fetchedAt: NOW } }));
		check("cache: a snapshot with no buckets is dropped", store.load("tokenharbor", "empty", ORIGIN, NOW)?.snapshot === undefined);
		store.save(rec({ entry: "fa", attemptedAt: NOW + HOUR }));
		check("cache: an attempt from the future is not believed at all", store.load("tokenharbor", "fa", ORIGIN, NOW) === null);
		store.save(rec({ entry: "rl", snapshot: undefined, error: "HTTP 429 rate limited (retry in 30s)", retryAfterUntil: NOW + 30_000 }));
		const limited = store.load("tokenharbor", "rl", ORIGIN, NOW);
		check("cache: a rate-limit record keeps its error and the pause", limited?.retryAfterUntil === NOW + 30_000 && /429/.test(limited.error ?? "") && limited.snapshot === undefined);

		check("origin: userinfo, path and query are dropped, the host is lowercased", endpointOrigin("https://u:p@Tokenharbor.example:8443/api/x?key=SECRET") === "https://tokenharbor.example:8443");
		check("origin: an unusable URL turns the cache off for that entry", endpointOrigin("not a url") === undefined && endpointOrigin("file:///x") === undefined && endpointOrigin("") === undefined);
		check("error text: kept short, and dropped if it looks like it carries a URL", cleanError("socket hang up") === "socket hang up" && cleanError("GET https://x.example/?k=1 failed") === undefined && cleanError("x".repeat(500))?.length === 160 && cleanError(undefined) === undefined);
		check("claim ttl: one attempt plus grace by default", claimTtlMs({ ...tokenharborCfg }) === 50 + 15_000);
		check("claim ttl: a pool that retries and waits is given its whole worst case", claimTtlMs({ ...tokenharborCfg, endpoint: { ...tokenharborCfg.endpoint, onerror: { maxRetries: 2, retryUsing: ["wait"], maxWaitMs: 1000 } } }) === 50 * 3 + 1000 + 15_000);

		// --- claims
		const a = new QuotaCacheStore(dir, { pid: process.pid });
		const b = new QuotaCacheStore(dir, { pid: other.pid });
		check("claim: the first claimant acquires", a.claim("p", "e", 60_000) === "acquired");
		check("claim: a second live process is told it is held", b.claim("p", "e", 60_000) === "held");
		b.release("p", "e");
		check("claim: release by a non-owner removes nothing", b.claim("p", "e", 60_000) === "held" && fsm.existsSync(a.claimFile("p", "e")));
		check("claim: the owner re-claiming is not a conflict", a.claim("p", "e", 60_000) === "acquired");
		a.release("p", "e");
		check("claim: once released, the other process can take it", b.claim("p", "e", 60_000) === "acquired");
		b.release("p", "e");
		check("claim: release removes the file", !fsm.existsSync(a.claimFile("p", "e")));
		fsm.writeFileSync(a.claimFile("p", "e"), dead + "\n");
		check("claim: a claim whose owner is dead is taken over", a.claim("p", "e", 60_000) === "acquired" && fsm.readFileSync(a.claimFile("p", "e"), "utf8").trim() === String(process.pid));
		a.release("p", "e");
		fsm.writeFileSync(a.claimFile("p", "e"), other.pid + "\n");
		const longAgo = new Date(Date.now() - 10 * 60_000);
		fsm.utimesSync(a.claimFile("p", "e"), longAgo, longAgo);
		check("claim: a live owner's claim older than ITS ttl is abandoned all the same", a.claim("p", "e", 1000) === "acquired");
		a.release("p", "e");
		const broken = new QuotaCacheStore(pathm.join(dir, "tokenharbor.k%201.quota-cache.json", "under-a-file"));
		check("claim: no usable directory means unavailable (the caller proceeds)", broken.claim("p", "e", 1000) === "unavailable");
		check("cache: no usable directory means save false, load null, prune silent", broken.save(rec()) === false && broken.load("tokenharbor", "k 1", ORIGIN, NOW) === null && (broken.prune(Date.now()), true));

		// --- prune
		const DAY = 24 * HOUR;
		const age = (name, ageMs, content = "x") => {
			const file = pathm.join(dir, name);
			fsm.writeFileSync(file, content);
			const when = new Date(Date.now() - ageMs);
			fsm.utimesSync(file, when, when);
			return file;
		};
		const oldTmp = age("pz.k.quota-cache.json.1.abc.tmp", 2 * HOUR);
		const freshTmp = age("pz.k.quota-cache.json.2.abc.tmp", 1000);
		const foreignTmp = age("config.write.tmp", 2 * HOUR);
		const oldRecord = age("pz.old.quota-cache.json", 31 * DAY);
		const freshRecord = age("pz.new.quota-cache.json", DAY);
		const deadClaim = age("pz.dead.quota-claim", 1000, dead + "\n");
		const liveClaim = age("pz.live.quota-claim", 1000, other.pid + "\n");
		const emptyClaim = age("pz.empty.quota-claim", 1000, "");
		const lease = age("pz.k.lease", 40 * DAY, "1\n");
		const pruner = new QuotaCacheStore(dir);
		pruner.prune(Date.now());
		const gone = (f) => !fsm.existsSync(f);
		check("prune: temp files over an hour old go", gone(oldTmp) && !gone(freshTmp));
		check("prune: another module's temp file is never touched", !gone(foreignTmp));
		check("prune: cache files untouched for 30 days go", gone(oldRecord) && !gone(freshRecord));
		check("prune: a claim whose owner is dead goes, a live one stays", gone(deadClaim) && !gone(liveClaim));
		check("prune: an empty claim younger than a minute may still be being written", !gone(emptyClaim));
		check("prune: a lease is never touched", !gone(lease));
		const stray = age("pz.k.quota-cache.json.3.abc.tmp", 2 * HOUR);
		pruner.prune(Date.now());
		check("prune: a second pass inside the hour does nothing", !gone(stray));
		pruner.prune(Date.now() + 2 * HOUR);
		check("prune: a later pass does", gone(stray));
	} finally {
		other.kill();
		fsm.rmSync(dir, { recursive: true, force: true });
	}
}

console.log(
	`\n${checks - failures}/${checks} quota checks pass` +
		(configImportError === undefined ? "" : " (sections 9 and 10, config.ts, were SKIPPED — see above)"),
);
if (failures > 0) process.exit(1);