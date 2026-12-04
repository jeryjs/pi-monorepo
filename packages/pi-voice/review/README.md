# pi-voice technical debt and defect review

> **Status: RESOLVED.** Every finding in this audit has been addressed in
> `@jeryjs/pi-voice@0.9.0` (30 commits, `e47b0a9` being the last). The verdict
> below is the *original* one and is kept for traceability — see
> `roadmap/plan.md` for what shipped and `git log --oneline` for the commits.
> Final state at HEAD (0.9.1): `typecheck` clean, 243 checks pass. The
> immutable tag `pi-voice@0.9.0` had 204. Regression tests for the fixes
> that shipped without them are in `roadmap/remaining.md`.

> Package: `@jeryjs/pi-voice@0.8.4`  
> Repository scope: `packages/pi-voice`  
> Review date: 2026-12-04  
> Review mode: read-only source audit; implementation was intentionally deferred  
> Overall verdict: **BLOCK the next release until the P1 set is resolved**

This directory is the consolidated output of a line-by-line review of the package, its tests, release metadata, and the installed Pi extension API. It contains both the curated findings and the original subagent reports so that later implementation work does not have to repeat the audit.

## Executive summary

The package has a substantial and generally thoughtful design: the native transport normalizes audio correctly, the fake-Live lifecycle harness is useful, lock/takeover concepts exist, and the current test suite passes **179 checks**. The problem is not a lack of defensive intent; it is that several state machines were evolved independently and now disagree with one another.

The most serious themes are:

1. **Lifecycle ownership is not serialized.** Stop, start, config-driven restart, installer-driven restart, reload, signal termination, and cross-process takeover can overlap and release or reuse resources in the wrong order.
2. **The Live reconnect/resumption state machine can destroy context or spin forever.** Some failures are code-level certainties; others depend on the current Gemini Live contract and are explicitly marked as such.
3. **The default native AEC is not aligned to a real playback clock.** The reference is queued when audio arrives, not when the speaker emits it, so the canceller can subtract the wrong signal.
4. **Wake-engine state is not reset between utterances.** A successful KWS/ASR wake can poison the next wake opportunity.
5. **Child-process cleanup is incomplete.** Wrapper-exit and POSIX signal paths can leave descendants alive or the microphone held.
6. **The bridge can report success while an asynchronous Pi request failed**, and a rejected promise can escape as an unhandled rejection.
7. **The package does not type-check.** There are 12 production-source diagnostics and 24 total diagnostics under the repository's TypeScript 6.0.3 toolchain.
8. **Release hygiene is incomplete.** There is no pi-voice CI job, no package-local LICENSE in the tarball, no CHANGELOG in the tarball, and published documentation is stale.

### Severity summary

- **P0:** 0 confirmed.
- **P1:** 20 release blockers (four subagent reports plus two defects reproduced directly during this review: the false `pi_ask` success and the dropped bridge listener).
- **P2:** 34 correctness, reliability, security-hardening and release-process findings.
- **P3:** 12 lower-impact defects and debt items, plus 4 explicitly uncertain runtime/upstream risks.

Counts are based on the consolidated register in [findings/00-consolidated-register.md](findings/00-consolidated-register.md).

## Review navigation

| Document | Contents |
|---|---|
| [findings/00-consolidated-register.md](findings/00-consolidated-register.md) | Every finding in one severity-indexed table |
| [findings/01-lifecycle-controller.md](findings/01-lifecycle-controller.md) | Start/stop/reload/config/install lifecycle defects |
| [findings/02-live-transport.md](findings/02-live-transport.md) | Gemini Live setup, reconnect, resumption, capabilities |
| [findings/03-audio-wake-processes.md](findings/03-audio-wake-processes.md) | AEC, KWS/ASR wake state, ffmpeg/ffplay, process trees |
| [findings/04-bridge-tools-approvals-questions.md](findings/04-bridge-tools-approvals-questions.md) | Pi bridge, voice tools, approvals, questions, digests |
| [findings/05-lock-persistence-config-security.md](findings/05-lock-persistence-config-security.md) | Locking, persisted handles, secret handling, prompt boundaries |
| [findings/06-types-build-api.md](findings/06-types-build-api.md) | All TypeScript diagnostics and public-surface debt |
| [findings/07-tests-ci-docs-packaging.md](findings/07-tests-ci-docs-packaging.md) | Test gaps, CI, npm artifact, documentation accuracy |
| [findings/08-technical-debt-and-risk-register.md](findings/08-technical-debt-and-risk-register.md) | Structural debt and risks that are not yet confirmed defects |
| [roadmap/implementation-plan.md](roadmap/implementation-plan.md) | Suggested implementation order and acceptance gates |
| [evidence/reproduction-notes.md](evidence/reproduction-notes.md) | Reproduction commands, observed results, limitations |
| [evidence/](evidence/) | Raw type-check, test, and npm-pack output |
| [raw-subagent-reports/](raw-subagent-reports/) | Original detailed reviewer reports, retained for traceability |

## What was verified

- Production and test TypeScript sources were checked with the repository's TypeScript **6.0.3** compiler.
- `npm test` was run end-to-end: **179 checks pass** (98 smoke, 59 lifecycle, 5 process, 4 crash-log, 13 sherpa).
- `npm pack --dry-run --json` was run to inspect the actual publish artifact.
- The core lifecycle, Live transport, audio, bridge/tool, lock/persistence, config, extension, capability, setup, prompt, and test paths were traced directly.
- Two additional bridge defects were reproduced in isolation: a rejected asynchronous Pi request is reported as success, and a stop/start cycle drops the controller's bridge listener.
- The workspace was clean before the review folder was created.

## Limits of the audit

This was not an end-to-end hardware or cloud soak test. The following remain external validation items:

- Real speaker/microphone echo paths, acoustic delay, clock drift, and double-talk behavior.
- The installed Sherpa native addon's finalizer/ownership behavior.
- Current Gemini model/capability behavior beyond the checked protocol schema.
- Windows process-tree behavior under all wrapper and signal combinations.

Those items are preserved in the risk register rather than being mislabeled as confirmed defects.
