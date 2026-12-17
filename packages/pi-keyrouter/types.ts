// =============================================================================
// types.ts — shared types for pi-keyrouter
// =============================================================================

/** A single API key entry. `name` is for logging; `value` is the literal key. */
export interface ApiKey {
	name: string;
	value: string;
}

/**
 * A stored OAuth credential, kept deliberately OPAQUE.
 *
 * keyrouter never reads inside this object beyond the three fields pi's
 * `resolveStoredOAuth` requires. The installed providers each carry their own
 * extra fields — github-copilot has `availableModelIds`, openai-codex has
 * `accountId`, kiro has `clientId`/`clientSecret`/`region`, qoder has
 * `machineID`/`userID` — so inspecting the blob would break at least one of
 * them. The index signature is what keeps provider-specific fields alive
 * through a JSON round trip.
 */
export interface OAuthCredential {
	type: "oauth";
	access: string;
	refresh: string;
	/** Epoch ms. pi refreshes when fewer than ~5 minutes remain. */
	expires: number;
	[key: string]: unknown;
}

/** A named account in an OAuth pool. */
export interface AccountEntry {
	name: string;
	credential?: OAuthCredential;
}

/** Which mechanism a pool uses. Both kinds share the rotation machinery. */
export type PoolKind = "keys" | "oauth";

/** How the next entry is chosen at a turn boundary. See `ProviderConfig.strategy`. */
export type RotationStrategy =
	| "failover"
	| "round-robin"
	| "stalest-first"
	| "random"
	| "quota-first";
/** Rotation reasons that can be extended with provider-specific error patterns. */
export type RotationTriggerReason = "rate-limited" | "unauthorized" | "quota";

/** Provider-specific, case-insensitive regular expressions grouped by rotation reason. */
export type RotationTriggers = Partial<Record<RotationTriggerReason, string[]>>;

/** Configuration for a single provider. */
export interface ProviderConfig {
	/** Provider id pi uses: built-in (`google`), a `models.json` id, or another
	 *  extension's id. Matched case-insensitively against pi's known providers. */
	name: string;
	/** Legacy field, accepted and ignored. Rotation is keyed by provider id, not URL. */
	match?: string[];
	/** API-key pool. Mutually exclusive with `accounts`. */
	keys?: ApiKey[];
	/** OAuth account pool. Mutually exclusive with `keys`. */
	accounts?: AccountEntry[];
	/** Derived from which of `keys`/`accounts` was present. */
	kind: PoolKind;
	/**
	 * Inject pooled API keys even when the user has a stored OAuth login for this
	 * provider. Off by default: a runtime api_key shadows the OAuth credential.
	 * Meaningless for `accounts` pools, which install into the credential store.
	 */
	takeoverOAuth?: boolean;
	/**
	 * Rotate on account-level quota/billing errors. Default true for `accounts`
	 * pools. Ignored for `keys` pools, where a quota error is an account-wide
	 * limit that switching keys cannot lift.
	 */
	rotateOnQuota?: boolean;
	/**
	 * Extra error patterns that make this provider rotate. Patterns are regular
	 * expressions matched case-insensitively against the assistant error message.
	 * A custom trigger is explicit opt-in, so it also applies to a `keys` pool.
	 */
	rotationTriggers?: RotationTriggers;
	/**
	 * How the next entry is picked at each turn boundary. Default "failover".
	 *
	 *   failover      stay on the current entry until it fails — the original behavior
	 *   round-robin   advance to the next entry every turn, spreading load and
	 *                 keeping every account exercised (and so refreshed)
	 *   stalest-first the available entry whose token expires soonest — the account
	 *                 most in need of a refresh serves this turn
	 *   random        a uniformly random available entry other than the current one
	 *
	 * Rotation on failure still applies on top of every strategy: 429/401/quota/
	 * refresh errors rotate immediately through the same path as before. A
	 * strategy only decides the steady-state pick between healthy turns, and it
	 * never selects an entry that is on cooldown.
	 */
	strategy?: RotationStrategy;
	/**
	 * Where this pool's quota/usage numbers come from, and how to read them.
	 * Optional: without it the pool learns about limits only from 429s. See
	 * `QuotaConfig` for the two sources and why `headers` is free.
	 */
	quota?: QuotaConfig;
	/**
	 * Name of the entry that was active when the last session ended. Read back so
	 * the next session resumes here instead of restarting at the first entry.
	 * keyrouter writes this field itself; the user never sets it.
	 */
	active?: string;
	/**
	 * Where this provider's account identity lives inside a credential, so a
	 * refreshed credential can be matched to the right account. Optional: leave it
	 * unset and keyrouter uses the identity fields it recognises.
	 *
	 * Format is `level1:level2`. `level1` is a key of the credential object —
	 * `access`, `refresh`, `accountId`, or a dotted path for a nested field.
	 * `level2` is a path into that value AFTER decoding it (JSON, a JWT, or a
	 * base64-wrapped payload are all handled). With no colon, `level1`'s own value
	 * is compared as-is.
	 *
	 * Examples:
	 *   "refresh"            compare the refresh token alone
	 *   "access:email"       decode `access`, read its `email`
	 *   "access:user.email"  the same, for a nested claim
	 *   "accountId"          compare the credential's own `accountId`
	 */
	identityPath?: string;
	/**
	 * Refresh this pool's IDLE accounts at session start. Off by default: the
	 * sweep exchanges a refresh token for every idle account, and that exchange is
	 * not free of races yet (see TODO.md). Opt in per pool, not globally: one
	 * provider that needs its idle accounts kept alive says so, and every other
	 * pool keeps its tokens untouched. Ignored for `keys` pools, which have no
	 * tokens to refresh.
	 */
	sweepRefresh?: boolean;
	/**
	 * Coordinate this pool with other pi processes through lease files. On by
	 * default. Set false to make this provider ignore entry leases: it neither
	 * claims an entry nor skips an entry another process has claimed, and its
	 * idle-account sweep no longer takes the provider-wide sweep claim. The shared
	 * quota cache (`*.quota-cache.json`) is independent and still used. Disable
	 * leases when several processes must deliberately share one credential, or
	 * when the lease directory cannot be written. Applies to both pool kinds.
	 */
	leases?: boolean;
}

/**
 * How much keyrouter prints while it works. Gated events still happen —
 * only their status lines change; the trace sink records every decision
 * regardless of level.
 *
 *   all    — every event notifies (the default, and the historical behaviour)
 *   quiet  — routine events (rate-limited rotations, provider overloads) go
 *            silent; events that need the user to act still notify
 *   silent — all rotation and overload notices go silent
 *
 * Pool exhaustion is deliberately not coverable by this setting: it is the one
 * event where the user's request actually fails, so it notifies at every level.
 */
export type NotificationLevel = "all" | "quiet" | "silent";

/** Top-level config. */
export interface KeyRouterConfig {
	providers: ProviderConfig[];
	/** Max number of retries across all keys per request. Default 3. */
	maxRetries: number;
	/** How long a key is marked bad after 429 (ms). Default 60_000. */
	cooldownMs: number;
	/** How long to mark the provider as overloaded after a 529/overloaded
	 *  error (ms). Provider-wide — all keys of this provider share the
	 *  same deadline. Not counted as a key failure. Default 30_000. */
	overloadedCooldownMs: number;
	/**
	 * Which events earn a visible status line. Default "all". See
	 * `NotificationLevel` for what each level keeps. Pool exhaustion is never
	 * silenced, so the one event that kills a request always shows.
	 */
	notifications?: NotificationLevel;
	/** Human-readable notes from loading (dropped accounts, ignored fields).
	 *  Not read from disk; produced by `normalize` and reported once. */
	warnings?: string[];
}

/** Last status observed for a pool entry. */
export type KeyStatus =
	| "ok"
	| "rate-limited"
	| "unauthorized"
	| "quota"
	| "refresh-failed"
	| "untried";

/** Internal state for a pool entry (not user-configurable). */
export interface KeyState {
	name: string;
	/** API-key pools: the key. OAuth pools: always "" (never read). */
	value: string;
	/** OAuth pools only — the opaque blob currently held for this entry. */
	credential?: OAuthCredential;
	/** Last status we saw from this entry. */
	lastStatus: KeyStatus;
	/** Epoch ms when this entry's bad-status expires. 0 = available. */
	cooldownUntil: number;
	/** Epoch ms when the provider's overload state expires for this entry.
	 *  0 = not overloaded. Provider-wide: set on ALL entries together when
	 *  any one of them gets an overloaded response. Not a failure. */
	overloadedUntil: number;
	/** How many times this entry has been used (for diagnostics). */
	uses: number;
	/** How many times this entry has returned a rotatable failure. */
	failures: number;
	/**
	 * Most recent quota reading for this entry. Absent until a source reports
	 * one. Advisory only: it may reorder or exclude an entry, never fail a
	 * request. Kept on the state (not a separate map) so a config reload
	 * preserves it together with the rest of the entry's state.
	 */
	quota?: QuotaSnapshot;
	/**
	 * Epoch ms until which the provider itself says this entry has nothing left.
	 * 0/absent = no such claim. Distinct from `cooldownUntil`, which records OUR
	 * inference from a 429: this one is the provider's assertion, so it is
	 * cleared by a fresh snapshot rather than by `markOk`.
	 */
	quotaExhaustedUntil?: number;
}

/** Reason we rotated to a new pool entry. */
export type RotationReason = "rate-limited" | "unauthorized" | "quota" | "refresh-failed";

/** Reason we observed a provider-level event. Overloaded does NOT cause
 *  rotation — only an overload cooldown on every entry of that provider. */
export type ProviderEventReason = RotationReason | "overloaded";

/** Event payload for `onRotate` callback. */
export interface RotationEvent {
	provider: string;
	fromKey: string;
	toKey: string;
	reason: RotationReason;
	status: number;
	attempt: number;
}

// =============================================================================
// Quota descriptions (config) and snapshots (state)
// =============================================================================
//
// A pool can declare WHERE its quota numbers live in one of two shapes, and how
// to read them, entirely from config. Nothing here executes code: every field is
// a path into a JSON document or a header map, and every interpretation is a
// closed enum. That is deliberate — the interesting providers (Copilot's
// `copilot_internal`, Codex's `wham/usage`, Gemini's `v1internal`) are
// undocumented and change without notice, so the fix has to be editing JSON, not
// waiting for a release.
//
// TWO SOURCES, and the cheap one matters:
//
//   "headers"   read the provider's own rate-limit response headers. keyrouter
//               already subscribes to `after_provider_response`, which carries
//               the full header map, so this source costs one object lookup in a
//               handler that already runs: no request, no timer, no extra module.
//
//   "endpoint"  GET/POST a usage URL with the pool entry's credential. Costs one
//               request per TTL, so it only runs for providers that expose no
//               headers, and only when that provider is actually in use.
//
// Declaring both is legal, and they are MERGED bucket by bucket: headers keep
// the numbers fresh as responses go by, and the endpoint fills in the buckets the
// header map never carries. A bucket read by neither source stays as it was, with
// its own source and age — see `mergeSnapshots`.

/** Which mechanism produced a snapshot. */
export type QuotaSource = "headers" | "endpoint";

/**
 * What a bucket measures — the distinction that decides which strategy is even
 * meaningful:
 *
 *   window   a rolling allowance that REFILLS (`resets_at`). Spending the window
 *            that resets soonest is rational: its remainder is about to be
 *            discarded. Anthropic's 5h/7d, OpenAI's primary/secondary,
 *            tokenharbor's daily free tier.
 *   balance  money or credits that only ever DECREASE. Nothing resets, so there
 *            is no "soonest to reset" to order by. DeepSeek, OpenRouter budgets.
 *   count    a call counter with no meaningful unit (`free_model_daily_requests`).
 */
export type QuotaKind = "window" | "balance" | "count";

/** Unit of the raw number, for display and for `scale` defaults. */
export type QuotaUnit =
	| "percent"
	| "ratio"
	| "requests"
	| "tokens"
	| "usd"
	| "credits"
	| "count";

/**
 * How a reset timestamp is encoded. Providers disagree wildly, and one of them
 * (`x-ratelimit-reset-requests: 6m0s`) reports a DURATION rather than an instant:
 *
 *   auto      try every format, most specific first. The default.
 *   iso       ISO 8601 (`2026-01-15T10:00:00Z`)
 *   epochSec  seconds since epoch, number or string (`1768471200`)
 *   epochMs   milliseconds since epoch
 *   duration  Go-style duration, a DELTA from now (`1m2.4s`, `20ms`)
 *   date      bare calendar date (`2026-01-15`), meaning local midnight
 */
export type QuotaResetFormat =
	| "auto"
	| "iso"
	| "epochSec"
	| "epochMs"
	| "duration"
	| "date";

/**
 * A reference to one value in a document.
 *
 * A dotted path with optional `[n]` indexing. A LIST means "try these in order,
 * first one that resolves wins" — that single rule is what lets one bucket read
 * from either source: `["five_hour.resets_at", "anthropic-ratelimit-unified-5h-reset"]`
 * takes the body field when the endpoint answered and the header when it did not.
 */
export type QuotaPath = string | readonly string[];

/**
 * A value carried through from the provider's own document by a bucket's
 * `fields` map, for display only. Deliberately not a metric: nothing orders,
 * benches or merges by it, so it may be any shape a status line can print.
 */
export type QuotaFieldValue = string | number | boolean | ReadonlyArray<string | number>;

/** One quota bucket: a single independent allowance inside one provider. */
export interface QuotaBucketConfig {
	/** Stable id, referenced by `status` templates and `primary`. */
	id: string;
	/** The bucket used for ordering, the footer, and exhaustion checks. */
	primary?: boolean;
	/** Default "window". */
	kind?: QuotaKind;
	/** Default "percent" for `window`, "usd" for `balance`. */
	unit?: QuotaUnit;
	/** Consumed amount. */
	used?: QuotaPath;
	/** Hard cap, when the API reports one. */
	limit?: QuotaPath;
	/** Remaining amount, when the API reports remaining instead of used. */
	remaining?: QuotaPath;
	/** Already-computed percentage or ratio (0-100 or 0-1, see `scale`). */
	usedPct?: QuotaPath;
	/** Absolute instant the window refills. Omitted for `balance`. */
	resetAt?: QuotaPath;
	/** Default "auto". */
	resetFormat?: QuotaResetFormat;
	/**
	 * Whether a bare number is a 0-1 ratio or a 0-100 percentage. Default: from
	 * `unit` ("ratio" -> ratio, "percent" -> percent). Set explicitly when the
	 * provider is inconsistent — Anthropic reports ratios, Copilot percentages.
	 */
	scale?: "ratio" | "percent";
	/** Resolves truthy when the bucket is unlimited (Copilot's `unlimited`). */
	unlimited?: QuotaPath;
	/** Resolves truthy when the provider itself says the bucket is spent. */
	exhausted?: QuotaPath;
	/**
	 * For array values: keep only elements whose properties equal these. Used to
	 * pick one element out of a list — DeepSeek's `balance_infos` keyed by
	 * `currency`, Gemini's `buckets` keyed by `modelId`.
	 */
	pick?: Record<string, string | number>;
	/**
	 * Extra provider values to carry through to the status line, collected by the
	 * loader from every bucket key it does not read itself. Not written by hand:
	 * a bucket declares `"requests": "req_used"` beside `"usedPct"`, and it
	 * arrives here as `fields.requests`.
	 *
	 * This is the escape hatch that keeps the config surface closed: a value the
	 * template needs that no metric uses is declared in place instead of forcing a
	 * new built-in token per provider. There is no list of allowed names — nothing
	 * between the declaration and `{{bucket.name}}` is provider-aware.
	 *
	 * The one exception is a name the renderer already answers (see
	 * `QuotaBucket.fields`); declaring one of those is refused with a warning,
	 * because a template token has to mean exactly one thing.
	 */
	fields?: Record<string, QuotaPath>;
}

/** Credential interpolation context available in URLs, headers and bodies. */
export interface QuotaInterpolation {
	/** The pool entry's key value (empty for OAuth pools). */
	key?: string;
	/** The pool entry's stored OAuth credential blob, if any. */
	credential?: Record<string, unknown>;
	/** Process environment, for `{{env.NAME}}`. */
	env?: Record<string, string | undefined>;
}

/** How to ask a provider for its usage numbers. */
export interface QuotaEndpointConfig {
	/** Full URL. May interpolate `{{env.X}}`. */
	url: string;
	/** Default "GET". */
	method?: "GET" | "POST";
	/**
	 * Which credential is sent. Default: "key" for a `keys` pool, "oauth" for an
	 * `accounts` pool. "env" reads `authEnv`; "none" sends no credential.
	 */
	authFrom?: "key" | "oauth" | "env" | "none";
	/** Env var name when `authFrom` is "env". */
	authEnv?: string;
	/** Default "Authorization". */
	authHeader?: string;
	/** Prefix before the credential. Default "Bearer ". */
	authPrefix?: string;
	/** Extra static headers. Values may interpolate. */
	headers?: Record<string, string>;
	/** JSON body for POST. Strings may interpolate. */
	body?: unknown;
	/** Default 10_000. Hard cap on a probe. */
	timeoutMs?: number;
	/** Default 60_000. How long a snapshot stays fresh. */
	ttlMs?: number;
	/**
	 * Default 8. How many entries of a pool one pass may probe at the same time,
	 * clamped to 1..32. 1 (or 0) is serial: one request after another. A provider
	 * that limits by concurrency or by burst may want a lower number.
	 */
	concurrency?: number;
	/**
	 * What to do when a probe fails in a way worth another try. Absent: never retry,
	 * exactly the behaviour before this existed.
	 */
	onerror?: QuotaOnErrorConfig;
}

/**
 * Retry policy for a quota probe. Fires ONLY on HTTP 429 and on transport
 * failures (a fetch that throws, a timeout); every other status is final, because
 * retrying a rejected credential only hands it to more traffic.
 */
export interface QuotaOnErrorConfig {
	/** Retries after the first attempt. Default 0 (never), at most 8. */
	maxRetries?: number;
	/**
	 * What each retry does, cycled in order until maxRetries are spent. Default
	 * ["wait"]. Tokens: "direct" (retry at once), "wait" (sleep the provider's
	 * Retry-After, else back off 1s, 2s, 4s...), "wait:<duration>" (sleep a fixed
	 * time: 250ms, 30s, 1m; a bare number is seconds).
	 */
	retryUsing?: string[];
	/**
	 * Default 60_000, at most 300_000. The most one probe may spend sleeping in
	 * total. A Retry-After that cannot fit in what is left ends the retries instead
	 * of sleeping a shortened time that would only be rate limited again.
	 */
	maxWaitMs?: number;
}

/** A complete quota description for one pool. */
export interface QuotaConfig {
	/** Sources to use. A single value or a list; order does not imply priority. */
	from: QuotaSource | readonly QuotaSource[];
	/** Required when "endpoint" is among `from`. */
	endpoint?: QuotaEndpointConfig;
	/**
	 * Required when "headers" is among `from`. Maps a friendly alias to a RESPONSE
	 * header name (case-insensitive); buckets reference the alias as a bare path.
	 * Example: `{ "fiveHourUsed": "anthropic-ratelimit-unified-5h-utilization" }`
	 * is read by a bucket as `usedPct: "fiveHourUsed"`.
	 */
	headers?: Record<string, string>;
	/** At least one. */
	quotas: QuotaBucketConfig[];
	/** Footer template, e.g. `"{{primary.bar}} {{primary.usedPct}}%"`. */
	status?: string;
	/** Render the footer status line while this pool's provider is active. */
	footer?: boolean;
}

/** A normalized reading of one bucket. */
export interface QuotaBucket {
	id: string;
	kind: QuotaKind;
	unit: QuotaUnit;
	/**
	 * Which source last read THIS bucket. A merged snapshot can hold buckets from
	 * both sources at once, so the bucket carries its own provenance; the
	 * snapshot's `source` only answers "what did we learn most recently".
	 */
	source?: QuotaSource;
	/** 0-100. Absent when the source reports no cap (a plain balance). */
	usedPct?: number;
	used?: number;
	limit?: number;
	remaining?: number;
	/** Epoch ms when the window refills. Absent for `balance`. */
	resetAt?: number;
	unlimited?: boolean;
	exhausted?: boolean;
	/**
	 * Values declared with `fields`, already reduced to printable scalars.
	 *
	 * A name is ABSENT when the document had nothing usable at it — never
	 * present-but-empty — so a template can tell "the provider did not report
	 * this" from "the provider reported zero". Reserved names the renderer answers
	 * itself (`usedPct`, `bar`, `used`, `limit`, `remaining`, `resetIn`, `resetAt`,
	 * `id`, `unit`, `kind`, `exhausted`, `unlimited`, `count`) never appear here.
	 */
	fields?: Record<string, QuotaFieldValue>;
}

/** A normalized reading of every bucket this pool knows about. */
export interface QuotaSnapshot {
	buckets: QuotaBucket[];
	/** Id of the bucket to order by and show. First bucket when unset. */
	primary?: string;
	source: QuotaSource;
	/** Epoch ms the snapshot was produced. */
	fetchedAt: number;
}

/** Outcome of one probe attempt, for diagnostics and the `/keyrouter quota` line. */
export interface QuotaProbeResult {
	snapshot?: QuotaSnapshot;
	/** Human-readable reason the probe produced nothing. */
	error?: string;
	/** Epoch ms the attempt finished. */
	at: number;
}