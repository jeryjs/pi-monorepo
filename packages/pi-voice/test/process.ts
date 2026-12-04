/**
 * Process-lifetime tests for the audio transport.
 *
 * The bug these exist for: `child.kill()` only signals the process Node spawned.
 * On Windows that is usually a shim (chocolatey's `ffmpeg.exe` launches the real
 * `ffmpeg.exe` as its own child), so killing it orphaned the real binary with the
 * microphone still open. Every `/voice off` and every settings-driven restart
 * leaked another ffmpeg/ffplay pair, and the next start failed with "device busy".
 *
 * These tests spawn a real parent → grandchild chain and assert both are gone, so
 * they fail on Windows if `killTree` stops using a tree-aware kill. They use
 * `node` itself as the payload, so they need no ffmpeg.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { STDIO_IN_PIPE, absorbPipeErrors, killAllManaged, killTree, managedPids, spawnManaged } from "../audio/process.ts";

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
    await fn();
    passed++;
    console.log("  ok  " + name);
}

/** A parent node process that itself spawns a long-lived grandchild. */
function spawnChain(): { parent: ReturnType<typeof spawnManaged>; grandchildPid: number } {
    const script = `
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
        console.log(JSON.stringify({ grandchild: child.pid }));
        setTimeout(() => {}, 60000);
    `;
    const parent = spawnManaged(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    return { parent, grandchildPid: -1 };
}

function alive(pid: number): boolean {
    if (!Number.isFinite(pid) || pid <= 0) {
        return false;
    }

    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
}

async function waitFor(predicate: () => boolean, timeoutMs = 8000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        if (predicate()) {
            return true;
        }

        await new Promise((resolve) => setTimeout(resolve, 100));
    }

    return predicate();
}

// ---------------------------------------------------------------------------

await test("spawnManaged tracks the child and forgets it once it exits", async () => {
    const child = spawnManaged(process.execPath, ["-e", "setTimeout(() => {}, 300)"], { stdio: "ignore" });

    assert.ok(typeof child.pid === "number" && child.pid > 0, "expected a pid");
    assert.ok(managedPids().includes(child.pid as number), "child should be tracked");

    await waitFor(() => !managedPids().includes(child.pid as number));
    assert.equal(managedPids().includes(child.pid as number), false, "child should be untracked after exit");
});

await test("killTree takes the grandchildren too", async () => {
    const { parent } = spawnChain();

    // Read the grandchild pid the parent printed.
    let buffer = "";
    const grandchildPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no grandchild pid; saw ${JSON.stringify(buffer)}`)), 8000);

        parent.stdout?.on("data", (chunk: Buffer) => {
            buffer += chunk.toString();

            const match = buffer.match(/\{"grandchild":(\d+)\}/);

            if (match) {
                clearTimeout(timer);
                resolve(Number(match[1]));
            }
        });
    });

    assert.ok(alive(parent.pid as number), "parent should be running");
    assert.ok(alive(grandchildPid), `grandchild ${grandchildPid} should be running`);

    killTree(parent);

    assert.equal(
        await waitFor(() => !alive(parent.pid as number) && !alive(grandchildPid)),
        true,
        `parent ${parent.pid} / grandchild ${grandchildPid} should both be gone`,
    );
});

await test("killTree still reaps a grandchild whose wrapper already exited", async () => {
    // A shim that backgrounds the real binary exits immediately, leaving the real
    // child holding the microphone. killTree used to return early for an exited
    // child, so the grandchild survived every /voice off. POSIX only: Windows has
    // no process group to signal and relies on taskkill /T while the shim lives.
    if (process.platform === "win32") {
        console.log("  skip  (POSIX groups only; Windows relies on taskkill while the shim lives)");

        return;
    }

    // The wrapper must exit first, the way a shim does, leaving the grandchild
    // holding the device. `process.exit` is explicit: a detached child that has
    // spawned anything keeps running long enough that the test cannot rely on the
    // script simply falling off the end.
    const script = `
        const { spawn } = require("node:child_process");
        const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
        console.log(JSON.stringify({ grandchild: child.pid }));
        process.exit(0);
    `;
    // stdout must be a pipe: the pid is read from it. With "ignore" the stream is
    // null, so this test could only ever pass on Windows, where it is skipped.
    const parent = spawnManaged(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    let buffer = "";
    const grandchildPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no grandchild pid; saw ${JSON.stringify(buffer)}`)), 8000);

        parent.stdout?.on("data", (chunk: Buffer) => {
            buffer += chunk.toString();

            const match = buffer.match(/\{"grandchild":(\d+)\}/);

            if (match) {
                clearTimeout(timer);
                resolve(Number(match[1]));
            }
        });
    });

    // The wrapper exits first, the way a shim does.
    await waitFor(() => parent.exitCode !== null || parent.signalCode !== null);
    assert.equal(parent.exitCode !== null || parent.signalCode !== null, true, "the wrapper exited");
    assert.ok(alive(grandchildPid), `grandchild ${grandchildPid} outlived the wrapper`);

    killTree(parent);

    assert.equal(
        await waitFor(() => !alive(grandchildPid)),
        true,
        `grandchild ${grandchildPid} should be gone with its wrapper's group`,
    );
});

await test("killAllManaged clears the registry and every child", async () => {
    const first = spawnManaged(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const second = spawnManaged(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });

    assert.equal(managedPids().length >= 2, true, "both children should be tracked");

    killAllManaged();

    assert.deepEqual(managedPids(), [], "registry should be empty");
    assert.equal(await waitFor(() => !alive(first.pid as number) && !alive(second.pid as number)), true, "both should be gone");
});

await test("killTree on an already-exited child is a no-op", () => {
    const child = spawnManaged(process.execPath, ["-e", "0"], { stdio: "ignore" });

    assert.doesNotThrow(() => killTree(child));
    assert.doesNotThrow(() => killTree(child));
});

await test("a write into a killed child's stdin is absorbed, not an uncaught EPIPE", async () => {
    // The bug: `flush()` (barge-in) hard-kills ffplay while the model's audio frames
    // keep arriving. The write into the pipe it left behind fails with EPIPE, which
    // Node reports asynchronously as an `'error'` event — an event with no listener
    // becomes an uncaughtException, and Pi answers *any* uncaught EPIPE with
    // `process.exit(129)` because it reads it as a dead terminal. The whole session
    // died with no message. This asserts the listener absorbs it.
    const uncaught: unknown[] = [];
    const safety = (error: unknown): void => {
        uncaught.push(error);
    };

    process.on("uncaughtException", safety);

    try {
        // Exactly the player's shape: stdin is a pipe, stdout/stderr are not.
        const child = spawnManaged(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: STDIO_IN_PIPE });
        let reported: NodeJS.ErrnoException | undefined;

        absorbPipeErrors(child.stdin, (error) => {
            reported = error;
        });

        killTree(child);
        await waitFor(() => child.exitCode !== null || child.signalCode !== null || !child.stdin.writable);

        // The pipe still looks writable for a tick after the reader dies, which is
        // exactly the window the barge-in crash lived in. Keep writing until the
        // failure surfaces (a synchronous throw counts too: it is the same EPIPE).
        for (let attempt = 0; attempt < 50 && !reported; attempt++) {
            try {
                child.stdin.write(Buffer.alloc(8192));
            } catch {
                break;
            }

            await new Promise((resolve) => setTimeout(resolve, 100));
        }

        assert.deepEqual(uncaught, [], `no uncaught exception may escape: ${String(uncaught[0])}`);
    } finally {
        process.off("uncaughtException", safety);
    }
});

// ---------------------------------------------------------------------------

killAllManaged();

console.log(`\n${passed} process checks passed`);
