# Structural debt and risk register

These items are not one-line bugs; they are the conditions that produced the P1 cluster. Fixing them is what stops the next review from finding the same shapes again.

## D1 — `controller.ts` is a god object (1824 lines)

**Evidence:** `controller.ts:107-1824`.

It owns: lock/takeover, Live session construction, audio sink lifecycle, config transitions, resumption persistence, approvals, the question registry, idle/max-session timers, notice deferral, barge-in muting, status rendering and wake accounting.

**Consequences observed in this review:** duplicated teardown (LIFE-002), restart logic split across three files (LIFE-003), notice/mute interactions that need three flags to reason about (LIFE-008), and a reload path that must re-point several independent callbacks (LIFE-009, `setAnswerRelay`).

**Direction:** split into `SessionOwnership` (lock/takeover), `LiveConnection` (socket + resumption), `AudioEndpoint` (transport + wake), `NoticeQueue` (defer/mute/announce), `QuestionRegistry`. Keep one `VoiceController` facade so `index.ts` and the extension API stay stable (scoped refactor, frozen interface).

## D2 — No single lifecycle orchestrator

`extension.applyConfig`, `extension.session_start`, `extension.stop`, `commands.ts` install branches and `controller.updateConfig` each decide whether to stop/start. Only `applyConfig` coalesces.

**Direction:** one `VoiceRuntime.restart(reason)` that is idempotent and coalesced; every caller passes a reason for the log.

## D3 — Two teardown implementations

`#teardown(persist)` is called from `stop()` twice and from the `start()` catch path once, with different persist semantics and no ownership guard.

**Direction:** one idempotent `teardown` that takes an ownership token and only releases what this instance still owns.

## D4 — Hand-maintained capability table

**Evidence:** `capabilities.ts:21-94`, consumed by `live/setup.ts:35-157` and `bridge/tools.ts:47-73`.

Already drifted (3.8 thinking, default tools, extended thinking, 2.5 affective dialog, native-audio language, proactive audio) and partly unconsumed (`toolScheduling`, `nativeAudio`, `contextWindow`). `FunctionResponse` cannot even express the scheduling field the table promises (`live/protocol.ts:39-43`).

**Direction:** single table, generated/checked against the Live contract, with a per-model setup snapshot test; delete fields nothing reads.

## D5 — Protocol parsing is duplicated and untyped

`probe.ts:111-118` re-implements substring matching instead of `parseServerMessage` (`live/protocol.ts:117-133`); `live/session.ts:727-750` JSON-parses without validation.

**Direction:** one parser, one schema, discriminated results everywhere.

## D6 — Broad `unknown` casts around Pi's session APIs

`state.ts:25-49`, `controller.ts:1615-1625`, `bridge/agent.ts:376-378`.

**Direction:** narrow adapter interfaces in one module, with a single runtime capability probe.

## D7 — Errors are swallowed at the edges

`persist.ts:50-64` (all writes), `config.ts:273-285` (all reads), `extension.ts:184-188,247-251` (saves), `controller.ts:1626-1628` (transcript read).

The pattern is defensible per-site ("a read-only agent dir must not break voice") but collectively it means corruption and permission failures are indistinguishable from "nothing to do", which is why STATE-003 and LIFE-012 exist.

**Direction:** distinguish expected absence from failure; report failures once through a single `warn`+notify path.

## D8 — Restart/notice state is spread across booleans

`#modelTurnOpen`, `#dropAudio`, `#dormant`, `#wakePending`, `#handingOver`, `#streaming`, `#setupComplete`, `#fatal`, `#closedByUser` interact across two files.

**Direction:** one explicit state enum per concern (connection state, mic state, notice state) with enforced transitions.

## Risk register (not defects)

| Risk | Evidence | Why uncertain | How to close |
|---|---|---|---|
| Native Sherpa memory leak on repeated create/stop | `audio/asr-wake.ts:30-41`, `audio/kws.ts:39-49`, `audio/native.ts:411-413` | The installed JS wrapper exposes `reset` but no `dispose`; the addon may finalize in C++ | Inspect the addon's finalizer; add a create/stop loop measuring RSS |
| AEC double-talk mis-convergence | `audio/aec.ts:68-70` | Depends on the real echo path and convergence time | Record a real near-end + echo session and measure ERLE |
| Gemini contract drift (resumable flag, 3.8 thinking, extended thinking, affective dialog, proactive audio) | `live/session.ts:769-789,884-898`, `live/setup.ts:37-50`, `capabilities.ts:35-94` | Needs current upstream API truth | Verify against the live API; encode in the table with snapshot tests |
| 24 kHz playback coupling | `audio/native.ts:169-186`, `live/session.ts:873-879` | Current contract is 24 kHz PCM | Validate `inlineData.mimeType` and fail loudly on change |
| Windows job-object/wrapper semantics | `audio/process.ts:88-173` | Not exercised on Windows in this environment | Run the process suite on a Windows CI runner |
| Prompt injection via cwd/session/digest | `bridge/prompt.ts:24-164` | Impact depends on model compliance | Fence untrusted values; enforce tool policy in code (BRIDGE-001) |

## Positive findings worth preserving

- Capture normalization and frame carry are correct and well commented (`audio/native.ts:856-869,961-972`).
- `gainToFloat` treats 0 as a real mute rather than "unset" (`audio/native.ts:67-80`).
- Playback backpressure drops audio instead of growing an unbounded buffer (`:695-700`), and `playingUntil` accounts for queued audio (`:708-715`).
- EPIPE on a dead player pipe is absorbed deliberately, with the Pi `exit(129)` rationale documented (`:192-210`).
- Capture restart is exponential with a health-gated counter reset, so a device that emits one frame and dies cannot loop forever (`:920-959`).
- Resumption handles are sequence-numbered to reject late writes (`persist.ts:115-122`).
- The config file and the API key file use unique `wx` temp files plus rename, with cleanup on failure.
- Pending approvals and pending questions are resolved/cancelled on teardown and reload, so providers are not stranded.
- The fake Live WebSocket server makes the lifecycle suite genuinely exercise the wire protocol.
