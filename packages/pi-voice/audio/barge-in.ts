/**
 * The barge-in gate for half-duplex echo mitigation.
 *
 * A single loud frame used to cut the model off — a cough or a door slam. The gate
 * waits for ~60 ms of speech first. Those first frames are *held*, not dropped: the
 * old code returned before `onMic`, so the model was cut off but never heard the
 * first syllable of the interruption (AUDIO-010).
 */

/** How many 20 ms frames of speech confirm a barge-in. */
export const BARGE_IN_FRAMES = 3;

export class BargeInGate {
    #voicedMs = 0;
    #held: Float32Array[] = [];

    /** Feed one 20 ms frame. Returns the frames to send, if the barge-in fires. */
    push(frame: Float32Array, rms: number, threshold: number): Float32Array[] | undefined {
        if (rms < threshold) {
            this.reset();

            return undefined;
        }

        this.#voicedMs += 20;

        if (this.#voicedMs < BARGE_IN_FRAMES * 20) {
            this.#held.push(frame);

            return undefined;
        }

        this.#voicedMs = 0;

        const held = this.#held;

        this.#held = [];

        return held;
    }

    /** A quiet frame, or a new turn: forget the partial count. */
    reset(): void {
        this.#voicedMs = 0;
        this.#held = [];
    }

    /** Frames held so far, for tests. */
    get heldCount(): number {
        return this.#held.length;
    }
}