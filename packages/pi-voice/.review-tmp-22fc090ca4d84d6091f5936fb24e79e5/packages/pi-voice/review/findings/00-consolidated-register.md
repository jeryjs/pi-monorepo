# Consolidated finding register

> **Status: RESOLVED.** Every finding below was addressed in
> `@jeryjs/pi-voice@0.9.0`. This file is kept as the historical record of the
> audit; see `../roadmap/plan.md` for what shipped and
> `../roadmap/remaining.md` for the test debt the release created.


Status vocabulary:

- **Confirmed** — the failure path follows directly from repository code, with a reproducible trigger or deterministic code trace.
- **Contract-dependent** — repository behaviour is confirmed; impact depends on a current upstream Gemini contract. Verify before implementing.
- **Runtime-dependent** — likely failure, but native addon/OS behaviour must be observed.
- **Debt** — not a present correctness failure, but a maintainability or release-process risk.

Severity counts: **P1 = 20**, **P2 = 34**, **P3 = 12**, plus 3 explicit uncertainties.

## P1 — release blockers (20)

| ID | Finding | Primary evidence | Status |
|---|---|---|---|
| LIFE-001 | Disabling voice does not stop an already-running session | `config.ts:19-21`, `extension.ts:243-276`, `controller.ts:762-816` | Confirmed |
| LIFE-002 | Stop racing start can release the workspace lock before the old socket closes | `controller.ts:743-757,670-741,513-523` | Confirmed |
| LIFE-003 | `/voice sherpa` and `/voice asr` can launch overlapping restarts | `commands.ts:345-426`, `extension.ts:240-274` | Confirmed |
| LIFE-004 | A stop/start cycle clears the bridge listener and never re-registers it | `controller.ts:691,1631-1642`, `bridge/agent.ts:214-217,237-239` | Confirmed |
| LIFE-005 | `pi_ask` reports success when the underlying async Pi request rejects | `bridge/agent.ts:364-385`, `bridge/tools.ts:185-199` | Confirmed; reproduced |
| LIVE-001 | Live resumption state is interpreted backwards, destroying the saved handle | `live/session.ts:769-789`, `controller.ts:1378-1398` | Contract-dependent |
| LIVE-002 | A clean close after setup reconnects forever without consuming the retry budget | `live/session.ts:273,625-724` | Confirmed |
| LIVE-003 | Setup timeout followed by a fatal close strands the session with no retry and no wake path | `live/session.ts:291-338,676-705` | Confirmed |
| LIVE-004 | The default configured Gemini 3.8 setup sends an unsupported thinking configuration | `live/setup.ts:37-50`, `capabilities.ts:35-46`, `config.ts:113-121,243` | Contract-dependent |
| AUDIO-001 | AEC reference is aligned to enqueue time, not speaker output time | `audio/aec.ts:45-51,73-78`, `audio/native.ts:692-735` | Confirmed design defect |
| AUDIO-002 | KWS stream is never reset after a keyword result; wake works once per process | `audio/kws.ts:62-176`, `audio/native.ts:1134-1146` | Confirmed |
| AUDIO-003 | ASR segment state survives a wake and the pre-roll replay suppresses the next wake | `audio/asr-wake.ts:155-206`, `audio/native.ts:1149-1159` | Confirmed |
| AUDIO-004 | Tree cleanup is skipped when the directly spawned wrapper exits first | `audio/process.ts:88-142`, `audio/native.ts:895-910` | Confirmed |
| AUDIO-005 | POSIX signal termination bypasses audio-child cleanup, orphaning ffmpeg/ffplay | `audio/process.ts:88-173`, `audio/native.ts:630-664` | Confirmed |
| LOCK-001 | First-owner lock acquisition has a two-writer race; both callers can get `ok` | `lock.ts:147-205,214-242` | Confirmed |
| LOCK-002 | A live owner is forcibly displaced after 12 hours | `lock.ts:30-32,73-78,181-201` | Confirmed |
| BRIDGE-001 | `autonomy: "concierge"` still permits steering a running Pi turn | `bridge/tools.ts:58-69,203-221`, `README.md:570-576` | Confirmed |
| SEC-001 | Secret redaction misses Basic auth, quoted structured assignments and other common forms | `util.ts:96-137` | Confirmed |
| SEC-002 | Redaction is bypassed on replies, digests, `pi_status` and spoken notices | `bridge/agent.ts:334-345,357-361`, `bridge/prompt.ts:153-164`, `bridge/tools.ts:188-200` | Confirmed |
| BUILD-001 | The package does not type-check (12 production diagnostics, 24 in total) | see [06-types-build-api.md](06-types-build-api.md) | Confirmed |

## P2 — correctness, reliability, security hardening, release work (34)

| ID | Finding | Primary evidence |
|---|---|---|
| LIFE-006 | Extension-level start/stop can orphan a new controller or remove the wrong registry entry | `extension.ts:168-237` |
| LIFE-007 | Tool-call cancellation is ignored and a stale function response is sent | `live/session.ts:819-834`, `controller.ts:1343-1365` |
| LIFE-008 | Barge-in audio muting expires after 4 s and can resume the cut sentence | `controller.ts:1533-1605` |
| LIFE-009 | `/reload` leaves `onConfigChange` bound to the disposed module instance | `extension.ts:177-197,347-393` |
| LIFE-010 | Wake phrases/sensitivity appear changed but are not applied to a running transport | `controller.ts:762-816`, `audio/asr-wake.ts:98-102` |
| LIFE-011 | Clearing a numeric TUI field persists 0 and clamps to an extreme value | `tui.ts:487-488`, `config.ts:188-196,244-251` |
| LIFE-012 | Configuration-save failures are reported as successful updates | `extension.ts:243-256`, `config.ts:287-309` |
| LIFE-013 | A malformed config file is silently replaced with defaults (risk) | `config.ts:273-285` |
| LIVE-005 | A GoAway timer can outlive its socket and strand reconnection | `live/session.ts:359-429,573-581` |
| LIVE-006 | Protobuf response frames are ignored; the transport assumes JSON | `live/session.ts:727-750`, `live/protocol.ts:117-133` |
| LIVE-007 | Capability fields are dead or wrong and setup is not actually filtered by them | `capabilities.ts:21-31`, `live/setup.ts:53-59,148-153` |
| LIVE-008 | Extended-thinking completion is treated as model idle | `live/session.ts:884-898`, `controller.ts:1336-1341` |
| LIVE-009 | Critical queued messages can be silently dropped on overflow | `live/session.ts:238-243,412-414,557-571` |
| LIVE-010 | `probe.ts` error handling can throw or misreport success | `probe.ts:24-32,91-118` |
| LIVE-011 | Crash diagnostics lose post-reload activity and grow without bound | `crashlog.ts:38-49,79-96,116-119,158-165` |
| LIVE-012 | Pi-supported credential references (`env:`, command form) are sent literally as the API key | `keychain.ts:39-75,100-113` |
| AUDIO-006 | Native `stop()` can race `start()` and be undone by the pending start | `audio/native.ts:437-560,618-664` |
| AUDIO-007 | Documented project-local Sherpa resolution is ignored | `sherpa.ts:162-193,421-445` |
| AUDIO-008 | `auto` skips KWS whenever the ASR model exists, even if ASR cannot start or later fails | `audio/native.ts:599-615` |
| AUDIO-009 | ffplay spawn failure or early exit permanently disables playback | `audio/native.ts:790-853` |
| AUDIO-010 | Half-duplex barge-in discards the first 60 ms of the user's speech | `audio/native.ts:1084-1107` |
| AUDIO-011 | Energy VAD treats sustained noise above the initial floor as speech | `audio/native.ts:1062-1079` |
| AUDIO-012 | Concurrent KWS and ASR downloads share and delete the same staging directory | `sherpa.ts:672-758` |
| AUDIO-013 | npm timeout kills only the npm parent and reports completion while the install continues | `sherpa.ts:448-508` |
| BRIDGE-002 | An aborted run can be announced as a successful stale reply | `bridge/agent.ts:149-153`, `controller.ts:1655-1684` |
| BRIDGE-003 | Parallel tool execution corrupts `activeTool` status and the digest | `bridge/agent.ts:164-171` |
| BRIDGE-004 | `answerQuestion.freeText` is read from a return type that cannot contain it | `bridge/tools.ts:17-31,276-285`, `controller.ts:1255-1285` |
| QUESTION-001 | A hostile question payload (throwing/revoked getter) escapes the parser and strands the provider | `question.ts:184-257`, `extension.ts:434-460` |
| QUESTION-002 | `allowOther` is coerced rather than validated; a choices-only question can accept free text | `question.ts:231-248` |
| QUESTION-003 | Question identity fields can be silently truncated or redacted, breaking answer matching | `question.ts:253,577` |
| LOCK-003 | Concurrent takeover requests can both report success | `lock.ts:313-350` |
| STATE-001 | Persisted-state read/modify/write is not atomic across workspaces | `persist.ts:110-138` |
| STATE-002 | The shared persisted-state file is created without restrictive permissions | `persist.ts:50-63` |
| STATE-003 | A malformed persisted-state entry silently disables later writes and can leave temp files | `persist.ts:40-64,110-138` |
| SEC-003 | An arbitrary `PI_VOICE_LIVE_URL` override receives the real API key | `live/protocol.ts:15-29` |
| PACK-001 | No repository CI job invokes the pi-voice suite | `.github/workflows/publish-keyrouter.yml:17-30` |

## P3 — confirmed lower-impact defects and debt (12)

| ID | Finding | Primary evidence |
|---|---|---|
| AUDIO-014 | Windows cached default input has no invalidation or device validation | `audio/native.ts:106-159` |
| AUDIO-015 | Non-unity output gain corrupts a sample split across playback chunks | `audio/native.ts:383-398,692-718` |
| AUDIO-016 | Microphone probe resolves before the device is released | `audio/native.ts:263-368` |
| AUDIO-017 | Joined wake matching accepts ordinary phrases such as "HEY UP" | `audio/wake-match.ts:116-145` |
| LIVE-013 | Blob fallback permits stale pre-close callbacks | `live/session.ts:727-750,359-374` |
| LIVE-014 | Crash-log path ignores `PI_AGENT_DIR` | `crashlog.ts:62-75`, `keychain.ts:25-27` |
| UTIL-001 | Crash trail is unbounded in memory | `util.ts:168-208`, `crashlog.ts:100-115` |
| UTIL-002 | Probe protocol parsing duplicates and diverges from the main parser | `probe.ts:111-118`, `live/protocol.ts:117-133` |
| QUESTION-004 | Expiry notices claim the user answered on screen | `question.ts:580-582`, `controller.ts:1092-1108` |
| PACK-002 | The npm tarball omits LICENSE and CHANGELOG | `package.json:25-30`; pack evidence |
| DOC-001 | README/CHANGELOG test totals and install instructions are stale | `README.md:52-58,671-675`, `CHANGELOG.md:30-34` |
| DEBT-001 | Tool schema/dispatch drift: `voice_sleep` cites a nonexistent `voice_listen`; `pi_stop`/`voice_approve` are always declared | `bridge/tools.ts:87-128,234-237` |

## Explicit uncertainties (not counted above)

- Native Sherpa handle finalization and repeated create/stop memory behaviour (`audio/asr-wake.ts:30-41`, `audio/kws.ts:39-49`, `audio/native.ts:411-413`).
- AEC double-talk detection before NLMS convergence (`audio/aec.ts:68-70`).
- Exact current Gemini behaviour for `resumable:false`, 3.8 thinking/default tools, extended-thinking completion, and 2.5 affective-dialog variants.
- 24 kHz playback format coupling (`audio/native.ts:169-186`, `live/session.ts:873-879`) — latent, not a present defect.
