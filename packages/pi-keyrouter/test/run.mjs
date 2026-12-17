#!/usr/bin/env node
// =============================================================================
// run.mjs — end-to-end tests for pi-keyrouter against the fake OpenAI server.
// =============================================================================
//
// Boots test/fake-openai-server.mjs, points a THROWAWAY pi instance at it
// (isolated agent dir + isolated keyrouter config, extension loaded with -e),
// runs real `pi --print` requests, and asserts on three independent signals:
//
//   1. server log — which `Authorization` key each request carried. That is the
//      proof rotation actually happened (pi resolved a different key).
//   2. trace log  — what keyrouter decided (PI_KEYROUTER_TRACE); key NAMES only.
//   3. pi output  — whether the turn finally succeeded.
//
// The provider's own models.json key is `sk-models-json-baseline` and is NOT in
// any pool, so if that ever reaches the server, injection silently failed.
//
//   node test/run.mjs                 # all cases
//   node test/run.mjs rotate          # name-substring filter
//   node test/run.mjs --verbose       # trace + timing for every case
//   node test/run.mjs --keep-open     # leave the server listening
//
// Nothing touches ~/.pi.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import {
	OAUTH_ACCOUNTS,
	OAUTH_ACCOUNTS_3,
	OAUTH_ACCOUNTS_DEAD_FIRST,
	OAUTH_ACCOUNTS_DEAD_ONLY,
	OAUTH_ACCOUNTS_DEAD_SECOND,
	OAUTH_ACCOUNTS_EXPIRING_FIRST,
	oauthCases,
} from "./oauth-cases.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const FIXTURE = join(HERE, "fixture");
const AGENT_DIR = join(FIXTURE, "agent");
const PI_HOME = join(FIXTURE, "pi-home");
const KEYROUTER_CONFIG = join(PI_HOME, "keyrouter.json");
const ARTIFACTS = join(HERE, "artifacts");
const TRACE = join(ARTIFACTS, "trace.log");
const SERVER_LOG = join(ARTIFACTS, "server.log");
const EXTENSION_ENTRY = join(ROOT, "index.ts");
/** The OAuth-only fixture provider, loaded in addition to the extension. */
const OAUTH_PROVIDER = join(HERE, "fixture", "oauth-provider.ts");
/** The virtual/router fixture provider for router-model cases. */
const ROUTER_PROVIDER = join(HERE, "fixture", "router-provider.ts");
/** Written by the fixture's refreshToken hook ("did pi refresh, and when"). */
const OAUTH_LOG = join(ARTIFACTS, "oauth.log");
/** The REAL user auth.json. The suite asserts this is byte-identical. */
const REAL_AUTH_JSON = join(homedir(), ".pi", "agent", "auth.json");

/** Extra pi CLI options for OAuth cases. */
/**
 * Extra pi CLI options for OAuth cases.
 *
 * `env` is a function of the case so a case can inject its own fixture knobs —
 * `KR_OAUTH_DRIFT_ACCOUNT` is how a case reaches the state a `/login` produces.
 */
const OAUTH_RUN_OPTS = (c) => ({
	extensions: [OAUTH_PROVIDER],
	provider: "kroauth",
	env: {
		KR_OAUTH_LOG: OAUTH_LOG,
		...(c.drift ? { KR_OAUTH_DRIFT_ACCOUNT: c.drift } : {}),
	},
});

/** Extra pi CLI options for router/virtual-model cases. */
const ROUTER_RUN_OPTS = (c) => ({
	extensions: [ROUTER_PROVIDER],
	provider: "krvirtual",
	model: c.routerModel ?? "auto",
});

/**
 * Read the fixture's oauth log, if the case produced one.
 * Lines are "<iso> refresh access=..."; timestamps are stripped so assertions
 * match on content.
 */
function readOauthLog() {
	if (!existsSync(OAUTH_LOG)) return [];
	return readFileSync(OAUTH_LOG, "utf8")
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => line.replace(/^\S+\s+/, "").trim());
}

/** Parse the fixture agent dir's auth.json after a run. */
function readAuthJson() {
	const path = join(AGENT_DIR, "auth.json");
	if (!existsSync(path)) return undefined;
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * Parse the fixture keyrouter config after a run.
 *
 * This is the OBSERVABLE PROOF that a captured credential was persisted: pi
 * writes a refreshed pair to its own store, and only a write-back puts it in
 * keyrouter's config. Without it the pool would keep installing the access token
 * from an account's last login and every account would look dead.
 */
function readKeyrouterConfig() {
	if (!existsSync(KEYROUTER_CONFIG)) return undefined;
	try {
		return JSON.parse(readFileSync(KEYROUTER_CONFIG, "utf8"));
	} catch {
		return undefined;
	}
}


/**
 * sha256 of a file, or "(absent)". Used to prove the suite never touches the
 * user's real credentials — every case runs in the fixture agent dir.
 */
function fileDigest(path) {
	if (!existsSync(path)) return "(absent)";
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// How to launch pi: Node cannot spawn the `pi.ps1`/`pi.cmd` shims on Windows,
// so prefer pi's own bundle entry through this Node binary. Resolution order:
// PI_BIN (explicit) > PI_CLI_JS > auto-resolved bundle/cli.js > "pi".
const PI_BIN = process.env.PI_BIN ?? "pi";
const PI_CLI_JS = process.env.PI_BIN ? undefined : (process.env.PI_CLI_JS ?? resolvePiCli());
const PI_CMD = PI_CLI_JS ? process.execPath : PI_BIN;
const PI_PREFIX = PI_CLI_JS ? [PI_CLI_JS] : [];

function resolvePiCli() {
	try {
		// pi's exports map has no "./package.json" subpath and no require condition,
		// so resolve the ESM main entry (dist/index.js) and derive the root from it.
		const main = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
		const root = dirname(dirname(main));
		const candidate = join(root, "dist", "bundle", "cli.js");
		return existsSync(candidate) ? candidate : undefined;
	} catch {
		return undefined;
	}
}
// Ask the OS for a genuinely free ephemeral port. A random guess in a fixed
// range intermittently lands on a Windows excluded/reserved port, which fails
// as EACCES ("permission denied") rather than EADDRINUSE and looks like a
// mysterious server crash. Binding port 0 cannot collide.
const PORT = Number(process.env.KR_TEST_PORT ?? (await freePort()));
const BASE = `http://127.0.0.1:${PORT}`;
const SERVER_BUILD = "kr-fake-v2";

async function freePort() {
	const { createServer } = await import("node:net");
	return await new Promise((resolve, reject) => {
		const probe = createServer();
		probe.unref();
		probe.on("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			const port = typeof address === "object" && address ? address.port : 0;
			probe.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
		});
	});
}
const PI_TIMEOUT_MS = Number(process.env.KR_TEST_TIMEOUT ?? 120_000);
const BASELINE_KEY = "sk-models-json-baseline";

const argv = process.argv.slice(2);
const verbose = argv.includes("--verbose");
const keepOpen = argv.includes("--keep-open");
const filters = argv.filter((a) => !a.startsWith("--"));

// ---------------------------------------------------------------------------
// keyrouter configs (written per case)
// ---------------------------------------------------------------------------
const POOL = (...keys) => ({
	providers: [{ name: "krtest", keys: keys.map(([name, value]) => ({ name, value })) }],
	maxRetries: 3,
	cooldownMs: 60_000,
	overloadedCooldownMs: 30_000,
});

/**
 * An endpoint-only quota block whose usage URL is `path`.
 *
 * The path is a parameter because the fake server answers anything under the usage
 * route: giving each POOL its own route is what turns "this provider was not
 * probed" into a count of zero on that route, instead of an inference from a mixed
 * list of requests.
 */
const ENDPOINT_QUOTA = (path) => ({
	from: ["endpoint"],
	endpoint: { url: `${BASE}${path}`, ttlMs: 60_000, authFrom: "key" },
	quotas: [{ id: "requests", primary: true, usedPct: "used_pct", resetAt: "reset_at", resetFormat: "duration" }],
});

/** An OAuth account pool for `kroauth`, the OAuth-only fixture provider. */
const ACCOUNTS = (accounts, extra = {}) => ({
	providers: [{ name: "kroauth", accounts, ...extra }],
	maxRetries: 3,
	cooldownMs: 60_000,
	overloadedCooldownMs: 30_000,
});

/**
 * A two-entry pool whose two entries are meant to report DIFFERENT readings.
 *
 * The probe is per entry while the URL is not, so the readings are scripted by the
 * plan (`usage.byKey`, see QUOTA_SORT_PLAN) — nothing else can give two rows of one
 * provider two numbers. `later` is declared FIRST on purpose: pool order and
 * strategy order then point in opposite directions, which is what makes the sort
 * (and its absence under another strategy) assertable.
 */
const QUOTA_SORT_POOL = (strategy, extra = {}) => ({
	...POOL(["later", "sk-later"], ["sooner", "sk-sooner"]),
	providers: [
		{
			name: "krtest",
			strategy,
			...extra,
			keys: [
				{ name: "later", value: "sk-later" },
				{ name: "sooner", value: "sk-sooner" },
			],
			quota: {
				from: ["endpoint"],
				// No `scope`: the field no longer exists. How much of a pool is read is the
				// probe rule now — a `quota-first` pool initialises every entry once, and a
				// turn otherwise reads only the entry in effect (which is why a case that
				// needs TWO readings from a `failover` pool asks with `--all`).
				endpoint: { url: `${BASE}/__quota/usage`, ttlMs: 60_000, authFrom: "key" },
				quotas: [
					{
						id: "requests",
						primary: true,
						usedPct: "used_pct",
						resetAt: "reset_at",
						resetFormat: "duration",
					},
				],
			},
		},
	],
});

/**
 * The readings for QUOTA_SORT_POOL: `sooner` resets in an hour and is 90% spent,
 * `later` resets in two and is 10% spent.
 *
 * Both are WINDOWS with a reset instant and neither is spent, so the only thing
 * that separates them is the reset — which is what `/keyrouter quota` lists by,
 * whatever the strategy. `later` therefore leads the pool order and trails the
 * ranked order, which is what makes "sorted" and "pool order" distinguishable.
 */
const QUOTA_SORT_PLAN = {
	default: "ok",
	text: "PONG",
	usage: {
		body: { used_pct: 10, reset_at: "2h0m0s" },
		byKey: { "sk-sooner": { body: { used_pct: 90, reset_at: "1h0m0s" } } },
	},
};

const CONFIGS = {
	abc: POOL(["A", "sk-a"], ["B", "sk-b"], ["C", "sk-c"]),
	// A provider-specific trigger makes an otherwise non-rotatable API-key error
	// rotate this pool.
	"abc-custom-trigger": {
		...POOL(["A", "sk-a"], ["B", "sk-b"], ["C", "sk-c"]),
		providers: [
			{
				name: "krtest",
				keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }, { name: "C", value: "sk-c" }],
				rotationTriggers: { quota: ["insufficient_credits"] },
			},
		],
	},
	// Same pool with the status lines turned down: the setting must gate only
	// ui.notify, never the rotation machinery itself.
	"abc-quiet": { ...POOL(["A", "sk-a"], ["B", "sk-b"], ["C", "sk-c"]), notifications: "quiet" },
	// Same pool, but explicitly allowed to shadow a stored OAuth login.
	"abc-takeover": {
		...POOL(["A", "sk-a"], ["B", "sk-b"], ["C", "sk-c"]),
		providers: [
			{
				name: "krtest",
				keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }, { name: "C", value: "sk-c" }],
				takeoverOAuth: true,
			},
		],
	},
	// One key only: nothing left to rotate to, so keyrouter must declare the pool
	// exhausted and hand the provider back to pi's own credential.
	single: POOL(["A", "sk-a"]),
	// A valid pool plus a provider id pi does not know.
	"with-ghost": {
		providers: [
			{ name: "krtest", keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }] },
			{ name: "ghost-not-registered", keys: [{ name: "G", value: "sk-g" }] },
		],
	},
	// The same pool with a saved `active` position: a previous session rotated off
	// A, so this one must resume there instead of restarting at the first key.
	"abc-resume": {
		providers: [{ name: "krtest", active: "B", keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }] }],
	},
	// The same pool with leases turned off for this provider: a claim held by
	// another process must be ignored, so the run starts on the first entry.
	"abc-no-leases": {
		...POOL(["A", "sk-a"], ["B", "sk-b"], ["C", "sk-c"]),
		providers: [
			{
				name: "krtest",
				leases: false,
				keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }, { name: "C", value: "sk-c" }],
			},
		],
	},
	// `active` naming an entry that no longer exists: must fall back to the first
	// entry rather than pick something arbitrary or fail.
	"abc-stale-active": {
		providers: [
			{ name: "krtest", active: "deleted-key", keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }] },
		],
	},
	// Keys from the environment, plus a pool referencing a missing variable.
	env: {
		providers: [
			{ name: "krtest", keys: [{ name: "ENVKEY", value: "$KR_TEST_ENV_KEY" }] },
			{ name: "uses-missing-var", keys: [{ name: "M", value: "$KR_TEST_DEFINITELY_NOT_SET" }] },
		],
	},

	// --- quota wiring (driven over RPC, see runPiRpc) ------------------------
	// `/keyrouter quota` ranks its rows by reset time (best-first) whenever it has
	// TWO or more readings an ordering can rank (`isRankableBucket`), and keeps the
	// pool's own order below that — whatever the STRATEGY. Three configs of the same
	// pair of entries pin the rule: both readings under `quota-first`, both readings
	// under `failover` (via `--all`), and a single reading (nothing to compare).
	"quota-sort-quota-first": QUOTA_SORT_POOL("quota-first"),
	// `active: "sooner"` puts the entry in effect on the SECOND row, so a table that
	// kept pool order (later, sooner) is distinguishable from a ranked one
	// (sooner, later) even when only that entry has a reading.
	"quota-sort-failover": QUOTA_SORT_POOL("failover", { active: "sooner" }),
	// ONE rankable reading: `later` is the entry in effect and its probe is scripted
	// to fail, so it reports nothing and the table has no pair to rank.
	"quota-one-reading": QUOTA_SORT_POOL("quota-first", { active: "sooner" }),
	// The REMOVED `quota.endpoint.scope`, deliberately left in this fixture: it is the
	// DETECTOR for "probing is limited to the entry in effect". Before the removal the
	// value `"all"` made one pass read BOTH entries; the field is now ignored, so the
	// pool is read one entry at a time and the case also asserts the migration warning.
	"quota-scope-leftover": {
		...POOL(["A", "sk-a"], ["B", "sk-b"]),
		providers: [
			{
				name: "krtest",
				keys: [
					{ name: "A", value: "sk-a" },
					{ name: "B", value: "sk-b" },
				],
				quota: {
					from: ["endpoint"],
					endpoint: { url: `${BASE}/__quota/usage`, scope: "all", ttlMs: 60_000, authFrom: "key" },
					quotas: [{ id: "requests", primary: true, usedPct: "used_pct", resetAt: "reset_at", resetFormat: "duration" }],
				},
			},
		],
	},
	// Two pools with endpoint quota, each on its OWN usage route. pi runs against
	// `krtest`, so only its pool may be probed — which the case asserts as a count of
	// zero on the other route rather than as an absence among mixed requests.
	"quota-two-pools": {
		providers: [
			{
				name: "krtest",
				keys: [
					{ name: "A", value: "sk-a" },
					{ name: "B", value: "sk-b" },
				],
				quota: ENDPOINT_QUOTA("/__quota/usage"),
			},
			{
				name: "kralt",
				keys: [
					{ name: "X", value: "sk-alt-x" },
					{ name: "Y", value: "sk-alt-y" },
				],
				quota: ENDPOINT_QUOTA("/__quota/usage/alt"),
			},
		],
		maxRetries: 3,
		cooldownMs: 60_000,
		overloadedCooldownMs: 30_000,
	},
	// The PROMOTION refresh. `round-robin` walks off A at the first turn boundary and
	// the entry it lands on (B) is never the entry in effect at a probe PASS — the 429
	// this case scripts walks the pool on to C before the turn ends — so a reading of B
	// can only come from the promotion itself. `ttlMs: 0` is "always read": a TTL-gated
	// pass would otherwise swallow the very read the case is about.
	"quota-promote-refresh": {
		...POOL(["A", "sk-a"], ["B", "sk-b"], ["C", "sk-c"]),
		providers: [
			{
				name: "krtest",
				strategy: "round-robin",
				keys: [
					{ name: "A", value: "sk-a" },
					{ name: "B", value: "sk-b" },
					{ name: "C", value: "sk-c" },
				],
				quota: {
					from: ["endpoint"],
					endpoint: { url: `${BASE}/__quota/usage`, ttlMs: 0, authFrom: "key" },
					quotas: [{ id: "requests", primary: true, usedPct: "used_pct", resetAt: "reset_at", resetFormat: "duration" }],
				},
			},
		],
	},
	// A headers-only quota: the reading comes from the response that just
	// happened, so this pool must make NO separate usage request. The footer is
	// left at its DEFAULT on purpose: a remaining-only bucket is the shape whose
	// default used to print a dangling "%".
	"quota-headers": {
		...POOL(["A", "sk-a"], ["B", "sk-b"]),
		providers: [
			{
				name: "krtest",
				keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }],
				quota: {
					from: ["headers"],
					headers: {
						requestsLeft: "x-ratelimit-remaining-requests",
						requestsReset: "x-ratelimit-reset-requests",
					},
					quotas: [
						{
							id: "requests",
							primary: true,
							kind: "count",
							unit: "count",
							remaining: "requestsLeft",
							resetAt: "requestsReset",
							resetFormat: "duration",
						},
					],
					footer: true,
				},
			},
		],
	},
	// An endpoint-only quota whose usage URL fails. A failing probe stores no
	// snapshot, so a throttle that is not working turns into one request per turn —
	// which is what the case measures (at most one attempt per entry, whatever the
	// number of turns).
	"quota-endpoint-down": {
		...POOL(["A", "sk-a"], ["B", "sk-b"], ["C", "sk-c"]),
		providers: [
			{
				name: "krtest",
				keys: [
					{ name: "A", value: "sk-a" },
					{ name: "B", value: "sk-b" },
					{ name: "C", value: "sk-c" },
				],
				quota: {
					from: ["endpoint"],
					endpoint: { url: `${BASE}/__quota/usage`, ttlMs: 60_000, authFrom: "key" },
					quotas: [{ id: "requests", primary: true, usedPct: "used_pct", resetAt: "reset_at" }],
				},
			},
		],
	},
	// BOTH sources. The endpoint knows `endpoint_only`, which headers never
	// carry; the headers report a FRESHER number for `hdr`.
	"quota-both-sources": {
		...POOL(["A", "sk-a"], ["B", "sk-b"]),
		providers: [
			{
				name: "krtest",
				keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }],
				quota: {
					from: ["headers", "endpoint"],
					headers: { headerUsed: "x-ratelimit-used-percent" },
					endpoint: { url: `${BASE}/__quota/usage`, ttlMs: 60_000, authFrom: "key" },
					quotas: [
						{ id: "hdr", primary: true, usedPct: "headerUsed" },
						{ id: "endpoint_only", usedPct: "ep_used", resetAt: "ep_reset" },
					],
				},
			},
		],
	},

	// --- OAuth account pools (provider `kroauth`, OAuth-only) ----------------
	accounts: ACCOUNTS(OAUTH_ACCOUNTS),
	"accounts-3": ACCOUNTS(OAUTH_ACCOUNTS_3),
	// Credential shapes that must come from the POOL: the first account is
	// installed at session start, replacing anything seeded into auth.json.
	"accounts-expiring-first": ACCOUNTS(OAUTH_ACCOUNTS_EXPIRING_FIRST),
	"accounts-dead-first": ACCOUNTS(OAUTH_ACCOUNTS_DEAD_FIRST),
	"accounts-dead-second": ACCOUNTS(OAUTH_ACCOUNTS_DEAD_SECOND),
	"accounts-dead-only": ACCOUNTS(OAUTH_ACCOUNTS_DEAD_ONLY),
	// rotateOnQuota disabled: a quota error must NOT rotate.
	"accounts-no-quota": ACCOUNTS(OAUTH_ACCOUNTS, { rotateOnQuota: false }),
	// Points an account pool at the API-key-only fixture provider. keyrouter must
	// refuse it: installing a blob on a provider with no OAuth auth resolves to
	// nothing, so the pool would silently do harm.
	"accounts-wrong-provider": {
		providers: [{ name: "krtest", accounts: OAUTH_ACCOUNTS }],
	}
};

// Strategy-swap notifications (`notifyAdvance`): the same pools as the quota
// cases above, with the volume setting turned. The swap itself must be identical
// at every level — only the line shown differs.
for (const level of ["quiet", "silent"]) {
	CONFIGS[`quota-first-${level}`] = { ...CONFIGS["quota-sort-quota-first"], notifications: level };
	CONFIGS[`round-robin-${level}`] = { ...CONFIGS["quota-promote-refresh"], notifications: level };
}
// Same quota-first pool with entry leases off: the shared quota cache is not a lease
// and must still seed and record readings for it.
const QUOTA_NO_LEASES = QUOTA_SORT_POOL("quota-first");
CONFIGS["quota-sort-quota-first-no-leases"] = {
	...QUOTA_NO_LEASES,
	providers: QUOTA_NO_LEASES.providers.map((provider) => ({ ...provider, leases: false })),
};

// Parallel quota probes: four quota-first entries whose usage route answers after a
// fixed delay, so the spacing between the requests' ARRIVALS at the server says
// whether they were in flight together (default concurrency) or one at a time
// (concurrency 1). Same pool, same plan; only the one knob differs.
const PARALLEL_POOL = (concurrency) => ({
	...POOL(["p1", "sk-p1"]),
	providers: [
		{
			name: "krtest",
			strategy: "quota-first",
			keys: ["p1", "p2", "p3", "p4"].map((name) => ({ name, value: "sk-" + name })),
			quota: {
				from: ["endpoint"],
				endpoint: {
					url: BASE + "/__quota/usage",
					ttlMs: 60_000,
					authFrom: "key",
					...(concurrency === undefined ? {} : { concurrency }),
				},
				quotas: [{ id: "requests", primary: true, usedPct: "used_pct", resetAt: "reset_at", resetFormat: "duration" }],
			},
		},
	],
});
CONFIGS["quota-parallel"] = PARALLEL_POOL();
CONFIGS["quota-serial"] = PARALLEL_POOL(1);
// Two entries that both fail: the FIRST target is slow, the second answers at once.
CONFIGS["quota-error-order"] = {
	...POOL(["slow", "sk-slow"]),
	providers: [
		{
			name: "krtest",
			strategy: "quota-first",
			keys: [
				{ name: "slow", value: "sk-slow" },
				{ name: "fast", value: "sk-fast" },
			],
			quota: {
				from: ["endpoint"],
				endpoint: { url: BASE + "/__quota/usage", ttlMs: 60_000, authFrom: "key" },
				quotas: [{ id: "requests", primary: true, usedPct: "used_pct", resetAt: "reset_at", resetFormat: "duration" }],
			},
		},
	],
};
// Two round-robin pools: only the provider in effect (krtest) may advance at a turn
// boundary; the inactive kralt pool must stay where it was bootstrapped.
CONFIGS["strategy-active-only"] = {
	...POOL(["A", "sk-a"], ["B", "sk-b"]),
	providers: [
		{ name: "krtest", strategy: "round-robin", keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }] },
		{ name: "kralt", strategy: "round-robin", keys: [{ name: "X", value: "sk-alt-x" }, { name: "Y", value: "sk-alt-y" }] },
	],
};
// Same quota-first pair with the SECOND entry already in effect: a cache seeded
// before the pick keeps `sooner`, while a missing seed degrades to round-robin
// and would advance to `later`. That makes the before_agent_start seed observable.
CONFIGS["quota-cache-seed-before-pick"] = QUOTA_SORT_POOL("quota-first", { active: "sooner" });
// Switching from krtest to kralt with a cached reading for kralt: model_select must
// seed the footer before the command response and without any usage request.
CONFIGS["quota-switch-cache"] = {
	...POOL(["A", "sk-a"]),
	providers: [
		{ name: "krtest", keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }] },
		{
			name: "kralt",
			strategy: "quota-first",
			active: "sooner",
			keys: [{ name: "later", value: "sk-alt-later" }, { name: "sooner", value: "sk-alt-sooner" }],
			quota: {
				from: ["endpoint"],
				endpoint: { url: `${BASE}/__quota/usage/alt`, ttlMs: 60_000, authFrom: "key" },
				quotas: [{ id: "requests", primary: true, usedPct: "used_pct", resetAt: "reset_at", resetFormat: "duration" }],
				footer: true,
			},
		},
	],
};
// Two managed pools behind one router that alternates between them. Header quota
// makes cross-attribution observable: a response from kralt must never leave a
// reading or success mark on krtest's entry.
CONFIGS["router-two-pools"] = {
	...POOL(["A", "sk-a"], ["B", "sk-b"]),
	providers: [
		{
			name: "krtest",
			keys: [{ name: "A", value: "sk-a" }, { name: "B", value: "sk-b" }],
			quota: {
				from: ["headers"],
				headers: {
					requestsLeft: "x-ratelimit-remaining-requests",
					requestsReset: "x-ratelimit-reset-requests",
				},
				quotas: [
					{
						id: "requests",
						primary: true,
						kind: "count",
						unit: "count",
						remaining: "requestsLeft",
						resetAt: "requestsReset",
						resetFormat: "duration",
					},
				],
				footer: true,
			},
		},
		{
			name: "kralt",
			keys: [{ name: "X", value: "sk-alt-x" }, { name: "Y", value: "sk-alt-y" }],
			quota: {
				from: ["headers"],
				headers: {
					requestsLeft: "x-ratelimit-remaining-requests",
					requestsReset: "x-ratelimit-reset-requests",
				},
				quotas: [
					{
						id: "requests",
						primary: true,
						kind: "count",
						unit: "count",
						remaining: "requestsLeft",
						resetAt: "requestsReset",
						resetFormat: "duration",
					},
				],
				footer: true,
			},
		},
	],
};

// ---------------------------------------------------------------------------
// fake server
// ---------------------------------------------------------------------------
let serverProc = null;
let serverOut = "";

function startServer() {
	serverProc = spawn(process.execPath, [join(HERE, "fake-openai-server.mjs"), "--port", String(PORT)], {
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	serverProc.on("error", (error) => {
		serverOut += `spawn error: ${error.message}\n`;
	});
	serverProc.stdout.on("data", (d) => {
		serverOut += d;
		if (verbose) process.stdout.write(`    [server] ${String(d).trimEnd()}\n`);
	});
	serverProc.stderr.on("data", (d) => {
		serverOut += d;
		if (verbose) process.stderr.write(`    [server!] ${d}`);
	});
	serverProc.on("exit", (code) => {
		if (code !== 0 && code !== null) serverExitCode = code;
	});
}

// Set when the child exits non-zero, e.g. EADDRINUSE on a reused port.
let serverExitCode = null;

async function waitForHealth(timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (serverExitCode !== null) {
			throw new Error(
				`fake server exited with code ${serverExitCode}. Port ${PORT} is probably taken by an older server — ` +
				`the runner picks a random port unless KR_TEST_PORT is set.\nserver output:\n${serverOut}`,
			);
		}
		try {
			const res = await fetch(`${BASE}/__admin/health`, { signal: AbortSignal.timeout(1000) });
			if (res.ok) {
				const health = await res.json();
				// Refuse a stale build: a leftover server from an older checkout
				// silently mis-plans every case (observed as "unknown step shorthand").
				if (health.build !== SERVER_BUILD) {
					throw new Error(`server on ${PORT} reports build ${JSON.stringify(health.build)}, expected ${SERVER_BUILD}`);
				}
				return true;
			}
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("server on")) throw error;
			// not listening yet
		}
		await sleep(120);
	}
	throw new Error(`fake server never became healthy on ${PORT}\nserver output:\n${serverOut}`);
}

async function admin(path, body) {
	const res = await fetch(`${BASE}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body ?? {}),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`POST ${path} -> ${res.status}: ${text}`);
	return text ? JSON.parse(text) : {};
}

async function serverRequestLog() {
	const res = await fetch(`${BASE}/__admin/log`);
	const data = await res.json();
	return data.log ?? [];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The environment every pi child runs with, minus per-case overrides.
 * Factored so `runPi` and `runPiRpc` cannot drift on the isolation wiring.
 */
function piBaseEnv() {
	return {
		PI_CODING_AGENT_DIR: AGENT_DIR,
		PI_KEYROUTER_CONFIG: KEYROUTER_CONFIG,
		PI_KEYROUTER_TRACE: TRACE,
		PI_OFFLINE: "1",
		PI_SKIP_VERSION_CHECK: "1",
		PI_TELEMETRY: "0",
		PI_CACHE_WARMING: "off",
		KR_FAKE_BASE: BASE,
	};
}

// ---------------------------------------------------------------------------
// pi
// ---------------------------------------------------------------------------
/**
 * Run one pi print-mode request.
 *
 * `caseOpts` lets a case add extensions and override the provider, which is how
 * the OAuth cases load test/fixture/oauth-provider.ts and select `kroauth`
 * instead of the api-key `krtest` provider.
 */
async function runPi(extraEnv) {
	const opts = arguments[1] ?? {};
	const args = [
		...PI_PREFIX,
		"-e", EXTENSION_ENTRY,
		...(opts.extensions ?? []).flatMap((path) => ["-e", path]),
		"--no-session",
		"--no-tools",
		"--provider", opts.provider ?? "krtest",
		"--model", opts.model ?? "fake-gpt",
		"--thinking", "off",
		"-p", "Reply with exactly: PONG",
	];
	const env = { ...process.env, ...piBaseEnv(), ...(opts.env ?? {}), ...extraEnv };
	return new Promise((done) => {
		// stdin must be closed, not piped: pi merges stdin content into the prompt
		// (`git diff | pi --print ...`), so an open pipe hangs the child forever.
		const child = spawn(PI_CMD, args, {
			env,
			cwd: FIXTURE,
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
		}, PI_TIMEOUT_MS);
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", (error) => {
			clearTimeout(timer);
			done({ stdout, stderr: `${stderr}\nspawn error: ${error.message}`, code: -1, timedOut });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			done({ stdout, stderr, code: code ?? -1, timedOut });
		});
	});
}

/**
 * Run one headless RPC session, driven by `prompts` in order.
 *
 * Print mode gives one prompt and no UI, which is enough for rotation but not
 * for the quota WIRING: the per-turn throttle is only observable across several
 * turns in ONE process, and the footer/table only exist as `ui.setStatus` /
 * `ui.notify` calls. RPC mode exposes both as JSONL on stdout — the same events
 * the TUI consumes — so a case can assert on what the user would have seen.
 *
 * `opts.bootUsageHits` waits for the session_start pass (which is FORCED) to
 * finish before the first prompt, so "one sweep at boot" cannot be mistaken for
 * "one sweep per turn".
 */
async function runPiRpc(prompts, extraEnv, opts = {}) {
	const args = [
		...PI_PREFIX,
		"-e", EXTENSION_ENTRY,
		...(opts.extensions ?? []).flatMap((path) => ["-e", path]),
		"--no-session",
		"--no-tools",
		"--provider", opts.provider ?? "krtest",
		"--model", opts.model ?? "fake-gpt",
		"--thinking", "off",
		"--mode", "rpc",
	];
	const env = { ...process.env, ...piBaseEnv(), ...(opts.env ?? {}), ...extraEnv };
	return new Promise((done) => {
		const child = spawn(PI_CMD, args, {
			env,
			cwd: FIXTURE,
			windowsHide: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		let buffered = "";
		const events = [];
		const onLine = (line) => {
			if (!line.trim()) return;
			try {
				events.push(JSON.parse(line));
			} catch {
				// A non-JSON line is kept in stdout; the protocol is JSONL only.
			}
		};
		const timer = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
		}, PI_TIMEOUT_MS);
		child.stdout.on("data", (d) => {
			stdout += d;
			buffered += d;
			let nl;
			while ((nl = buffered.indexOf("\n")) !== -1) {
				onLine(buffered.slice(0, nl));
				buffered = buffered.slice(nl + 1);
			}
		});
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", (error) => {
			clearTimeout(timer);
			done({ stdout, stderr: `${stderr}\nspawn error: ${error.message}`, code: -1, timedOut, events });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (buffered.trim()) onLine(buffered);
			done({ stdout, stderr, code: code ?? -1, timedOut, events });
		});

		const send = (command) => {
			try {
				child.stdin.write(JSON.stringify(command) + "\n");
			} catch {
				// The child died; `close` reports it.
			}
		};
		// An LLM prompt ends with `agent_settled`; an extension command answers
		// `handled` and opens no turn at all.
		const waitPrompt = async (before) => {
			const deadline = Date.now() + PI_TIMEOUT_MS;
			while (Date.now() < deadline) {
				const slice = events.slice(before);
				if (slice.some((event) => event.type === "agent_settled")) return;
				if (
					slice.some(
						(event) =>
							event.type === "response" &&
							event.command === "prompt" &&
							event.data?.disposition === "handled",
					)
				) {
					return;
				}
				await sleep(40);
			}
			timedOut = true;
			child.kill("SIGTERM");
		};
		const waitResponse = async (before, command) => {
			const deadline = Date.now() + PI_TIMEOUT_MS;
			while (Date.now() < deadline) {
				if (events.slice(before).some((event) => event.type === "response" && event.command === command)) {
					return;
				}
				await sleep(40);
			}
			timedOut = true;
			child.kill("SIGTERM");
		};
		(async () => {
			// Let session_start finish (bootstrap + its FORCED quota pass) first.
			await sleep(500);
			if (opts.bootUsageHits) {
				const deadline = Date.now() + 8000;
				while (Date.now() < deadline) {
					if (usageHits(await serverRequestLog()).length >= opts.bootUsageHits) break;
					await sleep(50);
				}
			}
			if (opts.afterBoot) await opts.afterBoot();
			for (const prompt of prompts) {
				const before = events.length;
				if (typeof prompt === "string") {
					send({ id: `p${before}`, type: "prompt", message: prompt });
					await waitPrompt(before);
				} else {
					send({ id: `p${before}`, ...prompt });
					await waitResponse(before, prompt.type);
				}
				// `turn_end` fires a fire-and-forget refresh; let it finish before the
				// next prompt and before the parent counts server hits.
				await sleep(400);
			}
			child.stdin.end();
		})().catch(() => child.kill("SIGTERM"));
	});
}

function readTrace() {
	if (!existsSync(TRACE)) return [];
	return readFileSync(TRACE, "utf8")
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => line.replace(/^\S+\s+/, "").trim());
}

// ---------------------------------------------------------------------------
// assertion helpers
// ---------------------------------------------------------------------------
const keysOf = (log) => log.map((entry) => entry.key);
const statusesOf = (log) => log.map((entry) => entry.status);
const traceHas = (trace, needle) => trace.some((line) => line.includes(needle));
const traceCount = (trace, prefix) => trace.filter((line) => line.startsWith(prefix)).length;
const joined = (pi) => `${pi.stdout}\n${pi.stderr}`;

/** The quota-probe route the fake server implements (see fake-openai-server.mjs). */
const QUOTA_USAGE_PATH = "/__quota/usage";
/**
 * Every usage request the server saw, on ANY path under the route.
 *
 * The fake server answers `/__quota/usage/<label>` as well, which is how a case
 * gives each POOL its own counter — "only the provider in effect is probed" is
 * otherwise not assertable from one shared path.
 */
const usageHits = (log) => log.filter((entry) => entry.path.startsWith(QUOTA_USAGE_PATH));
/** The usage requests that went to ONE pool's route. */
const usageHitsFor = (log, path) => log.filter((entry) => entry.path === path);
/** The inference requests, i.e. the log without the quota-probe route. */
const chatHits = (log) => log.filter((entry) => !entry.path.startsWith(QUOTA_USAGE_PATH));
/** The usage requests one pool ENTRY (bearer) produced. */
const usageHitsForEntry = (log, key) =>
	log.filter((entry) => entry.path.startsWith(QUOTA_USAGE_PATH) && entry.key === key);
/** The last NON-EMPTY `ui.setStatus` text for a key, or "" when none was emitted. */
const lastStatus = (events, statusKey) => {
	// Shutdown clears the key with `undefined`; that is correct behaviour, not a
	// missing footer, so only real texts count here.
	const hits = events.filter(
		(event) =>
			event.type === "extension_ui_request" &&
			event.method === "setStatus" &&
			event.statusKey === statusKey &&
			typeof event.statusText === "string" &&
			event.statusText.length > 0,
	);
	return hits.length ? hits[hits.length - 1].statusText : "";
};
/** The last `ui.notify` message containing `needle`, or "" when none was emitted. */
const lastNotify = (events, needle) => {
	const hits = events.filter(
		(event) =>
			event.type === "extension_ui_request" &&
			event.method === "notify" &&
			typeof event.message === "string" &&
			event.message.includes(needle),
	);
	return hits.length ? hits[hits.length - 1].message : "";
};
/**
 * Every strategy-swap line (`notifyAdvance`) a session showed, for one strategy.
 * A rotation line ends "(HTTP <status>, <reason>)", so the "(<strategy>" prefix of
 * this one cannot match it.
 */
const advanceLines = (events, strategy) =>
	events
		.filter(
			(event) =>
				event.type === "extension_ui_request" &&
				event.method === "notify" &&
				typeof event.message === "string" &&
				event.message.includes(`(${strategy}`),
		)
		.map((event) => event.message);
// The shared quota cache lives in the leases folder (see quota-cache.ts). These
// helpers write what ANOTHER session would have left there, before pi starts.
const quotaCacheDir = () => join(AGENT_DIR, "extensions", ".pi-keyrouter-leases");
const quotaCacheFile = (entry, suffix, providerId = "krtest") => join(quotaCacheDir(), `${providerId}.${entry}${suffix}`);
const seedQuotaCache = async (entry, usedPct, resetInMs, providerId = "krtest") => {
	const { mkdirSync } = await import("node:fs");
	mkdirSync(quotaCacheDir(), { recursive: true });
	const now = Date.now();
	const snapshot = {
		buckets: [{ id: "requests", kind: "window", unit: "percent", source: "endpoint", usedPct, resetAt: now + resetInMs }],
		primary: "requests",
		source: "endpoint",
		fetchedAt: now,
	};
	writeFileSync(
		quotaCacheFile(entry, ".quota-cache.json", providerId),
		JSON.stringify({ v: 1, providerId, entry, origin: new URL(BASE).origin, snapshot, attemptedAt: now }),
		"utf8",
	);
};
const claimQuotaEntry = async (entry) => {
	const { mkdirSync } = await import("node:fs");
	mkdirSync(quotaCacheDir(), { recursive: true });
	// This runner is a live process that is not pi: exactly "another session".
	writeFileSync(quotaCacheFile(entry, ".quota-claim"), `${process.pid}\n`, "utf8");
};
/**
 * The entry names of a `/keyrouter quota` table, in the order the table lists them.
 *
 * `formatQuotaTable` pads each name into a row, so a name's FIRST occurrence in
 * the message is its row: ordering the names by that offset is what turns the
 * table into an assertion about order. The names have to be distinct substrings
 * of the table, and a case asserts their presence separately — a name that is
 * missing has no offset and would otherwise sort as if it led the table.
 */
const tableRowOrder = (table, names) =>
	[...names].sort((a, b) => table.indexOf(a) - table.indexOf(b));

// Stored OAuth credential for the fixture provider. Expiry is far in the future
// so pi never attempts a refresh (and no network is needed).
const OAUTH_AUTH_JSON = {
	krtest: {
		type: "oauth",
		refresh: "test-refresh-token",
		access: "test-oauth-access",
		expires: Date.now() + 24 * 60 * 60 * 1000,
	},
};

// ---------------------------------------------------------------------------
// cases — expect() returns [label, boolean][]
// ---------------------------------------------------------------------------
const cases = [
	{
		name: "bootstrap-injects-pool-key",
		config: "abc",
		plan: { default: "ok", text: "PONG" },
		expect: ({ keys, statuses, trace, pi }) => [
			["pi printed PONG", pi.code === 0 && /PONG/.test(pi.stdout)],
			["exactly one request", keys.length === 1],
			["that request was 200", statuses.join() === "200"],
			["carried pool key sk-a (injection beat models.json)", keys[0] === "sk-a"],
			[`never carried the baseline key ${BASELINE_KEY}`, !keys.includes(BASELINE_KEY)],
			["trace: bootstrap krtest -> A", traceHas(trace, "bootstrap krtest -> A")],
			["trace: no rotation", traceCount(trace, "rotate") === 0],
			["trace: one clear (shutdown only)", traceCount(trace, "clear") === 1],
		],
	},
	{
		name: "rotate-on-429",
		config: "abc",
		plan: { byKey: { "sk-a": 429 }, default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi recovered and printed PONG", /PONG/.test(pi.stdout)],
			["first request used sk-a", keys[0] === "sk-a"],
			["a later request used sk-b", keys.includes("sk-b")],
			["trace: rotate A -> B", traceHas(trace, "rotate krtest A -> B")],
			["trace: 429 rate-limited", traceHas(trace, "429 rate-limited")],
			["trace: no exhaustion", !traceHas(trace, "exhausted")],
			["trace: B marked ok", traceHas(trace, "success krtest key=B")],
			// 429 is in pi's retryable set, so its own retry used sk-b and the
			// settle-time continuation must not have been needed.
			["no settle continuation for a pi-retryable error", !traceHas(trace, "continue ")],
		],
	},
	{
		name: "quiet-notifications-still-rotate",
		config: "abc-quiet",
		// `notifications` gates only the ui.notify status lines, and those are
		// invisible in print mode anyway — so the proof here is that the pool
		// machinery is untouched: same walk, same trace, same recovery as
		// rotate-on-429. (The gating itself is pinned in unit-oauth.mjs, where a
		// fake UI can observe the notify calls.)
		plan: { byKey: { "sk-a": 429 }, default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi recovered and printed PONG", /PONG/.test(pi.stdout)],
			["first request used sk-a", keys[0] === "sk-a"],
			["a later request used sk-b", keys.includes("sk-b")],
			["trace: rotate A -> B (rotation untouched)", traceHas(trace, "rotate krtest A -> B")],
			["trace: 429 rate-limited", traceHas(trace, "429 rate-limited")],
			["trace: no exhaustion", !traceHas(trace, "exhausted")],
			["trace: B marked ok", traceHas(trace, "success krtest key=B")],
			["no settle continuation for a pi-retryable error", !traceHas(trace, "continue ")],
		],
	},
	{
		name: "rotate-on-401",
		config: "abc",
		// pi does NOT retry 401, so recovery here proves the settle-time
		// continuation: keyrouter rotates the key and asks for one more request.
		plan: { byKey: { "sk-a": 401 }, default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi recovered and printed PONG", /PONG/.test(pi.stdout)],
			["first request used sk-a", keys[0] === "sk-a"],
			["continuation request used sk-b", keys[1] === "sk-b"],
			["trace: 401 unauthorized", traceHas(trace, "401 unauthorized")],
			["trace: rotate A -> B", traceHas(trace, "rotate krtest A -> B")],
			["trace: continuation requested", traceHas(trace, "continue krtest")],
			["exactly one continuation", traceCount(trace, "continue ") === 1],
		],
	},
	{
		name: "rotate-on-403",
		config: "abc",
		plan: { byKey: { "sk-a": 403 }, default: "ok", text: "PONG" },
		expect: ({ keys, trace }) => [
			["rotated to sk-b", keys[1] === "sk-b"],
			["trace: 403 unauthorized", traceHas(trace, "403 unauthorized")],
			["continuation requested (pi never retries 403)", traceHas(trace, "continue krtest")],
		],
	},
	{
		name: "server-500-is-not-a-key-failure",
		config: "abc",
		// 500 is pi-retryable but is NOT a key problem: keyrouter must leave the
		// key alone and let pi's own retry succeed on the same key.
		plan: { sequence: [500, "ok"], default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi recovered via its own retry", pi.code === 0 && /PONG/.test(pi.stdout)],
			["no key rotation for 5xx", traceCount(trace, "rotate") === 0],
			["no continuation requested", !traceHas(trace, "continue ")],
			["ignored as non-rotatable", traceHas(trace, "ignore krtest")],
			["both attempts used the same sk-a", keys.join(",") === "sk-a,sk-a"],
		],
	},
	{
		name: "two-failures-walk-A-B-C",
		config: "abc",
		plan: { byKey: { "sk-a": 429, "sk-b": 401 }, default: "ok", text: "PONG" },
		expect: ({ keys, trace }) => [
			["sk-a then sk-b then sk-c", keys.slice(0, 3).join(",") === "sk-a,sk-b,sk-c"],
			["trace: rotate A -> B", traceHas(trace, "rotate krtest A -> B")],
			["trace: rotate B -> C", traceHas(trace, "rotate krtest B -> C")],
			["exactly two rotations", traceCount(trace, "rotate") === 2],
			["recovered on C", traceHas(trace, "success krtest key=C")],
			// 429 is retried by pi, but the following 401 is not: that leg needs
			// exactly one settle-time continuation to reach sk-c.
			["exactly one continuation", traceCount(trace, "continue ") === 1],
		],
	},
	{
		name: "resumes-saved-active-key",
		config: "abc-resume",
		plan: { default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi printed PONG", pi.code === 0 && /PONG/.test(pi.stdout)],
			["exactly one request", keys.length === 1],
			["it used sk-b (the saved position), not sk-a", keys[0] === "sk-b", keys.join(",")],
			["trace: bootstrap krtest -> B", traceHas(trace, "bootstrap krtest -> B")],
			["no rotation (B is healthy)", traceCount(trace, "rotate") === 0],
		],
	},
	{
		name: "leased-entry-is-skipped",
		config: "abc",
		// Another live process holds the FIRST entry of the pool: this run must
		// start on the next one instead of piling onto the same credential.
		before: () => {
			const leaseDir = join(AGENT_DIR, "extensions", ".pi-keyrouter-leases");
			mkdirSync(leaseDir, { recursive: true });
			writeFileSync(join(leaseDir, "krtest.A.lease"), `${process.ppid}\n`, "utf8");
		},
		plan: { default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi printed PONG", pi.code === 0 && /PONG/.test(pi.stdout)],
			["exactly one request", keys.length === 1],
			["it used sk-b (the leased entry was skipped)", keys[0] === "sk-b", keys.join(",")],
			["trace: bootstrap krtest -> B", traceHas(trace, "bootstrap krtest -> B")],
		],
	},
	{
		name: "leased-entry-is-ignored-when-leases-are-off",
		config: "abc-no-leases",
		// The same live claim as the case above, but this provider opted out of
		// leases: it must not skip the claimed entry.
		before: () => {
			const leaseDir = join(AGENT_DIR, "extensions", ".pi-keyrouter-leases");
			mkdirSync(leaseDir, { recursive: true });
			writeFileSync(join(leaseDir, "krtest.A.lease"), `${process.ppid}\n`, "utf8");
		},
		plan: { default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi printed PONG", pi.code === 0 && /PONG/.test(pi.stdout)],
			["exactly one request", keys.length === 1],
			["it used sk-a (the leased entry was not skipped)", keys[0] === "sk-a", keys.join(",")],
			["trace: bootstrap krtest -> A", traceHas(trace, "bootstrap krtest -> A")],
		],
	},
	{
		name: "stale-active-falls-back-to-first",
		config: "abc-stale-active",
		plan: { default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi printed PONG", pi.code === 0 && /PONG/.test(pi.stdout)],
			["it used sk-a (the first entry)", keys[0] === "sk-a", keys.join(",")],
			["trace: bootstrap krtest -> A", traceHas(trace, "bootstrap krtest -> A")],
		],
	},
	{
		name: "rotation-saves-active-key",
		config: "abc",
		plan: { byKey: { "sk-a": 429 }, default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi, configAfter }) => [
			["pi recovered and printed PONG", /PONG/.test(pi.stdout)],
			["rotated off sk-a onto sk-b", keys.includes("sk-b")],
			// Saved at the rotation itself, not at shutdown: a session that died
			// mid-rotation would still leave the right position behind.
			["the active key was written back to the config", configAfter?.providers?.[0]?.active === "B", JSON.stringify(configAfter?.providers?.[0])],
			["only the name is stored", JSON.stringify(configAfter?.providers?.[0]?.active) === '"B"'],
			["the pool's keys are unchanged", configAfter?.providers?.[0]?.keys?.length === 3],
		],
	},
	{
		name: "exhaustion-clears-override",
		config: "single",
		// One key, 429 forever: nothing to rotate to, so keyrouter must hand the
		// provider back to pi's own credential. The proof is pi's later retries
		// carrying the models.json baseline key instead of the pool key.
		plan: { sequence: [429], repeatLast: true },
		expect: ({ keys, trace, pi }) => [
			["pi surfaced an error", pi.code !== 0 || /429|rate.?limit|error/i.test(joined(pi))],
			["first request used pool key sk-a", keys[0] === "sk-a"],
			["later retries fell back to the baseline key", keys.slice(1).length > 0 && keys.slice(1).every((k) => k === BASELINE_KEY)],
			["zero rotations (single-key pool)", traceCount(trace, "rotate") === 0],
			["trace: exhausted", traceHas(trace, "exhausted krtest")],
			["override cleared BEFORE the exhausted line", orderedBefore(trace, "clear krtest", "exhausted krtest")],
			["exactly one clear (exhaustion; shutdown had nothing left)", traceCount(trace, "clear") === 1],
		],
	},
	{
		name: "overloaded-529-cools-provider-no-rotation",
		config: "abc",
		plan: { sequence: [529], repeatLast: true },
		expect: ({ keys, trace, pi }) => [
			["pi reported the error", pi.code !== 0 || /overload/i.test(joined(pi))],
			["same key throughout (no rotation)", keys.length > 0 && keys.every((k) => k === "sk-a")],
			["trace: overload branch", traceHas(trace, "overload krtest")],
			["zero rotations", traceCount(trace, "rotate") === 0],
			["no exhaustion (overload is not a key failure)", !traceHas(trace, "exhausted")],
			["only the shutdown clear ran", traceCount(trace, "clear") === 1],
		],
	},
	{
		name: "quota-402-is-not-rotatable",
		config: "abc",
		// "insufficient_quota" + "quota exceeded" are NON_RETRYABLE in pi: the
		// request is not retried, so keyrouter must not touch the pool.
		plan: { byKey: { "sk-a": 402 }, default: "ok", text: "PONG" },
		expect: ({ keys, trace }) => [
			["exactly one request (pi gave up)", keys.length === 1],
			["still sk-a — no rotation", keys[0] === "sk-a"],
			["trace: ignored as non-rotatable", traceHas(trace, "ignore krtest")],
			["zero rotations", traceCount(trace, "rotate") === 0],
			["zero overloads", traceCount(trace, "overload") === 0],
		],
	},
	{
		name: "custom-provider-trigger-rotates-api-key",
		config: "abc-custom-trigger",
		plan: {
			byKey: {
				"sk-a": {
					status: 402,
					type: "insufficient_credits",
					code: "insufficient_credits",
					message: "Insufficient balance. Your Credits balance is $-0.00",
				},
			},
			default: "ok",
			text: "PONG",
		},
		expect: ({ keys, trace, pi }) => [
			["pi recovered and printed PONG", /PONG/.test(pi.stdout)],
			["first request used sk-a", keys[0] === "sk-a"],
			["a later request used sk-b", keys.includes("sk-b")],
			["trace: rotate A -> B", traceHas(trace, "rotate krtest A -> B")],
			["trace: 402 quota", traceHas(trace, "402 quota")],
			["continuation requested (402 is non-retryable)", traceHas(trace, "continue krtest")],
		],
	},
	{
		name: "sequence-plan-walks-keys",
		config: "abc",
		// Per-request steps rather than per-key: request 1 and 2 fail, 3 works.
		plan: { sequence: [429, 401, "ok"], default: "ok", text: "PONG" },
		expect: ({ keys, trace }) => [
			["keys went A -> B -> C", keys.slice(0, 3).join(",") === "sk-a,sk-b,sk-c"],
			["two rotations", traceCount(trace, "rotate") === 2],
			["succeeded on C", traceHas(trace, "success krtest key=C")],
		],
	},
	{
		name: "unknown-provider-skipped-pool-still-works",
		config: "with-ghost",
		plan: { byKey: { "sk-a": 429 }, default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi works", /PONG/.test(pi.stdout)],
			["valid pool bootstrapped", traceHas(trace, "bootstrap krtest -> A")],
			["ghost reported not-registered", traceHas(trace, "skip ghost-not-registered (provider not registered)")],
			["ghost produced no bootstrap", !traceHas(trace, "bootstrap ghost")],
			["rotation still happened", traceHas(trace, "rotate krtest A -> B")],
			["sk-b served the retry", keys.includes("sk-b")],
		],
	},
	{
		name: "env-keys-expand-missing-var-drops-pool",
		config: "env",
		env: { KR_TEST_ENV_KEY: "sk-b" },
		plan: { byKey: { "sk-a": 429 }, default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi works", /PONG/.test(pi.stdout)],
			["$VAR expanded and used first (sk-b)", keys[0] === "sk-b"],
			["trace: bootstrap krtest -> ENVKEY", traceHas(trace, "bootstrap krtest -> ENVKEY")],
			["pool with a missing env var never bootstraps", !traceHas(trace, "bootstrap uses-missing-var")],
			["no rotation (sk-b was fine)", traceCount(trace, "rotate") === 0],
		],
	},
	{
		name: "malformed-stream-is-not-rotatable",
		config: "abc",
		// 200 headers then garbage: pi reports a parse/stream failure, which is
		// not a key problem, so the pool must stay put.
		plan: { sequence: ["badJson"], repeatLast: true },
		expect: ({ keys, trace }) => [
			["zero rotations", traceCount(trace, "rotate") === 0],
			["key never swapped", keys.length > 0 && keys.every((k) => k === "sk-a")],
			["no exhaustion claim", !traceHas(trace, "exhausted")],
		],
	},
	{
		name: "all-keys-401-budget-stops-loop",
		config: "abc",
		// Every key is bad and pi never retries 401, so each leg depends on a
		// settle-time continuation. The pool walks A -> B -> C, and the pick after
		// C is a *cooled* key, so `pendingContinue` stays false: keyrouter stops
		// asking for more requests instead of looping forever.
		plan: { byKey: { "sk-a": 401, "sk-b": 401, "sk-c": 401 } },
		expect: ({ keys, trace, pi }) => [
			["pi surfaced an error", pi.code !== 0 || /401|unauthorized|Incorrect API/i.test(joined(pi))],
			["pool walked A -> B -> C", keys.slice(0, 3).join(",") === "sk-a,sk-b,sk-c"],
			["exactly three requests (loop stopped)", keys.length === 3],
			["three rotations logged (last one to a cooled key)", traceCount(trace, "rotate") === 3],
			["only two continuations asked (third was suppressed)", traceCount(trace, "continue ") === 2],
			["the suppressed leg was the last one (no request after it)", lastRotateAfterLastContinue(trace)],
			["override cleared in the end", traceHas(trace, "clear krtest")],
		],
	},
	{
		// A stored OAuth credential owns the provider in pi's resolver, so an
		// injected api_key would shadow the user's login. keyrouter must leave it
		// completely alone: no bootstrap, and the request is pi's to fail.
		name: "stored-oauth-login-is-never-shadowed",
		config: "abc",
		auth: OAUTH_AUTH_JSON,
		plan: { default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["skipped because of the stored OAuth login", traceHas(trace, "skip krtest (using a stored OAuth login)")],
			["no bootstrap", !traceHas(trace, "bootstrap krtest")],
			["no pooled key ever reached the server", !keys.includes("sk-a") && !keys.includes("sk-b") && !keys.includes("sk-c")],
			["no override was ever written", traceCount(trace, "clear") === 0],
			["pi still owns the request (it failed without auth)", !/PONG/.test(pi.stdout)],
		],
	},
	{
		// Same stored login, but the pool opts in with `takeoverOAuth`: now the
		// pooled key must win, proving the flag is the only thing gating this.
		name: "takeoverOAuth-overrides-stored-login",
		config: "abc-takeover",
		auth: OAUTH_AUTH_JSON,
		plan: { default: "ok", text: "PONG" },
			expect: ({ keys, trace, pi }) => [
				["no skip reported", !traceHas(trace, "skip krtest")],
				["pool bootstrapped", traceHas(trace, "bootstrap krtest -> A")],
				["pooled key reached the server", keys[0] === "sk-a"],
				["pi printed PONG", /PONG/.test(pi.stdout)],
				["override cleaned up", traceHas(trace, "clear krtest")],
			],
		},
	{
		// WIRING: a `from: ["headers"]` pool must read the rate-limit headers of the
		// response that JUST happened, with ZERO extra HTTP requests — that zero is
		// the reason the headers source exists. Before the fix wave the whole wiring
		// layer was untested; the footer is asserted because a reading the user never
		// sees is not wired either.
		name: "quota-headers-captured-without-a-request",
		config: "quota-headers",
		rpc: true,
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: {
			default: {
				status: 200,
				headers: {
					"x-ratelimit-remaining-requests": "0",
					"x-ratelimit-reset-requests": "6m0s",
				},
			},
			text: "PONG",
		},
		expect: ({ events, keys, log }) => {
			const usage = usageHits(log);
			const footer = lastStatus(events, "keyrouter-quota");
			const table = lastNotify(events, "keyrouter: quota");
			return [
				["one turn completed", events.some((event) => event.type === "agent_settled")],
				["exactly one chat request", keys.length === 1],
				["ZERO usage requests (the source is free)", usage.length === 0, `usage=${usage.length}`],
				["the footer reflects the reading from THAT response", /0 left/.test(footer), footer],
				["the default footer prints no dangling '%'", !footer.includes("%"), footer],
				[
					"the quota table shows the reading and its source",
					/remaining 0/.test(table) && /\[headers\]/.test(table),
					table,
				],
			];
		},
	},
	{
		// WIRING: a FAILING usage endpoint must be retried on the TTL, not once per
		// turn. With the OLD gate (`shouldProbe` asked "is my snapshot fresh", and a
		// FAILED probe stores no snapshot) this case sees one attempt per turn — and
		// since the probe rule now reads only the entry in effect, an entry that stays
		// in effect across turns is asked again and again. The attempt-time gate makes
		// it AT MOST ONCE PER ENTRY for the whole session, however many turns run.
		name: "quota-endpoint-failure-is-throttled-not-per-turn",
		config: "quota-endpoint-down",
		rpc: true,
		// Wait for the forced session_start pass (the entry in effect) before prompting.
		bootUsageHits: 1,
		prompts: ["Reply with exactly: PONG"],
		plan: { default: { status: 401 }, text: "PONG", usage: { status: 500 } },
		expect: ({ events, log, trace }) => {
			const usage = usageHits(log);
			const turns = events.filter((event) => event.type === "turn_end").length;
			const failures = trace.filter((line) => line.startsWith("quota ") && line.includes("HTTP 500")).length;
			const perEntry = new Map();
			for (const entry of usage) perEntry.set(entry.key, (perEntry.get(entry.key) ?? 0) + 1);
			return [
				["the pool walked to another key on the 401s", trace.some((line) => line.startsWith("continue "))],
				["several turns ran in ONE process", turns >= 3, `turns=${turns}`],
				[
					"at most ONE attempt per pool entry, for the whole session",
					usage.length <= 3,
					`usage=${usage.length} turns=${turns} perEntry=${JSON.stringify([...perEntry])}`,
				],
				[
					"...NOT one sweep per turn (the old gate made this grow with turns)",
					usage.length < turns + 1,
					`usage=${usage.length} turns=${turns}`,
				],
				[
					"each attempt's failure is reported exactly once",
					failures === usage.length,
					`reported=${failures} usage=${usage.length}`,
				],
			];
		},
	},
	{
		// WIRING: both sources, two different buckets. The endpoint knows
		// `endpoint_only`, which the headers never carry; the headers report a
		// FRESHER number for `hdr`. The old code assigned the header snapshot wholesale
		// and destroyed `endpoint_only`; the merge keeps it with its own reading.
		name: "quota-both-sources-are-merged",
		config: "quota-both-sources",
		rpc: true,
		// Wait for the endpoint probe so the header capture lands on an entry that
		// ALREADY has the endpoint-only bucket — the ordering the old code broke.
		bootUsageHits: 1,
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: {
			default: { status: 200, headers: { "x-ratelimit-used-percent": "55" } },
			text: "PONG",
			usage: { status: 200, body: { ep_used: 40, ep_reset: "2027-01-01T00:00:00Z" } },
		},
		expect: ({ events, log }) => {
			const table = lastNotify(events, "keyrouter: quota");
			const usage = usageHits(log);
			return [
				["the endpoint-only bucket SURVIVED the header capture", /endpoint_only 40%/.test(table), table],
				["the header bucket carries the FRESH header number", /55%/.test(table), table],
				["one endpoint probe at boot, none per response", usage.length === 1, `usage=${usage.length}`],
			];
		},
	},
	{
		// WIRING: `/keyrouter quota` ranks its rows by reset time — best-first —
		// whenever at least TWO rows carry a reading an ordering can rank. Section 12 of
		// the unit suite covers the comparator and `isRankableBucket`; nothing covered
		// the call site, so the whole sort could have been missing (or, as it used to be,
		// gated on `strategy === "quota-first"` and therefore absent under every other
		// strategy) with the suite green.
		//
		// This is also the `quota-first` INITIALISATION: every entry has no reading at
		// session start, so the forced first pass reads BOTH entries (2 requests, the
		// ordering's raw material). After that a non-active entry is never refreshed —
		// the per-entry counts asserted below stay at one each through the turn.
		name: "quota-first-table-lists-rows-best-first",
		config: "quota-sort-quota-first",
		rpc: true,
		// Wait for the forced session_start pass, which initialises both entries.
		bootUsageHits: 2,
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, log }) => {
			const table = lastNotify(events, "keyrouter: quota");
			const usage = usageHits(log);
			const order = tableRowOrder(table, ["later", "sooner"]);
			return [
				["the first pass read BOTH entries (the quota-first initialisation)", usage.length === 2, `usage=${usage.length}`],
				[
					"...once each, and a LATER turn refreshed no non-active entry",
					usageHitsForEntry(log, "sk-later").length === 1 && usageHitsForEntry(log, "sk-sooner").length === 1,
					JSON.stringify(usage.map((entry) => entry.key)),
				],
				["both rows carry a reading (nothing is missing)", !/no reading yet/.test(table), table],
				["both entries are listed", order.every((name) => table.includes(name)), table],
				[
					"quota-first lists best-first: the soonest-resetting entry leads",
					order.join() === "sooner,later",
					order.join(),
				],
			];
		},
	},
	{
		// `/keyrouter quota` sorts whatever the STRATEGY — but only when it has TWO rows
		// an ordering can rank. A `failover` pool reads just the entry in effect, so its
		// first reading is the only one it will ever take on its own; the second comes
		// from `--all`, which is the user explicitly asking for fresh numbers for every
		// entry (it passes `all: true`, not just `force`). With both readings in hand the
		// table ranks them even though `failover` has no quota order of its own.
		name: "quota-all-refreshes-every-entry-and-then-sorts",
		config: "quota-sort-failover",
		rpc: true,
		// The forced session_start pass reads the entry in effect (`sooner`), only.
		bootUsageHits: 1,
		prompts: ["/keyrouter quota --all"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, log }) => {
			const table = lastNotify(events, "keyrouter: quota");
			const order = tableRowOrder(table, ["later", "sooner"]);
			return [
				[
					"--all read the entry that is NOT in effect (`later`) exactly once",
					usageHitsForEntry(log, "sk-later").length === 1,
					JSON.stringify(usageHits(log).map((entry) => entry.key)),
				],
				["both rows carry a reading", !/no reading yet/.test(table), table],
				[
					"failover does not keep pool order when two rows are rankable: best-first",
					order.join() === "sooner,later",
					order.join(),
				],
			];
		},
	},
	{
		// The BOUNDARY of that rule: with FEWER than two rankable readings the pool's
		// order stands. Ranking one row past rows there is nothing to compare it against
		// would read as a preference the pool never expressed. `sooner` is the entry in
		// effect and the only row with a reading, so a table that sorted anyway would
		// float it to the top — exactly what must not happen.
		name: "one-rankable-reading-keeps-pool-order",
		config: "quota-one-reading",
		rpc: true,
		// The `quota-first` initialisation reads both entries once, even though one of
		// them fails: the initialisation is a pass, not a success.
		bootUsageHits: 2,
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: {
			default: "ok",
			text: "PONG",
			usage: { body: { used_pct: 10, reset_at: "2h0m0s" }, byKey: { "sk-later": 500 } },
		},
		expect: ({ events }) => {
			const table = lastNotify(events, "keyrouter: quota");
			const order = tableRowOrder(table, ["later", "sooner"]);
			return [
				["the failing entry reports no reading", /later\s+ERR: HTTP 500/.test(table), table],
				["the other row has the only reading there is", /sooner\s+█|sooner\s+░/.test(table), table],
				[
					"pool order stands — a lone reading is not floated above an unreadable row",
					order.join() === "later,sooner",
					order.join(),
				],
			];
		},
	},
	{
		// CONTROL for the case above, on the shape the new probe rule actually
		// produces: a `failover` pool reads ONE entry (the one in effect), so after a
		// session and a turn there is a single reading and the table must keep the
		// POOL's order. Without the "two rankable readings" threshold the sort would
		// float that one reading above the entry it cannot be compared to — the reading
		// here belongs to `sooner`, the SECOND row, so the two orders differ.
		name: "failover-pool-reads-one-entry-and-keeps-pool-order",
		config: "quota-sort-failover",
		rpc: true,
		bootUsageHits: 1,
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, log }) => {
			const table = lastNotify(events, "keyrouter: quota");
			const usage = usageHits(log);
			const order = tableRowOrder(table, ["later", "sooner"]);
			return [
				[
					"the entry in effect was read, and only it",
					usage.length === 1 && usage[0].key === "sk-sooner",
					JSON.stringify(usage.map((entry) => entry.key)),
				],
				["the other entry has no reading", /later\s+no reading yet/.test(table), table],
				["both entries are listed", order.every((name) => table.includes(name)), table],
				[
					"pool order stands (one reading is not an order)",
					order.join() === "later,sooner",
					order.join(),
				],
			];
		},
	},
	{
		// PROBE TARGETS (failover): one turn probes the entry in effect and nothing
		// else, so the rest of the pool has no reading. The fixture still carries the
		// REMOVED `quota.endpoint.scope: "all"` on purpose — under the old field that
		// value made one pass read every entry, which is precisely the behaviour this
		// case measures the absence of. The migration warning is asserted here too: ONE
		// line, once per session.
		name: "probe-targets-limited-to-the-entry-in-effect",
		config: "quota-scope-leftover",
		rpc: true,
		bootUsageHits: 1,
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, log, trace }) => {
			const table = lastNotify(events, "keyrouter: quota");
			const usage = usageHits(log);
			const migration = trace.filter((line) => line.includes("quota.endpoint.scope"));
			return [
				[
					"exactly ONE usage request for the whole session (the entry in effect)",
					usage.length === 1 && usage[0].key === "sk-a",
					JSON.stringify(usage.map((entry) => entry.key)),
				],
				["the other entry has no reading", /B\s+no reading yet/.test(table), table],
				[
					"the removed field is reported exactly once, by name",
					migration.length === 1 && migration[0].includes("removed"),
					trace.filter((line) => line.startsWith("config warning")).join(" | "),
				],
			];
		},
	},
	{
		// A pool whose provider is NOT in effect is not probed at all: its reading could
		// only ever be spent on ordering a pool nothing is using. Two pools, two usage
		// routes, pi running against `krtest` — so "not probed" is a count of ZERO on
		// the other pool's route.
		name: "non-active-provider-is-not-probed",
		config: "quota-two-pools",
		rpc: true,
		bootUsageHits: 1,
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ log, trace }) => {
			const own = usageHitsFor(log, QUOTA_USAGE_PATH);
			const other = usageHitsFor(log, `${QUOTA_USAGE_PATH}/alt`);
			return [
				[
					"the provider in effect was probed (its entry, once)",
					own.length === 1,
					JSON.stringify(own.map((entry) => entry.key)),
				],
				["the OTHER pool made no usage request at all", other.length === 0, JSON.stringify(other)],
				[
					"...and no probe of it was even attempted",
					!trace.some((line) => line.startsWith("quota kralt")),
					trace.filter((line) => line.startsWith("quota ")).join(" | "),
				],
			];
		},
	},
	{
		// Only the provider in effect picks at the turn boundary; an inactive pool
		// must not keep rotating/rewriting its saved `active` behind the scene.
		name: "strategy-advance-limited-to-provider-in-effect",
		config: "strategy-active-only",
		rpc: true,
		prompts: ["Reply with exactly: PONG"],
		plan: { default: "ok", text: "PONG" },
		expect: ({ trace, keys, pi, configAfter }) => {
			const kralt = configAfter?.providers?.find((provider) => provider.name === "kralt");
			return [
				["pi printed PONG", pi.code === 0 && /PONG/.test(pi.stdout)],
				["the active pool advanced A -> B", traceHas(trace, "advance krtest A -> B"), trace.join(" | ")],
				["the inactive pool did not advance", !traceHas(trace, "advance kralt") && kralt?.active === "X", `${trace.join(" | ")} /// ${JSON.stringify(kralt)}`],
				["the request went out on the advanced key", keys.includes("sk-b"), JSON.stringify(keys)],
			];
		},
	},
	{
		// `/keyrouter account` is a sticky pin: round-robin must not advance the pool
		// off the chosen entry on the next turn boundaries.
		name: "account-pin-is-sticky-across-turns",
		config: "strategy-active-only",
		rpc: true,
		prompts: ["/keyrouter account krtest B", "Reply with exactly: PONG", "Reply with exactly: PONG"],
		plan: { default: "ok", text: "PONG" },
		expect: ({ trace, keys, pi, configAfter }) => {
			const chats = keys;
			const krtest = configAfter?.providers?.find((provider) => provider.name === "krtest");
			return [
				["pi finished both prompts", pi.code === 0],
				["both requests used the pinned key B", chats.length === 2 && chats.every((key) => key === "sk-b"), JSON.stringify(chats)],
				["the strategy skipped the pinned pool (trace)", traceCount(trace, "advance skip krtest (pinned)") === 2, trace.join(" | ")],
				["the saved active stayed on B", krtest?.active === "B", JSON.stringify(krtest)],
			];
		},
	},
	{
		// The pin is runtime state: `/keyrouter reload` clears it and the strategy
		// picks normally again (round-robin advances B -> A on the next prompt).
		name: "account-pin-is-cleared-by-reload",
		config: "strategy-active-only",
		rpc: true,
		prompts: ["/keyrouter account krtest B", "/keyrouter reload", "Reply with exactly: PONG"],
		plan: { default: "ok", text: "PONG" },
		expect: ({ trace, keys, pi }) => [
			["pi finished", pi.code === 0],
			["after reload the strategy advanced B -> A", traceHas(trace, "advance krtest B -> A"), trace.join(" | ")],
			["the request used sk-a", keys.includes("sk-a"), JSON.stringify(keys)],
		],
	},
	{
		// A rotatable failure releases the pin, whether or not an alternative entry rotated in.
		name: "account-pin-is-cleared-by-failure-rotation",
		config: "strategy-active-only",
		rpc: true,
		prompts: ["/keyrouter account krtest B", "Reply with exactly: PONG"],
		plan: { byKey: { "sk-b": 429 }, default: "ok", text: "PONG" },
		expect: ({ trace, keys }) => [
			["the pinned key was tried first", keys[0] === "sk-b", JSON.stringify(keys)],
			["the 429 rotated B -> A", traceHas(trace, "rotate krtest B -> A"), trace.join(" | ")],
			["the failure cleared the pin (trace)", traceHas(trace, "unpin krtest (failure)"), trace.join(" | ")],
			["the retry succeeded on sk-a", keys.includes("sk-a"), JSON.stringify(keys)],
		],
	},
	{
		// A quota-first pool whose best entry is NOT the one it starts on (`later`
		// leads the pool and trails the ordering). The first turn boundary swaps onto
		// `sooner`, and that swap is the line under test: shown at "all" (the config's
		// default), once — the second turn finds the pick stable and says nothing.
		name: "advance-quota-first-is-notified-once",
		config: "quota-sort-quota-first",
		rpc: true,
		bootUsageHits: 2,
		prompts: ["Reply with exactly: PONG", "Reply with exactly: PONG"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, trace }) => {
			const lines = advanceLines(events, "quota-first");
			return [
				["the pool advanced later -> sooner (trace)", traceHas(trace, "advance krtest later -> sooner"), trace.join(" | ")],
				["exactly one swap line over two turns (a stable pick is silent)", lines.length === 1, JSON.stringify(lines)],
				["it names the move and the strategy", /krtest later → sooner \(quota-first/.test(lines[0] ?? ""), lines[0]],
				[`it carries the promoted entry's own reading (got: ${lines[0]})`, /requests 90%/.test(lines[0] ?? "") && /resets in (59m|1h)/.test(lines[0] ?? ""), lines[0]],
			];
		},
	},
	{
		name: "advance-quota-first-quiet-is-silent",
		config: "quota-first-quiet",
		rpc: true,
		bootUsageHits: 2,
		prompts: ["Reply with exactly: PONG"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, trace }) => [
			["the swap still happened", traceHas(trace, "advance krtest later -> sooner"), trace.join(" | ")],
			["...but quiet shows no swap line", advanceLines(events, "quota-first").length === 0, JSON.stringify(advanceLines(events, "quota-first"))],
		],
	},
	{
		name: "advance-quota-first-silent-is-silent",
		config: "quota-first-silent",
		rpc: true,
		bootUsageHits: 2,
		prompts: ["Reply with exactly: PONG"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, trace }) => [
			["the swap still happened", traceHas(trace, "advance krtest later -> sooner"), trace.join(" | ")],
			["...but silent shows no swap line", advanceLines(events, "quota-first").length === 0, JSON.stringify(advanceLines(events, "quota-first"))],
		],
	},
	{
		// Same pool as promoted-entry-is-refreshed: round-robin walks A -> B at the
		// first turn boundary. At "all" every strategy swap is shown, round-robin
		// included (the owner's call: the line is "all"-only, not quota-first-only).
		name: "advance-round-robin-all-is-notified",
		config: "quota-promote-refresh",
		rpc: true,
		prompts: ["Reply with exactly: PONG"],
		plan: { byKey: { "sk-b": 429 }, default: "ok", text: "PONG", usage: { status: 200, body: { used_pct: 10, reset_at: "1h0m0s" } } },
		expect: ({ events, trace }) => {
			const lines = advanceLines(events, "round-robin");
			return [
				["the pool advanced A -> B (trace)", traceHas(trace, "advance krtest A -> B"), trace.join(" | ")],
				["the first swap line names A -> B", /krtest A → B \(round-robin/.test(lines[0] ?? ""), JSON.stringify(lines)],
			];
		},
	},
	{
		name: "advance-round-robin-quiet-is-silent",
		config: "round-robin-quiet",
		rpc: true,
		prompts: ["Reply with exactly: PONG"],
		plan: { byKey: { "sk-b": 429 }, default: "ok", text: "PONG", usage: { status: 200, body: { used_pct: 10, reset_at: "1h0m0s" } } },
		expect: ({ events, trace }) => [
			["the pool advanced A -> B (trace)", traceHas(trace, "advance krtest A -> B"), trace.join(" | ")],
			["quiet shows no swap line for round-robin", advanceLines(events, "round-robin").length === 0, JSON.stringify(advanceLines(events, "round-robin"))],
		],
	},
	{
		// The whole pool is read in ONE pass (quota-first initialises every entry), and
		// each answer is held for 600 ms. Side by side, the four requests reach the
		// server within a few ms of each other; one at a time they would be 600 ms apart.
		name: "quota-parallel-pass-probes-side-by-side",
		config: "quota-parallel",
		rpc: true,
		bootUsageHits: 4,
		prompts: ["/keyrouter quota"],
		plan: { default: "ok", text: "PONG", usage: { status: 200, delayMs: 600, body: { used_pct: 10, reset_at: "2h0m0s" } } },
		expect: ({ log }) => {
			const at = usageHits(log).map((entry) => Date.parse(entry.at));
			const spread = Math.max(...at) - Math.min(...at);
			return [
				["every entry was read, once", at.length === 4, "hits=" + at.length],
				["...and the requests were in flight together (default concurrency)", spread < 400, "spread=" + spread + "ms"],
			];
		},
	},
	{
		name: "quota-serial-pass-when-concurrency-is-one",
		config: "quota-serial",
		rpc: true,
		bootUsageHits: 4,
		prompts: ["/keyrouter quota"],
		plan: { default: "ok", text: "PONG", usage: { status: 200, delayMs: 600, body: { used_pct: 10, reset_at: "2h0m0s" } } },
		expect: ({ log }) => {
			const at = usageHits(log).map((entry) => Date.parse(entry.at));
			const spread = Math.max(...at) - Math.min(...at);
			return [
				["every entry was read, once", at.length === 4, "hits=" + at.length],
				["...one after another: three full delays separate first and last", spread >= 1500, "spread=" + spread + "ms"],
			];
		},
	},
	{
		// The pool line carries the FIRST failure IN TARGET ORDER. `slow` is the entry in
		// effect (first target) and answers HTTP 500 after 300 ms; `fast` answers HTTP 503
		// immediately. Completion order would report 503; target order reports 500.
		name: "quota-parallel-error-is-first-in-target-order",
		config: "quota-error-order",
		rpc: true,
		bootUsageHits: 2,
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: {
			default: "ok",
			text: "PONG",
			usage: {
				status: 200,
				body: { used_pct: 10, reset_at: "2h0m0s" },
				byKey: { "sk-slow": { status: 500, delayMs: 300 }, "sk-fast": { status: 503 } },
			},
		},
		expect: ({ events }) => {
			const table = lastNotify(events, "keyrouter: quota");
			return [
				["the pool line reports the first target's failure, not the first to finish", /last probe failed: HTTP 500/.test(table), table],
				["...and not the faster entry's", !/last probe failed: HTTP 503/.test(table), table],
			];
		},
	},
	{
		// A SECOND session: another pi already read both entries a moment ago and left
		// its readings in the leases folder. This one must adopt them and ask nobody.
		name: "quota-cache-seeds-a-second-session-with-no-network",
		config: "quota-sort-quota-first",
		rpc: true,
		before: async () => {
			await seedQuotaCache("later", 10, 2 * 3600_000);
			await seedQuotaCache("sooner", 90, 3600_000);
		},
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, log, trace }) => {
			const table = lastNotify(events, "keyrouter: quota");
			const order = tableRowOrder(table, ["later", "sooner"]);
			return [
				["no usage request was made — the shared cache answered", usageHits(log).length === 0, JSON.stringify(usageHits(log).map((entry) => entry.key))],
				["both entries were seeded from the cache (trace)", traceHas(trace, "later: cache seeded") && traceHas(trace, "sooner: cache seeded"), trace.join(" | ")],
				["the table carries both readings", !/no reading yet/.test(table) && order.length === 2, table],
				["...ranked from the borrowed numbers: the soonest reset leads", order.join() === "sooner,later", order.join()],
			];
		},
	},
	{
		// Same shared-cache seed on a pool with `leases: false`: the setting is about
		// entry claims, not about sharing quota readings.
		name: "quota-cache-seeds-a-pool-with-leases-off",
		config: "quota-sort-quota-first-no-leases",
		rpc: true,
		before: async () => {
			await seedQuotaCache("later", 10, 2 * 3600_000);
			await seedQuotaCache("sooner", 90, 3600_000);
		},
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, log, trace }) => {
			const table = lastNotify(events, "keyrouter: quota");
			const order = tableRowOrder(table, ["later", "sooner"]);
			return [
				["no usage request was made — the shared cache answered despite leases:false", usageHits(log).length === 0, JSON.stringify(usageHits(log).map((entry) => entry.key))],
				["both entries were seeded from the cache (trace)", traceHas(trace, "later: cache seeded") && traceHas(trace, "sooner: cache seeded"), trace.join(" | ")],
				["the table carries both readings, ranked soonest-reset first", !/no reading yet/.test(table) && order.join() === "sooner,later", table],
			];
		},
	},
	{
		// `/keyrouter quota <pool>` on a pool that is not serving: it must show what
		// another session cached instead of `no reading yet`, with no network.
		name: "quota-table-seeds-inactive-pool-from-cache",
		config: "quota-two-pools",
		rpc: true,
		before: async () => {
			await seedQuotaCache("X", 10, 2 * 3600_000, "kralt");
			await seedQuotaCache("Y", 90, 3600_000, "kralt");
		},
		prompts: ["/keyrouter quota kralt"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, log }) => {
			const table = lastNotify(events, "keyrouter: quota");
			const order = tableRowOrder(table, ["X", "Y"]);
			return [
				["the inactive pool made no usage request", usageHitsFor(log, `${QUOTA_USAGE_PATH}/alt`).length === 0, JSON.stringify(usageHits(log).map((entry) => entry.path))],
				["the table shows cached readings and ranks them", !/no reading yet/.test(table) && order.join() === "Y,X", table],
			];
		},
	},
	{
		// The before_agent_start seed: claims keep the session_start pass off the
		// network, then cache records appear after boot. The pick must see them; without
		// the seed, quota-first has no readings and round-robin advances sooner -> later.
		name: "quota-seed-before-pick-uses-cache-first-turn",
		config: "quota-cache-seed-before-pick",
		rpc: true,
		before: async () => {
			await claimQuotaEntry("later");
			await claimQuotaEntry("sooner");
		},
		afterBoot: async () => {
			// Wait until the session_start pass has actually evaluated both entries
			// and recorded the held claims. Without this, a slow machine could let the
			// pass dispatch after the cache/claim writes and adopt the readings itself,
			// making the seed test pass by accident.
			const deadline = Date.now() + 8000;
			let claimsObserved = false;
			while (Date.now() < deadline) {
				const lines = readTrace();
				claimsObserved = ["later", "sooner"].every((name) =>
					lines.some((line) => line.includes(`quota krtest ${name}: another session is probing it`)),
				);
				if (claimsObserved) break;
				await sleep(40);
			}
			if (!claimsObserved) {
				throw new Error("session_start pass did not record both held claims before afterBoot");
			}
			await seedQuotaCache("later", 10, 2 * 3600_000);
			await seedQuotaCache("sooner", 90, 3600_000);
			rmSync(quotaCacheFile("later", ".quota-claim"), { force: true });
			rmSync(quotaCacheFile("sooner", ".quota-claim"), { force: true });
		},
		prompts: ["Reply with exactly: PONG"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ trace, keys, log, pi }) => [
			["pi finished", pi.code === 0],
			["no strategy swap: the cache seeded sooner as the better match", !traceHas(trace, "advance krtest"), trace.join(" | ")],
			["the first request used sooner", keys.length === 1 && keys[0] === "sk-sooner", JSON.stringify(keys)],
			["no usage request was made", usageHits(log).length === 0, JSON.stringify(usageHits(log).map((entry) => entry.key))],
		],
	},
	{
		// model_select seeds the shared cache before drawing the footer: the status text
		// must already be there when the set_model command responds, not merely later
		// from the fire-and-forget refresh.
		name: "quota-seed-on-model-select-before-response",
		config: "quota-switch-cache",
		rpc: true,
		before: async () => {
			await seedQuotaCache("later", 10, 2 * 3600_000, "kralt");
			await seedQuotaCache("sooner", 90, 3600_000, "kralt");
		},
		prompts: [{ type: "set_model", provider: "kralt", modelId: "fake-gpt" }],
		plan: QUOTA_SORT_PLAN,
		expect: ({ events, log, trace }) => {
			const responseIndex = events.findIndex((event) => event.type === "response" && event.command === "set_model");
			const statusIndex = events.findIndex((event, index) => index < responseIndex && event.type === "extension_ui_request" && event.method === "setStatus" && event.statusKey === "keyrouter-quota" && typeof event.statusText === "string" && event.statusText.length > 0);
			return [
				["set_model succeeded", responseIndex !== -1],
				["the cached pool made no usage request", usageHitsFor(log, `${QUOTA_USAGE_PATH}/alt`).length === 0, JSON.stringify(usageHits(log).map((entry) => entry.path))],
				["the seed path itself ran (not just the background refresh)", traceHas(trace, "seed kralt from cache"), trace.join(" | ")],
				["the footer was seeded before the set_model response", responseIndex !== -1 && statusIndex !== -1, `response=${responseIndex} statusBefore=${statusIndex}`],
			];
		},
	},
	{
		// Another session is asking RIGHT NOW (a live process holds each entry's claim).
		// This one must not ask as well, and must leave the other's claim alone.
		name: "quota-cache-claim-held-by-another-session-means-no-network",
		config: "quota-sort-quota-first",
		rpc: true,
		before: async () => {
			await claimQuotaEntry("later");
			await claimQuotaEntry("sooner");
		},
		prompts: ["Reply with exactly: PONG", "/keyrouter quota"],
		plan: QUOTA_SORT_PLAN,
		expect: ({ log, trace }) => {
			const claimsKept = ["later", "sooner"].every((entry) => existsSync(quotaCacheFile(entry, ".quota-claim")) && readFileSync(quotaCacheFile(entry, ".quota-claim"), "utf8").trim() === String(process.pid));
			return [
				["no usage request was made while another session held the claims", usageHits(log).length === 0, JSON.stringify(usageHits(log).map((entry) => entry.key))],
				["the pass said why (trace)", traceHas(trace, "another session is probing it"), trace.join(" | ")],
				["the other session's claims were left untouched", claimsKept],
			];
		},
	},
	{
		// What a probe leaves behind for the NEXT session: the numbers, the endpoint's
		// origin, a timestamp — and nothing a credential could be in.
		name: "quota-cache-records-what-a-probe-learned",
		config: "quota-sort-quota-first-no-leases",
		rpc: true,
		bootUsageHits: 2,
		prompts: ["Reply with exactly: PONG"],
		plan: QUOTA_SORT_PLAN,
		expect: () => {
			const read = (entry) => {
				const file = quotaCacheFile(entry, ".quota-cache.json");
				return existsSync(file) ? readFileSync(file, "utf8") : "";
			};
			const texts = { later: read("later"), sooner: read("sooner") };
			const parsed = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
			const sooner = parsed(texts.sooner);
			return [
				["a record exists for each entry the pass read", texts.later !== "" && texts.sooner !== "", JSON.stringify(Object.keys(texts).filter((name) => texts[name] === ""))],
				["it holds the endpoint's origin and the entry's reading", sooner?.v === 1 && sooner?.origin === new URL(BASE).origin && sooner?.snapshot?.source === "endpoint" && sooner?.snapshot?.buckets?.[0]?.usedPct === 90 && typeof sooner?.attemptedAt === "number", texts.sooner],
				["...and no key and no URL path", !/sk-|__quota/.test(texts.later + texts.sooner), texts.sooner],
				["the claims were released", !existsSync(quotaCacheFile("later", ".quota-claim")) && !existsSync(quotaCacheFile("sooner", ".quota-claim"))],
			];
		},
	},
	{
		// PROMOTE-THEN-REFRESH: the entry a strategy was just promoted onto is read (not
		// awaited) so the ordering stops deciding with a number from before the
		// promotion. `round-robin` makes that observable: it walks A -> B at the first
		// turn boundary, and B is never the entry in effect at a probe PASS (the scripted
		// 429 walks the pool on to C before the turn ends), so a usage request carrying
		// B's key can only be the promotion's.
		name: "promoted-entry-is-refreshed",
		config: "quota-promote-refresh",
		rpc: true,
		prompts: ["Reply with exactly: PONG"],
		plan: {
			byKey: { "sk-b": 429 },
			default: "ok",
			text: "PONG",
			usage: { status: 200, body: { used_pct: 10, reset_at: "1h0m0s" } },
		},
		expect: ({ log, trace }) => {
			const promoted = usageHitsForEntry(log, "sk-b");
			const chats = chatHits(log);
			return [
				[
					"the pool advanced A -> B at the turn boundary",
					traceHas(trace, "advance krtest A -> B"),
					trace.filter((line) => line.startsWith("advance")).join(" | "),
				],
				[
					"B served the request (the promotion took effect)",
					chats[0]?.key === "sk-b",
					JSON.stringify(chats.map((entry) => entry.key)),
				],
				[
					"the promoted entry got a quota read of its own (once)",
					promoted.length === 1 && promoted[0].status === 200,
					JSON.stringify(usageHits(log).map((entry) => `${entry.key}:${entry.status}`)),
				],
			];
		},
	},
	{
		// WIRING (fast path): a pool with NO quota block must cost zero — no usage
		// request, no probe trace. The plan returns rate-limit headers precisely so a
		// stray header-reading path would have something to misread.
		name: "no-quota-block-means-zero-usage-requests",
		config: "abc",
		plan: {
			default: { status: 200, headers: { "x-ratelimit-remaining-requests": "0" } },
			text: "PONG",
		},
		expect: ({ keys, log, trace, pi }) => {
			const usage = usageHits(log);
			return [
				["pi printed PONG", /PONG/.test(pi.stdout)],
				["exactly one chat request", keys.length === 1],
				["ZERO usage requests", usage.length === 0, `usage=${usage.length}`],
				["no quota probe was attempted", !trace.some((line) => line.startsWith("quota ")), trace.join(" | ")],
			];
		},
	},
	{
		// The router's first turn has no physical-provider history yet, so it runs
		// unmanaged. The response names krtest; turn 2's boundary can then advance
		// krtest's pool. A single erroneous advance on turn 1 would use sk-b first.
		name: "router-model-first-turn-unmanaged-then-advances",
		config: "strategy-active-only",
		rpc: true,
		router: true,
		prompts: ["Reply with exactly: PONG", "Reply with exactly: PONG"],
		plan: { default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi finished both prompts", pi.code === 0],
			["turn 1 used krtest's first key", keys[0] === "sk-a", JSON.stringify(keys)],
			["turn 2 advanced krtest A -> B and used B", keys[1] === "sk-b" && traceHas(trace, "advance krtest A -> B"), trace.join(" | ")],
			["exactly one krtest advance total", trace.filter((line) => line.startsWith("advance krtest")).length === 1, trace.join(" | ")],
			["the inactive kralt pool did not advance", !traceHas(trace, "advance kralt")],
		],
	},
	{
		// Switching from the router model (which used krtest) to a direct kralt
		// model must never make krtest advance: the selected model's own provider wins.
		name: "router-model-switch-does-not-borrow-pool",
		config: "strategy-active-only",
		rpc: true,
		router: true,
		prompts: [
			"Reply with exactly: PONG",
			{ type: "set_model", provider: "kralt", modelId: "fake-gpt" },
			"Reply with exactly: PONG",
		],
		plan: { default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi finished", pi.code === 0],
			["the router's first request used krtest A", keys[0] === "sk-a", JSON.stringify(keys)],
			["after the switch kralt advanced X -> Y and used Y", keys[1] === "sk-alt-y" && traceHas(trace, "advance kralt X -> Y"), trace.join(" | ")],
			["the router's krtest mapping did not advance krtest", !traceHas(trace, "advance krtest"), trace.join(" | ")],
			["exactly two chat requests", keys.length === 2, JSON.stringify(keys)],
		],
	},
	{
		// Physical-provider history is per selected model key: auto's krtest mapping
		// survives a detour through auto-alt (kralt), and each router's first turn is
		// still unmanaged. A single global slot would lose auto's mapping.
		name: "router-model-keeps-each-model-mapping",
		config: "strategy-active-only",
		rpc: true,
		router: true,
		prompts: [
			"Reply with exactly: PONG",
			{ type: "set_model", provider: "krvirtual", modelId: "auto-alt" },
			"Reply with exactly: PONG",
			"Reply with exactly: PONG",
			{ type: "set_model", provider: "krvirtual", modelId: "auto" },
			"Reply with exactly: PONG",
		],
		plan: { default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi finished", pi.code === 0],
			["each model resolved to its own pool and preserved its history", JSON.stringify(keys) === JSON.stringify(["sk-a", "sk-alt-x", "sk-alt-y", "sk-b"]), JSON.stringify(keys)],
			["kralt advanced once after auto-alt's first response", traceHas(trace, "advance kralt X -> Y"), trace.join(" | ")],
			["auto's preserved mapping advanced krtest when switched back", traceHas(trace, "advance krtest A -> B"), trace.join(" | ")],
		],
	},
	{
		// A router spanning two managed pools alternates krtest -> kralt. kralt's
		// response headers must not be filed under krtest or mark krtest's key ok.
		name: "router-two-pools-no-cross-attribution",
		config: "router-two-pools",
		rpc: true,
		router: true,
		routerModel: "two-pool",
		prompts: ["Reply with exactly: PONG", "Reply with exactly: PONG", "/keyrouter quota krtest"],
		plan: {
			byKey: {
				"sk-a": { status: 200, headers: { "x-ratelimit-remaining-requests": "9", "x-ratelimit-reset-requests": "6m0s" } },
				"sk-alt-x": { status: 200, headers: { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "6m0s" } },
			},
			default: { status: 200, headers: { "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "6m0s" } },
			text: "PONG",
		},
		expect: ({ events, keys, trace, log, pi }) => {
			const table = lastNotify(events, "keyrouter: quota");
			return [
				["pi finished", pi.code === 0],
				["the router alternated krtest -> kralt", JSON.stringify(keys) === JSON.stringify(["sk-a", "sk-alt-x"]), JSON.stringify(keys)],
				["krtest's table has no reading from either response", /no reading yet/.test(table) && !/remaining 0/.test(table), table],
				["kralt's response did not clear or mark krtest's key ok", !traceHas(trace, "success krtest key=A") && !traceHas(trace, "success krtest"), trace.join(" | ")],
				["ZERO usage requests (the source is headers only)", usageHits(log).length === 0, JSON.stringify(usageHits(log).map((entry) => entry.key))],
			];
		},
	},
	{
		// A keys pool that ran out keeps its index but clears the override. Re-pinning
		// that same entry must reinstall it, so the next prompt uses sk-a again instead
		// of silently staying on pi's baseline key.
		name: "account-repin-after-exhaustion-reinstalls-key",
		config: "single",
		rpc: true,
		prompts: ["Reply with exactly: PONG", "/keyrouter account krtest A", "Reply with exactly: PONG"],
		plan: { sequence: [429], default: "ok", text: "PONG" },
		expect: ({ keys, trace, pi }) => [
			["pi finished", pi.code === 0],
			["first request used the pool key", keys[0] === "sk-a", JSON.stringify(keys)],
			["exhaustion handed pi's baseline key back", keys.slice(1, -1).some((key) => key === BASELINE_KEY), JSON.stringify(keys)],
			["after re-pin the last request used sk-a again", keys[keys.length - 1] === "sk-a", JSON.stringify(keys)],
			["re-pin went through the install path", traceHas(trace, "manual krtest A -> A"), trace.join(" | ")],
			["no 'already using' pin line", !traceHas(trace, "pin krtest A"), trace.join(" | ")],
		],
	},
	...oauthCases,
	];

function orderedBefore(trace, earlier, later) {
	const a = trace.findIndex((line) => line.includes(earlier));
	const b = trace.findIndex((line) => line.includes(later));
	return a !== -1 && b !== -1 && a < b;
}

/**
 * True when the final `rotate` line comes after the final `continue` line: the
 * last rotation was suppressed (cooled key) so it never bought another request.
 */
function lastRotateAfterLastContinue(trace) {
	const lines = trace.join("\n").split("\n");
	let lastRotate = -1;
	let lastContinue = -1;
	lines.forEach((line, i) => {
		if (line.startsWith("rotate")) lastRotate = i;
		if (line.startsWith("continue")) lastContinue = i;
	});
	return lastRotate !== -1 && lastRotate > lastContinue;
}

// ---------------------------------------------------------------------------
// fixture
// ---------------------------------------------------------------------------
async function prepareFixture() {
	mkdirSync(AGENT_DIR, { recursive: true });
	mkdirSync(PI_HOME, { recursive: true });
	// The credential leases live in the agent dir's extensions folder, so they
	// land here. Start from an empty directory: a claim left by a previous run
	// belongs to a process that no longer exists and would only be stale noise.
	rmSync(join(AGENT_DIR, "extensions", ".pi-keyrouter-leases"), { recursive: true, force: true });
	const modelsPath = join(AGENT_DIR, "models.json");
	const fixture = {
		providers: {
			krtest: {
				name: "KR Test (fake-openai-server)",
				baseUrl: `${BASE}/v1`,
				api: "openai-completions",
				apiKey: BASELINE_KEY,
				models: [
					{
						id: "fake-gpt",
						name: "Fake GPT",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 1024,
					},
				],
			},
			// A SECOND registered provider, so a config can hold a pool for a provider
			// that is not the one in effect — which is what makes "the pool of a provider
			// that is not current is not probed" assertable at all (an unregistered name
			// is dropped by keyrouter before any probing could be considered).
			kralt: {
				name: "KR Alt (fake-openai-server)",
				baseUrl: `${BASE}/v1`,
				api: "openai-completions",
				apiKey: BASELINE_KEY,
				models: [
					{
						id: "fake-gpt",
						name: "Fake GPT (alt)",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 128000,
						maxTokens: 1024,
					},
				],
			},
		},
	};
	writeFileSync(modelsPath, JSON.stringify(fixture, null, 2) + "\n", "utf8");
	// Isolated settings: no enabledModels patterns, deterministic trust, short
	// retry backoff so failing cases don't sit in sleep() for a minute.
	writeFileSync(
		join(AGENT_DIR, "settings.json"),
		JSON.stringify({ defaultProjectTrust: "never", retry: { enabled: true, maxRetries: 3, baseDelayMs: 150, maxAgentDelayMs: 1000 } }, null, 2) + "\n",
		"utf8",
	);
	return modelsPath;
}

function writeConfig(name) {
	writeFileSync(KEYROUTER_CONFIG, JSON.stringify(CONFIGS[name], null, 2) + "\n", "utf8");
}

// ---------------------------------------------------------------------------
// driver
// ---------------------------------------------------------------------------
async function main() {
	mkdirSync(ARTIFACTS, { recursive: true });
	if (existsSync(TRACE)) rmSync(TRACE);
	const modelsPath = await prepareFixture();
	// Record the user's REAL credentials before anything runs. Every case must
	// stay inside the fixture agent dir, so this digest must be unchanged at the
	// end — a release blocker if it is not.
	const realAuthBefore = fileDigest(REAL_AUTH_JSON);



	if (!(await probePi())) {
		console.error(`cannot run pi --version (PI_CMD=${PI_CMD}, PI_CLI_JS=${PI_CLI_JS ?? "(none)"}) — set PI_BIN or PI_CLI_JS`);
		process.exit(1);
	}
	startServer();
	if (!(await waitForHealth())) {
		console.error(`fake server never answered on ${BASE}`);
		serverProc?.kill();
		process.exit(1);
	}
	console.log(`extension      ${EXTENSION_ENTRY}`);
	console.log(`fake server    ${BASE}`);
	console.log(`pi agent dir   ${AGENT_DIR}`);
	console.log(`keyrouter cfg  ${KEYROUTER_CONFIG}\n`);

	const selected = filters.length ? cases.filter((c) => filters.some((f) => c.name.includes(f))) : cases;
	if (selected.length === 0) {
		console.error(`no case matches ${filters.join(", ")}`);
		serverProc?.kill();
		process.exit(1);
	}

	const results = [];
	for (const c of selected) {
		writeConfig(c.config);
		// The credential leases live in the agent dir's extensions folder, so they
		// land in the fixture. Every case starts without any: a claim left by the
		// previous run belongs to a process that no longer exists.
		rmSync(join(AGENT_DIR, "extensions", ".pi-keyrouter-leases"), { recursive: true, force: true });
		if (c.before) await c.before();
		if (existsSync(TRACE)) rmSync(TRACE);
		await admin("/__admin/reset");
		await admin("/__admin/plan", c.plan);

		const t0 = Date.now();
		// auth.json is pi's stored-credential file for the isolated agent dir.
		// Set it only for cases that need one so it cannot leak into the next.
		const authPath = join(AGENT_DIR, "auth.json");
		if (c.auth) writeFileSync(authPath, JSON.stringify(c.auth, null, 2) + "\n", "utf8");
		else if (existsSync(authPath)) rmSync(authPath);

		// OAuth cases load the fixture provider that registers `kroauth`, and the
		// fixture's refresh hook writes here. Removed per case so a leftover log
		// cannot make a later case look refreshed.
		if (existsSync(OAUTH_LOG)) rmSync(OAUTH_LOG);
		const pi = c.rpc
			? await runPiRpc(c.prompts ?? ["Reply with exactly: PONG"], c.env ?? {}, {
					// A case-level option; the driver polls the server log for it.
					bootUsageHits: c.bootUsageHits,
					...(c.afterBoot ? { afterBoot: c.afterBoot } : {}),
					...(c.oauth ? OAUTH_RUN_OPTS(c) : {}),
					...(c.router ? ROUTER_RUN_OPTS(c) : {}),
				})
			: await runPi(c.env ?? {}, c.oauth ? OAUTH_RUN_OPTS(c) : undefined);
		const log = await serverRequestLog();
		const trace = readTrace();
		const ctx = {
			log,
			trace,
			keys: keysOf(log),
			statuses: statusesOf(log),
			pi,
			events: pi.events ?? [],
			oauthLog: readOauthLog(),
			// Read back AFTER the run so a case can assert on what keyrouter left
			// behind — e.g. that a sibling provider entry survived its writes, or that a
			// refreshed credential was persisted back into the pool config.
			authAfter: readAuthJson(),
			configAfter: readKeyrouterConfig(),
		};

		const problems = [];
		let checks = [];
		try {
			checks = c.expect(ctx);
		} catch (error) {
			problems.push(`expect() threw: ${error.message}`);
		}
		for (const [label, pass] of checks) if (!pass) problems.push(label);

		const secs = ((Date.now() - t0) / 1000).toFixed(1);
		results.push({ ...c, ok: problems.length === 0, problems, ctx, secs });
		if (problems.length === 0) {
			console.log(`PASS  ${c.name}  (${secs}s)`);
			if (verbose) dump(ctx);
		} else {
			console.log(`FAIL  ${c.name}  (${secs}s)`);
			for (const p of problems) console.log(`        x ${p}`);
			dump(ctx);
		}
	}

	writeFileSync(SERVER_LOG, serverOut, "utf8");
	if (keepOpen) console.log(`\nserver left on ${BASE} (pid ${serverProc?.pid}) — server log: ${SERVER_LOG}`);
	else serverProc?.kill();

	// The real user credentials must be untouched. Every case runs against the
	// fixture agent dir, so any difference here means a bug could have logged the
	// user out or overwritten a live credential.
	const realAuthAfter = fileDigest(REAL_AUTH_JSON);
	const realAuthIntact = realAuthBefore === realAuthAfter;
	console.log(`\nreal auth.json ${REAL_AUTH_JSON}`);
	console.log(`  sha256 before ${realAuthBefore}`);
	console.log(`  sha256 after  ${realAuthAfter}`);
	console.log(`  ${realAuthIntact ? "unchanged" : "CHANGED — THE SUITE TOUCHED REAL CREDENTIALS"}`);

	const failed = results.filter((r) => !r.ok);
	console.log(`\n${results.length - failed.length}/${results.length} passed`);
	if (failed.length) console.log(`failed: ${failed.map((f) => f.name).join(", ")}`);
	if (!realAuthIntact) console.log("RELEASE BLOCKER: real auth.json was modified by the suite");
	process.exit(failed.length || !realAuthIntact ? 1 : 0);
}

function dump(ctx) {
	console.log(`        keys=${JSON.stringify(ctx.keys)}`);
	console.log(`        status=${JSON.stringify(ctx.statuses)}`);
	console.log(`        trace=${JSON.stringify(ctx.trace)}`);
	if (verbose || ctx.pi.code !== 0) {
		console.log(`        pi.code=${ctx.pi.code} timedOut=${ctx.pi.timedOut}`);
		console.log(`        pi.out=${JSON.stringify(ctx.pi.stdout.slice(0, 200))}`);
		console.log(`        pi.err=${JSON.stringify(ctx.pi.stderr.slice(0, 400))}`);
	}
}

async function probePi() {
	return new Promise((done) => {
		const child = spawn(PI_CMD, [...PI_PREFIX, "--version"], { stdio: "ignore", windowsHide: true });
		child.on("error", () => done(false));
		child.on("close", (code) => done(code === 0));
	});
}

main().catch((error) => {
	serverProc?.kill();
	console.error(error);
	process.exit(1);
});
