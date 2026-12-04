# Suggested implementation plan (for a later session)

Ordered by dependency, not by severity: each phase leaves the tree shippable.

## Phase 0 — make the truth visible (½ day)

1. Add `typecheck` to `package.json` scripts and a CI workflow (Linux/macOS/Windows) running `typecheck` + `npm test` + `npm pack --dry-run` (PACK-001).
2. Add a `pack` assertion that the tarball contains `LICENSE` and `CHANGELOG.md`; add both files (PACK-002).
3. Fix the documentation counts and installation section (DOC-001).

**Gate:** CI is red on the current tree and turns green only when Phase 1 lands.

## Phase 1 — type-check to zero (1 day)

1. `oneOf` generic so union settings keep their types (`config.ts:198-204,228,243,255,256`).
2. `answerQuestion` result gains `freeText` (BRIDGE-004) and `bridge/tools.ts:284` compiles.
3. stdio tuples: narrow child types instead of `as ChildProcessWithoutNullStreams` (`audio/native.ts:285,774,873`, `test/process.ts`).
4. `VoiceRuntime.start(): Promise<StartResult>` (`runtime.ts:10`, `extension.ts:283`).
5. `voice` tool returns `details` and accepts the full handler signature (`extension.ts:597`).
6. `live/session.ts:775` optional reason.
7. Test-side: `tokenizeKeyword` narrowing, the config literal, typed-array generics.

**Gate:** `tsc --noEmit` clean for production and tests.

## Phase 2 — lifecycle correctness (2–3 days)

1. Single coalesced `runtime.restart(reason)`; route config changes, `/voice restart`, sherpa and asr through it (LIFE-003, LIFE-006, D2).
2. `enabled` becomes a real transition (LIFE-001).
3. One idempotent teardown with an ownership token; stop awaits the in-flight start (LIFE-002, D3, AUDIO-006).
4. Fix bridge listener lifetime across stop/start (LIFE-004).
5. Re-point `onConfigChange` on reload alongside `setAnswerRelay` (LIFE-009).
6. Apply or reject wake-phrase/sensitivity changes explicitly (LIFE-010); fix the numeric TUI empty-field case (LIFE-011); surface save failures (LIFE-012/CFG-001); back up a corrupt config (LIFE-013).

**Gate:** new lifecycle tests for each item; existing 59 lifecycle checks still pass.

## Phase 3 — Live transport (2 days)

1. Resumption `resumable:false` handling + persistence (LIVE-001).
2. Clean-close budget (LIVE-002); unify terminal states so a retry or `dormant` always follows (LIVE-003).
3. GoAway timer scoped to socket generation (LIVE-005).
4. Extended thinking vs idle (LIVE-008); outbox classification (LIVE-009).
5. JSON negotiation/protobuf failure surfaced (LIVE-006); `probe.ts` on the shared parser (LIVE-010, D5).
6. Verify 3.8 setup contract and encode it (LIVE-004); prune/derive capability fields (LIVE-007, D4).
7. Credential resolution via Pi's own resolver (LIVE-012).

**Gate:** fake-server tests for each; a 3.8 setup snapshot per supported model.

## Phase 4 — audio, wake and processes (3–4 days)

1. Process group kill by group id recorded at spawn; signal path uses the group (AUDIO-004, AUDIO-005).
2. AEC driven from a playback clock (AUDIO-001) — the largest single change; keep `half-duplex` as the fallback until ERLE is measured on real hardware.
3. Reset KWS/ASR state on wake and on streaming transitions (AUDIO-002, AUDIO-003).
4. ffplay respawn ladder with minimal-arg retry (AUDIO-009); `auto` engine fallback (AUDIO-008); project-local Sherpa resolution (AUDIO-007).
5. Half-duplex prefix retention (AUDIO-010); adaptive noise floor (AUDIO-011).
6. Per-target staging dirs (AUDIO-012); npm via managed spawn (AUDIO-013).
7. P3s: input cache TTL/invalidation (AUDIO-014), odd-byte carry (AUDIO-015), probe awaits device release (AUDIO-016), wake-match negatives (AUDIO-017).

**Gate:** the process suite runs on Windows CI; a real-hardware AEC session is recorded and measured.

## Phase 5 — bridge, questions, security (2 days)

1. Autonomy enforced in the schema and at dispatch (BRIDGE-001, DEBT-001).
2. `ask()` awaits the Pi promise; `pi_ask` reports failure (LIFE-005).
3. Per-run assistant text + aborted-run suppression (BRIDGE-002); `activeTool` as a map (BRIDGE-003).
4. Question parser hardening, `allowOther` validation, id immutability (QUESTION-001/002/003/004).
5. Central redaction at every egress boundary with the missing credential forms (SEC-001, SEC-002); loopback-only `ws://` (SEC-003); fenced prompt values (prompt-injection risk).

**Gate:** redaction corpus test (Basic auth, quoted JSON, cookies, connection strings) plus hostile-payload question tests.

## Phase 6 — lock and persistence (1–2 days)

1. Lock created via exclusive `wx` write, never renamed (LOCK-001).
2. Liveness/heartbeat-based staleness (LOCK-002); serialized takeover requests (LOCK-003).
3. Per-workspace state files or a locked update (STATE-001); `mode: 0o600` (STATE-002); corrupt-file backup + surfaced failures (STATE-003).

**Gate:** a deterministic two-writer test that fails before the fix and passes after.

## Phase 7 — structural refactor (optional, 3–5 days)

Split `controller.ts` per D1 behind an unchanged `VoiceController` facade; add explicit state enums (D8); narrow the Pi adapters (D6); unify the error-reporting path (D7).

**Gate:** the full suite passes unchanged, proving the refactor is behaviour-preserving.

## Cross-cutting acceptance criteria

- `typecheck`, `npm test` and `npm pack --dry-run` are green in CI on Linux, macOS and Windows.
- Every P1 has a regression test that fails on the current commit.
- No new `as unknown as` casts; new Pi API contact points go through the adapter module.
- README counts and install instructions are generated or asserted, not hand-typed.
