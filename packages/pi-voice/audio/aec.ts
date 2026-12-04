/**
 * Acoustic echo cancellation for the native transport.
 *
 * A time-domain NLMS adaptive filter estimates the speaker→microphone path from
 * the known playback signal and subtracts it from the mic. Double-talk detection
 * freezes adaptation while the user speaks so their voice is not cancelled.
 *
 * This is not WebRTC AEC3, but it is real cancellation (not a mute), needs no
 * native addon, and is enough to keep the model from hearing itself on speakers.
 *
 * One instance per output rate; all input is 16 kHz mono float.
 */

export interface AecOptions {
    /** Filter length in samples (16 kHz). 768 ≈ 48 ms of echo path. */
    taps?: number;
    /** Estimated speaker→mic delay in ms. */
    delayMs?: number;
    /** NLMS step size. */
    mu?: number;
}

export class AcousticEchoCanceller {
    /** Below this reference energy the filter is not adapted (see process). */
    static readonly ADAPT_FLOOR = 1e-2;

    readonly #taps: number;
    readonly #delay: number;
    readonly #mu: number;
    readonly #weights: Float32Array;
    readonly #ring: Float32Array;
    readonly #size: number;
    #write = 0;
    #lastEchoEnergy = 0;

    constructor(options: AecOptions = {}) {
        this.#taps = Math.max(256, Math.floor(options.taps ?? 768));
        this.#delay = Math.max(0, Math.round(((options.delayMs ?? 40) / 1000) * 16_000));
        this.#mu = Math.min(0.9, Math.max(0.01, options.mu ?? 0.35));
        this.#weights = new Float32Array(this.#taps);
        this.#size = this.#taps + this.#delay + 4096;
        this.#ring = new Float32Array(this.#size);
    }

    /** Feed playback audio (16 kHz) as the echo reference. */
    pushReference(samples: Float32Array): void {
        for (let i = 0; i < samples.length; i++) {
            this.#ring[this.#write] = samples[i] as number;
            this.#write = (this.#write + 1) % this.#size;
        }
    }

    /** Subtract the estimated echo from a 16 kHz mic frame. */
    process(mic: Float32Array): Float32Array {
        const out = new Float32Array(mic.length);
        const taps = this.#taps;
        const ring = this.#ring;
        const size = this.#size;
        const weights = this.#weights;

        let micEnergy = 0;

        for (let i = 0; i < mic.length; i++) {
            micEnergy += (mic[i] as number) ** 2;
        }

        micEnergy /= Math.max(1, mic.length);
        // Freeze only once the filter has an echo estimate and the near end is
        // clearly louder than it (i.e. the user is speaking over the model).
        const freeze = this.#lastEchoEnergy > 1e-6 && micEnergy > this.#lastEchoEnergy * 4;
        let echoEnergy = 0;

        // Align the reference with this frame: the newest reference sample is the
        // last one pushed, and mic[0] lines up `delay` before the frame's end.
        const align = this.#write - mic.length - this.#delay;

        for (let i = 0; i < mic.length; i++) {
            const base = (((align + i) % size) + size) % size;

            let echo = 0;
            let norm = 1e-6;

            for (let j = 0; j < taps; j++) {
                const x = ring[(base - j + size) % size] as number;
                echo += (weights[j] as number) * x;
                norm += x * x;
            }

            const residual = (mic[i] as number) - echo;
            out[i] = residual;
            echoEnergy += echo * echo;

            // Adapt only when the reference actually carries signal. Against a
            // near-silent reference the normalisation is meaningless and the
            // weights would drift on noise, which then distorts the mic the
            // model hears on the next turn.
            if (!freeze && norm > AcousticEchoCanceller.ADAPT_FLOOR) {
                const gain = (this.#mu * residual) / norm;

                for (let j = 0; j < taps; j++) {
                    const x = ring[(base - j + size) % size] as number;
                    weights[j] = (weights[j] as number) + gain * x;
                }
            }
        }

        this.#lastEchoEnergy = echoEnergy / Math.max(1, mic.length);

        return out;
    }

    reset(): void {
        this.#weights.fill(0);
        this.#ring.fill(0);
        this.#write = 0;
        this.#lastEchoEnergy = 0;
    }
}

/**
 * Playback clock for the AEC reference.
 *
 * A chunk handed to the player is not emitted yet: `delayMs` of audio is already
 * queued ahead of it. Pushing the whole chunk into the canceller immediately made it
 * subtract a signal the speaker had not produced, which is worst exactly when a
 * backlog makes the answer long. Samples wait here until the clock says they are
 * being emitted, and are released in lockstep with the capture frames.
 */
export class PlaybackReference {
    readonly #rate: number;
    #pending = new Float32Array(0);
    /** Wall time the head of `#pending` reaches the speaker; 0 = nothing queued. */
    #advanceAt = 0;

    constructor(rate = 16_000) {
        this.#rate = rate;
    }

    /** Samples waiting to be emitted. */
    get pendingSamples(): number {
        return this.#pending.length;
    }

    /** Queue 16 kHz samples that start playing after `delayMs`. */
    push(samples: Float32Array, delayMs: number): void {
        if (samples.length === 0) {
            return;
        }

        if (this.#pending.length === 0) {
            this.#advanceAt = Date.now() + Math.max(0, delayMs);
        }

        const merged = new Float32Array(this.#pending.length + samples.length);

        merged.set(this.#pending, 0);
        merged.set(samples, this.#pending.length);
        this.#pending = merged;
    }

    /**
     * Release what the speaker has emitted by `now`.
     *
     * Returns the released samples (silence-padded when the queue ran dry), or
     * `undefined` when nothing has progressed yet.
     */
    advance(now: number): Float32Array | undefined {
        if (this.#advanceAt === 0) {
            return undefined;
        }

        const elapsed = now - this.#advanceAt;

        if (elapsed <= 0) {
            return undefined;
        }

        this.#advanceAt = now;

        // Cap the catch-up: a suspended process must not feed minutes of audio into
        // a ring that holds a few thousand samples.
        const advance = Math.min(Math.round((elapsed / 1000) * this.#rate), this.#rate);
        const take = Math.min(advance, this.#pending.length);
        const out = new Float32Array(advance);

        out.set(this.#pending.subarray(0, take));
        this.#pending = this.#pending.subarray(take);

        if (this.#pending.length === 0) {
            this.#advanceAt = 0;
        }

        return out;
    }

    /** Drop everything: the audio is gone, so the timeline is void. */
    clear(): void {
        this.#pending = new Float32Array(0);
        this.#advanceAt = 0;
    }
}

/** Linear resample 24 kHz int16 to 16 kHz float, for feeding the reference. */
export function resample24kTo16k(samples: Int16Array): Float32Array {
    const ratio = 24_000 / 16_000;
    const length = Math.floor(samples.length / ratio);
    const out = new Float32Array(length);

    for (let i = 0; i < length; i++) {
        const position = i * ratio;
        const index = Math.floor(position);
        const fraction = position - index;
        const a = (samples[index] ?? 0) / 32768;
        const b = (samples[index + 1] ?? samples[index] ?? 0) / 32768;

        out[i] = a + (b - a) * fraction;
    }

    return out;
}

export function floatToInt16(samples: Float32Array): Int16Array {
    const out = new Int16Array(samples.length);

    for (let i = 0; i < samples.length; i++) {
        const value = Math.max(-1, Math.min(1, samples[i] as number));
        out[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
    }

    return out;
}