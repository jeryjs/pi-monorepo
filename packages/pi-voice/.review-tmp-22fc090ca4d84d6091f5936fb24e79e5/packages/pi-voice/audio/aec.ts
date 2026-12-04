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

/** One 20 ms capture frame at 16 kHz. */
const MAX_FRAME_SAMPLES = 320;

/** One queued chunk and where it has been released up to. */
interface ReferenceChunk {
    /** Wall time the chunk's first sample reaches the speaker. */
    at: number;
    samples: Float32Array;
    /** Index of the next sample to release. */
    next: number;
}

/**
 * Playback clock for the AEC reference.
 *
 * A chunk handed to the player is not emitted yet: `delayMs` of audio is already
 * queued ahead of it. Pushing the whole chunk into the canceller immediately made it
 * subtract a signal the speaker had not produced, which is worst exactly when a
 * backlog makes the answer long.
 *
 * Every chunk carries its OWN emission timestamp. A single shared anchor was wrong
 * for a chunk queued behind audio that is still pending: it inherited the previous
 * chunk's clock instead of starting `delayMs` after it was queued.
 */
export class PlaybackReference {
    readonly #rate: number;
    #chunks: ReferenceChunk[] = [];
    /** Wall time the next sample is due; 0 = nothing is queued. */
    #advanceAt = 0;

    constructor(rate = 16_000) {
        this.#rate = rate;
    }

    /** Samples waiting to be emitted. */
    get pendingSamples(): number {
        let pending = 0;

        for (const chunk of this.#chunks) {
            pending += chunk.samples.length - chunk.next;
        }

        return pending;
    }

    /** Queue 16 kHz samples that start playing after `delayMs`. */
    push(samples: Float32Array, delayMs: number): void {
        if (samples.length === 0) {
            return;
        }

        const at = Date.now() + Math.max(0, delayMs);

        this.#chunks.push({ at, samples, next: 0 });

        if (this.#advanceAt === 0) {
            this.#advanceAt = at;
        }
    }

    /**
     * Release what the speaker has emitted by `now`.
     *
     * Returns exactly the elapsed number of samples (silence-padded when nothing is
     * due), or `undefined` when nothing has progressed yet. Returning a fixed-length
     * buffer is what keeps the canceller's ring aligned with the capture frames.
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

        // Frame-locked: at most one 20 ms capture frame is released per call. A
        // stalled process must not dump a wall-clock catch-up into a single mic
        // frame (that would misalign the ring for seconds); the excess is skipped
        // and the clock resynchronises to `now`.
        const total = Math.min(Math.round((elapsed / 1000) * this.#rate), MAX_FRAME_SAMPLES);
        const out = new Float32Array(total);
        let filled = 0;

        while (filled < total) {
            const chunk = this.#chunks[0];

            if (!chunk) {
                break;
            }

            if (chunk.next >= chunk.samples.length) {
                this.#chunks.shift();

                continue;
            }

            // This chunk's own clock decides how much of it is due. A chunk that has
            // not started emitting yet leaves the rest of the buffer as silence.
            const due = Math.max(0, Math.round(((now - chunk.at) / 1000) * this.#rate));
            const target = Math.min(chunk.samples.length, Math.max(chunk.next, due));

            if (target <= chunk.next) {
                break;
            }

            const take = Math.min(target - chunk.next, total - filled);

            out.set(chunk.samples.subarray(chunk.next, chunk.next + take), filled);
            chunk.next += take;
            filled += take;
        }

        if (this.#chunks.length === 0) {
            this.#advanceAt = 0;
        }

        return out;
    }

    /** Drop everything: the audio is gone, so the timeline is void. */
    clear(): void {
        this.#chunks = [];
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