/**
 * Crash diagnostics for the failure that leaves no trace.
 *
 * The field crash: the voice assistant is talking, the whole Pi process dies with
 * exit code `129`, nothing is printed, and `~/.pi/agent/crashes.json` stays empty.
 *
 * 129 is not a signal here, it is Pi's own `emergencyTerminalExit()`: Pi treats
 * **any** uncaught error whose `code` is `EIO` / `EPIPE` / `ENOTCONN` / `ENOTTY`
 * as a dead terminal and calls `process.exit(129)` — deliberately *before* its
 * crash recorder, which is why nothing is reported. So the crash is always one of:
 *
 *   1. an `'error'` event on `process.stdin` / `stdout` / `stderr`, or
 *   2. an uncaught exception whose `code` is one of those four — which can come
 *      from anything we own: a child pipe, a socket, a stream.
 *
 * Neither shows up anywhere, so this module records enough to tell them apart the
 * next time it happens: a short ring buffer of voice activity (fed by `log()` /
 * `warn()` and by the transport), plus the streams, the uncaught error and the
 * exit code. One `appendFileSync` per event on a path that only runs when
 * something is already terminal — it cannot change the outcome, and it never
 * throws into the caller.
 *
 * `uncaughtExceptionMonitor` is used instead of an `uncaughtException` listener
 * because it runs for every uncaught error regardless of who handles it, and
 * cannot swallow the crash.
 */

import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** How much voice history to keep. The tail is what matters. */
const TRAIL_LIMIT = 200;

/** One trail line is clipped to this, so a stray payload cannot bloat the file. */
const TRAIL_CHAR_LIMIT = 400;

const trail: string[] = [];
let installed = false;
let file: string | undefined;

/**
 * Survives `/reload`.
 *
 * A reload evaluates this module again, which would add a second set of process
 * listeners on every reload (doubling every record). The flag lives on globalThis
 * so the oldest instance stays the only recorder.
 */
const INSTALLED = Symbol.for("pi-voice.crash-log.installed");

/** The package version, so a crash log can be matched to a release. */
function version(): string {
    try {
        const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version?: string };

        return pkg.version ?? "0.0.0";
    } catch {
        return "0.0.0";
    }
}

function resolveFile(): string {
    // `<agentDir>/pi-voice-crash.log`: the same directory Pi keeps `crashes.json`
    // in. PI_SESSION_FILE is `<agentDir>/sessions/<project>/<file>.jsonl`.
    const session = process.env.PI_SESSION_FILE?.trim();

    if (session) {
        try {
            return join(dirname(dirname(dirname(session))), "pi-voice-crash.log");
        } catch {
            // fall through to the default
        }
    }

    return join(homedir(), ".pi", "agent", "pi-voice-crash.log");
}

/** Append one record. Best-effort: diagnostics must never throw. */
function record(entry: Record<string, unknown>): void {
    try {
        file ??= resolveFile();
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(
            file,
            JSON.stringify({
                at: new Date().toISOString(),
                pid: process.pid,
                cwd: process.cwd(),
                ...entry,
                trail: [...trail],
            }) + "\n",
            "utf8",
        );
    } catch {
        // A broken log is not worth a second failure.
    }
}

/** Add one line to the activity trail (kept regardless of the debug setting). */
export function crashTrail(event: string): void {
    const line = event.length > TRAIL_CHAR_LIMIT ? event.slice(0, TRAIL_CHAR_LIMIT) + "\u2026" : event;

    trail.push(line);

    if (trail.length > TRAIL_LIMIT) {
        trail.splice(0, trail.length - TRAIL_LIMIT);
    }
}

/** The trail as it stands, for `/voice status` and tests. */
export function crashTrailSnapshot(): string[] {
    return [...trail];
}

/** The last recorded crash, so `/voice diagnose` can report it. */
export function lastCrash(): { at: string; kind: string; code?: string | number; message?: string; path: string } | undefined {
    try {
        const path = file ?? resolveFile();
        const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "");

        // Newest first, and stop at our own start record: a live process must not
        // report the previous run's death, and its own death is recorded last.
        for (let i = lines.length - 1; i >= 0; i--) {
            const entry = JSON.parse(lines[i]) as Record<string, unknown>;
            const kind = String(entry.kind ?? "?");

            if (kind === "start") {
                return undefined;
            }

            if (!["exit", "uncaught-exception", "stream-error", "unhandled-rejection"].includes(kind)) {
                continue;
            }

            return {
                at: String(entry.at ?? ""),
                kind: String(entry.kind ?? "?"),
                code: entry.code as string | number | undefined,
                message: entry.message as string | undefined,
                path,
            };
        }
    } catch {
        // no log yet, or an unreadable one
    }

    return undefined;
}

/**
 * Install the recorders. Idempotent; called once when the extension loads.
 *
 * The stream listener is installed *in addition* to Pi's own. When it is the only
 * listener on a stream (a Pi mode that installs none), the error is re-thrown on a
 * later tick so this can never turn a crash into a silent swallow.
 */
export function installCrashLog(details: Record<string, unknown> = {}): void {
    const global = globalThis as unknown as Record<symbol, boolean>;

    if (installed || global[INSTALLED]) {
        return;
    }

    installed = true;
    global[INSTALLED] = true;

    record({ kind: "start", version: version(), ...details });

    const streams: [string, NodeJS.EventEmitter][] = [
        ["stdin", process.stdin],
        ["stdout", process.stdout],
        ["stderr", process.stderr],
    ];

    for (const [name, stream] of streams) {
        const listener = (error: NodeJS.ErrnoException): void => {
            record({ kind: "stream-error", stream: name, code: error.code, message: error.message, stack: error.stack });

            if (stream.listenerCount("error") <= 1) {
                // Nobody else was going to handle it; keep the default behaviour.
                process.nextTick(() => {
                    throw error;
                });
            }
        };

        try {
            stream.prependListener("error", listener);
        } catch {
            // stream without events; ignore
        }
    }

    process.on("uncaughtExceptionMonitor", (error: NodeJS.ErrnoException, origin: string) => {
        record({
            kind: "uncaught-exception",
            origin,
            code: typeof error?.code === "string" ? error.code : undefined,
            message: error?.message ?? String(error),
            stack: error?.stack,
            // Pi's interactive mode turns exactly these into `process.exit(129)`.
            fatalToPi: typeof error?.code === "string" && ["EIO", "EPIPE", "ENOTCONN", "ENOTTY"].includes(error.code),
        });
    });

    process.on("unhandledRejection", (reason: unknown) => {
        const error = reason as NodeJS.ErrnoException | undefined;

        record({
            kind: "unhandled-rejection",
            code: typeof error?.code === "string" ? error.code : undefined,
            message: error?.message ?? String(reason),
            stack: error?.stack,
        });

        // Adding the first listener replaces Node's default
        // `--unhandled-rejections=throw`, which would silently downgrade every
        // rejection crash in Pi to a log line, so re-throw and let Pi's
        // uncaught-exception handler run (a rejection carrying EPIPE then gets
        // recorded by both of us).
        //
        // Only while we are the *only* listener: once another extension has
        // installed its own handler, throwing here would turn every rejection it
        // meant to log and continue into an uncaught exception. The stream-error
        // listener above makes the same check.
        if (process.listenerCount("unhandledRejection") <= 1) {
            throw reason;
        }
    });

    process.on("exit", (code: number) => {
        // 0 is the normal way out; anything else is the crash we are hunting.
        if (code !== 0) {
            record({ kind: "exit", code });
        }
    });
}
