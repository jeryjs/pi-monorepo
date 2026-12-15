/**
 * Session wiring: the bridge between a `LiveSession` and the controller.
 *
 * Every socket event is translated here into controller state changes, so the
 * controller itself stays free of protocol detail.
 *
 * Extracted from `VoiceController` as part of the feature split.
 */

import type { LiveSession, ToolCall } from "../live/session.ts";
import type { VoiceConfig } from "../config.ts";
import type { ModelCapabilities } from "../capabilities.ts";
import type { AgentBridge } from "../bridge/agent.ts";
import type { VoiceControl } from "../bridge/tools.ts";
import { dispatchTool } from "../bridge/tools.ts";
import { clearPersistedHandle } from "../persist.ts";
import { persistVoiceState } from "../state.ts";
import { log, warn } from "../util.ts";

/** A notice is owed an answer for this long after `pi_ask` is delivered. */
const AWAITING_REPLY_MS = 10 * 60_000;

/** How long to wait before retrying after a quota refusal, so setup can settle. */
const QUOTA_RETRY_MS = 200;

export interface SessionWiringContext {
    config: () => VoiceConfig;
    capabilities: () => ModelCapabilities;
    bridge: () => AgentBridge;
    /** The controller, passed to the voice tools. */
    control: () => VoiceControl;
    /** Replace the config (a quota refusal drops grounding). */
    setConfig: (config: VoiceConfig) => void;
    /** Mutate the setup snapshot in place (a quota refusal drops grounding). */
    degradeSetup: () => { searchGrounding: boolean } | undefined;
    /** The controller's "I heard the user" timestamp. */
    noteVoice: () => void;
    /** The controller's "the model produced audio" timestamp. */
    noteAudioOut: () => void;
    /**
     * Hand model PCM to the speakers.
     *
     * This used to be `this.#native?.play(bytes)` inline. The refactor dropped both
     * the payload and the call, so the session connected, the mic streamed and the
     * tools ran, but nothing was ever played.
     */
    playAudio: (bytes: Uint8Array) => void;
    /** Held notices and the cut-sentence mute. */
    notices: {
        isMuted: boolean;
        turnStarted: () => void;
        turnEnded: () => void;
        reset: () => void;
    };
    /** Replay buffered wake audio and mark the session live. */
    flushWakeAudio: () => void;
    /** Is the controller asleep? */
    isDormant: () => boolean;
    /** Did the user speak the wake phrase while dormant? */
    isWakePending?: () => boolean;
    /** Re-render the status bar. */
    renderStatus: (force?: boolean) => void;
    /** Record the last stream error (shown by /voice status). */
    onError: (message: string) => void;
    /** Park the session after a death. */
    armDormant: (reason: string) => void;
    /** Tell the user something no other channel can. */
    tellUser: (message: string, kind?: "info" | "warning" | "error") => void;
    /** Persist the newest resumption handle (rate-limited by the caller). */
    saveHandle: (handle: string | undefined) => void;
    /** When the last handle write happened. */
    lastPersistAt: () => number;
    setLastPersistAt: (at: number) => void;
    /** The extension API object, for session entries. */
    pi: () => { appendEntry: (type: string, data?: unknown) => void };
    cwd: () => string;
    /** Set the deadline for a spoken request Pi has not answered yet. */
    setAwaitingReply: (until: number) => void;
}

/**
 * Attach every `LiveSession` listener.
 *
 * The returned function is not needed: the session is discarded wholesale on
 * teardown, and each handler is scoped to its own generation by the session.
 */
export function wireSession(session: LiveSession, ctx: SessionWiringContext): void {
    session.on("audio", (bytes) => {
        // The tail of a sentence we deliberately cut: playing it would put two
        // voices on top of each other, which is exactly what the user heard.
        if (ctx.notices.isMuted) {
            return;
        }

        ctx.playAudio(bytes);
        ctx.noteAudioOut();
        // A turn is open from its first audio frame until the server ends it.
        ctx.notices.turnStarted();
        // The model speaking counts as conversation activity, so the idle gate
        // counts from the end of its sentence rather than from the last thing we
        // said.
        ctx.noteVoice();
    });

    session.on("turnComplete", () => {
        // The old turn is finished: a notice held back for that reason can go now.
        ctx.notices.turnEnded();
    });

    session.on("toolCall", (call: ToolCall) => {
        void (async () => {
            try {
                const response = await dispatchTool(call, {
                    config: ctx.config(),
                    capabilities: ctx.capabilities(),
                    bridge: ctx.bridge(),
                    control: ctx.control(),
                });

                const status = (response.response as { status?: unknown }).status;

                if (call.name === "pi_ask" && (status === "sent" || status === "steering")) {
                    ctx.setAwaitingReply(Date.now() + AWAITING_REPLY_MS);
                    log("controller", "pi_ask delivered; waiting for Pi's reply to speak");
                }

                // The outbox may have drained since the call finished, so wait a
                // tick before retrying - an immediate second attempt queued nothing
                // new and made the boolean look like a silent drop. If it is still
                // full the result is gone and the model is waiting on a call that
                // will never resolve, so say that instead of losing it quietly.
                if (!session.sendToolResult([response])) {
                    await new Promise((resolve) => setTimeout(resolve, 50));

                    if (!session.sendToolResult([response])) {
                        warn("tool", `tool result for ${call.id} was dropped: the Live outbox is full`);
                    }
                }
            } catch (error) {
                warn("tool", `dispatch failed: ${String(error)}`);

                // The exception path matters most: a build that throws leaves the
                // model waiting on a call that never resolves, so a dropped error
                // result has to be reported too.
                const failure = { id: call.id, name: call.name, response: { error: String(error) } };

                if (!session.sendToolResult([failure])) {
                    warn("tool", `error result for ${call.id} was dropped: the Live outbox is full`);
                }
            }
        })();
    });

    session.on("interrupted", () => {
        ctx.notices.turnEnded();
    });

    session.on("state", (state) => {
        // `sleeping` counts too: the session was built with startSleeping, so a
        // socket opened while gated reports setup-complete as sleeping. Only flush
        // and open the mic when a wake phrase actually asked for it; a background
        // reconnect while idle-sleeping or dormant must stay quiet.
        if (ctx.isDormant() && (ctx.isWakePending?.() ?? true) && (state === "live" || state === "sleeping")) {
            ctx.flushWakeAudio();
        }

        ctx.renderStatus(true);
    });

    session.on("handleInvalid", () => {
        // The persisted handle was rejected; make sure a restart does not reuse it.
        persistVoiceState(ctx.pi() as never, {
            handle: undefined,
            model: ctx.config().model,
            voice: ctx.config().voice,
        });
        clearPersistedHandle(ctx.cwd());
        ctx.tellUser("Saved voice session expired. Starting a fresh one.");
    });

    session.on("resumption", (handle) => {
        const now = Date.now();

        if (now - ctx.lastPersistAt() > 20_000) {
            ctx.setLastPersistAt(now);
            persistVoiceState(ctx.pi() as never, {
                handle,
                model: ctx.config().model,
                voice: ctx.config().voice,
            });
            ctx.saveHandle(handle);
        }
    });

    session.on("goAway", (ms) => {
        log("controller", `server will rotate the connection in ${Math.round(ms)}ms`);
    });

    // The socket is gone and will not be retried: back to wake-word listening
    // with an honest status, so the next "hey pi" opens a fresh session instead
    // of the user having to restart Pi.
    session.on("dormant", ({ reason }) => {
        ctx.notices.reset();
        warn("live", `session closed (${reason}); listening for the wake phrase again`);
        ctx.armDormant(`Gemini closed the voice session (${reason}). Say the wake phrase to start a new one.`);
    });

    session.on("error", (error) => {
        warn("live", error.message);
        ctx.onError(error.message);

        // Live grounding is refused on free-tier projects with the same "quota"
        // close. Drop it and retry once instead of dying.
        const quota = /quota|billing|exceeded/i.test(error.message);
        const setup = ctx.degradeSetup();

        if (quota && setup?.searchGrounding) {
            setup.searchGrounding = false;
            ctx.setConfig({ ...ctx.config(), searchGrounding: false });
            log("controller", "quota refused: retrying without Google Search grounding");
            ctx.tellUser("Google Search grounding needs a billed project; reconnecting without it.", "warning");

            setTimeout(() => session.reconnectNow(), QUOTA_RETRY_MS).unref?.();

            return;
        }

        // Only park when the session is actually dead. `#fail` sets the state to
        // "error" and then schedules a reconnect, so keying on the state parked a
        // controller whose socket was about to come back: the status bar said
        // asleep while the session went live and billed, `#feedMic` dropped every
        // frame and the max-session timer was cleared. Only a wake phrase returned
        // it. `#stopRetrying` and the terminal close paths set `fatal`; a transient
        // failure does not.
        if (session.fatal) {
            ctx.armDormant(error.message);
        }
        ctx.tellUser(error.message, "error");
    });
}