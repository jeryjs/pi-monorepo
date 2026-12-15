// =============================================================================
// quota-cache.ts — what concurrent pi sessions learn about quota, shared on disk
// =============================================================================
//
// WHY: every pi process used to probe on its own, so N sessions meant N bursts
// against the same provider bucket. A session that finds another one's reading
// on disk can use it and ask nobody — which is the whole point of this file.
//
// WHERE: the credential-leases folder, named exactly like the leases (same
// `safeName`: name-keyed, so a renamed entry starts fresh). Two files per entry:
//
//   <provider>.<entry>.quota-cache.json   what the last attempt learned
//   <provider>.<entry>.quota-claim        "this process is asking right now"
//
// RULES, in one place:
//   - IO ONLY, and best-effort: every call is wrapped so a broken disk costs the
//     cache, never a probe and never a session. Nothing here throws.
//   - NO CREDENTIALS BY CONSTRUCTION: a record holds the endpoint's ORIGIN (never
//     the resolved URL, which may have interpolated `{{key}}`), the numbers, and
//     timestamps. A record whose origin, provider or entry does not match what the
//     reader expects is ignored — the endpoint was reconfigured.
//   - A claim is the lease pattern: exclusive create, a pid payload, stale when its
//     owner is gone or it is older than ITS OWN ttl (a probe's, not a lease's).
//     Only the holder writes the record; a loser skips the network and reads.
//   - Writes go to a temp file and are renamed over the record, so a reader never
//     sees half a file. No timers: old files are pruned opportunistically.

import * as fs from "node:fs";
import * as path from "node:path";
import { isStale, pidAlive, readOwner, safeName } from "./lease.ts";
import { CLOCK_SKEW_MS, endpointTimeout, retryPolicy } from "./quota.ts";
import type { QuotaConfig, QuotaSnapshot } from "./types.ts";

/** One entry's shared state. */
export interface QuotaCacheRecord {
	v: 1;
	providerId: string;
	entry: string;
	/** Scheme + host + port of the endpoint — never the resolved URL. */
	origin: string;
	/** What the last SUCCESSFUL endpoint probe read. Header readings are not shared. */
	snapshot?: QuotaSnapshot;
	/** Epoch ms of the last attempt, success or failure. */
	attemptedAt: number;
	/** Diagnostic only; nothing reads it back. */
	error?: string;
	/** Epoch ms the provider said to stop asking until, when the last attempt was a 429 that said so. */
	retryAfterUntil?: number;
}

/** "unavailable" means no usable directory: the caller proceeds as if there were no claims. */
export type ClaimResult = "acquired" | "held" | "unavailable";

const RECORD_VERSION = 1;
const RECORD_SUFFIX = ".quota-cache.json";
const CLAIM_SUFFIX = ".quota-claim";
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** A cache file nobody has touched in this long belongs to an entry that is gone. */
const RECORD_MAX_AGE_MS = 30 * DAY_MS;
const TMP_MAX_AGE_MS = HOUR_MS;
/** No probe lasts this long (retries and waits are capped), so an older claim is abandoned. */
const CLAIM_MAX_AGE_MS = HOUR_MS;
/** Slack on top of a probe's own worst case before its claim may be taken over. */
const CLAIM_GRACE_MS = 15_000;
const PRUNE_EVERY_MS = HOUR_MS;
const ERROR_MAX_CHARS = 160;

/**
 * Scheme, host and port of a URL — userinfo, path and query are dropped, so a
 * credential interpolated into either can never reach a cache file. Undefined for
 * anything that is not a normal origin, which turns the cache off for that entry.
 */
export function endpointOrigin(url: string): string | undefined {
	try {
		const origin = new URL(url).origin;
		return origin === "null" ? undefined : origin;
	} catch {
		return undefined;
	}
}

/**
 * How long a claim for this pool's probe may live before it counts as abandoned:
 * the probe's worst case — every attempt timing out, every wait taken — plus
 * grace. Derived from the config so a pool that opts into retries is not taken
 * over while it is still legitimately waiting.
 */
export function claimTtlMs(cfg: QuotaConfig): number {
	const policy = retryPolicy(cfg);
	return endpointTimeout(cfg) * ((policy?.maxRetries ?? 0) + 1) + (policy?.maxWaitMs ?? 0) + CLAIM_GRACE_MS;
}

/** An error text fit for a file: dropped if it looks like it carries a URL, and capped. */
export function cleanError(text: string | undefined): string | undefined {
	if (!text || text.includes("://")) return undefined;
	return text.length > ERROR_MAX_CHARS ? text.slice(0, ERROR_MAX_CHARS) : text;
}

/** A snapshot read back from disk, or undefined when it is not one this reader can use. */
function readSnapshot(value: unknown, now: number): QuotaSnapshot | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw = value as Record<string, unknown>;
	if (raw.source !== "endpoint" && raw.source !== "headers") return undefined;
	const fetchedAt = raw.fetchedAt;
	if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt)) return undefined;
	if (fetchedAt > now + CLOCK_SKEW_MS) return undefined;
	if (!Array.isArray(raw.buckets) || raw.buckets.length === 0) return undefined;
	for (const bucket of raw.buckets as unknown[]) {
		if (typeof bucket !== "object" || bucket === null) return undefined;
		if (typeof (bucket as { id?: unknown }).id !== "string") return undefined;
	}
	return value as QuotaSnapshot;
}

/** The shared quota state of one leases directory. One instance per extension activation. */
export class QuotaCacheStore {
	readonly #dir: string;
	readonly #pid: number;
	#lastPrune = 0;

	/** `options.pid` exists for tests, which need two "processes" in one. */
	constructor(dir: string, options: { pid?: number } = {}) {
		this.#dir = dir;
		this.#pid = options.pid ?? process.pid;
	}

	recordFile(providerId: string, entry: string): string {
		return path.join(this.#dir, `${safeName(providerId)}.${safeName(entry)}${RECORD_SUFFIX}`);
	}

	claimFile(providerId: string, entry: string): string {
		return path.join(this.#dir, `${safeName(providerId)}.${safeName(entry)}${CLAIM_SUFFIX}`);
	}

	/**
	 * The record for an entry, or null: missing, unreadable, an unknown version, or
	 * written for a different provider, entry or endpoint origin. A snapshot that is
	 * not usable is dropped from an otherwise good record (the attempt time still is
	 * evidence); a record that claims an attempt from the future is not believed.
	 */
	load(providerId: string, entry: string, origin: string, now: number = Date.now()): QuotaCacheRecord | null {
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(this.recordFile(providerId, entry), "utf-8"));
		} catch {
			return null;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		const raw = parsed as Record<string, unknown>;
		if (raw.v !== RECORD_VERSION) return null;
		if (raw.providerId !== providerId || raw.entry !== entry || raw.origin !== origin) return null;
		const attemptedAt = raw.attemptedAt;
		if (typeof attemptedAt !== "number" || !Number.isFinite(attemptedAt)) return null;
		if (attemptedAt > now + CLOCK_SKEW_MS) return null;
		const record: QuotaCacheRecord = { v: 1, providerId, entry, origin, attemptedAt };
		const snapshot = readSnapshot(raw.snapshot, now);
		if (snapshot) record.snapshot = snapshot;
		if (typeof raw.error === "string") record.error = raw.error;
		const until = raw.retryAfterUntil;
		if (typeof until === "number" && Number.isFinite(until)) record.retryAfterUntil = until;
		return record;
	}

	/** Replace an entry's record atomically. False when it could not be written. */
	save(record: QuotaCacheRecord): boolean {
		const file = this.recordFile(record.providerId, record.entry);
		const tmp = `${file}.${this.#pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		try {
			fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
			fs.writeFileSync(tmp, JSON.stringify(record), { encoding: "utf-8", mode: 0o600 });
			fs.renameSync(tmp, file);
			return true;
		} catch {
			try {
				fs.rmSync(tmp, { force: true });
			} catch {
				// Best effort: an orphaned temp file is pruned once it is an hour old.
			}
			return false;
		}
	}

	/**
	 * Claim the right to ask the provider about one entry.
	 *
	 * The lease pattern: an exclusive create wins; a claim whose owner is gone, or
	 * that has outlived `ttlMs`, is taken over (the window between the removal and
	 * the create is the only race, and it is harmless — the loser simply reports
	 * "held" and reads the cache). A claim already ours is refreshed.
	 */
	claim(providerId: string, entry: string, ttlMs: number): ClaimResult {
		const file = this.claimFile(providerId, entry);
		const payload = `${this.#pid}\n`;
		try {
			fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
		} catch {
			return "unavailable";
		}
		try {
			fs.writeFileSync(file, payload, { encoding: "utf-8", flag: "wx", mode: 0o600 });
			return "acquired";
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return "unavailable";
		}
		const owner = readOwner(file);
		if (owner === this.#pid) {
			try {
				const now = new Date();
				fs.utimesSync(file, now, now);
			} catch {
				// Best effort: the claim itself is intact.
			}
			return "acquired";
		}
		if (!isStale(file, owner, ttlMs)) return "held";
		try {
			fs.rmSync(file, { force: true });
			fs.writeFileSync(file, payload, { encoding: "utf-8", flag: "wx", mode: 0o600 });
			return "acquired";
		} catch {
			return "held";
		}
	}

	/** Release a claim this process holds. Another process's claim is never removed. */
	release(providerId: string, entry: string): void {
		const file = this.claimFile(providerId, entry);
		const owner = readOwner(file);
		if (owner !== undefined && owner !== this.#pid) return;
		try {
			fs.rmSync(file, { force: true });
		} catch {
			// Best effort: a leftover claim is reclaimed once its owner is gone.
		}
	}

	/**
	 * Delete what has outlived its use: temp files over an hour old, claims whose
	 * owner is gone, cache files untouched for 30 days. Runs from a pass (there are
	 * no timers) and at most once an hour per process. Touches only this module's
	 * own file kinds — never a lease.
	 */
	prune(now: number = Date.now()): void {
		if (now - this.#lastPrune < PRUNE_EVERY_MS) return;
		this.#lastPrune = now;
		let names: string[];
		try {
			names = fs.readdirSync(this.#dir);
		} catch {
			return;
		}
		for (const name of names) {
			const isTmp = name.endsWith(".tmp") && name.includes(".quota-");
			const isClaim = name.endsWith(CLAIM_SUFFIX);
			const isRecord = name.endsWith(RECORD_SUFFIX);
			if (!isTmp && !isClaim && !isRecord) continue;
			const file = path.join(this.#dir, name);
			try {
				const age = now - fs.statSync(file).mtimeMs;
				if (isTmp) {
					if (age > TMP_MAX_AGE_MS) fs.rmSync(file, { force: true });
				} else if (isRecord) {
					if (age > RECORD_MAX_AGE_MS) fs.rmSync(file, { force: true });
				} else {
					const owner = readOwner(file);
					// An EMPTY claim may be one another process is still writing: give it a
					// minute before treating it as abandoned.
					const abandoned = owner === undefined ? age > 60_000 : !pidAlive(owner);
					if (abandoned || age > CLAIM_MAX_AGE_MS) fs.rmSync(file, { force: true });
				}
			} catch {
				// Best effort: the next prune tries again.
			}
		}
	}
}
