/**
 * Status-bar rendering: the mic waveform and the one-line voice status.
 *
 * Kept apart from the controller so the throttle, the level history and the
 * "mic is silent" verdict live in one place.
 *
 * Extracted from `VoiceController` as part of the feature split.
 */

import { voiceStatusText } from "../ui.ts";

/** How often the status bar may be redrawn without a forced refresh. */
const STATUS_INTERVAL_MS = 110;

/** How many recent mic samples the waveform shows. */
const LEVEL_HISTORY = 24;

/** Below this level the mic counts as digitally silent. */
const SILENCE_LEVEL = 0.0005;

/** How long the mic must be silent before the status says so. */
const SILENCE_AFTER_MS = 8000;

export interface StatusContext {
    isRunning: () => boolean;
    liveState: () => string;
    alwaysOn: () => boolean;
    lastError: () => string | undefined;
    setStatus: (status: string | undefined) => void;
}

export class StatusBar {
    readonly #ctx: StatusContext;
    #levels: number[] = [];
    #lastAt = 0;
    #lastLevelAt = 0;

    constructor(ctx: StatusContext) {
        this.#ctx = ctx;
    }

    /** Push a mic RMS sample and redraw (throttled). */
    push(rms: number): void {
        const level = Number.isFinite(rms) ? rms : 0;

        this.#levels.push(level);

        if (this.#levels.length > LEVEL_HISTORY) {
            this.#levels.shift();
        }

        if (this.#lastLevelAt === 0 || level > SILENCE_LEVEL) {
            this.#lastLevelAt = Date.now();
        }

        this.render();
    }

    /** True when the mic has produced only digital silence for a while. */
    get micSilent(): boolean {
        if (this.#levels.length < 5 || !this.#ctx.isRunning()) {
            return false;
        }

        return Date.now() - this.#lastLevelAt > SILENCE_AFTER_MS;
    }

    /** Redraw, honouring the throttle unless `force` is set. */
    render(force = false): void {
        if (!this.#ctx.isRunning()) {
            this.#ctx.setStatus(undefined);

            return;
        }

        const now = Date.now();

        if (!force && now - this.#lastAt < STATUS_INTERVAL_MS) {
            return;
        }

        this.#lastAt = now;
        this.#ctx.setStatus(voiceStatusText({
            state: this.#ctx.liveState(),
            levels: this.#levels,
            alwaysOn: this.#ctx.alwaysOn(),
            error: this.#ctx.lastError(),
        }));
    }

    /** Forget the history (teardown). */
    reset(): void {
        this.#levels = [];
        this.#lastAt = 0;
        this.#lastLevelAt = 0;
    }
}