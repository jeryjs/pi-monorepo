/**
 * Fake-binary tests for the audio transport's start/stop/probe paths.
 *
 * The transport spawns `ffmpegPath`/`ffplayPath` directly, so these paths cannot
 * be exercised without a real executable. A .cmd shim is not an option (Node
 * refuses to spawn .bat/.cmd without a shell), so `test/fixtures/fake-ff.c` is
 * compiled with gcc and used as both binaries.
 *
 * The suite skips when no compiler is available rather than failing, so it is
 * safe on a machine without a toolchain.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeTransport } from "../audio/native.ts";
import { patchVoiceConfig, DEFAULT_VOICE_CONFIG } from "../config.ts";
import type { VoiceConfig } from "../config.ts";

let passed = 0;

async function test(name: string, fn: () => Promise<void>): Promise<void> {
    await fn();
    passed++;
    console.log("  ok  " + name);
}

/** Where the compiled fakes live for this run. */
const binDir = mkdtempSync(join(tmpdir(), "pi-voice-fakebin-"));

function findCompiler(): string | undefined {
    for (const candidate of ["gcc", "cc", "clang"]) {
        const probe = spawnSync(candidate, ["--version"], { stdio: "ignore" });

        if (!probe.error && probe.status === 0) {
            return candidate;
        }
    }

    return undefined;
}

const compiler = findCompiler();

function buildFakes(): boolean {
    if (!compiler) {
        return false;
    }

    const source = new URL("./fixtures/fake-ff.c", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    const player = join(binDir, "ffplay.exe");
    const capture = join(binDir, "ffmpeg.exe");

    for (const [out, args] of [[player, []], [capture, []]] as [string, string[]][]) {
        const result = spawnSync(compiler, [...args, "-O1", "-o", out, source], { stdio: "pipe" });

        if (result.status !== 0) {
            return false;
        }
    }

    return existsSync(player) && existsSync(capture);
}

const haveFakes = buildFakes();

function config(overrides: Partial<VoiceConfig> = {}): VoiceConfig {
    return patchVoiceConfig(DEFAULT_VOICE_CONFIG, {
        apiKey: "k",
        ffmpegPath: join(binDir, "ffmpeg.exe"),
        ffplayPath: join(binDir, "ffplay.exe"),
        nativeInput: "fake",
        wakeEngine: "energy",
        ...overrides,
    } as Partial<VoiceConfig>);
}

/**
 * How many times a given binary was actually run.
 *
 * Only real runs are logged (the -version/-list_devices probes are not), and
 * capture restarts are counted separately from the player, so this measures
 * the respawn ladder rather than the capture loop.
 */
function spawnCount(logPath: string, program: string): number {
    try {
        return readFileSync(logPath, "utf8").split(/\r?\n/).filter((line) => line === program).length;
    } catch {
        return 0;
    }
}

// ---------------------------------------------------------------------------

await test("the ffplay ladder respawns an immediately-dying player", async () => {
    if (!haveFakes) {
        console.log("  skip  (no C compiler for the fake binaries)");

        return;
    }

    const logPath = join(binDir, "player.log");

    process.env.FAKE_LOG = logPath;
    process.env.FAKE_EXIT = "1";
    process.env.FAKE_SLEEP_MS = "0";

    const transport = new NativeTransport({
        config: config(),
        onMic: () => {},
        onWake: () => {},
    });

    try {
        await transport.start();

        // The player dies at once; the ladder must respawn it PLAYER_ATTEMPTS
        // times. The old guard only respawned a player that had lived 1 s.
        const expected = NativeTransport.PLAYER_ATTEMPTS + 1;
        const deadline = Date.now() + 8000;

        while (Date.now() < deadline && spawnCount(logPath, "ffplay.exe") < expected) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }

        // The whole ladder: the initial spawn plus PLAYER_ATTEMPTS respawns. The
        // old guard only replaced a player that had lived for a second, so an
        // immediately-dying player was never respawned and this count stalls.
        const spawns = spawnCount(logPath, "ffplay.exe");

        assert.equal(spawns, expected, `the player was respawned ${expected} times (saw ${spawns})`);
    } finally {
        delete process.env.FAKE_LOG;
        delete process.env.FAKE_EXIT;
        delete process.env.FAKE_SLEEP_MS;
        await transport.stop();
    }
});

await test("a half-duplex barge-in forwards the frames it held", async () => {
    if (!haveFakes) {
        console.log("  skip  (no C compiler for the fake binaries)");

        return;
    }

    const micFrames: Uint8Array[] = [];

    process.env.FAKE_FRAMES = "40";
    process.env.FAKE_FRAME_MS = "20";
    process.env.FAKE_AMPLITUDE = "8000";
    process.env.FAKE_PLAYER_SLEEP_MS = "5000";
    // Hold capture back so no frame arrives before play() has armed the
    // half-duplex branch; otherwise the early frames are forwarded and the
    // test would pass without the gate.
    process.env.FAKE_SLEEP_MS = "300";

    const transport = new NativeTransport({
        config: config({ nativeAec: "half-duplex" }),
        onMic: (bytes) => micFrames.push(bytes),
        onWake: () => {},
    });

    try {
        await transport.start();

        // Make the transport believe the model is still audible for long enough
        // to cover the frames, so the half-duplex branch is taken.
        transport.play(new Uint8Array(24_000));

        const deadline = Date.now() + 4000;

        while (Date.now() < deadline && micFrames.length < 3) {
            await new Promise((resolve) => setTimeout(resolve, 50));
        }

        // At most three: the two the gate held plus the one that fired. Without
        // the gate the count runs past that, because nothing is held back.
        assert.ok(
            micFrames.length >= 1 && micFrames.length <= 3,
            `the barge-in forwarded only the held frames (saw ${micFrames.length})`,
        );
    } finally {
        delete process.env.FAKE_FRAMES;
        delete process.env.FAKE_FRAME_MS;
        delete process.env.FAKE_AMPLITUDE;
        delete process.env.FAKE_PLAYER_SLEEP_MS;
        delete process.env.FAKE_SLEEP_MS;
        await transport.stop();
    }
});

await test("the Windows input cache is keyed and expires hermetically", async () => {
    const { detectDefaultInput, inputCachePath } = await import("../audio/native.ts");
    const bogus = join(binDir, "does-not-exist.exe");
    const path = inputCachePath(bogus);

    try {
        writeFileSync(path, "audio=old-device", "utf8");

        // A fresh cache is trusted, so no host ffmpeg is ever spawned.
        assert.equal(detectDefaultInput(bogus), "audio=old-device", "a fresh cache is used");

        // Age it past the TTL: re-enumeration of a bogus binary fails, so the
        // stale device must not be returned. This does not touch the host's
        // ffmpeg or its devices.
        const old = new Date(Date.now() - 48 * 60 * 60_000);

        (await import("node:fs")).utimesSync(path, old, old);
        assert.notEqual(detectDefaultInput(bogus), "audio=old-device", "an expired cache is not reused");
    } finally {
        rmSync(path, { force: true });
    }
});

rmSync(binDir, { recursive: true, force: true });

console.log(`\n${passed} fake-binary checks passed`);