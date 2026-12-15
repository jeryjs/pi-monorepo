/**
 * LiveSession: owns one Gemini Live WebSocket and keeps a *logical* session
 * alive across the server's ~10 minute connection resets via session resumption.
 *
 * Responsibilities kept here (and only here):
 *   - open/setup the socket, parse server messages
 *   - auto-reconnect with backoff, resuming from the last resumption handle
 *   - upstream gating (streaming vs. sleeping) without dropping the session
 *   - tool-call, transcription, interruption, usage and GoAway signals
 */

import { Emitter, backoffDelay, log, warn } from "../util.ts";
import { crashTrail } from "../crashlog.ts";
import {
    audioInputMessage,
    clientContentMessage,
    decodePcmBase64,
    durationToMs,
    liveSocketUrl,
    parseServerMessage,
    toolResponseMessage,
    type FunctionResponse,
    type ServerMessage,
} from "./protocol.ts";
import { isBinaryFrame, SUPPORTED_WIRE_FORMAT } from "./protocol.ts";

export type LiveState = "idle" | "connecting" | "live" | "sleeping" | "reconnecting" | "closed" | "error";

export interface ToolCall {
    id: string;
    name: string;
    args: Record<string, unknown>;
}

export interface LiveSessionEvents {
    audio: Uint8Array;
    transcript: { side: "user" | "model"; text: string; final: boolean };
    toolCall: ToolCall;
    toolCancel: string[];
    interrupted: undefined;
    turnComplete: undefined;
    idle: undefined;
    /** Retry with a fresh session: the stored resumption handle was rejected. */
    handleInvalid: undefined;
    /**
     * The socket is gone and will not be retried automatically: the caller should
     * go back to wake-word listening, where the wake phrase reconnects. Sent for a
     * bare "Session closed" and after the retry budget is spent.
     */
    dormant: { reason: string };
    state: LiveState;
    resumption: string;
    goAway: number;
    usage: { total: number; prompt: number; response: number };
    error: Error;
    inputActivity: "start" | "end";
}

export interface LiveSessionOptions {
    apiKey: string;
    /** Build the `setup` object; the session passes the current resumption handle. */
    buildSetup: (resumptionHandle: string | undefined) => Record<string, unknown>;
    /** Start with the mic gated (always-on wake-word mode). */
    startSleeping?: boolean;
    /**
     * A wake word can reconnect on demand. When true, closes that are pointless to
     * retry (the server's own "Session closed", retries exhausted) go *dormant*
     * instead of fatal, so saying the wake phrase opens a fresh socket.
     */
    wakeAvailable?: boolean;
}

interface WebSocketLike {
    readyState: number;
    /** Gemini sends server messages as binary frames; force ArrayBuffer delivery. */
    binaryType?: string;
    send(data: string | Uint8Array): void;
    close(code?: number, reason?: string): void;
    addEventListener(type: string, listener: (event: { data?: unknown; code?: number; reason?: string; message?: string }) => void): void;
}

const OPEN = 1;
export const MAX_RECONNECT_ATTEMPTS = 5;
/**
 * How long a connection must stay live before a later clean close is treated as a
 * normal rotation rather than part of a clean-close loop.
 */
const STABLE_LIVE_MS = 30_000;
/** How many 1008 "already connected" refusals to accept before giving up. */
const MAX_CONCURRENT_REFUSALS = 5;

/**
 * How long to wait for a socket's `close` event before concluding the socket is
 * gone anyway. A socket still in CONNECTING has no `close` event to give, and
 * waiting on one forever left the resume path frozen.
 */
const CLOSE_OBSERVE_TIMEOUT_MS = 2_000;
/** Dial this soon after an *observed* close: the server is already freeing the slot. */
const RESUME_AFTER_CLOSE_MS = 150;
/**
 * Dial this late when the close was never observed. The server holds the old client
 * slot for about a second, and racing it is what produced 1008 "already connected".
 */
const RESUME_AFTER_UNOBSERVED_MS = 1_200;

/**
 * Close reasons that will never succeed by retrying. Retrying a quota/billing
 * refusal is what turns one 1011 into a storm of rejected Live sessions.
 */
const FATAL_REASONS = [
    /quota/i,
    /exceeded your current quota/i,
    /billing/i,
    /resource_exhausted/i,
    /api key not valid/i,
    /api_key_invalid/i,
    /permission_denied/i,
    /unauthenticated/i,
    /thinking level must be specified/i,
];

export function isFatalClose(code: number | undefined, reason: string | undefined): boolean {
    // 1007 = invalid argument: the setup itself is wrong, retrying cannot help.
    if (code === 1007) {
        return true;
    }

    // 1008 = policy violation, but the same code carries the server's plain
    // "Session closed" when it ends an idle session. That one is recoverable, and
    // treating it as fatal is what left voice dead until Pi was restarted.
    if (code === 1008) {
        return !isDormantClose(code, reason);
    }

    const detail = reason ?? "";

    return FATAL_REASONS.some((pattern) => pattern.test(detail));
}

/**
 * A close that means "this socket is finished" rather than "this setup is broken".
 *
 * Gemini ends an idle or long-lived session with `1008: Session closed`; the right
 * response is to stop talking to a socket that is gone and wait to be woken, not to
 * mark the voice unusable.
 */
export function isDormantClose(code: number | undefined, reason: string | undefined): boolean {
    if (code !== 1008) {
        return false;
    }

    const detail = (reason ?? "").trim();

    return detail === "" || /session\s+(is\s+)?closed|^closed$|expired|goaway/i.test(detail);
}

/** A rejected resumption handle: recoverable by starting a fresh session. */
export function isStaleHandleClose(code: number | undefined, reason: string | undefined): boolean {
    if (code !== 1007 && code !== 1008) {
        return false;
    }

    return /session not found|invalid argument/i.test(reason ?? "");
}

/**
 * The server refusing a second client for a session that still holds one. It is
 * transient — the old slot frees within about a second and a fresh dial succeeds —
 * so treating it as a fatal 1008 kept the poison resumption handle and left voice
 * dead until Pi restarted.
 */
export function isConcurrentSessionClose(code: number | undefined, reason: string | undefined): boolean {
    return code === 1008 && /already connected to an existing client/i.test(reason ?? "");
}

export function friendlyCloseError(code: number | undefined, reason: string | undefined): string {
    const detail = (reason ?? "").trim();

    if (/quota|billing|exceeded/i.test(detail)) {
        return `Gemini Live quota/billing refused the session: ${detail} `
            + "Wait for the per-minute window, check billing for this project in AI Studio, or switch model "
            + "with /voice model. Run /voice diagnose to test the key.";
    }

    if (code === 1007) {
        return `Gemini rejected the session setup: ${detail || "invalid argument"}. Run /voice diagnose.`;
    }

    if (/api key|permission|unauthenticated/i.test(detail)) {
        return `Gemini authentication failed: ${detail}. Check /voice key.`;
    }

    return `Gemini Live closed ${code ?? ""}${detail ? ": " + detail : ""}`;
}

function createWebSocket(url: string): WebSocketLike {
    const Ctor = (globalThis as unknown as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;

    if (!Ctor) {
        throw new Error("Global WebSocket is unavailable (Node >= 22 required).");
    }

    const socket = new Ctor(url);
    // Live API frames are JSON delivered as binary; without this they arrive as Blob.
    socket.binaryType = "arraybuffer";

    return socket;
}

function asText(data: unknown): string | undefined {
    if (typeof data === "string") {
        return data;
    }

    if (data instanceof ArrayBuffer) {
        return Buffer.from(data).toString("utf8");
    }

    if (ArrayBuffer.isView(data)) {
        return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
    }

    return undefined;
}

/**
 * A payload the model or the user is blocked on.
 *
 * Tool results and approval prompts must never be silently dropped; a notice that
 * is lost is a gap in the conversation, not a wedged session.
 */
export function isCriticalPayload(payload: string): boolean {
    return payload.includes("toolResponse") || payload.includes("voice_approve");
}

export class LiveSession extends Emitter<LiveSessionEvents> {
    #ws: WebSocketLike | undefined;
    #state: LiveState = "idle";
    #handle: string | undefined;
    /** Pending proactive-resume timer from a GoAway, scoped to its connection. */
    #goAwayTimer: ReturnType<typeof setTimeout> | undefined;
    /**
     * The authoritative retry epoch: consecutive server-initiated closes since the
     * last genuinely stable connection (or the last user-authorised start).
     *
     * There used to be two overlapping budgets — a hard-failure `#attempt` that
     * setup reset, and a clean-close counter that setup did not — so an alternating
     * clean/non-clean loop could evade both. Close *kind* now only selects the
     * delay; this counter alone decides when to stop.
     */
    #unstable = 0;
    /** When the current connection reached `live`; 0 = it never did. */
    #liveSince = 0;
    /** Did the current connection reach `setupComplete`? See `STABLE_LIVE_MS`. */
    #sawSetup = false;
    #generation = 0;
    #closedByUser = false;
    #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    /** A close whose `close` event has not been observed yet; it blocks a new dial. */
    #closing: Promise<boolean> | undefined;
    /** Consecutive 1008 "already connected" refusals since the last healthy setup. */
    #concurrentRefusals = 0;
    /** Shared by repeated close() calls so they await one release. */
    #closePromise: Promise<void> | undefined;
    #streaming: boolean;
    #setupComplete = false;
    /** Timer that abandons a socket which never sends `setupComplete`. */
    #setupTimer: ReturnType<typeof setTimeout> | undefined;
    /** Held payloads, each tagged so overflow can drop the disposable ones. */
    #outbox: { payload: string; critical: boolean }[] = [];

    /** Cap on held text so a long outage cannot grow unbounded. */
    static readonly OUTBOX_LIMIT = 64;
    /** How long to wait for `setupComplete` before abandoning the socket. */
    static readonly SETUP_TIMEOUT_MS = 15_000;
    #lastActivity = Date.now();
    #fatal = false;

    readonly #options: LiveSessionOptions;
    #wakeAvailable: boolean;

    constructor(options: LiveSessionOptions) {
        super();
        this.#options = options;
        this.#streaming = !options.startSleeping;
        this.#wakeAvailable = Boolean(options.wakeAvailable);
    }

    /** Keep wake-word availability in sync when `alwaysOn` changes at runtime. */
    setWakeAvailable(available: boolean): void {
        this.#wakeAvailable = available;
    }

    private get options(): LiveSessionOptions {
        return this.#options;
    }

    get state(): LiveState {
        return this.#state;
    }

    get resumptionHandle(): string | undefined {
        return this.#handle;
    }

    /** Seed the handle to resume on the next connect (from persisted session state). */
    setResumptionHandle(handle: string | undefined): void {
        this.#handle = handle;
    }

    get streaming(): boolean {
        return this.#streaming;
    }

    get idleMs(): number {
        return Date.now() - this.#lastActivity;
    }

    /** True when the last failure cannot be fixed by reconnecting. */
    get fatal(): boolean {
        return this.#fatal;
    }

    /** True iff a socket exists or a close/dial for one is in flight. */
    get dialling(): boolean {
        return this.#ws !== undefined || this.#closing !== undefined;
    }

    /** Whether mic audio will reach the model right now. */
    get acceptsMic(): boolean {
        return this.#streaming && this.#state === "live" && this.#setupComplete;
    }

    connect(): void {
        if (this.#ws || this.#closing) {
            // A dial now would open a second Live client while the previous socket is
            // still open or still closing, which the server answers with 1008
            // "already connected to an existing client". Refuse here and let the dial
            // already scheduled after that close serve this request too (I2). The close
            // that blocks us is either one that re-dials when observed, or a deliberate
            // stop, which a wake must not undo.
            return;
        }

        this.#closedByUser = false;
        this.#closePromise = undefined;

        const generation = ++this.#generation;
        this.#setupComplete = false;
        this.#fatal = false;
        // A new dial is a new connection: it has not proved itself stable yet, so
        // it must not inherit the previous connection's stability timestamp.
        this.#liveSince = 0;
        this.#sawSetup = false;
        this.#setState(this.#unstable === 0 ? "connecting" : "reconnecting");

        let socket: WebSocketLike;

        try {
            socket = createWebSocket(liveSocketUrl(this.options.apiKey));
        } catch (error) {
            this.#fail(error instanceof Error ? error : new Error(String(error)));
            return;
        }

        this.#ws = socket;

        socket.addEventListener("open", () => {
            if (generation !== this.#generation) {
                return;
            }

            log("live", "socket open; sending setup");

            // Without this, a socket that opens but never sends `setupComplete`
            // left the session "connecting" forever: every later send was queued
            // into the outbox until it filled, and the user heard nothing at all.
            this.#setupTimer = setTimeout(() => {
                this.#setupTimer = undefined;

                if (generation !== this.#generation || this.#setupComplete) {
                    return;
                }

                log("live", "setup timed out; dropping the socket");
                this.emit("error", new Error("Live setup timed out"));
                // Not 1000: a clean close bypasses the backoff and re-dials every
                // 300 ms. Drop the reference too, or connect() refuses to dial and
                // the session stays wedged in "connecting".
                this.#ws = undefined;
                this.#setupComplete = false;
                const closing = this.#closeSocket(socket, 1011, "setup timeout");
                this.#closing = closing;

                void closing.then((observed) => {
                    if (this.#closing === closing) {
                        this.#closing = undefined;
                    }

                    // If the hung socket never emitted "close", its close listener
                    // never ran, so schedule the reconnect here instead of leaving
                    // non-wake sessions stranded in "error".
                    if (!observed && generation === this.#generation && !this.#closedByUser) {
                        this.#scheduleReconnect(1011, "setup timeout");
                    }
                });
            }, LiveSession.SETUP_TIMEOUT_MS);
            (this.#setupTimer as { unref?: () => void }).unref?.();

            try {
                socket.send(JSON.stringify({ setup: this.options.buildSetup(this.#handle) }));
            } catch (error) {
                // An unguarded throw here escaped into the listener and left the
                // session "connecting" forever with nothing reported.
                this.emit("error", new Error(`could not send setup: ${String(error)}`));
            }
        });

        socket.addEventListener("message", (event) => {
            if (generation !== this.#generation) {
                return;
            }

            this.#handleData(event.data, generation);
        });

        socket.addEventListener("error", (event) => {
            if (generation !== this.#generation) {
                return;
            }

            const detail = event.message ?? "socket error";
            log("live", detail);
            this.emit("error", new Error(detail));
        });

        socket.addEventListener("close", (event) => {
            if (generation !== this.#generation) {
                return;
            }

            // Otherwise the timer fires up to 15s later and reports a setup
            // timeout for a socket that had already closed and parked.
            if (this.#setupTimer) {
                clearTimeout(this.#setupTimer);
                this.#setupTimer = undefined;
            }

            this.#ws = undefined;
            this.#setupComplete = false;
            log("live", "socket closed", event.code, event.reason);

            if (this.#closedByUser) {
                this.#setState("closed");
                return;
            }

            this.#scheduleReconnect(event.code, event.reason);
        });
    }

    /** Gate mic audio on/off without dropping the logical session. */
    setStreaming(streaming: boolean): void {
        if (this.#streaming === streaming) {
            return;
        }

        this.#streaming = streaming;

        if (streaming) {
            // A user-authorized wake is a fresh start: any budget spent while the
            // session was parked must not make the next quick close park it again.
            this.#unstable = 0;
            this.#lastActivity = Date.now();
            this.#setState(this.#setupComplete ? "live" : this.#state);
        } else {
            // No audioStreamEnd: it is only valid with manual VAD, and we use
            // automatic VAD. Stopping the frames is enough to gate upstream.
            this.#setState("sleeping");
        }
    }

    /** Send a raw 16 kHz mono PCM frame (already int16LE bytes). */
    sendMic(bytes: Uint8Array): void {
        if (!this.acceptsMic) {
            return;
        }

        this.#lastActivity = Date.now();
        this.#send(audioInputMessage(bytes));
    }

    /** Inject text into the live conversation (triggers a model turn). */
    sendText(text: string): void {
        this.#lastActivity = Date.now();
        this.#send(clientContentMessage([{ role: "user", text }], true), true);
    }

    /** Seed conversation history without triggering a model call (cheap context). */
    injectContext(turns: { role: "user" | "model"; text: string }[], turnComplete = true): void {
        this.#send(clientContentMessage(turns, turnComplete), true);
    }

    /**
     * Resolve a function call.
     *
     * Returns whether the result was handed to the socket or the outbox. A `false`
     * means it was lost - the outbox was full of critical messages - and the caller
     * has to surface that, because the model is left waiting for a result that will
     * never arrive.
     */
    sendToolResult(responses: FunctionResponse[]): boolean {
        return this.#send(toolResponseMessage(responses), true);
    }

    /** Cut the model off locally. Server-side barge-in is driven by mic audio. */
    interrupt(): void {
        if (this.#state !== "live") {
            return;
        }

        // activityStart/activityEnd are only valid with manual VAD; sending them
        // under automatic VAD is rejected (1007). The transport flushes playback.
        this.emit("interrupted", undefined);
    }

    /** Force a fresh connection now, resuming from the current handle. */
    reconnectNow(): void {
        // A caller holding a stale reference must not reopen a session the user
        // already stopped: the quota-retry timer in features/session.ts fires 200 ms
        // after a reconnect request, and /voice stop inside that window would
        // otherwise dial a fresh socket — unexpected billing after voice is off.
        if (this.#closedByUser) {
            return;
        }

        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = undefined;
        }

        const socket = this.#ws;
        this.#ws = undefined;
        this.#generation++;

        // Dialling on a fixed timer opened the new socket while the server still held
        // the old client slot, and the server answered every later resume with 1008
        // "already connected to an existing client" until Pi restarted. Observe the
        // old socket's close first, then dial (I1). With no socket of our own but a
        // close still in flight, that close is the one to wait on.
        const closing = socket
            ? this.#closeSocket(socket, 1000, "resume")
            : this.#closing ?? Promise.resolve(true);

        this.#closing = closing;

        void closing.then((observed) => {
            if (this.#closing === closing) {
                this.#closing = undefined;
            }

            if (this.#closedByUser) {
                return;
            }

            // An observed close means the server is already freeing the slot, so a
            // short pause is enough; an unobserved one needs the documented ~1 s.
            const delay = observed ? RESUME_AFTER_CLOSE_MS : RESUME_AFTER_UNOBSERVED_MS;

            this.#reconnectTimer = setTimeout(() => {
                this.#reconnectTimer = undefined;
                this.connect();
            }, delay);
            (this.#reconnectTimer as { unref?: () => void }).unref?.();
        });
    }

    /**
     * Close the socket and resolve once the close has been observed, or after a
     * bounded wait when the event never arrives. Awaiting this tells the caller the
     * server's client slot is genuinely released instead of dialling into an
     * "already connected" refusal. Idempotent: repeated calls share one promise, and
     * it is safe to call with no socket.
     */
    close(): Promise<void> {
        if (this.#closePromise) {
            return this.#closePromise;
        }

        this.#closedByUser = true;
        this.#generation++;
        // close() is what makes the instance reusable (connect() clears the flag),
        // so the retry epoch starts over here too.
        this.#unstable = 0;
        this.#concurrentRefusals = 0;
        this.#liveSince = 0;
        this.#sawSetup = false;

        if (this.#goAwayTimer) {
            clearTimeout(this.#goAwayTimer);
            this.#goAwayTimer = undefined;
        }

        if (this.#reconnectTimer) {
            clearTimeout(this.#reconnectTimer);
            this.#reconnectTimer = undefined;
        }

        const socket = this.#ws;
        this.#ws = undefined;
        this.#setupComplete = false;

        // A resume-close started moments ago is still the one to wait on: returning
        // early would let the caller release the workspace while the server still holds
        // the old client slot, which is the 1008 that wedged the wake path (I1).
        const closing = socket
            ? this.#closeSocket(socket, 1000, "shutdown")
            : this.#closing ?? Promise.resolve(true);

        this.#closing = closing;
        this.#closePromise = closing.then(() => {
            if (this.#closing === closing) {
                this.#closing = undefined;
            }

            this.#setState("closed");
        });

        return this.#closePromise;
    }

    // -----------------------------------------------------------------------

    /**
     * Close a socket and resolve true once its `close` event fires, or false after a
     * bounded wait when it never does — a socket still in CONNECTING has no `close`
     * event to give, and waiting on one forever froze the resume path.
     */
    #closeSocket(socket: WebSocketLike, code: number, reason: string): Promise<boolean> {
        return new Promise<boolean>((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout>;

            const settle = (observed: boolean): void => {
                if (settled) {
                    return;
                }

                settled = true;
                clearTimeout(timer);
                resolve(observed);
            };

            timer = setTimeout(() => settle(false), CLOSE_OBSERVE_TIMEOUT_MS);
            (timer as { unref?: () => void }).unref?.();

            socket.addEventListener("close", () => settle(true));

            try {
                socket.close(code, reason);
            } catch {
                // undici throws InvalidStateError while the socket is still CONNECTING.
                // Abandoning the wait there was how a dial raced the server's slot
                // release; keep waiting instead — the event or the timeout settles it.
            }
        });
    }

    #send(payload: string, queueable = false): boolean {
        const socket = this.#ws;

        // Audio is worthless once late, so it is dropped while reconnecting. Text
        // (approval prompts, notices, tool results) is held instead: losing it was
        // how a spoken approval question never reached the model.
        if (!socket || socket.readyState !== OPEN || !this.#setupComplete) {
            if (queueable) {
                // Tool results and approvals are critical: losing one leaves the
                // model (or the user) waiting forever. When the queue is full, drop
                // the oldest disposable notice rather than the new critical item.
                const critical = LiveSession.#isCritical(payload);

                if (this.#outbox.length >= LiveSession.OUTBOX_LIMIT) {
                    const drop = this.#outbox.findIndex((entry) => !entry.critical);

                    if (drop >= 0) {
                        this.#outbox.splice(drop, 1);
                        log("live", "outbox full; dropped the oldest notice");
                    }
                }

                if (this.#outbox.length < LiveSession.OUTBOX_LIMIT) {
                    this.#outbox.push({ payload, critical });

                    return true;
                }

                if (critical) {
                    warn("live", "outbox full of critical messages; a message was lost");
                }

                return false;
            }

            return false;
        }

        try {
            socket.send(payload);

            return true;
        } catch (error) {
            log("live", "send failed", error);

            return false;
        }
    }

    /**
     * A payload the model or the user is blocked on.
     *
     * Tool results and approval prompts must never be silently dropped; a notice
     * that is lost is a gap in the conversation, not a wedged session.
     */
    static #isCritical(payload: string): boolean {
        return isCriticalPayload(payload);
    }

    #setState(state: LiveState): void {
        if (this.#state === state) {
            return;
        }

        this.#state = state;
        this.emit("state", state);
    }

    #fail(error: Error): void {
        warn("live", error.message);
        this.#setState("error");
        this.emit("error", error);

        // Drop the reference to the dead socket. Leaving it set made connect()
        // refuse to dial - it saw #ws and returned - so the scheduled reconnect
        // never opened a replacement and voice stayed "reconnecting" until a
        // manual /voice restart.
        if (this.#setupTimer) {
            clearTimeout(this.#setupTimer);
            this.#setupTimer = undefined;
        }

        this.#setupComplete = false;

        const dead = this.#ws;
        this.#ws = undefined;

        if (dead) {
            try {
                dead.close();
            } catch {
                // already closing
            }
        }
        // -1, not undefined: `undefined` is treated as a clean 1000 rotation, which
        // meant a failing connect retried every 300 ms forever without backoff.
        this.#scheduleReconnect(-1, error.message);
    }

    /** Deliver anything held while the socket was coming up. */
    #flushOutbox(): void {
        if (this.#outbox.length === 0) {
            return;
        }

        const pending = this.#outbox.splice(0, this.#outbox.length);
        log("live", `flushing ${pending.length} queued message(s)`);
        const failed: { payload: string; critical: boolean }[] = [];

        for (const entry of pending) {
            // Re-queue on failure: a tool result or approval prompt that vanished was
            // the difference between the model answering and the user talking to nobody.
            if (!this.#send(entry.payload) && this.#outbox.length + failed.length < LiveSession.OUTBOX_LIMIT) {
                failed.push(entry);
            }
        }

        if (failed.length > 0) {
            this.#outbox.unshift(...failed);
            log("live", `${failed.length} queued message(s) could not be sent; keeping them`);
        }
    }

    /** Park the session: no socket, and the wake phrase is the way back in. */
    #park(code: number | undefined, reason: string | undefined): void {
        this.#setState("sleeping");
        this.emit("dormant", { reason: (reason ?? "").trim() || `closed ${code ?? "?"}` });
    }

    /**
     * Stop retrying: park when a wake phrase can bring the session back, otherwise
     * fail. Without this the cap was a dead end for the default no-wake setup.
     */
    #stopRetrying(code: number | undefined, reason: string | undefined): void {
        if (this.#wakeAvailable) {
            this.#park(code, reason);
        } else {
            this.#terminate(code, reason);
        }
    }

    /** Give up: no socket, no retry, and the user has to restart voice. */
    #terminate(code: number | undefined, reason: string | undefined): void {
        this.#fatal = true;
        this.#setState("error");
        this.emit(
            "error",
            new Error(
                `Gemini Live kept closing (${code ?? "?"}): ${(reason ?? "").trim() || "no reason"}. `
                + "Stopped retrying; run /voice restart when it should work again.",
            ),
        );
    }

    #scheduleReconnect(code: number | undefined, reason: string | undefined): void {
        if (this.#closedByUser || this.#reconnectTimer) {
            return;
        }

        // A resumption handle can be invalidated server-side (or belong to an
        // older project/key). Drop it and reconnect fresh instead of dying. This
        // used to be gated on "came from disk", but a handle issued by the server
        // during this very connection can be rejected too (a rotated session, a
        // changed project), and the session then sat in `error` retrying the same
        // dead handle on every wake.
        if (this.#handle && isStaleHandleClose(code, reason)) {
            this.#handle = undefined;
            // A fresh session is a fresh start, not another retry.
            this.#unstable = 0;
            this.emit("handleInvalid", undefined);
            log("live", "resumption handle rejected; starting a fresh session");
            this.#setState("reconnecting");
            this.#reconnectTimer = setTimeout(() => {
                this.#reconnectTimer = undefined;
                this.connect();
            }, 300);
            (this.#reconnectTimer as { unref?: () => void }).unref?.();

            return;
        }

        // The server refused a second client for a session it still holds. It is
        // transient: the old slot frees in about a second and a fresh dial is never
        // refused. Treating this as a fatal 1008 kept the poison handle and left
        // voice dead until Pi restarted. Back off, and after two refusals drop the
        // handle so the next dial starts a fresh session (I3).
        if (isConcurrentSessionClose(code, reason)) {
            this.#concurrentRefusals++;

            if (this.#concurrentRefusals >= 2 && this.#handle) {
                this.#handle = undefined;
                this.emit("handleInvalid", undefined);
                log("live", "server refused the resumed session twice; dropping the handle (a fresh dial is never refused)");
            }

            // The refusal loop needs its own bound: the delay below grows with the
            // refusal count, so without this a server that refuses forever redials
            // without end. It counts toward the shared epoch as well.
            if (this.#concurrentRefusals >= MAX_CONCURRENT_REFUSALS) {
                this.#unstable = MAX_RECONNECT_ATTEMPTS;
            }

            if (this.#unstable >= MAX_RECONNECT_ATTEMPTS) {
                this.#stopRetrying(code, reason);

                return;
            }

            this.#unstable++;

            this.#setState("reconnecting");

            this.#reconnectTimer = setTimeout(() => {
                this.#reconnectTimer = undefined;
                this.connect();
            }, 500 * this.#concurrentRefusals);
            (this.#reconnectTimer as { unref?: () => void }).unref?.();

            return;
        }

        if (isFatalClose(code, reason)) {
            this.#fatal = true;
            this.#setState("error");
            this.emit("error", new Error(friendlyCloseError(code, reason)));

            return;
        }

        // 1000 = clean server-side rotation: reconnect promptly, but still count it.
        // Close kind now only picks the delay; the shared epoch decides when to stop.
        const clean = code === 1000 || code === undefined;

        // A connection that was genuinely live for a while is not part of a loop, so
        // a normal rotation starts a new epoch. A rapid loop never reaches the window
        // and accumulates until it stops.
        if (this.#sawSetup && Date.now() - this.#liveSince > STABLE_LIVE_MS) {
            this.#unstable = 0;
        }

        // A dormant close is the server telling us the session is over, not a retry
        // that should be counted against the budget — but only a session with a wake
        // phrase can be brought back that way. Without one it must retry as before.
        if (this.#wakeAvailable && isDormantClose(code, reason)) {
            this.#park(code, reason);

            return;
        }

        // Test the cap with the pre-increment value, then compute the delay from it,
        // then increment: the order the non-clean path has always used, so a single
        // failure backs off exactly as it did before.
        if (this.#unstable >= MAX_RECONNECT_ATTEMPTS) {
            this.#stopRetrying(code, reason);

            return;
        }

        const delay = clean ? 300 : backoffDelay(this.#unstable, 800, 30_000);

        this.#unstable++;

        this.#setState("reconnecting");

        this.#reconnectTimer = setTimeout(() => {
            this.#reconnectTimer = undefined;
            this.connect();
        }, delay);

        // Do not keep the process alive just for a retry.
        (this.#reconnectTimer as { unref?: () => void }).unref?.();
    }

    #handleData(data: unknown, generation: number): void {
        // The Live API's *normal* delivery is UTF-8 JSON inside a binary frame, so a
        // binary frame must be decoded and dispatched, not rejected. It is a problem
        // only when the bytes are not JSON: then the server selected protobuf, which
        // this transport cannot read, and ignoring it left the session in `connecting`
        // until the setup timeout. Decode first, and report only that case.
        const binary = isBinaryFrame(data);

        const deliver = (text: string | undefined): void => {
            if (generation !== this.#generation) {
                return;
            }

            const message = text ? parseServerMessage(text) : undefined;

            if (message) {
                this.#handleServer(message, generation);

                return;
            }

            if (binary) {
                this.#fail(new Error(`server sent a binary frame; this transport speaks ${SUPPORTED_WIRE_FORMAT.toUpperCase()} only`));
            }
        };

        // Defensive: a platform that ignores binaryType may still hand us a Blob.
        const BlobCtor = (globalThis as { Blob?: new (...args: never[]) => { text(): Promise<string> } }).Blob;

        if (BlobCtor && data instanceof BlobCtor) {
            void data.text().then(deliver).catch(() => undefined);

            return;
        }

        deliver(asText(data));
    }

    #handleServer(message: ServerMessage, generation: number): void {
        // A message from a socket that has already been replaced must not touch the
        // handle, the outbox or the state of the connection that replaced it.
        if (generation !== this.#generation) {
            return;
        }

        if (message.setupComplete) {
            if (this.#setupTimer) {
                clearTimeout(this.#setupTimer);
                this.#setupTimer = undefined;
            }

            this.#setupComplete = true;
            this.#sawSetup = true;
            this.#liveSince = Date.now();
            this.#concurrentRefusals = 0;
            this.#setState(this.#streaming ? "live" : "sleeping");
            log("live", "setup complete");
            this.#flushOutbox();

            return;
        }

        const resumption = message.sessionResumptionUpdate;
        const newHandle = resumption?.newHandle;

        if (newHandle) {
            if (resumption?.resumable !== false) {
                this.#handle = newHandle;
                this.emit("resumption", newHandle);
            } else {
                // The server says this session cannot be resumed. Keeping the old
                // handle meant the next connect sent one the server had just told us
                // was dead, and the resulting close looked like a network failure.
                this.#handle = undefined;
                this.emit("handleInvalid", undefined);
                log("live", "server marked the session unresumable; cleared the handle");
            }
        } else if (resumption?.resumable === false && this.#handle) {
            // Same update shape without a new handle: never ignore it.
            this.#handle = undefined;
            this.emit("handleInvalid", undefined);
            log("live", "server marked the session unresumable; cleared the handle");
        }

        if (message.goAway) {
            const ms = durationToMs(message.goAway.timeLeft) ?? 0;
            this.emit("goAway", ms);

            // Reconnect shortly before the server aborts the connection. Both the
            // timer and the check are scoped to this connection: the old code only
            // asked "is there a socket?", so a GoAway from a connection that had
            // already been replaced killed the healthy new one.
            const lead = Math.max(500, ms - 1500);
            const forGeneration = generation;

            if (this.#goAwayTimer) {
                clearTimeout(this.#goAwayTimer);
            }

            this.#goAwayTimer = setTimeout(() => {
                this.#goAwayTimer = undefined;

                if (this.#closedByUser || forGeneration !== this.#generation || !this.#ws) {
                    return;
                }

                log("live", "proactive resume before GoAway");
                this.reconnectNow();
            }, lead);
            (this.#goAwayTimer as { unref?: () => void }).unref?.();
        }

        if (message.toolCall?.functionCalls) {
            for (const call of message.toolCall.functionCalls) {
                // In the crash trail: a burst of function calls is one of the few
                // things the model does that the audio path never sees.
                crashTrail(`toolCall ${call.name ?? "?"}`);

                this.emit("toolCall", {
                    id: call.id ?? call.name ?? "",
                    name: call.name ?? "",
                    args: call.args ?? {},
                });
            }
        }

        if (message.toolCallCancellation?.ids) {
            this.emit("toolCancel", message.toolCallCancellation.ids);
        }

        if (message.usageMetadata) {
            this.emit("usage", {
                total: message.usageMetadata.totalTokenCount ?? 0,
                prompt: message.usageMetadata.promptTokenCount ?? 0,
                response: message.usageMetadata.responseTokenCount ?? 0,
            });
        }

        if (message.voiceActivity?.type) {
            const type = message.voiceActivity.type.toUpperCase();
            if (type.includes("START")) {
                this.emit("inputActivity", "start");
            } else if (type.includes("END")) {
                this.emit("inputActivity", "end");
            }
        }

        if (!message.serverContent) {
            return;
        }

        const content = message.serverContent;
        this.#lastActivity = Date.now();

        if (content.inputTranscription?.text) {
            this.emit("transcript", { side: "user", text: content.inputTranscription.text, final: false });
        }

        if (content.outputTranscription?.text) {
            this.emit("transcript", { side: "model", text: content.outputTranscription.text, final: false });
        }

        if (content.interrupted) {
            this.emit("interrupted", undefined);
        }

        if (content.modelTurn?.parts) {
            for (const part of content.modelTurn.parts) {
                const data = part.inlineData?.data;

                if (data) {
                    this.emit("audio", decodePcmBase64(data));
                }
            }
        }

        if (content.turnComplete) {
            // Finalise both sides: the server never marks user transcription final,
            // which left the user's line stuck as an interim transcript forever.
            this.emit("transcript", { side: "user", text: "", final: true });
            this.emit("transcript", { side: "model", text: "", final: true });
            this.emit("turnComplete", undefined);
        }

        if (content.interactionStatus === "IDLE") {
            this.emit("idle", undefined);
        }
    }
}
