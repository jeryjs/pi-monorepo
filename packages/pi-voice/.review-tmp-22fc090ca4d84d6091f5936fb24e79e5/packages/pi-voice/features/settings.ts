/**
 * Settings-screen coercion: turn one edit into a config patch.
 *
 * Kept out of `tui.ts` so the rules can be tested without importing the TUI (and
 * through it the whole Pi terminal stack).
 */

import type { VoiceConfig } from "../config.ts";
import type { VoiceRuntime } from "../runtime.ts";

export const BOOLEAN_IDS = new Set<string>([
    "enabled", "autoStart", "alwaysOn", "connectOnWake",
    "searchGrounding", "inputTranscription", "outputTranscription", "proactiveAudio",
    "proactiveVideo", "affectiveDialog", "bargeIn", "voiceApprovals",
    "announce", "debug",
]);

export const NUMBER_IDS = new Set<string>([
    "temperature", "wakeSensitivity", "thinkingBudget", "vadSilenceMs", "vadPrefixMs",
    "idleSleepMs", "maxSessionMs", "digestTurns", "digestChars",
    "inputGain", "outputGain",
]);

export const LIST_IDS = new Set<string>(["wakePhrases", "customVocabulary"]);

/** Apply one settings-screen edit. */
export function applyChange(runtime: VoiceRuntime, id: string, value: string): void {
    const key = id as keyof VoiceConfig;
    let next: unknown = value;

    if (BOOLEAN_IDS.has(id)) {
        next = value === "On";
    } else if (NUMBER_IDS.has(id)) {
        // An empty field means "leave it alone". Number("") is 0, which the
        // validators clamp to the MINIMUM, so clearing a field to retype used to
        // persist the most extreme legal value (LIFE-011).
        if (value.trim() === "") {
            return;
        }

        const number = Number(value);

        if (!Number.isFinite(number)) {
            return;
        }

        next = number;
    } else if (LIST_IDS.has(id)) {
        next = value.split(",").map((entry) => entry.trim()).filter(Boolean);
    } else if (id === "thinkingLevel") {
        next = value === "Default" ? "" : value;
    }

    runtime.patch({ [key]: next } as Partial<VoiceConfig>);
}