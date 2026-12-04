/**
 * Offline keyword spotting for the native transport, via `sherpa-onnx-node`.
 *
 * Optional and lazy: if the module or model files are missing we fall back to
 * energy VAD, and `sherpa.ts` knows how to install both (from `/voice` → Wake
 * engine, or `/voice sherpa`). `provider` selects the inference backend; it is
 * CPU by default because the published `sherpa-onnx-node` prebuilt has no
 * DirectML/CUDA provider DLL in it — asking for one only produces
 * "DirectML is for Windows only. Fallback to cpu!" from inside sherpa and a spotter
 * that claims a provider it is not using. Set `sherpaProvider` explicitly to
 * override (for a self-built sherpa runtime), which is then tried before CPU.
 *
 * The wake phrase must be given to sherpa as BPE tokens, not raw text, so it is
 * tokenised against the model's own `tokens.txt` (see `sherpa.tokenizeKeyword`).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
    DEFAULT_KEYWORD_SCORE,
    loadSherpaModule,
    modelStatus,
    pickModelFile,
    writeKeywordsFile,
} from "../sherpa.ts";

export interface NativeKwsOptions {
    modelDir: string;
    keywords: string;
    provider?: string;
    /** 0..1; higher = easier to trigger (maps to the spotter's threshold). */
    sensitivity?: number;
    onWake: (keyword: string) => void;
    onLog?: (message: string) => void;
    /** Engine-level failure (a throwing spotter). Surfaces in /voice status. */
    onError?: (message: string) => void;
}

interface KwsStream {
    acceptWaveform: (input: { sampleRate: number; samples: Float32Array }) => void;
}

interface SherpaModule {
    KeywordSpotter?: new (config: unknown) => {
        createStream: () => KwsStream;
        isReady: (stream: KwsStream) => boolean;
        decode: (stream: KwsStream) => void;
        getResult: (stream: KwsStream) => { keyword?: string };
        /** Forget decoded audio; sherpa exposes it on the spotter, not the stream. */
        reset?: (stream: KwsStream) => void;
    };
}

/**
 * Verified against the gigaspeech model: at 0.5 sensitivity the threshold is
 * 0.25, which detected the model's own test phrases reliably.
 */
export function keywordThreshold(sensitivity: number | undefined): number {
    const value = Number.isFinite(sensitivity) ? (sensitivity as number) : 0.5;

    return Math.min(0.6, Math.max(0.05, 0.45 - value * 0.4));
}

export class NativeKeywordSpotter {
    readonly #spotter: InstanceType<NonNullable<SherpaModule["KeywordSpotter"]>>;
    readonly #stream: KwsStream;
    readonly provider: string;
    /** The create()-time callback: `feed()` uses it unless given its own. */
    readonly #onWake: (keyword: string) => void;
    readonly #onError: ((message: string) => void) | undefined;
    #failures = 0;
    #failed = false;

    private constructor(
        spotter: InstanceType<NonNullable<SherpaModule["KeywordSpotter"]>>,
        stream: KwsStream,
        provider: string,
        onWake: (keyword: string) => void,
        onError?: (message: string) => void,
    ) {
        this.#spotter = spotter;
        this.#stream = stream;
        this.provider = provider;
        this.#onWake = onWake;
        this.#onError = onError;
    }

    /** False once the spotter has thrown repeatedly: the caller falls back to VAD. */
    get failed(): boolean {
        return this.#failed;
    }

    /**
     * Forget the audio that produced the last keyword.
     *
     * Without this the spotter keeps the matched audio in its stream, so the next
     * phrase either does not fire or fires again on the tail of the previous one —
     * the wake word worked exactly once per process.
     */
    reset(): void {
        try {
            if (!this.#spotter.reset) {
                // Fail closed: without a reset the spotter would fire once and then
                // stay deaf, which looks exactly like a broken wake word.
                this.#failed = true;
                this.#onError?.("sherpa wake cannot reset its stream; falling back to energy VAD");

                return;
            }

            this.#spotter.reset(this.#stream);
        } catch (error) {
            this.#failed = true;
            this.#onError?.(`sherpa wake reset failed: ${String(error)}`);
        }
    }

    static async create(options: NativeKwsOptions, cwd = process.cwd()): Promise<NativeKeywordSpotter | undefined> {
        const { modelDir } = options;

        if (!modelDir || !existsSync(modelDir)) {
            options.onLog?.("sherpa: no wake model directory (run /voice sherpa to install one)");

            return undefined;
        }

        const status = modelStatus(modelDir);

        if (!status.ok) {
            options.onLog?.(`sherpa: wake model incomplete in ${modelDir}: missing ${status.missing.join(", ")}`);

            return undefined;
        }

        // Tokenised keywords file, named after the phrase set so editing the wake
        // phrase takes effect (a fixed filename meant the first file always won).
        const keywords = writeKeywordsFile(modelDir, options.keywords);

        if (!keywords.ok) {
            options.onLog?.(`sherpa: ${keywords.reason}`);

            return undefined;
        }

        const patched = loadSherpaModule(cwd) as SherpaModule | undefined;

        if (!patched?.KeywordSpotter) {
            options.onLog?.("sherpa: sherpa-onnx-node is not installed (run /voice sherpa to install it)");

            return undefined;
        }

        const encoder = pickModelFile(modelDir, "encoder");
        const decoder = pickModelFile(modelDir, "decoder");
        const joiner = pickModelFile(modelDir, "joiner");
        const tokens = join(modelDir, "tokens.txt");

        // "auto" means CPU: the prebuilt sherpa-onnx-node carries onnxruntime.dll
        // and onnxruntime_providers_shared.dll but no DirectML.dll / CUDA provider,
        // so every accelerator name just makes sherpa print a fallback warning per
        // onnx session (three of them: encoder, decoder, joiner) and then use CPU.
        const providers = options.provider && options.provider !== "auto"
            ? [options.provider, "cpu"]
            : ["cpu"];
        const threshold = keywordThreshold(options.sensitivity);

        for (const provider of providers) {
            try {
                const spotter = new patched.KeywordSpotter({
                    featConfig: { sampleRate: 16_000, featureDim: 80 },
                    modelConfig: {
                        transducer: { encoder, decoder, joiner },
                        tokens,
                        numThreads: 1,
                        provider,
                        debug: 0,
                    },
                    keywordsFile: keywords.path,
                    keywordsScore: DEFAULT_KEYWORD_SCORE,
                    keywordsThreshold: threshold,
                    numTrailingBlanks: 1,
                });
                const stream = spotter.createStream();

                options.onLog?.(
                    `sherpa: keyword spotter ready (${provider}, threshold ${threshold.toFixed(2)}, `
                    + `${keywords.lines.length} keyword(s))`,
                );

                return new NativeKeywordSpotter(spotter, stream, provider, options.onWake, options.onError);
            } catch (error) {
                options.onLog?.(`sherpa: provider ${provider} failed: ${String(error)}`);
            }
        }

        return undefined;
    }

    /**
     * Test seam: build from an already-constructed spotter.
     *
     * `create()` needs a real model directory and the sherpa addon, so the reset
     * behaviour could not be exercised without one. Production code never calls this.
     */
    static fromSpotter(
        spotter: InstanceType<NonNullable<SherpaModule["KeywordSpotter"]>>,
        stream: KwsStream,
        provider: string,
        onWake: (keyword: string) => void,
        onError?: (message: string) => void,
    ): NativeKeywordSpotter {
        return new NativeKeywordSpotter(spotter, stream, provider, onWake, onError);
    }

    /**
     * Feed 16 kHz mono float audio. Fires the callback given to `create()` unless one
     * is passed here — the create() option used to be required and then ignored, so a
     * caller following the documented contract hit an undefined call that the empty
     * catch swallowed.
     */
    feed(samples: Float32Array, onWake?: (keyword: string) => void): void {
        if (this.#failed) {
            return;
        }

        const fire = onWake ?? this.#onWake;

        try {
            this.#stream.acceptWaveform({ sampleRate: 16_000, samples });

            while (this.#spotter.isReady(this.#stream)) {
                this.#spotter.decode(this.#stream);
                const result = this.#spotter.getResult(this.#stream);

                if (result.keyword) {
                    this.#failures = 0;

                    // The phrase is consumed: clear the stream so the same audio
                    // cannot fire again and the next phrase starts clean. In a
                    // `finally` so a throwing callback cannot leave the stream dirty.
                    try {
                        fire(result.keyword);
                    } finally {
                        this.reset();
                    }
                }
            }
        } catch (error) {
            // A bad frame must not kill capture, but a spotter that keeps throwing is
            // a dead wake word: report it and let the caller fall back to VAD. Silence
            // here is what made "the wake word never fires" invisible with debug off.
            this.#failures++;

            if (this.#failures === 1) {
                this.#onError?.(`sherpa wake failed: ${String(error)}`);
            }

            if (this.#failures >= 20 && !this.#failed) {
                this.#failed = true;
                this.#onError?.("sherpa wake stopped after repeated decode failures; falling back to energy VAD");
            }
        }
    }
}
