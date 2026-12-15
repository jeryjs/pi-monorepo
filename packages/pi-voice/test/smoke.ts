/**
 * Dependency-free smoke tests: capabilities, setup shaping, wire protocol and
 * config normalization. Run with `node test/smoke.ts` (Node strips types).
 */

import assert from "node:assert/strict";
import { lockPath } from "../lock.ts";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { capabilitiesFor, liveModelIds } from "../capabilities.ts";
import { completeVoiceArguments } from "../completions.ts";
import { describeStart, parseBool } from "../commands.ts";
import { DEFAULT_VOICE_CONFIG, normalizeVoiceConfig, patchReport, patchVoiceConfig, saveVoiceConfig, loadVoiceConfig } from "../config.ts";
import { expandEnvRef, keySourceLabel, readKeyFromAuthJson, resolveGeminiKey } from "../keychain.ts";
import { AcousticEchoCanceller, PlaybackReference, floatToInt16, resample24kTo16k } from "../audio/aec.ts";
import { adaptNoiseFloor, micVerdict, gainToFloat, playbackArgs, scalePcm16Carry, wantsAsrEngine, wantsKwsEngine, playerRespawn } from "../audio/native.ts";
import { BargeInGate } from "../audio/barge-in.ts";
import { NativeKeywordSpotter } from "../audio/kws.ts";
import { NativeAsrWakeSpotter } from "../audio/asr-wake.ts";
import { friendlyCloseError, isDormantClose, isFatalClose, isStaleHandleClose } from "../live/session.ts";
import { editDistance, matchWakePhrase } from "../audio/wake-match.ts";
import { workspaceKey } from "../util.ts";
import { clearWarnings, debugFromEnv, debugState, log, recentWarnings, redactSecrets, setDebug, warn } from "../util.ts";
import {
    matchOption,
    parseQuestionRequest,
    questionNotice,
    questionWithdrawnNotice,
    questionsFromArgs,
    resolveAnswers,
    waitingForInputNotice,
} from "../question.ts";
import { levelBar, voiceStatusText } from "../ui.ts";
import { PREBUILT_VOICES } from "../voices.ts";
import {
    audioInputMessage,
    clientContentMessage,
    decodePcmBase64,
    encodePcmBase64,
    liveSocketUrl,
    parseServerMessage,
    toolResponseMessage,
} from "../live/protocol.ts";
import { createSetupBuilder } from "../live/setup.ts";
import { dispatchTool, functionDeclarations } from "../bridge/tools.ts";
import type { VoiceControl } from "../bridge/tools.ts";
import { AgentBridge } from "../bridge/agent.ts";
import { agentReplyNotice, buildSystemInstruction } from "../bridge/prompt.ts";
import { RingBuffer, backoffDelay, clip, float32ToPcm16 } from "../util.ts";

let passed = 0;

function test(name: string, fn: () => void): void {
    fn();
    passed++;
    console.log("  ok  " + name);
}

async function asyncTest(name: string, fn: () => Promise<void>): Promise<void> {
    await fn();
    passed++;
    console.log("  ok  " + name);
}

console.log("capabilities");
test("normalizes models/ prefix and knows async tools", () => {
    const caps = capabilitiesFor("models/gemini-3.8-live");
    assert.equal(caps.id, "gemini-3.8-live");
    assert.equal(caps.asyncTools, true);
});

test("flash preview is sync-only", () => {
    assert.equal(capabilitiesFor("gemini-3.1-flash-live-preview").asyncTools, false);
});

test("unknown model falls back safely", () => {
    const caps = capabilitiesFor("gemini-9-live");
    assert.equal(caps.syncTools, true);
    assert.equal(caps.asyncTools, false);
    assert.ok(liveModelIds().includes("gemini-3.8-live"));
});

console.log("setup shaping");
const caps = capabilitiesFor("gemini-3.8-live");
const build = createSetupBuilder({
    config: DEFAULT_VOICE_CONFIG,
    capabilities: caps,
    systemInstruction: "be brief",
    tools: functionDeclarations(caps),
});

test("setup has model, audio modality and compression", () => {
    const setup = build(undefined) as Record<string, any>;
    assert.equal(setup.model, "models/gemini-3.8-live");
    assert.deepEqual(setup.generationConfig.responseModalities, ["AUDIO"]);
    assert.ok(setup.contextWindowCompression.slidingWindow);
    // Always declared, even without a handle: sessions that stay quiet would
    // otherwise never receive a resumption token to persist.
    assert.deepEqual(setup.sessionResumption, {});
    // historyConfig would make the server wait for a seeding turn; we use tools instead.
    assert.equal(setup.historyConfig, undefined);
});

test("resumption handle is threaded through", () => {
    const setup = build("handle-123") as Record<string, any>;
    assert.equal(setup.sessionResumption.handle, "handle-123");
});

test("the setup follows the current model, not the one that was configured at start", () => {
    // `/voice model` swaps the capability table. The builder used to capture the
    // capabilities and the declarations once, so the new model kept receiving
    // NON_BLOCKING async tools it does not support.
    let current = capabilitiesFor("gemini-3.8-live");
    const model = { ...DEFAULT_VOICE_CONFIG, thinkingLevel: "" as const };
    const dynamic = createSetupBuilder({
        config: model,
        capabilities: () => current,
        systemInstruction: "x",
        tools: () => functionDeclarations(current),
    });

    const before = dynamic(undefined) as Record<string, any>;
    const beforeAsk = (before.tools as any[])
        .flatMap((entry) => entry.functionDeclarations ?? [])
        .find((entry: any) => entry.name === "pi_ask");

    assert.equal(beforeAsk.behavior, "NON_BLOCKING", "the async model gets a non-blocking pi_ask");

    current = capabilitiesFor("gemini-3.1-flash-live-preview");
    const after = dynamic(undefined) as Record<string, any>;
    const afterAsk = (after.tools as any[])
        .flatMap((entry) => entry.functionDeclarations ?? [])
        .find((entry: any) => entry.name === "pi_ask");

    assert.equal(afterAsk.behavior, undefined, "a sync-only model must not be handed NON_BLOCKING tools");
    assert.equal(after.model, "models/gemini-3.8-live", "the model id still comes from config");

    // Extended thinking refuses a setup without a level; the table knows, the old
    // captured capabilities did not.
    current = capabilitiesFor("gemini-3.8-live-extended-thinking");
    const thinking = dynamic(undefined) as Record<string, any>;
    assert.equal(thinking.generationConfig.thinkingConfig.thinkingLevel, "low");
});

test("tools include functions, mic VAD configured", () => {
    const setup = build(undefined) as Record<string, any>;
    const tools = setup.tools as Record<string, unknown>[];
    assert.ok(tools.some((entry) => Array.isArray(entry.functionDeclarations)));
    // Grounding is opt-in: free-tier projects refuse it with a 1011 quota close.
    assert.ok(!tools.some((entry) => entry.googleSearch !== undefined));
    assert.equal(setup.realtimeInputConfig.automaticActivityDetection.disabled, false);
    assert.equal(setup.realtimeInputConfig.activityHandling, "START_OF_ACTIVITY_INTERRUPTS");
});

test("barge-in can be turned off (no server interruptions)", () => {
    const off = createSetupBuilder({
        config: patchVoiceConfig(DEFAULT_VOICE_CONFIG, { bargeIn: false }),
        capabilities: caps,
        systemInstruction: "x",
        tools: [],
    })(undefined) as Record<string, any>;

    assert.equal(off.realtimeInputConfig.activityHandling, "NO_INTERRUPTION");
});

test("search grounding is opt-in", () => {
    const withSearch = createSetupBuilder({
        config: patchVoiceConfig(DEFAULT_VOICE_CONFIG, { searchGrounding: true }),
        capabilities: caps,
        systemInstruction: "x",
        tools: [],
    })(undefined) as Record<string, any>;

    assert.ok((withSearch.tools as Record<string, unknown>[]).some((entry) => entry.googleSearch !== undefined));
});

test("builder rebuilds after grounding is disabled (auto-degrade)", () => {
    const config = patchVoiceConfig(DEFAULT_VOICE_CONFIG, { searchGrounding: true });
    const builder = createSetupBuilder({ config, capabilities: caps, systemInstruction: "x", tools: [] });

    const before = builder(undefined) as Record<string, any>;
    assert.ok((before.tools ?? []).some((entry: Record<string, unknown>) => entry.googleSearch !== undefined));

    config.searchGrounding = false;
    const after = builder(undefined) as Record<string, any>;
    assert.ok(!(after.tools ?? []).some((entry: Record<string, unknown>) => entry.googleSearch !== undefined));
});

test("sync-only model never gets NON_BLOCKING declarations", () => {
    const flash = capabilitiesFor("gemini-3.1-flash-live-preview");
    const declarations = functionDeclarations(flash).filter((entry) => entry.behavior === "NON_BLOCKING");
    assert.equal(declarations.length, 0);
    const asyncDecls = functionDeclarations(caps).filter((entry) => entry.behavior === "NON_BLOCKING");
    assert.ok(asyncDecls.length >= 1);
});

test("proactivity and transcription are opt-in", () => {
    const off = createSetupBuilder({
        config: patchVoiceConfig(DEFAULT_VOICE_CONFIG, { inputTranscription: false, outputTranscription: false }),
        capabilities: caps,
        systemInstruction: "x",
        tools: [],
    })(undefined) as Record<string, any>;

    assert.equal(off.proactivity, undefined);
    assert.equal(off.inputAudioTranscription, undefined);
    assert.equal(off.outputAudioTranscription, undefined);

    const on = createSetupBuilder({
        config: patchVoiceConfig(DEFAULT_VOICE_CONFIG, { proactiveAudio: true, inputTranscription: true, customVocabulary: ["numpy"] }),
        capabilities: caps,
        systemInstruction: "x",
        tools: [],
    })(undefined) as Record<string, any>;

    assert.equal(on.proactivity.proactiveAudio, true);
    assert.deepEqual(on.inputAudioTranscription.customVocabulary, ["numpy"]);
});

console.log("wire protocol");
test("pcm base64 round-trips", () => {
    const samples = new Int16Array([0, 1, -1, 32767, -32768]);
    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    const decoded = decodePcmBase64(encodePcmBase64(bytes));
    const view = new Int16Array(decoded.buffer, decoded.byteOffset, decoded.byteLength / 2);
    assert.equal(Array.from(view).join(","), Array.from(samples).join(","));
});

test("audio/text/tool messages are well-formed", () => {
    const audio = JSON.parse(audioInputMessage(new Uint8Array([1, 2]))) as Record<string, any>;
    assert.equal(audio.realtimeInput.audio.mimeType, "audio/pcm;rate=16000");

    const text = JSON.parse(clientContentMessage([{ role: "user", text: "hi" }], false)) as Record<string, any>;
    assert.equal(text.clientContent.turnComplete, false);
    assert.equal(text.clientContent.turns[0].parts[0].text, "hi");

    const tool = JSON.parse(toolResponseMessage([{ id: "1", name: "pi_status", response: { ok: true } }])) as Record<string, any>;
    assert.equal(tool.toolResponse.functionResponses[0].name, "pi_status");
});

test("server messages parse and tolerate noise", () => {
    const message = parseServerMessage('{"setupComplete":{}}');
    assert.ok(message?.setupComplete);
    assert.equal(parseServerMessage("not json"), undefined);
    assert.equal(parseServerMessage(""), undefined);

    const update = parseServerMessage('{"sessionResumptionUpdate":{"newHandle":"h","resumable":true}}');
    assert.equal(update?.sessionResumptionUpdate?.newHandle, "h");
});

test("socket url encodes the key", () => {
    assert.ok(liveSocketUrl("a b").includes("key=a%20b"));
});

console.log("config");
test("garbage normalizes to defaults", () => {
    const config = normalizeVoiceConfig({ model: 42, alwaysOn: "yes", vadSilenceMs: 999999 });
    assert.equal(config.model, DEFAULT_VOICE_CONFIG.model);
    assert.equal(config.alwaysOn, false);
    assert.equal(config.vadSilenceMs, 4000);
    assert.equal(config.connectOnWake, true);
});

test("patch applies and re-normalizes", () => {
    const config = patchVoiceConfig(DEFAULT_VOICE_CONFIG, { alwaysOn: true, nativeAec: "off", autonomy: "steer" });
    assert.equal(config.alwaysOn, true);
    assert.equal(config.nativeAec, "off");
    assert.equal(config.autonomy, "steer");
});

test("voice starts asleep by default (no Live session until the wake phrase)", () => {
    assert.equal(DEFAULT_VOICE_CONFIG.connectOnWake, true);
    // A garbage value falls back to the default instead of disabling the guard.
    assert.equal(normalizeVoiceConfig({ connectOnWake: "yes" }).connectOnWake, true);
    assert.equal(normalizeVoiceConfig({ connectOnWake: false }).connectOnWake, false);
});

test("/voice set reports what the validators did, instead of always 'config updated'", () => {
    // normalizeVoiceConfig coerces silently: an unknown key is dropped and a bad type
    // becomes the default. The command answered "config updated" either way, so a typo
    // looked exactly like a successful change.
    const report = patchReport(DEFAULT_VOICE_CONFIG, {
        alwaysOn: true,
        idleSleepMs: "soon",
        vadSilenceMs: 99_999,
        nativeAec: "magic",
        notASetting: 1,
    });

    assert.equal(report.next.alwaysOn, true, "valid values are applied");
    assert.deepEqual(report.unknown, ["notASetting"], "unknown keys are named");
    assert.equal(report.adjusted.length, 3, "a bad type, an out-of-range number and a bad enum are all reported");
    assert.match(report.adjusted.join(" "), /idleSleepMs/);
    assert.match(report.adjusted.join(" "), /vadSilenceMs/);
    assert.match(report.adjusted.join(" "), /nativeAec/);

    const clean = patchReport(DEFAULT_VOICE_CONFIG, { alwaysOn: true });

    assert.deepEqual(clean.unknown, []);
    assert.deepEqual(clean.adjusted, [], "a good patch reports no surprises");
});

test("saving the config writes a complete file with no temp litter", () => {
    // One shared `path.tmp` let `/voice key <secret>` and a TUI edit race, and the
    // settings file holds the API key: it is created owner-only where the OS honours it.
    const dir = mkdtempSync(join(tmpdir(), "pi-voice-cfg-"));
    const path = join(dir, "pi-voice.json");

    try {
        saveVoiceConfig(patchVoiceConfig(DEFAULT_VOICE_CONFIG, { apiKey: "secret-key", alwaysOn: true }), path);
        saveVoiceConfig(patchVoiceConfig(DEFAULT_VOICE_CONFIG, { apiKey: "secret-key", alwaysOn: false }), path);

        const written = loadVoiceConfig(path);

        assert.equal(written.alwaysOn, false, "the second write wins");
        assert.equal(written.apiKey, "secret-key");
        assert.deepEqual(readdirSync(dir), ["pi-voice.json"], "no .tmp files are left behind");

        if (process.platform !== "win32") {
            assert.equal(statSync(path).mode & 0o777, 0o600, "the key file is not world-readable");
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

console.log("prompt");
test("there is exactly one transport: no browser keys survive in the config", () => {
    // Dropping browser support must not leave a config surface that pretends
    // otherwise: old files may still carry these keys and they are ignored.
    const keys = Object.keys(DEFAULT_VOICE_CONFIG);

    for (const gone of ["audio", "host", "port", "openBrowser", "compute", "aec", "noiseSuppression", "autoGain", "micDeviceId", "outputDeviceId", "wakeModelUrl"]) {
        assert.equal(keys.includes(gone), false, `${gone} must not be a voice setting`);
        assert.equal(
            (DEFAULT_VOICE_CONFIG as unknown as Record<string, unknown>)[gone],
            undefined,
            `${gone} must not exist at runtime`,
        );
    }

    const legacy = normalizeVoiceConfig({ audio: "browser", port: 8722, openBrowser: true, compute: "webgpu" });

    assert.equal(((legacy as unknown) as Record<string, unknown>).audio, undefined);
    assert.equal(((legacy as unknown) as Record<string, unknown>).port, undefined);
});

test("the playback device is not a setting: ffplay has no output-device option", () => {
    // `nativeOutput` used to be persisted, shown in the TUI as "Playback device
    // hint" and treated as restart-worthy, but no ffplay argument was ever built
    // from it, so changing it did nothing. Removed rather than keep a control that
    // lies; SDL picks the system default and exposes no device selection.
    assert.equal(
        Object.keys(DEFAULT_VOICE_CONFIG).includes("nativeOutput"),
        false,
        "nativeOutput must not be a voice setting",
    );

    // The retry path proves the point: an unknown option makes ffplay refuse to
    // start, so a device flag must never be smuggled into the argv.
    for (const args of [playbackArgs(), playbackArgs(true)]) {
        assert.equal(
            args.some((arg) => /device|\-ac\b/i.test(arg)),
            false,
            "ffplay args must not carry device or channel options",
        );
    }
});

test("persona encodes bridge role and autonomy", () => {
    const text = buildSystemInstruction({
        config: patchVoiceConfig(DEFAULT_VOICE_CONFIG, { persona: "Call me boss." }),
        capabilities: caps,
        cwd: "C:/proj",
        alwaysOn: true,
    });
    assert.ok(text.includes("go-between"));
    assert.ok(text.includes("Call me boss."));
    assert.ok(text.includes("C:/proj"));
    assert.ok(text.includes("voice_approve"));
    assert.ok(text.includes("voice_sleep"));
});

test("the voice model is told never to refuse on Pi's behalf", () => {
    const text = buildSystemInstruction({
        config: DEFAULT_VOICE_CONFIG,
        capabilities: caps,
        cwd: "C:/proj",
        alwaysOn: true,
    });
    // The failure this guards: "hey pi, check my whatsapp" -> "I can't do that".
    assert.ok(/never refuse on Pi's behalf/i.test(text), "explicit no-refusal rule");
    assert.ok(/whatsapp/i.test(text), "names the user's real CLI tools as Pi's job");
    assert.ok(/is a pi_ask/i.test(text), "routes everything outside the conversation to pi_ask");
    assert.ok(/must not say[\s\S]{0,80}I can't/i.test(text), "lists the forbidden refusal sentences");
});

test("pi_ask defaults to steering, not queueing", () => {
    const declaration = functionDeclarations(caps).find((entry) => entry.name === "pi_ask");
    const mode = (declaration?.parameters as { properties?: { mode?: { description?: string } } })
        ?.properties?.mode?.description ?? "";

    assert.ok(/steer \(default\)/i.test(mode), "the schema says steer is the default");
    assert.ok(!/queue \(default\)/i.test(mode), "queue is no longer advertised as the default");
});

test("the session digest is in the prompt, and only claimed when real", () => {
    const digest = [
        "Pi: idle | turn 3 | cwd C:/proj",
        "the user's last request in this session: fix deploy",
        "user: fix the deploy",
        "pi: done",
    ].join("\n");
    const withContext = buildSystemInstruction({
        config: DEFAULT_VOICE_CONFIG,
        capabilities: caps,
        cwd: "C:/proj",
        alwaysOn: true,
        context: digest,
    });

    assert.ok(withContext.includes("fix the deploy"), "the digest text reaches the prompt");
    // The failure: after /resume the model said it had no context yet.
    assert.ok(/never say you have no context/i.test(withContext), "forbids the 'no context' answer");

    const empty = buildSystemInstruction({
        config: DEFAULT_VOICE_CONFIG,
        capabilities: caps,
        cwd: "C:/proj",
        alwaysOn: true,
        context: ["Pi: idle | turn 0 | cwd C:/proj", "no messages in this session yet"].join("\n"),
    });

    assert.ok(/nothing has happened in this session yet/i.test(empty), "a fresh session is described honestly");
    assert.ok(!/never say you have no context/i.test(empty), "no prohibition without content to point at");
});

test("the system instruction is rebuilt per connect", () => {
    // The function form is what lets a `/resume` between two sockets reach the prompt.
    let calls = 0;
    const build = createSetupBuilder({
        config: DEFAULT_VOICE_CONFIG,
        capabilities: caps,
        systemInstruction: () => `call ${++calls}`,
        tools: [],
    });
    const first = build(undefined) as Record<string, any>;
    const second = build(undefined) as Record<string, any>;

    assert.equal(first.systemInstruction.parts[0].text, "call 1");
    assert.equal(second.systemInstruction.parts[0].text, "call 2");
});

test("pi_ask is described as a general agent hand-off, not a coding tool", () => {
    const declaration = functionDeclarations(caps).find((entry) => entry.name === "pi_ask");
    const description = String(declaration?.description ?? "");

    assert.ok(description.length > 0);
    assert.ok(/not only a coding tool|general agent/i.test(description), "no longer limited to code");
    assert.ok(/whatsapp|mail/i.test(description), "gives the model real examples out of the box");
});

console.log("util");
test("ring buffer keeps the most recent samples", () => {
    const ring = new RingBuffer(4);
    ring.push(new Float32Array([1, 2, 3]));
    ring.push(new Float32Array([4, 5]));
    assert.deepEqual(Array.from(ring.tail(4)), [2, 3, 4, 5]);
});

test("float32 -> pcm16 clamps", () => {
    const bytes = float32ToPcm16(new Float32Array([-2, 0, 2]));
    const view = new DataView(bytes.buffer);
    assert.equal(view.getInt16(0, true), -32767);
    assert.equal(view.getInt16(2, true), 0);
    assert.equal(view.getInt16(4, true), 32767);
});

test("backoff grows and stays bounded", () => {
    assert.ok(backoffDelay(0, 100, 1000) <= 100);
    assert.ok(backoffDelay(10, 100, 1000) <= 1000);
});

test("clip collapses whitespace", () => {
    assert.equal(clip("  a \n b  ", 100), "a b");
});

test("credentials are stripped before a command is spoken or transmitted", () => {
    // The approval summary is handed to the voice model ("ask the user to allow or
    // deny") and the whole prompt is sent to Gemini, so a token in a command line was
    // both transmitted and read out loud.
    assert.equal(
        redactSecrets('curl -H "Authorization: Bearer sk-abc1234567890xyz" https://x.io'),
        'curl -H "Authorization: Bearer <redacted>" https://x.io',
    );
    assert.equal(redactSecrets("GITHUB_TOKEN=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 git push"), "GITHUB_TOKEN=<redacted> git push");
    assert.equal(redactSecrets("export GEMINI_API_KEY=AIzaSyA1234567890abcdefghijklmnop"), "export GEMINI_API_KEY=<redacted>");
    assert.equal(redactSecrets("mysql --password hunter2 -u root"), "mysql --password <redacted> -u root");
    assert.equal(redactSecrets("npm publish --api-key=npm_1234567890abcdefghij"), "npm publish --api-key=<redacted>");
    assert.equal(redactSecrets("npm publish --//registry.npmjs.org/:_authToken=NPM_TOKEN"), "npm publish --//registry.npmjs.org/:_authToken=<redacted>");
    assert.equal(redactSecrets("git push https://user:GITHUB_TOKEN@example.invalid/repo.git"), "git push https://user:<redacted>@example.invalid/repo.git");
    // Ordinary commands keep their text: redaction must not hide what is being approved.
    assert.equal(redactSecrets("rm -rf build && git push origin main"), "rm -rf build && git push origin main");
    assert.equal(redactSecrets("psql -c 'drop table users'"), "psql -c 'drop table users'");
    assert.equal(redactSecrets("rm -rf build && git push origin main"), "rm -rf build && git push origin main");
});

test("concierge autonomy downgrades a steer request to a queued one", async () => {
    // BRIDGE-001: pi_ask accepted mode=steer at every autonomy level, so the model
    // could interrupt a run the user had asked it not to interrupt.
    const asked: { message: string; mode: string }[] = [];
    const bridge = {
        ask: async (message: string, mode: string) => {
            asked.push({ message, mode });

            return true;
        },
    } as unknown as AgentBridge;
    const control = {} as VoiceControl;
    const caps = capabilitiesFor("gemini-3.8-live");

    const call = (mode?: string) => ({
        id: "c1",
        name: "pi_ask",
        args: mode ? { message: "do the thing", mode } : { message: "do the thing" },
    });

    const concierge = { ...DEFAULT_VOICE_CONFIG, autonomy: "concierge" as const };
    const queued = await dispatchTool(call(), { config: concierge, capabilities: caps, bridge, control });

    assert.equal(asked[0]!.mode, "queue", "the default steer is downgraded");
    assert.match(JSON.stringify(queued.response), /concierge mode queues/);

    await dispatchTool(call("queue"), { config: concierge, capabilities: caps, bridge, control });
    assert.equal(asked[1]!.mode, "queue", "an explicit queue stays queued");

    const steer = { ...DEFAULT_VOICE_CONFIG, autonomy: "steer" as const };

    await dispatchTool(call("steer"), { config: steer, capabilities: caps, bridge, control });
    assert.equal(asked[2]!.mode, "steer", "steer autonomy still steers");
});

test("redaction covers Basic auth, cookies, quoted JSON and key blocks", () => {
    // SEC-001: the previous rules missed every one of these, so a credential in a
    // command or a reply was spoken and transmitted verbatim.
    assert.equal(
        redactSecrets("curl -H 'Authorization: Basic dXNlcjpzZWNyZXQ=' https://x.io"),
        "curl -H 'Authorization: Basic <redacted>' https://x.io",
    );
    // Every cookie in the request is session material, wherever it appears.
    assert.equal(
        redactSecrets("Cookie: session=abcdef1234567890; theme=dark"),
        "Cookie: <redacted>",
    );
    assert.equal(
        redactSecrets("Cookie: theme=dark; session=abcdef1234567890"),
        "Cookie: <redacted>",
    );
    // A JSON-encoded header stops at its closing quote.
    assert.equal(
        redactSecrets('{"Cookie":"theme=dark; session=abcdef1234567890"}'),
        '{"Cookie":<redacted>}',
    );
    assert.equal(
        redactSecrets('{"api_key":"secret-value-123","model":"x"}'),
        '{"api_key":<redacted>,"model":"x"}',
    );
    // Escaped quotes inside a quoted value must not leak the suffix.
    assert.equal(
        redactSecrets('{"password":"\\"hunter2"}'),
        '{"password":<redacted>}',
    );
    assert.equal(
        redactSecrets('{"password":"abc\\"def"}'),
        '{"password":<redacted>}',
    );
    // Short but valid credentials, and other authorization schemes.
    assert.equal(redactSecrets("Authorization: Basic YTpi"), "Authorization: Basic <redacted>");
    assert.equal(
        redactSecrets("Authorization: Token tok_abcdef123456"),
        "Authorization: Token <redacted>",
    );
    // Connection-string password aliases.
    assert.equal(
        redactSecrets("Server=db;UID=alice;PWD=hunter2"),
        "Server=db;UID=alice;PWD=<redacted>",
    );
    // The word "basic" in ordinary prose is not a credential.
    assert.equal(
        redactSecrets("The basic authentication flow failed."),
        "The basic authentication flow failed.",
    );
    assert.equal(
        redactSecrets("Review the basic principles before deployment."),
        "Review the basic principles before deployment.",
    );
    assert.equal(
        redactSecrets("-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"),
        "<redacted>",
    );
    // A connection string's password is already covered by the URL rule.
    assert.equal(
        redactSecrets("postgres://admin:hunter2@db.example.invalid/app"),
        "postgres://admin:<redacted>@db.example.invalid/app",
    );
    // Ordinary prose is untouched.
    assert.equal(redactSecrets("the cookie jar is on the counter"), "the cookie jar is on the counter");
});

test("PI_VOICE_DEBUG is honoured even when the config setting is off", () => {
    // extension.ts used to call setDebug(config.debug) on every load, which set the
    // source to "config" and overwrote the environment.
    delete process.env.PI_VOICE_DEBUG;
    assert.equal(debugFromEnv(), false);

    for (const value of ["1", "true", "yes", "on", " TRUE "]) {
        process.env.PI_VOICE_DEBUG = value;
        assert.equal(debugFromEnv(), true, `PI_VOICE_DEBUG=${value} enables debug`);
    }

    const viaEnv = debugFromEnv();
    setDebug(false || viaEnv, viaEnv ? "env" : "config");
    assert.deepEqual(debugState(), { enabled: true, source: "env" });
    delete process.env.PI_VOICE_DEBUG;
    setDebug(false);
});

console.log("completions");
const completionContext = {
    models: liveModelIds().map((id) => ({ id, label: capabilitiesFor(id).label })),
    voices: PREBUILT_VOICES,
    currentModel: "gemini-3.8-live",
    currentVoice: "Zephyr",
};

test("empty argument lists subcommands", () => {
    const names = completeVoiceArguments("", completionContext).map((item) => item.value);
    assert.ok(names.includes("model"));
    assert.ok(names.includes("always-on"));
});

test("partial subcommand completes to the full argument", () => {
    assert.equal(completeVoiceArguments("mod", completionContext)[0]?.value, "model");
});

test("nested model completion replaces the whole argument", () => {
    assert.equal(completeVoiceArguments("model gem", completionContext)[0]?.value, "model gemini-3.8-live");
});

test("current model is annotated", () => {
    const current = completeVoiceArguments("model ", completionContext)
        .find((item) => item.value === "model gemini-3.8-live");
    assert.equal(current?.description, "current");
});

test("enum values complete with the subcommand prefix", () => {
    assert.ok(completeVoiceArguments("always-on o", completionContext).some((item) => item.value === "always-on on"));
    assert.equal(completeVoiceArguments("autonomy st", completionContext)[0]?.value, "autonomy steer");
    const engines = completeVoiceArguments("wake-engine a", completionContext).map((item) => item.value);
    assert.ok(engines.includes("wake-engine asr"));
    assert.ok(!engines.includes("wake-engine webspeech"), "browser recognizer is gone");
    assert.deepEqual(
        completeVoiceArguments("compute ", completionContext),
        [],
        "the browser compute backend picker is gone",
    );
});

test("voice names complete", () => {
    assert.equal(completeVoiceArguments("voice-name ko", completionContext)[0]?.value, "voice-name Kore");
});

test("set completes JSON snippets", () => {
    const items = completeVoiceArguments("set ", completionContext);
    assert.ok(items.length > 0);
    assert.ok(items.every((item) => item.value.startsWith("set {")));
    assert.ok(completeVoiceArguments('set {"al', completionContext).some((item) => item.value === 'set {"alwaysOn":true}'));
});

test("fuzzy subsequence works", () => {
    assert.equal(completeVoiceArguments("won", completionContext)[0]?.value, "always-on");
});

test("unknown input yields no completions", () => {
    assert.deepEqual(completeVoiceArguments("nonsense xyz", completionContext), []);
});

console.log("keychain");
const keyDir = mkdtempSync(join(tmpdir(), "pi-voice-key-"));
const keyPath = join(keyDir, "auth.json");

test("reads the google api key from auth.json", () => {
    writeFileSync(keyPath, JSON.stringify({
        google: { type: "api_key", key: "AIzaTEST" },
        "google-gemini-cli": { type: "oauth", access: "x", refresh: "y", expires: 1 },
    }));
    const resolved = readKeyFromAuthJson(keyPath);
    assert.equal(resolved?.key, "AIzaTEST");
    assert.ok(resolved?.source.includes("auth.json"));
});

test("oauth-only credentials are ignored", () => {
    writeFileSync(keyPath, JSON.stringify({ "google-gemini-cli": { type: "oauth", access: "x" } }));
    assert.equal(readKeyFromAuthJson(keyPath), undefined);
});

test("the key source is explained even before voice starts", () => {
    // With voice off there is no controller to have resolved anything, and the old answer
    // was "not resolved" while a key sat in auth.json — the exact moment a user asks.
    const explainPath = join(keyDir, "explain.json");

    writeFileSync(explainPath, JSON.stringify({ google: { type: "api_key", key: "AIzaTEST" } }));

    const savedAuth = process.env.PI_VOICE_AUTH;

    process.env.PI_VOICE_AUTH = explainPath;

    try {
        assert.match(keySourceLabel("", undefined), /auth\.json \(google\)/);
        assert.equal(keySourceLabel("AIza-config", undefined), "config (pi-voice.json)");
        assert.equal(keySourceLabel("", "env GEMINI_API_KEY"), "env GEMINI_API_KEY", "a live resolution wins");
    } finally {
        if (savedAuth === undefined) {
            delete process.env.PI_VOICE_AUTH;
        } else {
            process.env.PI_VOICE_AUTH = savedAuth;
        }
    }

    writeFileSync(explainPath, JSON.stringify({}));
    process.env.PI_VOICE_AUTH = explainPath;

    const envNames = ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_GENAI_API_KEY"];
    const savedEnv = envNames.map((name) => [name, process.env[name]] as const);

    for (const name of envNames) {
        delete process.env[name];
    }

    try {
        assert.match(keySourceLabel("", undefined), /not resolved/);
    } finally {
        delete process.env.PI_VOICE_AUTH;

        for (const [name, value] of savedEnv) {
            if (value !== undefined) {
                process.env[name] = value;
            }
        }
    }
});

test("/voice status start line states all four combinations", () => {
    const base = DEFAULT_VOICE_CONFIG;

    assert.match(describeStart({ ...base, alwaysOn: false, connectOnWake: true }), /connects at startup/);
    assert.match(describeStart({ ...base, alwaysOn: false, connectOnWake: false }), /connects at startup/);
    assert.match(describeStart({ ...base, alwaysOn: true, connectOnWake: true }), /asleep/);
    assert.match(describeStart({ ...base, alwaysOn: true, connectOnWake: false }), /stays connected/);
});

test("a boolean verb rejects nonsense instead of silently meaning off", () => {
    // `value ? /^(on|true|yes|1)$/i.test(value) : !current` made every unrecognised word
    // false: `/voice always-on enabled` turned the wake word off.
    assert.equal(parseBool("on", false), true);
    assert.equal(parseBool("OFF", true), false);
    assert.equal(parseBool(undefined, true), false, "no argument toggles");
    assert.equal(parseBool(undefined, false), true);
    assert.equal(parseBool("enabled", false), undefined, "a word that is neither is rejected");
    assert.equal(parseBool("sure", true), undefined);
});

await asyncTest("explicit config key wins", async () => {
    writeFileSync(keyPath, JSON.stringify({ google: { type: "api_key", key: "AIzaAUTH" } }));
    const resolved = await resolveGeminiKey({ configKey: "cfg-key", authPath: keyPath });
    assert.equal(resolved?.key, "cfg-key");
    assert.equal(resolved?.source, "config");
});

await asyncTest("auth.json wins over env", async () => {
    const previous = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "env-key";

    try {
        writeFileSync(keyPath, JSON.stringify({ google: { type: "api_key", key: "AIzaAUTH" } }));
        assert.equal((await resolveGeminiKey({ authPath: keyPath }))?.key, "AIzaAUTH");

        const fromEnv = await resolveGeminiKey({ authPath: join(keyDir, "missing.json") });
        assert.equal(fromEnv?.key, "env-key");
        assert.ok(fromEnv?.source.includes("GEMINI_API_KEY"));
    } finally {
        if (previous === undefined) {
            delete process.env.GEMINI_API_KEY;
        } else {
            process.env.GEMINI_API_KEY = previous;
        }
    }
});

await asyncTest("registry is the last resort", async () => {
    const previous = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;

    try {
        const resolved = await resolveGeminiKey({
            authPath: join(keyDir, "missing.json"),
            registry: { getApiKeyForProvider: async (provider) => (provider === "google" ? "registry-key" : undefined) },
        });
        assert.equal(resolved?.key, "registry-key");
    } finally {
        if (previous !== undefined) {
            process.env.GEMINI_API_KEY = previous;
        }
    }
});

rmSync(keyDir, { recursive: true, force: true });

console.log("failure classification");

test("quota and config closes are fatal (no retry storm)", () => {
    assert.equal(isFatalClose(1011, "You exceeded your current quota, please check your plan and billing details."), true);
    assert.equal(isFatalClose(1007, "Thinking level must be specified for this model."), true);
    assert.equal(isFatalClose(1008, "You are not permitted to use this model"), true);
    assert.equal(isFatalClose(1011, "internal server error"), false);
    assert.equal(isFatalClose(1000, "rotation"), false);
    assert.equal(isFatalClose(undefined, ""), false);
});

test("the server's own \"Session closed\" is recoverable, not fatal", () => {
    // This exact close used to mark the session permanently broken: voice stayed
    // dead until Pi was restarted.
    assert.equal(isDormantClose(1008, "Session closed"), true);
    assert.equal(isDormantClose(1008, ""), true);
    assert.equal(isDormantClose(1008, "session expired"), true);
    assert.equal(isDormantClose(1008, "policy violation"), false);
    assert.equal(isDormantClose(1007, "Session closed"), false);

    assert.equal(isFatalClose(1008, "Session closed"), false, "no longer fatal");
    assert.equal(isFatalClose(1008, "You exceeded your current quota"), true, "quota stays fatal");
});

test("friendly message points at diagnose", () => {
    assert.ok(friendlyCloseError(1011, "You exceeded your current quota").includes("/voice diagnose"));
    assert.ok(friendlyCloseError(1007, "Thinking level must be specified").includes("setup"));
});

test("extended-thinking gets a thinking level by default", () => {
    const et = capabilitiesFor("gemini-3.8-live-extended-thinking");
    const setup = createSetupBuilder({
        config: DEFAULT_VOICE_CONFIG,
        capabilities: et,
        systemInstruction: "x",
        tools: [],
    })(undefined) as Record<string, any>;

    assert.equal(setup.generationConfig.thinkingConfig.thinkingLevel, "low");
});

test("flash live still omits thinking unless configured", () => {
    const flash = capabilitiesFor("gemini-3.1-flash-live-preview");
    const setup = createSetupBuilder({
        config: DEFAULT_VOICE_CONFIG,
        capabilities: flash,
        systemInstruction: "x",
        tools: [],
    })(undefined) as Record<string, any>;

    assert.equal(setup.generationConfig.thinkingConfig, undefined);
});

console.log("status bar");

test("level bar reflects mic energy", () => {
    assert.equal(levelBar([]), "");
    assert.equal(levelBar([0]).length, 1);
    assert.notEqual(levelBar([0.2]), levelBar([0.001]));
});

test("status text shows state, waveform and wake flag", () => {
    const live = voiceStatusText({ state: "live", levels: [0.05, 0.02], alwaysOn: true });
    assert.ok(live.startsWith("voice live "));
    assert.ok(live.includes("wake"));

    const error = voiceStatusText({ state: "error", levels: [], alwaysOn: false, error: "quota exceeded" });
    assert.ok(error.includes("quota"));
});

test("rejected resumption handle is recoverable, not fatal", () => {
    assert.equal(isStaleHandleClose(1008, "BidiGenerateContent session not found"), true);
    assert.equal(isStaleHandleClose(1007, "Request contains an invalid argument."), true);
    assert.equal(isStaleHandleClose(1008, "policy violation"), false);
    assert.equal(isStaleHandleClose(1000, "rotation"), false);
});

test("flash omits affective dialog (it rejects it)", () => {
    const flash = capabilitiesFor("gemini-3.1-flash-live-preview");
    const setup = createSetupBuilder({
        config: patchVoiceConfig(DEFAULT_VOICE_CONFIG, { model: flash.id }),
        capabilities: flash,
        systemInstruction: "x",
        tools: [],
    })(undefined) as Record<string, any>;

    assert.equal(setup.generationConfig.enableAffectiveDialog, undefined);
});

test("affective dialog is gated off (3.8 rejects audio when set)", () => {
    const forced = createSetupBuilder({
        config: patchVoiceConfig(DEFAULT_VOICE_CONFIG, { affectiveDialog: true }),
        capabilities: caps,
        systemInstruction: "x",
        tools: [],
    })(undefined) as Record<string, any>;

    assert.equal(forced.generationConfig.enableAffectiveDialog, undefined);
});

console.log("release");

test("package version matches the changelog", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
    const first = /^##\s+\[(\d+\.\d+\.\d+)\]/m.exec(changelog);

    assert.ok(first, "changelog has a versioned section");
    assert.equal(first?.[1], pkg.version);
});

console.log("native AEC");

test("NLMS cancels a delayed echo", () => {
    const rate = 16_000;
    const total = rate; // 1 second is enough to converge
    const delay = Math.round(rate * 0.04);
    const reference = new Float32Array(total);
    let seed = 123_456_789;
    const random = (): number => {
        seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;

        return (seed / 0xffff_ffff) * 2 - 1;
    };

    for (let i = 0; i < total; i++) {
        reference[i] = random() * 0.3;
    }

    const echo = new Float32Array(total);

    for (let i = delay; i < total; i++) {
        echo[i] = (reference[i - delay] as number) * 0.5;
    }

    const aec = new AcousticEchoCanceller({ delayMs: 40, taps: 1024 });
    const frame = 320;
    let input = 0;
    let output = 0;

    for (let start = 0; start + frame <= total; start += frame) {
        aec.pushReference(reference.subarray(start, start + frame));
        const mic = echo.subarray(start, start + frame);
        const cleaned = aec.process(mic);

        if (start > total / 2) {
            for (let i = 0; i < frame; i++) {
                input += (mic[i] as number) ** 2;
                output += (cleaned[i] as number) ** 2;
            }
        }
    }

    assert.ok(output < input * 0.25, `residual ${output.toFixed(4)} vs echo ${input.toFixed(4)}`);
});

test("AEC leaves the mic untouched when the reference is silent", () => {
    // Guards the divergence bug: adapting against a near-silent reference used a
    // meaningless normalisation and dragged the weights, distorting later turns.
    const aec = new AcousticEchoCanceller();
    const mic = new Float32Array(320);

    for (let i = 0; i < mic.length; i++) {
        mic[i] = Math.sin(i * 0.11) * 0.2;
    }

    let cleaned: Float32Array<ArrayBufferLike> = mic;

    for (let frame = 0; frame < 500; frame++) {
        aec.pushReference(new Float32Array(320));
        cleaned = aec.process(mic);
    }

    for (let i = 0; i < mic.length; i++) {
        assert.ok(
            Math.abs((cleaned[i] as number) - (mic[i] as number)) < 1e-6,
            `silent reference altered the mic at ${i}: ${cleaned[i]}`,
        );
    }
});

test("the keyword spotter resets its stream so the wake word works twice", () => {
    // The bug: nothing reset the stream after a keyword, so the matched audio stayed
    // in the recognizer and the wake word fired exactly once per process.
    let resets = 0;
    let ready = false;
    const stream = { acceptWaveform: () => {} };
    const spotter = {
        createStream: () => stream,
        isReady: () => {
            const was = ready;
            ready = false;

            return was;
        },
        decode: () => {},
        getResult: () => ({ keyword: "HEY PI" }),
        reset: () => {
            resets++;
        },
    };
    const fired: string[] = [];
    const kws = NativeKeywordSpotter.fromSpotter(spotter, stream, "cpu", (keyword) => fired.push(keyword));

    ready = true;
    kws.feed(new Float32Array(320));
    assert.deepEqual(fired, ["HEY PI"], "the first phrase fires");
    assert.equal(resets, 1, "the stream was reset after firing");

    // A second phrase must be heard too.
    ready = true;
    kws.feed(new Float32Array(320));
    assert.deepEqual(fired, ["HEY PI", "HEY PI"], "the second phrase fires as well");
    assert.equal(resets, 2, "and resets again");
});

test("the ASR spotter resets its segment so the wake word works twice", async () => {
    let resets = 0;
    let ready = false;
    const stream = { acceptWaveform: () => {} };
    const recognizer = {
        createStream: () => stream,
        isReady: () => {
            const was = ready;
            ready = false;

            return was;
        },
        decode: () => {},
        getResult: () => ({ text: "HEY PI" }),
        isEndpoint: () => false,
        reset: () => {
            resets++;
        },
    };
    const fired: string[] = [];
    const asr = NativeAsrWakeSpotter.fromRecognizer(recognizer, stream, ["hey pi"], "cpu");

    ready = true;
    asr.feed(new Float32Array(320), (keyword) => fired.push(keyword));
    assert.deepEqual(fired, ["HEY PI"], "the first phrase fires");
    assert.equal(resets, 1, "the recognizer was reset after firing");

    // Without the reset the segment stays open and #firedInSegment swallows this.
    // The engine also has a 1200 ms cooldown, so let that lapse first.
    await new Promise((resolve) => setTimeout(resolve, 1250));
    ready = true;
    asr.feed(new Float32Array(320), (keyword) => fired.push(keyword));
    assert.deepEqual(fired, ["HEY PI", "HEY PI"], "the second phrase fires as well");
    assert.equal(asr.failed, false, "the engine is still healthy");
});

test("a throwing wake callback still resets the engine", () => {
    // A dirty stream after a throwing callback is the "wake word works once" bug.
    let resets = 0;
    let ready = false;
    const stream = { acceptWaveform: () => {} };
    const spotter = {
        createStream: () => stream,
        isReady: () => {
            const was = ready;
            ready = false;

            return was;
        },
        decode: () => {},
        getResult: () => ({ keyword: "HEY PI" }),
        reset: () => {
            resets++;
        },
    };
    const kws = NativeKeywordSpotter.fromSpotter(spotter, stream, "cpu", () => {
        throw new Error("callback exploded");
    });

    ready = true;
    kws.feed(new Float32Array(320));

    assert.equal(resets, 1, "the stream was reset even though the callback threw");
});

test("an engine that cannot reset fails closed", () => {
    const stream = { acceptWaveform: () => {} };
    const spotter = {
        createStream: () => stream,
        isReady: () => false,
        decode: () => {},
        getResult: () => ({ keyword: "HEY PI" }),
    };
    const errors: string[] = [];
    const kws = NativeKeywordSpotter.fromSpotter(spotter, stream, "cpu", () => {}, (message) => errors.push(message));

    kws.reset();

    assert.equal(kws.failed, true, "the engine reports failure instead of going silently deaf");
    assert.ok(errors.length > 0, "and says why");
});

test("the AEC reference is released on the playback clock, not on queue time", () => {
    // The bug: play() pushed the whole chunk into the canceller immediately, so with
    // a backlog it subtracted audio the speaker had not emitted yet. A chunk queued
    // behind 500 ms of audio must not release a single sample until that time passes.
    const clock = new PlaybackReference();
    // One second of audio, queued behind half a second of already-playing audio.
    const chunk = new Float32Array(16_000).fill(0.5);
    const t0 = Date.now();

    clock.push(chunk, 500);

    assert.equal(clock.pendingSamples, 16_000, "the chunk is held");
    assert.equal(clock.advance(t0), undefined, "nothing is released before playback starts");

    const early = clock.advance(t0 + 100);

    assert.equal(early, undefined, "still held 100 ms into the 500 ms delay");

    // Generous bounds: the anchor is taken inside push(), so allow a little jitter.
    const released = clock.advance(t0 + 1000);

    assert.ok(released && released.length > 0, "released once the delay elapsed");
    assert.ok(released!.length <= 8_100, `released ${released!.length} samples, not the whole chunk`);
    assert.equal(
        clock.pendingSamples,
        16_000 - released!.length,
        "the released samples leave the queue",
    );

    const rest = clock.advance(t0 + 1200);

    assert.ok(rest!.length > 0, "the queue keeps draining in step");
    assert.equal(clock.pendingSamples, 16_000 - released!.length - rest!.length, "and shrinks");

    // Once drained, the next chunk anchors a new timeline instead of releasing
    // silence forever.
    while (clock.pendingSamples > 0) {
        clock.advance(Date.now() + 2000);
    }

    assert.equal(clock.pendingSamples, 0, "the queue drains completely");

    clock.push(new Float32Array(320), 0);
    assert.equal(clock.pendingSamples, 320, "a new chunk re-arms the clock");

    // Each chunk carries its OWN emission time: one queued behind audio that is
    // still pending must not inherit the previous chunk's clock.
    const second = new PlaybackReference();
    const first = new Float32Array(1_600).fill(0.25);
    const next = new Float32Array(1_600).fill(0.5);
    const t1 = Date.now();

    second.push(first, 0);
    second.push(next, 1_000);

    // Frame-locked: one call releases at most one 20 ms frame, never a wall-clock
    // catch-up, so a stalled process cannot misalign the ring for seconds.
    const firstRelease = second.advance(t1 + 400);

    assert.equal(firstRelease!.length, 320, "exactly one capture frame is released");
    assert.equal(second.pendingSamples, 2_880, "the rest is still pending");

    // The second chunk starts on ITS own clock (1000 ms after it was queued), not
    // 1000 ms after the first one.
    const later = second.advance(t1 + 1_100);

    assert.ok(later, "the second chunk has started");
    assert.ok(later!.length > 0, "and releases samples");

    clock.clear();
    assert.equal(clock.pendingSamples, 0, "clear drops everything");
    assert.equal(clock.advance(t0 + 100_000), undefined, "a cleared clock stays quiet");
});

test("24k playback resamples to 16k for the AEC reference", () => {
    assert.equal(resample24kTo16k(new Int16Array(2400)).length, 1600);
    assert.equal(floatToInt16(new Float32Array([0, 1, -1]))[1], 32767);
});

test("native AEC defaults to NLMS full duplex", () => {
    assert.equal(DEFAULT_VOICE_CONFIG.nativeAec, "nlms");
    assert.equal(DEFAULT_VOICE_CONFIG.bargeIn, true);
});

test("ffplay args never use ffmpeg-only options such as -ac", () => {
    for (const args of [playbackArgs(), playbackArgs(true)]) {
        assert.ok(!args.includes("-ac"), `unexpected -ac in ${args.join(" ")}`);
        assert.ok(!args.includes("-channels"), "unexpected -channels");
        assert.ok(args.includes("24000"), "playback must request 24 kHz");
        assert.ok(args.includes("s16le"), "playback must request raw s16le");
    }

    // The minimal set must drop optional AVOptions only.
    assert.ok(playbackArgs().includes("-fflags"), "full args keep latency options");
    assert.ok(!playbackArgs(true).includes("-fflags"), "minimal args drop latency options");
    assert.ok(playbackArgs(true).includes("-nodisp"));
});

// ---------------------------------------------------------------------------
// session continuity: on-disk lock and resumption state
// ---------------------------------------------------------------------------

console.log("\nlock + state files");

const continuityDir = mkdtempSync(join(tmpdir(), "pi-voice-state-"));
process.env.PI_AGENT_DIR = continuityDir;
process.env.PI_VOICE_STATE = join(continuityDir, "voice-state.json");

const workspace = join(continuityDir, "ws");

const { acquireLock, readLock, releaseLock } = await import("../lock.ts");
const { clearPersistedHandle, loadPersistedHandle, persistedSeq, savePersistedHandle } = await import("../persist.ts");

/**
 * The lock path a forged entry must be written to.
 *
 * This used to re-implement the hash with the raw cwd, duplicating production
 * logic. Once lockPath() started normalising the workspace key, the two
 * computations disagreed and the forged lock landed in a file the reader never
 * looked at. Delegate instead: the test is about ownership, not hashing.
 */
function lockFileFor(cwd: string): string {
    return lockPath(cwd);
}

test("the lock records this process and is released cleanly", () => {
    const first = acquireLock(workspace);
    assert.equal(first.ok, true);
    assert.equal(readLock(workspace)?.pid, process.pid);
    assert.ok(readLock(workspace)?.token, "the lock carries an ownership token");

    releaseLock(workspace);
    assert.equal(readLock(workspace), undefined);
});

test("a foreign lock is left alone, a stale one is taken over", () => {
    const foreign = { pid: process.pid + 1, cwd: workspace, startedAt: new Date().toISOString(), token: "someone-else" };
    writeFileSync(lockFileFor(workspace), JSON.stringify(foreign), "utf8");

    releaseLock(workspace);
    assert.equal(readLock(workspace)?.token, "someone-else", "release must not delete a lock we do not own");

    // PID reuse: an alive PID with an ancient start time must not block voice forever.
    const ancient = { pid: process.pid, cwd: workspace, startedAt: new Date(Date.now() - 86_400_000).toISOString(), token: "old" };
    writeFileSync(lockFileFor(workspace), JSON.stringify(ancient), "utf8");
    assert.equal(acquireLock(workspace).ok, true, "a day-old lock is taken over");
    releaseLock(workspace);
});

test("taking over a stale lock is atomic and leaves no claim behind", () => {
    // Two processes starting together used to both read the stale entry, both write
    // through one shared `.tmp`, and both be told they owned the workspace.
    const stale = { pid: process.pid, cwd: workspace, startedAt: new Date(Date.now() - 86_400_000).toISOString(), token: "old" };
    writeFileSync(lockFileFor(workspace), JSON.stringify(stale), "utf8");

    assert.equal(acquireLock(workspace).ok, true, "the stale lock is taken over");

    const taken = readLock(workspace);

    assert.ok(taken, "the lock exists after a takeover");
    assert.notEqual(taken.token, "old", "the lock now belongs to us");
    assert.equal(taken.pid, process.pid, "the takeover records our pid");
    // Read it again: the takeover must land in one write, not drift afterwards.
    assert.equal(readLock(workspace)?.token, taken.token, "the owner does not change after the takeover");
    assert.equal(
        existsSync(`${lockFileFor(workspace)}.claim`),
        false,
        "the takeover claim is removed",
    );

    // A claim held by another (living) process must block, not overwrite.
    releaseLock(workspace);
    writeFileSync(lockFileFor(workspace), JSON.stringify(stale), "utf8");
    writeFileSync(`${lockFileFor(workspace)}.claim`, "", "utf8");
    const blocked = acquireLock(workspace);

    assert.equal(blocked.ok, false, "a concurrent takeover is refused, not raced");
    assert.equal(
        (blocked as { reason?: string }).reason,
        "busy",
        "the refusal says why (busy, not a lock we silently overwrote)",
    );
    rmSync(`${lockFileFor(workspace)}.claim`, { force: true });
    releaseLock(workspace);
});

test("resumption handles never move backwards", () => {
    savePersistedHandle(workspace, { handle: "h-2", seq: 2, model: "m", voice: "v" });
    assert.equal(loadPersistedHandle(workspace)?.handle, "h-2");

    // A straggler write from a connection that has already been replaced.
    savePersistedHandle(workspace, { handle: "h-1", seq: 1, model: "m", voice: "v" });
    assert.equal(loadPersistedHandle(workspace)?.handle, "h-2", "older sequence must not win");

    savePersistedHandle(workspace, { handle: "h-3", seq: 3, model: "m", voice: "v" });
    assert.equal(loadPersistedHandle(workspace)?.handle, "h-3", "newer sequence wins even when written immediately");
    assert.equal(persistedSeq(workspace), 3);

    // Another workspace writing concurrently must not drop this entry.
    const other = join(continuityDir, "ws2");
    savePersistedHandle(other, { handle: "x-1", seq: 1, model: "m", voice: "v" });
    assert.equal(loadPersistedHandle(workspace)?.handle, "h-3");
    assert.equal(loadPersistedHandle(other)?.handle, "x-1");

    // Clearing one workspace must preserve sibling workspaces and honor the lock.
    clearPersistedHandle(workspace);
    assert.equal(loadPersistedHandle(workspace), undefined);
    assert.equal(loadPersistedHandle(other)?.handle, "x-1");
});

test("one folder spelled two ways shares its resumption handle", () => {
    // The lock was shared across spellings, but this check compared raw strings, so
    // the second spelling found the entry and then threw the handle away: the same
    // folder resumed in one window and started from scratch in the other.
    const real = join(workspace, "spelled");
    const alias = join(workspace, "spelled-alias");

    mkdirSync(real, { recursive: true });

    try {
        symlinkSync(real, alias, process.platform === "win32" ? "junction" : undefined);
    } catch {
        // Filesystem without link support; the Windows case flip still applies below.
    }

    const other = process.platform === "win32" ? real.toUpperCase() : alias;

    if (process.platform !== "win32" && !existsSync(alias)) {
        return;
    }

    savePersistedHandle(real, { handle: "spelled-1", seq: 1, model: "m", voice: "v" });
    assert.equal(loadPersistedHandle(other)?.handle, "spelled-1", "the other spelling resumes");

    // Clearing through the alias must clear the entry the real path reads.
    clearPersistedHandle(other);
    assert.equal(loadPersistedHandle(real), undefined, "clearing the alias clears the real entry");
});

test("a state write dropped on a contended lock says so", () => {
    // Ten attempts (~45ms) is not proof the lock is abandoned, so the update is
    // dropped. It used to drop in silence, which looked exactly like a handle that
    // was saved and then mysteriously went missing.
    const lock = `${process.env.PI_VOICE_STATE}.lock`;

    mkdirSync(dirname(lock), { recursive: true });
    writeFileSync(lock, "", "utf8");
    clearWarnings();

    try {
        savePersistedHandle(workspace, { handle: "held-out", seq: 99, model: "m", voice: "v" });
        assert.notEqual(loadPersistedHandle(workspace)?.handle, "held-out", "the write is dropped, not forced");
        assert.equal(
            recentWarnings().some((warning) => /could not lock/i.test(warning.text)),
            true,
            "the dropped write is reported instead of vanishing",
        );
    } finally {
        rmSync(lock, { force: true });
    }
});

// The "hash-named keyword file" check that lived here computed its own SHA-1 and
// never called writeKeywordsFile, so it asserted a property of Node's crypto rather
// than of this package. test/sherpa.ts covers the real function (digest-named,
// cached, rewritten when the phrase changes), so the duplicate is gone.


console.log("microphone probe");

const probe = (over: Record<string, unknown>) => ({
    device: "audio=Microphone Array",
    seconds: 3,
    samples: 48_000,
    peak: 0.3,
    rms: 0.05,
    voicedRatio: 0.5,
    ...over,
});

test("a silent device is named as such, not blamed on the wake phrase", () => {
    // The failure this guards: a muted mic left the status bar on "asleep" forever
    // and looked like a broken wake word.
    const verdict = micVerdict(probe({ peak: 0, rms: 0, voicedRatio: 0 }));

    assert.match(verdict, /DIGITAL SILENCE/i);
    assert.match(verdict, /Privacy/i);
});

test("a working mic reports signal instead of a warning", () => {
    const verdict = micVerdict(probe({}));

    assert.match(verdict, /signal present/i);
    assert.match(verdict, /50% of the window/);
});

test("quiet-but-present audio points at gain or sensitivity", () => {
    const verdict = micVerdict(probe({ peak: 0.004, rms: 0.001, voicedRatio: 0 }));

    assert.match(verdict, /very quiet/i);
    assert.match(verdict, /wakeSensitivity/);
});

test("a capture failure and an empty capture are different messages", () => {
    assert.match(micVerdict(probe({ error: "Device or resource busy" })), /could not capture: Device or resource busy/);
    assert.match(micVerdict(probe({ samples: 0, peak: 0, rms: 0 })), /no audio arrived/i);
});

test("the status bar keeps a flat waveform rather than a 'no mic signal' caption", () => {
    const text = voiceStatusText({ state: "asleep", levels: [], alwaysOn: true });

    assert.equal(text, "voice asleep ·wake");
    assert.doesNotMatch(text, /no mic signal/);
});

console.log("logging is quiet unless debug is on");

test("nothing reaches stderr with debug off, including warnings", () => {
    const captured: string[] = [];
    const original = console.error;

    console.error = (...args: unknown[]) => {
        captured.push(args.map(String).join(" "));
    };

    try {
        setDebug(false);
        clearWarnings();
        log("native", "native wake (sherpa cpu): level 0.0000 floor 0.0120 threshold 0.0197");
        warn("native", "ffplay: something");
        log("live", "socket closed");

        assert.deepEqual(captured, [], "no console output while debug is off");

        // ...but the warning is not lost: /voice status reads it back.
        const kept = recentWarnings(3);
        assert.equal(kept.length, 1);
        assert.match(kept[0]?.text ?? "", /ffplay/);

        setDebug(true);
        log("native", "visible");
        assert.equal(captured.length, 1, "debug on restores output");
    } finally {
        console.error = original;
        setDebug(false);
        clearWarnings();
    }
});

test("PI_VOICE_DEBUG=false / 0 / off do not enable logging", () => {
    // Boolean("false") === true was the bug that leaked log lines into the editor.
    // Call the real parser: the old form re-implemented the rule inline, so
    // reverting envDebug() to Boolean(...) still passed.
    for (const value of ["false", "0", "off", "no", "", " none "]) {
        process.env.PI_VOICE_DEBUG = value;

        assert.equal(debugFromEnv(), false, `PI_VOICE_DEBUG=${JSON.stringify(value)} must stay quiet`);
    }

    process.env.PI_VOICE_DEBUG = "1";
    assert.equal(debugFromEnv(), true, "explicit 1 still enables it");
    delete process.env.PI_VOICE_DEBUG;
});

console.log("wake phrase matching (ASR engine)");

test("real ASR output for 'hey pi' matches, ordinary speech does not", () => {
    // These are literal decoder outputs on real recordings of "hey pi".
    for (const heard of ["ITE HAYPE", "HAY PE", "HEY P", "HEYPI", "HEY PI", "HAYPI"]) {
        assert.equal(matchWakePhrase(heard, ["hey pi"]).matched, true, `should match: ${heard}`);
    }

    // The failure mode that matters more: waking on something else.
    for (const heard of ["THE PIE IS READY", "HEY BUD", "OKAY PI", "A PIE", "THE YELLOW LAMPS"]) {
        assert.equal(matchWakePhrase(heard, ["hey pi"]).matched, false, `should not match: ${heard}`);
    }
});

test("ordinary speech does not wake the ASR engine", () => {
    // "hey no" is the one that used to fire: two edits across the whole joined
    // string made the short word almost free.
    for (const heard of ["HEY NO", "HEY BUD", "HEY THERE", "THE PIE IS READY", "I SAID HI"]) {
        assert.equal(matchWakePhrase(heard, ["hey pi"]).matched, false, `should not match: ${heard}`);
    }
});

test("the phrase does not have to be at the start of the sentence", () => {
    const match = matchWakePhrase("um so hey pi can you check my messages", ["hey pi"]);

    assert.equal(match.matched, true);
    assert.equal(match.heard, "HEY PI");
});

test("every configured wake phrase is tried, not just the first", () => {
    assert.equal(matchWakePhrase("HI PI ARE YOU THERE", ["hey pi", "hi pi"]).matched, true);
    assert.equal(matchWakePhrase("OK PI", ["hey pi", "ok pi"]).matched, true);

    // Known limitation, documented in the module: a two-letter head word needs the
    // decoder to emit it as its own word. "ok pi" does not match "OKAY PI", because
    // the joined form only tolerates one edit per half and "AY" is two from "PI".
    assert.equal(matchWakePhrase("OKAY PI", ["ok pi"]).matched, false);
});

test("edit distance is a real distance", () => {
    assert.equal(editDistance("HEY", "HEY"), 0);
    assert.equal(editDistance("HEY", "HAY"), 1);
    assert.equal(editDistance("HAYPE", "HEYPI"), 2);
});

console.log("interruption");

test("a reply that cuts the model off asks for a human reaction, not a repeat", () => {
    const cut = agentReplyNotice("the build failed", true);

    assert.match(cut, /cut off mid-sentence/i);
    assert.match(cut, /\"oh\"/);
    assert.match(cut, /Do not repeat or finish/i);
    assert.match(cut, /the build failed/);
});

test("an ordinary reply is not framed as an interruption", () => {
    const plain = agentReplyNotice("the build failed");

    assert.doesNotMatch(plain, /cut off/i);
    assert.match(plain, /Say this back to the user/);
});

test("a corrupt config file is preserved instead of overwritten with defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-voice-config-"));
    const path = join(dir, "pi-voice.json");

    try {
        writeFileSync(path, "{ this is not json", "utf8");
        const loaded = loadVoiceConfig(path);

        assert.equal(loaded.model, DEFAULT_VOICE_CONFIG.model, "falls back to defaults");
        assert.ok(
            readdirSync(dir).some((entry) => entry.endsWith(".bak")),
            "the corrupt file was kept as a backup",
        );

        // Saving must not destroy the backup.
        saveVoiceConfig(loaded, path);
        assert.equal(readdirSync(dir).filter((entry) => entry.endsWith(".bak")).length, 1);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("an env credential reference is expanded, not sent literally", () => {
    process.env.PI_VOICE_TEST_KEY = "test-key-123";

    try {
        assert.equal(expandEnvRef("env:PI_VOICE_TEST_KEY"), "test-key-123");
        assert.equal(expandEnvRef("$PI_VOICE_TEST_KEY"), "test-key-123");
        assert.equal(expandEnvRef("${PI_VOICE_TEST_KEY}"), "test-key-123");
        assert.equal(expandEnvRef("  env:PI_VOICE_TEST_KEY  "), "test-key-123");
        // A literal key is untouched.
        assert.equal(expandEnvRef("AIzaSyA1234567890abcdefghijklmnop"), "AIzaSyA1234567890abcdefghijklmnop");
        // An unset reference resolves to nothing rather than the literal text.
        assert.equal(expandEnvRef("env:PI_VOICE_MISSING_KEY"), undefined);
        assert.equal(expandEnvRef(""), undefined);
    } finally {
        delete process.env.PI_VOICE_TEST_KEY;
    }
});

test("a hostile question payload is rejected without throwing", () => {
    const hostile = {
        get id() {
            throw new Error("boom");
        },
        questions: [],
    };

    assert.equal(parseQuestionRequest(hostile), undefined, "a throwing getter rejects the request");

    const badAllowOther = {
        id: "q1",
        questions: [{ id: "a", prompt: "Pick?", allowOther: "yes" }],
    };

    assert.equal(parseQuestionRequest(badAllowOther), undefined, "a non-boolean allowOther rejects the request");
});

test("a withdrawn prompt says why it went away", () => {
    assert.match(questionWithdrawnNotice("q1", "expired"), /did not answer in time/);
    assert.match(questionWithdrawnNotice("q1", "voice-stopped"), /voice session was stopped/);
    assert.match(questionWithdrawnNotice("q1", "reload"), /session was reloaded/);
    assert.match(questionWithdrawnNotice("q1"), /already answered on screen/);
});

test("only a real boolean allowOther is honoured", () => {
    // QUESTION-002: every value that was not literally false counted as true, so
    // a choices-only question silently accepted free text.
    const base = { id: "a", questions: [{ id: "q", prompt: "Pick one?", options: ["x", "y"] }] };

    assert.equal(parseQuestionRequest(base)?.questions[0]?.allowOther, true, "the default allows free text");

    for (const value of ["false", 0, null, 1, [], {}]) {
        assert.equal(
            parseQuestionRequest({ ...base, questions: [{ ...base.questions[0], allowOther: value }] }),
            undefined,
            `allowOther ${JSON.stringify(value)} must reject the request`,
        );
    }

    assert.equal(
        parseQuestionRequest({ ...base, questions: [{ ...base.questions[0], allowOther: true }] })?.questions[0]?.allowOther,
        true,
        "an explicit true is accepted",
    );
    assert.equal(
        parseQuestionRequest({ ...base, questions: [{ ...base.questions[0], allowOther: false }] })?.questions[0]?.allowOther,
        false,
        "an explicit false is accepted",
    );
});

test("a revoked accessor rejects the request instead of throwing", () => {
    // QUESTION-001: the throwing-getter case is covered above; a getter that
    // vanishes between reads is the other way a hostile payload escapes.
    const request = { id: "a", questions: [{ id: "q", prompt: "p" }] };

    Object.defineProperty(request, "questions", {
        get() {
            throw new Error("revoked");
        },
    });

    assert.equal(parseQuestionRequest(request), undefined, "a revoked accessor rejects the request");
});

test("an opaque question id survives redaction so answers still match", () => {
    // The model must echo the id back verbatim. A credential-shaped id used to be
    // rewritten by the whole-notice redaction, so a valid answer stopped matching.
    for (const id of ["token=abc", "sk-abc1234567890xyz", "q1", "toolu_01A2B3"]) {
        const notice = questionNotice({
            id,
            title: "Deploy?",
            questions: [{ id: "deploy", prompt: "Use the key or wait?", options: [{ value: "yes", label: "Yes" }] }],
        });

        assert.ok(notice.includes(id), `the id ${id} must survive in the notice`);
    }

    // The prose around it is still redacted.
    const notice = questionNotice({
        id: "req-4",
        title: "token GITHUB_TOKEN=abcdefghijkl",
        questions: [{ id: "deploy", prompt: "Use the key or wait?", options: [{ value: "sk-abc1234567890xyz", label: "Use it" }] }],
    });

    assert.doesNotMatch(notice, /abcdefghijkl/);
    assert.ok(notice.includes("id=req-4"), "the request id is intact");
});

test("a credential in Pi's reply never reaches the spoken notice", () => {
    // The notice is the last egress before Gemini and the speakers. The unit tests
    // for redactSecrets passed while this path still leaked, so assert end to end.
    const leaked = 'I ran the deploy with {"password":"hunter2"} and it failed.';

    assert.doesNotMatch(agentReplyNotice(leaked), /hunter2/);
    assert.doesNotMatch(agentReplyNotice(leaked, true), /hunter2/);
    assert.match(agentReplyNotice(leaked), /<redacted>/);

    // Redaction happens BEFORE the 1200-character slice, so a secret that straddles
    // the boundary is removed rather than half-shown.
    const straddling = `${"x".repeat(1190)}API_KEY=hunter2`;

    // The value is gone; the (non-secret) name may be clipped at the boundary.
    assert.doesNotMatch(agentReplyNotice(straddling), /hunter2/);

    // A cookie header anywhere in the reply is session material.
    assert.doesNotMatch(
        agentReplyNotice("Cookie: theme=dark; session=abcdef1234567890"),
        /abcdef1234567890/,
    );
});

rmSync(continuityDir, { recursive: true, force: true });

console.log("input gain");
test("the noise floor follows sustained noise instead of reading it as speech", () => {
    // AUDIO-011: the floor only adapted below the threshold, so a fan that
    // started above it kept every frame above threshold and fired a wake.
    const quiet = adaptNoiseFloor(0.012, 0.004);

    assert.ok(quiet < 0.012, "a quiet room lowers the floor");

    // A sustained loud room must raise the floor, not leave it pinned.
    let floor = 0.012;

    for (let i = 0; i < 200; i++) {
        floor = adaptNoiseFloor(floor, 0.05);
    }

    assert.ok(floor > 0.03, `the floor learned the noise (${floor})`);
    assert.ok(floor < 0.05, "and stayed below the noise itself");

    // Junk in must not poison the estimate.
    assert.ok(Number.isFinite(adaptNoiseFloor(Number.NaN, 0.01)), "a NaN floor falls back");
    assert.ok(Number.isFinite(adaptNoiseFloor(0.012, Number.NaN)), "a NaN level is ignored");
    assert.ok(adaptNoiseFloor(0.0001, 0.0001) >= 0.002, "the floor is bounded below");
});

test("an odd playback chunk carries its half sample into the next", () => {
    // AUDIO-015: the odd trailing byte was left as a zero and the next chunk began
    // on a new boundary, which clicked. The byte must complete the split sample.
    const first = scalePcm16Carry(new Uint8Array([0x00, 0x10, 0xAB]), 1, 0);

    assert.equal(first.out.length, 3, "the chunk keeps its odd byte");
    assert.equal(first.carry, 0xAB, "the odd byte is carried, not zeroed");

    // The next chunk starts with that byte, completing the sample the first chunk
    // could not: bytes AB 10 are little-endian 0x10AB, scaled by 2.
    const second = scalePcm16Carry(new Uint8Array([0x10, 0x00]), 2, first.carry);
    const view = new DataView(second.out.buffer, second.out.byteOffset, second.out.byteLength);

    assert.equal(view.getInt16(0, true), 0x10AB * 2, "the split sample is completed");
    assert.equal(second.carry, 0, "an even chunk leaves nothing behind");

    // Unity gain still carries the odd byte rather than dropping it.
    const passthrough = scalePcm16Carry(new Uint8Array([0x00, 0x10, 0xAB]), 1, 0);

    assert.equal(passthrough.carry, 0xAB, "unity gain still carries");
});

// AUDIO-006 (stop overtaking an in-flight start) needs a fake ffmpeg/ffplay pair on
// the test path so the device probe can be held open; a stop() on a never-started
// transport proves nothing. Tracked in review/roadmap/remaining.md under R2.

test("a takeover request cannot start while another claim is fresh", async () => {
    // LOCK-003: two processes that both saw "no pending request" each wrote one
    // and both reported success. The exclusive claim is what serialises them, so
    // assert the claim itself: a fresh one blocks, a stale one is broken.
    const { requestTakeover, clearTakeoverRequest, takeoverPath } = await import("../lock.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-voice-takeover-"));
    const claim = `${takeoverPath(dir)}.claim`;

    try {
        // The claim lives beside the lock, in the agent directory.
        mkdirSync(dirname(claim), { recursive: true });
        writeFileSync(claim, "", "utf8");
        assert.equal(requestTakeover(dir), false, "a fresh claim blocks the request");

        // Age the claim past its TTL: a crashed requester must not wedge voice.
        const old = new Date(Date.now() - 60 * 60_000);

        utimesSync(claim, old, old);
        assert.equal(requestTakeover(dir), true, "a stale claim is broken");
    } finally {
        clearTakeoverRequest(dir);
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a corrupt state file is backed up and the next write succeeds", async () => {
    // STATE-003: a corrupt file used to look empty and was then replaced,
    // destroying every workspace's handle with no diagnostic.
    const { savePersistedHandle, loadPersistedHandle } = await import("../persist.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-voice-state-"));
    const file = join(dir, "state.json");

    process.env.PI_VOICE_STATE = file;

    try {
        writeFileSync(file, "{ not json", "utf8");
        savePersistedHandle("/tmp/a", { handle: "h-1", seq: 1 });

        const backup = readdirSync(dir).find((entry) => entry.endsWith(".bak"));
        assert.ok(backup, "the corrupt file was kept");
        assert.equal(loadPersistedHandle("/tmp/a")?.handle, "h-1", "the new handle was written");
    } finally {
        delete process.env.PI_VOICE_STATE;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("two workspaces keep their handles across interleaved writes", async () => {
    // STATE-001: the read-modify-write was guarded only by a re-read, so two
    // processes could still lose each other's entry.
    const { savePersistedHandle, loadPersistedHandle } = await import("../persist.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-voice-state-two-"));

    process.env.PI_VOICE_STATE = join(dir, "state.json");

    try {
        savePersistedHandle("/work/a", { handle: "h-a", seq: 1 });
        savePersistedHandle("/work/b", { handle: "h-b", seq: 1 });

        assert.equal(loadPersistedHandle("/work/a")?.handle, "h-a", "the first workspace survived");
        assert.equal(loadPersistedHandle("/work/b")?.handle, "h-b", "the second was written");

        // A later write for one workspace must not disturb the other.
        savePersistedHandle("/work/a", { handle: "h-a2", seq: 2 });

        assert.equal(loadPersistedHandle("/work/a")?.handle, "h-a2");
        assert.equal(loadPersistedHandle("/work/b")?.handle, "h-b");
    } finally {
        delete process.env.PI_VOICE_STATE;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("the shared state file is written with owner-only permissions", async () => {
    // STATE-002: it holds resumption handles, which are bearer-equivalent.
    const { savePersistedHandle } = await import("../persist.ts");
    const dir = mkdtempSync(join(tmpdir(), "pi-voice-state-mode-"));
    const file = join(dir, "state.json");

    process.env.PI_VOICE_STATE = file;

    try {
        savePersistedHandle("/tmp/b", { handle: "h-2", seq: 1 });

        if (process.platform !== "win32") {
            assert.equal(statSync(file).mode & 0o777, 0o600, "the file is 0600");
        }
    } finally {
        delete process.env.PI_VOICE_STATE;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a plaintext non-loopback Live URL is refused", () => {
    // SEC-003: the override appended the real API key with no trust boundary.
    process.env.PI_VOICE_LIVE_URL = "ws://evil.example.com/live";

    try {
        assert.throws(() => liveSocketUrl("k"), /wss:\/\/ for a non-loopback host/);

        // Loopback is allowed (that is how the test harness works).
        process.env.PI_VOICE_LIVE_URL = "ws://127.0.0.1:8080/live";
        assert.match(liveSocketUrl("k"), /key=k/);
    } finally {
        delete process.env.PI_VOICE_LIVE_URL;
    }
});

test("a binary frame is recognised as binary, not as an unsupported format", async () => {
    // LIVE-006 regression: the Live API sends its JSON *inside* binary frames, so a
    // binary frame must be decoded, never rejected. Only a binary frame that does
    // not decode to JSON (the server selecting protobuf) is a wire mismatch, and
    // that decision is made in #handleData after parseServerMessage fails.
    const { isBinaryFrame, SUPPORTED_WIRE_FORMAT } = await import("../live/protocol.ts");

    assert.equal(SUPPORTED_WIRE_FORMAT, "json");
    assert.equal(isBinaryFrame(new Uint8Array([1, 2, 3]).buffer), true);
    assert.equal(isBinaryFrame(new Uint8Array([0])), true);
    assert.equal(isBinaryFrame(Buffer.from('{"setupComplete":{}}', "utf8")), true);
    assert.equal(isBinaryFrame(new Uint8Array([])), false);
    assert.equal(isBinaryFrame("plain text"), false);
    assert.equal(isBinaryFrame(undefined), false);
});

test("two model installs never share a staging directory", async () => {
    // AUDIO-012: staging was keyed by pid alone, so /voice sherpa and /voice asr
    // in one process collided and each deleted the other's partial extract.
    const { stagingPath } = await import("../sherpa.ts");
    const a = stagingPath("/models/kws");
    const b = stagingPath("/models/asr");

    assert.notEqual(a, b, "different targets get different staging paths");
    assert.ok(a.includes(".staging-"), "the staging directory is hidden");
    // Compare the parent of the staging path with the parent of the target, so
    // this holds on both POSIX and Windows separators.
    assert.equal(dirname(a), dirname(stagingPath("/models/other")), "staging sits beside its own target");
});

test("the Windows input cache is keyed by ffmpeg and can be invalidated", async () => {
    // AUDIO-014: the cache had no invalidation, so a removed device was reused
    // until the user deleted the file by hand.
    const { inputCachePath, invalidateDefaultInput } = await import("../audio/native.ts");

    assert.notEqual(inputCachePath("ffmpeg"), inputCachePath("/opt/ffmpeg/bin/ffmpeg"), "keyed by ffmpeg");

    if (process.platform !== "win32") {
        // Invalidation is a Windows-only concern; elsewhere it is a no-op.
        assert.equal(invalidateDefaultInput(), undefined);

        return;
    }

    const path = inputCachePath("ffmpeg");

    try {
        writeFileSync(path, "audio=old", "utf8");
        invalidateDefaultInput();
        assert.equal(existsSync(path), false, "the cached device was dropped");
    } finally {
        rmSync(path, { force: true });
    }
});

test("the project workspace is consulted before the shell cwd for sherpa", async () => {
    // AUDIO-007: resolution used process.cwd() only, so a documented project-local
    // install was still reported missing.
    const { resolutionRefs } = await import("../sherpa.ts");
    const workspace = join("/work", "project");
    const refs = resolutionRefs(workspace);
    const mine = refs.filter((ref) => ref.startsWith(workspace));

    // The workspace and its node_modules are both searched, not just the shell cwd.
    assert.ok(mine.some((ref) => ref.endsWith("package.json")), `the workspace is searched: ${refs.join(", ")}`);
    assert.ok(
        mine.some((ref) => ref.includes("node_modules")),
        "and so is the workspace's own node_modules",
    );
});

test("auto falls back to the keyword spotter when the ASR cannot start", () => {
    // AUDIO-008: `auto` skipped KWS whenever the ASR model existed, even if the
    // recognizer could not start, and a later failure did not re-arm it.
    assert.equal(wantsAsrEngine("auto", true), true, "auto tries ASR when its model is there");
    assert.equal(wantsAsrEngine("auto", false), false, "and not when it is missing");
    assert.equal(wantsAsrEngine("asr", false), true, "an explicit asr is always tried");
    assert.equal(wantsAsrEngine("energy", true), false, "energy never uses a recognizer");

    assert.equal(wantsKwsEngine("auto", false), true, "auto falls back to KWS when ASR did not start");
    assert.equal(wantsKwsEngine("auto", true), false, "and not when it did");
    assert.equal(wantsKwsEngine("asr", false), false, "an explicit asr does not fall back");
    assert.equal(wantsKwsEngine("energy", false), false, "energy never uses the spotter");
});

test("a critical outbox payload is never dropped for a notice", async () => {
    // LIVE-009: overflow dropped the oldest entry, which could be a tool result.
    const { isCriticalPayload } = await import("../live/session.ts");

    assert.equal(isCriticalPayload(JSON.stringify({ toolResponse: {} })), true, "a tool result is critical");
    assert.equal(isCriticalPayload("voice_approve"), true, "an approval is critical");
    assert.equal(isCriticalPayload("[Pi replied] hello"), false, "a notice is not");
});

test("an empty numeric TUI field keeps the current value", async () => {
    // LIFE-011: Number("") is 0, which the validators clamp to the minimum, so
    // clearing a field to retype persisted the most extreme legal value.
    const { applyChange } = await import("../features/settings.ts");
    const patches: unknown[] = [];
    const runtime = {
        getConfig: () => patchVoiceConfig(DEFAULT_VOICE_CONFIG, { idleSleepMs: 45_000 }),
        patch: (patch: unknown) => {
            patches.push(patch);

            return DEFAULT_VOICE_CONFIG;
        },
    } as never;

    applyChange(runtime, "idleSleepMs", "");
    assert.deepEqual(patches, [], "an empty field changes nothing");

    applyChange(runtime, "idleSleepMs", "1000");
    assert.deepEqual(patches, [{ idleSleepMs: 1000 }], "a real value is applied");
});

// LIFE-009 (config sink re-pointed on reload) needs the controller harness; it is
// covered in test/lifecycle.ts, which has makePi/makeCtx/SilentAudio.

test("the ffplay respawn ladder retries then reports", () => {
    // AUDIO-009: respawn was gated on the player having lived for a second, so an
    // immediate death (missing binary, rejected option) left no player at all.
    const first = playerRespawn(0, 5);

    assert.ok(!first.error, "the first retry is allowed");
    assert.equal(first.attempt, 1);
    assert.equal(first.delayMs, 300, "and prompt");

    const second = playerRespawn(1, 5);

    assert.ok(!second.error);
    assert.equal(second.delayMs, 600, "the ladder backs off");

    const last = playerRespawn(4, 5);

    assert.ok(!last.error, "the fifth attempt is still allowed");
    assert.equal(playerRespawn(5, 5).error, true, "then it reports instead of looping");
});

test("a barge-in holds the first frames and sends them with the cut", () => {
    // AUDIO-010: the 60 ms gate returned before onMic, so the model was cut off
    // but never heard the first syllable of the interruption.
    const gate = new BargeInGate();
    const loud = new Float32Array(320).fill(0.5);
    const quiet = new Float32Array(320).fill(0.001);

    assert.equal(gate.push(loud, 0.5, 0.05), undefined, "the first frame is held");
    assert.equal(gate.heldCount, 1);
    assert.equal(gate.push(loud, 0.5, 0.05), undefined, "the second is held");
    assert.equal(gate.heldCount, 2);

    const fired = gate.push(loud, 0.5, 0.05);

    // The third frame fires; the gate returns the two it was holding. The caller
    // sends the firing frame itself, so the model hears all three.
    assert.equal(fired?.length, 2, "the two held frames are returned");
    assert.equal(gate.heldCount, 0, "and the hold is released");

    // A quiet frame resets the partial count.
    gate.push(loud, 0.5, 0.05);
    gate.push(quiet, 0.001, 0.05);

    assert.equal(gate.heldCount, 0, "quiet frames are not held");
    assert.equal(gate.push(loud, 0.5, 0.05), undefined, "and the count starts over");
});

// The Windows input-cache TTL is covered hermetically in test/fakebin.ts, which
// uses a bogus ffmpeg path instead of the host's real binary and devices.

test("the package resolves both extensionless and .ts deep imports", () => {
    // The exports map must not break the extensionless form: Pi and several
    // callers import "@jeryjs/pi-voice/controller", and a map with only "." or
    // only "./*.ts" makes tsc answer TS2307.
    const extensionless = import.meta.resolve("@jeryjs/pi-voice/controller");
    const explicit = import.meta.resolve("@jeryjs/pi-voice/controller.ts");
    const root = import.meta.resolve("@jeryjs/pi-voice");

    assert.ok(extensionless.endsWith("controller.ts"), `extensionless resolved to ${extensionless}`);
    assert.ok(explicit.endsWith("controller.ts"), `explicit resolved to ${explicit}`);
    assert.ok(root.endsWith("index.ts"), `root resolved to ${root}`);
});

test("one folder spelled two ways maps to one lock", () => {
    // P1-1: the raw cwd was hashed, so y:\\x and Y:\\x (or a symlink on POSIX)
    // produced two locks - two always-on sessions, two mics, two billing sockets.
    const dir = mkdtempSync(join(tmpdir(), "pi-voice-wskey-"));

    try {
        if (process.platform === "win32") {
            const other = dir === dir.toUpperCase() ? dir.toLowerCase() : dir.toUpperCase();

            assert.equal(workspaceKey(other), workspaceKey(dir), "casing does not change the key");
            assert.equal(lockPath(other), lockPath(dir), "casing does not change the lock");
        } else {
            const link = `${dir}-link`;

            symlinkSync(dir, link);

            try {
                assert.equal(lockPath(link), lockPath(dir), "a symlink does not change the lock");
            } finally {
                rmSync(link, { force: true });
            }
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("inputGain 0 mutes the microphone instead of meaning 'unset'", () => {
    const samples = new Int16Array([16_384, -16_384, 0, 4_096]);

    // 0 used to fall through to unity gain (`gain > 0 ? gain : 1`), so a muted mic
    // still fed the model and still woke the wake-word engine.
    assert.deepEqual([...gainToFloat(samples, 0)].map((value) => Math.abs(value)), [0, 0, 0, 0]);
    assert.equal(gainToFloat(samples, 1)[0], 0.5);
    assert.equal(gainToFloat(samples, 2)[0], 1, "gain above unity clips instead of wrapping");
    assert.equal(gainToFloat(samples, 1)[1], -0.5);
    assert.equal(gainToFloat(samples, Number.NaN)[0], 0.5, "a broken value falls back to unity");
});

console.log("voice questions (the voice:question protocol)");

test("a malformed protocol payload is rejected instead of half-applied", () => {
    // Everything on pi.events comes from another extension: a bad payload must be
    // ignored, and spoken text is capped so one request cannot flood a turn.
    assert.equal(parseQuestionRequest(undefined), undefined);
    assert.equal(parseQuestionRequest({ questions: [{ prompt: "x" }] }), undefined, "no id");
    assert.equal(parseQuestionRequest({ id: "a" }), undefined, "no questions");
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ label: "no prompt" }] }), undefined);

    const request = parseQuestionRequest({
        id: "req-1",
        toolCallId: "tc-9",
        title: "Pi needs an answer",
        questions: [
            { id: "c1", prompt: "Which database?", options: ["Postgres", { value: "sqlite", label: "SQLite", description: "a file" }] },
            { prompt: "Anything else?" },
        ],
    });

    assert.equal(request?.id, "req-1");
    assert.equal(request?.toolCallId, "tc-9");
    assert.equal(request?.questions.length, 2);
    assert.equal(request?.questions[0]?.options?.[0]?.value, "Postgres", "a bare string option works");
    assert.equal(request?.questions[0]?.allowOther, true, "free text allowed unless refused");
    assert.equal(request?.questions[1]?.id, "q2", "a missing question id gets a stable one");
    assert.equal(request?.questions[1]?.options, undefined, "no options means free-form");
    // A choices-only question with nothing to choose can never be answered: it is
    // rejected outright rather than accepted and then unresolvable.
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "x", allowOther: false }] }), undefined);
    assert.equal(
        parseQuestionRequest({ id: "a", questions: [{ prompt: "x", options: ["A"], allowOther: false }] })?.questions[0]?.allowOther,
        false,
        "a choices-only question with options parses",
    );
});

test("options match by value, label, number or a single mention", () => {
    const options = [
        { value: "postgres", label: "Postgres" },
        { value: "sqlite", label: "SQLite" },
        { value: "mysql", label: "MySQL" },
    ];

    assert.equal(matchOption("postgres", options)?.value, "postgres");
    assert.equal(matchOption("Postgres", options)?.value, "postgres");
    assert.equal(matchOption("2", options)?.value, "sqlite");
    assert.equal(matchOption("option 3", options)?.value, "mysql");
    assert.equal(matchOption("use postgres please", options)?.value, "postgres");
    assert.equal(matchOption("sqlite, I think", options)?.value, "sqlite");
    assert.equal(matchOption("9", options), undefined, "out of range");
    assert.equal(matchOption("the second one", options)?.value, "sqlite", "spoken ordinals work");
    assert.equal(matchOption("number two", options)?.value, "sqlite");
    assert.equal(matchOption("whatever you think", options), undefined, "nothing to guess from");
    assert.equal(matchOption("postgres or sqlite", options), undefined, "ambiguous: leave it to the model");
    assert.equal(matchOption("sql or sqlite", options)?.value, "sqlite", "a single mention still resolves when the other word is not an option");
});

test("a spoken answer is resolved into the provider's own terms", () => {
    const request = parseQuestionRequest({
        id: "req-2",
        questions: [
            {
                id: "db",
                prompt: "Which database?",
                options: [{ value: "postgres", label: "Postgres" }, { value: "sqlite", label: "SQLite" }],
            },
            { id: "note", prompt: "Anything to add?" },
        ],
    })!;

    // Single-question shorthand: no questionId needed when there is only one.
    const solo = resolveAnswers([{ id: "only", prompt: "Pick", options: [{ value: "a", label: "A" }] }], [{ value: "a" }]);

    assert.equal(solo.answers[0]?.option?.value, "a");

    const spoken = resolveAnswers(request.questions, [
        { questionId: "db", value: "the second one" },
        { questionId: "note", text: "ship it Friday" },
    ]);

    assert.equal(spoken.answers.length, 2);
    assert.equal(spoken.answers[0]?.option?.value, "sqlite", "'the second one' is the second option");
    assert.equal(spoken.answers[1]?.questionId, "note");
    assert.equal(spoken.answers[1]?.text, "ship it Friday");
    assert.equal(spoken.answers[1]?.said, "ship it Friday");

    // Free text is allowed on an open question, so an unmatched utterance stays text and
    // is never presented to the provider as if the user had picked an option.
    const freeform = resolveAnswers(request.questions, [{ questionId: "db", value: "maybe later" }]);

    assert.equal(freeform.answers[0]?.option, undefined);
    assert.equal(freeform.answers[0]?.text, "maybe later");
    assert.deepEqual(freeform.unknown, []);

    const chosen = resolveAnswers(request.questions, [{ questionId: "db", value: "sqlite" }]);

    assert.equal(chosen.answers[0]?.option?.label, "SQLite");
    assert.equal(chosen.answers[0]?.text, undefined, "an option never becomes free text");

    // Choices-only question: an unmatched utterance must not be smuggled through as text.
    const closed = resolveAnswers(
        [{ id: "c", prompt: "Pick", options: [{ value: "a", label: "A" }], allowOther: false }],
        [{ value: "maybe later" }],
    );

    assert.deepEqual(closed.answers, []);
    assert.equal(closed.unknown.length, 1);

    // Unknown question id with several questions: ignored, and reported.
    const stray = resolveAnswers(request.questions, [{ questionId: "nope", value: "x" }]);

    assert.deepEqual(stray.answers, []);
    assert.deepEqual(stray.unknown, ["nope"]);

    // One answer per question, even if the model repeats itself.
    const twice = resolveAnswers(request.questions, [
        { questionId: "db", value: "postgres" },
        { questionId: "db", value: "sqlite" },
    ]);

    assert.equal(twice.answers.length, 1);
    assert.equal(twice.answers[0]?.option?.value, "postgres");
});

test("the notice carries ids, options and the exact call to make", () => {
    const request = parseQuestionRequest({
        id: "req-3",
        title: "Pi needs an answer",
        questions: [
            { id: "db", label: "Scope", prompt: "Which database?", options: [{ value: "postgres", label: "Postgres", description: "relational" }] },
        ],
    })!;
    const notice = questionNotice(request);

    assert.match(notice, /id=req-3/);
    assert.match(notice, /questionId=db/);
    assert.match(notice, /Which database\?/);
    assert.match(notice, /value="postgres"/);
    assert.match(notice, /voice_answer/);
    assert.match(notice, /"id": "req-3"/);
    assert.match(notice, /text/);

    const freeform = questionNotice(parseQuestionRequest({ id: "r", questions: [{ id: "q", prompt: "Name?" }] })!);

    assert.match(freeform, /no fixed options/);

    const closed = questionNotice(
        parseQuestionRequest({ id: "r", questions: [{ id: "q", prompt: "Pick", options: ["A"], allowOther: false }] })!,
    );

    assert.match(closed, /no free text/);
});

test("a questionnaire-shaped tool gets a read-only notice, not a fake answer path", () => {
    // The fallback for tools that never adopted the protocol: say where the question
    // is, and say clearly that voice cannot answer it.
    assert.deepEqual(
        questionsFromArgs({ questions: [{ prompt: "Which db?", options: [{ value: "a", label: "A" }, "B"] }] }),
        ['Which db? (options: A, B)'],
    );

    assert.equal(questionsFromArgs({ questions: [] }), undefined);
    assert.equal(questionsFromArgs({ command: "ls" }), undefined, "a shell command is not a questionnaire");
    assert.equal(questionsFromArgs("text"), undefined);
    assert.equal(questionsFromArgs({ questions: [{ options: ["A"] }] }), undefined, "no prompt, no guess");

    // An option the strict parser rejects must not throw out of the read-only notice, and
    // must not hide the good options beside it. This scan is display-only, so a label-only
    // entry is still shown; a null or numeric entry is skipped.
    assert.deepEqual(
        questionsFromArgs({
            questions: [{
                prompt: "Which db?",
                options: [{ value: "a", label: "A" }, null, 42, { label: "C" }, "  padded  ", "B"],
            }],
        }),
        ["Which db? (options: A, C, padded, B)"],
        "an unusable option does not hide the labels beside it",
    );
    assert.deepEqual(
        questionsFromArgs({ questions: [{ prompt: "Which db?", options: [{ label: "SQLite" }, "  padded  "] }] }),
        ["Which db? (options: SQLite, padded)"],
        "a label-only or padded option does not break the fallback notice",
    );

    // A hostile entry (a throwing accessor, a revoked proxy) must not escape the
    // tool_execution_start handler either: it is skipped and later labels survive.
    const hostile: Record<string, unknown> = {};

    Object.defineProperty(hostile, "label", { get() { throw new Error("label getter"); } });

    assert.deepEqual(
        questionsFromArgs({ questions: [{ prompt: "Which db?", options: [hostile, "Good"] }] }),
        ["Which db? (options: Good)"],
        "a throwing option accessor is skipped, not propagated",
    );

    const hostileQuestion: Record<string, unknown> = {};

    Object.defineProperty(hostileQuestion, "prompt", { get() { throw new Error("prompt getter"); } });

    assert.deepEqual(
        questionsFromArgs({ questions: [hostileQuestion, { prompt: "Second?" }] }),
        ["Second?"],
        "a throwing question accessor is skipped, not propagated",
    );

    const notice = waitingForInputNotice("ask_user_questions", ["Which db? (options: A, B)"]);

    assert.match(notice, /ask_user_questions/);
    assert.match(notice, /Which db\?/);
    assert.match(notice, /cannot pass an answer back/);
    assert.match(questionWithdrawnNotice("req-3"), /req-3/);
});

test("a request that cannot be represented in full is rejected whole", () => {
    // Silently keeping six of seven questions let voice report the prompt complete
    // while the provider still waited on the seventh.
    assert.equal(
        parseQuestionRequest({ id: "a", questions: Array.from({ length: 7 }, (_, i) => ({ id: `q${i}`, prompt: "p" })) }),
        undefined,
        "too many questions",
    );
    assert.equal(
        parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: Array.from({ length: 13 }, (_, i) => `o${i}`) }] }),
        undefined,
        "too many options",
    );
    assert.equal(
        parseQuestionRequest({ id: "a", questions: [{ id: "x", prompt: "p" }, { id: "x", prompt: "q" }] }),
        undefined,
        "duplicate question ids",
    );
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: [1] }] }), undefined, "a number is not an option");
    assert.equal(parseQuestionRequest({ id: "a", questions: [] }), undefined, "an empty prompt is not a prompt");
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: "x" }] }), undefined, "options must be a list");
    assert.equal(
        parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: [{}, "A"] }] }),
        undefined,
        "one unusable option rejects the request rather than being dropped",
    );

    // Identity fields are compared exactly by the provider: a value pi-voice trimmed,
    // truncated or derived would be answered under a different spelling and dropped.
    assert.equal(parseQuestionRequest({ id: " padded ", questions: [{ prompt: "p" }] }), undefined, "a request id that would be rewritten");
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ id: " q ", prompt: "p" }] }), undefined, "a question id that would be rewritten");
    // An explicit null id is a supplied identity pi-voice cannot honour: it is rejected,
    // never replaced with a positional q1 the provider would not recognise.
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ id: null, prompt: "p" }] }), undefined, "a null question id");
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "p" }] })?.questions[0]?.id, "q1", "an omitted question id still gets one");
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: [{ value: " x ", label: "X" }] }] }), undefined, "an option value that would be trimmed");
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: ["  padded  "] }] }), undefined, "a bare option string that would be trimmed");
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: ["x".repeat(121)] }] }), undefined, "a bare option string that would be truncated");
    // A value invented from the label is one the provider's own value-less option can
    // never match, so a label-only option rejects the request instead.
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: [{ label: "SQLite" }] }] }), undefined, "a label-only option");
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: [{ value: null, label: "SQLite" }] }] }), undefined, "a null option value");
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: [{ value: "", label: "X" }] }] }), undefined, "an empty option value");
    assert.equal(parseQuestionRequest({ id: "a", questions: [{ prompt: "p", options: [{ value: "x".repeat(121), label: "X" }] }] }), undefined, "an over-long option value");
    assert.equal(parseQuestionRequest({ id: "x".repeat(121), questions: [{ prompt: "p" }] }), undefined, "an over-long request id");
});

test("an answer carries the offered option, not the utterance", () => {
    // The provider matches on the value it sent (the questionnaire compares with `===`),
    // so the round trip has to return its own option rather than the transcribed words.
    const request = parseQuestionRequest({
        id: "req-9",
        questions: [{
            id: "db",
            prompt: "Which database?",
            options: [{ value: "postgres", label: "Postgres" }, { value: "sqlite", label: "SQLite" }],
        }],
    })!;
    const { answers } = resolveAnswers(request.questions, [{ questionId: "db", value: "2" }]);

    assert.deepEqual(answers[0]?.option, { value: "sqlite", label: "SQLite" });
    assert.equal(answers[0]?.option?.value, request.questions[0]?.options?.[1]?.value, "exactly the value the provider sent");
});

test("matching is word-based, refuses ambiguity, and survives other scripts", () => {
    const pets = [{ value: "cat", label: "Cat" }, { value: "dog", label: "Dog" }];

    // Substring matching picked "cat" out of "concatenate" and answered a choice the
    // user never made.
    assert.equal(matchOption("please concatenate the file", pets), undefined, "a word, not a substring");
    assert.equal(matchOption("cat", pets)?.value, "cat", "the word itself still matches");

    const twins = [{ value: "del-a", label: "Delete" }, { value: "del-b", label: "Delete" }];

    assert.equal(matchOption("delete", twins), undefined, "two options with the same wording is ambiguous");

    assert.equal(matchOption("数据库", [{ value: "cjk", label: "数据库" }])?.value, "cjk", "non-Latin options match");

    const many = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]
        .map((value) => ({ value, label: value }));

    assert.equal(matchOption("the second choice", many)?.value, "two", "'the second choice'");
    assert.equal(matchOption("the twelfth one", many)?.value, "twelve", "eleven and twelve");

    // The options here are *not* named "one", so the exact pass cannot mask the bug: a
    // filler rule that dropped "one" made the commonest spoken choice unanswerable.
    const alpha = [{ value: "alpha", label: "Alpha" }, { value: "beta", label: "Beta" }];

    assert.equal(matchOption("one", alpha)?.value, "alpha", "'one' alone is the number");
    assert.equal(matchOption("the one", alpha)?.value, "alpha");
    assert.equal(matchOption("number one", alpha)?.value, "alpha");
    assert.equal(matchOption("option number one", alpha)?.value, "alpha");
    assert.equal(matchOption("the second one", alpha)?.value, "beta", "a trailing 'one' is a determiner");

    // Contractions are split by normalization ("don't" -> "don t"), which used to miss
    // the negative list entirely.
    const gate = [{ value: "go", label: "Go" }, { value: "no", label: "No" }];

    assert.equal(matchOption("don't", gate)?.value, "no");
    assert.equal(matchOption("do not", gate)?.value, "no");
    assert.equal(matchOption("dont", gate)?.value, "no");

    const yn = [{ value: "yes", label: "Yes" }, { value: "no", label: "No" }];

    assert.equal(matchOption("yeah", yn)?.value, "yes", "plain affirmatives");
    assert.equal(matchOption("no thanks", yn)?.value, "no", "plain negatives");
    assert.equal(matchOption("go ahead", [{ value: "go", label: "Go" }, { value: "stop", label: "Stop" }])?.value, "go");
    assert.equal(matchOption("joke", yn), undefined, "'ok' inside a word is not 'ok'");
});

test("nothing spoken to the model or the user can carry a credential", () => {
    // The prompt is transmitted to Gemini and read out loud, so an option value or a
    // question that quotes a token has to be redacted exactly like an approval does.
    const request = parseQuestionRequest({
        id: "req-4",
        title: "token GITHUB_TOKEN=abcdefghijkl",
        questions: [
            {
                id: "deploy",
                prompt: "Use sk-abcdefghijklmnop or wait?",
                options: [{ value: "sk-abcdefghijklmnop", label: "Use the key sk-abcdefghijklmnop" }],
            },
        ],
    })!;
    const notice = questionNotice(request);

    assert.doesNotMatch(notice, /sk-abcdefghijklmnop/);
    assert.doesNotMatch(notice, /abcdefghijkl/);
    assert.match(notice, /<redacted>/);
    assert.match(notice, /Use/, "the rest of the prompt survives");
    // Still answerable: the option is offered by number, and the example sends the
    // number rather than the redacted value the model would otherwise echo.
    assert.doesNotMatch(notice, /value=/, "a secret-shaped option value is not shown");
    assert.match(notice, /1\)/);
    assert.match(notice, /"value": "1"/);

    const blocked = waitingForInputNotice("run", ["Deploy with AIzaSyABCDEFGHIJKLMNOPQRSTUV ?"]);

    assert.doesNotMatch(blocked, /AIzaSyABCDEFGHIJKLMNOPQRSTUV/);
    assert.match(blocked, /<redacted>/);

    // A question with no options must not be given the literal placeholder as an
    // example: a model copying it recorded "<option value>" as the user's answer.
    const freeform = questionNotice(parseQuestionRequest({ id: "r", questions: [{ id: "q", prompt: "Name?" }] })!);

    assert.doesNotMatch(freeform, /<option value>/);
    assert.match(freeform, /"text"/);
});

console.log("bridge");

test("a tool result is never stored or spoken as an assistant reply", () => {
    // Pi emits message_end for tool results. Treating every non-user message as an
    // assistant reply meant a command's output became `lastAssistant`, was read out
    // loud at agent_settled, and was pasted into the digest.
    const handlers = new Map<string, (event: unknown) => void>();
    const api = {
        on: (name: string, handler: (event: unknown) => void) => {
            handlers.set(name, handler);

            return () => handlers.delete(name);
        },
        appendEntry: () => undefined,
    } as unknown as Parameters<typeof AgentBridge.prototype.ask>[0] extends never ? never : never;
    const bridge = new AgentBridge(api as never, "C:/proj");
    const replies: string[] = [];

    bridge.on((payload) => {
        const event = payload as { kind?: string; reply?: { text?: string } };

        if (event.kind === "reply" && event.reply?.text) {
            replies.push(event.reply.text);
        }
    });

    const emit = (role: string, text: string): void => {
        handlers.get("message_end")?.({ message: { role, content: [{ type: "text", text }] } });
    };

    emit("toolResult", "SECRET TOOL OUTPUT");
    assert.deepEqual(replies, [], "a tool result must not be emitted as a reply");
    assert.equal(bridge.status.lastAssistant, undefined, "a tool result must not become the last reply");
    assert.doesNotMatch(bridge.digest({ turns: 6, chars: 900 }), /SECRET TOOL OUTPUT/);

    emit("assistant", "The deploy is green.");
    assert.deepEqual(replies, ["The deploy is green."]);
    assert.equal(bridge.status.lastAssistant, "The deploy is green.");

    emit("user", "check the deploy");
    assert.equal(bridge.status.lastUser, "check the deploy");

    // `pi_recent` promises "messages between the user and the main Pi agent"; it only
    // ever returned assistant text, so "what did I ask?" got Pi's reply back.
    const recent = bridge.recentMessages(4);

    assert.deepEqual(recent.map((entry) => entry.role), ["assistant", "user"], "both roles, in order");
    assert.equal(recent[0]?.text, "The deploy is green.");
    assert.equal(recent[1]?.text, "check the deploy");
    bridge.dispose();
});

test("parallel tools are all listed until each one ends", () => {
    // BRIDGE-003: a single activeTool name meant the first `end` cleared the
    // field while another tool was still running.
    const handlers = new Map<string, (event: unknown) => void>();
    const api = {
        on: (name: string, handler: (event: unknown) => void) => {
            handlers.set(name, handler);

            return () => handlers.delete(name);
        },
        appendEntry: () => undefined,
    } as never;
    const bridge = new AgentBridge(api, "C:/proj");

    handlers.get("tool_execution_start")?.({ toolCallId: "t1", toolName: "bash" });
    handlers.get("tool_execution_start")?.({ toolCallId: "t2", toolName: "read" });

    assert.equal(bridge.status.activeTool, "bash, read", "both running tools are listed");

    handlers.get("tool_execution_end")?.({ toolCallId: "t1", toolName: "bash" });
    assert.equal(bridge.status.activeTool, "read", "the other tool is still running");

    handlers.get("tool_execution_end")?.({ toolCallId: "t2", toolName: "read" });
    assert.equal(bridge.status.activeTool, undefined, "nothing is running");

    bridge.dispose();
});

test("an aborted run does not announce the previous answer", () => {
    // BRIDGE-002: agent_settled used to emit lastAssistant even when the run
    // produced no new text, reading a stale reply aloud.
    const handlers = new Map<string, (event: unknown) => void>();
    const api = {
        on: (name: string, handler: (event: unknown) => void) => {
            handlers.set(name, handler);

            return () => handlers.delete(name);
        },
        appendEntry: () => undefined,
    } as never;
    const bridge = new AgentBridge(api, "C:/proj");
    const settled: string[] = [];

    bridge.on((payload) => {
        const event = payload as { kind?: string; activity?: { kind?: string; text?: string } };

        if (event.kind === "activity" && event.activity?.kind === "settled") {
            settled.push(event.activity.text ?? "");
        }
    });

    // A first, successful run.
    handlers.get("agent_start")?.({});
    handlers.get("message_end")?.({ message: { role: "assistant", content: [{ type: "text", text: "first answer" }] } });
    handlers.get("agent_settled")?.({});
    assert.deepEqual(settled, ["first answer"], "a real answer is announced");

    // A second run the user aborted before the model answered.
    handlers.get("agent_start")?.({});
    handlers.get("agent_settled")?.({});

    assert.deepEqual(settled, ["first answer", ""], "the aborted run announces nothing");
    bridge.dispose();
});

test("rapid consecutive saveVoiceConfig calls in the same millisecond never collide on temp files", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-voice-rapid-cfg-"));
    const path = join(dir, "pi-voice.json");

    try {
        for (let i = 0; i < 20; i++) {
            saveVoiceConfig({ ...DEFAULT_VOICE_CONFIG, temperature: 0.5 + i * 0.01 }, path);
        }

        const loaded = loadVoiceConfig(path);
        assert.ok(Math.abs(loaded.temperature - 0.69) < 0.001);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

console.log(`\n${passed} checks passed`);