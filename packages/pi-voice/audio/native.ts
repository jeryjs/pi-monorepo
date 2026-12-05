/**
 * The audio transport: ffmpeg in, ffplay out. No tab, no page, no loopback server.
 *
 *   capture : ffmpeg reading the input device -> 16 kHz s16le on stdout
 *   playback: ffplay reading 24 kHz s16le on stdin
 *   echo    : NLMS adaptive canceller (full duplex), half-duplex gating, or off
 *   wake    : ASR phrase match → keyword spotter → energy VAD
 *
 * External dependency: ffmpeg/ffplay on PATH (or configured paths). Everything
 * else is Node built-ins.
 */

import { spawnSync } from "node:child_process";
import type { ChildProcess, ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VoiceConfig } from "../config.ts";
import { log, RingBuffer, float32ToPcm16 } from "../util.ts";
import { crashTrail } from "../crashlog.ts";
import { AcousticEchoCanceller, PlaybackReference, floatToInt16, resample24kTo16k } from "./aec.ts";
import { absorbPipeErrors, killTree, spawnManaged, STDIO_IGNORE, STDIO_IN_PIPE, STDIO_OUT_PIPE } from "./process.ts";
import { NativeAsrWakeSpotter } from "./asr-wake.ts";
import { NativeKeywordSpotter } from "./kws.ts";
import { BargeInGate } from "./barge-in.ts";
import { asrModelStatus, resolvedAsrModelDir, resolvedModelDir, sherpaStatus } from "../sherpa.ts";

export interface NativeTransportOptions {
    config: VoiceConfig;
    /** Workspace, used to resolve a project-local sherpa-onnx-node. */
    cwd?: string;
    onMic: (bytes: Uint8Array) => void;
    onWake: (source: string) => void;
    onLevel?: (value: number) => void;
    onLog?: (message: string) => void;
    onError?: (message: string) => void;
}

/**
 * Which wake engine is really running, as opposed to what the config asks for.
 * `provider` is what the runtime reports (`cpu`, `directml`, ...).
 */
export interface WakeEngineStatus {
    kind: "asr" | "sherpa";
    provider: string;
}

/**
 * What VoiceController needs from an audio sink.
 *
 * NativeTransport is the product implementation; the interface exists so the
 * lifecycle harness can run the real controller, sockets, tools and locks without
 * a microphone or ffmpeg on the machine.
 */
export interface AudioSink {
    start(): Promise<void>;
    /** Resolves once capture and playback are really gone (the device is released). */
    stop(): void | Promise<void>;
    play(bytes: Uint8Array): void;
    flush(): void;
    setStreaming(streaming: boolean): void;
    /** Epoch ms until which playback is still audible (queued frames + speaker tail). */
    readonly playingUntil: number;
    /** Wake engine that actually started; undefined = energy VAD. */
    readonly wakeEngine: WakeEngineStatus | undefined;
}

export function gainToFloat(samples: Int16Array, gain: number): Float32Array {
    // Zero is a real setting (mute), not a missing one: `gain > 0 ? gain : 1` silently
    // applied unity gain, so a user who muted the microphone was still heard — and
    // still woke the wake-word engine.
    const scale = Number.isFinite(gain) && gain >= 0 ? gain : 1;
    const out = new Float32Array(samples.length);

    for (let i = 0; i < samples.length; i++) {
        const value = ((samples[i] as number) / 32768) * scale;
        out[i] = value > 1 ? 1 : value < -1 ? -1 : value;
    }

    return out;
}

/**
 * Where the detected Windows input device is cached.
 *
 * Keyed by ffmpeg and aged: a cache with no invalidation kept returning a device
 * that had been unplugged or renamed until the user deleted it by hand (AUDIO-014).
 */
export function inputCachePath(ffmpegPath: string): string {
    const digest = createHash("sha1").update(ffmpegPath).digest("hex").slice(0, 8);

    return join(tmpdir(), `pi-voice-input-cache-${digest}.txt`);
}

/** Drop the cached Windows input device so the next start re-enumerates. */
export function invalidateDefaultInput(): void {
    if (process.platform !== "win32") {
        return;
    }

    try {
        for (const entry of readdirSync(tmpdir())) {
            if (entry.startsWith("pi-voice-input-cache-") && entry.endsWith(".txt")) {
                unlinkSync(join(tmpdir(), entry));
            }
        }
    } catch {
        // best effort
    }
}

/**
 * Should the streaming ASR recognizer be tried?
 *
 * `auto` prefers it when its model is present: it is the one that works on voices
 * the 3.3M keyword spotter cannot hear.
 */
export function wantsAsrEngine(configured: VoiceConfig["wakeEngine"], asrReady: boolean): boolean {
    return configured === "asr" || (configured === "auto" && asrReady);
}

/**
 * Should the keyword spotter be tried after the ASR attempt?
 *
 * `auto` must not fall straight back to energy VAD when the ASR model exists but
 * the recognizer could not start — the spotter is still there (AUDIO-008). An
 * explicit `asr` asks for that engine and nothing else.
 */
export function wantsKwsEngine(configured: VoiceConfig["wakeEngine"], asrStarted: boolean): boolean {
    if (configured === "energy" || configured === "asr") {
        return false;
    }

    return !asrStarted;
}

/**
 * The next ffplay respawn, or the error to report.
 *
 * A missing binary or a rejected option kills the player immediately; the old guard
 * only respawned a player that had lived for a second, so playback stayed dead
 * forever (AUDIO-009).
 */
export function playerRespawn(
    attempts: number,
    max: number,
): { attempt: number; delayMs: number; error?: false } | { error: true } {
    if (attempts >= max) {
        return { error: true };
    }

    const attempt = attempts + 1;

    return { attempt, delayMs: 300 * attempt };
}

/** Floor for the adaptive noise estimate. */
const NOISE_FLOOR_MIN = 0.002;

/** How fast the noise estimate follows the room. */
const NOISE_FLOOR_GAIN = 0.005;

/**
 * Follow the room's noise level.
 *
 * Adapting always — not only when a frame is already below the threshold — is what
 * stops a fan or an air conditioner that starts above the initial floor from being
 * read as speech on every frame (AUDIO-011).
 */
export function adaptNoiseFloor(floor: number, rms: number): number {
    const base = Number.isFinite(floor) ? floor : 0.012;
    const level = Number.isFinite(rms) ? rms : 0;

    return Math.max(NOISE_FLOOR_MIN, base * (1 - NOISE_FLOOR_GAIN) + level * NOISE_FLOOR_GAIN);
}

/** How long a detected Windows input device stays cached. */
const INPUT_CACHE_TTL_MS = 24 * 60 * 60_000;

function hasBinary(command: string): boolean {
    try {
        const result = spawnSync(command, ["-version"], { stdio: STDIO_IGNORE, timeout: 5000, windowsHide: true });

        return result.status === 0;
    } catch {
        return false;
    }
}

function captureArgs(input: string): string[] {
    const device = input.trim();

    if (process.platform === "win32") {
        return ["-f", "dshow", "-i", device || "audio=default"];
    }

    if (process.platform === "darwin") {
        return ["-f", "avfoundation", "-i", device || ":0"];
    }

    return ["-f", "pulse", "-i", device || "default"];
}

/**
 * Pick a capture device automatically so native works without configuration.
 * On Windows, ffmpeg's dshow backend needs an exact device name, so ask it.
 *
 * The answer is cached on disk because the probe spawns ffmpeg and can take
 * seconds; doing that on every start made `/voice restart` feel hung.
 */
export function detectDefaultInput(ffmpegPath: string): string {
    if (process.platform !== "win32") {
        return process.platform === "darwin" ? ":0" : "default";
    }

    const cachePath = inputCachePath(ffmpegPath);

    try {
        if (existsSync(cachePath)) {
            const age = Date.now() - statSync(cachePath).mtimeMs;

            if (age <= INPUT_CACHE_TTL_MS) {
                const cached = readFileSync(cachePath, "utf8").trim();

                if (cached) {
                    return cached;
                }
            }
        }
    } catch {
        // ignore a stale or unreadable cache
    }

    try {
        const result = spawnSync(
            ffmpegPath,
            ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"],
            { encoding: "utf8", timeout: 8000, windowsHide: true },
        );
        const text = `${result.stderr ?? ""}\n${result.stdout ?? ""}`;

        for (const line of text.split(/\r?\n/)) {
            const match = /"([^"]+)"\s+\(audio\)/.exec(line);

            if (match?.[1]) {
                const device = `audio=${match[1]}`;

                try {
                    writeFileSync(cachePath, device, "utf8");
                } catch {
                    // caching is best-effort
                }

                return device;
            }
        }
    } catch {
        // fall through to the default
    }

    return "";
}

/**
 * ffplay playback arguments.
 *
 * ffplay does NOT accept `-ac` (it is an ffmpeg-only option) and older builds
 * reject other AVOptions too, so a rejected option is retried with the minimal
 * set instead of silently producing no sound.
 */
export function playbackArgs(minimal = false): string[] {
    const options = minimal
        ? ["-nodisp", "-autoexit", "-f", "s16le", "-ar", "24000", "-"]
        : [
            "-nodisp",
            "-autoexit",
            "-fflags",
            "nobuffer",
            "-flags",
            "low_delay",
            "-f",
            "s16le",
            "-ar",
            "24000",
            "-",
        ];

    // Raw s16le is mono by default; do not pass a channels option.
    return ["-hide_banner", "-loglevel", "error", ...options];
}

const PLAYER_OPTION_ERROR = /option not found|failed to set|unknown option|unrecognized option/i;

/**
 * Is this child's stdin still a pipe we can write PCM into?
 *
 * `writable` alone is not enough: after the reader was killed (barge-in `flush()`,
 * a crashed ffplay, a tree kill) the socket keeps reporting `writable === true`
 * until the failed write is noticed, so the window is easy to write into. Worse,
 * the failure arrives *asynchronously* as an `'error'` event, which no `try/catch`
 * around `write()` can see — and on POSIX that error is `EPIPE`, which Pi treats as
 * a dead terminal (`process.exit(129)`). Windows drops those writes silently, so
 * this is belt-and-braces there and load-bearing elsewhere.
 */
function openForWriting(stream: NodeJS.WritableStream | null | undefined): boolean {
    if (!stream) {
        return false;
    }

    const socket = stream as { writable?: boolean; destroyed?: boolean };

    return socket.writable === true && socket.destroyed !== true;
}

// ---------------------------------------------------------------------------
// Microphone probe: answers "is the mic giving us anything at all?" in one shot
// ---------------------------------------------------------------------------

export interface MicProbe {
    device: string;
    seconds: number;
    samples: number;
    /** Absolute peak amplitude, 0..1. */
    peak: number;
    /** RMS over the whole window, 0..1. */
    rms: number;
    /** Fraction of 100 ms windows whose RMS is above the wake threshold. */
    voicedRatio: number;
    error?: string;
}

/** One-line diagnosis of a probe; pure so it can be tested without a microphone. */
export function micVerdict(probe: MicProbe): string {
    if (probe.error) {
        return `could not capture: ${probe.error}`;
    }

    if (probe.samples === 0) {
        return "no audio arrived at all — ffmpeg opened the device but produced nothing";
    }

    const db = (value: number): string => (value <= 0 ? "-inf" : (20 * Math.log10(value)).toFixed(1));

    if (probe.peak < 0.0005) {
        return "DIGITAL SILENCE: the device is delivering zeros. Windows: Settings → Sound → Input → "
            + "check mute, volume, and Privacy → Microphone → allow desktop apps. Also check that "
            + "nativeInput is the mic and not Stereo Mix / a disconnected endpoint.";
    }

    if (probe.voicedRatio === 0) {
        return `signal present but very quiet (peak ${db(probe.peak)} dBFS): speech never reached the wake `
            + "threshold — raise the mic gain or wakeSensitivity";
    }

    return `signal present (peak ${db(probe.peak)} dBFS, rms ${db(probe.rms)} dBFS, `
        + `${Math.round(probe.voicedRatio * 100)}% of the window above the wake threshold)`;
}

/**
 * Record a few seconds from the configured input and measure it. Used by
 * `/voice mic` so "the wake word never fires" can be split into "the mic is silent"
 * (device/privacy problem) versus "the mic works, the detector does not fire"
 * (model/keyword/threshold problem) without reading logs.
 */
export async function probeMic(config: VoiceConfig, seconds = 3): Promise<MicProbe> {
    const device = config.nativeInput.trim() || detectDefaultInput(config.ffmpegPath);
    const result: MicProbe = { device, seconds, samples: 0, peak: 0, rms: 0, voicedRatio: 0 };
    const args = [
        "-hide_banner",
        "-loglevel",
        "error",
        ...captureArgs(device),
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "-",
    ];

    return new Promise<MicProbe>((resolve) => {
        let child: ChildProcessByStdio<null, Readable, Readable>;

        try {
            child = spawnManaged(config.ffmpegPath, args, {
                stdio: STDIO_OUT_PIPE,
                windowsHide: true,
            });
        } catch (error) {
            resolve({ ...result, error: String(error) });

            return;
        }

        const window = 1600; // 100 ms at 16 kHz
        let windowSum = 0;
        let windowCount = 0;
        let voicedWindows = 0;
        let windows = 0;
        let sumSquares = 0;
        let settled = false;
        let carry = Buffer.alloc(0);
        let stderr = "";

        const finish = (error?: string): void => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);

            // Await the exit before resolving: killTree only signals, so an
            // immediate start could hit "device busy" (AUDIO-016).
            const done = (): void => {
                if (windows > 0) {
                    result.voicedRatio = voicedWindows / windows;
                }

                if (result.samples > 0) {
                    result.rms = Math.sqrt(sumSquares / result.samples);
                }

                resolve({
                    ...result,
                    error: error ?? (result.samples === 0 ? cleanStderr(stderr) : undefined),
                });
            };

            if (child.exitCode !== null || child.signalCode !== null) {
                done();

                return;
            }

            child.once("close", done);
            child.once("error", done);
            killTree(child);
        };

        const timer = setTimeout(() => finish(), seconds * 1000 + 1500);
        (timer as { unref?: () => void }).unref?.();

        child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString();
        });

        child.stdout.on("data", (chunk: Buffer) => {
            carry = Buffer.concat([carry, chunk]);
            const usable = carry.length - (carry.length % 2);

            for (let offset = 0; offset + 1 < usable; offset += 2) {
                const sample = carry.readInt16LE(offset) / 32768;
                const magnitude = Math.abs(sample);

                if (magnitude > result.peak) {
                    result.peak = magnitude;
                }

                sumSquares += sample * sample;
                result.samples++;
                windowSum += sample * sample;
                windowCount++;

                if (windowCount >= window) {
                    const rms = Math.sqrt(windowSum / windowCount);

                    if (rms > 0.006) {
                        voicedWindows++;
                    }

                    windows++;
                    windowSum = 0;
                    windowCount = 0;
                }
            }

            carry = Buffer.from(carry.subarray(usable));

            if (result.samples >= 16_000 * seconds) {
                finish();
            }
        });

        child.on("error", (error: Error) => finish(error.message));
        child.on("close", () => finish());
    });
}

function cleanStderr(text: string): string {
    const line = text.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean).pop();

    return line ? line.slice(0, 200) : "no audio captured";
}

/** Multiply raw int16 PCM by a gain, clamping at the 16-bit range. */
/**
 * Scale a playback chunk, carrying half a sample across the boundary.
 *
 * An odd-length chunk is not a whole number of int16 samples. Leaving the odd byte
 * behind and starting the next chunk on a new boundary clicked and pitch-shifted, so
 * the byte is prepended to the next chunk and the sample is completed there
 * (AUDIO-015).
 */
export function scalePcm16Carry(
    bytes: Uint8Array,
    gain: number,
    carry: number,
): { out: Uint8Array; carry: number } {
    let input = bytes;

    if (carry) {
        input = new Uint8Array(bytes.length + 1);
        input[0] = carry;
        input.set(bytes, 1);
    }

    const out = scalePcm16(input, gain);
    const next = out.length % 2 === 1 ? (out[out.length - 1] as number) : 0;

    return { out, carry: next };
}

export function scalePcm16(bytes: Uint8Array, gain: number): Uint8Array {
    if (!Number.isFinite(gain) || Math.abs(gain - 1) < 0.001) {
        return bytes;
    }

    const source = Buffer.isBuffer(bytes)
        ? bytes
        : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const out = Buffer.alloc(source.length);

    for (let i = 0; i + 1 < source.length; i += 2) {
        const value = Math.max(-32768, Math.min(32767, Math.round(source.readInt16LE(i) * gain)));
        out.writeInt16LE(value, i);
    }

    return out;
}

export class NativeTransport implements AudioSink {
    #capture: ChildProcessByStdio<null, Readable, Readable> | undefined;
    #player: ChildProcessByStdio<Writable, null, Readable> | undefined;
    #streaming = true;
    #playingUntil = 0;
    #preRoll = new RingBuffer(16_000 * 0.6); // ~600 ms at 16 kHz
    #wakeCooldownUntil = 0;
    #starting = false;
    #started = false;
    /**
     * Bumped by stop(). A start that is still awaiting a device probe notices the
     * bump and aborts instead of spawning a transport the controller just stopped.
     */
    #generation = 0;
    #input = "";
    #aec: AcousticEchoCanceller | undefined;
    #kws: NativeKeywordSpotter | undefined;
    #asr: NativeAsrWakeSpotter | undefined;
    #lastKeywordAt = 0;
    #noiseFloor = 0.012;
    #voicedMs = 0;
    #wakeNoteAt = 0;
    /** Multiplier over the room noise floor used by the energy wake fallback. */
    #wakeMultiplier = 2.2;
    #playerMinimal = false;
    /** Consecutive ffplay respawns, so an early death cannot wedge playback. */
    #playerAttempts = 0;
    /** When the current player was spawned, so a healthy one can reset the ladder. */
    #playerSpawnedAt = 0;
    /** Set once the ladder is exhausted; only a healthy player clears it. */
    #playerExhausted = false;
    #playerTimer: ReturnType<typeof setTimeout> | undefined;
    #carry = Buffer.alloc(0);
    #captureAttempts = 0;
    #captureTimer: ReturnType<typeof setTimeout> | undefined;
    /** Confirms a barge-in and holds its first frames (AUDIO-010). */
    #bargeIn = new BargeInGate();
    /** Half a sample carried between playback chunks (AUDIO-015). */
    #gainCarry = 0;
    /** Counts playback chunks, so the crash trail can say how far a turn got. */
    #playChunks = 0;
    /**
     * Playback clock for the echo reference: chunks are released as the speaker
     * emits them, not as they are queued (see `PlaybackReference`).
     */
    readonly #ref = new PlaybackReference();

    /** Restart the capture process at most this many times before reporting failure. */
    static readonly CAPTURE_ATTEMPTS = 5;

    /** Restart ffplay at most this many times before reporting failure. */
    static readonly PLAYER_ATTEMPTS = 5;
    /** A player that lived this long is healthy; its next death starts a fresh ladder. */
    static readonly PLAYER_HEALTHY_MS = 5000;

    /**
     * How long the wake detectors stay off after the mic is muted.
     *
     * The words that triggered the sleep ("stop listening") are still in the decoder,
     * and the model's goodbye is still coming out of the speakers: waking on either is
     * the "asleep for a second, then live again" bug.
     */
    static readonly SLEEP_SETTLE_MS = 900;

    /** When the current capture process was spawned (health window for retries). */
    #captureSpawnedAt = 0;

    /** Which engine actually got constructed (nothing = energy VAD). */
    get wakeEngine(): WakeEngineStatus | undefined {
        if (this.#asr) {
            return { kind: "asr", provider: this.#asr.provider };
        }

        return this.#kws ? { kind: "sherpa", provider: this.#kws.provider } : undefined;
    }
    /** Drop queued playback beyond this many bytes (~2 s of 24 kHz mono). */
    static readonly MAX_PLAYBACK_BYTES = 24_000 * 2 * 2;

    readonly #options: NativeTransportOptions;

    constructor(options: NativeTransportOptions) {
        this.#options = options;
    }

    private get options(): NativeTransportOptions {
        return this.#options;
    }

    get started(): boolean {
        return this.#started;
    }

    get playing(): boolean {
        return Date.now() < this.#playingUntil;
    }

    /**
     * Timestamp until which the speakers are still busy (queued frames plus the
     * acoustic tail). The controller uses it to know whether a notice would land on
     * top of a sentence that has already stopped generating but is still audible.
     */
    get playingUntil(): number {
        return this.#playingUntil;
    }

    static available(config: VoiceConfig): boolean {
        return hasBinary(config.ffmpegPath) && hasBinary(config.ffplayPath);
    }

    static describeMissing(config: VoiceConfig): string[] {
        const missing: string[] = [];

        if (!hasBinary(config.ffmpegPath)) {
            missing.push(config.ffmpegPath);
        }

        if (!hasBinary(config.ffplayPath)) {
            missing.push(config.ffplayPath);
        }

        return missing;
    }

    async start(): Promise<void> {
        if (this.#started || this.#starting) {
            return;
        }

        this.#starting = true;

        const generation = this.#generation;
        const { config } = this.options;

        if (!hasBinary(config.ffmpegPath)) {
            this.#starting = false;
            throw new Error(
                `ffmpeg not found (${config.ffmpegPath}). Install ffmpeg or set ffmpegPath in pi-voice.json.`,
            );
        }

        if (!hasBinary(config.ffplayPath)) {
            this.#starting = false;
            throw new Error(
                `ffplay not found (${config.ffplayPath}). Install ffmpeg (which includes ffplay) or set ffplayPath.`,
            );
        }

        // stop() ran while the device probe was in flight: abandon this start.
        if (generation !== this.#generation) {
            this.#starting = false;

            return;
        }

        // Spawned after the wake-engine awaits below, not here: an ffplay that
        // exited during those awaits used to find #started still false, so the
        // exit handler neither retried with minimal args nor scheduled a respawn,
        // and #player stayed undefined for the rest of the session.
        this.#input = config.nativeInput.trim() || detectDefaultInput(config.ffmpegPath);
        this.#log(`native input device: ${this.#input || "none detected"}`);

        if (config.nativeAec === "nlms") {
            this.#aec = new AcousticEchoCanceller();
            this.#log("native AEC: NLMS (full duplex)");
        }

        // The wake model falls back to the managed directory, so installing it
        // from `/voice` is enough — no config edit needed. `energy` still means
        // "never use a phrase recognizer".
        const modelDir = resolvedModelDir(config.kwsModelDir);

        // Which recognizer runs. `auto` prefers the ASR when its model is present:
        // it is the one that works on voices the 3.3M keyword spotter cannot hear.
        const asrDir = resolvedAsrModelDir(config.asrModelDir);
        const asrReady = asrModelStatus(asrDir).ok;
        const wantsAsr = wantsAsrEngine(config.wakeEngine, asrReady);

        // 0..1 sensitivity: at the default 0.5 this is the tuned 2.2x factor.
        const sensitivity = Number.isFinite(config.wakeSensitivity) ? Math.min(1, Math.max(0, config.wakeSensitivity)) : 0.5;
        this.#wakeMultiplier = 3.0 - sensitivity * 1.6;

        if (wantsAsr) {
            this.#asr = await NativeAsrWakeSpotter.create({
                modelDir: asrDir,
                cwd: this.options.cwd,
                phrases: config.wakePhrases,
                provider: config.sherpaProvider,
                onLog: (message) => this.#log(message),
                onError: (message) => this.#error(message),
            });

            if (!this.#asr) {
                this.#log("native wake: ASR recognizer failed to start, falling back to the keyword spotter");
            }
        }

        // `auto` must not go straight to energy VAD when the ASR model exists but
        // the recognizer could not start: the keyword spotter is still there.
        // Decided after the attempt: `auto` falls back to the spotter when the
        // recognizer could not start (AUDIO-008).
        if (wantsKwsEngine(config.wakeEngine, Boolean(this.#asr))) {
            this.#kws = await NativeKeywordSpotter.create({
                modelDir,
                keywords: config.kwsKeywords,
                provider: config.sherpaProvider,
                sensitivity,
                onWake: () => undefined,
                onLog: (message) => this.#log(message),
                onError: (message) => this.#error(message),
            }, this.options.cwd);

            if (!this.#kws) {
                const status = sherpaStatus(config.kwsModelDir);

                this.#log(
                    status.ready
                        ? "native wake: sherpa spotter failed to start, falling back to energy VAD"
                        : `native wake: ${status.detail}; falling back to energy VAD (run /voice sherpa to install it)`,
                );
            }
        }

        // Re-checked after the awaits above: a stop() that landed while a wake
        // engine was being created must not be undone by spawning capture and
        // marking the transport started (AUDIO-006).
        if (generation !== this.#generation) {
            this.#starting = false;

            return;
        }

        this.#spawnPlayer();
        this.#spawnCapture();
        this.#started = true;
        this.#starting = false;
        this.#captureAttempts = 0;
        this.#bargeIn.reset();
        this.#log("native audio started");
    }

    /**
     * Stop capture and playback and *wait* for both children to exit.
     *
     * The wait matters on Windows: `/voice restart` (and any settings change that
     * rebuilds the transport) used to spawn the new ffmpeg while the old one still
     * held the dshow device, and the replacement died with "device busy".
     */
    async stop(): Promise<void> {
        // Invalidate any start that is still in flight (AUDIO-006).
        this.#generation++;
        this.#started = false;
        this.#starting = false;

        if (this.#captureTimer) {
            clearTimeout(this.#captureTimer);
            this.#captureTimer = undefined;
        }

        if (this.#playerTimer) {
            clearTimeout(this.#playerTimer);
            this.#playerTimer = undefined;
        }

        const children = [this.#capture, this.#player].filter((child): child is NonNullable<typeof child> => Boolean(child));

        this.#capture = undefined;
        this.#player = undefined;
        this.#carry = Buffer.alloc(0);
        this.#captureAttempts = 0;
        this.#playingUntil = 0;
        this.#gainCarry = 0;
        this.#resetReference();

        await Promise.all(children.map((child) => NativeTransport.#killAndWait(child)));
    }

    /** SIGTERM, then SIGKILL after a grace period; resolves once the child is gone. */
    static #killAndWait(child: ChildProcess, graceMs = 1500): Promise<void> {
        return new Promise<void>((resolve) => {
            let settled = false;

            const finish = (): void => {
                if (settled) {
                    return;
                }

                settled = true;
                clearTimeout(timer);
                resolve();
            };

            const timer = setTimeout(() => {
                // The child is still up after the grace period: take the whole tree,
                // the real ffmpeg/ffplay included (see audio/process.ts).
                killTree(child);

                // Do not hang the caller on a process the OS refuses to reap.
                setTimeout(finish, 500).unref?.();
            }, graceMs);
            (timer as { unref?: () => void }).unref?.();

            // Already reaped before stop() ran: its "close" fired into an earlier
            // listener, so waiting the grace period here would stall every restart.
            if (child.exitCode !== null || child.signalCode !== null) {
                finish();

                return;
            }

            child.once("close", finish);
            child.once("error", finish);

            // Tree first, then the child itself: killing the shim alone used to
            // orphan the real binary with the microphone still open. SIGTERM gives
            // ffmpeg a chance to release the dshow device cleanly.
            killTree(child, "SIGTERM");

            try {
                child.kill();
            } catch {
                finish();
            }
        });
    }

    setStreaming(streaming: boolean): void {
        this.#streaming = streaming;

        if (!streaming) {
            this.#preRoll.clear();
            // Drop a partial energy count and hold both detectors off while the sentence
            // that asked for the sleep, and the goodbye that follows it, are still in the
            // air. Without this the next frame re-wakes the session it just put to sleep.
            this.#voicedMs = 0;
            this.#wakeCooldownUntil = Date.now() + NativeTransport.SLEEP_SETTLE_MS;
        }
    }

    /** Queue 24 kHz s16le model audio for the speakers. */
    play(bytes: Uint8Array): void {
        const first = this.#player;

        // `destroyed` matters as much as `writable`: a pipe whose reader was killed
        // (barge-in `flush()`, a crashed ffplay) can still report writable=true while
        // the write is already doomed, and the error comes back as an event rather
        // than a throw (see `absorbPipeErrors`).
        if (!first || !openForWriting(first.stdin)) {
            return;
        }

        // Output gain is applied once, here, so the AEC reference stays exact.
        // An odd trailing byte is half a sample: carry it into the next chunk
        // rather than leaving a zero behind, which clicked (AUDIO-015).
        const scaled = scalePcm16Carry(bytes, this.options.config.outputGain, this.#gainCarry);

        this.#gainCarry = scaled.carry;

        const source = scaled.out;

        // A stalled player must not build an unbounded buffer: better to drop audio
        // than to fall seconds behind the conversation.
        if (first.stdin.writableLength > NativeTransport.MAX_PLAYBACK_BYTES) {
            log("native", "playback backlog; dropping queued audio");
            this.flush();
        }

        const target = this.#player;

        if (!target || !openForWriting(target.stdin)) {
            return;
        }

        // Audible until everything already queued plus this chunk has played, plus a
        // speaker tail. Counting only this chunk made `playing` false while a backlog
        // was still audible, which skipped AEC and disabled half-duplex right when the
        // model was talking loudest.
        const queuedMs = Math.round((target.stdin.writableLength / 2 / 24_000) * 1000);
        const chunkMs = Math.round((source.length / 2 / 24_000) * 1000);

        this.#playingUntil = Date.now() + queuedMs + chunkMs + 250;

        try {
            target.stdin.write(Buffer.from(source.buffer, source.byteOffset, source.byteLength));
        } catch (error) {
            log("native", "playback write failed", error);
        }

        // A heartbeat in the crash trail: when Pi dies mid-sentence, the last few
        // lines say whether audio was still flowing and how far behind the player was.
        this.#playChunks++;

        if (this.#playChunks % 50 === 0) {
            crashTrail(`playback ${this.#playChunks} chunks, ${queuedMs}ms queued, player live=${Boolean(this.#player)}`);
        }

        if (this.#aec) {
            // Queue the known playback signal as the echo reference. The clock
            // releases it as the speaker emits it, not now: `queuedMs` of audio is
            // still ahead of it in ffplay.
            const copy = Buffer.from(source);
            const int16 = new Int16Array(copy.buffer, copy.byteOffset, Math.floor(copy.byteLength / 2));

            this.#ref.push(resample24kTo16k(int16), queuedMs);
        }
    }

    /** One silent 20 ms frame, so the reference never stalls. */
    static readonly #SILENT_FRAME = new Float32Array(320);

    /** Drop queued playback (barge-in): ffplay has no flush, so respawn it. */
    flush(): void {
        if (!this.#started) {
            return;
        }

        crashTrail(`flush: barge-in at chunk ${this.#playChunks}; respawning ffplay`);

        // Barge-in: the respawn must not happen when the transport is stopping, and
        // the old child must be forgotten so its exit handler cannot double-spawn.
        if (this.#player) {
            const previous = this.#player;

            this.#player = undefined;
            // Close the pipe before the hard kill: ffplay then sees EOF and leaves on
            // its own instead of having its handles torn away mid-write.
            try {
                previous.stdin.end();
            } catch {
                // already gone
            }

            killTree(previous);
        }

        this.#playingUntil = 0;
        this.#gainCarry = 0;
        // The queued audio is gone, so the reference timeline no longer matches the
        // speaker. Start a new one with the next chunk.
        this.#resetReference();
        this.#spawnPlayer();
    }

    // -----------------------------------------------------------------------

    #spawnPlayer(): void {
        const { config } = this.options;

        // Checked before spawning: a child spawned on the exhausted path was never
        // assigned to #player, so stop() could not reap it and it survived /voice off.
        if (this.#playerExhausted) {
            this.#log("ffplay is parked after repeated failures; not respawning");

            return;
        }

        if (this.#playerTimer) {
            clearTimeout(this.#playerTimer);
            this.#playerTimer = undefined;
        }

        // A fresh player has nothing queued, so the previous reference timeline is
        // void even if the old child had not been flushed first.
        this.#resetReference();

        const child = spawnManaged(config.ffplayPath, playbackArgs(this.#playerMinimal), {
            stdio: STDIO_IN_PIPE,
            windowsHide: true,
        });

        // The attempt counter is deliberately NOT reset here: it used to be, so a
        // player that died at once was replaced forever every 300 ms and the ladder
        // never reached its cap. It resets in the exit handler once a player has
        // proved it can stay up (PLAYER_HEALTHY_MS).
        this.#playerSpawnedAt = Date.now();
        crashTrail("ffplay spawned");

        child.on("error", (error) => {
            this.#error(`ffplay: ${error.message}`);
            this.#schedulePlayerRespawn(child);
        });

        // The player's stdin is the one stream nothing listened to, and an EPIPE on
        // it is fatal for the whole Pi process: it surfaces as an uncaught error with
        // `code === "EPIPE"`, which Pi's uncaughtException handler reads as a dead
        // terminal and answers with `process.exit(129)` — no message, no crash record.
        // A barge-in kills this pipe on purpose, so a closed pipe is expected: log it
        // and let the `exit` handler below respawn instead of killing the session.
        absorbPipeErrors(child.stdin, (error) => {
            const code = error.code ?? "";

            if (code === "EPIPE" || code === "ECONNRESET" || code === "ERR_STREAM_DESTROYED") {
                log("native", `ffplay stdin closed (${code}); dropping queued audio`);

                return;
            }

            this.#error(`ffplay stdin: ${error.message}`);
        });

        child.stderr?.on("data", (chunk: Buffer) => {
            const text = chunk.toString().trim();

            if (!text) {
                return;
            }

            log("native", "ffplay", text);

            // ffplay rejected one of our options: retry once with the bare set
            // (this is what makes playback work on builds without -fflags etc.).
            if (!this.#playerMinimal && PLAYER_OPTION_ERROR.test(text)) {
                this.#playerMinimal = true;
                this.#error(`ffplay rejected a playback option (${text}); retrying with a minimal argument set`);

                // Only retry if this is still the live player: a stale stderr line
                // used to spawn a second ffplay and orphan the one we were tracking.
                if (this.#player === child && this.#started) {
                    this.#player = undefined;
                    try {
                        child.stdin.end();
                    } catch {
                        // already gone
                    }

                    killTree(child);
                    this.#spawnPlayer();
                }
            }
        });
        child.on("exit", (code) => {
            log("native", "ffplay exited", code);
            this.#schedulePlayerRespawn(child);
        });

        this.#player = child;
    }

    #schedulePlayerRespawn(child: ChildProcess): void {
        if (this.#player !== child) {
            return;
        }

        this.#player = undefined;

        // Respawn whenever it was healthy for a while. Requiring a non-zero exit
        // meant a clean exit (a device disappearing, a pipe closed by the OS) left
        // the session with no player at all: play() returned early forever, so the
        // model went silent with no error anywhere.
        // Respawn on a ladder, not only when the player lived for a second: a
        // missing binary or a rejected option kills it immediately, and the old
        // guard then left the session silent forever (AUDIO-009).
        if (!this.#started) {
            return;
        }

        // A player that stayed up long enough to be healthy starts a fresh
        // ladder; one that died at once keeps consuming it.
        if (Date.now() - this.#playerSpawnedAt >= NativeTransport.PLAYER_HEALTHY_MS) {
            this.#playerAttempts = 0;
            this.#playerExhausted = false;
        }

        // Only a session that is still running counts the attempt: an exit
        // that arrives after stop() must not consume the ladder.
        const next = playerRespawn(this.#playerAttempts, NativeTransport.PLAYER_ATTEMPTS);

        if (next.error) {
            // Latch it: without this, any later flush() would spawn a fresh
            // player and the "cap" would never actually hold.
            this.#playerExhausted = true;
            this.#error("ffplay could not be restarted; check ffplayPath in /voice → Audio");

            return;
        }

        this.#playerAttempts = next.attempt;

        if (this.#playerTimer) {
            clearTimeout(this.#playerTimer);
        }

        this.#playerTimer = setTimeout(() => {
            this.#playerTimer = undefined;

            if (this.#started && !this.#player) {
                this.#spawnPlayer();
            }
        }, next.delayMs);
        (this.#playerTimer as { unref?: () => void }).unref?.();
    }

    #spawnCapture(): void {
        const { config } = this.options;
        const args = [
            "-hide_banner",
            "-loglevel",
            "error",
            ...captureArgs(this.#input),
            "-ac",
            "1",
            "-ar",
            "16000",
            "-f",
            "s16le",
            "-",
        ];

        const child = spawnManaged(config.ffmpegPath, args, {
            stdio: STDIO_OUT_PIPE,
            windowsHide: true,
        });

        this.#captureSpawnedAt = Date.now();
        child.stdout.on("data", (chunk: Buffer) => this.#onCapture(chunk));
        child.stderr.on("data", (chunk: Buffer) => {
            const text = chunk.toString().trim();

            // ffmpeg chats on stderr (device probing, stream info). Only forward
            // lines that look like actual failures: routing every line through
            // warn() turned a healthy run into a wall of red.
            if (!text) {
                return;
            }

            if (/error|failed|invalid|no such|cannot|denied|busy|not found/i.test(text)) {
                // A cached device that no longer opens must not be reused forever.
                invalidateDefaultInput();
                this.#error(text);
            } else {
                log("native", "ffmpeg", text);
            }
        });
        child.on("error", (error) => {
            this.#error(`ffmpeg: ${error.message}`);

            // A spawn failure emits `error` and `close`, never `exit`: without this the
            // capture process was simply gone and nothing restarted it.
            if (!this.#captureTimer) {
                this.#onCaptureExit(null);
            }
        });
        child.on("exit", (code) => {
            // A shim can exit while the binary it launched is still holding the
            // device; make sure the tree is gone before the restart attempt so it
            // does not fail with "device busy".
            killTree(child);
            this.#onCaptureExit(code);
        });

        this.#capture = child;
    }

    /**
     * The microphone dying used to be a silent, permanent failure: the status bar
     * kept saying "live" while nothing was captured. Now it is surfaced and the
     * capture process is restarted a few times before giving up.
     */
    #onCaptureExit(code: number | null): void {
        this.#capture = undefined;
        this.#carry = Buffer.alloc(0);

        if (!this.#started) {
            return;
        }

        this.#captureAttempts++;

        if (this.#captureAttempts > NativeTransport.CAPTURE_ATTEMPTS) {
            this.#error(
                `ffmpeg capture stopped (exit ${code}) and could not be restarted after `
                + `${NativeTransport.CAPTURE_ATTEMPTS} attempts. Check the input device in /voice → Audio.`,
            );

            return;
        }

        const delay = Math.min(500 * 2 ** (this.#captureAttempts - 1), 8000);
        this.#log(`ffmpeg capture exited (${code}); restarting in ${delay} ms`);

        this.#captureTimer = setTimeout(() => {
            this.#captureTimer = undefined;

            if (this.#started && !this.#capture) {
                this.#spawnCapture();
            }
        }, delay);
        (this.#captureTimer as { unref?: () => void }).unref?.();
    }

    #onCapture(chunk: Buffer): void {
        // Capture is producing audio again: clear the restart counter, but only once
        // the process has proved it is healthy. Resetting on the first chunk let a
        // device that opened, emitted one frame and died restart forever: each exit
        // incremented the counter and the next chunk wiped it.
        if (this.#captureAttempts > 0 && Date.now() - this.#captureSpawnedAt > 3000) {
            this.#captureAttempts = 0;
        }

        // Work in whole 20 ms frames (320 samples = 640 bytes at 16 kHz); a chunk
        // can split a frame, so carry the remainder into the next one instead of
        // dropping audio.
        const frameBytes = 640;
        const data = this.#carry.length > 0 ? Buffer.concat([this.#carry, chunk]) : chunk;
        const usable = data.length - (data.length % frameBytes);

        for (let offset = 0; offset < usable; offset += frameBytes) {
            this.#handleFrame(data.subarray(offset, offset + frameBytes));
        }

        this.#carry = usable < data.length ? Buffer.from(data.subarray(usable)) : Buffer.alloc(0);
    }

    #handleFrame(frame: Buffer): void {
        const samples = new Int16Array(frame.length / 2);

        for (let i = 0; i < samples.length; i++) {
            samples[i] = frame.readInt16LE(i * 2);
        }

        // Input gain is applied here, so the level meter shows what the model gets.
        const rawFloat = this.#toFloat(samples);

        // Advance the echo reference in step with the speaker before anything reads it.
        const released = this.#ref.advance(Date.now());

        if (this.#aec) {
            // Keep the timeline running through the playback tail: once the queue is
            // empty the clock stops, but `playingUntil` may still be in the future,
            // and reusing that stale final frame would misalign the filter.
            this.#aec.pushReference(released ?? NativeTransport.#SILENT_FRAME);
        }
        let sum = 0;

        for (let i = 0; i < rawFloat.length; i++) {
            const value = rawFloat[i] as number;
            sum += value * value;
        }

        const rms = Math.sqrt(sum / Math.max(1, rawFloat.length));
        this.options.onLevel?.(rms);

        const bargeThreshold = 0.05;

        if (!this.#streaming) {
            // Never detect a wake through our own playback. With AEC the echo is
            // cancelled first, so a real "hey pi" spoken over the goodbye still lands;
            // with AEC off there is no way to tell the two apart, so stay deaf until the
            // speakers are quiet rather than open a session on our own voice.
            if (this.playing && !this.#aec) {
                this.#preRoll.push(rawFloat);

                return;
            }

            // Cancel frame-by-frame in lockstep with `#ref.advance()` and store the
            // clean frame in `#preRoll`, rather than running an 8000-sample tail
            // through the 5504-sample AEC ring buffer on wake.
            const detect = this.playing && this.#aec ? this.#aec.process(rawFloat) : rawFloat;
            this.#preRoll.push(detect);

            // Settle window: see setStreaming(false). The tail of the utterance that put
            // us to sleep must not be decoded as the phrase, and the goodbye must not
            // wake the session it is closing.
            if (Date.now() < this.#wakeCooldownUntil) {
                return;
            }

            let wakeRms = rms;

            if (detect !== rawFloat) {
                let detectSum = 0;

                for (let i = 0; i < detect.length; i++) {
                    const value = detect[i] as number;
                    detectSum += value * value;
                }

                wakeRms = Math.sqrt(detectSum / Math.max(1, detect.length));
            }

            const threshold = Math.max(0.006, this.#noiseFloor * this.#wakeMultiplier);

            // Logged for both engines: "level 0.0000" is the difference between
            // "the phrase is not recognized" and "the mic delivers silence".
            if (Date.now() - this.#wakeNoteAt > 5000) {
                this.#wakeNoteAt = Date.now();
                const engine = this.#asr
                    ? `asr ${this.#asr.provider}`
                    : this.#kws ? `sherpa ${this.#kws.provider}` : "energy";

                this.#log(
                    `native wake (${engine}): `
                    + `level ${wakeRms.toFixed(4)} floor ${this.#noiseFloor.toFixed(4)} threshold ${threshold.toFixed(4)}`,
                );
            }

            if (this.#asr && !this.#asr.failed) {
                this.#asr.feed(detect, (keyword) => this.#onKeyword(keyword, "asr"));

                return;
            }

            if (this.#kws && !this.#kws.failed) {
                this.#kws.feed(detect, (keyword) => this.#onKeyword(keyword, "sherpa"));

                return;
            }

            // A wake engine that gave up (see feed's failure path) leaves the energy
            // VAD as the fallback, which is what `wakeEngine: auto` promises.

            // Energy wake with an adaptive noise floor, so a quiet mic still
            // wakes: a fixed threshold either misses soft speech or fires at
            // room tone. The floor adapts always, not only below the threshold, so
            // sustained noise is learned instead of read as speech (AUDIO-011).
            this.#noiseFloor = adaptNoiseFloor(this.#noiseFloor, wakeRms);

            if (wakeRms < threshold) {
                this.#voicedMs = 0;
            } else {
                this.#voicedMs += 20;
            }

            if (this.#voicedMs >= 120) {
                this.#wakeCooldownUntil = Date.now() + 1500;
                this.#voicedMs = 0;
                this.#emitWake("energy");
            }

            return;
        }

        // Half-duplex only when AEC is disabled; NLMS keeps full duplex so the
        // user can barge in without the model hearing itself. Any single loud
        // frame used to cut the model off — a cough or a door slam — so require
        // ~60 ms of speech first.
        if (this.options.config.nativeAec === "half-duplex" && this.playing) {
            const held = this.#bargeIn.push(rawFloat, rms, bargeThreshold);

            if (!held) {
                return;
            }

            this.flush();

            for (const frame of held) {
                this.options.onMic(float32ToPcm16(frame));
            }
        }

        const outgoing = this.#cancel(rawFloat, frame);

        this.options.onMic(outgoing);
    }

    /**
     * Apply echo cancellation only while the model is actually speaking. With no
     * playback reference there is nothing to subtract, so passing the frame
     * through untouched keeps the mic signal exact and the CPU cost at zero
     * while the user talks.
     */
    #cancel(raw: Float32Array, frame: Buffer): Uint8Array {
        const aec = this.#aec;

        if (aec && this.playing) {
            return new Uint8Array(floatToInt16(aec.process(raw)).buffer);
        }

        // No AEC: send the gained signal. With gain 1 the original bytes are
        // forwarded untouched (no copy, no clipping).
        const gain = this.options.config.inputGain;

        if (Number.isFinite(gain) && Math.abs(gain - 1) >= 0.001) {
            return float32ToPcm16(raw);
        }

        return new Uint8Array(frame);
    }

    #onKeyword(keyword: string, engine: "asr" | "sherpa" = "sherpa"): void {
        if (this.#streaming) {
            return;
        }

        const now = Date.now();

        if (now - this.#lastKeywordAt < 1200) {
            return;
        }

        this.#lastKeywordAt = now;
        this.#emitWake(`${engine}:${keyword}`);
    }

    /** Replay the phrase (and a little before it) so the model hears the request. */
    #emitWake(source: string): void {
        const pre = this.#preRoll.tail(16_000 * 0.5);
        this.#preRoll.clear();
        this.options.onWake(source);

        if (pre.length > 0) {
            this.options.onMic(float32ToPcm16(pre));
        }
    }

    /**
     * Drop the playback reference and the canceller state together.
     *
     * The clock and the filter must move as one: clearing the clock while the
     * weights still hold the old echo path left the filter subtracting a stale
     * estimate for up to one capture frame. Every path that discards queued audio
     * (flush, respawn, stop) goes through here.
     */
    #resetReference(): void {
        this.#ref.clear();
        this.#aec?.reset();
    }

    #toFloat(samples: Int16Array): Float32Array {
        return gainToFloat(samples, this.options.config.inputGain);
    }

    #log(message: string): void {
        // One place only: the controller's onLog writes the prefixed debug line.
        // Logging here *and* there printed every native line twice.
        this.options.onLog?.(message);
    }

    #error(message: string): void {
        // Same as #log: onError (controller `warn`) is the only sink.
        this.options.onError?.(message);
    }
}