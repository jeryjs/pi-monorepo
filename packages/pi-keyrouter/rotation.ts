// =============================================================================
// rotation.ts — pure key-rotation logic
// =============================================================================
//
// Decides which key to use next. No side effects, no I/O. Given a list of
// keys + their state, picks the best available one.
//
// The default path is failover-oriented:
// 1. Start with the first key (most recent working key takes priority).
// 2. If it's on cooldown, find the next available key.
// 3. If all keys are on cooldown, return the one that becomes available
//    soonest (may need to wait).
// 4. If there are no keys, return null.
//
// A pool can opt into a spreading strategy instead (`pickStrategyNext`). Among
// those, `quota-first` is the quota-aware one: it orders the pool by how urgent
// each entry's own remaining allowance is to spend, not by position. That is a
// different question from "which entry fails over fastest" — a window about to
// refill is about to discard whatever is left in it, so spending it before a
// fresh window wastes less quota overall, and a balance that never refills is
// spent largest-first. The ordering is advisory only: it never fails an entry,
// and a pool with no readings degrades to round-robin.

import { isBucketSpent, isRankableBucket, primaryBucket } from "./quota.ts";
import type {
	KeyState,
	OAuthCredential,
	QuotaBucket,
	RotationReason,
	RotationStrategy,
} from "./types.ts";

/** Build initial state from a list of key values (API-key pools). */
export function initKeyStates(
	keys: ReadonlyArray<{ name: string; value: string }>,
): KeyState[] {
	return keys.map((k) => ({
		name: k.name,
		value: k.value,
		lastStatus: "untried",
		cooldownUntil: 0,
		overloadedUntil: 0,
		uses: 0,
		failures: 0,
	}));
}

/**
 * Build initial state from OAuth accounts. `value` stays empty: an OAuth pool
 * never reads a key string, and the blob in `credential` is what gets
 * installed. Keeping the same `KeyState` shape is what lets both pool kinds
 * share every function below — the picker, cooldowns and diagnostics in
 * particular — with no branching.
 */
export function initAccountStates(
	accounts: ReadonlyArray<{ name: string; credential?: OAuthCredential }>,
): KeyState[] {
	return accounts.map((a) => ({
		name: a.name,
		value: "",
		credential: a.credential,
		lastStatus: "untried",
		cooldownUntil: 0,
		overloadedUntil: 0,
		uses: 0,
		failures: 0,
	}));
}

/** Returns true if the key is currently available (past cooldown, not in a
 *  provider-wide overload window, and not benched by the provider's own
 *  quota-exhaustion claim).
 *
 *  `quotaExhaustedUntil` belongs here rather than in the pickers because it is
 *  the PROVIDER's assertion that nothing is left until T — a stronger claim than
 *  `cooldownUntil`, which is only OUR inference from a 429 — and every caller
 *  that asks "may I use this entry?" has to honour it, not just rotation. 0 and
 *  absent both mean "no such claim". */
export function isAvailable(state: KeyState, now: number): boolean {
	if (state.cooldownUntil !== 0 && state.cooldownUntil > now) return false;
	if (state.overloadedUntil !== 0 && state.overloadedUntil > now) return false;
	if ((state.quotaExhaustedUntil ?? 0) > now) return false;
	return true;
}

/**
 * Epoch ms when `state` is usable again, across every bench this module keeps:
 * the LATER of our own cooldown/overload inference and the provider's quota
 * claim. Absent benches contribute 0, so an entry with no bench at all answers 0
 * and nothing here needs to special-case it.
 */
function availableAt(state: KeyState): number {
	return Math.max(state.cooldownUntil, state.overloadedUntil, state.quotaExhaustedUntil ?? 0);
}

/** Returns true if this key's provider is currently marked overloaded. */
export function isOverloaded(state: KeyState, now: number): boolean {
	return state.overloadedUntil !== 0 && state.overloadedUntil > now;
}

/** Mark a key as bad for `cooldownMs`. */
export function markBad(
	state: KeyState,
	reason: RotationReason,
	cooldownMs: number,
	now: number,
): void {
	state.lastStatus = reason;
	state.cooldownUntil = now + cooldownMs;
	state.failures += 1;
}

/** Mark a key's PROVIDER as overloaded for `cooldownMs`. Provider-wide:
 *  call this on EVERY key of the affected provider so pickNextKey treats
 *  them all as unavailable until the window expires. Does NOT count as a
 *  key failure and does NOT change lastStatus. */
export function markOverloaded(state: KeyState, cooldownMs: number, now: number): void {
	state.overloadedUntil = now + cooldownMs;
}

/** Mark a key as used successfully. Clears any cooldown. */
export function markOk(state: KeyState): void {
	state.lastStatus = "ok";
	state.cooldownUntil = 0;
}

/** Record that a key was attempted (regardless of outcome). */
export function recordUse(state: KeyState): void {
	state.uses += 1;
}

/**
 * True when an entry is currently held by an in-flight provider request.
 *
 * A lease is a reservation, not a lock: it records that some request is using
 * this entry RIGHT NOW. Selection prefers unleased entries so keyrouter never
 * walks onto a key that another request is already using, but a lease never
 * blocks a rotation outright — when every entry is leased, the busy one is
 * reused rather than leaving the request with no credential at all.
 */
function isLeased(index: number, leased?: ReadonlySet<number>): boolean {
	return leased !== undefined && leased.has(index);
}

/**
 * Pick the next key to try.
 *
 * Priority:
 * 1. The key at `preferredIndex` if available (used to "stick" with a key
 *    that was working — pi doesn't change keys across requests in the same
 *    turn unless we rotate).
 * 2. The next available key in rotation order.
 * 3. If all on cooldown, the one that becomes available soonest.
 *
 * Returns the picked index, or -1 if no keys.
 */
export function pickNextKey(
	states: KeyState[],
	preferredIndex: number,
	now: number,
	leased?: ReadonlySet<number>,
): number {
	if (states.length === 0) return -1;

	// Preference order: the preferred entry first, then the rest in cycle order.
	const order: number[] = [];
	if (preferredIndex >= 0 && preferredIndex < states.length) order.push(preferredIndex);
	for (let offset = 1; offset <= states.length; offset++) {
		const idx = (preferredIndex + offset) % states.length;
		if (!order.includes(idx)) order.push(idx);
	}

	// 1. The first available entry that no in-flight request is holding.
	for (const idx of order) {
		const s = states[idx];
		if (s && isAvailable(s, now) && !isLeased(idx, leased)) return idx;
	}
	// 2. Every available entry is leased. A lease is a PREFERENCE, never a
	//    deadlock: reusing a busy entry beats refusing to rotate at all.
	for (const idx of order) {
		const s = states[idx];
		if (s && isAvailable(s, now)) return idx;
	}

	// 3. All on cooldown, in overload, or provider-benched — pick the one that
	//    becomes available soonest. "Available" here means the earliest moment
	//    every bench on the entry has cleared (`availableAt`): cooldown,
	//    overload and the provider's quota claim all have to be over, so the
	//    soonest such moment is what we want.
	let bestIdx = 0;
	let bestUntil = Number.POSITIVE_INFINITY;
	for (let i = 0; i < states.length; i++) {
		const s = states[i];
		if (!s) continue;
		const until = availableAt(s);
		if (until < bestUntil) {
			bestUntil = until;
			bestIdx = i;
		}
	}
	return bestIdx;
}

/** Find the provider config whose `match` substrings hit the URL. */
export function matchProvider<T extends { name: string; match: string[] }>(
	providers: T[],
	url: string,
): T | undefined {
	const lower = url.toLowerCase();
	for (const p of providers) {
		for (const m of p.match) {
			if (lower.includes(m.toLowerCase())) return p;
		}
	}
	return undefined;
}

/**
 * Pick the entry a non-failover strategy should serve the next turn with.
 *
 * Returns the index to switch to — which may be `currentIndex` itself when the
 * strategy is already satisfied (staying is a no-op the caller can skip) — or
 * -1 when there is nothing sensible to do. An entry that is on cooldown, in an
 * overload window, or benched by the provider's own quota-exhaustion claim is
 * never selected: a strategy may spread load, but it must not walk the pool onto
 * an entry known to be bad. Failure rotation is NOT affected by any of this and
 * keeps using `pickNextKey` as before.
 *
 *   round-robin   the next available entry in cycle order — `pickNextKey` from the
 *                 position after the current one, which already skips cooled
 *                 entries. May legitimately return `currentIndex` when nothing
 *                 else is available.
 *   stalest-first the available entry whose token expires soonest. Includes the
 *                 current entry on purpose: if IT is the stalest, staying is
 *                 correct — the next request refreshes it.
 *   random        a uniformly random available entry OTHER than the current
 *                 one, so two consecutive turns never repeat one entry; when
 *                 the current entry is the only one available, it stays.
 *   quota-first   the available entry whose primary quota bucket is most urgent
 *                 to spend (soonest window reset, then fullest); see
 *                 `pickQuotaFirst`. Degrades to round-robin when no entry has a
 *                 reading to order by.
 */
export function pickStrategyNext(
	states: KeyState[],
	currentIndex: number,
	strategy: RotationStrategy,
	now: number,
	leased?: ReadonlySet<number>,
): number {
	if (states.length === 0) return -1;
	// Modulo, never a bare `currentIndex + 1`: `pickNextKey` treats its
	// `preferredIndex` as the entry to try FIRST (branch 1), so an out-of-range
	// index is not "the next one wrapped" — branch 1 finds nothing and the
	// fallback scan restarts at index 1, re-checking the CURRENT entry before
	// entry 0. A two-entry pool would then sit still forever, and larger pools
	// would visit entry 0 last on every wrap. (The failure path's bare
	// `currentIndex + 1` is unaffected: the entry being left is on cooldown, so
	// the scan's early return of it can never happen.)
	if (strategy === "round-robin")
		return pickNextKey(states, (currentIndex + 1) % states.length, now, leased);
	if (strategy === "stalest-first") return pickStalest(states, now, leased);
	if (strategy === "quota-first") return pickQuotaFirst(states, currentIndex, now, leased);
	return pickRandom(states, currentIndex, now, leased);
}

function pickStalest(states: KeyState[], now: number, leased?: ReadonlySet<number>): number {
	const stalest = (skipLeased: boolean): number => {
		let bestIdx = -1;
		let bestExpires = Number.POSITIVE_INFINITY;
		for (let i = 0; i < states.length; i++) {
			const s = states[i];
			if (!s || !isAvailable(s, now)) continue;
			if (skipLeased && isLeased(i, leased)) continue;
			const expires = s.credential?.expires;
			if (typeof expires !== "number") continue;
			if (expires < bestExpires) {
				bestExpires = expires;
				bestIdx = i;
			}
		}
		return bestIdx;
	};
	const free = stalest(true);
	if (free >= 0) return free;
	// Every candidate is leased: a lease is a preference, never a deadlock.
	const busy = stalest(false);
	if (busy >= 0) return busy;
	// No entry carries an expiry (all credentials absent — normalize drops those,
	// so this is defensive): behave like round-robin so the strategy still spreads.
	return pickNextKey(states, 0, now, leased);
}

/**
 * One candidate's ranking signals, read off its primary bucket ONCE.
 *
 * The rank is a chain of fallbacks over several fields at a time, so it is
 * captured as a record and compared as a record: re-reading the live bucket
 * inside every pairwise test is how a missing `usedPct` used to get silently
 * compared against a present one.
 */
interface WindowUrgency {
	/** Position in the pool, which is what the caller needs back. */
	index: number;
	/** Epoch ms the window refills. The primary key, always present here. */
	resetAt: number;
	/** 0-100 usage, when the source reports a percentage. */
	usedPct?: number;
	/** Amount left, when the source reports remaining instead of a percentage. */
	remaining?: number;
	used?: number;
	limit?: number;
}

/**
 * Rank two window candidates: NEGATIVE when `a` is the more urgent to spend,
 * POSITIVE when `b` is, 0 when the two readings cannot be told apart.
 *
 * The signal compared is the FIRST one BOTH readings carry, never a mix of two:
 * a percentage and a remaining count are different currencies, so "A is 60%
 * used, B has 5 requests left" has no answer, while `usedPct ?? 0` would
 * silently invent one and call B fully spent. Within a signal the direction is
 * always "spend the window with less room first", because that is the quota
 * about to be wasted:
 *
 *   1. `resetAt` ASC — the window refilling soonest loses its remainder soonest.
 *   2. `usedPct` DESC — of two windows expiring together, the FULLER one has
 *      more to lose by being skipped.
 *   3. `remaining` ASC — that same intent in the other currency: the SMALLEST
 *      balance is the most-spent window.
 *   4. `used`/`limit` DESC — the same intent again when the source reports the
 *      raw pair instead of either derived number. Both fields are required,
 *      because one `used` figure with no `limit` says nothing about fullness.
 *   5. no preference — the caller advances its rotation instead (`rotationRank`).
 */
function compareWindowUrgency(a: WindowUrgency, b: WindowUrgency): number {
	if (a.resetAt !== b.resetAt) return a.resetAt - b.resetAt;
	if (a.usedPct !== undefined && b.usedPct !== undefined) return b.usedPct - a.usedPct;
	if (a.remaining !== undefined && b.remaining !== undefined) return a.remaining - b.remaining;
	if (
		a.used !== undefined &&
		b.used !== undefined &&
		a.limit !== undefined &&
		b.limit !== undefined
	) {
		const aFullness = a.limit > 0 ? a.used / a.limit : 0;
		const bFullness = b.limit > 0 ? b.used / b.limit : 0;
		return bFullness - aFullness;
	}
	return 0;
}

/**
 * How far `index` sits ahead of the current entry, measured forward around the
 * cycle; 0 would be "the current entry itself" and is ranked LAST (`length`).
 *
 * This is the anti-pin rule the other strategies already follow. Two candidates
 * that are genuinely indistinguishable must not be separated by array position:
 * that pins the pool to whichever entry happens to sit lowest in the list — the
 * exact load-spreading failure `quota-first` exists to avoid — so the tied entry
 * that comes next around the cycle wins, and only a pool with nothing else to
 * advance to stays where it is.
 */
function rotationRank(index: number, currentIndex: number, length: number): number {
	const current = ((currentIndex % length) + length) % length;
	const forward = (index - current + length) % length;
	return forward === 0 ? length : forward;
}

/**
 * Which of two READ buckets should be spent first — 0 or 1, lower wins.
 *
 * The tiers are the picker's own skips expressed as an order instead of a
 * `continue`:
 *
 *   0  the picker would serve this bucket — `isRankableBucket`, so the table and
 *      the picker cannot end up disagreeing about what is rankable
 *   1  it cannot serve: spent (`exhausted`, or `usedPct` at 100), a balance with no
 *      remaining, or a window with no reset instant (or one already in the past)
 *
 * (An entry with NO reading at all ranks below both; `compareQuotaUrgency`
 * handles that absent case before ever getting here.)
 *
 * `unlimited` outranks `exhausted`, exactly as in `readBucket` and
 * `exhaustionDeadline`: an unlimited allowance cannot be spent.
 */
function quotaBucketTier(bucket: QuotaBucket, now: number): number {
	return isRankableBucket(bucket, now) ? 0 : 1;
}

/**
 * Rank two bucket readings by how urgent it is to spend their allowance.
 *
 * This is the order `/keyrouter quota` lists whenever the table has an order to
 * show (two or more rankable readings), and it is built from
 * `compareWindowUrgency` — the same comparison `pickQuotaFirst` selects with —
 * so the table cannot advertise an order the picker would not take. It adds only
 * what a TABLE needs and a picker does not:
 * the two states the picker handles by skipping are ranked last instead, so the
 * first row is the entry the next turn would use.
 *
 * A tie is left to the caller. The picker breaks one by rotating past the current
 * entry so it never pins; a table must be stable, so it keeps declaration order.
 */
export function compareQuotaUrgency(
	a: QuotaBucket | undefined,
	b: QuotaBucket | undefined,
	now: number = Date.now(),
): number {
	if (a === undefined || b === undefined) {
		if (a === b) return 0;
		return a === undefined ? 1 : -1;
	}
	const tier = quotaBucketTier(a, now) - quotaBucketTier(b, now);
	if (tier !== 0) return tier;
	// A window's remainder expires and a balance's does not, so any window worth
	// spending comes before any balance.
	if (a.kind !== b.kind) return a.kind === "balance" ? 1 : -1;
	if (a.kind === "balance") {
		// Larger balance first, matching the picker: spending the big one preserves
		// optionality, and the balance nearest zero is the one that strands a request.
		const left = a.remaining ?? Number.NEGATIVE_INFINITY;
		const right = b.remaining ?? Number.NEGATIVE_INFINITY;
		return right - left;
	}
	return compareWindowUrgency(
		{
			index: 0,
			resetAt: a.resetAt ?? Number.POSITIVE_INFINITY,
			usedPct: a.usedPct,
			remaining: a.remaining,
			used: a.used,
			limit: a.limit,
		},
		{
			index: 0,
			resetAt: b.resetAt ?? Number.POSITIVE_INFINITY,
			usedPct: b.usedPct,
			remaining: b.remaining,
			used: b.used,
			limit: b.limit,
		},
	);
}

/**
 * `quota-first` — order the pool by how urgent each entry's own allowance is to
 * spend, using the PRIMARY bucket only (`primaryBucket`).
 *
 * A window ranks by, in this order:
 *
 *   1. `resetAt` ASCENDING. The remainder of a window that refills soonest is
 *      quota about to be discarded, so it is spent first and the fresh windows
 *      are kept in reserve.
 *   2. how little of that window is left, in whichever currency the reading
 *      carries: `usedPct` DESCENDING when both entries report a percentage,
 *      otherwise `remaining` ASCENDING, otherwise `used`/`limit` DESCENDING
 *      (see `compareWindowUrgency` for why a signal is only compared against
 *      itself). Of two windows expiring together, the one with more left loses
 *      more if it is skipped — and in the other currency that same fuller window
 *      is the one with the SMALLER remaining count, every window drawing down
 *      from a comparable allowance.
 *   3. rotation, when 1 and 2 cannot tell the candidates apart: the tied entry
 *      next around the cycle from `currentIndex` wins and the current entry
 *      ranks last, so a full tie ROTATES instead of pinning to the lowest index.
 *      A reading that carries no signal in common with another (a percentage
 *      here, a bare count there) is indistinguishable, not "0% used".
 *
 * An entry with no reading ranks last — an unknown allowance is not urgent and
 * inventing an order for it would just pick blindly — and when NO entry has a
 * reading at all the strategy degrades to round-robin (see the tail of this
 * function).
 *
 * Balances are the one asymmetric rule. A balance never refills, so it has no
 * `resetAt` and "soonest reset" says nothing about it; it is ordered by
 * `remaining` DESCENDING instead — spending the largest balance first preserves
 * optionality for later, and the balance nearest zero is the one that would
 * strand a request — and every balance is ranked AFTER the window buckets that
 * still have room, because a window's remainder expires and a balance's does
 * not. Equal balances are indistinguishable and rotate by rule 3 as well.
 *
 * A window stops ranking in front when its reading says it is spent
 * (`exhausted`, or `usedPct` at 100): a bucket with nothing left is not quota
 * worth spending first, whatever its reset says. `unlimited` never counts as
 * spent — the window still expires, so its `resetAt` is still the key.
 *
 * Nothing here excludes an entry: a bad-looking reading only sorts it later.
 * `isAvailable` alone decides what may be used, so a stale or wrong number can
 * cost a suboptimal order but never a failed request.
 */
function pickQuotaFirst(
	states: KeyState[],
	currentIndex: number,
	now: number,
	leased?: ReadonlySet<number>,
): number {
	// Same ranking twice: unleased candidates first, then — only when every
	// candidate is leased — ignoring leases, because a lease is a preference and
	// never a deadlock.
	const pick = (skipLeased: boolean): number => {
		let bestWindow: WindowUrgency | undefined;
		let bestBalanceIdx = -1;
		let bestBalanceRemaining = Number.NEGATIVE_INFINITY;
		for (let i = 0; i < states.length; i++) {
			const s = states[i];
			if (!s || !isAvailable(s, now)) continue;
			if (skipLeased && isLeased(i, leased)) continue;
			const bucket = primaryBucket(s.quota);
			if (!bucket) continue;
			if (bucket.kind === "balance") {
				const remaining = bucket.remaining;
				if (remaining === undefined) continue;
				// Larger first; equal balances tie and rotate (see `rotationRank`).
				const better =
					remaining > bestBalanceRemaining ||
					(remaining === bestBalanceRemaining &&
						bestBalanceIdx >= 0 &&
						rotationRank(i, currentIndex, states.length) <
							rotationRank(bestBalanceIdx, currentIndex, states.length));
				if (better) {
					bestBalanceRemaining = remaining;
					bestBalanceIdx = i;
				}
				continue;
			}
			// Every other kind is front-ranked only when the reading says when it
			// refills AND that there is something left to spend.
			// A window is front-ranked only when the reading says when it refills,
			// and that instant is still ahead. A resetAt already at or before `now`
			// belongs to the window that just rolled over: the reading is stale and
			// must not rank ahead of a fresh window as the most urgent. This is the
			// same rule `isRankableBucket` applies for the quota table.
			const resetAt = bucket.resetAt;
			if (resetAt === undefined || resetAt <= now) continue;
			// A missing `usedPct` is not 0% used: it means "no percentage in this
			// reading", which is why `compareWindowUrgency` falls through to the
			// other currencies instead of scoring it as an empty window.
			// "Spent" is one predicate (`isBucketSpent`), never an inline comparison: an
			// `unlimited` bucket can legitimately report 100% beside its flag, and
			// skipping it here would bench the exact credential the flag protects.
			if (isBucketSpent(bucket)) continue;
			const urgency: WindowUrgency = {
				index: i,
				resetAt,
				usedPct: bucket.usedPct,
				remaining: bucket.remaining,
				used: bucket.used,
				limit: bucket.limit,
			};
			if (bestWindow === undefined) {
				bestWindow = urgency;
				continue;
			}
			const rank = compareWindowUrgency(urgency, bestWindow);
			// Strictly-better wins; on a tie the entry further along the cycle wins,
			// so indistinguishable candidates rotate instead of pinning to the
			// lowest index.
			const better =
				rank < 0 ||
				(rank === 0 &&
					rotationRank(i, currentIndex, states.length) <
						rotationRank(bestWindow.index, currentIndex, states.length));
			if (better) bestWindow = urgency;
		}
		return bestWindow !== undefined ? bestWindow.index : bestBalanceIdx;
	};

	const free = pick(true);
	if (free >= 0) return free;
	// Every candidate is leased: a lease is a preference, never a deadlock.
	const busy = pick(false);
	if (busy >= 0) return busy;
	// No candidate carries a reading to order by. A pool with the strategy set
	// but no quota data must still spread load instead of freezing on one entry,
	// so behave like round-robin: `pickNextKey` from the entry after the current
	// one, which also covers "every entry is benched" by returning the soonest.
	return pickNextKey(states, (currentIndex + 1) % states.length, now, leased);
}

function pickRandom(
	states: KeyState[],
	currentIndex: number,
	now: number,
	leased?: ReadonlySet<number>,
): number {
	const collect = (skipLeased: boolean): number[] => {
		const candidates: number[] = [];
		for (let i = 0; i < states.length; i++) {
			if (i === currentIndex) continue;
			const s = states[i];
			if (!s || !isAvailable(s, now)) continue;
			if (skipLeased && isLeased(i, leased)) continue;
			candidates.push(i);
		}
		return candidates;
	};
	const free = collect(true);
	if (free.length > 0) return free[Math.floor(Math.random() * free.length)] ?? currentIndex;
	// Every candidate is leased: a lease is a preference, never a deadlock.
	const busy = collect(false);
	if (busy.length > 0) return busy[Math.floor(Math.random() * busy.length)] ?? currentIndex;
	return currentIndex;
}

/**
 * Compute the delay (ms) to wait before the soonest key becomes available.
 * Returns 0 if at least one key is available now.
 *
 * The delay is measured to `availableAt`, not to `cooldownUntil`: an entry the
 * provider itself reports as exhausted until T is not usable before T either, so
 * looking only at the cooldown would under-report the wait.
 */
export function waitForNextKey(states: KeyState[], now: number): number {
	let minWait = Number.POSITIVE_INFINITY;
	for (const s of states) {
		if (isAvailable(s, now)) return 0;
		const wait = availableAt(s) - now;
		if (wait < minWait) minWait = wait;
	}
	return minWait === Number.POSITIVE_INFINITY ? 0 : minWait;
}