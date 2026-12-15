// =============================================================================
// quota-probe.ts — the ONLY networking in the quota feature
// =============================================================================
//
// Everything here is lazy by construction. The module is imported with a
// dynamic `import()` and only from `probeEngine`, which is itself reached only
// when some pool in the config declares `quota` AND asks for the "endpoint"
// source — so a config whose pools only read response headers (or declare no
// quota at all) never evaluates this file and never allocates a fetch closure.
// Module evaluation is per-process, so one endpoint pool is what pulls this file
// in for the whole config, and it stays loaded for the rest of the session.
//
// Rules this file exists to enforce, in one place:
//
//   - ONE request per (provider, entry) at a time. A turn boundary can arrive
//     while a previous probe is still running; single-flight means the second
//     call joins the first instead of doubling the load.
//   - NEVER on the request path. Callers fire-and-forget: a probe result only
//     influences the NEXT decision. Nothing awaits this from a hook that pi is
//     waiting on.
//   - Every attempt is bounded twice: the transport is aborted at the configured
//     timeout, and the await is raced against that bound plus a small grace, so a
//     fetch that ignores its signal cannot hold a slot forever either.
//   - Failures are inert: a probe that throws keeps the previous snapshot and
//     reports why, so a broken endpoint degrades to the old (reactive) behavior
//     rather than clearing state.
//
// No timers at rest: freshness is decided by comparing `fetchedAt` against the
// TTL at the moments pi already gives us (`turn_end`, `session_start`,
// `model_select`). The only timers in this file belong to an in-progress probe —
// an attempt's own bounds, plus the sleep between attempts of a pool that opted
// into `endpoint.onerror` — and every one is finished or cleared before the probe
// returns. That is what keeps an idle pi session at zero cost.

import {
	EXHAUSTION_CAP_MS,
	endpointTimeout,
	endpointTtl,
	interpolate,
	isSnapshotFresh,
	parseRetryAfterMs,
	readSnapshotFromBody,
	retryPolicy,
	type RetryStep,
} from "./quota.ts";

// Defined in the pure engine (index.ts needs them before this module loads) and
// re-exported so everything that imports them from here keeps working.
export { endpointTimeout, endpointTtl, interpolate };
import type {
	OAuthCredential,
	PoolKind,
	QuotaConfig,
	QuotaInterpolation,
	QuotaProbeResult,
	QuotaSnapshot,
} from "./types.ts";

/** Minimal fetch shape, so tests can inject a fake without a server. */
export type FetchLike = (
	url: string,
	init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{
	ok: boolean;
	status: number;
	/** Absent on a transport that does not expose headers (tests); real fetch has them. */
	headers?: { get(name: string): string | null };
	json(): Promise<unknown>;
	text(): Promise<string>;
}>;

/** One pool entry, reduced to what a probe needs. */
export interface ProbeEntry {
	name: string;
	/** API-key pools: the key. OAuth pools: "". */
	value: string;
	credential?: OAuthCredential | undefined;
}

/** Everything one probe attempt needs. */
export interface ProbeContext {
	providerId: string;
	poolKind: PoolKind;
	entry: ProbeEntry;
	cfg: QuotaConfig;
}

/**
 * The credential a probe should send, or `undefined` for none.
 *
 * Default source follows the pool kind: an API-key pool has nothing but its key,
 * an OAuth pool has nothing but its access token. Trying the wrong one is a
 * guaranteed 401, so the default is derived rather than guessed per provider.
 *
 * An empty or whitespace-only credential is MISSING, never sent blank: a set-but-
 * empty `authEnv` variable would otherwise go out as `Authorization: Bearer `, a
 * guaranteed 401 that reads as a provider fault instead of a config mistake.
 * `buildRequest` refuses the request in that case, which is what the caller
 * reports as "quota endpoint is not usable (missing url or credential)".
 */
export function resolveCredential(
	cfg: QuotaConfig,
	poolKind: PoolKind,
	entry: ProbeEntry,
	env: Record<string, string | undefined>,
): string | undefined {
	const from = cfg.endpoint?.authFrom ?? (poolKind === "oauth" ? "oauth" : "key");
	if (from === "none") return undefined;
	let candidate: string | undefined;
	if (from === "env") {
		candidate = cfg.endpoint?.authEnv ? env[cfg.endpoint.authEnv] : undefined;
	} else if (from === "oauth") {
		const access = entry.credential?.access;
		candidate = typeof access === "string" ? access : undefined;
	} else {
		candidate = entry.value;
	}
	return candidate !== undefined && candidate.trim().length > 0 ? candidate : undefined;
}

/**
 * Build the request for one probe.
 *
 * Returns `undefined` when the config cannot produce a usable request (missing
 * URL, or a credential the pool cannot supply), so the caller reports a config
 * problem instead of sending an anonymous call that would 401 and look like a
 * provider failure.
 */
export function buildRequest(
	ctx: ProbeContext,
	env: Record<string, string | undefined>,
): { url: string; init: { method: string; headers: Record<string, string>; body?: string } } | undefined {
	const endpoint = ctx.cfg.endpoint;
	if (!endpoint?.url) return undefined;
	const credential = resolveCredential(ctx.cfg, ctx.poolKind, ctx.entry, env);
	// `authFrom: "none"` is the only config that may probe without one; for every
	// other value a missing credential means the pool cannot supply what the
	// config asked for, so the request is refused instead of sent anonymous — an
	// anonymous call comes back a 401 and reads as a provider failure.
	if (credential === undefined && endpoint.authFrom !== "none") return undefined;

	const scope: QuotaInterpolation = {
		key: ctx.entry.value,
		credential: ctx.entry.credential as Record<string, unknown> | undefined,
		env,
	};
	const headers: Record<string, string> = {};
	for (const [name, value] of Object.entries(endpoint.headers ?? {})) {
		headers[name] = interpolate(value, scope);
	}
	if (credential !== undefined) {
		headers[endpoint.authHeader ?? "Authorization"] =
			`${endpoint.authPrefix ?? "Bearer "}${credential}`;
	}
	const method = endpoint.method ?? "GET";
	let body: string | undefined;
	if (method === "POST" && endpoint.body !== undefined) {
		body = JSON.stringify(interpolateDeep(endpoint.body, scope));
		if (!("Content-Type" in headers)) headers["Content-Type"] = "application/json";
	}
	const url = interpolate(endpoint.url, scope);
	return { url, init: { method, headers, ...(body !== undefined ? { body } : {}) } };
}

/** `interpolate` over a JSON document's strings. Non-strings pass through. */
export function interpolateDeep(value: unknown, ctx: QuotaInterpolation): unknown {
	if (typeof value === "string") return interpolate(value, ctx);
	if (Array.isArray(value)) return value.map((element) => interpolateDeep(element, ctx));
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
			out[key] = interpolateDeep(inner, ctx);
		}
		return out;
	}
	return value;
}

/**
 * How long past the abort the await waits for the transport to reject before the
 * attempt is declared timed out. Only a fetch that ignores its signal needs this,
 * but the caller cannot be the one that bets on that.
 */
const TIMEOUT_GRACE_MS = 250;

/**
 * How many recent results are remembered. Diagnostics and the failure throttle
 * only ever ask about the entries a pool is using now, while a long session can
 * name far more than that, so the map is capped and pruned on insert.
 */
const LAST_RESULT_CAP = 64;

/**
 * Per-process probe bookkeeping: in-flight requests and the last result.
 *
 * Kept as a class so tests can build one with a fake `fetchImpl` and no globals.
 * One instance per extension activation in `index.ts`.
 */
export class QuotaProbes {
	#fetch: FetchLike;
	#env: Record<string, string | undefined>;
	#inFlight = new Map<string, Promise<QuotaProbeResult>>();
	#last = new Map<string, QuotaProbeResult>();
	/**
	 * Per provider: the instant until which the provider itself said to stop asking
	 * (a 429 that stated a delay). Pool-wide on purpose — the limits behind a 429 are
	 * usually per address or per account bucket, not per key — and never invented:
	 * a 429 that states no delay sets nothing.
	 */
	#cooldown = new Map<string, number>();

	constructor(options: { fetchImpl?: FetchLike; env?: Record<string, string | undefined> } = {}) {
		this.#fetch = options.fetchImpl ?? ((url, init) => fetch(url, init) as never);
		this.#env = options.env ?? process.env;
	}

	/**
	 * Whether an entry needs a probe now.
	 *
	 * In order: an in-flight request is never duplicated; a TTL of 0 means
	 * "always"; the last ATTEMPT — success or failure alike — throttles the next
	 * one by that same TTL, so a broken endpoint is retried on the TTL instead of
	 * turning into one request per turn; and a fresh snapshot FROM THE ENDPOINT
	 * has the last word.
	 *
	 * The snapshot clause is deliberately source-filtered. It answers a different
	 * question than the throttle above — "do we already have a reading?" rather
	 * than "has this endpoint been asked recently?" — and one entry carries
	 * readings from BOTH sources. A header-sourced snapshot stays fresh for as long
	 * as the pool keeps answering (headers arrive on every response), so letting it
	 * veto the probe would mean a `from: ["headers", "endpoint"]` pool never asks
	 * the endpoint at all.
	 */
	shouldProbe(
		providerId: string,
		entryName: string,
		cfg: QuotaConfig,
		snapshot: QuotaSnapshot | undefined,
		now: number,
	): boolean {
		const key = probeKey(providerId, entryName);
		if (this.#inFlight.has(key)) return false;
		// A delay the provider stated binds before any TTL does, including TTL 0.
		if (this.cooldownBlocks(providerId, cfg, now) > 0) return false;
		const ttl = endpointTtl(cfg);
		if (ttl <= 0) return true;
		const last = this.#last.get(key);
		if (last && now - last.at < ttl) return false;
		// Only a reading this probe would actually replace counts: a header-sourced
		// snapshot is a different source answering a different question.
		if (snapshot?.source !== "endpoint") return true;
		return !isSnapshotFresh(snapshot, ttl, now);
	}

	/**
	 * Milliseconds left of a provider-stated delay that should stop a probe, or 0.
	 *
	 * A pool whose policy has a "wait" step is exempt: it sleeps the delay out inside
	 * the probe, so stopping it here would only deny it the chance. Everyone else
	 * stops, and a FORCED pass (which skips `shouldProbe`) still gets this answer
	 * from `probe` itself, as an error instead of a request.
	 */
	cooldownBlocks(providerId: string, cfg: QuotaConfig, now: number): number {
		const remaining = (this.#cooldown.get(providerId) ?? 0) - now;
		if (remaining <= 0) return 0;
		return retryPolicy(cfg)?.steps.some((step) => step.kind === "wait") ? 0 : remaining;
	}

	/** The instant (epoch ms) until which the provider said to stop asking, or 0. */
	cooldownUntil(providerId: string): number {
		return this.#cooldown.get(providerId) ?? 0;
	}

	/**
	 * Adopt a pause another SESSION saw (read from the shared cache), so this one
	 * does not walk into the same 429. A pause already over is ignored, and one
	 * further out than `EXHAUSTION_CAP_MS` is capped — the file is trusted no more
	 * than a response header is.
	 */
	seedCooldown(providerId: string, until: number): void {
		const ms = until - Date.now();
		if (Number.isFinite(ms) && ms > 0) this.#coolDown(providerId, Math.min(ms, EXHAUSTION_CAP_MS));
	}

	/** Whether a probe for this entry is currently running. */
	isInFlight(providerId: string, entryName: string): boolean {
		return this.#inFlight.has(probeKey(providerId, entryName));
	}

	/** The previous result for an entry, for diagnostics. */
	lastResult(providerId: string, entryName: string): QuotaProbeResult | undefined {
		return this.#last.get(probeKey(providerId, entryName));
	}

	/**
	 * Run one probe, joining an identical in-flight one.
	 *
	 * Not `async` on purpose: a joining caller must receive the SAME promise the
	 * first caller got, not a fresh wrapper around it. The declared type is
	 * unchanged. Never throws: every failure is folded into `{ error }`.
	 */
	probe(ctx: ProbeContext, now: number): Promise<QuotaProbeResult> {
		const key = probeKey(ctx.providerId, ctx.entry.name);
		const existing = this.#inFlight.get(key);
		if (existing) return existing;

		// The stored promise IS what a joining caller receives, so a burst of turns
		// shares one request and one result. `finally` releases the slot even if a
		// future edit lets an exception escape `#run`: a key stuck in flight would
		// silently disable that entry's probes for the rest of the session.
		const run = this.#run(ctx, now)
			.then((result) => {
				this.#remember(key, result);
				return result;
			})
			.finally(() => {
				this.#inFlight.delete(key);
			});
		this.#inFlight.set(key, run);
		return run;
	}

	/** Store a result, keeping the map at the `LAST_RESULT_CAP` newest keys. */
	#remember(key: string, result: QuotaProbeResult): void {
		// Re-inserting moves the key to the newest end of the map's insertion order,
		// which is what makes the pruning below evict the stalest entry.
		this.#last.delete(key);
		this.#last.set(key, result);
		while (this.#last.size > LAST_RESULT_CAP) {
			const oldest = this.#last.keys().next().value;
			if (oldest === undefined) break;
			this.#last.delete(oldest);
		}
	}

	/**
	 * One probe: the first attempt, then the retries the pool's policy allows.
	 *
	 * Attempt 0 is always a plain request; `onerror` governs only what follows a
	 * RETRYABLE failure (429, or a transport error / timeout). Anything else is
	 * final. Without an `onerror` block the loop never engages and this is one
	 * attempt, as it always was.
	 */
	async #run(ctx: ProbeContext, now: number): Promise<QuotaProbeResult> {
		const endpoint = ctx.cfg.endpoint;
		if (endpoint && (endpoint.method ?? "GET") === "GET" && endpoint.body !== undefined) {
			// Flattened into the result instead of dropped: silently ignoring the body
			// would send a request the user never wrote, and the diagnostics line
			// should name the mistake rather than the 401 it causes.
			return { error: "quota endpoint sends no body on GET; use POST", at: now };
		}
		let request: ReturnType<typeof buildRequest>;
		try {
			request = buildRequest(ctx, this.#env);
		} catch (error) {
			return { error: errorText(error), at: now };
		}
		if (!request) {
			return { error: "quota endpoint is not usable (missing url or credential)", at: now };
		}
		// The provider said to stop: answer from memory. This is what a forced pass
		// (which skips `shouldProbe`) gets instead of a request that would only be
		// refused again.
		const blocked = this.cooldownBlocks(ctx.providerId, ctx.cfg, Date.now());
		if (blocked > 0) return { error: rateLimitedText(blocked), at: now };

		const policy = retryPolicy(ctx.cfg);
		let waited = 0;
		let retries = 0;
		let outcome: QuotaProbeResult | Retryable = await this.#attempt(ctx, request, now);
		while (isRetryable(outcome) && policy && retries < policy.maxRetries) {
			const step = policy.steps[retries % policy.steps.length];
			if (!step) break;
			if (step.kind === "wait") {
				const ms = waitFor(step, outcome, retries, policy.maxWaitMs - waited);
				if (ms === undefined) break;
				waited += ms;
				if (ms > 0) await sleep(ms);
			}
			retries += 1;
			outcome = await this.#attempt(ctx, request, now);
		}
		return isRetryable(outcome) ? { error: outcome.error, at: now } : outcome;
	}

	/**
	 * One request, bounded twice, classified as final or retryable.
	 *
	 * Both bounds are cleared on every path in `finally`, so neither outlives the
	 * attempt. The abort tears a real socket down; the guard is what makes the bound
	 * definitive, because an injected or broken transport may ignore the signal and
	 * the caller must still not hang. It bounds the body read too.
	 */
	async #attempt(
		ctx: ProbeContext,
		request: NonNullable<ReturnType<typeof buildRequest>>,
		now: number,
	): Promise<QuotaProbeResult | Retryable> {
		let abortTimer: ReturnType<typeof setTimeout> | undefined;
		let guardTimer: ReturnType<typeof setTimeout> | undefined;
		// Declared outside the `try` so the `catch` can ask it whether the failure it
		// is looking at is our own abort.
		const controller = new AbortController();
		let bodyText = "";
		try {
			const timeoutMs = endpointTimeout(ctx.cfg);
			abortTimer = setTimeout(() => controller.abort(), timeoutMs);
			const guard = new Promise<never>((_resolve, reject) => {
				guardTimer = setTimeout(() => reject(new Error("timed out")), timeoutMs + TIMEOUT_GRACE_MS);
			});
			const response = await Promise.race([
				this.#fetch(request.url, { ...request.init, signal: controller.signal }),
				guard,
			]);
			if (response.status === 429) {
				// The delay is often only in the body, so it is read; failing to read it
				// costs the delay, never the classification.
				let text: string | undefined;
				try {
					text = await Promise.race([response.text(), guard]);
				} catch {
					text = undefined;
				}
				const retryAfterMs = parseRetryAfterMs(
					response.headers?.get("retry-after") ?? undefined,
					text,
					Date.now(),
				);
				if (retryAfterMs !== undefined) this.#coolDown(ctx.providerId, retryAfterMs);
				return {
					retry: true,
					error: rateLimitedText(retryAfterMs),
					...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
				};
			}
			if (!response.ok) {
				return { error: `HTTP ${response.status}`, at: now };
			}
			bodyText = await Promise.race([response.text(), guard]);
		} catch (error) {
			// An abort here is ours by construction (nothing else holds the controller),
			// so a transport's own abort wording is normalized to the same phrase.
			return { retry: true, error: controller.signal.aborted ? "timed out" : errorText(error) };
		} finally {
			clearTimeout(abortTimer);
			clearTimeout(guardTimer);
		}
		// From here on nothing is retryable: the provider answered, and what it said
		// is not going to change by asking again.
		let body: unknown;
		try {
			body = JSON.parse(bodyText);
		} catch {
			// A 200 that is not JSON is an HTML error page or a proxy interstitial.
			// The parser's own text ("Unexpected token <") tells the user nothing.
			return { error: "response was not JSON", at: now };
		}
		try {
			const snapshot = readSnapshotFromBody(ctx.cfg, body, now);
			if (!snapshot) return { error: "endpoint returned no recognisable quota fields", at: now };
			return { snapshot, at: now };
		} catch (error) {
			return { error: errorText(error), at: now };
		}
	}

	/** Remember a provider-stated delay; a longer one is never shortened by a later one. */
	#coolDown(providerId: string, ms: number): void {
		const until = Date.now() + ms;
		if (until > (this.#cooldown.get(providerId) ?? 0)) this.#cooldown.set(providerId, until);
	}

	/**
	 * Drop cached results on CONFIG RELOAD, so a reconfigured pool does not report
	 * the previous config's probe errors. Session end has no use for it: the whole
	 * `QuotaProbes` instance goes away with the extension.
	 *
	 * In-flight requests are deliberately NOT cancelled: they clean up after
	 * themselves (their timers are cleared and their single-flight slot released in
	 * `finally`), and cancelling them would strand every joiner with a promise that
	 * never settles. Their result is simply discarded — the refresh that is awaiting
	 * it holds key state from the runtimes that were just dropped, so nothing live
	 * is updated. At worst this call's cleared entry is remembered again, which only
	 * means the next probe of that entry waits out the throttle like any other.
	 */
	clear(): void {
		this.#last.clear();
		// The delay belongs to the config being replaced too (it may point elsewhere).
		this.#cooldown.clear();
	}
}

/** A failed attempt worth another try: a 429, or a transport error / timeout. */
interface Retryable {
	retry: true;
	error: string;
	/** What the provider said to wait, when it said. */
	retryAfterMs?: number;
}

function isRetryable(outcome: QuotaProbeResult | Retryable): outcome is Retryable {
	return "retry" in outcome;
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * The error a 429 reports. Universal — no config is needed to stop printing a bare
 * "HTTP 429" — and it names a delay only when the provider gave one.
 */
export function rateLimitedText(retryAfterMs?: number): string {
	if (retryAfterMs === undefined) return "HTTP 429 rate limited";
	return `HTTP 429 rate limited (retry in ${Math.max(1, Math.ceil(retryAfterMs / 1000))}s)`;
}

/**
 * How long a "wait" step sleeps before retry number `retryIndex`, or undefined to
 * stop retrying.
 *
 * `remaining` is what is left of the probe's sleeping budget. A fixed wait is
 * shortened to fit; a backoff is our own guess, so it is shortened too. A delay
 * the PROVIDER stated is different: sleeping part of it only earns another 429, so
 * one that does not fit ends the retries.
 */
function waitFor(
	step: Extract<RetryStep, { kind: "wait" }>,
	failure: Retryable,
	retryIndex: number,
	remaining: number,
): number | undefined {
	if (remaining <= 0) return undefined;
	if (step.ms !== undefined) return Math.min(step.ms, remaining);
	if (failure.retryAfterMs !== undefined) {
		return failure.retryAfterMs <= remaining ? failure.retryAfterMs : undefined;
	}
	return Math.min(1000 * 2 ** retryIndex, remaining);
}

/** The only sleeping in this file: bounded by `maxWaitMs`, and only for a pool that opted in. */
function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Cache key for one pool entry. */
export function probeKey(providerId: string, entryName: string): string {
	return `${providerId}\u0000${entryName}`;
}