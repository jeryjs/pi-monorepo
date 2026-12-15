/**
 * One voice session per workspace, across processes.
 *
 * A lock file records the owning PID. A second Pi
 * process in the same project refuses to start a duplicate Live session instead
 * of opening a second microphone/socket. Stale locks (dead PID) are taken over.
 *
 * A live owner is not overwritten: it is *asked* to hand voice over through a
 * request file (see `requestTakeover`), because stopping the owner is the only
 * way the microphone and the wake engine move without duplicating them.
 */

import { createHash, randomBytes } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync, renameSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentDir } from "./keychain.ts";
import { workspaceKey } from "./util.ts";

export interface VoiceLock {
    pid: number;
    cwd: string;
    startedAt: string;
    /** Random per-run id: PID alone is not proof of ownership (PIDs get reused). */
    token?: string;
}

/** Stable for the life of this process, so update/release always match. */
const PROCESS_LOCK_TOKEN = randomBytes(8).toString("hex");

/**
 * How long a live owner may go without refreshing its heartbeat before its lock
 * is treated as abandoned.
 *
 * Age alone was never a safe staleness signal: a Pi session that legitimately ran
 * for hours was taken over from under a live owner. Liveness is now the primary
 * signal, and the heartbeat only catches a process that is still running but no
 * longer able to refresh (hung, or killed without cleanup).
 */
const LOCK_HEARTBEAT_MS = 30_000;

/** Where this workspace's lock lives. Exported so tests can forge one. */
export function lockPath(cwd: string): string {
    // Normalised, so two spellings of one folder cannot hold two locks.
    const hash = createHash("sha1").update(workspaceKey(cwd)).digest("hex").slice(0, 16);

    return join(agentDir(), `pi-voice-${hash}.lock`);
}

/** Is that PID still running? Exported so a handover can tell a deaf owner from a dead one. */
export function isAlive(pid: number): boolean {
    if (pid === process.pid) {
        return true;
    }

    try {
        process.kill(pid, 0);

        return true;
    } catch (error) {
        // EPERM means the process exists but we cannot signal it.
        return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
}

export function readLock(cwd: string): VoiceLock | undefined {
    try {
        const parsed: unknown = JSON.parse(readFileSync(lockPath(cwd), "utf8"));

        if (!parsed || typeof parsed !== "object") {
            return undefined;
        }

        const lock = parsed as VoiceLock;

        return typeof lock.pid === "number" ? lock : undefined;
    } catch {
        return undefined;
    }
}

function isOurs(lock: VoiceLock | undefined): boolean {
    return Boolean(lock && lock.pid === process.pid && lock.token === PROCESS_LOCK_TOKEN);
}

function isStale(lock: VoiceLock, ageMs: number): boolean {
    // A dead owner is always stale, however fresh its heartbeat looks.
    if (!isAlive(lock.pid)) {
        return true;
    }

    // A live owner that stopped refreshing is hung or was killed without cleanup.
    return ageMs > LOCK_HEARTBEAT_MS;
}

export type AcquireResult =
    | { ok: true }
    | { ok: false; lock: VoiceLock; reason: "busy" | "unwritable" };

/** How long a takeover claim is trusted before another process may steal it. */
const CLAIM_TTL_MS = 5000;

function claimPath(cwd: string): string {
    return `${lockPath(cwd)}.claim`;
}

/**
 * Serialise stale-lock takeover.
 *
 * Exclusive creation only protects the "no lock yet" case. Taking over a stale
 * lock used to be read-modify-write through one shared temp file, so two Pi
 * processes starting together both read the stale entry, both wrote, and both were
 * told they owned the workspace — two sockets and two microphones, which is what
 * the lock exists to prevent.
 */
function acquireClaim(cwd: string): boolean {
    const path = claimPath(cwd);

    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const fd = openSync(path, "wx");
            closeSync(fd);

            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                // Cannot use a claim file here (permissions); the lock stays advisory.
                return true;
            }
        }

        // Someone else is mid-takeover. A crashed process leaves the claim behind, so
        // an ancient one is broken and retried once.
        if (attempt === 0) {
            try {
                const age = Date.now() - statSync(path).mtimeMs;

                if (age <= CLAIM_TTL_MS) {
                    return false;
                }

                unlinkSync(path);
                continue;
            } catch {
                return false;
            }
        }

        return false;
    }

    return false;
}

function releaseClaim(cwd: string): void {
    try {
        unlinkSync(claimPath(cwd));
    } catch {
        // already gone
    }
}

export function acquireLock(cwd: string): AcquireResult {
    const path = lockPath(cwd);

    try {
        mkdirSync(dirname(path), { recursive: true });
    } catch {
        // a read-only directory must not block voice; the lock is advisory
    }

    // Exclusive create first: two processes starting at the same moment cannot
    // both observe "no lock" and then both write one.
    let createdFd: number | undefined;

    try {
        createdFd = openSync(path, "wx");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
            // Cannot inspect or create (permissions); treat as available.
            writeLock(cwd);

            return { ok: true };
        }
    }

    if (createdFd !== undefined) {
        // We own the pathname. Write the payload through that same descriptor and
        // never rename: a later rename could land on top of a lock another process
        // took over in the meantime, which is how both callers ended up "holding"
        // voice at once.
        const written = writeLockToFd(createdFd, cwd);

        return written
            ? { ok: true }
            : { ok: false, lock: readLock(cwd) ?? selfLock(cwd), reason: "unwritable" };
    }

    const existing = readLock(cwd);

    if (
        existing
        && !isOurs(existing)
        && existing.pid !== process.pid
        && isAlive(existing.pid)
        && !isStale(existing, lockAgeMs(path))
    ) {
        return { ok: false, lock: existing, reason: "busy" };
    }

    // Stale, empty or ours: take it over under a claim, then confirm the write won.
    if (!acquireClaim(cwd)) {
        const winner = readLock(cwd);

        return { ok: false, lock: winner ?? existing ?? selfLock(cwd), reason: "busy" };
    }

    try {
        const again = readLock(cwd);

        if (
            again
            && !isOurs(again)
            && again.pid !== process.pid
            && isAlive(again.pid)
            && !isStale(again, lockAgeMs(path))
        ) {
            return { ok: false, lock: again, reason: "busy" };
        }

        if (!writeLock(cwd)) {
            return { ok: false, lock: again ?? existing ?? selfLock(cwd), reason: "unwritable" };
        }

        const written = readLock(cwd);

        return isOurs(written)
            ? { ok: true }
            : { ok: false, lock: written ?? again ?? selfLock(cwd), reason: "busy" };
    } finally {
        releaseClaim(cwd);
    }
}

/** A lock belonging to this process, for error messages when there is no other. */
function selfLock(cwd: string): VoiceLock {
    return { pid: process.pid, cwd, startedAt: new Date().toISOString(), token: PROCESS_LOCK_TOKEN };
}

/** Write the lock atomically (unique temp name). Returns false only on real failure. */
/** Age of the lock file in ms, or +Infinity when it is missing. */
function lockAgeMs(path: string): number {
    try {
        return Date.now() - statSync(path).mtimeMs;
    } catch {
        return Number.POSITIVE_INFINITY;
    }
}

/**
 * Write our lock through a descriptor we already created exclusively.
 *
 * The payload must go through that same `wx` descriptor: writing a temporary file
 * and renaming it over the lock could land on top of a lock another process took
 * over in the meantime, which is how both callers ended up believing they held it.
 */
function writeLockToFd(fd: number, cwd: string): boolean {
    try {
        writeFileSync(fd, `${JSON.stringify(selfLock(cwd), null, 2)}\n`, "utf8");
        fsyncSync(fd);

        return true;
    } catch {
        return false;
    } finally {
        try {
            closeSync(fd);
        } catch {
            // already closed
        }
    }
}

function writeLock(cwd: string): boolean {
    const path = lockPath(cwd);
    const lock = selfLock(cwd);
    // A shared `${path}.tmp` was the second half of the takeover race: two writers
    // clobbered the same temporary file, one rename failed, and the failure was
    // swallowed while both callers were told they held the lock.
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;

    try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(temporary, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
        renameSync(temporary, path);

        return true;
    } catch {
        try {
            unlinkSync(temporary);
        } catch {
            // ignore
        }

        // A read-only agent directory cannot hold a lock at all. Reporting it as
        // "busy" would be a lie, so the caller gets a distinct reason.
        return false;
    }
}

/**
 * Refresh our lock's heartbeat.
 *
 * A live owner must never be taken over for being old; the heartbeat only lets a
 * hung or abandoned owner be reclaimed after `LOCK_HEARTBEAT_MS`.
 */
export function touchLock(cwd: string): void {
    try {
        const now = new Date();

        utimesSync(lockPath(cwd), now, now);
    } catch {
        // already gone, or a read-only directory: the lock stays advisory
    }
}

export function releaseLock(cwd: string): void {
    const existing = readLock(cwd);

    if (!isOurs(existing)) {
        return;
    }

    try {
        unlinkSync(lockPath(cwd));
    } catch {
        // ignore
    }
}

/**
 * Asking the running owner to hand voice over.
 *
 * `acquireLock` refuses a lock held by a live process, and that used to be a dead
 * end: the second Pi session said "voice is already running" and did nothing about
 * it. A request file is how that session asks instead — `/voice on` writes it, the
 * owner notices it inside its idle tick, stops its own voice (persisting the
 * resumption handle, so the conversation continues rather than restarting), releases
 * the lock, and clears the request only *after* its transport is gone. That ordering
 * is what keeps the second session from taking the lock while the microphone is
 * still open ("device busy" on Windows).
 *
 * Nothing here is a listener or a second process: one small file in the agent
 * directory, read by a tick that already exists.
 */
export interface TakeoverRequest {
    pid: number;
    token: string;
    cwd: string;
    requestedAt: string;
}

/** A request nobody honours expires, so it cannot block voice forever. */
const TAKEOVER_TTL_MS = 60_000;

/** Where this workspace's handover request lives. Exported so tests can forge a claim. */
export function takeoverPath(cwd: string): string {
    return `${lockPath(cwd)}.takeover`;
}

function readTakeoverRaw(cwd: string): TakeoverRequest | undefined {
    try {
        const parsed: unknown = JSON.parse(readFileSync(takeoverPath(cwd), "utf8"));

        if (!parsed || typeof parsed !== "object") {
            return undefined;
        }

        const request = parsed as TakeoverRequest;

        return typeof request.pid === "number" && typeof request.token === "string"
            ? request
            : undefined;
    } catch {
        return undefined;
    }
}

function isFresh(request: TakeoverRequest): boolean {
    const at = Date.parse(request.requestedAt ?? "");

    return Number.isFinite(at) && Date.now() - at < TAKEOVER_TTL_MS;
}

/**
 * Write a handover request. Returns false when another live session is already
 * waiting to be handed voice: two askers cannot both be honoured by one owner, and
 * overwriting the pending request would send the handover to the wrong one.
 */
export function requestTakeover(cwd: string): boolean {
    const pending = readTakeoverRaw(cwd);

    if (pending && pending.pid !== process.pid && pending.token !== PROCESS_LOCK_TOKEN && isAlive(pending.pid) && isFresh(pending)) {
        return false;
    }

    // Two processes that both saw "no pending request" used to each write one and
    // both report success (LOCK-003). Claim the pathname exclusively first.
    if (!acquireTakeoverClaim(cwd)) {
        return false;
    }

    // Re-check under the claim: another process may have written a live request
    // between the read above and the claim. Overwriting it let both processes
    // shut down and both persist a final session, so the second start resumed
    // from a stale handle and lost the user's last turn.
    const rival = readTakeoverRaw(cwd);

    if (rival && rival.pid !== process.pid && rival.token !== PROCESS_LOCK_TOKEN && isAlive(rival.pid) && isFresh(rival)) {
        releaseTakeoverClaim(cwd);

        return false;
    }

    const request: TakeoverRequest = {
        pid: process.pid,
        token: PROCESS_LOCK_TOKEN,
        cwd,
        requestedAt: new Date().toISOString(),
    };
    const path = takeoverPath(cwd);
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;

    try {
        mkdirSync(dirname(path), { recursive: true });

        // Write through a descriptor we hold open, then prove the pathname still
        // resolves to *our* inode. A rival that renamed over the path between the
        // claim and this write would otherwise leave us writing to an unlinked
        // inode while both callers reported success.
        const fd = openSync(temporary, "wx");
        const ourInode = fstatSync(fd);

        try {
            writeFileSync(fd, `${JSON.stringify(request, null, 2)}\n`, "utf8");
        } finally {
            closeSync(fd);
        }

        renameSync(temporary, path);

        const landed = statSync(path);

        // A mismatch means a rival won the rename: the pathname is theirs now.
        // Unlinking it here deleted the winner's request, so neither process was
        // handed voice and both timed out.
        if (landed.dev !== ourInode.dev || landed.ino !== ourInode.ino) {
            return false;
        }

        return true;
    } catch {
        try {
            unlinkSync(temporary);
        } catch {
            // ignore
        }

        return false;
    } finally {
        releaseTakeoverClaim(cwd);
    }
}

/** Exclusive claim on the takeover pathname, so only one requester proceeds. */
function acquireTakeoverClaim(cwd: string): boolean {
    const path = `${takeoverPath(cwd)}.claim`;

    try {
        const fd = openSync(path, "wx");

        closeSync(fd);

        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            // A crashed requester leaves the claim behind; break an ancient one.
            try {
                if (Date.now() - statSync(path).mtimeMs > CLAIM_TTL_MS) {
                    unlinkSync(path);

                    return acquireTakeoverClaim(cwd);
                }
            } catch {
                // ignore
            }

            return false;
        }

        // No permission to claim: stay advisory rather than blocking voice.
        return true;
    }
}

function releaseTakeoverClaim(cwd: string): void {
    try {
        unlinkSync(`${takeoverPath(cwd)}.claim`);
    } catch {
        // already gone
    }
}

/**
 * The handover request this process should honour, or nothing.
 *
 * A request written by this process, by a process that has since died, or older
 * than the expiry is dropped rather than honoured — the file is removed so a dead
 * asker cannot leave it behind for the next owner.
 */
export function readTakeoverRequest(cwd: string): TakeoverRequest | undefined {
    const request = readTakeoverRaw(cwd);

    if (!request) {
        return undefined;
    }

    if (request.pid === process.pid || request.token === PROCESS_LOCK_TOKEN) {
        return undefined;
    }

    if (!isAlive(request.pid) || !isFresh(request)) {
        clearTakeoverRequest(cwd);

        return undefined;
    }

    return request;
}

/**
 * Remove a request the owner has honoured. When a *newer* request from a different
 * process has arrived in the meantime, that one is left alone for the next tick.
 */
export function clearTakeoverRequest(cwd: string, honoured?: TakeoverRequest): void {
    if (honoured) {
        const current = readTakeoverRaw(cwd);

        if (current && (current.pid !== honoured.pid || current.token !== honoured.token)) {
            return;
        }
    }

    try {
        unlinkSync(takeoverPath(cwd));
    } catch {
        // already gone
    }
}