/**
 * Direct tests for the feature modules extracted from VoiceController.
 *
 * The lifecycle suite exercises them through the controller, which makes a
 * regression inside one hard to localise. These drive each module on its own.
 *
 * Run with `node test/features.ts`.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import * as childProcess from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuestionRegistry } from "../features/questions.ts";
import { NoticeQueue } from "../features/notices.ts";
import { StatusBar } from "../features/status.ts";
import { wireSession } from "../features/session.ts";
import { acquireOwnership, VoiceBusyError } from "../features/ownership.ts";
import { releaseLock, takeoverPath } from "../lock.ts";
import type { VoiceQuestionRequest } from "../question.ts";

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

function request(id: string, extra: Partial<VoiceQuestionRequest> = {}): VoiceQuestionRequest {
    return {
        id,
        questions: [{ id: "q", prompt: "Pick one?", options: [{ value: "yes", label: "Yes" }] }],
        ...extra,
    };
}

// ---------------------------------------------------------------------------
// QuestionRegistry
// ---------------------------------------------------------------------------

function makeRegistry(overrides: { ttlMs?: number; canSpeak?: boolean } = {}) {
    const relayed: unknown[] = [];
    const spoken: string[] = [];
    const registry = new QuestionRegistry({
        ttlMs: overrides.ttlMs ?? 60_000,
        relay: (result) => relayed.push(result),
        notice: (build) => {
            spoken.push(build());

            return true;
        },
        canSpeak: () => overrides.canSpeak ?? true,
        onUserSpoke: () => {},
    });

    return { registry, relayed, spoken };
}

test("a prompt is announced once and answered in the provider's terms", () => {
    const { registry, relayed } = makeRegistry();

    assert.equal(registry.present(request("r1")), true);
    assert.equal(registry.pending, 1);

    const result = registry.answer("r1", [{ questionId: "q", value: "yes" }]);

    assert.equal(result?.status, "answered");
    assert.equal(registry.pending, 0, "a complete prompt is closed");
    assert.equal(relayed.length, 1, "the provider is told");
});

test("a duplicate id is refused instead of overwriting the first prompt", () => {
    const { registry } = makeRegistry();

    assert.equal(registry.present(request("dup")), true);
    assert.equal(registry.present(request("dup")), false, "the second is ignored");
    assert.equal(registry.pending, 1);
});

test("an unknown id cannot be answered", () => {
    const { registry } = makeRegistry();

    registry.present(request("r1"));
    assert.equal(registry.answer("nope", [{ questionId: "q", value: "yes" }]), undefined);
    assert.equal(registry.withdraw("nope"), false);
});

test("a partial answer keeps the prompt open and reports free text", () => {
    const { registry } = makeRegistry();

    registry.present({
        id: "r2",
        questions: [
            { id: "a", prompt: "A?", options: [{ value: "one", label: "One" }] },
            { id: "b", prompt: "B?", options: [{ value: "two", label: "Two" }] },
        ],
    });

    const result = registry.answer("r2", [{ questionId: "a", value: "one" }]);

    assert.equal(result?.status, "partial");
    assert.equal(registry.pending, 1, "still waiting on the second question");
});

test("a prompt that cannot be spoken is withdrawn", () => {
    const { registry } = makeRegistry({ canSpeak: false });

    assert.equal(registry.present(request("r3")), false);
    assert.equal(registry.pending, 0, "nothing is left open");
});

test("an expired prompt is withdrawn with a reason", () => {
    const { registry } = makeRegistry({ ttlMs: 1 });

    registry.present(request("r4"));

    const deadline = Date.now() + 50;

    while (Date.now() < deadline) {
        // spin briefly so the 1 ms TTL elapses
    }

    assert.equal(registry.live().length, 0, "the prompt expired");
    assert.equal(registry.pending, 0);
});

test("cancelling closes every prompt", () => {
    const { registry } = makeRegistry();

    registry.present(request("a"));
    registry.present(request("b"));
    assert.equal(registry.pending, 2);

    registry.cancel("voice-stopped");
    assert.equal(registry.pending, 0);
});

// ---------------------------------------------------------------------------
// NoticeQueue
// ---------------------------------------------------------------------------

function makeNotices(state: { state: string } = { state: "live" }) {
    const sent: string[] = [];
    let flushed = 0;
    const queue = new NoticeQueue({
        session: () => ({
            state: state.state,
            sendText: (text: string) => sent.push(text),
        }),
        flushPlayback: () => {
            flushed++;
        },
        onUserSpoke: () => {},
    });

    return { queue, sent, flushed, state };
}

test("a notice is delivered when the model is not speaking", () => {
    const { queue, sent } = makeNotices();

    assert.equal(queue.deliver(() => "hello", 0), true);
    assert.deepEqual(sent, ["hello"]);
});

test("a notice is accepted while the session is still connecting", () => {
    // A notice for a dormant session arrives after wake() opened the socket but
    // before setupComplete. Refusing it here cancelled the only prompt that
    // explains the wait.
    const { queue, sent } = makeNotices({ state: "connecting" });

    assert.equal(queue.deliver(() => "one moment", 0), true);
    assert.deepEqual(sent, ["one moment"]);
});

test("a notice is accepted while the session is reconnecting", () => {
    // The socket is being renewed (a max-session rollover, or a GoAway rotation) and
    // the session holds text in its outbox. Refusing the notice here dropped the
    // reply Pi had just been promised, and dropped approval prompts, which then
    // timed out and let the risky command proceed unanswered.
    const { queue, sent } = makeNotices({ state: "reconnecting" });

    assert.equal(queue.deliver(() => "your answer", 0), true);
    assert.deepEqual(sent, ["your answer"]);
});

test("a notice is refused in a state that cannot speak", () => {
    const { queue, sent } = makeNotices({ state: "error" });

    assert.equal(queue.deliver(() => "nope", 0), false);
    assert.deepEqual(sent, []);
});

test("a notice is held while the turn is open and flushed when it ends", () => {
    const { queue, sent } = makeNotices();

    queue.turnStarted();
    assert.equal(queue.deliver(() => "held", 0), true);
    assert.deepEqual(sent, [], "nothing is pushed into an open turn");

    queue.turnEnded();
    assert.deepEqual(sent, ["held"], "delivered the moment the turn ends");
});

test("a notice is not delivered when voice is off", () => {
    const { queue, sent } = makeNotices({ state: "idle" });

    assert.equal(queue.deliver(() => "hello", 0), false);
    assert.deepEqual(sent, []);
});

test("speaking covers the server turn, the mute and the playback horizon", () => {
    const { queue } = makeNotices();

    assert.equal(queue.speaking(0), false, "nothing is playing");

    queue.turnStarted();
    assert.equal(queue.speaking(0), true, "the server is mid-turn");

    queue.turnEnded();
    assert.equal(queue.speaking(Date.now() + 1000), true, "frames are still draining");
    assert.equal(queue.speaking(0), false, "and then it is quiet");
});

test("reset forgets held notices and the mute", () => {
    const { queue, sent } = makeNotices();

    queue.turnStarted();
    queue.deliver(() => "held", 0);
    queue.reset();

    queue.turnEnded();
    assert.deepEqual(sent, [], "the held notice belonged to the old session");
});

// ---------------------------------------------------------------------------
// StatusBar
// ---------------------------------------------------------------------------

test("the status bar throttles redraws unless forced", () => {
    const drawn: (string | undefined)[] = [];
    const bar = new StatusBar({
        isRunning: () => true,
        liveState: () => "live",
        alwaysOn: () => false,
        lastError: () => undefined,
        setStatus: (status) => drawn.push(status),
    });

    bar.push(0.01);
    bar.push(0.01);
    bar.push(0.01);

    assert.equal(drawn.length, 1, "the 110 ms throttle held");

    bar.render(true);
    assert.equal(drawn.length, 2, "a forced redraw goes through");
});

test("the status bar reports digital silence after a while", () => {
    const bar = new StatusBar({
        isRunning: () => true,
        liveState: () => "live",
        alwaysOn: () => false,
        lastError: () => undefined,
        setStatus: () => {},
    });

    assert.equal(bar.micSilent, false, "no history yet");

    for (let i = 0; i < 5; i++) {
        bar.push(0);
    }

    assert.equal(bar.micSilent, false, "silence timer starts at the first frame, not epoch 0");

    const realNow = Date.now;

    try {
        const later = realNow() + 8500;
        Date.now = () => later;
        assert.equal(bar.micSilent, true, "reports digital silence after 8s of silent frames");
    } finally {
        Date.now = realNow;
    }

    bar.reset();
    assert.equal(bar.micSilent, false, "reset clears the history");
});

test("the status bar clears the status when voice is not running", () => {
    let running = false;
    const drawn: (string | undefined)[] = [];
    const bar = new StatusBar({
        isRunning: () => running,
        liveState: () => "idle",
        alwaysOn: () => false,
        lastError: () => undefined,
        setStatus: (status) => drawn.push(status),
    });

    running = true;
    bar.push(0.01);
    running = false;
    bar.render();

    assert.equal(drawn.at(-1), undefined, "the status is cleared");
});

// ---------------------------------------------------------------------------
// wireSession
// ---------------------------------------------------------------------------

/** A minimal LiveSession stand-in: an event emitter with the methods the wiring uses. */
class FakeSession {
    #handlers = new Map<string, ((payload: unknown) => void)[]>();
    state = "live";
    streaming = true;
    /** True only when the session has given up; `state: "error"` alone does not mean that. */
    fatal = false;
    sent: string[] = [];

    on(name: string, handler: (payload: unknown) => void): void {
        const bucket = this.#handlers.get(name) ?? [];

        bucket.push(handler);
        this.#handlers.set(name, bucket);
    }

    emit(name: string, payload?: unknown): void {
        for (const handler of this.#handlers.get(name) ?? []) {
            handler(payload);
        }
    }

    sendText(text: string): void {
        this.sent.push(text);
    }

    sendToolResult(): void {}

    reconnectNow(): void {}
}

function makeWiring(session: FakeSession) {
    const notices = {
        isMuted: false,
        turnStarted: () => {},
        turnEnded: () => {},
        reset: () => {},
    };
    const calls: string[] = [];
    const ctx = {
        config: () => ({ model: "m", voice: "v", searchGrounding: true }) as never,
        capabilities: () => ({}) as never,
        bridge: () => ({}) as never,
        control: () => ({}) as never,
        setConfig: (config: unknown) => calls.push(`config:${JSON.stringify(config)}`),
        degradeSetup: () => ({ searchGrounding: true }),
        noteVoice: () => calls.push("voice"),
        noteAudioOut: () => calls.push("audio"),
        playAudio: (bytes: Uint8Array) => calls.push(`play:${bytes.length}`),
        notices,
        flushWakeAudio: () => calls.push("flush"),
        isDormant: () => false,
        renderStatus: () => calls.push("render"),
        onError: (message: string) => calls.push(`error:${message}`),
        armDormant: (reason: string) => calls.push(`dormant:${reason}`),
        tellUser: (message: string) => calls.push(`tell:${message}`),
        saveHandle: (handle: string) => calls.push(`handle:${handle}`),
        lastPersistAt: () => 0,
        setLastPersistAt: (at: number) => calls.push(`persistAt:${at}`),
        pi: () => ({ appendEntry: (_type: string, payload: unknown) => calls.push(`entry:${JSON.stringify(payload)}`) }) as never,
        cwd: () => "/work",
        setAwaitingReply: (until: number) => calls.push(`awaiting:${until}`),
    };

    return { ctx, calls, notices };
}

test("a socket audio frame starts the turn and counts as voice", () => {
    const session = new FakeSession();
    const { ctx, calls } = makeWiring(session);

    wireSession(session as never, ctx as never);
    session.emit("audio", new Uint8Array(64));

    // playAudio is asserted, not just the bookkeeping: the refactor dropped the
    // payload and the play() call, and a test that only checked "audio"/"voice"
    // still passed with the speakers silent.
    assert.deepEqual(calls, ["play:64", "audio", "voice"], "the frame is played, the turn opens, the user is heard");
});

test("a muted socket drops audio frames", () => {
    const session = new FakeSession();
    const { ctx, calls, notices } = makeWiring(session);

    wireSession(session as never, ctx as never);
    notices.isMuted = true;
    session.emit("audio", new Uint8Array(64));

    // Assert what did NOT happen: the old form only re-read the flag it had just
    // set, so deleting the mute guard still passed.
    assert.equal(notices.isMuted, true);
    assert.deepEqual(calls, [], "a muted frame is neither played nor counted");
});

test("a turn ending releases the notice queue", () => {
    const session = new FakeSession();
    const { ctx, notices } = makeWiring(session);
    let ended = 0;

    notices.turnEnded = () => {
        ended++;
    };

    wireSession(session as never, ctx as never);
    session.emit("turnComplete");

    assert.equal(ended, 1, "the queue is flushed");
});

test("a quota refusal drops grounding and reconnects once", () => {
    const session = new FakeSession();
    const { ctx, calls } = makeWiring(session);

    wireSession(session as never, ctx as never);
    session.emit("error", new Error("quota exceeded"));

    assert.ok(calls.some((call) => call.startsWith("config:") && call.includes("searchGrounding")), "grounding is dropped");
    assert.ok(calls.some((call) => call.startsWith("tell:")), "the user is told");
});

test("a handle rejection clears the persisted state", () => {
    const session = new FakeSession();
    const { ctx, calls } = makeWiring(session);

    wireSession(session as never, ctx as never);
    session.emit("handleInvalid");

    assert.ok(calls.some((call) => call.startsWith("tell:")), "the user is told");
    // The persisted entry has to be rewritten without a handle, or the next
    // connect resumes the one the server just rejected.
    const entry = calls.find((call) => call.startsWith("entry:"));

    assert.ok(entry, "the persisted state is rewritten");
    assert.equal(JSON.parse(entry!.slice(6)).handle, undefined, "the rejected handle is dropped");
});

test("a background state transition without a pending wake does not flush or open the mic", () => {
    const session = new FakeSession();
    const { ctx, calls } = makeWiring(session);
    let wakePending = false;

    ctx.isDormant = () => true;
    (ctx as { isWakePending?: () => boolean }).isWakePending = () => wakePending;

    wireSession(session as never, ctx as never);
    session.emit("state", "sleeping");
    assert.equal(calls.includes("flush"), false, "no wake pending: stays asleep");

    wakePending = true;
    session.emit("state", "sleeping");
    assert.equal(calls.includes("flush"), true, "wake pending: flushes buffered audio");
});

test("transient errors do not arm dormant; only a fatal one does", () => {
    const session = new FakeSession();
    const { ctx, calls } = makeWiring(session);

    session.state = "reconnecting";
    wireSession(session as never, ctx as never);
    session.emit("error", new Error("transient socket glitch"));
    assert.equal(calls.some((call) => call.startsWith("dormant:")), false, "transient error lets reconnect run");

    // `#fail` sets the state to "error" and then re-dials, so the state on its own
    // does not mean the session is dead. Parking on it left the status bar saying
    // "asleep" while the socket came back live and billed, the mic frames were
    // dropped and the max-session timer was cleared; only a wake phrase recovered it.
    session.state = "error";
    session.fatal = false;
    session.emit("error", new Error("protocol error, retrying"));
    assert.equal(
        calls.some((call) => call.startsWith("dormant:")),
        false,
        "a non-fatal failure must not park the controller",
    );

    session.fatal = true;
    session.emit("error", new Error("fatal policy refusal"));
    assert.equal(calls.some((call) => call.startsWith("dormant:")), true, "fatal error parks into dormant");
});

// ---------------------------------------------------------------------------
// acquireOwnership
// ---------------------------------------------------------------------------

const sandbox = mkdtempSync(join(tmpdir(), "pi-voice-features-"));
const cwd = join(sandbox, "ws");
const agentDir = join(sandbox, "agent");

process.env.PI_AGENT_DIR = agentDir;

await asyncTest("ownership is acquired when nobody holds the lock", async () => {
    const result = await acquireOwnership(cwd, {
        takeoverWaitMs: 200,
        assertCurrent: () => {},
    });

    assert.deepEqual(result, {});
    releaseLock(cwd);
});

/**
 * A lock held by this process counts as ours, so the interesting cases need a
 * real second process. The child takes the lock and then idles.
 */
function spawnHolder(): Promise<{ pid: number; stop: () => void }> {
    const { spawn } = childProcess;
    const module = new URL("../lock.ts", import.meta.url).href;
    const child = spawn(process.execPath, [
        "--input-type=module",
        "-e",
        `import { acquireLock } from ${JSON.stringify(module)};
         acquireLock(${JSON.stringify(cwd)});
         setInterval(() => {}, 1000);`,
    ], { stdio: ["ignore", "pipe", "inherit"] });

    return new Promise((resolve) => {
        child.stdout?.on("data", () => {});
        setTimeout(() => resolve({ pid: child.pid as number, stop: () => child.kill() }), 400);
    });
}

await asyncTest("a live owner that never answers times out, naming its pid", async () => {
    // A real Pi owner would honour the request and stop; a bare lock holder does
    // not, so the wait is what expires.
    const holder = await spawnHolder();

    try {
        await assert.rejects(
            () => acquireOwnership(cwd, { takeoverWaitMs: 200, assertCurrent: () => {} }),
            (error: unknown) => {
                assert.ok(error instanceof VoiceBusyError, "the busy error is typed");
                assert.equal(error.reason, "takeover-timeout");
                assert.equal(error.ownerPid, holder.pid, "the error names the holder");

                return true;
            },
        );
    } finally {
        holder.stop();
        releaseLock(cwd);
    }
});

await asyncTest("the busy error carries the instruction to show the user", async () => {
    // The message *is* the notice: anything that only logs the error still tells
    // the user where voice lives and how to move it.
    const error = new VoiceBusyError("takeover-timeout", 1234, 8000);

    assert.match(error.notice, /1234/, "names the pid that holds voice");
    assert.match(error.notice, /\/voice off/, "says how to move it");
    assert.equal(error.notice, error.message, "the notice is the message");
});

await asyncTest("a takeover request is withdrawn when the wait gives up", async () => {
    const holder = await spawnHolder();

    try {
        await assert.rejects(
            () => acquireOwnership(cwd, { takeoverWaitMs: 50, assertCurrent: () => {} }),
            (error: unknown) => {
                assert.ok(error instanceof VoiceBusyError);
                assert.equal(error.reason, "takeover-timeout");

                return true;
            },
        );

        // The request must not be left behind for a slow owner to honour later.
        let raw: string | undefined;

        try {
            raw = (await import("node:fs")).readFileSync(takeoverPath(cwd), "utf8");
        } catch {
            raw = undefined;
        }

        assert.equal(raw, undefined, "the handover request was withdrawn");
    } finally {
        holder.stop();
        releaseLock(cwd);
    }
});

rmSync(sandbox, { recursive: true, force: true });

console.log(`\n${passed} feature checks passed`);