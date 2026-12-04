/** Shared surface between the `/voice` command and its settings TUI. */

import type { VoiceConfig } from "./config.ts";
import type { VoiceController, StartResult } from "./controller.ts";

export interface VoiceRuntime {
    getConfig(): VoiceConfig;
    patch(patch: Partial<VoiceConfig>): VoiceConfig;
    controller(): VoiceController | undefined;
    start(): Promise<StartResult>;
    stop(): Promise<void>;
    /**
     * Stop and start again through the same lifecycle queue as every other change,
     * so a restart can never overlap a settings change or another restart.
     */
    restart(reason?: string): Promise<void>;
    /** Open a real Live socket per model and report what the server says. */
    diagnose(): Promise<string>;
}