/**
 * Child-process lifetime for the audio transport.
 *
 * `child.kill()` only signals the process Node spawned. On Windows that is often
 * a shim (a chocolatey/`scoop`/winget wrapper named `ffmpeg.exe` that launches
 * the real `ffmpeg.exe` as its own child), so killing it orphaned the real
 * process with the microphone still open: ffmpeg/ffplay accumulated after every
 * `/voice off`, `/voice restart` and settings change, and the next start hit
 * "device busy".
 *
 * Everything the transport spawns is therefore (a) spawned with its own process
 * group on POSIX, (b) killed as a tree, and (c) registered here so a crash or an
 * unexpected exit still reaps it.
 */

import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess, ChildProcessByStdio, SpawnOptionsWithoutStdio, StdioPipe } from "node:child_process";
import type { Readable, Writable } from "node:stream";

/**
 * Node's `StdioPipe` omits `"ignore"`, but both `spawn` and `spawnSync` accept it at
 * runtime — it is how the capture and player paths avoid a pipe nothing reads.
 * These aliases keep that gap in one place instead of an unsound
 * `as ChildProcessWithoutNullStreams` at every call site.
 */
export type ManagedStdio = StdioPipe | "ignore";

/**
 * Stdio tuple for a child whose stdin is a pipe we write PCM into.
 *
 * `as const` keeps the tuple immutable and exact, so the overloads below can
 * promise `stdin: Writable` and `stdout: null` — the shape Node actually produces.
 */
export const STDIO_IN_PIPE = ["pipe", "ignore", "pipe"] as const;

/** Stdio tuple for a child that only produces output (capture, probes). */
export const STDIO_OUT_PIPE = ["ignore", "pipe", "pipe"] as const;

/** Stdio for a child whose streams are all unused. */
export const STDIO_IGNORE = "ignore" as const;

/** Pids we spawned and have not confirmed dead yet. */
const managed = new Map<number, ChildProcess>();

let exitHookInstalled = false;

function installExitHook(): void {
    if (exitHookInstalled) {
        return;
    }

    exitHookInstalled = true;

    // Synchronous: an async kill would not be awaited by "exit". This is the net
    // that catches a Pi crash or a `/reload` that drops the transport.
    process.once("exit", () => {
        for (const child of managed.values()) {
            killTree(child);
        }
    });
}

/**
 * Spawn a long-lived child with the house rules applied:
 *
 * - POSIX: `detached` puts the child in its own process group so the whole group
 *   can be signalled at once (ffmpeg spawns threads, not children, but shims do
 *   spawn children).
 * - Windows: left attached; tree removal goes through `taskkill /T`.
 * - Tracked, so `killAllManaged()` and the `exit` hook can reap it.
 */
/** Spawn options that may name `"ignore"` in any position. */
export type ManagedSpawnOptions = Omit<SpawnOptionsWithoutStdio, "stdio"> & {
    stdio?: ManagedStdio | readonly ManagedStdio[];
};

/**
 * Spawn a child that only reads from its stdin (the player).
 *
 * The overloads are what keep the return type honest: `ChildProcessWithoutNullStreams`
 * promised three live streams even for `stdio: "ignore"`, which type-checked
 * `child.stdout.on(...)` on a child whose stdout is `null`.
 */
export function spawnManaged(
    command: string,
    args: string[],
    options: ManagedSpawnOptions & { stdio: typeof STDIO_IN_PIPE },
): ChildProcessByStdio<Writable, null, Readable>;

/** Spawn a child that only writes to its stdout/stderr (capture, probes). */
export function spawnManaged(
    command: string,
    args: string[],
    options: ManagedSpawnOptions & { stdio: typeof STDIO_OUT_PIPE },
): ChildProcessByStdio<null, Readable, Readable>;

/** Spawn a child with any other stdio; the streams are nullable. */
export function spawnManaged(
    command: string,
    args: string[],
    options: ManagedSpawnOptions,
): ChildProcess;

export function spawnManaged(
    command: string,
    args: string[],
    options: ManagedSpawnOptions,
): ChildProcessByStdio<Writable | null, Readable | null, Readable | null> {
    installExitHook();

    // The only cast bridging `ManagedStdio` back to Node's narrower `StdioPipe`.
    // The overloads above, not this assertion, decide what callers may assume.
    const child = spawn(command, args, {
        ...options,
        // A new process group is what makes the POSIX group kill possible. On
        // Windows `detached` would instead create a new console (and break the
        // console-signal behaviour we rely on), so it stays attached there.
        detached: process.platform !== "win32",
    } as SpawnOptionsWithoutStdio) as ChildProcessByStdio<Writable | null, Readable | null, Readable | null>;

    if (typeof child.pid === "number") {
        managed.set(child.pid, child);
        child.once("close", () => managed.delete(child.pid as number));
        child.once("error", () => managed.delete(child.pid as number));
    }

    return child;
}

/**
 * Stop tracking a child without killing it (the caller already reaped it).
 */
export function forgetManaged(child: ChildProcess): void {
    if (typeof child.pid === "number") {
        managed.delete(child.pid);
    }
}

/**
 * Kill a child *and everything it spawned*, best-effort and synchronously.
 *
 * Windows: `taskkill /T /F` walks the live tree, which is the only way to reach a
 * grandchild that Node has no handle on. POSIX: signal the process group.
 */
export function killTree(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): void {
    const pid = child.pid;

    if (typeof pid !== "number") {
        forgetManaged(child);

        return;
    }

    // A wrapper that launched the real binary in the background can exit while its
    // child lives on, so "the child has exited" does not mean "the tree is gone".
    const exited = child.exitCode !== null || child.signalCode !== null;

    if (process.platform === "win32") {
        // taskkill /T needs a live pid to walk, so there is nothing to do for a
        // wrapper that already exited; Windows shims are handled while they run.
        if (!exited) {
            try {
                spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
                    stdio: "ignore",
                    windowsHide: true,
                    timeout: 10_000,
                });
            } catch {
                // taskkill missing or refused: fall back to the direct signal below.
            }
        }
    } else {
        try {
            // Negative pid = the whole process group (see spawnManaged's `detached`).
            // Attempted even after the leader exited: the group outlives it, and a
            // reused pid is the accepted risk — the group id is only valid while the
            // group exists, and ESRCH just means there is nothing left to signal.
            process.kill(-pid, signal);

            forgetManaged(child);

            return;
        } catch {
            // No group (spawned elsewhere, or already reaped): signal the child.
        }
    }

    if (exited) {
        forgetManaged(child);

        return;
    }

    try {
        child.kill(signal);
    } catch {
        // already gone
    }
}

/**
 * Absorb errors from a child's stdin pipe (the playback path).
 *
 * Writing PCM into a child that just died can fail with `EPIPE`, and on POSIX that
 * arrives *asynchronously* as an `'error'` event on the pipe — not as a throw — so
 * the `try { child.stdin.write(…) } catch` in `play()` cannot see it. An `'error'`
 * event with no listener becomes an `uncaughtException`, and Pi treats **any**
 * uncaught error whose code is `EIO`/`EPIPE`/`ENOTCONN`/`ENOTTY` as a dead terminal:
 * `emergencyTerminalExit()` → `process.exit(129)`, no message, no crash report, the
 * whole session gone (`isDeadTerminalError` in Pi's interactive mode).
 *
 * Barge-in is the routine way to produce that: `flush()` kills ffplay (a tree kill,
 * so the pipe closes hard) while the model's audio frames keep landing. Windows
 * happens to drop writes into a dead pipe silently, so this is defensive there, but
 * the pipe is still the one stream in the audio path that nothing listened to.
 *
 * The child's own `exit`/`close` handlers decide what happens next (respawn), so
 * this listener only reports — it never throws.
 */
export function absorbPipeErrors(
    stream: NodeJS.WritableStream | null | undefined,
    report: (error: NodeJS.ErrnoException) => void,
): void {
    stream?.on("error", (error: NodeJS.ErrnoException) => {
        try {
            report(error);
        } catch {
            // Reporting must never re-arm the same crash.
        }
    });
}

/** Pids still tracked. Used by the leak test and `/voice status`. */
export function managedPids(): number[] {
    return [...managed.keys()];
}

/** Reap every tracked child. Called by the exit hook and by tests. */
export function killAllManaged(): void {
    for (const child of [...managed.values()]) {
        killTree(child);
    }

    managed.clear();
}
