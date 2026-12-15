// =============================================================================
// config.ts — load key router config from disk
// =============================================================================
//
// Config is GLOBAL (user-level), never project-scoped. API keys and OAuth
// credentials are personal credentials that do not belong inside a project
// directory (risk of leaking via git, shared repos, etc.).
//
// Single location: pi's agent dir (getAgentDir(), so PI_CODING_AGENT_DIR is
//   honoured) — Windows: %USERPROFILE%\.pi\agent\pi-keyrouter.json,
//   macOS/Linux: ~/.pi/agent/pi-keyrouter.json
// A config still at the pre-migration location ~/.pi/keyrouter.json is moved
// there on the first start (see migrateLegacyConfig below).
//
// The optional `$schema` reference below enables IDE completion and validation.
// Existing configuration files do not need it and are never migrated.
// Schema — API-key pool:
// {
//   "$schema": "https://raw.githubusercontent.com/jeryjs/pi-monorepo/refs/heads/main/packages/pi-keyrouter/schema.json",
//   "providers": [
//     {
//       "name": "google",
//       "keys": [
//         { "name": "primary", "value": "$GEMINI_API_KEY" },
//         { "name": "backup",  "value": "$GEMINI_API_KEY_2" }
//       ]
//     }
//   ],
//   "maxRetries": 3,
//   "cooldownMs": 60000,
//   "overloadedCooldownMs": 30000,
//   "notifications": "all",  // "all" | "quiet" | "silent" — status-line volume
//   "strategy": "failover"  // per-provider: "failover" | "round-robin" |
//                           //   "stalest-first" | "random" | "quota-first"
// }
//
// Schema — OAuth account pool (mutually exclusive with `keys`):
// {
//   "providers": [
//     {
//       "name": "cline",
//       "accounts": [
//         { "name": "work", "credential": { "type": "oauth", "access": "...", "refresh": "...", "expires": 1234567890 } },
//         { "name": "home", "credential": "$CLINE_ACCOUNT_2" },
//         { "name": "third", "credential": "@~/.pi/accounts/cline3.json" }
//       ],
//       "rotateOnQuota": true,
//       "strategy": "stalest-first" // per-provider: "failover" | "round-robin" |
//                               //   "stalest-first" | "random" | "quota-first"
//     }
//   ]
// }
//
// `value` may be a literal key, or reference environment variables with
// `$NAME` / `${NAME}` (same syntax pi uses in models.json). Prefer env refs so
// secrets never sit on disk. A value that still references a missing variable
// after expansion is dropped.
//
// `credential` accepts, for an OAuth account:
//   - an inline object
//   - `$NAME` / `${NAME}` where the environment variable holds a JSON string
//   - `@path` (leading `@`, `~` expanded) pointing at a JSON file with one object
// A credential is used only if it has type "oauth", a non-empty string `access`,
// a string `refresh`, and a numeric `expires`. Anything else is dropped with a
// warning naming the account — never the value.
//
// `name` is the provider id pi uses — built-in (`google`, `anthropic`), a
// `models.json` id, or another extension's id. `match` is accepted and ignored
// for backward compatibility.
//
// `notifications` tones the status lines down without losing events that matter:
//   all     (default) every event notifies
//   quiet   routine rate-limited rotations and overload notices go silent;
//           rotations that need the user to act (unauthorized key, account
//           quota, dead refresh token) still notify
//   silent  all rotation and overload notices go silent
// Pool exhaustion notifies in every mode — it is the one event where the
// request actually fails. An unknown value warns and falls back to "all".

import { MAX_ONERROR_RETRIES, MAX_ONERROR_WAIT_MS, parseRetryStep } from "./quota.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
	AccountEntry,
	ApiKey,
	KeyRouterConfig,
	NotificationLevel,
	OAuthCredential,
	PoolKind,
	ProviderConfig as ProviderPool,
	QuotaBucketConfig,
	QuotaConfig,
	QuotaEndpointConfig,
	QuotaOnErrorConfig,
	QuotaKind,
	QuotaPath,
	QuotaResetFormat,
	QuotaSource,
	QuotaUnit,
	RotationTriggerReason,
	RotationTriggers,
	RotationStrategy,
} from "./types.ts";
import { validateIdentityPath } from "./identity.ts";

/**
 * Expand `$NAME` / `${NAME}` from the environment. `$$` is a literal `$`.
 * Unresolved names are left as `$NAME` so the caller can drop the key.
 */
export function expandEnv(value: string): string {
	if (!value.includes("$")) return value;
	return value.replace(
		/\$\$|\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
		(match, braced, bare) => {
			if (match === "$$") return "$";
			const name: string = braced ?? bare;
			return process.env[name] ?? `$${name}`;
		},
	);
}

/** True when an expanded value still contains an unresolved `$NAME` reference. */
function hasUnresolvedRef(value: string): boolean {
	return /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.test(value);
}

/** Expand a leading `~` to the home directory. */
function expandHome(value: string): string {
	if (value === "~") return os.homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) {
		return path.join(os.homedir(), value.slice(2));
	}
	return value;
}

/**
 * Validate an already-parsed value as an OAuth credential. Returns a shallow
 * copy restricted to JSON-safe data, or undefined with a reason.
 *
 * The blob is otherwise passed through untouched: provider-specific fields
 * (accountId, projectId, clientId, machineID, availableModelIds, ...) must
 * survive, so nothing here enumerates or drops them.
 */
export function validateCredential(
	value: unknown,
): { credential: OAuthCredential } | { error: string } {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return { error: "not a JSON object" };
	}
	const raw = value as Record<string, unknown>;
	if (raw["type"] !== "oauth") {
		return { error: `type is ${JSON.stringify(raw["type"])}, expected "oauth"` };
	}
	if (typeof raw["access"] !== "string" || raw["access"].length === 0) {
		return { error: "missing or empty `access`" };
	}
	if (typeof raw["refresh"] !== "string") {
		return { error: "missing `refresh`" };
	}
	if (typeof raw["expires"] !== "number" || !Number.isFinite(raw["expires"])) {
		return { error: "missing numeric `expires`" };
	}
	// Round-trip through JSON so only serializable data is carried into the pool
	// and no live object (or prototype) is shared with the config file.
	let clone: OAuthCredential;
	try {
		clone = JSON.parse(JSON.stringify(raw)) as OAuthCredential;
	} catch {
		return { error: "not JSON-serializable" };
	}
	clone.type = "oauth";
	return { credential: clone };
}

/**
 * Resolve one `credential` field from config into an OAuth credential.
 *
 * Accepts an inline object, `$ENV` holding a JSON string, or `@file`.
 * Secrets are never included in the returned error text.
 */
export function parseAccountCredential(
	raw: unknown,
): { credential: OAuthCredential } | { error: string } {
	// 1. Inline object.
	if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
		return validateCredential(raw);
	}
	if (typeof raw !== "string" || raw.length === 0) {
		return { error: `expected an object, "$VAR", or "@file"` };
	}

	// 2. `@path` — a JSON file holding one credential object.
	if (raw.startsWith("@")) {
		const filePath = expandHome(raw.slice(1).trim());
		if (!filePath) return { error: "empty @file path" };
		let text: string;
		try {
			text = fs.readFileSync(filePath, "utf-8");
		} catch (error) {
			// Report the path (the user needs it) but never file contents.
			const code = (error as NodeJS.ErrnoException)?.code ?? "read error";
			return { error: `cannot read ${filePath} (${code})` };
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return { error: `${filePath} is not valid JSON` };
		}
		return validateCredential(parsed);
	}

	// 3. `$ENV` / bare env name holding a JSON string.
	const expanded = expandEnv(raw);
	if (hasUnresolvedRef(expanded)) {
		return { error: "references an environment variable that is not set" };
	}
	const trimmed = expanded.trim();
	if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
		// A bare token (e.g. an access token) cannot carry `refresh`/`expires`,
		// so it is never a usable OAuth credential.
		return { error: "environment value is not a JSON object" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return { error: "environment value is not valid JSON" };
	}
	return validateCredential(parsed);
}

// =============================================================================
// One writer at a time, across processes
// =============================================================================
//
// Every write-back below is a read-modify-write of the same file: read
// `keyrouter.json`, change ONE field, rename a temp file over it. Two pi
// processes doing that at once both read the same bytes, and the second rename
// throws the first process's change away. The file stays valid — the temp name
// carries the pid, so the bytes cannot interleave — but one update is lost.
//
// The lock closes that window: for every other process, the read and the rename
// become one step. It is a file because it has to be visible to other processes,
// and it lives in the lease directory rather than beside the config so that
// nothing a lock does can touch the file the user hand-edits. The create uses
// `wx`, which the filesystem makes atomic: two processes cannot both create it,
// so no further protocol is needed to pick a winner.
//
// The lock is held for microseconds, so one older than CONFIG_LOCK_TTL_MS was
// left by a writer that died. If it still cannot be taken after a short wait the
// writer goes ahead without it: a config write must never block a session, and
// an unlocked write is still atomic.

/** How long the write lock may exist before it is treated as abandoned. */
const CONFIG_LOCK_TTL_MS = 5_000;

/** How long a writer waits for the lock before writing without it. */
const CONFIG_LOCK_WAIT_MS = 10;

/** Re-entrancy depth per lock file, so a writer may call another writer. */
const writeLockDepth = new Map<string, number>();

/** Block this thread briefly, without a timer and without spinning. */
function sleepSync(ms: number): void {
	try {
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
	} catch {
		// No shared memory available: skip the wait. The caller's deadline still
		// bounds how long it tries.
	}
}

/** The lock file that guards config writes. It lives in the lease directory. */
function writeLockFile(): string {
	return path.join(leaseDir(), "config.lock");
}

/**
 * Take the write lock.
 *
 * False means "go on without it": the caller still writes atomically, it just
 * cannot promise that no concurrent update was lost.
 */
function acquireWriteLock(lock: string): boolean {
	try {
		fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
	} catch {
		return false; // no lease directory: the writers stay atomic but unlocked
	}
	const deadline = Date.now() + CONFIG_LOCK_WAIT_MS;
	for (;;) {
		try {
			fs.writeFileSync(lock, `${process.pid}\n`, { encoding: "utf-8", flag: "wx", mode: 0o600 });
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
		}
		let age: number;
		try {
			age = Date.now() - fs.statSync(lock).mtimeMs;
		} catch {
			continue; // released between the create and the stat: try again
		}
		if (age > CONFIG_LOCK_TTL_MS) {
			// Its writer is gone. Removing is best effort; if it fails the next
			// attempt simply sees EEXIST again.
			try {
				fs.rmSync(lock, { force: true });
			} catch {
				return false;
			}
			continue;
		}
		if (Date.now() >= deadline) return false; // busy: write without it
		sleepSync(1);
	}
}

/** Release the lock, but never somebody else's. */
function releaseWriteLock(lock: string): void {
	try {
		if (fs.readFileSync(lock, "utf-8").trim() !== String(process.pid)) return;
	} catch {
		return; // already gone
	}
	try {
		fs.rmSync(lock, { force: true });
	} catch {
		// Best effort: a leftover lock is reclaimed once it ages past the TTL.
	}
}

/**
 * Run `fn` while holding the cross-process write lock for the config at `file`.
 *
 * Re-entrant within this process, so a write-back may call another write-back
 * without deadlocking on its own lock file.
 */
function withConfigWriteLock<T>(_file: string, fn: () => T): T {
	const lock = writeLockFile();
	const depth = writeLockDepth.get(lock) ?? 0;
	if (depth === 0 && !acquireWriteLock(lock)) return fn();
	writeLockDepth.set(lock, depth + 1);
	try {
		return fn();
	} finally {
		const left = (writeLockDepth.get(lock) ?? 1) - 1;
		if (left > 0) {
			writeLockDepth.set(lock, left);
		} else {
			writeLockDepth.delete(lock);
			releaseWriteLock(lock);
		}
	}
}


/**
 * Write a refreshed OAuth credential back into `keyrouter.json`, in place.
 *
 * WHY THIS EXISTS: pi owns refresh and persists the rotated access/refresh pair
 * to `auth.json`. keyrouter keeps its own copy of each account, and when it
 * installs account #2 it OVERWRITES what pi had stored — so a token pi refreshed
 * is lost unless the pool copy is updated first. Without this, every return to an
 * account would present the access token that was current at the last LOGIN
 * (typically ~1 hour of life), which after any real use is already expired, and
 * the account would appear dead.
 *
 * Note this matters even though Cline does not rotate refresh tokens: the
 * ACCESS token is what expires, and it is the access token that must be carried
 * forward.
 *
 * Rules that keep this safe:
 *   - Only accounts written as an INLINE OBJECT are eligible. An `@file` or
 *     `$ENV` credential is the user's own indirection, so leave it alone.
 *   - Only the four credential fields are touched. Every other field — including
 *     provider-specific ones such as `accountId` or `projectId` — is preserved,
 *     as is the rest of the file, its key order, and its 2-space formatting.
 *   - The write is atomic (temp file + rename) so an interrupted write cannot
 *     truncate a file holding live credentials.
 *   - The write is skipped when nothing changed, so a no-op load never rewrites
 *     the user's config.
 *   - A write failure is reported, never thrown: persistence is an optimization,
 *     and losing it must not break a session.
 *
 * @returns the number of accounts updated (0 when there was nothing to do)
 */
export function writeBackCredentials(
	updates: ReadonlyMap<string, OAuthCredential>,
	home?: string,
): { updated: number } | { error: string } {
	return withConfigWriteLock(configPath(undefined, home), () =>
		writeBackCredentialsNow(updates, home),
	);
}

function writeBackCredentialsNow(
	updates: ReadonlyMap<string, OAuthCredential>,
	home?: string,
): { updated: number } | { error: string } {
	if (updates.size === 0) return { updated: 0 };
	if (!configPath(undefined, home)) return { updated: 0 };
	const file = configPath(undefined, home);

	let rawText: string;
	let parsed: { providers?: Array<Record<string, unknown>> } & Record<string, unknown>;
	try {
		rawText = fs.readFileSync(file, "utf-8");
		parsed = JSON.parse(rawText) as typeof parsed;
	} catch (error) {
		return { error: `cannot read ${file}: ${(error as Error).message}` };
	}

	let updated = 0;
	for (const provider of parsed.providers ?? []) {
		if (typeof provider?.name !== "string") continue;
		const providerId = provider.name;
		const accounts = provider.accounts;
		if (!Array.isArray(accounts)) continue;
		for (const account of accounts) {
			if (typeof account !== "object" || account === null) continue;
			const entry = account as Record<string, unknown>;
			if (typeof entry.name !== "string") continue;
			const incoming = updates.get(`${providerId}\u0000${entry.name}`);
			if (!incoming) continue;
			// Only rewrite an inline object. A string form is the user's own `$ENV`
			// or `@file` reference, which must keep working the way they chose.
			const current = entry.credential;
			if (typeof current !== "object" || current === null || Array.isArray(current)) {
				continue;
			}
			const merged = { ...(current as Record<string, unknown>), ...incoming };
			if (JSON.stringify(merged) === JSON.stringify(current)) continue;
			entry.credential = merged;
			updated += 1;
		}
	}

	if (updated === 0) return { updated: 0 };

	// Atomic replace: write beside the target, then rename over it, so a crash
		// mid-write cannot leave a truncated file holding live credentials.
	// The temp name carries the pid: two pi processes writing the same config
	// must not share one temp file, or one of them renames the other's bytes.
	const temp = `${file}.${process.pid}.keyrouter.tmp`;
	const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
	try {
		fs.writeFileSync(temp, serialized, { encoding: "utf-8", mode: 0o600 });
		fs.renameSync(temp, file);
	} catch (error) {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			// best effort cleanup
		}
		return { error: `cannot write ${file}: ${(error as Error).message}` };
	}
	return { updated };
}

/**
 * Write the active entry's name back into `keyrouter.json`, in place.
 *
 * This is what makes rotation survive a session: without it every session
 * restarts on entry #1 and has to rediscover the failures that moved the pool off
 * it. Same safety rules as `writeBackCredentials` — only the one field changes,
 * the rest of the file keeps its order and formatting, the write is atomic, it is
 * skipped when nothing moved, and a failure is reported rather than thrown.
 *
 * A NAME, not an index: the user edits this file, and reordering or inserting
 * entries shifts every index after it. An entry that has since been renamed or
 * deleted simply fails to match at read time and the pool starts at the first
 * entry, which is the correct fallback.
 *
 * @returns the number of pools updated (0 when there was nothing to do)
 */
export function writeBackActive(
	providerName: string,
	entryName: string | undefined,
	home?: string,
): { updated: number } | { error: string } {
	return withConfigWriteLock(configPath(undefined, home), () =>
		writeBackActiveNow(providerName, entryName, home),
	);
}

function writeBackActiveNow(
	providerName: string,
	entryName: string | undefined,
	home?: string,
): { updated: number } | { error: string } {
	const file = configPath(undefined, home);
	let rawText: string;
	let parsed: { providers?: Array<Record<string, unknown>> } & Record<string, unknown>;
	try {
		rawText = fs.readFileSync(file, "utf-8");
		parsed = JSON.parse(rawText) as typeof parsed;
	} catch (error) {
		return { error: `cannot read ${file}: ${(error as Error).message}` };
	}

	let updated = 0;
	for (const provider of parsed.providers ?? []) {
		if (provider?.name !== providerName) continue;
		if (entryName === undefined) {
			// Forget the position (`/keyrouter reset`) rather than store a null, so the
			// field only ever holds a real entry name.
			if (provider.active === undefined) continue;
			delete provider.active;
		} else {
			if (provider.active === entryName) continue;
			provider.active = entryName;
		}
		updated += 1;
		// Only the FIRST pool with this name is edited — see writeBackPoolEntry.
		break;
	}
	if (updated === 0) return { updated: 0 };

	// The temp name carries the pid: two pi processes writing the same config
	// must not share one temp file, or one of them renames the other's bytes.
	const temp = `${file}.${process.pid}.keyrouter.tmp`;
	try {
		fs.writeFileSync(temp, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
		fs.renameSync(temp, file);
	} catch (error) {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			// best effort cleanup
		}
		return { error: `cannot write ${file}: ${(error as Error).message}` };
	}
	return { updated };
}

/**
 * Write a pool's `strategy` back into `keyrouter.json`, in place.
 *
 * `/keyrouter strategy` persists here because a strategy is only useful if the
 * next session starts with it — a change that dies with the process would make
 * the command a lie. Setting `"failover"` DELETES the field rather than writing
 * the word: absent already means failover (`normalizeStrategy`), so the file
 * keeps only what the user actually chose. Same safety rules as the other
 * write-backs — only this one field changes, the write is atomic and skipped
 * when nothing moved, and a failure is reported rather than thrown.
 *
 * @returns the number of pools updated (0 when there was nothing to do)
 */
export function writeBackStrategy(
	providerName: string,
	strategy: RotationStrategy,
	home?: string,
): { updated: number } | { error: string } {
	return withConfigWriteLock(configPath(undefined, home), () =>
		writeBackStrategyNow(providerName, strategy, home),
	);
}

function writeBackStrategyNow(
	providerName: string,
	strategy: RotationStrategy,
	home?: string,
): { updated: number } | { error: string } {
	const file = configPath(undefined, home);
	let rawText: string;
	let parsed: { providers?: Array<Record<string, unknown>> } & Record<string, unknown>;
	try {
		rawText = fs.readFileSync(file, "utf-8");
		parsed = JSON.parse(rawText) as typeof parsed;
	} catch (error) {
		return { error: `cannot read ${file}: ${(error as Error).message}` };
	}

	let updated = 0;
	for (const provider of parsed.providers ?? []) {
		if (provider?.name !== providerName) continue;
		if (strategy === "failover") {
			if (provider.strategy === undefined) continue;
			delete provider.strategy;
		} else {
			if (provider.strategy === strategy) continue;
			provider.strategy = strategy;
		}
		updated += 1;
		// Only the FIRST pool with this name is edited — see writeBackPoolEntry.
		break;
	}
	if (updated === 0) return { updated: 0 };

	// The temp name carries the pid: two pi processes writing the same config
	// must not share one temp file, or one of them renames the other's bytes.
	const temp = `${file}.${process.pid}.keyrouter.tmp`;
	try {
		fs.writeFileSync(temp, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
		fs.renameSync(temp, file);
	} catch (error) {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			// best effort cleanup
		}
		return { error: `cannot write ${file}: ${(error as Error).message}` };
	}
	return { updated };
}

/**
 * Write the top-level `notifications` level back into `keyrouter.json`.
 *
 * Same safety rules as the other write-backs: only this one field changes,
 * the rest of the file keeps its order and 2-space formatting, the write is
 * atomic, it is skipped when nothing moved, and a failure is reported rather
 * than thrown.
 *
 * @returns 1 when the level changed, 0 when it was already current
 */
export function writeBackNotifications(
	level: NotificationLevel,
	home?: string,
): { updated: number } | { error: string } {
	return withConfigWriteLock(configPath(undefined, home), () =>
		writeBackNotificationsNow(level, home),
	);
}

function writeBackNotificationsNow(
	level: NotificationLevel,
	home?: string,
): { updated: number } | { error: string } {
	const file = configPath(undefined, home);
	let rawText: string;
	try {
		rawText = fs.readFileSync(file, "utf-8");
	} catch (error) {
		return { error: `cannot read ${file}: ${(error as Error).message}` };
	}

	let parsed: Record<string, unknown>;
	try {
		const value: unknown = JSON.parse(rawText);
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			return { error: `${file} is not a JSON object` };
		}
		parsed = value as Record<string, unknown>;
	} catch {
		// Do not include the parser's message: it may quote part of the file,
		// which can contain credentials.
		return { error: `cannot parse ${file} as JSON` };
	}

	if (parsed.notifications === level) return { updated: 0 };
	parsed.notifications = level;

	// The temp name carries the pid: two pi processes writing the same config
	// must not share one temp file, or one of them renames the other's bytes.
	const temp = `${file}.${process.pid}.keyrouter.tmp`;
	try {
		fs.writeFileSync(temp, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
		fs.renameSync(temp, file);
	} catch (error) {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			// best effort cleanup
		}
		return { error: `cannot write ${file}: ${(error as Error).message}` };
	}
	return { updated: 1 };
}

type ExternalPoolReference =
	| { kind: "environment"; target: string }
	| { kind: "file"; target: string };

/**
 * Detect an external source in a RAW pool field.
 *
 * The normalized config has already expanded these references, so this check is
 * deliberately done against the string still present in the file. An OAuth
 * credential may be stored in `$ENV` / `${ENV}` / `@file`; an API-key value may
 * use the same environment-variable forms. Those sources belong to the user and
 * must not be replaced with an inline secret by an in-place update.
 */
function externalPoolReference(raw: unknown): ExternalPoolReference | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (trimmed.startsWith("@")) {
		return { kind: "file", target: trimmed.slice(1).trim() || trimmed };
	}
	// Match one environment reference, but not the escaped `$$NAME` form.
	const match = /(?<!\$)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(trimmed);
	const variable = match?.[1] ?? match?.[2];
	return variable ? { kind: "environment", target: variable } : undefined;
}

/** Explain why an external-backed entry cannot be updated in place. */
function externalReferenceError(
	providerName: string,
	entryName: string,
	field: "value" | "credential",
	reference: ExternalPoolReference,
): string {
	const source =
		reference.kind === "environment"
			? `environment variable "${reference.target}"`
			: `file "${reference.target}"`;
	const action = reference.kind === "environment" ? "update that environment variable instead" : "update that file instead";
	return `refusing to update "${entryName}" in "${providerName}": ${field} is stored in ${source}; ${action}`;
}

/**
 * Choose a unique name for a generated pool entry.
 *
 * A readable identity can already be in use. Keep the readable base and add the
 * first free numeric suffix (`name-2`, `name-3`, ...) rather than silently
 * replacing or skipping the generated name.
 */
export function uniquePoolEntryName(
	base: string,
	existingNames: readonly string[],
): { name: string; adjusted: boolean } {
	const wanted = base.trim() || "entry";
	// Names that differ only in case are the same name to the user, so they
	// collide: adding "Work" next to "work" would make every later lookup
	// ambiguous.
	const taken = new Set(existingNames.map((name) => name.toLowerCase()));
	const wantedKey = wanted.toLowerCase();
	if (!taken.has(wantedKey)) return { name: wanted, adjusted: false };
	let suffix = 2;
	while (taken.has(`${wantedKey}-${suffix}`)) suffix += 1;
	return { name: `${wanted}-${suffix}`, adjusted: true };
}

/**
 * Add, update, or remove ONE entry of a pool, in place.
 *
 * This is what the guided `/keyrouter add` and `/keyrouter remove` commands
 * write through. Same safety rules as the other write-backs: only the pool's
 * own entry list changes, every other field keeps its value and its order (the
 * file is written back as two-space JSON), the write is atomic, it is skipped
 * when nothing changed, and a failure is reported rather than thrown.
 *
 * The entry is written in the form the pool already uses: a `keys` pool gets
 * `{name, value}`, an `accounts` pool gets `{name, credential}`. A pool with
 * neither list is left alone — a command does not invent a pool that the
 * config file does not have. An `update` changes only the named entry's value
 * or credential; an external `$ENV` / `${ENV}` / `@file` source is refused.
 *
 * @returns the number of pools updated (0 when there was nothing to do)
 */
export function writeBackPoolEntry(
	providerName: string,
	action: "add" | "update" | "remove",
	entry: { name: string; value?: string; credential?: OAuthCredential },
	home?: string,
): { updated: number } | { error: string } {
	return withConfigWriteLock(configPath(undefined, home), () =>
		writeBackPoolEntryNow(providerName, action, entry, home),
	);
}

function writeBackPoolEntryNow(
	providerName: string,
	action: "add" | "update" | "remove",
	entry: { name: string; value?: string; credential?: OAuthCredential },
	home?: string,
): { updated: number } | { error: string } {
	const file = configPath(undefined, home);
	let rawText: string;
	let parsed: { providers?: Array<Record<string, unknown>> } & Record<string, unknown>;
	try {
		rawText = fs.readFileSync(file, "utf-8");
		parsed = JSON.parse(rawText) as typeof parsed;
	} catch (error) {
		return { error: `cannot read ${file}: ${(error as Error).message}` };
	}

	let updated = 0;
	for (const provider of parsed.providers ?? []) {
		if (provider?.name !== providerName) continue;
		const keys = Array.isArray(provider.keys)
			? (provider.keys as Array<Record<string, unknown>>)
			: undefined;
		const accounts = Array.isArray(provider.accounts)
			? (provider.accounts as Array<Record<string, unknown>>)
			: undefined;
		const list = keys ?? accounts;
		if (!list) continue;

		if (action === "add") {
			if (list.some((item) => item?.name === entry.name)) continue;
			if (keys) {
				if (typeof entry.value !== "string") continue;
				list.push({ name: entry.name, value: entry.value });
			} else {
				if (!entry.credential) continue;
				list.push({ name: entry.name, credential: entry.credential });
				// An account captured from pi's own store becomes the pool's active
				// account: the user signed into it on purpose, and the reload that
				// follows must not switch pi back to the account it had before.
				provider.active = entry.name;
			}
		} else if (action === "update") {
			const item = list.find((candidate) => candidate?.name === entry.name);
			if (!item) continue;
			if (keys) {
				if (typeof entry.value !== "string") continue;
				if (typeof item.value !== "string") {
					return { error: `entry "${entry.name}" in "${providerName}" has no inline value to update` };
				}
				const reference = externalPoolReference(item.value);
				if (reference) {
					return { error: externalReferenceError(providerName, entry.name, "value", reference) };
				}
				if (item.value === entry.value) continue;
				item.value = entry.value;
			} else {
				if (!entry.credential) continue;
				const reference = externalPoolReference(item.credential);
				if (reference) {
					return { error: externalReferenceError(providerName, entry.name, "credential", reference) };
				}
				if (typeof item.credential !== "object" || item.credential === null || Array.isArray(item.credential)) {
					return { error: `entry "${entry.name}" in "${providerName}" has no inline credential to update` };
				}
				if (JSON.stringify(item.credential) === JSON.stringify(entry.credential)) continue;
				item.credential = entry.credential;
				// Same for an account whose credential was just refreshed: pi is
				// logged into it right now, so it stays the active one.
				provider.active = entry.name;
			}
		} else {
			const index = list.findIndex((item) => item?.name === entry.name);
			if (index < 0) continue;
			list.splice(index, 1);
			// The saved position may have pointed at the entry that just went away:
			// forget it rather than leave a name that resolves to nothing.
			if (provider.active === entry.name) delete provider.active;
		}
		updated += 1;
		// Only the FIRST pool with this name is edited. Two pools sharing a name
		// are a config mistake, and touching both would change a pool the user
		// did not name.
		break;
	}
	if (updated === 0) return { updated: 0 };

	// The temp name carries the pid: two pi processes writing the same config
	// must not share one temp file, or one of them renames the other's bytes.
	const temp = `${file}.${process.pid}.keyrouter.tmp`;
	try {
		fs.writeFileSync(temp, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 });
		fs.renameSync(temp, file);
	} catch (error) {
		try {
			fs.rmSync(temp, { force: true });
		} catch {
			// best effort cleanup
		}
		return { error: `cannot write ${file}: ${(error as Error).message}` };
	}
	return { updated };
}

export function defaultConfig(): KeyRouterConfig {
	return {
		providers: [],
		maxRetries: 3,
		cooldownMs: 60_000,
		overloadedCooldownMs: 30_000,
		notifications: "all" satisfies NotificationLevel,
	};
}

/**
 * Resolve the config path. Default is pi's agent dir (`getAgentDir()`, so
 * `PI_CODING_AGENT_DIR` is honoured) — user-level, never project-scoped (keys
 * are global credentials). `PI_KEYROUTER_CONFIG` overrides it, which is what
 * the test suite uses.
 *
 * @param _cwd ignored — config is always user-level
 * @param _home ignored — the path follows pi's agent dir; override it with
 *   `PI_KEYROUTER_CONFIG` instead
 */
export function configPath(_cwd?: string, _home?: string): string {
	const override = process.env["PI_KEYROUTER_CONFIG"] || undefined;
	if (override) return override;
	return path.join(getAgentDir(), "pi-keyrouter.json");
}

/** Directory (inside pi's extensions dir) that holds the lease files. */
const LEASE_DIR_NAME = ".pi-keyrouter-leases";

/**
 * The directory that holds the lease files (entry claims, provider sweep
 * claims, and the config write lock).
 *
 * It lives inside pi's extensions directory under a dot-prefixed name: hidden
 * by default, and ignored by pi's extension discovery (it holds no entry
 * points), so the agent dir root stays pi's own. The leases describe the same
 * pool as the config, so they follow the same agent dir — `PI_CODING_AGENT_DIR`
 * moves both, while `PI_KEYROUTER_CONFIG` moves only the config file.
 */
export function leaseDir(): string {
	return path.join(getAgentDir(), "extensions", LEASE_DIR_NAME);
}

/** The config location before the move into pi's agent dir. */
export function legacyConfigPath(home?: string): string {
	return path.join(home ?? os.homedir(), ".pi", "keyrouter.json");
}

/**
 * True when a config still sits at the legacy location and the current one has
 * no file yet — i.e. `migrateLegacyConfig` has something to move.
 *
 * `PI_KEYROUTER_CONFIG` opts out entirely: an explicit override means "use
 * exactly this file", so the legacy file is never touched. This is also what
 * keeps the test suite hermetic.
 *
 * @param home override home dir (for testing)
 */
export function needsLegacyConfigMigration(home?: string): boolean {
	if (process.env["PI_KEYROUTER_CONFIG"]) return false;
	if (fs.existsSync(configPath())) return false;
	return fs.existsSync(legacyConfigPath(home));
}

/**
 * Move the config from the legacy location to the current one, so an updated
 * install keeps its pools without a hand edit. A rename keeps every file
 * property; paths on different filesystems (a `PI_CODING_AGENT_DIR` on another
 * mount) cannot rename, so that falls back to a copy and leaves the original
 * in place. Returns true when the config sits at the new location afterwards.
 *
 * @param home override home dir (for testing)
 */
export function migrateLegacyConfig(home?: string): boolean {
	if (!needsLegacyConfigMigration(home)) return false;
	const from = legacyConfigPath(home);
	const to = configPath();
	try {
		fs.mkdirSync(path.dirname(to), { recursive: true });
		try {
			fs.renameSync(from, to);
		} catch {
			// Cross-device rename failed: copy instead. The copy cannot inherit the
			// original's mode, so tighten it the way keyrouter's own writes do.
			fs.copyFileSync(from, to);
			fs.chmodSync(to, 0o600);
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * Path displayed in error messages / /keyrouter status so the user can see
 * exactly where we're looking.
 */
export function configSearchPaths(): string[] {
	return [configPath()];
}

export function loadConfig(_cwd?: string, home?: string): KeyRouterConfig {
	const file = configPath(undefined, home);
	if (!fs.existsSync(file)) return defaultConfig();
	try {
		const raw = fs.readFileSync(file, "utf-8");
		const parsed = JSON.parse(raw) as Partial<KeyRouterConfig>;
		return normalize(parsed);
	} catch {
		// bad config — fall through to default
		return defaultConfig();
	}
}

export const STRATEGIES: ReadonlySet<string> = new Set([
	"failover",
	"round-robin",
	"stalest-first",
	"random",
	"quota-first",
]);

/**
 * Resolve a pool's `strategy`. The default is "failover" — the historical
 * behavior — so an absent or mistyped value never changes rotation for a pool
 * whose owner did not ask for it. `stalest-first` orders accounts by token
 * expiry, which a `keys` pool does not have; rather than silently keeping the
 * default, it degrades to the closest intent (spread usage) with a warning.
 *
 * `quota-first` orders entries by the provider's OWN reset instant, not by a
 * token, so it is meaningful on BOTH pool kinds — `stalest-first`'s keys-pool
 * objection never applies to it. What it needs instead is a `quota` block, so
 * `opts.hasQuota` is what gates it; a pool without one degrades to
 * "round-robin" for the same reason as above: the requested ordering cannot be
 * computed, so spread the load instead. A block is also SUFFICIENT: the probe
 * rule reads every entry once before it settles into refreshing only the entry
 * in effect (see `refreshQuota`), so the ordering is never left comparing one
 * number against nothing.
 *
 * `opts.quota` is the block itself, for callers that hold it: its presence
 * answers the same question as `opts.hasQuota`, and an explicit `false` wins.
 */
export function normalizeStrategy(
	raw: unknown,
	kind: PoolKind,
	poolName: string,
	warnings: string[],
	opts?: { hasQuota?: boolean; quota?: QuotaConfig },
): RotationStrategy {
	if (raw === undefined) return "failover";
	if (typeof raw === "string" && STRATEGIES.has(raw)) {
		if (raw === "stalest-first" && kind === "keys") {
			warnings.push(
				`"${poolName}": "stalest-first" orders accounts by token expiry, which a "keys" pool does not have — using "round-robin".`,
			);
			return "round-robin";
		}
		// The block itself answers presence too, so a caller holding the block need
		// not repeat `hasQuota`; an explicit `false` still wins.
		const hasQuota = opts?.hasQuota ?? (opts?.quota !== undefined);
		if (raw === "quota-first" && !hasQuota) {
			warnings.push(
				`"${poolName}": "quota-first" orders entries by a quota reading, but this pool declares no "quota" block — using "round-robin".`,
			);
			return "round-robin";
		}
		return raw as RotationStrategy;
	}
	warnings.push(
		`"${poolName}": ${JSON.stringify(raw)} is not one of "failover", "round-robin", "stalest-first", "random", "quota-first" — using "failover".`,
	);
	return "failover";
}

/** Reasons that a provider may extend with custom error patterns. */
const ROTATION_TRIGGER_REASONS: ReadonlySet<string> = new Set([
	"rate-limited",
	"unauthorized",
	"quota",
]);

/**
 * Validate provider-specific rotation patterns. A malformed pattern is ignored
 * with a warning rather than taking down the whole pool.
 */
export function normalizeRotationTriggers(
	raw: unknown,
	poolName: string,
	warnings: string[],
): RotationTriggers | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		warnings.push(`"${poolName}": "rotationTriggers" must be an object — ignored.`);
		return undefined;
	}

	const triggers: RotationTriggers = {};
	for (const [reason, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!ROTATION_TRIGGER_REASONS.has(reason)) {
			warnings.push(
				`"${poolName}": "rotationTriggers.${reason}" is not a valid rotation reason — ignored.`,
			);
			continue;
		}
		if (!Array.isArray(value)) {
			warnings.push(`"${poolName}": "rotationTriggers.${reason}" must be an array — ignored.`);
			continue;
		}

		const patterns: string[] = [];
		for (const pattern of value) {
			if (typeof pattern !== "string" || pattern.trim().length === 0) {
				warnings.push(
					`"${poolName}": "rotationTriggers.${reason}" contains a non-string or empty pattern — ignored.`,
				);
				continue;
			}
			try {
				new RegExp(pattern, "i");
				patterns.push(pattern);
			} catch {
				warnings.push(
					`"${poolName}": "rotationTriggers.${reason}" contains an invalid regular expression — ignored.`,
				);
			}
		}
		if (patterns.length > 0) triggers[reason as RotationTriggerReason] = patterns;
	}
	return Object.keys(triggers).length > 0 ? triggers : undefined;
}

/** Sources a quota block may read from. */
const QUOTA_SOURCES: ReadonlySet<string> = new Set(["headers", "endpoint"]);
/** Closed enums of a quota block: every one of them has a documented default. */
const QUOTA_KINDS: ReadonlySet<string> = new Set(["window", "balance", "count"]);
const QUOTA_UNITS: ReadonlySet<string> = new Set([
	"percent",
	"ratio",
	"requests",
	"tokens",
	"usd",
	"credits",
	"count",
]);
const QUOTA_RESET_FORMATS: ReadonlySet<string> = new Set([
	"auto",
	"iso",
	"epochSec",
	"epochMs",
	"duration",
	"date",
]);
const QUOTA_SCALES: ReadonlySet<string> = new Set(["ratio", "percent"]);
const QUOTA_METHODS: ReadonlySet<string> = new Set(["GET", "POST"]);
const QUOTA_AUTH_FROM: ReadonlySet<string> = new Set(["key", "oauth", "env", "none"]);

/** The bucket fields that hold a path into a document or a header map. */
const QUOTA_PATH_FIELDS = [
	"used",
	"limit",
	"remaining",
	"usedPct",
	"resetAt",
	"unlimited",
	"exhausted",
] as const;

/**
 * Template tokens the renderer answers itself, so a custom `fields` name may not
 * take one over. A token has to mean exactly one thing: if `fields.usedPct` were
 * allowed, `{{primary.usedPct}}` would sometimes be a metric and sometimes a
 * provider number, and neither the user nor the ordering code could tell which.
 * Kept beside `quota.ts`'s reader rather than derived from it, because this is the
 * list a CONFIG is judged against and it must be readable without following a
 * switch statement.
 */
const RESERVED_QUOTA_FIELDS: ReadonlySet<string> = new Set([
	"usedPct",
	"bar",
	"used",
	"limit",
	"remaining",
	"resetIn",
	"resetAt",
	"id",
	"unit",
	"kind",
	"exhausted",
	"unlimited",
	"count",
]);

/**
 * The bucket keys this loader reads itself. Everything else is a custom field.
 *
 * Kept as one set so the rule is invisible where it matters: a bucket key the
 * loader does not recognise is a value to carry to the status line, not a
 * mistake. That is what lets `"requests": "req_used"` sit beside `"usedPct"`
 * and be rendered as `{{free.requests}}` without the loader knowing the word
 * `requests` at all.
 */
/**
 * The names a status token can address.
 *
 * A token is matched by the renderer's `[A-Za-z0-9_.-]+` and split on its FIRST
 * dot, so a name outside this alphabet is unreachable, and one containing a dot is
 * read as `bucket id` + `field` — the same spelling a dotted bucket id uses.
 * Refusing both at load is the difference between a warning now and a token that
 * silently never renders.
 */
const QUOTA_FIELD_NAME = /^[A-Za-z0-9_-]+$/;

const KNOWN_QUOTA_BUCKET_KEYS: ReadonlySet<string> = new Set([
	...QUOTA_PATH_FIELDS,
	"id",
	"primary",
	"kind",
	"unit",
	"resetFormat",
	"scale",
	"pick",
]);

/**
 * Longest probe a config may ask for. A probe that outlives the turn it was
 * started for is a leaked socket and nothing else, so the cap is enforced here
 * rather than trusted to the user's number.
 */
const MAX_QUOTA_TIMEOUT_MS = 60_000;

/** Most probes one pass may run side by side. Mirrors `MAX_CONCURRENCY` in quota.ts. */
const MAX_QUOTA_CONCURRENCY = 32;

/**
 * Collect a bucket's custom fields: every key the loader does not read itself.
 *
 * `"requests": "req_used"` and `"models": "models"` become custom fields without
 * the loader knowing either word — the config declaration and the template token
 * share one name, and nothing in between is provider-aware. Paths are validated
 * exactly like a metric's (same grammar, same fallback list), because the same
 * walker reads them.
 *
 * Two refusals, both with a warning, because each would make a token ambiguous:
 * a name the renderer already answers (see `RESERVED_QUOTA_FIELDS`), and a value
 * that is not a path. A name whose path merely resolves to nothing is NOT an
 * error — the provider may simply not report it in this response.
 */
function normalizeQuotaFields(
	entry: Record<string, unknown>,
	where: string,
	poolName: string,
	warnings: string[],
): Record<string, QuotaPath> | undefined {
	const fields: Record<string, QuotaPath> = {};
	for (const [name, raw] of Object.entries(entry)) {
		if (KNOWN_QUOTA_BUCKET_KEYS.has(name)) continue;
		if (name.trim() === "") {
			warnings.push(`"${poolName}": "${where}" has a field with an empty name — ignored.`);
			continue;
		}
		if (!QUOTA_FIELD_NAME.test(name)) {
			warnings.push(
				`"${poolName}": "${where}.${name}" can never be written as a status token (use letters, digits, "-" and "_"; a dot is read as the bucket separator) — ignored.`,
			);
			continue;
		}
		if (name in Object.prototype) {
			warnings.push(
				`"${poolName}": "${where}.${name}" collides with a built-in JavaScript object member, so it could never be read back — ignored.`,
			);
			continue;
		}
		if (RESERVED_QUOTA_FIELDS.has(name)) {
			warnings.push(
				`"${poolName}": "${where}.${name}" is a token the status line already answers — ignored, the built-in wins.`,
			);
			continue;
		}
		const path = normalizeQuotaPath(raw, `${where}.${name}`, poolName, warnings);
		if (path !== undefined) fields[name] = path;
	}
	return Object.keys(fields).length > 0 ? fields : undefined;
}

/**
 * Validate one closed enum field of a quota block.
 *
 * An invalid value is OMITTED rather than fatal: every one of these fields has a
 * documented default that the reader applies for an absent value (`kind`
 * "window", `resetFormat` "auto", `method` "GET", `unit` and `authFrom`
 * derived from the pool), so a typo costs the user one behavior instead of the
 * whole pool's usage numbers.
 */
function quotaEnum<T extends string>(
	value: unknown,
	label: string,
	allowed: ReadonlySet<string>,
	poolName: string,
	warnings: string[],
): T | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string" && allowed.has(value)) return value as T;
	const options = [...allowed].map((option) => JSON.stringify(option)).join(", ");
	warnings.push(`"${poolName}": "${label}" is not one of ${options} — using the default.`);
	return undefined;
}

/**
 * Validate one `QuotaPath`: a dotted path, or a list of fallbacks tried in
 * order (the first that resolves wins).
 *
 * A blank path is dropped instead of stored: it would resolve nothing and the
 * bucket would report a fake zero, which is worse than reporting nothing at all.
 */
function normalizeQuotaPath(
	value: unknown,
	label: string,
	poolName: string,
	warnings: string[],
): QuotaPath | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed) return trimmed;
		warnings.push(`"${poolName}": "${label}" is an empty path — ignored.`);
		return undefined;
	}
	if (Array.isArray(value)) {
		const paths: string[] = [];
		let dropped = 0;
		for (const entry of value) {
			if (typeof entry !== "string" || !entry.trim()) {
				dropped++;
				warnings.push(`"${poolName}": "${label}" contains a non-string or empty path — ignored.`);
				continue;
			}
			paths.push(entry.trim());
		}
		if (paths.length === 0) {
			if (dropped === 0) warnings.push(`"${poolName}": "${label}" is an empty list — ignored.`);
			return undefined;
		}
		return paths;
	}
	warnings.push(`"${poolName}": "${label}" must be a string or an array of strings — ignored.`);
	return undefined;
}

/**
 * Validate a `Record<string, string>`: a header alias map (`quota.headers`) or
 * a set of static probe headers (`endpoint.headers`). An empty value is dropped
 * — it would send a header with no name or no content.
 */
function normalizeQuotaStringMap(
	value: unknown,
	label: string,
	poolName: string,
	warnings: string[],
): Record<string, string> | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		warnings.push(`"${poolName}": "${label}" must be an object of string values — ignored.`);
		return undefined;
	}
	const map: Record<string, string> = {};
	let dropped = 0;
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry !== "string" || !entry.trim()) {
			dropped++;
			warnings.push(`"${poolName}": "${label}.${key}" must be a non-empty string — ignored.`);
			continue;
		}
		map[key] = entry.trim();
	}
	if (Object.keys(map).length === 0) {
		if (dropped === 0) warnings.push(`"${poolName}": "${label}" is empty — ignored.`);
		return undefined;
	}
	return map;
}

/**
 * Validate a bucket's `pick`: which property of an array element must hold which
 * value, so one element can be selected out of a list (DeepSeek's
 * `balance_infos` keyed by currency, Gemini's `buckets` keyed by model id).
 */
function normalizeQuotaPick(
	value: unknown,
	label: string,
	poolName: string,
	warnings: string[],
): Record<string, string | number> | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		warnings.push(`"${poolName}": "${label}" must be an object — ignored.`);
		return undefined;
	}
	const pick: Record<string, string | number> = {};
	let dropped = 0;
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry === "string" || (typeof entry === "number" && Number.isFinite(entry))) {
			pick[key] = entry;
			continue;
		}
		dropped++;
		warnings.push(`"${poolName}": "${label}.${key}" must be a string or a number — ignored.`);
	}
	if (Object.keys(pick).length === 0) {
		if (dropped === 0) warnings.push(`"${poolName}": "${label}" is empty — ignored.`);
		return undefined;
	}
	return pick;
}

/**
 * Validate `quota.endpoint.onerror`.
 *
 * Token by token, like every other list here: a step that is not in the grammar is
 * dropped with a warning that names it, and a policy left with no usable step is
 * dropped whole (a retry policy with nothing to do would only look configured).
 * Absent `retryUsing` is left absent: the reader applies the default (["wait"]).
 */
function normalizeQuotaOnError(
	value: unknown,
	poolName: string,
	warnings: string[],
): QuotaOnErrorConfig | undefined {
	const where = "quota.endpoint.onerror";
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		warnings.push(`"${poolName}": "${where}" must be an object — ignored.`);
		return undefined;
	}
	const input = value as Record<string, unknown>;
	const onerror: QuotaOnErrorConfig = {};

	if (input.maxRetries !== undefined) {
		const retries = input.maxRetries;
		if (typeof retries !== "number" || !Number.isFinite(retries)) {
			warnings.push(`"${poolName}": "${where}.maxRetries" must be a number — using the default (0).`);
		} else if (retries < 0) {
			warnings.push(`"${poolName}": "${where}.maxRetries" is ${retries}, below 0 — clamped to 0.`);
			onerror.maxRetries = 0;
		} else if (retries > MAX_ONERROR_RETRIES) {
			warnings.push(
				`"${poolName}": "${where}.maxRetries" is ${retries}, above the ${MAX_ONERROR_RETRIES} cap — clamped.`,
			);
			onerror.maxRetries = MAX_ONERROR_RETRIES;
		} else {
			onerror.maxRetries = Math.floor(retries);
		}
	}

	if (input.maxWaitMs !== undefined) {
		const wait = input.maxWaitMs;
		if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) {
			warnings.push(
				`"${poolName}": "${where}.maxWaitMs" must be a non-negative number — using the default.`,
			);
		} else if (wait > MAX_ONERROR_WAIT_MS) {
			warnings.push(
				`"${poolName}": "${where}.maxWaitMs" is ${wait}, above the ${MAX_ONERROR_WAIT_MS} ms cap — clamped.`,
			);
			onerror.maxWaitMs = MAX_ONERROR_WAIT_MS;
		} else {
			onerror.maxWaitMs = Math.floor(wait);
		}
	}

	if (input.retryUsing !== undefined) {
		if (!Array.isArray(input.retryUsing)) {
			warnings.push(`"${poolName}": "${where}.retryUsing" must be an array of strings — ignored.`);
		} else {
			const steps: string[] = [];
			for (const [index, token] of (input.retryUsing as unknown[]).entries()) {
				const text = typeof token === "string" ? token.trim() : "";
				if (text !== "" && parseRetryStep(text) !== undefined) {
					steps.push(text);
					continue;
				}
				warnings.push(
					`"${poolName}": "${where}.retryUsing[${index}]" is ${JSON.stringify(token)}, which is not "direct", "wait" or "wait:<duration>" (for example "wait:30s") — ignored.`,
				);
			}
			if (steps.length === 0) {
				warnings.push(`"${poolName}": "${where}.retryUsing" names no usable step — onerror is ignored.`);
				return undefined;
			}
			onerror.retryUsing = steps;
		}
	}
	return onerror;
}

/**
 * Validate `quota.endpoint`.
 *
 * Returns `undefined` when the block cannot produce a request at all (missing
 * `url`, wrong shape), which is the caller's signal to drop the "endpoint"
 * source: keeping a source that probes nothing would only turn every probe into
 * a mystery failure. Every other field degrades in place.
 */
function normalizeQuotaEndpoint(
	value: unknown,
	poolName: string,
	warnings: string[],
): QuotaEndpointConfig | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		warnings.push(`"${poolName}": "quota.endpoint" must be an object — ignored.`);
		return undefined;
	}
	const input = value as Record<string, unknown>;
	const url = typeof input.url === "string" ? input.url.trim() : "";
	if (!url) {
		warnings.push(`"${poolName}": "quota.endpoint.url" must be a non-empty string — ignored.`);
		return undefined;
	}

	const endpoint: QuotaEndpointConfig = { url };

	const method = quotaEnum<"GET" | "POST">(
		input.method,
		"quota.endpoint.method",
		QUOTA_METHODS,
		poolName,
		warnings,
	);
	if (method !== undefined) endpoint.method = method;
	const authFrom = quotaEnum<"key" | "oauth" | "env" | "none">(
		input.authFrom,
		"quota.endpoint.authFrom",
		QUOTA_AUTH_FROM,
		poolName,
		warnings,
	);
	if (authFrom !== undefined) endpoint.authFrom = authFrom;
	// `scope` is gone: how much of a pool is read is no longer configuration, it is
	// the probe rule itself — every entry once, then only the entry in effect (see
	// `refreshQuota` in index.ts). Users wrote it, so a pool that still carries one
	// is TOLD the field does nothing instead of being left with a knob that no
	// longer turns; nothing else about the block changes.
	if (input.scope !== undefined) {
		warnings.push(
			`"${poolName}": "quota.endpoint.scope" was removed and is ignored — every entry of the pool is now read once, and only the entry in effect is refreshed after that.`,
		);
	}

	if (input.authEnv !== undefined) {
		if (typeof input.authEnv === "string" && input.authEnv.trim()) {
			endpoint.authEnv = input.authEnv.trim();
		} else {
			warnings.push(`"${poolName}": "quota.endpoint.authEnv" must be a non-empty string — ignored.`);
		}
	}
	if (input.authHeader !== undefined) {
		if (typeof input.authHeader === "string" && input.authHeader.trim()) {
			endpoint.authHeader = input.authHeader.trim();
		} else {
			warnings.push(
				`"${poolName}": "quota.endpoint.authHeader" must be a non-empty string — ignored.`,
			);
		}
	}
	if (input.authPrefix !== undefined) {
		// NOT trimmed: an empty prefix is a real setting (send the credential raw),
		// and the default carries a significant trailing space ("Bearer ").
		if (typeof input.authPrefix === "string") {
			endpoint.authPrefix = input.authPrefix;
		} else {
			warnings.push(`"${poolName}": "quota.endpoint.authPrefix" must be a string — ignored.`);
		}
	}
	if (endpoint.authFrom === "env" && endpoint.authEnv === undefined) {
		warnings.push(
			`"${poolName}": "quota.endpoint.authFrom" is "env" but "authEnv" names no variable — the probe cannot send a credential.`,
		);
	}

	const headers = normalizeQuotaStringMap(
		input.headers,
		"quota.endpoint.headers",
		poolName,
		warnings,
	);
	if (headers !== undefined) endpoint.headers = headers;

	if (input.body !== undefined) {
		if (endpoint.method === "POST") {
			endpoint.body = input.body;
		} else {
			warnings.push(
				`"${poolName}": "quota.endpoint.body" is only sent with method "POST" — ignored.`,
			);
		}
	}

	if (input.timeoutMs !== undefined) {
		const timeout = input.timeoutMs;
		if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
			warnings.push(
				`"${poolName}": "quota.endpoint.timeoutMs" must be a positive number — using the default.`,
			);
		} else if (timeout > MAX_QUOTA_TIMEOUT_MS) {
			warnings.push(
				`"${poolName}": "quota.endpoint.timeoutMs" is ${timeout}, above the ${MAX_QUOTA_TIMEOUT_MS} ms cap — clamped.`,
			);
			endpoint.timeoutMs = MAX_QUOTA_TIMEOUT_MS;
		} else {
			endpoint.timeoutMs = timeout;
		}
	}

	if (input.concurrency !== undefined) {
		const concurrency = input.concurrency;
		if (typeof concurrency !== "number" || !Number.isFinite(concurrency)) {
			warnings.push(
				`"${poolName}": "quota.endpoint.concurrency" must be a number — using the default.`,
			);
		} else if (concurrency < 0) {
			warnings.push(
				`"${poolName}": "quota.endpoint.concurrency" is ${concurrency}, below 1 — clamped to 1 (serial).`,
			);
			endpoint.concurrency = 1;
		} else if (concurrency > MAX_QUOTA_CONCURRENCY) {
			warnings.push(
				`"${poolName}": "quota.endpoint.concurrency" is ${concurrency}, above the ${MAX_QUOTA_CONCURRENCY} cap — clamped.`,
			);
			endpoint.concurrency = MAX_QUOTA_CONCURRENCY;
		} else {
			// 0 is the documented spelling of "serial", so it is not worth a warning; a
			// fraction is floored (2.9 -> 2) and anything that floors below 1 is serial.
			endpoint.concurrency = Math.max(1, Math.floor(concurrency));
		}
	}

	if (input.ttlMs !== undefined) {
		const ttl = input.ttlMs;
		if (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl < 0) {
			warnings.push(
				`"${poolName}": "quota.endpoint.ttlMs" must be a non-negative number — using the default.`,
			);
		} else {
			endpoint.ttlMs = ttl;
		}
	}

	if (input.onerror !== undefined) {
		const onerror = normalizeQuotaOnError(input.onerror, poolName, warnings);
		if (onerror !== undefined) endpoint.onerror = onerror;
	}

	return endpoint;
}

/**
 * Validate a pool's `quota` block.
 *
 * Same rule as `normalizeRotationTriggers`: never throw, and never take the pool
 * down over a typo. A malformed FIELD is dropped or defaulted, a bucket that
 * reads no metric is dropped, and a block left with no usable source or no
 * usable bucket is ignored entirely — the pool then learns about its limits from
 * 429s alone, exactly as it did before this feature existed.
 *
 * The asymmetry is deliberate: a bucket cost the user real thought to write, so
 * a bad `kind`/`unit`/`resetFormat`/`scale` falls back to its documented default
 * and the bucket survives; a path that resolves nothing is dropped, because a
 * bucket cannot report anything useful without one.
 */
export function normalizeQuota(
	raw: unknown,
	poolName: string,
	warnings: string[],
): QuotaConfig | undefined {
	if (raw === undefined) return undefined;
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		warnings.push(`"${poolName}": "quota" must be an object — ignored.`);
		return undefined;
	}
	const input = raw as Record<string, unknown>;

	// Sources. `from` is the one field with no default: a block that does not say
	// WHERE its numbers come from cannot be guessed at.
	const declared = typeof input.from === "string" ? [input.from] : input.from;
	if (!Array.isArray(declared)) {
		warnings.push(
			`"${poolName}": "quota.from" must be "headers", "endpoint" or a list of them — the quota block is ignored.`,
		);
		return undefined;
	}
	const sources: QuotaSource[] = [];
	for (const entry of declared) {
		if (typeof entry === "string" && QUOTA_SOURCES.has(entry)) {
			// Deduped: the reader resolves a source once, so a duplicate could only
			// show up as a doubled probe.
			const source = entry as QuotaSource;
			if (!sources.includes(source)) sources.push(source);
			continue;
		}
		warnings.push(
			`"${poolName}": "quota.from" contains ${JSON.stringify(entry)}, which is not "headers" or "endpoint" — ignored.`,
		);
	}
	if (sources.length === 0) {
		warnings.push(`"${poolName}": "quota.from" names no usable source — the quota block is ignored.`);
		return undefined;
	}

	let endpoint: QuotaEndpointConfig | undefined;
	if (sources.includes("endpoint")) {
		endpoint = normalizeQuotaEndpoint(input.endpoint, poolName, warnings);
		if (endpoint === undefined) {
			warnings.push(
				`"${poolName}": "quota.from" includes "endpoint" but the endpoint is unusable — dropping that source.`,
			);
			sources.splice(sources.indexOf("endpoint"), 1);
		}
	} else if (input.endpoint !== undefined) {
		warnings.push(
			`"${poolName}": "quota.endpoint" is set but "quota.from" does not include "endpoint" — ignored.`,
		);
	}

	// The headers map is not decoration: bucket paths address the ALIASES it
	// declares, so without it the source can resolve exactly nothing.
	let headers: Record<string, string> | undefined;
	if (sources.includes("headers")) {
		headers = normalizeQuotaStringMap(input.headers, "quota.headers", poolName, warnings);
		if (headers === undefined) {
			warnings.push(
				`"${poolName}": "quota.from" includes "headers" but "quota.headers" maps no header name — dropping that source.`,
			);
			sources.splice(sources.indexOf("headers"), 1);
		}
	} else if (input.headers !== undefined) {
		warnings.push(
			`"${poolName}": "quota.headers" is set but "quota.from" does not include "headers" — ignored.`,
		);
	}

	const declaredBuckets = input.quotas;
	if (!Array.isArray(declaredBuckets) || declaredBuckets.length === 0) {
		warnings.push(
			`"${poolName}": "quota.quotas" must be a non-empty array — the quota block is ignored.`,
		);
		return undefined;
	}

	const quotas: QuotaBucketConfig[] = [];
	const seenIds = new Set<string>();
	// The primary bucket orders the pool and fills the footer. Tracked by id so a
	// second `primary: true` can name the one that already won.
	let primaryId: string | undefined;

	for (let index = 0; index < declaredBuckets.length; index++) {
		const element = declaredBuckets[index];
		const where = `quota.quotas[${index}]`;
		if (typeof element !== "object" || element === null || Array.isArray(element)) {
			warnings.push(`"${poolName}": "${where}" must be an object — dropped.`);
			continue;
		}
		const entry = element as Record<string, unknown>;
		const id = typeof entry.id === "string" ? entry.id.trim() : "";
		if (id === "") {
			warnings.push(`"${poolName}": "${where}" needs a non-empty "id" — dropped.`);
			continue;
		}

		const bucket: QuotaBucketConfig = { id };
		const kind = quotaEnum<QuotaKind>(entry.kind, `${where}.kind`, QUOTA_KINDS, poolName, warnings);
		if (kind !== undefined) bucket.kind = kind;
		const unit = quotaEnum<QuotaUnit>(entry.unit, `${where}.unit`, QUOTA_UNITS, poolName, warnings);
		if (unit !== undefined) bucket.unit = unit;
		const resetFormat = quotaEnum<QuotaResetFormat>(
			entry.resetFormat,
			`${where}.resetFormat`,
			QUOTA_RESET_FORMATS,
			poolName,
			warnings,
		);
		if (resetFormat !== undefined) bucket.resetFormat = resetFormat;
		const scale = quotaEnum<"ratio" | "percent">(
			entry.scale,
			`${where}.scale`,
			QUOTA_SCALES,
			poolName,
			warnings,
		);
		if (scale !== undefined) bucket.scale = scale;

		for (const field of QUOTA_PATH_FIELDS) {
			const path = normalizeQuotaPath(entry[field], `${where}.${field}`, poolName, warnings);
			if (path !== undefined) bucket[field] = path;
		}

		const pick = normalizeQuotaPick(entry.pick, `${where}.pick`, poolName, warnings);
		if (pick !== undefined) bucket.pick = pick;

		const fields = normalizeQuotaFields(entry, where, poolName, warnings);
		if (fields !== undefined) bucket.fields = fields;

		if (
			bucket.used === undefined &&
			bucket.limit === undefined &&
			bucket.remaining === undefined &&
			bucket.usedPct === undefined
		) {
			// A bucket with no metric is a name and a reset instant with nothing to
			// measure: it can neither be ordered by nor displayed.
			warnings.push(
				`"${poolName}": "${where}" (id "${id}") names no "used", "limit", "remaining" or "usedPct" path — dropped.`,
			);
			continue;
		}

		if (seenIds.has(id)) {
			warnings.push(
				`"${poolName}": "${where}" repeats id "${id}" — dropped, the first bucket with this id is kept.`,
			);
			continue;
		}
		seenIds.add(id);

		if (entry.primary === true) {
			if (primaryId !== undefined) {
				// Demoted, not dropped: the bucket keeps a reading the status line can
				// still show, it just no longer orders the pool.
				warnings.push(
					`"${poolName}": "${where}" sets "primary" but "${primaryId}" is already the primary bucket — ignoring.`,
				);
			} else {
				primaryId = id;
				bucket.primary = true;
			}
		} else if (entry.primary !== undefined && entry.primary !== false) {
			warnings.push(`"${poolName}": "${where}.primary" must be true or false — ignored.`);
		}

		quotas.push(bucket);
	}

	if (quotas.length === 0) {
		warnings.push(
			`"${poolName}": "quota.quotas" has no usable bucket — the quota block is ignored.`,
		);
		return undefined;
	}

	// Presentation only: a bad `status` or `footer` costs the footer line, never a
	// reading.
	let status: string | undefined;
	if (input.status !== undefined) {
		if (typeof input.status === "string" && input.status.trim()) {
			status = input.status.trim();
		} else {
			warnings.push(`"${poolName}": "quota.status" must be a non-empty string — ignored.`);
		}
	}
	let footer: boolean | undefined;
	if (input.footer !== undefined) {
		if (typeof input.footer === "boolean") {
			footer = input.footer;
		} else {
			warnings.push(`"${poolName}": "quota.footer" must be true or false — ignored.`);
		}
	}

	// Decided last, not at the first drop: a source removed further down must be
	// able to leave the block with nothing to read, which is the same outcome as
	// a `from` that never named one.
	if (sources.length === 0) {
		warnings.push(
			`"${poolName}": "quota.from" has no usable source left — the quota block is ignored.`,
		);
		return undefined;
	}

	return { from: sources, endpoint, headers, quotas, status, footer };
}

function normalize(input: Partial<KeyRouterConfig>): KeyRouterConfig {
	const warnings: string[] = [];
	const providers: ProviderPool[] = [];
	// Pool names are provider ids, and provider ids are matched case-
	// insensitively, so two pools whose names differ only in case are the same
	// pool. The first one wins; the rest are reported and ignored.
	const seenNames = new Set<string>();

	for (const raw of input.providers ?? []) {
		if (typeof raw?.name !== "string" || !raw.name) continue;
		const nameKey = raw.name.toLowerCase();
		if (seenNames.has(nameKey)) {
			warnings.push(
				`"${raw.name}": duplicate pool name — only the first pool with this name is used.`,
			);
			continue;
		}
		seenNames.add(nameKey);
		const hasKeys = Array.isArray(raw.keys);
		const hasAccounts = Array.isArray(raw.accounts);
		const rotationTriggers = normalizeRotationTriggers(raw.rotationTriggers, raw.name, warnings);
		// Computed once per pool and attached to whichever pool object the branches
		// below build — see ProviderConfig.quota.
		const quota = normalizeQuota(raw.quota, raw.name, warnings);

		if (hasKeys && hasAccounts) {
			warnings.push(
				`"${raw.name}": both "keys" and "accounts" are present — these are mutually exclusive; ignoring "accounts".`,
			);
		}

		// API-key pool.
		if (hasKeys) {
			const keys = (raw.keys as unknown[])
				.map((k): ApiKey | undefined => {
					const entry = k as Partial<ApiKey> | undefined;
					if (typeof entry?.name !== "string" || typeof entry?.value !== "string") {
						return undefined;
					}
					const value = expandEnv(entry.value);
					if (!value || hasUnresolvedRef(value)) return undefined; // missing env var
					return { name: entry.name, value };
				})
				.filter((k): k is ApiKey => k !== undefined);
			if (keys.length === 0) {
				// The pool is KEPT, not dropped: an empty pool is how a pool looks
				// before its first entry is added, and `/keyrouter add` has to be
				// able to find it there. It installs nothing until it has a key.
				warnings.push(`"${raw.name}": no usable keys after expansion — the pool is empty.`);
			}
			if (raw.identityPath !== undefined) {
				// Identity attribution only ever happens for an OAuth pool, where a
				// credential is written back into a named account. An api-key pool has
				// no such write, so the field is meaningless — say so rather than
				// silently accepting a setting that changes nothing.
				warnings.push(`"${raw.name}": "identityPath" applies only to "accounts" pools — ignored.`);
			}
			if (raw.sweepRefresh !== undefined) {
				// The idle-account sweep exchanges OAuth refresh tokens. An api-key
				// pool has no tokens, so the option cannot mean anything here.
				warnings.push(`"${raw.name}": "sweepRefresh" applies only to "accounts" pools — ignored.`);
			}
			providers.push({
				name: raw.name,
				match: Array.isArray(raw.match) ? raw.match : [],
				keys,
				kind: "keys" satisfies PoolKind,
				takeoverOAuth: raw.takeoverOAuth === true,
				rotationTriggers,
				strategy: normalizeStrategy(raw.strategy, "keys" satisfies PoolKind, raw.name, warnings, {
					hasQuota: quota !== undefined,
					quota,
				}),
				quota,
				sweepRefresh: false,
				leases: raw.leases !== false,
				active: typeof raw.active === "string" ? raw.active : undefined,
			});
			continue;
		}

		// OAuth account pool.
		if (hasAccounts) {
			const accounts: AccountEntry[] = [];
			for (const entry of raw.accounts as unknown[]) {
				const item = entry as Partial<AccountEntry> | undefined;
				const label =
					typeof item?.name === "string" && item.name ? item.name : `(account ${accounts.length + 1})`;
				if (typeof item?.name !== "string" || !item.name) {
					warnings.push(`"${raw.name}": an account is missing "name" — skipped.`);
					continue;
				}
				const parsed = parseAccountCredential(item.credential);
				if ("error" in parsed) {
					warnings.push(`"${raw.name}" account "${label}": ${parsed.error} — skipped.`);
					continue;
				}
				accounts.push({ name: item.name, credential: parsed.credential });
			}
			if (accounts.length === 0) {
				// Kept, not dropped — see the keys branch above: an empty pool is
				// where `/keyrouter add` puts the first account.
				warnings.push(`"${raw.name}": no usable accounts — the pool is empty.`);
			}

			// Where this provider's account identity lives. Checked for structural
			// sanity here; whether it RESOLVES depends on a credential that may not
			// exist yet, so that check happens at use time and falls through with a
			// warning rather than dropping the pool.
			const identityPath = validateIdentityPath(raw.identityPath);
			if (raw.identityPath !== undefined && !identityPath.ok) {
				warnings.push(`"${raw.name}": "identityPath" ${identityPath.reason} — ignored.`);
			}
			providers.push({
				name: raw.name,
				match: Array.isArray(raw.match) ? raw.match : [],
				accounts,
				kind: "oauth" satisfies PoolKind,
				// Each OAuth account is a separate subscription, so an account-level
				// limit is exactly when the next account is wanted. Default true.
			rotateOnQuota: raw.rotateOnQuota !== false,
				rotationTriggers,
			strategy: normalizeStrategy(raw.strategy, "oauth" satisfies PoolKind, raw.name, warnings, {
				hasQuota: quota !== undefined,
				quota,
			}),
			quota,
			// The idle-account sweep is opt-in per pool. Off unless the config
			// says so: see TODO.md for what still has to be fixed before it can be
			// recommended.
			sweepRefresh: raw.sweepRefresh === true,
			leases: raw.leases !== false,
			identityPath: identityPath.ok ? identityPath.path : undefined,
			active: typeof raw.active === "string" ? raw.active : undefined,
		});
			continue;
		}

		if (raw.name) {
			warnings.push(`"${raw.name}": needs either "keys" or "accounts" — skipped.`);
		}
	}

	// Status-line volume. Unknown values warn rather than break: a typo must
	// not silently stop the user's rotation notices from appearing.
	let notifications: NotificationLevel = "all";
	if (input.notifications !== undefined) {
		if (
			input.notifications === "all" ||
			input.notifications === "quiet" ||
			input.notifications === "silent"
		) {
			notifications = input.notifications;
		} else {
			warnings.push(
				`"notifications": ${JSON.stringify(input.notifications)} is not one of "all", "quiet", "silent" — using "all".`,
			);
		}
	}

	return {
		providers,
		maxRetries: typeof input.maxRetries === "number" ? input.maxRetries : 3,
		cooldownMs: typeof input.cooldownMs === "number" ? input.cooldownMs : 60_000,
		overloadedCooldownMs:
			typeof input.overloadedCooldownMs === "number" ? input.overloadedCooldownMs : 30_000,
		notifications,
		warnings,
	};
}