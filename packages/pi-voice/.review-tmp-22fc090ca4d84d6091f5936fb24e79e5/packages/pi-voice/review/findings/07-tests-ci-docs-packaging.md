# Tests, CI, documentation and packaging

## What the suite does well

`npm test` runs five files and **179 checks pass** ([../evidence/npm-test.txt](../evidence/npm-test.txt)):

| File | Checks | Strength |
|---|---|---|
| `test/smoke.ts` | 98 | capability filtering, setup shaping, wire protocol, config normalization, completions, key order, lock basics, handle sequencing, NLMS |
| `test/lifecycle.ts` | 59 | real `VoiceController` against a fake Live server: start/stop cycles, double start, stop-during-start, reload rebind, idle gate, tools, locking, question TTL |
| `test/process.ts` | 5 | real parent → grandchild kill |
| `test/crashlog.ts` | 4 | crash trail basics |
| `test/sherpa.ts` | 13 | installer steps against a fake npm/download |

`test/ws-server.ts` is a genuine RFC 6455 server (handshake, masking, binary, 1009), which is why the lifecycle results are meaningful.

## Test gaps that let the P1s through

### Lifecycle / controller

- No test flips `enabled` to false and asserts the socket closed, the sink stopped and the lock released (LIFE-001).
- The stop-during-start test (`test/lifecycle.ts:624-630`) asserts the lock is released but not that a *third* process cannot take it in the window (LIFE-002).
- No test runs two install commands concurrently, or an install during a settings restart (LIFE-003).
- No test emits a Pi reply or approval after a stop/start cycle (LIFE-004) — a two-line test would have caught it.
- No test makes `sendUserMessage` reject (LIFE-005).
- No test uses a delayed-close fake server to prove the lock is held until the old socket is fully closed.
- No test covers `/voice sherpa` or `/voice asr` while already running.
- No TUI test covers empty, malformed or out-of-range numeric submissions (LIFE-011).
- No test makes `saveVoiceConfig()` fail and asserts the command/TUI report "not saved" (LIFE-012).

### Live transport

- No test for `resumable:false` (LIVE-001), repeated clean 1000 closes (LIVE-002), setup timeout followed by a fatal close (LIVE-003), or a configured-3.8 setup shape (LIVE-004).
- No coverage of `probeLiveModel`/`diagnoseLive`: constructor/send failures, timeout, error-frame parsing (LIVE-010).
- No test for tool-call cancellation, extended-thinking `turnComplete` vs `IDLE`, outbox overflow, or setup timeout (LIFE-007, LIVE-008, LIVE-009).
- Credential tests (`test/smoke.ts:587-599,668-706`) cover literal keys only, not `$VAR`/`${VAR}`/`env:`/command forms (LIVE-012).
- Setup-shape test (`test/smoke.ts:743-767`) covers default extended thinking only — not configured 3.8, unsupported levels, language codes or proactivity (LIVE-004/007).

### Audio / wake / processes

- The AEC test (`test/smoke.ts:827-873`) pushes exactly one 320-sample reference immediately before each mic frame — it cannot see AUDIO-001. The resampler test (`:895-897`) checks only output length.
- No fake-stream KWS test for reset/stale-result behaviour (AUDIO-002).
- No fake-recognizer ASR test for wake-before-endpoint, repeated identical phrases, endpoint ordering, or reset across sleep (AUDIO-003).
- `test/process.ts:79-109` kills a live parent; it does not cover parent-exits-first, `SIGINT`/`SIGTERM`, or Windows wrapper semantics (AUDIO-004/005).
- Native transport tests use a fake sink: no `start()`/`stop()` race, ffplay spawn failure, early ffplay exit, half-duplex prefix, or sustained-noise VAD test (AUDIO-006/009/010/011).
- No odd-length PCM + non-unity gain test (AUDIO-015), no Windows cache invalidation test (AUDIO-014), no probe device-release test (AUDIO-016).
- Installer tests (`test/sherpa.ts:291-330`) are single-download only: no concurrent KWS+ASR, no project-local cwd resolution, no npm-descendant timeout test (AUDIO-007/012/013).
- No negative wake corpus entries (`HEY UP`, `HEY PO`, `HEY P`) (AUDIO-017).

### Bridge / questions / security

- No dispatch test per autonomy level (BRIDGE-001), no aborted-run announcement test (BRIDGE-002), no parallel-tool test (BRIDGE-003).
- No hostile-payload question test (QUESTION-001), no `allowOther` coercion test (QUESTION-002), no id-truncation/redaction test (QUESTION-003).
- No redaction test for Basic auth, quoted structured assignments, cookies or connection strings (SEC-001), and none asserting redaction on replies/digests/`pi_status` (SEC-002).

### Coverage gaps by file

No direct coverage for `extension.ts`, `runtime.ts`, `tui.ts`, `probe.ts`, `state.ts`, `registry.ts`, `audio/kws.ts`, `audio/asr-wake.ts`; `commands.ts` and `audio/native.ts` are partial. Real Gemini, hardware audio and actual Sherpa inference remain manual integration risks.

## PACK-001 (P2) — No CI runs the pi-voice suite

**Evidence:** `.github/workflows/publish-keyrouter.yml:17-30` is the only workflow and targets `packages/pi-keyrouter` on Ubuntu.

**Impact:** the Windows-specific process-tree regressions that `test/process.ts:4-12` exists to prevent can ship with no automated Windows signal; the 24 type errors above are also invisible to CI.

**Fix direction:** add a `pi-voice` workflow with Linux/macOS/Windows jobs running `typecheck` + `npm test`, plus an `npm pack --dry-run` assertion.

## PACK-002 (P2) — The tarball omits LICENSE and CHANGELOG

**Evidence:** `package.json:25-30` (`files: ["*.ts","audio","bridge","live"]`), [../evidence/npm-pack-dry-run.txt](../evidence/npm-pack-dry-run.txt): 35 entries, README + sources + package.json only.

The repository has `/home/jery/all-projects/pi-monorepo/LICENSE` (MIT) and the package declares `"license": "MIT"`, but no license text ships. `CHANGELOG.md` is likewise excluded, so consumers of the published package get no version history.

**Fix direction:** add a package-local `LICENSE` (or include it via `files`), add `CHANGELOG.md`, and assert both in CI.

## DOC-001 (P3) — Documentation is stale

- `README.md:674` — `npm test   # smoke (98) + lifecycle (52) + sherpa (13)`: the lifecycle count is 59, and process/crashlog (5 + 4) are not mentioned. Actual total 179.
- `CHANGELOG.md:33` — "167 checks total".
- `README.md:52-58` — quick start shows only `/voice` and `/voice on`; the documented install path (`pi install npm:@jeryjs/pi-voice`) is missing, as is any statement that the package must be installed into Pi.
- `README.md:668` — "test/ smoke + lifecycle + installer suites" understates the five files.

**Fix direction:** generate the counts from the suite (or state them once), document installation, and add a docs check to CI.

## DEBT-001 (P3) — Tool schema/dispatch drift

**Evidence:** `bridge/tools.ts:87-128` (`voice_sleep`'s description references `voice_listen`, which is declared nowhere), `:234-237` (`pi_stop` and `voice_approve` are always declared and always enabled).

The model is told about a tool that does not exist, and the autonomy gate is described in prose rather than expressed in the schema (the root of BRIDGE-001).

**Fix direction:** generate the declarations from one source of truth and encode autonomy in the schema so the type system enforces it.
