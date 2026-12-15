/**
 * Lifecycle harness: drives the *real* VoiceController against a fake Gemini Live
 * endpoint (only the URL is swapped, through PI_VOICE_LIVE_URL).
 *
 * The focus is the restart / stop-start surface, where the interesting bugs live:
 * double start, stop during start, restart resumption, reload rebind, cross-process
 * locking, and subscription / lock / socket cleanup across many cycles.
 *
 * Everything but the audio device is real: real VoiceController, real LiveSession,
 * real bridge, real lock and persist files. Audio itself is a silent sink (see
 * `SilentAudio`) so the suite runs on a machine with no microphone and no ffmpeg —
 * ffmpeg capture/playback is covered by test/smoke.ts.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Duplex } from "node:stream";
import type { AudioSink, NativeTransportOptions, WakeEngineStatus } from "../audio/native.ts";
import { acceptWebSocket } from "./ws-server.ts";
import type { WebSocketPeer } from "./ws-server.ts";
import { VoiceBusyError, VoiceController } from "../controller.ts";
import type { VoiceControllerOptions } from "../controller.ts";
import { LiveSession, MAX_RECONNECT_ATTEMPTS } from "../live/session.ts";
import type { VoiceAnswerResult } from "../question.ts";
import { DEFAULT_VOICE_CONFIG, loadVoiceConfig, patchVoiceConfig } from "../config.ts";
import type { VoiceConfig } from "../config.ts";
import { clearTakeoverRequest, lockPath, readLock, releaseLock } from "../lock.ts";
import voiceExtension from "../extension.ts";
import { agentDir } from "../keychain.ts";

// ---------------------------------------------------------------------------
// scratch environment: never touch the developer's real lock/state files
// ---------------------------------------------------------------------------

const sandbox = mkdtempSync(join(tmpdir(), "pi-voice-lifecycle-"));
const cwd = join(sandbox, "workspace");

process.env.PI_AGENT_DIR = join(sandbox, "agent");
process.env.PI_VOICE_STATE = join(sandbox, "voice-state.json");
process.env.PI_VOICE_AUTH = join(sandbox, "auth.json");
process.env.PI_VOICE_DEBUG = "";
// The fake Live endpoint accepts any key. Setting one keeps the suite hermetic:
// it used to depend on the host having Google connected, so it passed on a
// Windows box with a real key and failed on a clean Linux one ("No Gemini API
// key"), which looked like a lifecycle regression but was not.
process.env.GEMINI_API_KEY = "test-key";

let passed = 0;

function ok(name: string): void {
    passed++;
    console.log("  ok  " + name);
}

// ---------------------------------------------------------------------------
// fake Gemini Live endpoint (handshake + setup + resumption + tool calls)
// ---------------------------------------------------------------------------

interface FakeConnection {
    id: number;
    setup: Record<string, unknown> | undefined;
    messages: Record<string, unknown>[];
    closed: boolean;
}

/**
 * The server's refusal when a second client presents the resumption handle of a
 * session it still holds on its side. The harness used to accept every socket, so
 * it never produced this close and the "1008 forever, voice can never wake again"
 * bug was invisible to the whole suite.
 */
const CONCURRENT_SESSION_REASON = "BidiGenerateContent session is already connected to an existing client";

interface FakeLive {
    url: string;
    connections: FakeConnection[];
    /** High-water mark of simultaneously open peers; the fix holds it at 1. */
    maxConcurrent: number;
    /**
     * Opt-in: refuse the next N resume dials with 1008 "already connected", the way
     * the server refuses a handle whose client slot it still holds. 0 is off;
     * `Number.POSITIVE_INFINITY` models a slot the server never frees for that handle.
     * A fresh, handle-less dial is never refused.
     */
    refuseNextResume: number;
    /**
     * Opt-in: the next N connections never answer the client's close frame, the way a
     * server that lost the peer's socket behaves. 0 is off. Answering the close is
     * what the fake always did, which left the bounded close wait untested.
     */
    swallowClose: number;
    /** Reset the high-water mark, so one test can assert against its own run. */
    resetConcurrency(): void;
    toolResponses(connection: FakeConnection): Record<string, unknown>[];
    send(connection: FakeConnection, message: unknown): void;
    /** Send a raw (possibly binary) frame, for protocol-mismatch tests. */
    sendRaw(connection: FakeConnection, data: string | Buffer): void;
    closeConnection(connection: FakeConnection, code: number, reason: string): void;
    close(): Promise<void>;
}

function startFakeLive(): Promise<FakeLive> {
    const connections: FakeConnection[] = [];
    const peers = new Map<number, WebSocketPeer>();
    /**
     * Connections whose close frame was swallowed (see `swallowClose`). They are
     * paused, and a paused readable side defers its own `end`/`close` forever, so the
     * fake has to resume them before it can retire them.
     */
    const swallowed = new Map<number, Duplex>();
    /** Resumption handle -> the connection that currently holds its client slot. */
    const handles = new Map<string, number>();

    // The real server allows one client per resumption handle. This used to be the
    // blind spot: the fake accepted every socket, so a second client for a session
    // the server still held was never refused and the poisoning bug stayed hidden.
    let openPeers = 0;
    let maxConcurrent = 0;
    let refuseNextResume = 0;
    let swallowClose = 0;

    const unbind = (connection: FakeConnection): void => {
        for (const [handle, id] of handles) {
            if (id === connection.id) {
                handles.delete(handle);
            }
        }
    };

    const server = createServer((_req, res) => {
        res.writeHead(404).end();
    });

    server.on("upgrade", (req, socket, head) => {
        const connection: FakeConnection = { id: connections.length + 1, setup: undefined, messages: [], closed: false };

        connections.push(connection);

        // Per connection, decided at upgrade time: the knob counts *connections*, so
        // one test cannot swallow a close belonging to the next one.
        const answersNoClose = swallowClose > 0;

        if (answersNoClose) {
            swallowClose -= 1;
        }

        // Refuse the second client exactly as the server does: a policy 1008 with the
        // known reason and *no* setupComplete, so the peer can never reach "live".
        const refuseAsConcurrent = (): void => {
            peers.get(connection.id)?.close(1008, CONCURRENT_SESSION_REASON);
        };

        const peer = acceptWebSocket(req, socket, head, {
            onMessage: (data, isBinary) => {
                if (isBinary) {
                    return;
                }

                let message: Record<string, unknown>;

                try {
                    message = JSON.parse(String(data)) as Record<string, unknown>;
                } catch {
                    return;
                }

                connection.messages.push(message);

                if (message.setup) {
                    const setup = message.setup as Record<string, unknown>;
                    const handle = (setup.sessionResumption as { handle?: string } | undefined)?.handle;

                    // Opt-in knob for the transient-1008 tests: refuse the next resume(s).
                    if (refuseNextResume > 0 && handle) {
                        refuseNextResume -= 1;
                        refuseAsConcurrent();

                        return;
                    }

                    if (handle && handles.has(handle)) {
                        refuseAsConcurrent();

                        return;
                    }

                    if (handle) {
                        handles.set(handle, connection.id);
                    }

                    const fresh = `handle-${connection.id}`;

                    handles.set(fresh, connection.id);
                    // Recorded only for an accepted client, so a refused socket never
                    // looks "setup" to the tests that wait on `connection.setup`.
                    connection.setup = setup;
                    peer?.send(JSON.stringify({ setupComplete: {} }));
                    peer?.send(JSON.stringify({
                        sessionResumptionUpdate: { newHandle: fresh, resumable: true },
                    }));

                    if (answersNoClose) {
                        // A server that already freed its client slot but whose closing
                        // handshake never completes: the handle is unbound (so a later dial
                        // is accepted) and the socket stops reading, so the client's close
                        // frame is never parsed and never answered. Only the client's own
                        // bounded wait can settle that.
                        unbind(connection);
                        swallowed.set(connection.id, socket);
                        socket.pause();
                    }
                }
            },
            onClose: () => {
                // ws-server calls this once per peer; guard anyway so a double fire
                // cannot corrupt the concurrency count or the handle bindings.
                if (connection.closed) {
                    return;
                }

                connection.closed = true;
                openPeers--;
                unbind(connection);
            },
        });

        if (!peer) {
            connection.closed = true;

            return;
        }

        openPeers++;
        maxConcurrent = Math.max(maxConcurrent, openPeers);
        peers.set(connection.id, peer);
    });

    return new Promise<FakeLive>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();

            if (typeof address !== "object" || !address) {
                throw new Error("fake live server did not bind");
            }

            resolve({
                url: `ws://127.0.0.1:${address.port}/ws`,
                connections,
                get maxConcurrent() {
                    return maxConcurrent;
                },
                get refuseNextResume() {
                    return refuseNextResume;
                },
                set refuseNextResume(value: number) {
                    refuseNextResume = value;
                },
                get swallowClose() {
                    return swallowClose;
                },
                set swallowClose(value: number) {
                    swallowClose = value;
                },
                // A fresh high-water mark from the peers that are open right now, so a
                // single test can assert `maxConcurrent === 1` without inheriting the
                // hundreds of cycles the earlier tests ran.
                resetConcurrency: () => {
                    maxConcurrent = openPeers;
                },
                toolResponses: (connection) => connection.messages.filter((message) => message.toolResponse),
                send: (connection, message) => {
                    const peer = peers.get(connection.id);

                    if (!peer) {
                        throw new Error(`fake live: connection ${connection.id} is not open`);
                    }

                    peer.send(JSON.stringify(message));
                },
                sendRaw: (connection, data) => {
                    const peer = peers.get(connection.id);

                    if (!peer) {
                        throw new Error(`fake live: connection ${connection.id} is not open`);
                    }

                    peer.send(data);
                },
                // Server-side close, exactly how Gemini ends an idle session.
                closeConnection: (connection, code, reason) => {
                    const peer = peers.get(connection.id);

                    if (!peer) {
                        throw new Error(`fake live: connection ${connection.id} is not open`);
                    }

                    // Reading again is what lets the swallowed connection retire: the
                    // stream reports neither `end` nor `close` while it is paused.
                    swallowed.get(connection.id)?.resume();
                    swallowed.delete(connection.id);
                    peer.close(code, reason);
                },
                close: () => new Promise<void>((done) => {
                    for (const socket of swallowed.values()) {
                        socket.resume();
                    }

                    swallowed.clear();

                    for (const peer of peers.values()) {
                        try {
                            peer.close(1001, "test over");
                        } catch {
                            // ignore
                        }
                    }

                    server.close(() => done());
                }),
            });
        });
    });
}

async function until(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
    const started = Date.now();

    while (!check()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error(`timed out waiting for ${label}`);
        }

        await new Promise((resolve) => setTimeout(resolve, 20));
    }
}

// ---------------------------------------------------------------------------
// stubs for Pi
// ---------------------------------------------------------------------------

interface StubPi {
    api: ExtensionAPI;
    activeHandlers(): number;
    /** Fire a Pi event at whatever the extension subscribed to. */
    emit(event: string, ...args: unknown[]): number;
    sent: string[];
    sentOptions: unknown[];
    entries: { type: string; data: unknown }[];
    failSend: boolean;
}

function makePi(): StubPi {
    const active = new Set<() => void>();
    const handlers = new Map<string, Set<(...args: unknown[]) => void>>();
    const stub: StubPi = {
        activeHandlers: () => active.size,
        emit: (event, ...args) => {
            let fired = 0;

            for (const handler of [...(handlers.get(event) ?? [])]) {
                fired++;
                handler(...args);
            }

            return fired;
        },
        sent: [],
        sentOptions: [],
        entries: [],
        failSend: false,
        api: undefined as unknown as ExtensionAPI,
    };

    stub.api = {
        on: (event: string, handler: (...args: unknown[]) => void) => {
            let live = true;
            const bucket = handlers.get(event) ?? new Set<(...args: unknown[]) => void>();

            handlers.set(event, bucket);
            bucket.add(handler);

            const off = () => {
                if (live) {
                    live = false;
                    active.delete(off);
                    bucket.delete(handler);
                }
            };

            active.add(off);

            return off;
        },
        sendUserMessage: (message: string, options?: unknown) => {
            if (stub.failSend) {
                throw new Error("no active session");
            }

            stub.sent.push(message);
            stub.sentOptions.push(options ?? null);
        },
        appendEntry: (type: string, data: unknown) => {
            stub.entries.push({ type, data });
        },
        getSessionName: () => undefined,
    } as unknown as ExtensionAPI;

    return stub;
}

function makeCtx(history?: unknown[]): ExtensionContext {
    return {
        cwd,
        mode: "cli",
        ui: { setStatus: () => {}, setWidget: () => {}, notify: () => {} },
        sessionManager: {
            getBranch: () => [],
            // What a `/resume` hands the extension: the messages Pi is already showing.
            buildSessionContext: () => ({ messages: history ?? [], thinkingLevel: "low", model: null }),
        },
        modelRegistry: {},
        abort: () => {},
        isIdle: () => true,
    } as unknown as ExtensionContext;
}

/**
 * Audio sink that satisfies the transport contract and does nothing.
 *
 * The controller, socket, tools and lock are all real; only PCM in/out is inert.
 */
class SilentAudio implements AudioSink {
    #streaming = true;
    #wakeEngine: WakeEngineStatus | undefined = undefined;
    started = 0;
    stopped = 0;
    played = 0;

    readonly options: NativeTransportOptions;

    constructor(options: NativeTransportOptions) {
        this.options = options;
    }

    async start(): Promise<void> {
        this.started++;
    }

    stop(): void {
        this.stopped++;
    }

    play(bytes: Uint8Array): void {
        this.played += bytes.length;
        this.options.onLevel?.(0.01);
    }

    flush(): void {}

    setStreaming(streaming: boolean): void {
        this.#streaming = streaming;
    }

    get playingUntil(): number {
        return 0;
    }

    get wakeEngine(): WakeEngineStatus | undefined {
        return this.#wakeEngine;
    }

    /** Tests set this to check how a live wake engine is reported in status. */
    set wakeEngine(value: WakeEngineStatus | undefined) {
        this.#wakeEngine = value;
    }

    get streaming(): boolean {
        return this.#streaming;
    }
}

/**
 * Build a controller whose audio side is the silent sink. Every test uses this:
 * a real transport would open a microphone and feed ambient noise into the idle
 * gate, which is exactly what these tests want to control.
 *
 * `options` is spread last so a test can tighten a timing (e.g. `takeoverWaitMs`)
 * without threading another positional argument through every call site.
 */
function makeController(
    api: ExtensionAPI,
    ctx: ExtensionContext,
    config: VoiceConfig,
    createAudio: (options: NativeTransportOptions) => AudioSink = (options) => new SilentAudio(options),
    onConfigChange?: (next: VoiceConfig) => void,
    onQuestionAnswer?: (result: VoiceAnswerResult) => void,
    options: VoiceControllerOptions = {},
): VoiceController {
    return new VoiceController(api, ctx, config, { createAudio, onConfigChange, onQuestionAnswer, ...options });
}

/** Everything the client sent as model input text, for asserting on notices. */
function textsOf(connection: FakeConnection): string[] {
    const frames = connection.messages.filter((message) => message.clientContent);

    return frames.flatMap((frame) => {
        const turns = (frame.clientContent as { turns?: { parts?: { text?: string }[] }[] }).turns ?? [];

        return turns.flatMap((turn) => (turn.parts ?? []).map((part) => part.text ?? ""));
    });
}

function makeConfig(overrides: Partial<VoiceConfig> = {}): VoiceConfig {
    return patchVoiceConfig(DEFAULT_VOICE_CONFIG, {
        alwaysOn: false,
        apiKey: "test-key",
        autonomy: "steer",
        debug: false,
        announce: false,
        ...overrides,
    } as Partial<VoiceConfig>);
}

/**
 * A bare LiveSession pointed at the shared fake endpoint (PI_VOICE_LIVE_URL is
 * already set to it). No controller, so the reconnect invariants can be exercised
 * without the idle tick and the wake machinery in the way.
 */
function makeLiveSession(): LiveSession {
    return new LiveSession({
        apiKey: "test-key",
        buildSetup: (handle) => ({
            model: DEFAULT_VOICE_CONFIG.model,
            sessionResumption: handle ? { handle, resumable: true } : undefined,
        }),
        wakeAvailable: true,
    });
}

// ---------------------------------------------------------------------------
// 1. start / stop loops
// ---------------------------------------------------------------------------

const live = await startFakeLive();
process.env.PI_VOICE_LIVE_URL = live.url;

const pi = makePi();
const sinks: SilentAudio[] = [];
const controller = makeController(pi.api, makeCtx(), makeConfig(), (transportOptions) => {
    const sink = new SilentAudio(transportOptions);
    sinks.push(sink);

    return sink;
});

for (let cycle = 1; cycle <= 5; cycle++) {
    const result = await controller.start();

    assert.equal(controller.running, true, `cycle ${cycle}: running after start`);

    if (cycle === 1) {
        // Status must name the engine that really started. It used to wrap every
        // provider in "sherpa (...)", so an ASR session was reported as sherpa.
        sinks[0]!.wakeEngine = { kind: "asr", provider: "cpu" };
        assert.equal(controller.wakeEngineActive, "asr (cpu)", "status names the ASR engine");
        sinks[0]!.wakeEngine = { kind: "sherpa", provider: "directml" };
        assert.equal(controller.wakeEngineActive, "sherpa (directml)", "status names the KWS engine");
        sinks[0]!.wakeEngine = undefined;
        assert.equal(controller.wakeEngineActive, "energy VAD", "status falls back to the energy VAD");
    }
    assert.equal(result.model, DEFAULT_VOICE_CONFIG.model, `cycle ${cycle}: model reported`);
    assert.equal(readLock(cwd)?.pid, process.pid, `cycle ${cycle}: lock held while running`);

    // The handshake is asynchronous: wait for the setup frame, otherwise the socket
    // is torn down mid-handshake and nothing real is exercised.
    await until(
        () => live.connections.length === cycle && Boolean(live.connections[cycle - 1]?.setup),
        `cycle ${cycle}: live setup`,
    );

    await controller.stop();
    await until(() => live.connections[cycle - 1]?.closed === true, `cycle ${cycle}: socket closed`);

    assert.equal(controller.running, false, `cycle ${cycle}: stopped`);
    assert.equal(readLock(cwd), undefined, `cycle ${cycle}: lock released`);
}

ok("5x start/stop cycles keep running state, lock and sockets clean");
assert.equal(live.connections.length, 5, "exactly one live connection per cycle");
ok("each start opened exactly one Live socket (no duplicates, no leaks)");

// One audio sink per start, and every one of them was stopped: a leaked ffmpeg
// pair would show up as a started sink that was never stopped.
assert.equal(sinks.length, 5, "one audio sink per start");
assert.ok(sinks.every((sink) => sink.started === 1), "each sink started once");
assert.ok(sinks.every((sink) => sink.stopped === 1), "each sink stopped once");
ok("every audio sink was started exactly once and stopped exactly once");

// ---------------------------------------------------------------------------
// 2. restart resumes the previous session instead of starting over
// ---------------------------------------------------------------------------

const third = live.connections[2]!;
const fourth = live.connections[3]!;

assert.equal(
    (fourth.setup?.sessionResumption as { handle?: string } | undefined)?.handle,
    "handle-3",
    "fourth connection resumed the handle handed out on the third",
);
ok("restart passes the previous resumption handle back to the server");

// ---------------------------------------------------------------------------
// 3. concurrent start collapses to a single session
// ---------------------------------------------------------------------------

const beforeConcurrent = live.connections.length;
const [a, b] = await Promise.all([controller.start(), controller.start()]);

// In-flight callers share one start promise, so they must get the same object:
// distinct results would mean a second session was built for the same request.
assert.strictEqual(a, b, "concurrent callers got the same start result");
await until(() => Boolean(live.connections[beforeConcurrent]?.setup), "concurrent start setup");
assert.equal(
    live.connections.length - beforeConcurrent,
    1,
    "concurrent start opened one socket",
);
await controller.stop();
ok("double start / autoStart race opens a single Live session");

// ---------------------------------------------------------------------------
// 4. stop() during an in-flight start
// ---------------------------------------------------------------------------

const results = await Promise.allSettled([controller.start(), controller.stop()]);

assert.equal(results[1]?.status, "fulfilled", "stop resolved");
assert.equal(controller.running, false, "not running after cancelled start");
assert.equal(readLock(cwd), undefined, "lock released after cancelled start");
await until(() => live.connections.every((connection) => connection.closed), "all sockets closed");
ok("stop() during start cancels cleanly, releases the lock and closes any socket");

// ...and the next start still works (proves no poisoned state)
const afterCancel = await controller.start();
assert.equal(controller.running, true, "start after cancel works");
assert.equal(afterCancel.resumed, true, "resumes the previous conversation");
await controller.stop();
ok("start works again after a cancelled start (resumption intact)");

// ---------------------------------------------------------------------------
// 5. reload: rebind keeps the socket, drops the old subscriptions
// ---------------------------------------------------------------------------

await controller.start();

const liveBefore = live.connections.length;
await until(() => Boolean(live.connections[liveBefore - 1]?.setup), "pre-reload setup");
assert.ok(pi.activeHandlers() > 0, "bridge subscribed to Pi events");

const reloadedPi = makePi();
controller.rebind(reloadedPi.api, makeCtx());

assert.equal(controller.running, true, "still running after reload");
assert.equal(live.connections.length, liveBefore, "reload did not open a new socket");
assert.equal(pi.activeHandlers(), 0, "old bridge detached from the discarded ExtensionAPI");
assert.ok(reloadedPi.activeHandlers() > 0, "new bridge attached to the reloaded API");
await controller.stop();
ok("/reload rebind keeps the Live socket and hands subscriptions to the new bridge");

// ---------------------------------------------------------------------------
// 5d. a stop/start cycle re-arms the bridge listener (LIFE-004)
// ---------------------------------------------------------------------------

const replyPi = makePi();
const replyCtl = makeController(replyPi.api, makeCtx(), makeConfig({ announce: true }));

await replyCtl.start();
await until(() => replyCtl.liveState === "live", "reply: first session live");
await replyCtl.stop();
await replyCtl.start();
await until(() => replyCtl.liveState === "live", "reply: second session live");

const replyConnection = live.connections[live.connections.length - 1]!;

replyPi.emit("agent_start");
replyPi.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "the deploy is green" }] } });
replyPi.emit("agent_settled");

await until(
    () => textsOf(replyConnection).some((text) => text.includes("the deploy is green")),
    "a reply after a restart still reaches the voice model",
);
ok("a stop/start cycle re-arms the bridge listener");

await replyCtl.stop();

// ---------------------------------------------------------------------------
// 5e. a redundant stop must not release another owner's lock (LIFE-002)
// ---------------------------------------------------------------------------

const racePi = makePi();
const raceCtl = makeController(racePi.api, makeCtx(), makeConfig());

await raceCtl.start();
await until(() => raceCtl.liveState === "live", "lock race: live");
await raceCtl.stop();
assert.equal(readLock(cwd), undefined, "stop released our own lock");

// A lock carrying OUR pid but a foreign token is not ours either: releaseLock
// compares both, so a same-pid impostor must survive. This is the half of the
// ownership guard a second process cannot exercise.
const foreignPath = lockPath(cwd);

try {
    writeFileSync(
        foreignPath,
        `${JSON.stringify({ pid: process.pid, cwd, startedAt: new Date().toISOString(), token: "foreign-token" })}\n`,
    );
    releaseLock(cwd);
    assert.ok(existsSync(foreignPath), "a foreign token is not ours, even under our pid");
    ok("releaseLock only removes a lock carrying this process's token");
} finally {
    rmSync(foreignPath, { force: true });
}

const lockHolder = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `import { acquireLock } from ${JSON.stringify(new URL("../lock.ts", import.meta.url).href)};
     acquireLock(${JSON.stringify(cwd)});
     setInterval(() => {}, 1000);`,
], { stdio: "ignore" });

try {
    await until(() => readLock(cwd)?.pid === lockHolder.pid, "a second process took the lock");

    // The cancelled-start path runs teardown a second time. That must be a no-op now
    // that somebody else owns the workspace, or two Pi sessions would both hold voice.
    await raceCtl.stop();
    assert.equal(readLock(cwd)?.pid, lockHolder.pid, "a redundant stop left the other owner's lock alone");
    ok("a redundant stop does not release another process's lock");
} finally {
    lockHolder.kill();
    await until(() => {
        try {
            process.kill(lockHolder.pid as number, 0);

            return false;
        } catch {
            return true;
        }
    }, "holder process gone").catch(() => undefined);
    // A killed holder cannot clean up after itself; clear the stale lock so the
    // sections below start from a known state.
    rmSync(lockPath(cwd), { force: true });
}

// ---------------------------------------------------------------------------
// 5a-2. wake phrase and sensitivity changes reach the running transport (LIFE-010)
// ---------------------------------------------------------------------------

const wakeCfg = makeController(makePi().api, makeCtx(), makeConfig({ wakePhrases: ["hey pi"] }));
const wakeIndex = live.connections.length;

await wakeCfg.start();
await until(() => live.connections.length > wakeIndex, "wake config: started");

// updateConfig reports the need; the extension is what performs the restart.
const wakeChange = wakeCfg.updateConfig({ ...makeConfig({ wakePhrases: ["yo pi"], wakeSensitivity: 0.9 }) });

assert.equal(wakeChange.restart, true, "a wake-phrase change asks for a transport restart");
assert.equal(
    wakeCfg.updateConfig(makeConfig({ wakePhrases: ["yo pi"], wakeSensitivity: 0.9 })).restart,
    false,
    "an unchanged phrase set does not",
);
ok("wake phrase and sensitivity changes are applied, not silently dropped");

await wakeCfg.stop();

// ---------------------------------------------------------------------------
// 5a-3. a binary frame fails loudly instead of hanging in connecting (LIVE-006)
// ---------------------------------------------------------------------------

const binarySession = makeLiveSession();
const binaryBase = live.connections.length;
const binaryErrors: Error[] = [];

binarySession.on("error", (error) => binaryErrors.push(error));
binarySession.connect();
await until(() => Boolean(live.connections[binaryBase]?.setup), "binary frame: setup");
await until(() => binarySession.state === "live", "binary frame: live");

// The Live API's *normal* delivery is JSON inside a binary frame, so it must be
// decoded and dispatched. The first cut of LIVE-006 rejected every binary frame,
// which broke real sessions: this is that regression.
const binaryTranscripts: string[] = [];

binarySession.on("transcript", (event) => binaryTranscripts.push(event.text));
live.sendRaw(
    live.connections[binaryBase]!,
    Buffer.from(JSON.stringify({ serverContent: { outputTranscription: { text: "binary json" } } }), "utf8"),
);
await until(() => binaryTranscripts.includes("binary json"), "a binary JSON frame is decoded");
assert.equal(binaryErrors.length, 0, "a binary JSON frame is not reported as protobuf");
ok("a binary JSON frame is decoded and dispatched, not rejected");

// A server that selects protobuf: the transport speaks JSON only. It used to be
// ignored, leaving the session in `connecting` until the setup timeout.
live.sendRaw(live.connections[binaryBase]!, Buffer.from([0x0a, 0x02, 0x08, 0x01]));
await until(() => binaryErrors.length > 0, "a binary frame is reported");

assert.match(binaryErrors[0]!.message, /binary frame/i, "the error names the wire format");
assert.match(binaryErrors[0]!.message, /JSON/, "and says what this transport speaks");
ok("a binary server frame fails loudly instead of hanging in connecting");

// #fail() must release the dead socket. Leaving #ws set made connect() refuse to
// dial - it saw a socket and returned - so the session could not recover without
// a manual /voice restart.
const afterBinary = live.connections.length;

binarySession.connect();
await until(
    () => live.connections.length > afterBinary && Boolean(live.connections[afterBinary]?.setup),
    "a binary frame is followed by a successful reconnect",
);
ok("a session that failed on a binary frame can dial again");

await binarySession.close();

// P2-2: the quota-retry timer calls reconnectNow() 200 ms later. A /voice stop in
// that window must not reopen the socket.
const closedSession = makeLiveSession();

closedSession.connect();
await until(() => closedSession.state === "live", "closed-session test: live");
await closedSession.close();

const beforeStray = live.connections.length;

closedSession.reconnectNow();
await new Promise((resolve) => setTimeout(resolve, 800));
assert.equal(live.connections.length, beforeStray, "no socket is dialled after close()");
ok("a reconnect request after close() does not reopen the socket");

// ---------------------------------------------------------------------------
// 5b. idle gate: quiet time gates the mic but keeps the session
// ---------------------------------------------------------------------------

const idleController = makeController(makePi().api,
    makeCtx(),
    makeConfig({ idleSleepMs: 300 }),
);

await idleController.start();
await until(() => idleController.liveState === "live", "idle test: session live");
await until(() => idleController.liveState === "sleeping", "idle gate to engage");
ok("idle time gates the mic upstream instead of dropping the session");

idleController.wake();
assert.equal(idleController.liveState, "live", "wake restores the live state");
ok("wake after an idle gate resumes listening on the same session");

await idleController.stop();

// Audio output is the whole point, and it was silently dropped when the session
// wiring moved into features/: the handler stopped taking the payload and
// play() was never called. Assert on the sink, not on the bookkeeping.
const audioSinks: SilentAudio[] = [];
const audioController = makeController(makePi().api, makeCtx(), makeConfig(), (options) => {
    const sink = new SilentAudio(options);

    audioSinks.push(sink);

    return sink;
});

await audioController.start();
await until(() => audioController.liveState === "live", "audio test: session live");

const audioConn = live.connections.length - 1;

live.sendRaw(
    live.connections[audioConn]!,
    JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: "AAAA", mimeType: "audio/pcm;rate=24000" } }] } } }),
);
await until(() => audioSinks.some((sink) => sink.played > 0), "model audio reaches the speakers");
ok("model audio frames are played through the audio sink");

await audioController.stop();

// Voice activity has to keep it awake: the gate keys on the mic level, not on the
// constant frame flow that made it never fire in native mode.
const talker = makeController(makePi().api, makeCtx(), makeConfig({ idleSleepMs: 300 }));

await talker.start();
await until(() => talker.liveState === "live", "talker live");

const talking = setInterval(() => talker.pushLevel(0.2), 100);
await new Promise((resolve) => setTimeout(resolve, 2600));
assert.equal(talker.liveState, "live", "voiced audio keeps the session awake");
ok("speech keeps the session awake past the idle window");

clearInterval(talking);
await until(() => talker.liveState === "sleeping", "gate after the talking stops");
ok("silence after speech still reaches the idle gate");
await talker.stop();

// An open model turn is activity, not idleness. With a short idleSleepMs (5 s is
// allowed) extended thinking or a slow tool call used to gate the mic mid-answer,
// dropping barge-in and the user's reply.
const busy = makeController(makePi().api, makeCtx(), makeConfig({ idleSleepMs: 300 }));

await busy.start();
await until(() => busy.liveState === "live", "busy: live");

const busyConnection = live.connections[live.connections.length - 1]!;
const pcm = Buffer.from(new Int16Array([0, 1_000, -1_000, 0]).buffer).toString("base64");

live.send(busyConnection, { serverContent: { modelTurn: { parts: [{ inlineData: { data: pcm } }] } } });
await new Promise((resolve) => setTimeout(resolve, 1200));
assert.equal(busy.liveState, "live", "a turn that is still open must not be gated");
live.send(busyConnection, { serverContent: { turnComplete: true } });
await until(() => busy.liveState === "sleeping", "gate after the turn ends");
ok("the idle gate waits for the open model turn instead of cutting the answer");
await busy.stop();

// ---------------------------------------------------------------------------
// 5c. start asleep: no Live socket until the wake phrase
// ---------------------------------------------------------------------------

const sleeper = makeController(makePi().api,
    makeCtx(),
    makeConfig({ alwaysOn: true, connectOnWake: true }),
);
const socketsBefore = live.connections.length;

await sleeper.start();
assert.equal(sleeper.running, true, "asleep controller is running");
assert.equal(sleeper.liveState, "asleep", "starts in the asleep state");

// Long enough for a socket to appear if it were going to.
await new Promise((resolve) => setTimeout(resolve, 400));
assert.equal(live.connections.length, socketsBefore, "no Live socket is opened while asleep");
assert.equal(sleeper.liveState, "asleep", "still asleep after the window");
ok("connectOnWake starts asleep: no Gemini session exists until the wake phrase");

sleeper.wake();
await until(() => Boolean(live.connections[socketsBefore]?.setup), "socket after wake");
await until(() => sleeper.liveState === "live", "live after wake");
ok("the wake phrase opens the Live session and it goes live");

await sleeper.stop();

const eager = makeController(makePi().api,
    makeCtx(),
    makeConfig({ alwaysOn: true, connectOnWake: false }),
);
const eagerBefore = live.connections.length;

await eager.start();
await until(() => Boolean(live.connections[eagerBefore]?.setup), "eager setup");
// Connected but gated (startSleeping): a socket exists, the mic does not feed it.
assert.equal(eager.liveState, "sleeping", "eager start holds an open session without a wake");
await eager.stop();
ok("connectOnWake=false keeps the eager behaviour (socket open at startup)");

// A config change while asleep must not open the socket: `updateConfig` used to
// call #scheduleMaxSession()/reconnectNow() unconditionally, which is exactly how a
// "start asleep" session turned up `live` without anyone saying the wake phrase.
const staysAsleep = makeController(makePi().api,
    makeCtx(),
    makeConfig({ alwaysOn: true, connectOnWake: true }),
);
const beforeConfig = live.connections.length;

await staysAsleep.start();
staysAsleep.updateConfig(makeConfig({ alwaysOn: true, connectOnWake: true, model: "gemini-3.8-live", idleSleepMs: 60_000 }));
await new Promise((resolve) => setTimeout(resolve, 600));

assert.equal(live.connections.length, beforeConfig, "config change while asleep opened no socket");
assert.equal(staysAsleep.liveState, "asleep", "still asleep after a config change");
await staysAsleep.stop();
ok("a config change while asleep does not connect the session");

// ...while turning the wake word off has to leave something usable.
const wakeDisabled = makeController(makePi().api,
    makeCtx(),
    makeConfig({ alwaysOn: true, connectOnWake: true }),
);
const beforeDisable = live.connections.length;

await wakeDisabled.start();
wakeDisabled.updateConfig(makeConfig({ alwaysOn: false, connectOnWake: true }));
await until(() => Boolean(live.connections[beforeDisable]?.setup), "connect after always-on off");
await wakeDisabled.stop();
ok("disabling always-on while asleep connects instead of leaving dead air");

// The voice model's own `voice_always_on` tool reaches the controller through
// setAlwaysOn(), not updateConfig(). That path used to flip the field alone: the
// session stayed dormant and capture stayed gated, so the user's next sentence went
// into a microphone that was not listening, and the wake phrase could not help
// because it listened to the same closed mic.
const persisted: boolean[] = [];
const toolDisabled = makeController(makePi().api,
    makeCtx(),
    makeConfig({ alwaysOn: true, connectOnWake: true }),
    undefined,
    (next) => persisted.push(next.alwaysOn),
);
const beforeToolDisable = live.connections.length;

await toolDisabled.start();
assert.equal(toolDisabled.liveState, "asleep", "starts asleep with the wake word armed");
toolDisabled.setAlwaysOn(false);
await until(() => Boolean(live.connections[beforeToolDisable]?.setup), "connect after voice_always_on off");
await until(() => toolDisabled.liveState === "live", "live after the tool turned always-on off");
await toolDisabled.stop();
assert.deepEqual(persisted, [false], "the tool's change is handed to the persister");
ok("voice_always_on off while asleep connects the session and persists the change");

// ---------------------------------------------------------------------------
// 5g. a renew while the mic is gated must recover and stay usable
// ---------------------------------------------------------------------------

// #tickIdle() gates the mic upstream (setStreaming(false)) but keeps the session,
// and the max-session renew then fires *while gated*. The resume races the server's
// ~1 s client-slot hold and is refused with 1008 "already connected to an existing
// client". The unfixed session marked that 1008 fatal, kept the poisoned handle and
// parked, so every later wake re-dialled it and never came back. The fake now refuses
// the resume, which is what makes this test fail on the unfixed code (the session
// errors with 1008 and the controller parks asleep); the fixed session backs off,
// drops the handle and dials fresh.
//
// Built from DEFAULT_VOICE_CONFIG rather than makeConfig(): the settings validators
// floor maxSessionMs at 60 s, and the renew has to be reachable inside a test.
const renewController = makeController(makePi().api,
    makeCtx(),
    {
        ...DEFAULT_VOICE_CONFIG,
        alwaysOn: true,
        connectOnWake: false,
        apiKey: "test-key",
        autonomy: "steer",
        debug: false,
        announce: false,
        maxSessionMs: 1500,
    },
);
live.resetConcurrency();

const beforeRenew = live.connections.length;

await renewController.start();
await until(() => Boolean(live.connections[beforeRenew]?.setup), "renew: initial setup");

// alwaysOn starts the session gated; wake once so the idle gate is a real transition.
renewController.wake();
await until(() => renewController.liveState === "live", "renew: live after wake");

// Gate the mic exactly as #tickIdle() does. The gate itself must open no socket.
const beforeGate = live.connections.length;

renewController.sleep();
assert.equal(renewController.micOpen, false, "the idle gate closes the mic");
assert.equal(live.connections.length, beforeGate, "the idle gate opens no socket");

// The server still holds the old client slot, so every resume of that handle is
// refused with 1008 "already connected to an existing client" until a fresh,
// handle-less dial. The fixed session drops the handle after two refusals and dials
// fresh; the unfixed one marks it fatal, keeps the handle and parks, so no accepted
// connection ever follows.
live.refuseNextResume = Number.POSITIVE_INFINITY;

const gatedSockets = live.connections.length;
const setupsAfterGate = (): number => live.connections.slice(gatedSockets).filter((connection) => connection.setup !== undefined).length;

await until(() => setupsAfterGate() >= 1, "renew: recovered connection", 10_000);

assert.notEqual(renewController.liveState, "asleep", "the gated renew did not park the session");
assert.equal(live.maxConcurrent, 1, "the gated renew never held two Live clients at once");

// The handle is not poisoned: the next wake is heard on the renewed session.
renewController.wake();
await until(() => renewController.liveState === "live", "renew: live after the renew", 8000);
assert.equal(renewController.micOpen, true, "the mic is open again after the renew");

live.refuseNextResume = 0;
await renewController.stop();
ok("a renew while the mic is gated rotates one socket and the session comes back live");

// ---------------------------------------------------------------------------
// 5g. a transient failure re-dials instead of parking the controller
// ---------------------------------------------------------------------------

// `#fail` sets the state to "error" and then schedules a reconnect. Arming dormant
// on that state parked a controller whose socket was about to come back: the status
// bar said "asleep" while the session went live and billed, every mic frame was
// dropped and the max-session timer was cleared, and only the wake phrase returned
// it. A protobuf payload is the cheapest non-fatal failure to produce.
live.resetConcurrency();
const failController = makeController(pi.api, makeCtx(), makeConfig({ alwaysOn: true, connectOnWake: false }));

await failController.start();

const failBase = live.connections.length;

await until(() => Boolean(live.connections[failBase]?.setup), "transient failure: initial setup");

// alwaysOn starts the session gated, so wake once: "live" has to be a real state
// before the failure is injected, or the redial assertion proves nothing.
failController.wake();
await until(() => failController.liveState === "live", "transient failure: live");

live.sendRaw(live.connections[failBase]!, Buffer.from([0x0a, 0x02, 0x08, 0x01]));

// Without the fix this never comes back: the controller parks asleep and stays
// there, because nothing but the wake phrase clears #dormant.
await until(() => failController.liveState === "live", "transient failure: back live after the redial", 8000);
assert.notEqual(failController.liveState, "asleep", "a transient failure must not park the session");

await failController.stop();
ok("a transient failure re-dials instead of parking the controller");

// ---------------------------------------------------------------------------
// 5h. session-level reconnect invariants: one Live socket at a time
// ---------------------------------------------------------------------------

// LiveSession only: no controller, no idle tick, no long waits.
live.resetConcurrency();
const reconnectSession = makeLiveSession();
const reconnectBase = live.connections.length;

reconnectSession.connect();
await until(() => reconnectSession.state === "live", "session-level: live");

reconnectSession.reconnectNow();
await until(
    () => reconnectSession.state === "live" && live.connections.length >= reconnectBase + 2,
    "session-level: live after reconnect",
    8000,
);

assert.equal(live.maxConcurrent, 1, "reconnect never opened the next Live socket before the previous closed");
assert.equal(live.connections.length, reconnectBase + 2, "reconnect opened exactly one new socket");
await reconnectSession.close();
ok("reconnectNow closes the old socket before dialling the next one");

// A transient refusal: the server still holds the session's client slot for a
// moment and answers 1008 "already connected". That must never be fatal — the
// session backs off and reaches live on a later connection.
live.resetConcurrency();
const refusalSession = makeLiveSession();
const refusalBase = live.connections.length;

refusalSession.connect();
await until(() => refusalSession.state === "live", "refusal: live");

live.refuseNextResume = 1;
refusalSession.reconnectNow();
await until(
    () => refusalSession.state === "live" && live.connections.length >= refusalBase + 3,
    "refusal: recovered live",
    10_000,
);

assert.equal(refusalSession.fatal, false, "the transient refusal was not treated as fatal");
assert.equal(live.maxConcurrent, 1, "the refusal and its retry never held two Live clients");
live.refuseNextResume = 0;
await refusalSession.close();
ok("a transient 1008 'already connected' refusal recovers to a live session");

// A GoAway rotation (the server's proactive "reconnect now") uses the same path and
// must keep the one-socket invariant too.
live.resetConcurrency();
const goAwaySession = makeLiveSession();
const goAwayBase = live.connections.length;

goAwaySession.connect();
await until(() => goAwaySession.state === "live", "goaway: live");

live.send(live.connections[goAwayBase]!, { goAway: { timeLeft: "2s" } });
await until(
    () => goAwaySession.state === "live" && live.connections.length >= goAwayBase + 2,
    "goaway: live after rotation",
    8000,
);

assert.equal(live.maxConcurrent, 1, "the GoAway rotation never held two Live clients");
await goAwaySession.close();
ok("a GoAway proactively rotates through one Live socket");

// ---------------------------------------------------------------------------
// 5i. a close the server never answers still re-dials, after the bounded wait
// ---------------------------------------------------------------------------

// The fake always answered a client's close frame, so the one branch with no
// coverage was the one that matters when the server does not: a socket that stopped
// reading keeps the close in flight forever. Waiting on that close forever froze the
// resume path; dialling on a fixed timer instead opened the next socket while the
// server still held the old client slot (the 1008 poison). The knob swallows the
// close for exactly one connection, and the session must still re-dial — once, after
// the bounded wait, resuming the handle it kept.
live.resetConcurrency();
const unansweredSession = makeLiveSession();
const unansweredBase = live.connections.length;

live.swallowClose = 1;
unansweredSession.connect();
await until(() => unansweredSession.state === "live", "unanswered close: live");

const unanswered = live.connections[unansweredBase]!;

assert.equal(unanswered.closed, false, "the fake never answered this connection's close");

unansweredSession.reconnectNow();

// Not the ~150 ms observed-close path: nothing on the wire can settle this close, so
// no dial may happen before the 2 s wait expires. If it did, the session would be
// dialling into a slot it has no evidence is free.
await new Promise((resolve) => setTimeout(resolve, 1500));
assert.equal(live.connections.length, unansweredBase + 1, "no dial while the close is still unobserved");
assert.equal(unansweredSession.dialling, true, "the session reports the close as in flight");

await until(() => live.connections.length >= unansweredBase + 2, "re-dial after the unobserved close", 10_000);

const redial = live.connections[unansweredBase + 1]!;

await until(() => Boolean(redial.setup), "unanswered close: re-dialled setup", 8000);
assert.equal(
    (redial.setup?.sessionResumption as { handle?: string } | undefined)?.handle,
    `handle-${unanswered.id}`,
    "the re-dial resumed the handle the session kept",
);
assert.equal(unansweredSession.state, "live", "the session is live again on the re-dial");
assert.equal(unansweredSession.fatal, false, "an unanswered close is not fatal");

// Retire the connection the fake left hanging before the next test resets the
// high-water mark; a paused peer is not evidence of a second live client.
live.closeConnection(unanswered, 1000, "test over");
await until(() => unanswered.closed === true, "unanswered close: connection retired");
live.swallowClose = 0;
await unansweredSession.close();
ok("a close the server never answers still re-dials once, after the bounded wait");

// A server that accepts setup and then closes cleanly over and over used to redial
// every 300 ms forever: a clean close did not count, so no cap could ever stop it.
// It must stop after exactly MAX_RECONNECT_ATTEMPTS retries and park the session,
// leaving the wake phrase as the way back in.
live.resetConcurrency();
const cleanCloseSession = makeLiveSession();
const cleanBase = live.connections.length;
let cleanDormant = 0;

cleanCloseSession.on("dormant", () => {
    cleanDormant++;
});
cleanCloseSession.connect();
await until(() => cleanCloseSession.state === "live", "clean close: live");

// Event-driven: each iteration waits for the next dial OR the park, never a
// wall-clock guess, so a slow handshake cannot consume an iteration.
for (let i = 0; i < 12 && cleanDormant === 0; i++) {
    const before = live.connections.length;
    const connection = live.connections[before - 1]!;

    live.closeConnection(connection, 1000, "rotation");
    await until(
        () => live.connections.length > before || cleanDormant > 0,
        `clean close ${i + 1}: redial or park`,
        5000,
    );
}

assert.ok(cleanDormant > 0, "the clean-close loop parked the session");
assert.equal(cleanCloseSession.state, "sleeping", "the session is asleep, not redialling");
assert.equal(
    live.connections.length - cleanBase,
    MAX_RECONNECT_ATTEMPTS + 1,
    `exactly ${MAX_RECONNECT_ATTEMPTS} retries plus the first dial`,
);
ok("a server that keeps closing cleanly parks the session after exactly the cap");

await cleanCloseSession.close();

// The same loop without a wake phrase must terminate, not redial forever: the
// no-wake default used to have no cap at all.
live.resetConcurrency();
const noWakeClean = new LiveSession({
    apiKey: "test-key",
    buildSetup: () => ({ model: DEFAULT_VOICE_CONFIG.model }),
    wakeAvailable: false,
});
const noWakeBase = live.connections.length;
let noWakeError: Error | undefined;

noWakeClean.on("error", (error) => {
    noWakeError = error;
});
noWakeClean.connect();
await until(() => noWakeClean.state === "live", "no-wake clean: live");

for (let i = 0; i < 12 && !noWakeError; i++) {
    const before = live.connections.length;
    const connection = live.connections[before - 1]!;

    live.closeConnection(connection, 1000, "rotation");
    await until(
        () => live.connections.length > before || Boolean(noWakeError),
        `no-wake clean ${i + 1}: redial or error`,
        5000,
    );
}

assert.ok(noWakeError, "the no-wake loop reported an error instead of redialling forever");
assert.ok(noWakeClean.fatal, "the session is marked fatal");
await noWakeClean.close();
ok("a clean-close loop without a wake phrase terminates instead of redialling forever");

// A stop that lands while a resume-close is still in flight must wait for that close
// too. close() is what lets the caller release the workspace, so resolving early would
// hand the next session a client slot the server may still be holding — the 1008 that
// wedged the wake path (I1).
live.resetConcurrency();
const stopDuringResume = makeLiveSession();
const stopBase = live.connections.length;

live.swallowClose = 1;
stopDuringResume.connect();
await until(() => stopDuringResume.state === "live", "stop-during-resume: live");

const hanging = live.connections[stopBase]!;

stopDuringResume.reconnectNow();

const stopped = stopDuringResume.close();
const settledEarly = await Promise.race([
    stopped.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
]);

assert.equal(settledEarly, false, "close() waits for a close that is already in flight");
assert.equal(stopDuringResume.dialling, true, "the unobserved close is still the thing in flight");

await stopped;
assert.equal(stopDuringResume.state, "closed", "the session reports closed once that close is bounded out");
assert.equal(live.connections.length, stopBase + 1, "the stop dialled nothing");

live.closeConnection(hanging, 1000, "test over");
await until(() => hanging.closed === true, "stop-during-resume: connection retired");
live.swallowClose = 0;
ok("stopping while a resume-close is in flight waits for that close before reporting done");

// ---------------------------------------------------------------------------
// 6. tool calls: honest results, real abort
// ---------------------------------------------------------------------------

const controller2 = makeController(reloadedPi.api, makeCtx(), makeConfig());
const index = live.connections.length;

await controller2.start();
await until(() => Boolean(live.connections[index]?.setup), "tool-call session setup");

const connection = live.connections[index]!;
const send = (message: unknown): void => live.send(connection, message);

// pi_status ---------------------------------------------------------------
send({ toolCall: { functionCalls: [{ id: "t1", name: "pi_status", args: {} }] } });
await until(() => live.toolResponses(connection).length >= 1, "pi_status response");

const statusResponse = live.toolResponses(connection)[0]!;
const statusBody = (statusResponse.toolResponse as { functionResponses: { response: { state?: string } }[] })
    .functionResponses[0]?.response;

assert.equal(statusBody?.state, "idle", "pi_status reports the agent state");
ok("pi_status round-trips through the real Live session");

// pi_ask with a failing sendUserMessage must NOT claim success
reloadedPi.failSend = true;
send({ toolCall: { functionCalls: [{ id: "t2", name: "pi_ask", args: { message: "do a thing" } }] } });
await until(() => live.toolResponses(connection).length >= 2, "pi_ask failure response");

const failedBody = (live.toolResponses(connection)[1]!.toolResponse as {
    functionResponses: { response: Record<string, unknown> }[];
}).functionResponses[0]?.response;

assert.ok(
    typeof failedBody?.error === "string" && /could not hand/i.test(String(failedBody.error)),
    "pi_ask reports that it could not hand the message to Pi",
);
ok("pi_ask reports a real failure instead of claiming the message was sent");

// pi_ask with a working sendUserMessage reports success and reaches Pi
reloadedPi.failSend = false;
send({ toolCall: { functionCalls: [{ id: "t3", name: "pi_ask", args: { message: "summarise the repo" } }] } });
await until(() => reloadedPi.sent.length > 0, "pi_ask delivery");
assert.equal(reloadedPi.sent[0], "summarise the repo", "message reached Pi verbatim");
ok("pi_ask delivers the spoken request to Pi");

// The delivery mode has to be on the message: the session throws "Agent is already
// processing. Specify streamingBehavior..." when neither name is present, and the
// extension API swallows that rejection into an extension error — so pi_ask said
// "sent" for messages that never arrived while Pi was busy.
//
// Default is steer: speech is about the run happening *now*, and sending every
// request as a follow-up meant "stop that, do this" waited for the run it was
// supposed to redirect.
assert.deepEqual(
    reloadedPi.sentOptions[0],
    { deliverAs: "steer", streamingBehavior: "steer" },
    "pi_ask must default to steering",
);
ok("pi_ask defaults to steering the running turn");

send({ toolCall: { functionCalls: [{ id: "t3b", name: "pi_ask", args: { message: "one for later", mode: "queue" } }] } });
await until(() => reloadedPi.sent.length > 1, "queue delivery");
assert.deepEqual(
    reloadedPi.sentOptions[1],
    { deliverAs: "followUp", streamingBehavior: "followUp" },
    "queue mode must carry followUp for a busy Pi",
);
ok("pi_ask queue mode states the follow-up behaviour explicitly");

// pi_stop must abort the running turn, not just queue text
let aborts = 0;
controller2.setAgentAbort(() => {
    aborts++;
});

const sentBeforeStop = reloadedPi.sent.length;
send({ toolCall: { functionCalls: [{ id: "t4", name: "pi_stop", args: {} }] } });
await until(() => aborts > 0, "pi_stop abort");

assert.equal(aborts, 1, "pi_stop invoked the agent abort handler");
assert.ok(reloadedPi.sent.length > sentBeforeStop, "pi_stop also steers Pi with a stop instruction");
ok("pi_stop performs a real abort (ctx.abort) plus a steering instruction");

await controller2.stop();
assert.equal(reloadedPi.activeHandlers(), 0, "all bridge subscriptions removed on final stop");
ok("no Pi event subscriptions leak across restarts");

// ---------------------------------------------------------------------------
// 5d. context on resume: the voice knows what Pi is already showing
// ---------------------------------------------------------------------------

const history = [
    { role: "system", content: [{ type: "text", text: "you are Pi" }] },
    { role: "user", content: [{ type: "text", text: "fix the flaky deploy script" }] },
    { role: "assistant", content: [{ type: "text", text: "I changed retries to 3 in deploy.sh" }] },
    { role: "toolResult", content: [{ type: "text", text: "noisy tool output that must not reach the prompt" }] },
    { role: "user", content: [{ type: "text", text: "also add a timeout" }] },
    { role: "assistant", content: [{ type: "text", text: "Added a 30s timeout to deploy.sh" }] },
];

const resumed = makeController(makePi().api, makeCtx(history), makeConfig());
const resumedIndex = live.connections.length;

await resumed.start();
await until(() => Boolean(live.connections[resumedIndex]?.setup), "resumed session setup");

const resumedInstruction = (live.connections[resumedIndex]!.setup as {
    systemInstruction: { parts: { text: string }[] };
}).systemInstruction.parts[0]!.text;

assert.ok(
    resumedInstruction.includes("fix the flaky deploy script"),
    "the resumed transcript reaches the system instruction",
);
assert.ok(
    resumedInstruction.includes("also add a timeout"),
    "the user's latest request is in the prompt",
);
assert.ok(
    !resumedInstruction.includes("noisy tool output"),
    "tool results stay out of the voice prompt",
);
assert.ok(
    /never say you have no context/i.test(resumedInstruction),
    "the prompt forbids the 'no context yet' answer",
);
ok("a resumed Pi session is seeded into the voice prompt (last turns + latest request)");

await resumed.stop();

// A brand new session must not pretend to have history.
const blank = makeController(makePi().api, makeCtx([]), makeConfig());
const blankIndex = live.connections.length;

await blank.start();
await until(() => Boolean(live.connections[blankIndex]?.setup), "blank session setup");

const blankInstruction = (live.connections[blankIndex]!.setup as {
    systemInstruction: { parts: { text: string }[] };
}).systemInstruction.parts[0]!.text;

assert.ok(/nothing has happened in this session yet/i.test(blankInstruction), "empty session stays honest");
ok("an empty session is described as empty instead of inventing context");
await blank.stop();

// ---------------------------------------------------------------------------
// 5e. a dead socket parks the voice instead of killing it
// ---------------------------------------------------------------------------

const revivable = makeController(makePi().api, makeCtx(), makeConfig({ alwaysOn: true, connectOnWake: false }));
const beforeDrop = live.connections.length;

await revivable.start();
await until(() => Boolean(live.connections[beforeDrop]?.setup), "revivable session setup");

live.closeConnection(live.connections[beforeDrop]!, 1008, "Session closed");
await until(() => revivable.liveState === "asleep", "controller parks after 1008");
ok("1008 'Session closed' parks the session instead of leaving voice dead");

// No retry storm: the socket count must not grow on its own.
const afterDrop = live.connections.length;
await new Promise((resolve) => setTimeout(resolve, 500));
assert.equal(live.connections.length, afterDrop, "a dormant session does not reconnect on its own");
ok("a parked session does not burn quota reconnecting by itself");

// The wake phrase has to bring it back without restarting Pi.
revivable.wake();
await until(() => Boolean(live.connections[afterDrop]?.setup), "reconnect on wake");
await until(() => revivable.liveState === "live", "live again after wake");
ok("the wake phrase opens a fresh session after the close (no restart needed)");
await revivable.stop();

// A handle *this* connection received can still be rejected: the server rotates
// sessions and changes projects. Recovery used to be gated on "the handle came from
// disk", so this case sat in `error` holding the dead handle, and every wake reused
// it. Now the handle is cleared and a fresh session is opened.
const rotated = makeController(makePi().api, makeCtx(), makeConfig());
const rotatedIndex = live.connections.length;

await rotated.start();
await until(() => Boolean(live.connections[rotatedIndex]?.setup), "rotated: setup");
await until(() => rotated.liveState === "live", "rotated: live");

live.closeConnection(live.connections[rotatedIndex]!, 1008, "BidiGenerateContent session not found");
await until(() => live.connections.length > rotatedIndex + 1, "reconnect after a rejected server handle");

const freshHandle = live.connections[rotatedIndex + 1]!;
await until(() => Boolean(freshHandle.setup), "fresh setup after the rejected handle");
assert.equal(
    (freshHandle.setup?.sessionResumption as { handle?: string } | undefined)?.handle,
    undefined,
    "the rejected handle is not sent again",
);
await rotated.stop();
ok("a rejected handle issued by the server reconnects fresh instead of dying");

// voice_sleep / /voice sleep mute the mic while leaving the socket live, and the
// status surface used to show `state: live` with no hint that speaking would be
// ignored. micOpen is the honest answer the agent tools and /voice status now use.
const muted = makeController(makePi().api, makeCtx(), makeConfig());

await muted.start();
await until(() => muted.liveState === "live", "muted: live");
assert.equal(muted.micOpen, true, "the mic is open while live and streaming");

muted.sleep("command");
assert.equal(muted.micOpen, false, "sleep mutes the mic");

muted.wake();
assert.equal(muted.micOpen, true, "the wake phrase opens it again");

muted.sleep("agent");
assert.equal(muted.micOpen, false);
ok("sleep mutes the microphone and the wake phrase unmutes it");
await muted.stop();

// With no wake phrase there is nothing to re-arm, so the old behaviour stands.
const noWake = makeController(makePi().api, makeCtx(), makeConfig({ alwaysOn: false, connectOnWake: false }));
const beforeNoWake = live.connections.length;

await noWake.start();
await until(() => Boolean(live.connections[beforeNoWake]?.setup), "no-wake session setup");

live.closeConnection(live.connections[beforeNoWake]!, 1008, "Session closed");
await until(() => live.connections.length > beforeNoWake + 1, "automatic retry without a wake word");
ok("without always-on listening the session retries itself as before");
await noWake.stop();

// A genuine setup error must still be an error, not a silent park.
const broken = makeController(makePi().api, makeCtx(), makeConfig({ alwaysOn: true, connectOnWake: false }));
const beforeBroken = live.connections.length;

await broken.start();
await until(() => Boolean(live.connections[beforeBroken]?.setup), "broken session setup");

live.closeConnection(live.connections[beforeBroken]!, 1008, "You are not permitted to use this model");
await until(() => /not permitted/i.test(String(broken.lastError ?? "")), "policy error surfaced");
assert.equal(broken.liveState, "asleep", "policy close parks too, so the wake phrase can retry");
ok("a policy refusal is reported and still leaves a way back in");
await broken.stop();

// ---------------------------------------------------------------------------
// 5f. one voice at a time: notices never stack on an open turn
// ---------------------------------------------------------------------------

const answererPi = makePi();
const answerer = makeController(answererPi.api, makeCtx(), makeConfig({ announce: true }));
const answererIndex = live.connections.length;

await answerer.start();
await until(() => Boolean(live.connections[answererIndex]?.setup), "answerer session setup");

const answerConnection = live.connections[answererIndex]!;
const replyNotices = (): Record<string, unknown>[] => answerConnection.messages.filter((message) => {
    const content = message.clientContent as { turns?: { parts?: { text?: string }[] }[] } | undefined;

    // Interrupted notices open with "[Pi's answer arrived..." instead.
    return Boolean(content?.turns?.some((turn) => /\[Pi replied\]|\[Pi's answer arrived/.test(turn.parts?.[0]?.text ?? "")));
});

// Model started a turn: audio is arriving and the server has not ended it.
live.send(answerConnection, {
    serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAA" } }] } },
});
await new Promise((resolve) => setTimeout(resolve, 100));

// Pi finishes while that turn is open: the notice must be held, not pushed.
answererPi.emit("agent_start");
answererPi.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "The deploy is green now." }] } });
answererPi.emit("agent_settled");

await new Promise((resolve) => setTimeout(resolve, 300));
assert.equal(replyNotices().length, 0, "no notice is pushed into an open turn");
ok("a Pi answer arriving mid-turn is held back instead of talking over the model");

live.send(answerConnection, { serverContent: { turnComplete: true } });
await until(() => replyNotices().length > 0, "notice delivered after the turn ends");
const heldText = (replyNotices()[0]!.clientContent as { turns: { parts: { text: string }[] }[] })
    .turns[0]!.parts[0]!.text;
assert.ok(/cut off mid-sentence/i.test(heldText), "the held notice explains the cut");
assert.ok(/deploy is green/i.test(heldText), "the held notice carries Pi's answer");
ok("the held notice is delivered the moment the turn completes");

await answerer.stop();

// ---------------------------------------------------------------------------
// 7. one instance per workspace, across processes
// ---------------------------------------------------------------------------

const lockModule = new URL("../lock.ts", import.meta.url).href;
const holder = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `import { acquireLock } from ${JSON.stringify(lockModule)};
     const result = acquireLock(${JSON.stringify(cwd)});
     console.log(JSON.stringify(result.ok ? { ok: true } : { ok: false, pid: result.lock.pid }));
     setInterval(() => {}, 1000);`,
], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, PI_AGENT_DIR: process.env.PI_AGENT_DIR } });

await until(() => readLock(cwd)?.pid === holder.pid, "child process to take the lock");

/*
 * The holder above is a bare lock: it never runs a controller, so it cannot answer a
 * switch request. That used to be reported as "already running in this workspace",
 * which was a dead end — the second session had no way to ask, and the first had no
 * way to be asked. `/voice on` now writes a request file and waits for the owner, so
 * the honest outcome here is a *timeout*: the request was made, nobody honoured it,
 * and the message says what to do. A short `takeoverWaitMs` keeps the suite fast; the
 * product waits 8 s because the owner's tick is 2 s.
 */
const rival = makeController(makePi().api, makeCtx(), makeConfig(), undefined, undefined, undefined, {
    takeoverWaitMs: 600,
});
const rivalBase = live.connections.length;

await assert.rejects(
    () => rival.start(),
    (error: unknown) => {
        assert.ok(error instanceof VoiceBusyError, "the refusal is a VoiceBusyError, not a bare Error");
        assert.equal(error.reason, "takeover-timeout", "the request was made and timed out, rather than a flat 'busy'");
        assert.equal(error.ownerPid, holder.pid, "the refusal names the pid that holds voice");
        assert.match(error.message, /still held by another Pi session/);
        assert.match(error.message, new RegExp(`\\(pid ${holder.pid}\\)`));
        assert.match(error.message, /did not answer the switch request/);
        // Actionable, not a stack trace: the remedy is a slash command in the other
        // session, and the message *is* the notice the caller renders.
        assert.match(error.message, /Run \/voice off there, then \/voice on here/);

        return true;
    },
);

// Not vacuous: the second process is refused while the lock is still the holder's,
// and it never got as far as dialling a second Live socket for the same workspace.
assert.equal(rival.running, false, "the refused session is not running");
assert.equal(readLock(cwd)?.pid, holder.pid, "the foreign holder still owns the lock");
assert.equal(live.connections.length, rivalBase, "the refused session opened no Live socket");

// The asker gave up, so it must withdraw its request. Left on disk, an owner that was
// merely slow to answer would still honour it (up to its 60 s expiry) and stop its own
// voice for a caller that is no longer there.
assert.deepEqual(
    readdirSync(agentDir()).filter((name) => name.endsWith(".takeover")),
    [],
    "a timed-out switch withdraws its handover request",
);
ok("a second Pi process in the same workspace cannot duplicate the session");

holder.kill();
await until(() => {
    try {
        process.kill(holder.pid as number, 0);

        return false;
    } catch {
        return true;
    }
}, "child process to exit");

// The stale lock file is still there; the next start must take it over.
const revived = makeController(makePi().api, makeCtx(), makeConfig());
await revived.start();
assert.equal(readLock(cwd)?.pid, process.pid, "stale lock taken over by the new owner");
await revived.stop();
ok("a stale lock from a dead process is taken over instead of blocking voice");

// ---------------------------------------------------------------------------
// 7b. a live owner hands voice over instead of duplicating the session
// ---------------------------------------------------------------------------

// Section 7's holder could not answer, so a timeout was correct there. A real `pi`
// in the same workspace does answer: `/voice on` in a second session asks the owner
// to stop its own voice, and the owner gives up the socket, the microphone and the
// lock only after its transport is gone, so the requester can take voice over and
// continue the same conversation. None of that was covered: the handover request, the
// owner's tick honouring it, and the lock moving across were all untested.
//
// The owner has to be its own process: the lock counts a same-pid holder as "ours",
// and a takeover request written by this process is ignored by design, so both sides
// of a handover cannot live in the test process.
//
// The timed-out rival above left its request file behind — nothing withdraws a
// request when the asker gives up — and a *different* live pid honours a fresh one for
// up to its 60 s TTL. The owner this test starts is a different pid, so it would stop
// on that leftover before the request under test ever arrived; that would make this
// test depend on how quickly it gets here. Clear it first.
clearTakeoverRequest(cwd);

const controllerModule = new URL("../controller.ts", import.meta.url).href;
const configModule = new URL("../config.ts", import.meta.url).href;

const ownerScript = `
import { VoiceController } from ${JSON.stringify(controllerModule)};
import { DEFAULT_VOICE_CONFIG, patchVoiceConfig } from ${JSON.stringify(configModule)};

const cwd = ${JSON.stringify(cwd)};
const say = (event) => process.stdout.write(JSON.stringify({ event }) + "\\n");

// The harness's SilentAudio, in miniature: this machine has no microphone, and the
// test is about the handover rather than the audio device.
const silentAudio = () => {
    const sink = {
        streaming: true,
        playingUntil: 0,
        wakeEngine: undefined,
        async start() {},
        stop() {},
        play() {},
        flush() {},
        setStreaming(on) {
            sink.streaming = on;
        },
    };

    return sink;
};

const pi = {
    on: () => () => {},
    sendUserMessage: () => {},
    appendEntry: () => {},
    getSessionName: () => undefined,
};

const ctx = {
    cwd,
    mode: "cli",
    ui: { setStatus() {}, setWidget() {}, notify() {} },
    sessionManager: {
        getBranch: () => [],
        buildSessionContext: () => ({ messages: [], thinkingLevel: "low", model: null }),
    },
    modelRegistry: {},
    abort() {},
    isIdle: () => true,
};

const config = patchVoiceConfig(DEFAULT_VOICE_CONFIG, {
    alwaysOn: false,
    apiKey: "test-key",
    autonomy: "steer",
    debug: false,
    announce: false,
});

const voice = new VoiceController(pi, ctx, config, { createAudio: silentAudio });

let running = false;

try {
    await voice.start();
    running = voice.running;
    say("started");
} catch (error) {
    say("failed: " + String(error && error.message));
}

if (running) {
    // The idle tick that honours a handover runs every 2 s. Report the moment the
    // controller stopped itself, so the parent can assert the owner really let go.
    const watcher = setInterval(() => {
        if (!voice.running) {
            clearInterval(watcher);
            say("stopped");
        }
    }, 50);
}
`;

const ownerEvents: string[] = [];
const ownerOutput: string[] = [];
let ownerBuffer = "";

const ownerBase = live.connections.length;
const owner = spawn(process.execPath, ["--input-type=module", "-e", ownerScript], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env },
});

const noteOwnerLine = (line: string): void => {
    const text = line.trim();

    if (!text) {
        return;
    }

    if (text.startsWith("{")) {
        try {
            ownerEvents.push(String((JSON.parse(text) as { event?: unknown }).event ?? ""));

            return;
        } catch {
            // fall through: an unparseable line is diagnostics
        }
    }

    ownerOutput.push(text);
};

owner.stdout?.setEncoding("utf8");
owner.stdout?.on("data", (chunk: string) => {
    const lines = (ownerBuffer + chunk).split("\n");

    ownerBuffer = lines.pop() ?? "";
    lines.forEach(noteOwnerLine);
});
owner.stderr?.setEncoding("utf8");
owner.stderr?.on("data", (chunk: string) => ownerOutput.push(chunk));

const ownerSaid = (event: string): boolean => ownerEvents.some((entry) => entry.startsWith(event));

await until(() => ownerSaid("started") || ownerSaid("failed"), "the owner process to start voice", 20_000);

if (ownerSaid("failed")) {
    throw new Error(
        `the owner process could not start voice: ${ownerEvents.find((entry) => entry.startsWith("failed"))}`
            + `\n${ownerOutput.join("")}`,
    );
}

assert.equal(readLock(cwd)?.pid, owner.pid, "the owner process holds the workspace lock");

const ownerConnections = (): FakeConnection[] =>
    live.connections.slice(ownerBase).filter((connection) => connection.setup !== undefined);

await until(() => ownerConnections().length > 0, "the owner's Live setup", 20_000);

const ownerConnection = ownerConnections().at(-1)!;

// `/voice on` here: same workspace, different process, so this is a switch.
const switched = makeController(makePi().api, makeCtx(), makeConfig(), undefined, undefined, undefined, {
    takeoverWaitMs: 6000,
});
const switchedBase = live.connections.length;
const started = await switched.start();

assert.equal(started.handedOverFrom, owner.pid, "the start reports the pid voice was taken from");
assert.equal(switched.running, true, "the second session owns voice now");

// The owner has to be *stopped*, not out-voted: it stops inside its idle tick (2 s)
// and releases the lock only once the socket and the microphone are gone.
await until(() => ownerSaid("stopped"), "the owner to stop its own voice", 10_000);
await until(() => ownerConnection.closed === true, "the owner's Live socket to close", 5000);
assert.equal(readLock(cwd)?.pid, process.pid, "the workspace lock moved to this process");

await until(() => switched.liveState === "live", "the handed-over session to go live", 10_000);

const switchedConnections = live.connections.slice(switchedBase).filter((connection) => connection.setup !== undefined);

assert.equal(
    (switchedConnections.at(-1)?.setup?.sessionResumption as { handle?: string } | undefined)?.handle,
    `handle-${ownerConnection.id}`,
    "the second session resumed the conversation the owner was holding",
);
ok("a live owner hands voice over to a second session instead of duplicating it");

await switched.stop();
assert.equal(readLock(cwd), undefined, "the handed-over session released the lock");
assert.notEqual(switched.liveState, "live", "voice is off in this session again");

owner.kill();
await until(() => owner.exitCode !== null || owner.signalCode !== null, "the owner process to exit", 5000);

// ---------------------------------------------------------------------------
// voice questions: Pi asks, the user answers out loud
// ---------------------------------------------------------------------------

const relayed: VoiceAnswerResult[] = [];
const asker = makeController(
    makePi().api,
    makeCtx(),
    makeConfig({ alwaysOn: false }),
    undefined,
    undefined,
    (result) => relayed.push(result),
);
const askerIndex = live.connections.length;

await asker.start();
await until(() => asker.liveState === "live", "asker: live");

const askConnection = live.connections[askerIndex]!;
const request = {
    id: "q-1",
    toolCallId: "tc-1",
    title: "Pi needs an answer",
    questions: [
        {
            id: "db",
            prompt: "Which database should I use?",
            options: [
                { value: "postgres", label: "Postgres" },
                { value: "sqlite", label: "SQLite" },
            ],
        },
    ],
};

assert.equal(asker.presentQuestion(request), true, "the notice could be spoken");
await until(() => textsOf(askConnection).some((text) => text.includes("q-1")), "question notice delivered");
assert.equal(asker.pendingQuestions, 1);
assert.equal(asker.hasQuestionForToolCall("tc-1"), true, "the fallback notice knows to stand down");
ok("a question is read to the user and remembered as pending");

live.send(askConnection, {
    toolCall: {
        functionCalls: [
            { id: "qa1", name: "voice_answer", args: { id: "q-1", answers: [{ questionId: "db", value: "the second one" }] } },
        ],
    },
});
await until(() => relayed.length === 1, "answer relayed to the provider");
assert.equal(relayed[0]?.id, "q-1");
assert.equal(relayed[0]?.cancelled, false);
assert.equal(relayed[0]?.answers[0]?.option?.value, "sqlite", "'the second one' picked the second option");
assert.equal(asker.pendingQuestions, 0, "an answered prompt is retired");
await until(() => live.toolResponses(askConnection).some((entry) => String(JSON.stringify(entry)).includes("answered")), "tool response");
ok("a spoken option choice reaches the provider as the option it offered");

// An id that is not open must not look like success: the user may have answered on
// screen already, and repeating the question would be the visible failure.
const before = relayed.length;

live.send(askConnection, {
    toolCall: { functionCalls: [{ id: "qa2", name: "voice_answer", args: { id: "q-1", answers: [{ questionId: "db", value: "postgres" }] } }] },
});
await until(
    () => live.toolResponses(askConnection).some((entry) => String(JSON.stringify(entry)).includes("no question with that id")),
    "stale answer rejected",
);
assert.equal(relayed.length, before, "nothing is relayed for an expired prompt");
ok("answering a prompt that is already closed is refused, not faked");

// Two questions: an answer for one leaves the prompt open until the other arrives.
assert.equal(
    asker.presentQuestion({
        id: "q-2",
        questions: [
            { id: "a", prompt: "First?", options: [{ value: "one", label: "One" }, { value: "two", label: "Two" }] },
            { id: "b", prompt: "Second?" },
        ],
    }),
    true,
);

live.send(askConnection, {
    toolCall: { functionCalls: [{ id: "qa3", name: "voice_answer", args: { id: "q-2", answers: [{ questionId: "a", value: "two" }] } }] },
});
await until(() => relayed.length === 2, "partial answer relayed");
assert.equal(relayed[1]?.answers.length, 1);
assert.equal(asker.pendingQuestions, 1, "half answered is still waiting");

live.send(askConnection, {
    toolCall: {
        functionCalls: [
            { id: "qa4", name: "voice_answer", args: { id: "q-2", answers: [{ questionId: "b", text: "nothing else" }] } },
        ],
    },
});
await until(() => relayed.length === 3, "second half relayed");
assert.equal(relayed[2]?.answers[0]?.text, "nothing else");
assert.equal(asker.pendingQuestions, 0, "all questions answered");
ok("a multi-question prompt is answered one question at a time");

// The provider answering on screen retires the prompt and tells the model to stop.
assert.equal(asker.presentQuestion({ id: "q-3", questions: [{ id: "only", prompt: "Still there?" }] }), true);
assert.equal(asker.withdrawQuestion("q-3"), true);
assert.equal(asker.pendingQuestions, 0);
await until(() => textsOf(askConnection).some((text) => text.includes("Answer no longer needed")), "withdraw notice");
assert.equal(asker.withdrawQuestion("q-3"), false, "withdrawing twice is harmless");
ok("an answer given on screen retires the prompt and tells the model to drop it");

// "Handle it for me" is a cancel: the provider closes its own UI.
assert.equal(asker.presentQuestion({ id: "q-4", questions: [{ id: "x", prompt: "Pick one" }] }), true);
live.send(askConnection, {
    toolCall: { functionCalls: [{ id: "qa5", name: "voice_answer", args: { id: "q-4", cancel: true } }] },
});
await until(() => relayed.some((entry) => entry.id === "q-4"), "cancel relayed");
assert.equal(relayed.find((entry) => entry.id === "q-4")?.cancelled, true);
ok("a cancel request closes the provider's prompt");

// The mic must stay open while a question is pending: the next thing said is the
// answer. Gating it here would demand the wake phrase in the middle of answering.
assert.equal(asker.presentQuestion({ id: "q-5", questions: [{ id: "y", prompt: "Waiting on you" }] }), true);
await new Promise((resolve) => setTimeout(resolve, 7000));
assert.equal(asker.liveState, "live", "a pending question keeps the session out of the idle gate");
assert.equal(asker.micOpen, true, "the mic is still open");
asker.withdrawQuestion("q-5");
ok("a pending question holds the mic open past the idle timeout");

await asker.stop();
assert.equal(asker.pendingQuestions, 0, "teardown drops prompts that can no longer be answered");
ok("stopping voice drops pending prompts");

// ---------------------------------------------------------------------------
// prompt lifetime: expired, refused and abandoned prompts
// ---------------------------------------------------------------------------

const late: VoiceAnswerResult[] = [];
const ttlCtl = new VoiceController(makePi().api, makeCtx(), makeConfig({ alwaysOn: false }), {
    createAudio: (options) => new SilentAudio(options),
    onQuestionAnswer: (result) => late.push(result),
    questionTtlMs: 300,
});

await ttlCtl.start();
await until(() => ttlCtl.liveState === "live", "ttl: live");

assert.equal(ttlCtl.presentQuestion({ id: "t-1", questions: [{ id: "a", prompt: "Are you still there?" }] }), true);
assert.equal(ttlCtl.pendingQuestions, 1);
// Expiry used to be evaluated only inside the idle tick, so a prompt lived as long as
// idleSleepMs (up to an hour) and held the microphone open the whole time.
await until(() => late.length === 1, "prompt expired on its own clock", 6000);
assert.equal(late[0]?.id, "t-1");
assert.equal(late[0]?.cancelled, true);
assert.equal(late[0]?.reason, "expired");
assert.equal(ttlCtl.pendingQuestions, 0, "the expired prompt is retired");
ok("an unanswered prompt expires on its own clock and tells the provider");

// Two providers using the same natural id ("q1") must not overwrite each other:
// answers are matched by id alone, so a duplicate would cross the wires.
assert.equal(ttlCtl.presentQuestion({ id: "dup", questions: [{ id: "a", prompt: "First" }] }), true);
assert.equal(
    ttlCtl.presentQuestion({ id: "dup", questions: [{ id: "a", prompt: "Second" }] }),
    false,
    "the same id cannot be open twice",
);
assert.equal(ttlCtl.withdrawQuestion("dup"), true);
ok("reusing a live prompt id is refused instead of overwriting the first one");

// Stopping voice used to clear the registry silently, leaving a headless provider
// waiting out its full timeout for an answer that could never arrive.
assert.equal(ttlCtl.presentQuestion({ id: "s-1", questions: [{ id: "a", prompt: "Still needed?" }] }), true);
await ttlCtl.stop();
assert.equal(late.at(-1)?.id, "s-1");
assert.equal(late.at(-1)?.reason, "voice-stopped");
assert.equal(late.at(-1)?.cancelled, true);
ok("stopping voice closes pending prompts with a reason instead of stranding the provider");

// `/reload` keeps the socket but disposes the extension API object the answer callback
// captured; a prompt left registered would be answerable only through that dead object.
// The provider must also be told, not just dropped: it is blocked on the id.
const reloaded: VoiceAnswerResult[] = [];
const reloadCtl = new VoiceController(makePi().api, makeCtx(), makeConfig({ alwaysOn: false }), {
    createAudio: (options) => new SilentAudio(options),
    onQuestionAnswer: (result) => {
        reloaded.push(result);
        throw new Error("the extension API object was replaced by /reload");
    },
    questionTtlMs: 60_000,
});

await reloadCtl.start();
await until(() => reloadCtl.liveState === "live", "reload: live");
assert.equal(reloadCtl.presentQuestion({ id: "r-1", questions: [{ id: "a", prompt: "Still needed?" }] }), true);

reloadCtl.rebind(makePi().api, makeCtx());
assert.equal(reloadCtl.pendingQuestions, 0, "reload does not leave a prompt answerable by the new socket");
assert.equal(reloaded.at(-1)?.id, "r-1", "the provider is told the reload closed its prompt");
assert.equal(reloaded.at(-1)?.reason, "reload");
assert.equal(reloaded.at(-1)?.cancelled, true);
ok("a reload closes pending prompts and tells the provider, even if its old API throws");

// After a reload the controller must relay through the runtime it was re-pointed at:
// the old callback threw, so an answer arriving through it would be lost.
const repointed: VoiceAnswerResult[] = [];
assert.equal(reloadCtl.presentQuestion({ id: "r-2", questions: [{ id: "a", prompt: "And now?" }] }), true);
reloadCtl.setAnswerRelay((result) => repointed.push(result));
await reloadCtl.stop();
assert.equal(repointed.at(-1)?.id, "r-2", "the re-pointed relay is used after a reload");
assert.equal(repointed.at(-1)?.reason, "voice-stopped");
ok("setAnswerRelay re-points the controller at the reloaded runtime");

// ---------------------------------------------------------------------------
// 8. the extension entry: enabled/disabled and restart (LIFE-001, LIFE-003)
// ---------------------------------------------------------------------------

/**
 * The extension needs a wider stub than makePi: it registers a flag, a command and
 * a tool, and listens on the shared event bus. Audio is the silent sink, injected
 * through the entry's test seam, so no microphone or ffmpeg is involved.
 */
function makeExtensionPi() {
    const base = makePi();
    const commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
    const tools = new Map<string, unknown>();
    const bus = new Map<string, Set<(payload: unknown) => void>>();

    const api = base.api as unknown as Record<string, unknown>;

    api.registerFlag = () => {};
    api.getFlag = () => false;
    api.registerCommand = (name: string, def: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => {
        commands.set(name, def.handler);
    };
    api.registerTool = (def: unknown) => {
        tools.set((def as { name: string }).name, def);
    };
    api.events = {
        on: (channel: string, handler: (payload: unknown) => void) => {
            const bucket = bus.get(channel) ?? new Set<(payload: unknown) => void>();

            bus.set(channel, bucket);
            bucket.add(handler);

            return () => bucket.delete(handler);
        },
        emit: (channel: string, payload: unknown) => {
            for (const handler of [...(bus.get(channel) ?? [])]) {
                handler(payload);
            }
        },
    };

    return { pi: base, api: api as unknown as ExtensionAPI, commands, tools };
}

const ext = makeExtensionPi();
const extSinks: SilentAudio[] = [];

voiceExtension(ext.api, {
    createAudio: (options) => {
        const sink = new SilentAudio(options);

        extSinks.push(sink);

        return sink;
    },
});

const voiceCommand = ext.commands.get("voice")!;
const extCtx = makeCtx();
const extIndex = live.connections.length;

// session_start is what gives the extension its context; without it start() refuses.
ext.pi.emit("session_start", { reason: "startup" }, extCtx);
await until(() => ext.pi.activeHandlers() > 0, "extension: session_start wired");

await voiceCommand("on", extCtx);
await until(() => live.connections.length > extIndex && Boolean(live.connections[extIndex]?.setup), "extension: voice on");
assert.ok(extSinks.length >= 1, "the injected audio sink was built");
assert.equal(extSinks[0]!.started, 1, "the audio endpoint started");

await voiceCommand('set {"enabled":false}', extCtx);
await until(() => live.connections[extIndex]?.closed === true, "extension: enabled false closed the socket");
await until(() => extSinks[0]!.stopped >= 1, "extension: enabled false stopped the audio");
assert.equal(readLock(cwd), undefined, "enabled false released the workspace lock");
ok("enabled:false tears the session down immediately");

// Re-enabling with autoStart off must not open a socket behind the user's back.
await voiceCommand('set {"enabled":true,"autoStart":false}', extCtx);
await new Promise((resolve) => setTimeout(resolve, 500));
assert.equal(live.connections.length, extIndex + 1, "re-enabling without autoStart stays quiet");
ok("re-enabling without autoStart does not dial");

// An explicit restart on a stopped-but-enabled session starts it again, the way
// /voice restart always behaved.
await voiceCommand("off", extCtx);
await until(() => readLock(cwd) === undefined, "extension: off released the lock");

const beforeRestart = live.connections.length;

await voiceCommand("restart", extCtx);
await until(() => live.connections.length > beforeRestart, "extension: restart started voice");
ok("/voice restart starts a stopped-but-enabled session");

// A transport settings change followed by an explicit restart must produce ONE
// stop/start cycle. A boolean "already queued" flag used to drop the second
// request; two independent restarts used to overlap.
const beforeCoalesce = live.connections.length;

await voiceCommand('set {"nativeAec":"half-duplex"}', extCtx);
await voiceCommand("restart", extCtx);
await until(() => live.connections.length > beforeCoalesce, "extension: coalesced restart");

await new Promise((resolve) => setTimeout(resolve, 800));
assert.equal(
    live.connections.length - beforeCoalesce,
    1,
    `one stop/start cycle, saw ${live.connections.length - beforeCoalesce}`,
);
ok("a settings change plus an explicit restart coalesce into one cycle");

// Shutdown must leave voice off, not merely stop accepting new work.
ext.pi.emit("session_shutdown", { reason: "quit" });
await until(() => readLock(cwd) === undefined, "extension: shutdown released the lock");
ok("session_shutdown stops voice and releases the lock");

// Runtime alwaysOn toggle ON -> OFF must sync LiveSession.wakeAvailable so a
// subsequent 1008 "Session closed" reconnects rather than parking forever in
// "sleeping" without a socket.
const toggled = makeController(makePi().api, makeCtx(), makeConfig({ alwaysOn: true, connectOnWake: false }));
const toggledStart = live.connections.length;

await toggled.start();
await until(() => Boolean(live.connections[toggledStart]?.setup), "toggled: initial setup");
toggled.setAlwaysOn(false);
live.closeConnection(live.connections[toggledStart]!, 1008, "Session closed");
await until(() => live.connections.length > toggledStart + 1, "toggled off: reconnects on 1008 instead of parking");
await until(() => toggled.liveState === "live", "toggled off: back to live");
ok("toggling alwaysOn off at runtime keeps LiveSession reconnecting on 1008");
await toggled.stop();

// /voice voice-name canonicalizes casing for TUI dropdown matching.
await voiceCommand("voice-name aoede", extCtx);
const persistedCfg = loadVoiceConfig();
assert.equal(persistedCfg.voice, "Aoede", "/voice voice-name stores canonical case");
ok("/voice voice-name canonicalizes prebuilt voice casing");

await live.close();
rmSync(sandbox, { recursive: true, force: true });

console.log(`\n${passed} lifecycle checks passed (start/stop/restart/reload/tool-calls/locking).`);
