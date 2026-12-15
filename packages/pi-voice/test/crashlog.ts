/**
 * Crash-diagnostics tests.
 *
 * The bug these exist for: Pi exited 129 mid-sentence and left nothing behind.
 * 129 is `emergencyTerminalExit()`, which Pi runs for any uncaught error whose
 * `code` is EIO/EPIPE/ENOTCONN/ENOTTY — *before* its crash recorder — so a fatal
 * error and a genuinely dead terminal looked identical from the outside.
 *
 * The recorder lives on a path that only runs when the process is dying, so it is
 * easy to break without noticing. These checks prove it still writes a start
 * record, still collects the activity trail, and still records a stream error
 * without swallowing it.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crashTrail, crashTrailSnapshot, installCrashLog } from "../crashlog.ts";
import { log, warn } from "../util.ts";

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
    await fn();
    passed++;
    console.log("  ok  " + name);
}

interface Record {
    kind: string;
    version?: string;
    code?: string | number;
    stream?: string;
    message?: string;
    fatalToPi?: boolean;
    trail?: string[];
}

// A throwaway agent directory: the log path is derived from PI_SESSION_FILE, so
// these tests never touch the real <agentDir>/pi-voice-crash.log.
const agentDir = mkdtempSync(join(tmpdir(), "pi-voice-crash-"));

process.env.PI_SESSION_FILE = join(agentDir, "sessions", "project", "session.jsonl");

const logFile = join(agentDir, "pi-voice-crash.log");

function records(): Record[] {
    try {
        return readFileSync(logFile, "utf8")
            .split("\n")
            .filter((line) => line.trim() !== "")
            .map((line) => JSON.parse(line) as Record);
    } catch {
        return [];
    }
}

try {
    await test("installing the recorder writes a start record with the version", () => {
        installCrashLog({ voice: "Aoede" });

        const [start] = records();

        assert.equal(start?.kind, "start");
        assert.match(String(start?.version), /^\d+\.\d+\.\d+$/);
    });

    await test("the activity trail is kept with debug off", () => {
        log("live", "this line is not printed anywhere");
        warn("native", "and neither is this one");

        assert.deepEqual(crashTrailSnapshot(), [
            "live: this line is not printed anywhere",
            "warn native: and neither is this one",
        ]);
    });

    await test("a stream error is recorded and still reaches the other listeners", () => {
        // Pi installs its own listener; the recorder must not become the only one
        // (that would turn a crash into a silent swallow), so one is simulated.
        const seen: string[] = [];
        const other = (error: NodeJS.ErrnoException): void => {
            seen.push(String(error.code));
        };

        process.stderr.on("error", other);

        try {
            const error = new Error("write EIO") as NodeJS.ErrnoException;
            error.code = "EIO";
            process.stderr.emit("error", error);
        } finally {
            process.stderr.off("error", other);
        }

        assert.deepEqual(seen, ["EIO"], "the recorder must not swallow the error");

        const streamError = records().find((record) => record.kind === "stream-error");

        assert.equal(streamError?.stream, "stderr");
        assert.equal(streamError?.code, "EIO");
    });

    await test("a rejection is re-thrown only while the recorder is the sole listener", () => {
        // Pi installs its own handler in some modes, and another extension may too.
        // Once anyone else is listening, re-throwing here turns a rejection they
        // meant to log and continue into an uncaught exception that can end the
        // session.
        const other = (): void => {};

        process.on("unhandledRejection", other);

        try {
            assert.doesNotThrow(() => {
                process.emit("unhandledRejection", new Error("handled elsewhere"));
            }, "with another listener the recorder must not re-throw");
        } finally {
            process.off("unhandledRejection", other);
        }

        // Alone again it must still re-throw: that is what keeps a fatal rejection
        // fatal instead of downgrading every crash to a log line.
        assert.throws(
            () => {
                process.emit("unhandledRejection", new Error("unhandled"));
            },
            /unhandled/,
            "as the sole listener it still re-throws",
        );

        assert.ok(
            records().some((record) => record.kind === "unhandled-rejection" && record.message === "handled elsewhere"),
            "the rejection is recorded either way",
        );
    });

    await test("the trail is capped so a long session cannot bloat the log", () => {
        for (let i = 0; i < 500; i++) {
            crashTrail(`frame ${i}`);
        }

        const trail = crashTrailSnapshot();

        assert.equal(trail.length, 200);
        assert.equal(trail.at(-1), "frame 499");
    });
} finally {
    rmSync(agentDir, { recursive: true, force: true });
}

console.log(`\n${passed} crash-log checks passed`);
