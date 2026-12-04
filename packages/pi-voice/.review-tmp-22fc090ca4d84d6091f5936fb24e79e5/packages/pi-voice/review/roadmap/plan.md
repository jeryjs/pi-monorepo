# Implementation plan (verified against the working tree)

Written after re-checking every audit finding against `Y:/All-Projects/pi/packages/pi-voice`
(Windows, git root `Y:/All-Projects/pi`, HEAD `d20c192`). The audit in `../findings/`
was performed against a **different checkout** (`/home/jery/all-projects/pi-monorepo`,
Linux) and the two have diverged. This plan supersedes `implementation-plan.md` from the
audit; that file is kept as evidence.

## Scope of this session (decided)

**P1 only** — the 16 confirmed blockers. Phases 0–6 below contain P1 work only;
P2/P3 items and the Phase 7 refactor are explicitly out of scope and stay in
`../findings/` for a later session.

Two consequences:

- Phase 0 is trimmed to what BUILD-001 actually needs (a `typecheck` script and a
  pinned compiler). The CI workflow and the LICENSE/CHANGELOG packaging fixes are
  **P2** (PACK-001/PACK-002) and are deferred.
- The AEC strategy is decided: **full fix**, driving the reference from a real
  playback clock (D-b resolved).

## Verification result

### Confirmed still broken here (16)

| ID | Status | Note |
|---|---|---|
| LIFE-001 | broken | `enabled` absent from both `restartKeys` and `setupKeys` |
| LIFE-002 | broken | `stop()` calls `#teardown` twice, `releaseLock` has no ownership token |
| LIFE-003 | broken | `commands.ts` does raw `stop()`/`start()`; only `extension.ts` coalesces |
| LIFE-004 | broken | `dispose()` clears listeners; `#wireBridge` early-returns on `#wiredBridge` |
| LIFE-005 | broken | `ask()` casts `sendUserMessage` to `=> void` |
| LIVE-002 | broken | `if (!clean) this.#attempt++` — clean 1000 closes never count |
| AUDIO-001 | broken | reference pushed at enqueue time; `#playingUntil` already knows the backlog |
| AUDIO-002 | broken | no `reset()` after a keyword; no fired-flag |
| AUDIO-003 | broken | `#firedInSegment` survives; pre-roll replay extends the same segment |
| AUDIO-004 | broken | `killTree` early-returns when the wrapper already exited |
| LOCK-001 | broken | creator `openSync(wx)` → `closeSync` → later `writeLock` rename |
| LOCK-002 | broken | `STALE_AFTER_MS = 12h` applied even when `isAlive(pid)` |
| BRIDGE-001 | broken | `pi_ask` has no autonomy gate ( `pi_stop` does ) |
| SEC-001 | broken | no Basic-auth, quoted-JSON, cookie, key-block or connection-string coverage |
| SEC-002 | broken | no redaction in `digest`, `recentMessages`, `pi_status`, `agentReplyNotice` |
| BUILD-001 | broken | 24 tsc errors, no `typecheck` script, no CI for this package |

### Already fixed / not reproducible here (4) — do not "fix" these

- **LIVE-001** resumption flag read backwards → already correct: `resumable !== false`
  advances the handle, otherwise clears it and emits `handleInvalid`.
- **LIVE-003** setup-timeout-then-fatal strand → mitigated: `#fail` arms the reconnect
  timer, and `#scheduleReconnect` early-returns when a timer is already armed.
- **LIVE-004** 3.8 thinking → the default sends **no** `thinkingConfig` at all
  (`thinking: "interleaved"` + empty level ⇒ `undefined`). Only a user-set level sends
  one. Contract-dependent and unproven; needs upstream truth, not a code change.
- **AUDIO-005** POSIX signal cleanup → group kill is implemented
  (`detached` + `process.kill(-pid)`). Residual gap only: no `SIGINT`/`SIGTERM`
  handler, so the `exit` hook may not run on Ctrl-C.

### Still real but P2/P3 (49)

Carried forward unchanged; see `../findings/00-consolidated-register.md`. Phase ordering
below front-loads the ones that share files with P1 work.

## Ordering rationale (conflict map)

Phases are sequential on purpose. Shared files force it:

| File | Touched by |
|---|---|
| `controller.ts` | P2, P3, P5, P7 |
| `extension.ts` | P1, P2, P5 |
| `audio/native.ts` | P1, P4 |
| `bridge/tools.ts` | P1, P5 |
| `config.ts` | P1, P2 |
| `live/session.ts` | P1, P3 |

Running P2/P3/P5 concurrently would conflict on `controller.ts`; P1/P4 on
`audio/native.ts`. Each phase ends at a green gate, so a conflict can never be
half-merged.

Type-checking comes first because it is the only mechanical gate that proves a
change did not break a caller, and because three of the errors are themselves
behavioural bugs (BRIDGE-004, the `never`-typed reload controller, the stdio casts
that hide AUDIO-004).

---

> **Status: COMPLETE.** Phases 0–6 plus the structural split landed, and every
> blind-review BLOCK was answered. See `git log --oneline` for the per-phase and
> per-review commits.
>
> Two baselines, because the tag is immutable:
>
> - **At the tag `pi-voice@0.9.0`:** 204 checks, 12 type errors.
> - **At current HEAD (0.9.1):** 243 checks (129 smoke + 71 lifecycle + 6
>   process + 4 crashlog + 13 sherpa + 24 feature), 0 type errors.
>
> `controller.ts` is down from 1824 to 1289 lines across five feature
> modules (`features/questions|notices|ownership|session|status`), and CI
> runs on Linux and Windows.
>
> Resolved by decision: AEC = full playback clock; LIVE-006 = JSON-only with a
> loud failure; AUDIO-017 = keep the documented wake-matching tradeoff;
> controller split = done behind an unchanged facade, in `features/`.
>
> Also done after the original plan: CI (PACK-001) and the publish workflow.
> `npm run typecheck` remains a manual local command, but CI now runs it on
> every change.

## Phase 0 — make the truth visible

**Goal:** a repeatable type-check gate. No behaviour change.

- Add `typescript` as a devDependency, pinned to `6.0.3`.
- Add a `typecheck` script: `tsc --noEmit -p tsconfig.json`.

**Touches:** `package.json`.
**Check (manual, not enforced):** `npm run typecheck` fails with exactly the 24 known
errors (nothing new); 179/179 tests still pass.
**Decision:** none — settled (TS 6.0.3).

## Phase 1 — type-check to zero

**Goal:** `tsc` clean, no behaviour change beyond the three real bugs the types expose.

- `oneOf` generic so union settings keep their types (`config.ts`).
- `answerQuestion` result gains `freeText` (BRIDGE-004).
- stdio tuples: narrow child type instead of `as ChildProcessWithoutNullStreams`.
- `VoiceRuntime.start(): Promise<StartResult>`.
- `voice` tool returns `details` + full handler signature.
- `live/session.ts` optional close reason.
- Test-side: `tokenizeKeyword` narrowing, config literal, typed-array generics.

**Touches:** `config.ts`, `audio/native.ts`, `bridge/tools.ts`, `extension.ts`,
`live/session.ts`, `runtime.ts`, `test/*`.
**Gate:** `tsc --noEmit` clean for production **and** tests; 179/179 still pass.
**Decision:** none expected — all single correct answer.

## Phase 2 — lifecycle correctness

- LIFE-004 bridge listener lifetime (smallest, unblocks the rest).
- LIFE-001 `enabled` becomes a real transition.
- LIFE-002 one idempotent teardown + ownership token; stop awaits in-flight start.
- LIFE-003 single coalesced `runtime.restart(reason)`; route commands through it.
- LIFE-009 re-point `onConfigChange` on reload.
- LIFE-010 apply-or-reject wake phrase/sensitivity changes.
- LIFE-011 empty numeric TUI field keeps current value.
- LIFE-012 surface save failures. LIFE-013 back up a corrupt config.

**Touches:** `extension.ts`, `controller.ts`, `commands.ts`, `runtime.ts`,
`bridge/agent.ts`, `tui.ts`, `config.ts`.
**Gate:** new lifecycle test per item, each failing before the fix; 59 lifecycle checks
still pass.
**Decision:** `enabled:false` semantics (immediate stop vs block-new-starts).

## Phase 3 — Live transport

- LIVE-002 consecutive-clean-close budget.
- LIVE-005 GoAway timer scoped to socket generation.
- LIVE-008 extended thinking ≠ idle.
- LIVE-009 outbox classification (never silently drop notices/answers).
- LIVE-006 explicit JSON negotiation / loud failure on binary.
- LIVE-010 `probe.ts` on the shared parser.
- LIVE-011 crash trail on `globalThis` + rotation. LIVE-012 credential resolver reuse.

**Touches:** `live/*`, `probe.ts`, `crashlog.ts`, `keychain.ts`, `controller.ts`.
**Gate:** fake-server test per item.
**Decision:** what happens at the clean-close cap (sleep vs error), and whether
`generationComplete` should ever end a turn.

## Phase 4 — audio, wake, processes

- AUDIO-004 group kill recorded at spawn (unblocks AUDIO-005 residual).
- AUDIO-002/003 wake-state reset.
- AUDIO-001 AEC reference from a playback clock. **Largest single change.**
- AUDIO-009 ffplay respawn ladder, AUDIO-008 `auto` fallback, AUDIO-007 local resolution.
- AUDIO-010/011/012/013, then P3s 014–017.

**Touches:** `audio/*`, `sherpa.ts`.
**Gate:** process suite on Windows CI; real-hardware ERLE recording before AUDIO-001
is called done.
**Decision:** AEC strategy (see below) — must be settled before this phase starts.

## Phase 5 — bridge, questions, security

- BRIDGE-001 autonomy in schema + dispatch; DEBT-001 single source of truth.
- LIFE-005 `ask()` awaits the promise.
- BRIDGE-002 aborted run, BRIDGE-003 parallel tools, BRIDGE-004 done in P1.
- QUESTION-001/002/003/004.
- SEC-001/002 central redaction at every egress; SEC-003 loopback-only `ws://`.

**Touches:** `bridge/*`, `question.ts`, `util.ts`, `controller.ts`, `extension.ts`.
**Gate:** redaction corpus + hostile-payload tests.
**Decision:** which credential forms to cover, and whether redacting replies/digests
may alter legitimate content.

## Phase 6 — lock and persistence

- LOCK-001 write through the `wx` descriptor, never rename.
- LOCK-002 liveness/heartbeat instead of age.
- LOCK-003 serialized takeover requests.
- STATE-001/002/003.

**Touches:** `lock.ts`, `persist.ts`.
**Gate:** deterministic two-writer test that fails before, passes after.
**Decision:** what replaces the 12 h limit (heartbeat interval? no limit?).

## Phase 7 — structural (optional, only if wanted)

Split `controller.ts` behind an unchanged `VoiceController` facade; explicit state
enums; narrow Pi adapters; one error-reporting path.
**Gate:** full suite unchanged, proving behaviour preservation.

---

## Decision log (to resolve together, not unilaterally)

| # | Decision | Blocks |
|---|---|---|
| D-a | ~~Scope~~ → **P1 only** | — |
| D-b | ~~AEC strategy~~ → **full playback clock** | — |
| D-c | `enabled:false` = immediate stop, or only block new starts? | P2 |
| D-d | What replaces the 12 h lock takeover? | P6 |
| D-e | Clean-close cap behaviour: sleep, error, or unbounded? | P3 |
| D-f | Credential forms to redact; may redaction alter replies/digests? | P5 |
| D-g | ~~TypeScript pin + CI matrix~~ → **TS 6.0.3, Linux+Windows (CI deferred, P2)** | — |