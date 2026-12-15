/**
 * File-backed resumption state.
 *
 * Session entries disappear with `--no-session` and may be unavailable after a
 * restart, so the latest handle is also written to the agent directory, keyed by
 * workspace. Resumption tokens are valid for two hours after a session ends.
 */

import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { agentDir } from "./keychain.ts";
import { warn, workspaceKey } from "./util.ts";

export interface PersistedVoiceState {
    handle?: string;
    model?: string;
    voice?: string;
    cwd?: string;
    updatedAt?: string;
    /**
     * Monotonic write counter per controller. Used to ignore a late write from a
     * connection that has already been replaced, without having to guess from
     * timestamps (a fast restart-loop used to have every new handle rejected as
     * "too recent", so the stored handle never advanced past the first one).
     */
    seq?: number;
}

const FILE = "pi-voice-state.json";
const TTL_MS = 2 * 60 * 60_000;

function statePath(): string {
    return process.env.PI_VOICE_STATE || join(agentDir(), FILE);
}

function keyFor(cwd: string): string {
    // Same normalisation as lockPath(): a handle saved under one spelling of the
    // workspace must be found under the other.
    return createHash("sha1").update(workspaceKey(cwd)).digest("hex").slice(0, 16);
}

function readAll(): Record<string, PersistedVoiceState> {
    let raw: string;

    try {
        raw = readFileSync(statePath(), "utf8");
    } catch {
        // Missing or unreadable: nothing to preserve.
        return {};
    }

    try {
        const parsed: unknown = JSON.parse(raw);

        return parsed && typeof parsed === "object" ? (parsed as Record<string, PersistedVoiceState>) : {};
    } catch {
        // A corrupt file used to look empty and was then replaced, destroying every
        // workspace's handle with no diagnostic (STATE-003).
        try {
            renameSync(statePath(), `${statePath()}.corrupt-${Date.now().toString(36)}.bak`);
        } catch {
            // best effort
        }

        return {};
    }
}

/** A lock older than this belongs to a crashed writer and may be broken. */
const LOCK_STALE_MS = 30_000;

function writeAll(data: Record<string, PersistedVoiceState>): void {
    const path = statePath();

    try {
        mkdirSync(dirname(path), { recursive: true });
        // Unique temp name: every workspace shares this file, so a fixed `.tmp` meant
        // two writers could clobber each other's temporary file and one rename would
        // fail — silently, taking the other workspace's handle with it.
        const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        writeFileSync(temporary, `${JSON.stringify(prune(data), null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        renameSync(temporary, path);
    } catch (error) {
        // A read-only agent directory must not break voice, but say so once.
        warn("persist", `could not write ${path}: ${String(error)}`);
    }
}

/** Drop entries whose handle has expired: the file is shared across workspaces. */
function prune(data: Record<string, PersistedVoiceState>): Record<string, PersistedVoiceState> {
    const kept: Record<string, PersistedVoiceState> = {};
    const now = Date.now();

    for (const [key, entry] of Object.entries(data)) {
        const age = entry.updatedAt ? now - Date.parse(entry.updatedAt) : Number.POSITIVE_INFINITY;

        // A record without a handle carries nothing worth keeping either.
        if (entry.handle && Number.isFinite(age) && age <= TTL_MS) {
            kept[key] = entry;
        }
    }

    return kept;
}

/** Highest sequence ever written for this workspace, even if the entry has expired. */
export function persistedSeq(cwd: string): number {
    const entry = readAll()[keyFor(cwd)];

    return typeof entry?.seq === "number" ? entry.seq : 0;
}

export function loadPersistedHandle(cwd: string): PersistedVoiceState | undefined {
    const entry = readAll()[keyFor(cwd)];

    if (!entry?.handle) {
        return undefined;
    }

    // Compare normalised keys. `keyFor` already scopes the entry to this workspace,
    // so a raw string compare here threw away a handle that was saved under the
    // other spelling of the same folder (`Y:\proj` vs `y:\proj`, or a symlink on
    // POSIX): the lock was shared but the conversation restarted from scratch.
    if (entry.cwd && workspaceKey(entry.cwd) !== workspaceKey(cwd)) {
        return undefined;
    }

    const age = entry.updatedAt ? Date.now() - Date.parse(entry.updatedAt) : Number.POSITIVE_INFINITY;

    if (!Number.isFinite(age) || age > TTL_MS) {
        return undefined;
    }

    return entry;
}

function pauseMs(ms: number): void {
    try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    } catch {
        // Fallback when SharedArrayBuffer is unavailable.
    }
}

/**
 * Serialize state-file read-modify-write across workspaces/processes.
 *
 * Never throws: callers run inside teardown, before the transport, socket and
 * lock are released. A throw here used to abort the rest of the cleanup and
 * leak ffmpeg/ffplay, leaving "device busy" on the next start.
 */
function withStateLock(fn: () => void): void {
    const lock = `${statePath()}.lock`;

    try {
        mkdirSync(dirname(lock), { recursive: true });
    } catch {
        // A read-only agent directory must not break voice.
        return;
    }

    let guard: number | undefined;

    for (let attempt = 0; attempt < 10; attempt++) {
        try {
            guard = openSync(lock, "wx");
            break;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                warn("persist", `could not lock ${lock}: ${String(error)}`);

                return;
            }

            // A crashed writer leaves the lock behind. Break one older than the
            // heartbeat window rather than giving up forever.
            try {
                if (Date.now() - statSync(lock).mtimeMs >= LOCK_STALE_MS) {
                    // Rename rather than unlink. Two contenders could both read a
                    // stale lock and both unlink it, and then both create it, so
                    // both believed they held it. Only one rename can win; the
                    // loser's openSync("wx") still fails and it retries.
                    const broken = `${lock}.broken-${randomBytes(4).toString("hex")}`;

                    try {
                        renameSync(lock, broken);
                        unlinkSync(broken);
                    } catch {
                        // Another contender broke it first.
                    }

                    continue;
                }
            } catch {
                // Vanished while checking; retry acquiring immediately.
                continue;
            }

            if (attempt < 9) {
                pauseMs(5);
            }
        }
    }

    if (guard === undefined) {
        // Ten contended attempts (~45ms) is not proof the lock is abandoned, so the
        // update is dropped. Say so: a silently lost handle is a conversation that
        // restarts from scratch with nothing in the log to explain why.
        warn("persist", `could not lock ${lock} after 10 attempts; dropping this state update`);

        return;
    }

    try {
        fn();
    } catch (error) {
        warn("persist", `state update failed: ${String(error)}`);
    } finally {
        closeSync(guard);

        try {
            unlinkSync(lock);
        } catch {
            // already gone
        }
    }
}

export function savePersistedHandle(cwd: string, state: Omit<PersistedVoiceState, "cwd" | "updatedAt">): void {
    const key = keyFor(cwd);

    // Serialize the whole read-modify-write: checking `seq` inside the lock
    // prevents a stale writer from overwriting a newer handle written concurrently.
    withStateLock(() => {
        const data = readAll();
        const previous = data[key];

        // Never let an older connection's handle overwrite a newer one.
        if (
            typeof state.seq === "number"
            && typeof previous?.seq === "number"
            && state.seq < previous.seq
        ) {
            return;
        }

        data[key] = { ...state, cwd, updatedAt: new Date().toISOString() };
        writeAll(data);
    });
}

export function clearPersistedHandle(cwd: string): void {
    const key = keyFor(cwd);

    withStateLock(() => {
        const data = readAll();

        if (key in data) {
            delete data[key];
            writeAll(data);
        }
    });
}