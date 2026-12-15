/**
 * The notice queue: how a message reaches the live conversation without ever
 * talking over the model.
 *
 * Three signals decide whether the model is still speaking: the server is mid-turn
 * (`modelTurnOpen`), we are deliberately muting the rest of a cut sentence
 * (`dropAudio`), or frames are still draining from the player (`playingUntil`).
 *
 * A notice that arrives while the server is generating is *held* until that turn
 * ends; pushing it early is what produced two voices at once.
 *
 * Extracted from `VoiceController` as part of the feature split.
 */

import { log } from "../util.ts";

/** How long a cut sentence stays muted if the server never ends the turn. */
const DROP_AUDIO_CAP_MS = 4000;

/** How long a held notice waits for the turn to end before it is delivered anyway. */
const DEFER_CAP_MS = 2500;

export interface NoticeContext {
    /** The live session, if any. */
    session: () => { state: string; sendText: (text: string) => void } | undefined;
    /** Cut local playback (the transport flush). */
    flushPlayback: () => void;
    /** The user just spoke: keep the mic open past the idle gate. */
    onUserSpoke: () => void;
}

export class NoticeQueue {
    readonly #ctx: NoticeContext;
    #dropAudio = false;
    #dropAudioTimer: ReturnType<typeof setTimeout> | undefined;
    #modelTurnOpen = false;
    #deferred: string[] = [];
    #deferredTimer: ReturnType<typeof setTimeout> | undefined;

    constructor(ctx: NoticeContext) {
        this.#ctx = ctx;
    }

    /** The rest of a cut sentence is being muted. */
    get isMuted(): boolean {
        return this.#dropAudio;
    }

    /** The server is still generating a turn. */
    get isTurnOpen(): boolean {
        return this.#modelTurnOpen;
    }

    /** The server started generating a turn. */
    turnStarted(): void {
        this.#modelTurnOpen = true;
    }

    /** The server ended the turn (or was interrupted): release what was held. */
    turnEnded(): void {
        this.#modelTurnOpen = false;
        this.#endDroppedAudio();
        this.#flushDeferred();
    }

    /**
     * Is the model still talking?
     *
     * `playingUntil` is the transport's queued-audio horizon; the other two signals
     * are the server being mid-turn and our own cut-sentence mute.
     */
    speaking(playingUntil: number): boolean {
        if (this.#modelTurnOpen || this.#dropAudio) {
            return true;
        }

        return Date.now() < playingUntil;
    }

    /**
     * Deliver a notice into the live conversation without ever talking over it.
     *
     * `interrupt` cuts the current sentence (right for an answer the user is waiting
     * for); the alternative waits for the sentence to end.
     */
    deliver(build: (interrupted: boolean) => string, playingUntil: number, interrupt = true): boolean {
        const session = this.#ctx.session();
        const state = session?.state;

        // "connecting" is deliberately included: a notice for a dormant session
        // arrives after wake() has opened the socket but before setupComplete, and
        // refusing it here cancelled the only prompt that explains what is happening.
        // "reconnecting" is included for the same reason: an answer Pi finished
        // while the socket was being renewed is still owed, and the session holds
        // the text in its outbox until the new socket is up. Refusing it dropped
        // the reply the user had just been promised, and dropped approval prompts,
        // which then timed out and let a risky command proceed unanswered.
        if (
            !session
            || (state !== "live" && state !== "sleeping" && state !== "connecting" && state !== "reconnecting")
        ) {
            return false;
        }

        // A reply delivered into an idle-gated session was heard but its answer was
        // not: the mic has to be open before the model speaks.
        if (state === "sleeping") {
            log("controller", "notice while asleep: re-opening the mic so the answer is heard");
            this.#ctx.onUserSpoke();
        }

        const interrupted = interrupt && this.#cutPlayback(playingUntil);
        const text = build(interrupted);

        if (this.#modelTurnOpen) {
            this.#defer(text);

            return true;
        }

        session.sendText(text);

        return true;
    }

    /** Forget everything: the session these belonged to is gone. */
    reset(): void {
        this.#modelTurnOpen = false;
        this.#endDroppedAudio();

        if (this.#deferredTimer) {
            clearTimeout(this.#deferredTimer);
            this.#deferredTimer = undefined;
        }

        this.#deferred = [];
    }

    // -----------------------------------------------------------------------

    /** Hold a notice until the model's turn ends. */
    #defer(text: string): void {
        log("controller", "model mid-turn: holding the notice until that turn ends");
        this.#deferred.push(text);

        if (this.#deferredTimer) {
            return;
        }

        // Cap: a server that never ends the turn must not silence the answer.
        this.#deferredTimer = setTimeout(() => {
            log("controller", "held notice timed out; delivering it now");
            this.#flushDeferred();
        }, DEFER_CAP_MS);
        (this.#deferredTimer as { unref?: () => void }).unref?.();
    }

    #flushDeferred(): void {
        if (this.#deferredTimer) {
            clearTimeout(this.#deferredTimer);
            this.#deferredTimer = undefined;
        }

        const pending = this.#deferred.splice(0, this.#deferred.length);
        const session = this.#ctx.session();

        if (!session) {
            return;
        }

        for (const text of pending) {
            log("controller", "delivering a held notice");
            session.sendText(text);
        }
    }

    /** Cut local playback and mute the rest of the sentence that is streaming down. */
    #cutPlayback(playingUntil: number): boolean {
        if (!this.speaking(playingUntil)) {
            return false;
        }

        log("controller", "cutting playback: the notice arrived mid-sentence");
        this.#ctx.flushPlayback();

        // Only a turn the server is still generating keeps sending frames. When the
        // tail of an already-finished turn is simply draining, muting would swallow
        // the *new* answer instead.
        if (!this.#modelTurnOpen) {
            return true;
        }

        this.#dropAudio = true;

        if (this.#dropAudioTimer) {
            clearTimeout(this.#dropAudioTimer);
        }

        // Cap: if the server never ends the turn, resume instead of staying mute.
        this.#dropAudioTimer = setTimeout(() => this.#endDroppedAudio(), DROP_AUDIO_CAP_MS);
        (this.#dropAudioTimer as { unref?: () => void }).unref?.();

        return true;
    }

    #endDroppedAudio(): void {
        this.#dropAudio = false;

        if (this.#dropAudioTimer) {
            clearTimeout(this.#dropAudioTimer);
            this.#dropAudioTimer = undefined;
        }
    }
}