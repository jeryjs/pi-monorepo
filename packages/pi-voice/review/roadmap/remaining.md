# Remaining work plan

Written after the 0.9.0 release was tagged and pushed. Nothing here is a
confirmed defect in the shipped code — this is the debt the release itself
created.

## Why this exists

The audit's original complaint was test debt. The fix landed 20 confirmed
defects **without a regression test for any of them**, and the new
`features/` modules have no direct tests at all. That is the same shape of
debt the review started with, so it gets closed before anything else.

Verified by grepping `test/` for each fix's identifying symbol: all 20
return zero hits.

## Scope

**In:** regression tests for the 20 untested fixes, direct tests for the
five feature modules, and release hygiene.

**Out (needs something this machine does not have):** real-hardware AEC
ERLE, Sherpa native finalizers, live Gemini contract truth, Windows job
objects for AUDIO-004.

## Phase R1 — pure logic, no I/O (½ day)

Every item here is a function or a branch that can be driven directly.

| Item | Test shape |
|---|---|
| AUDIO-015 | `scalePcm16` + the carry: feed an odd-length chunk, assert the next chunk completes the sample |
| AUDIO-011 | `#handleFrame` is private — drive the noise floor through the transport with a fake sink, or extract the floor update |
| AUDIO-006 | start/stop race: a transport whose probe is held, stop it, assert it never spawns |
| QUESTION-001 | a throwing getter rejects the request (already covered) — add the *revoked* accessor case |
| QUESTION-002 | non-boolean `allowOther` rejects (already covered) — add `"false"`/`0`/`null` |
| QUESTION-004 | reason-specific withdrawal text (already covered) — add `reload` |
| LOCK-003 | two concurrent `requestTakeover` calls, exactly one returns true |
| STATE-001 | two interleaved `savePersistedHandle` calls, both workspaces survive |
| STATE-002 | the state file is `0600` after a write |
| STATE-003 | a corrupt state file is renamed `.bak` and the next write succeeds |
| SEC-003 | `liveSocketUrl` throws for `ws://` non-loopback, allows loopback |
| LIVE-006 | `isUnsupportedBinaryFrame` + `#handleData` failing loudly on a binary frame |
| BRIDGE-003 | two parallel `tool_execution_start`, one `end` — the other is still listed |
| BRIDGE-002 | `agent_start` → `agent_settled` with no assistant text announces nothing |

**Gate:** each test fails on the pre-fix commit and passes after; 204 → ~218 checks.

## Phase R2 — process and FFI edges (1 day)

These need a fake binary or a real child, but no hardware.

| Item | Test shape |
|---|---|
| AUDIO-009 | a player that exits immediately, respawned on the ladder, error after `PLAYER_ATTEMPTS` |
| AUDIO-010 | half-duplex barge-in keeps and sends the held prefix |
| AUDIO-012 | two concurrent `fetchModel` calls get distinct staging directories |
| AUDIO-013 | the npm timeout kills the whole tree (a shell that backgrounds a child) |
| AUDIO-014 | the input cache is keyed by ffmpeg and expires; `invalidateDefaultInput` clears it |
| AUDIO-016 | `probeMic` resolves only after the child's `close` |

**Gate:** the process suite grows from 6 to ~10 checks and still passes on Windows.

## Phase R3 — direct tests for features/ (½ day)

The five modules are only exercised indirectly through the controller, so a
regression inside one is hard to localise.

- `QuestionRegistry`: present/withdraw/expire/answer, the 8-prompt cap, duplicate ids.
- `NoticeQueue`: hold-then-flush, the 4 s mute cap, the 2.5 s defer cap.
- `StatusBar`: the 110 ms throttle, the silence verdict, reset.
- `acquireOwnership`: the busy refusal, the takeover timeout, the withdrawal.

**Gate:** one test file per module, each runnable without the fake Live server.

## Phase R4 — release hygiene (DONE)

1. **Stale remote.** `origin` still points at
   `github.com/jeryjs/pi-keyrouter.git`, which now redirects to
   `pi-monorepo`. Update it so pushes stop printing the "repository moved"
   warning.
2. **Tarball assertion is manual.** `features/` was missing from `files`
   and shipped broken until it was caught by hand. Either re-add the CI
   check that asserts the tarball contents, or add an `npm run pack:check`
   script that does it locally.
3. **Review verdict is stale.** `review/findings/00-consolidated-register.md`
   still reads as an open BLOCK audit. Add the resolution banner that
   `review/README.md` already carries.

**Gate:** a fresh clone can run `npm run pack:check` and get a green result.

## Status

The original count of 20 was wrong: **27** fixes shipped in 0.9.0 without an
exact regression assertion. The seven the first pass omitted (AUDIO-007/008,
LIVE-009/010, LIFE-009/011/012) are now covered too.

- **R1 — DONE**: pure-logic fixes, plus the seven omissions.
- **R2 — PARTIAL**: staging path, input cache (keying and TTL), the ffplay
  ladder (AUDIO-009), the barge-in gate (AUDIO-010) and STATE-001 covered.
  `test/fakebin.ts` adds a compiled fake ffmpeg/ffplay (`test/fixtures/fake-ff.c`,
  gcc required, skips cleanly without one):
  - AUDIO-009 **mutation-proven**: reverting the ladder to the old
    "lived for a second" guard yields 2 player spawns instead of 6.
  - AUDIO-014 **mutation-proven**: relaxing the TTL to 365 days returns the
    stale device.
  - AUDIO-016 **not proven**: the fake-binary check asserts the child is
    reaped before `probeMic` resolves, but reverting the `await close` still
    passes, because the kill completes during the caller's `await`. Kept as a
    smoke-level assertion.
  - AUDIO-006 **not covered**: reaching the guard needs the ASR branch, and
    `NativeAsrWakeSpotter.create` does not settle without the real sherpa
    addon, so the window cannot be opened hermetically.
  - AUDIO-012 is covered by `stagingPath` uniqueness in `test/smoke.ts`;
    AUDIO-013's tree kill is covered indirectly by the AUDIO-004
    process-group test (its 15-minute timeout is a hard-coded constant, not
    injectable).
- **R3 — DONE**: direct checks for all five feature modules (including
  `features/session.ts`) in `test/features.ts`.
- **R4 — DONE**: remote fixed, `pack:check` added, register banner added.

Suite: **253** checks at HEAD (131 smoke + 71 lifecycle + 6 process + 4
crashlog + 13 sherpa + 24 feature + 4 fake-binary), green on **Windows and
Debian 13** (`ssh jery@latitude`, bun 1.4.4, Node 26.13.1, gcc 12). The
immutable tag `pi-voice@0.9.0` has 204. `typecheck` 0 errors on both.

The Linux run is what proved the definition of done was not actually met:
`lifecycle.ts` needed a real Google API key, `process.ts` spawned with
`stdio: "ignore"` and kept its wrapper alive, and the input-cache check is
Windows-only. All four were test bugs, not product bugs.

## Order and conflicts

R1 → R2 → R3 are independent; R4 touches only docs and `package.json`
scripts, so it can go first or last. No phase touches production code
except AUDIO-011, which may need the floor update extracted to be testable
— do that as part of R1, not separately.

## Definition of done

- `npm run typecheck` clean, `npm test` green on Windows and Linux.
- Every fix in the 0.9.0 changelog has a test that fails without it.
- `npm run pack:check` green.
- No new `as unknown as` casts; new Pi API contact points go through the
  adapter module.