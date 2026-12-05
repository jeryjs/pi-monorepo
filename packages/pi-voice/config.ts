/**
 * Configuration for pi-voice, stored in Pi's agent directory as
 * `pi-voice.json` under the `"voice"` namespace, so it survives restarts and
 * is easy to hand-edit. Unknown/garbage values fall back to defaults.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type WakeEngine = "auto" | "asr" | "sherpa" | "energy";
export type Autonomy = "concierge" | "steer" | "approvals";
export type ThinkingLevelOption = "" | "minimal" | "low" | "medium" | "high";

export interface VoiceConfig {
    /** Master switch: when false the extension loads but never opens a socket. */
    enabled: boolean;
    /** Start the audio endpoint and Live session at `session_start`. */
    autoStart: boolean;
    /** Gemini API key. Empty means: resolve from env / Pi's provider registry. */
    apiKey: string;
    model: string;
    voice: string;
    /** BCP-47 language code, "" = automatic. */
    language: string;
    /** Extra persona text appended to the built-in system instruction. */
    persona: string;
    temperature: number;

    // ---- wake word ----
    /** Always-on listener. Default OFF. */
    alwaysOn: boolean;
    /**
     * Start asleep: run the local wake spotter but open no Gemini socket until the
     * wake phrase fires. Keeps an idle Pi from holding a Live session (and its
     * context) open for hours. Only meaningful together with `alwaysOn`.
     */
    connectOnWake: boolean;
    wakePhrases: string[];
    wakeEngine: WakeEngine;
    /** sherpa-onnx-node KWS model directory for native wake. Empty = managed install. */
    kwsModelDir: string;
    /**
     * Streaming ASR model directory for the `asr` wake engine. Empty = managed
     * install (`/voice asr`). Used by `wakeEngine: "asr"`, and by `"auto"` when the
     * model is present and no keyword model has been chosen explicitly.
     */
    asrModelDir: string;
    /** Keywords for the KWS model, e.g. "HEY PI :2.0" (';' separates keywords). */
    kwsKeywords: string;
    /**
     * sherpa provider: cpu (default), or an accelerator to try before falling back to
     * cpu — directml, cuda, nnapi, xnnpack, trt. The published prebuilt runtime ships
     * no accelerator provider, so anything but cpu only works with a self-built sherpa.
     */
    sherpaProvider: string;
    /** 0..1, higher = easier to trigger. */
    wakeSensitivity: number;

    // ---- audio ----
    /** 0..8 scale applied to captured PCM before it is sent to the model. */
    inputGain: number;
    /** 0..8 scale applied to model PCM before it is played. */
    outputGain: number;

    // ---- live features ----
    searchGrounding: boolean;
    inputTranscription: boolean;
    outputTranscription: boolean;
    customVocabulary: string[];
    /** Let the model ignore speech that is not addressed to it. */
    proactiveAudio: boolean;
    proactiveVideo: boolean;
    affectiveDialog: boolean;
    thinkingLevel: ThinkingLevelOption;
    /** 0 = model default. */
    thinkingBudget: number;
    /** ms of silence that ends a turn (server VAD). */
    vadSilenceMs: number;
    /** ms of audio kept before speech start so the first syllable is not clipped. */
    vadPrefixMs: number;
    /** Start of user speech interrupts the model (barge-in). */
    bargeIn: boolean;

    // ---- context / session ----
    digestTurns: number;
    digestChars: number;
    /** Stop streaming mic audio after this much idle time (session stays resumable). */
    idleSleepMs: number;
    /** Soft cap on a single Live session before a proactive resume. */
    maxSessionMs: number;

    // ---- endpoint (native ffmpeg capture/playback) ----
    /** ffmpeg input device (Windows: `audio=<name>`, macOS: `:0`, Linux: `default`). */
    nativeInput: string;
    ffmpegPath: string;
    ffplayPath: string;
    /** Echo mitigation: NLMS AEC (full duplex), half-duplex mute, or off. */
    nativeAec: "nlms" | "half-duplex" | "off";

    // ---- behavior ----
    autonomy: Autonomy;
    /** Let the voice agent answer Pi's approval prompts. */
    voiceApprovals: boolean;
    /** Speak Pi's progress/completion out loud while you work. */
    announce: boolean;
    debug: boolean;
}

export const VOICE_SETTINGS_NAMESPACE = "voice";
export const VOICE_CONFIG_FILE = "pi-voice.json";

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
    enabled: true,
    autoStart: false,
    apiKey: "",
    model: "gemini-3.8-live",
    voice: "Zephyr",
    language: "",
    persona: "",
    temperature: 1,

    alwaysOn: false,
    // Start asleep by default: a voice session that was never spoken to costs
    // nothing and touches no context.
    connectOnWake: true,
    wakePhrases: ["hey pi", "hi pi", "ok pi"],
    wakeEngine: "auto",
    kwsModelDir: "",
    asrModelDir: "",
    kwsKeywords: "HEY PI :2.0",
    sherpaProvider: "auto",
    wakeSensitivity: 0.5,

    inputGain: 1,
    outputGain: 1,

    // Live API grounding refuses free-tier projects with a 1011 quota close,
    // so it is opt-in. With billing, set it true or /voice set {"searchGrounding":true}.
    searchGrounding: false,
    inputTranscription: true,
    outputTranscription: true,
    customVocabulary: [],
    proactiveAudio: false,
    proactiveVideo: false,
    affectiveDialog: false,
    thinkingLevel: "",
    thinkingBudget: 0,
    vadSilenceMs: 500,
    vadPrefixMs: 40,
    bargeIn: true,

    digestTurns: 6,
    digestChars: 900,
    idleSleepMs: 45_000,
    maxSessionMs: 9 * 60_000,

    nativeInput: "",
    ffmpegPath: "ffmpeg",
    ffplayPath: "ffplay",
    nativeAec: "nlms",

    autonomy: "approvals",
    voiceApprovals: true,
    announce: true,
    debug: false,
};

export function voiceConfigPath(): string {
    // Explicit override wins; otherwise match Pi's default agent directory.
    if (process.env.PI_VOICE_CONFIG) {
        return process.env.PI_VOICE_CONFIG;
    }

    const agentDir = process.env.PI_AGENT_DIR || join(homedir(), ".pi", "agent");

    return join(agentDir, VOICE_CONFIG_FILE);
}

function bool(key: keyof VoiceConfig) {
    return (value: unknown) => (typeof value === "boolean" ? (value as boolean) : DEFAULT_VOICE_CONFIG[key] as boolean);
}

function str(key: keyof VoiceConfig) {
    return (value: unknown) => (typeof value === "string" ? (value as string) : DEFAULT_VOICE_CONFIG[key] as string);
}

function num(key: keyof VoiceConfig, min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY) {
    return (value: unknown) => {
        if (typeof value !== "number" || !Number.isFinite(value)) {
            return DEFAULT_VOICE_CONFIG[key] as number;
        }

        return Math.min(max, Math.max(min, value));
    };
}

/** Keys whose value is a string union, i.e. the only ones `oneOf` accepts. */
type OneOfKey = { [K in keyof VoiceConfig]: VoiceConfig[K] extends string ? K : never }[keyof VoiceConfig];

function oneOf<K extends OneOfKey>(key: K, allowed: readonly VoiceConfig[K][]) {
    return (value: unknown): VoiceConfig[K] => (
        typeof value === "string" && (allowed as readonly string[]).includes(value)
            ? (value as VoiceConfig[K])
            : DEFAULT_VOICE_CONFIG[key] as VoiceConfig[K]
    );
}

function stringList(key: keyof VoiceConfig) {
    return (value: unknown) => {
        if (!Array.isArray(value)) {
            return DEFAULT_VOICE_CONFIG[key] as string[];
        }

        return value.filter((each): each is string => typeof each === "string" && each.trim().length > 0);
    };
}

const VALIDATORS: { [K in keyof VoiceConfig]: (value: unknown) => VoiceConfig[K] } = {
    enabled: bool("enabled"),
    autoStart: bool("autoStart"),
    apiKey: str("apiKey"),
    model: str("model"),
    voice: str("voice"),
    language: str("language"),
    persona: str("persona"),
    temperature: num("temperature", 0, 2),
    alwaysOn: bool("alwaysOn"),
    connectOnWake: bool("connectOnWake"),
    wakePhrases: stringList("wakePhrases"),
    wakeEngine: oneOf("wakeEngine", ["auto", "asr", "sherpa", "energy"] as const),
    kwsModelDir: str("kwsModelDir"),
    asrModelDir: str("asrModelDir"),
    kwsKeywords: str("kwsKeywords"),
    sherpaProvider: str("sherpaProvider"),
    wakeSensitivity: num("wakeSensitivity", 0, 1),
    inputGain: num("inputGain", 0, 8),
    outputGain: num("outputGain", 0, 8),
    searchGrounding: bool("searchGrounding"),
    inputTranscription: bool("inputTranscription"),
    outputTranscription: bool("outputTranscription"),
    customVocabulary: stringList("customVocabulary"),
    proactiveAudio: bool("proactiveAudio"),
    proactiveVideo: bool("proactiveVideo"),
    affectiveDialog: bool("affectiveDialog"),
    thinkingLevel: oneOf("thinkingLevel", ["", "minimal", "low", "medium", "high"] as const),
    thinkingBudget: num("thinkingBudget", 0, 65_536),
    vadSilenceMs: num("vadSilenceMs", 80, 4000),
    vadPrefixMs: num("vadPrefixMs", 0, 1000),
    bargeIn: bool("bargeIn"),
    digestTurns: num("digestTurns", 0, 40),
    digestChars: num("digestChars", 200, 8000),
    idleSleepMs: num("idleSleepMs", 5_000, 60 * 60_000),
    maxSessionMs: num("maxSessionMs", 60_000, 60 * 60_000),
    nativeInput: str("nativeInput"),
    ffmpegPath: str("ffmpegPath"),
    ffplayPath: str("ffplayPath"),
    nativeAec: oneOf("nativeAec", ["nlms", "half-duplex", "off"] as const),
    autonomy: oneOf("autonomy", ["concierge", "steer", "approvals"] as const),
    voiceApprovals: bool("voiceApprovals"),
    announce: bool("announce"),
    debug: bool("debug"),
};

export function normalizeVoiceConfig(value: unknown): VoiceConfig {
    const input = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    const out = {} as VoiceConfig;

    for (const key of Object.keys(VALIDATORS) as (keyof VoiceConfig)[]) {
        out[key] = VALIDATORS[key](input[key]) as never;
    }

    return out;
}

function readSettingsFile(path: string): Record<string, unknown> {
    let raw: string;

    try {
        raw = readFileSync(path, "utf8");
    } catch {
        // Missing or unreadable: nothing to preserve.
        return {};
    }

    try {
        const parsed: unknown = JSON.parse(raw);

        return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
        // A corrupt file used to be treated as empty and then overwritten with
        // defaults, silently destroying the user's real settings. Keep a copy.
        try {
            renameSync(path, `${path}.corrupt-${Date.now().toString(36)}.bak`);
        } catch {
            // best effort: a read-only directory cannot be backed up either
        }

        return {};
    }
}

export function loadVoiceConfig(path = voiceConfigPath()): VoiceConfig {
    return normalizeVoiceConfig(readSettingsFile(path)[VOICE_SETTINGS_NAMESPACE]);
}

export function saveVoiceConfig(config: VoiceConfig, path = voiceConfigPath()): void {
    const data = readSettingsFile(path);
    data[VOICE_SETTINGS_NAMESPACE] = config;
    mkdirSync(dirname(path), { recursive: true });

    // Unique temp name: `/voice key <secret>` and a TUI edit could otherwise share one
    // `path.tmp` and rename a half-written file over the good one. `wx` then claims the
    // name so a concurrent writer cannot take it either.
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;

    try {
        writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
        renameSync(temporary, path);
    } catch (error) {
        try {
            rmSync(temporary, { force: true });
        } catch {
            // best effort
        }

        throw error;
    }
}

/**
 * Apply a sparse patch and report what the validators actually did to it.
 *
 * `normalizeVoiceConfig({ ...config, ...patch })` silently coerces: an unknown key is
 * dropped and `{"idleSleepMs":"soon"}` becomes the 5 s default. `/voice set` answered
 * "config updated" either way, so a typo looked exactly like a successful change.
 */
export function patchReport(
    config: VoiceConfig,
    patch: unknown,
): { next: VoiceConfig; unknown: string[]; adjusted: string[] } {
    const input = patch && typeof patch === "object" ? (patch as Record<string, unknown>) : {};
    const known = new Set(Object.keys(VALIDATORS));
    const unknown = Object.keys(input).filter((key) => !known.has(key));
    const next = normalizeVoiceConfig({ ...config, ...input });
    const adjusted: string[] = [];

    for (const key of Object.keys(input)) {
        if (!known.has(key)) {
            continue;
        }

        const before = input[key];
        const after = next[key as keyof VoiceConfig];

        if (JSON.stringify(before) !== JSON.stringify(after)) {
            adjusted.push(`${key}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
        }
    }

    return { next, unknown, adjusted };
}

/** Apply a sparse patch on top of a config, normalizing the result. */
export function patchVoiceConfig(config: VoiceConfig, patch: Partial<VoiceConfig>): VoiceConfig {
    return normalizeVoiceConfig({ ...config, ...patch });
}
