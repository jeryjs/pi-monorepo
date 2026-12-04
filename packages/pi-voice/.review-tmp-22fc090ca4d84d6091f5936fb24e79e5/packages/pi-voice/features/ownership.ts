/**
 * Workspace ownership: one voice session per project directory.
 *
 * `/voice on` in a second Pi session is a switch, not a refusal: the owner stops its
 * own voice first (that is `/voice off` there), so one microphone, one wake engine
 * and one Live socket move across instead of a second set being opened. The owner
 * releases only after its transport is gone, so the wait is bounded and the device
 * is never held twice.
 *
 * Extracted from `VoiceController` as part of the feature split.
 */

import { acquireLock, clearTakeoverRequest, isAlive, requestTakeover } from "../lock.ts";
import { log, sleep } from "../util.ts";

/** Poll interval while waiting for a handover. */
const TAKEOVER_POLL_MS = 200;

/** How long the session holding voice is given to hand it over. Its tick is 2 s. */
export const TAKEOVER_WAIT_MS = 8_000;

/**
 * Voice is held by another live Pi session in this workspace.
 *
 * Not a failure the user has to debug: the remedy is a slash command in one of the
 * two sessions, so callers render `notice` as a warning. The message *is* the notice,
 * so anything that only logs the error still carries the instruction.
 */
export class VoiceBusyError extends Error {
    readonly ownerPid: number;
    readonly reason: "busy" | "takeover-timeout";
    readonly waitedMs?: number;

    constructor(reason: "busy" | "takeover-timeout", ownerPid: number, waitedMs?: number) {
        super(
            reason === "takeover-timeout"
                ? `voice is still held by another Pi session (pid ${ownerPid}) — it did not answer the`
                    + ` switch request within ${Math.round((waitedMs ?? TAKEOVER_WAIT_MS) / 1000)}s.`
                    + " Run /voice off there, then /voice on here."
                : `voice is running in another Pi session (pid ${ownerPid}) in this workspace.`
                    + " Run /voice on here to switch voice to this session: that stops the voice in"
                    + " the other session and resumes this conversation here. Or run /voice off there.",
        );

        this.name = "VoiceBusyError";
        this.ownerPid = ownerPid;
        this.reason = reason;
        this.waitedMs = waitedMs;
    }

    /** The instruction shown as a warning: where voice lives now, and how to move it. */
    get notice(): string {
        return this.message;
    }
}

export interface OwnershipResult {
    handedOverFrom?: number;
}

export interface OwnershipOptions {
    /** Bound on waiting for the current owner to hand voice over. */
    takeoverWaitMs: number;
    /** Throw if the start that is waiting has been cancelled. */
    assertCurrent: () => void;
}

export async function acquireOwnership(cwd: string, options: OwnershipOptions): Promise<OwnershipResult> {
    const lock = acquireLock(cwd);

    if (lock.ok) {
        return {};
    }

    if (lock.reason === "unwritable") {
        throw new Error(`voice could not write its lock file in ${lock.lock.cwd} (is the agent directory read-only?)`);
    }

    const ownerPid = lock.lock.pid;

    // A dead owner is not a handover: acquireLock already takes a stale lock over,
    // so a refusal here means a live instance is holding voice right now.
    if (!isAlive(ownerPid) || !requestTakeover(cwd)) {
        throw new VoiceBusyError("busy", ownerPid);
    }

    log("controller", `asking pid ${ownerPid} to hand voice over`);

    const deadline = Date.now() + options.takeoverWaitMs;

    try {
        while (Date.now() < deadline) {
            await sleep(TAKEOVER_POLL_MS);
            options.assertCurrent();

            const next = acquireLock(cwd);

            if (next.ok) {
                log("controller", `voice taken over from pid ${ownerPid}`);

                return { handedOverFrom: ownerPid };
            }

            if (next.reason === "unwritable") {
                throw new Error(
                    `voice could not write its lock file in ${next.lock.cwd} (is the agent directory read-only?)`,
                );
            }

            if (next.lock.pid !== ownerPid) {
                // A third session won while we were waiting; asking again would only
                // queue behind it, so the user is told who holds voice now.
                throw new VoiceBusyError("busy", next.lock.pid);
            }
        }

        throw new VoiceBusyError("takeover-timeout", ownerPid, options.takeoverWaitMs);
    } catch (error) {
        // We asked and did not get voice: withdraw the ask. While our request is on
        // disk and fresh it is the only one an owner can see, so clearing it cannot
        // drop somebody else's. Left behind, an owner that is merely slow to answer
        // still honours it (up to the 60 s expiry) and stops its own voice for a
        // caller that already gave up.
        clearTakeoverRequest(cwd);

        throw error;
    }
}