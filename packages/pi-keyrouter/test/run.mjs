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

/** An OAuth account pool for `kroauth`, the OAuth-only fixture provider. */
const ACCOUNTS = (accounts, extra = {}) => ({
	providers: [{ name: "kroauth", accounts, ...extra }],
	maxRetries: 3,
	cooldownMs: 60_000,
	overloadedCooldownMs: 30_000,
});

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
	// An endpoint-only quota whose usage URL fails. `scope: "all"` makes every
	// turn_end sweep the whole pool, so a throttle that is not working is loud.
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
					endpoint: { url: `${BASE}/__quota/usage`, scope: "all", ttlMs: 60_000, authFrom: "key" },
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
					endpoint: { url: `${BASE}/__quota/usage`, scope: "active", ttlMs: 60_000, authFrom: "key" },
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
			for (const prompt of prompts) {
				const before = events.length;
				send({ id: `p${before}`, type: "prompt", message: prompt });
				await waitPrompt(before);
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
const usageHits = (log) => log.filter((entry) => entry.path === QUOTA_USAGE_PATH);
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
		// FAILED probe stores no snapshot) this case sees one sweep per turn —
		// 3 entries x (1 boot + N turns) hits. The attempt-time gate makes it 3, one
		// per entry for the whole session. Three 401s drive three turns so the test
		// has turns to grow with.
		name: "quota-endpoint-failure-is-throttled-not-per-turn",
		config: "quota-endpoint-down",
		rpc: true,
		// Wait for the forced session_start sweep (3 entries) before prompting.
		bootUsageHits: 3,
		prompts: ["Reply with exactly: PONG"],
		plan: { default: { status: 401 }, text: "PONG", usage: { status: 500 } },
		expect: ({ events, log, trace }) => {
			const usage = usageHits(log);
			const turns = events.filter((event) => event.type === "turn_end").length;
			const failures = trace.filter((line) => line.startsWith("quota ") && line.includes("HTTP 500")).length;
			return [
				["the pool walked to another key on the 401s", trace.some((line) => line.startsWith("continue "))],
				["several turns ran in ONE process", turns >= 3, `turns=${turns}`],
				[
					"exactly one usage hit per entry, for the whole session",
					usage.length === 3,
					`usage=${usage.length} turns=${turns}`,
				],
				[
					"...NOT one sweep per turn (the old gate made this grow with turns)",
					usage.length < 3 * (turns + 1),
					`usage=${usage.length} turns=${turns}`,
				],
				["each attempt's failure is reported once", failures === 3, `reported=${failures}`],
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
					...(c.oauth ? OAUTH_RUN_OPTS(c) : {}),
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
