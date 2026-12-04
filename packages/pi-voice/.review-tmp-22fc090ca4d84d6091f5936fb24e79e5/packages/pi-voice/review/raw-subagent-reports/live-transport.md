Script completed
Wall time 0.1 seconds
Output:

Subagent sa-35582 (general · nvidia/minimaxai/minimax-m3.1-flash:high · 870.6kin/64.8kout) status: done

## Review

- **Correct:** `npm test` passes: 98 smoke, 59 lifecycle, 5 process, 4 crash-log, and 13 sherpa checks.
- **Fixed:** None — read-only review.
- **P0:** None confirmed.

### Findings

#### P1 — Resumption state is interpreted backwards

- **Location:** `live/session.ts:769-789`; persistence side effect at `controller.ts:1378-1383`.
- **Trigger → failure:** Gemini sends `sessionResumptionUpdate` with `resumable:false` while a turn/tool is active → lines 784-789 clear the last valid handle and emit `handleInvalid` → controller erases the persisted handle → the next connection starts a fresh session without conversation context.
- **Root cause / impact:** The Live resumption contract says the previously committed handle remains valid; only `resumable:true` with a non-empty `newHandle` replaces it. Conversely, line 773 stores a handle when `resumable` is merely not explicitly `false`, rather than requiring `true`. This causes avoidable context loss and can invalidate a still-usable resumption point.
- **Fix direction:** Retain the last committed handle on `resumable:false`; replace it only on `resumable === true && newHandle !== ""`. Handle explicit server rejection separately through close-code classification.

#### P1 — The reconnect retry budget is reset after every successful setup

- **Location:** `live/session.ts:684-715`, `live/session.ts:759-765`.
- **Trigger → failure:** Server accepts setup, then repeatedly closes with 1011/network error → `setupComplete` resets `#attempt` to zero → each subsequent close sees only attempt 1 → `MAX_RECONNECT_ATTEMPTS` is never reached → reconnect loop continues indefinitely. Clean 1000 closes are even worse because lines 709-714 never increment the counter.
- **Root cause / impact:** A setup acknowledgement is treated as proof of a stable connection. This bypasses both the five-attempt limit and the wake-mode dormant path, causing unbounded sockets, reconnect traffic, and quota use.
- **Fix direction:** Track consecutive post-setup failures separately; reset the failure counter only after a stable interval or successful turn, not immediately on `setupComplete`. Apply a cap to rapid clean rotations as well.

#### P1 — Setup can remain pending forever

- **Location:** `live/session.ts:291-338`, `live/session.ts:752-768`.
- **Trigger → failure:** WebSocket opens but `setupComplete` never arrives, or setup construction/send throws → the send catch at lines 328-333 only emits an error → `#ws` remains set and state remains `connecting` → no setup deadline, close, or retry occurs. A later wake cannot recover because `connect()` refuses while `#ws` exists (`live/session.ts:292-309`).
- **Root cause / impact:** There is no setup-completion timeout and no recovery path for a failed setup send. Voice can remain permanently stuck with one open socket.
- **Fix direction:** Arm a setup deadline; on timeout or send failure, close the failed socket, clear `#ws/#setupComplete`, and schedule a bounded reconnect. Emit a terminal setup error rather than only a transient event.

#### P1 — Gemini 3.8 setup sends an unsupported thinking configuration

- **Location:** `live/setup.ts:37-50`; model mode at `capabilities.ts:35-46`; exposed setting at `config.ts:243`.
- **Trigger → failure:** User sets `thinkingLevel` and uses `gemini-3.8-live` → lines 46-50 serialize `generationConfig.thinkingConfig.thinkingLevel` → Gemini 3.8 Live does not support `thinking_level` in setup → setup is rejected and the session cannot start.
- **Root cause / impact:** The `"interleaved"` capability is incorrectly treated as equivalent to a user-selectable `"level"` mode. The same coarse model also allows unsupported `"minimal"` for extended thinking, whose accepted levels are low/medium/high.
- **Fix direction:** Represent built-in interleaved reasoning separately from configurable levels. For 3.8, omit `thinkingConfig`; validate/fallback allowed levels per model instead of forwarding the raw config value.

#### P2 — Pi-supported credential references are sent literally as API keys

- **Location:** `keychain.ts:39-75`, `keychain.ts:100-113`; Pi’s credential contract at `node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js:185-216` and `.../resolve-config-value.js:117-128`.
- **Trigger → failure:** Pi `auth.json` contains `google: {type:"api_key", key:"${GEMINI_API_KEY}", env:{...}}` or a `!command` reference → `readKeyFromAuthJson` returns the unresolved string as `key` → resolution stops before the Pi registry → the literal template/command is placed in the Live URL and authentication fails.
- **Root cause / impact:** The comment claims to mirror Pi’s credential order, but pi-voice reads the file without Pi’s `resolveConfigValue` handling. Besides failed startup, a command reference containing sensitive text can be disclosed to the remote endpoint.
- **Fix direction:** Delegate unresolved credentials to Pi’s registry/auth resolver, or reproduce Pi’s environment-template resolution and deliberately handle command references without treating them as literal keys. Also reject unresolved references rather than returning them.

#### P2 — Function-call behavior does not match the capability table

- **Location:** `live/protocol.ts:31-36`; `capabilities.ts:18-22`, `capabilities.ts:35-46`; `bridge/tools.ts:47-73`.
- **Trigger → failure:** Model is `gemini-3.8-live` → only `pi_ask` is explicitly marked `NON_BLOCKING`; the other declarations omit `behavior` → Gemini 3.8 defaults function calls to non-blocking → calls advertised as synchronous by `syncTools:true` can continue after the model has resumed speaking. The protocol type cannot express `BLOCKING` at all.
- **Root cause / impact:** Capability metadata describes desired semantics, but the wire builder does not enforce them per declaration. Extended-thinking models, which support only non-blocking calls, likewise receive no explicit behavior on eight declarations.
- **Fix direction:** Set behavior on every declaration according to model capabilities, extend the protocol union to include `BLOCKING` where supported, and reject/blocking-map unsupported models explicitly.

#### P2 — Extended-thinking completion is confused with model idle

- **Location:** `live/session.ts:884-898`; `capabilities.ts:47-58`; consumer at `controller.ts:1321-1338`.
- **Trigger → failure:** Gemini 3.8 Extended Thinking sends `turnComplete` while `interactionStatus` remains `IN_PROGRESS` → session emits `turnComplete` → controller marks the model turn closed and flushes deferred notices → a notice can be injected while the model is still active.
- **Root cause / impact:** For extended thinking, `turnComplete` does not mean idle. Although the session parses `interactionStatus` and exposes an `idle` event, there is no `session.on("idle")` consumer; `generationComplete` is parsed but never emitted or used.
- **Fix direction:** Define a model-aware completion contract. Use `interactionStatus:IDLE`/`generationComplete` for extended thinking and have the controller wait for that signal before closing the turn or flushing notices.

#### P2 — GoAway can terminate an active model turn

- **Location:** `live/session.ts:791-829`, `live/session.ts:425-470`.
- **Trigger → failure:** A GoAway arrives while the model is speaking or a tool is pending → the timer reconnects at a fixed `timeLeft - 1500ms` without checking turn/tool state → `reconnectNow()` closes the active socket → response audio or tool work is cut off. During teardown, `reconnectNow()` also leaves `#setupComplete` true and state unchanged, so the session still reports `live` while no socket exists.
- **Root cause / impact:** The implementation reconnects on time alone rather than at a resumable, turn-safe boundary. The Live contract requires finishing the active turn/tool before reconnecting.
- **Fix direction:** Track active turn/tool state and reconnect only at a safe boundary or forced deadline. Immediately mark setup incomplete and state `reconnecting` when teardown begins.

#### P2 — Tool-call cancellation has no effective consumer

- **Location:** `live/session.ts:819-834`; dispatch/result flow at `controller.ts:1334-1355`.
- **Trigger → failure:** Gemini sends `toolCallCancellation` for an in-flight call → session emits `toolCancel`, but repository-wide search finds no subscriber → controller continues the already-started dispatch and later sends the result unconditionally.
- **Root cause / impact:** Cancellation does not abort or suppress the side effect, and no call ledger reconciles pending calls across cancellation/reconnect. A stale function response can be sent for a call the server no longer considers pending; server-side rejection of that response is API-dependent, but the ignored cancellation and unconditional late result are confirmed.
- **Fix direction:** Track pending calls by ID, propagate cancellation into dispatch, suppress canceled results, and make reconnect replay idempotent using a tool-call ledger.

#### P2 — Setup fields are not actually filtered by model capabilities

- **Location:** `live/setup.ts:53-59`, `live/setup.ts:148-153`; capability table at `capabilities.ts:35-94`.
- **Trigger → failure:** A native-audio model is used with `language` configured → setup sends `speechConfig.languageCode`, which current native-audio Live models do not support; the configured language is ineffective and unsupported locale values can be rejected. Separately, `proactiveAudio`/`proactiveVideo` are sent without any capability gate, including to models that do not support proactivity.
- **Root cause / impact:** `ModelCapabilities` lacks language/proactivity fields, contradicting the setup module’s claim that every field is capability-filtered.
- **Fix direction:** Add explicit speech-language and proactive-audio/video support metadata; omit unsupported fields. Keep transcription `languageCodes` separate from model speech control.

#### P2 — Critical queued messages can be silently dropped

- **Location:** `live/session.ts:242-243`, `live/session.ts:412-414`, `live/session.ts:557-571`.
- **Trigger → failure:** More than 64 queueable messages accumulate during an outage → `#send` refuses new payloads once the outbox is full → `sendToolResult` and `sendText` return `void`, so the caller cannot detect the loss.
- **Root cause / impact:** A tool response or approval prompt can vanish without an error. The model may then wait indefinitely for a result that was never delivered.
- **Fix direction:** Return success/failure from queueable sends, reserve capacity for critical tool responses, and surface/report rejected messages rather than silently discarding them.

#### P2 — Probe error handling can throw or misreport success

- **Location:** `probe.ts:24-32`, `probe.ts:91-118`.
- **Trigger → failure:** An invalid `PI_VOICE_LIVE_URL` makes the constructor throw before the promise is created; setup construction or `socket.send()` throws inside the `"open"` callback; or an error frame contains the substring `setupComplete` → the substring check at line 114 reports success before examining the error.
- **Root cause / impact:** `probeLiveModel` does not consistently fulfill its `Promise<ProbeResult>` contract, and event-callback exceptions can escape as uncaught exceptions. Substring matching is not protocol parsing and can produce a false “setupComplete” diagnosis.
- **Fix direction:** Catch constructor/setup/send failures, close the socket and resolve a failed result, and parse JSON using the shared protocol parser before checking top-level `setupComplete` versus `error`.

#### P2 — Crash diagnostics lose post-reload activity and grow without bound

- **Location:** `crashlog.ts:38-49`, `crashlog.ts:79-96`, `crashlog.ts:116-119`, `crashlog.ts:158-165`.
- **Trigger → failure:** `/reload` re-evaluates the module → the new module has a new module-local `trail`, while the retained listeners close over the old trail → post-reload activity is absent from crash records. Separately, every record appends up to 200×400 characters with no file rotation, while `lastCrash()` reads the entire file.
- **Root cause / impact:** The global installation flag prevents duplicate listeners but does not share recorder state. Repeated crashes produce an unbounded log and make diagnosis allocate proportionally to the whole history.
- **Fix direction:** Store the trail and recorder state on `globalThis`; rotate/truncate the log by size/record count and read only the tail needed for `lastCrash()`.

#### P3 — Blob fallback permits stale pre-close callbacks

- **Location:** `live/session.ts:727-750`; close handling at `live/session.ts:359-374`.
- **Trigger → failure:** A platform delivers a Blob and the socket closes before `blob.text()` resolves → generation is not incremented by the close handler → the promise resolves during reconnect backoff and processes stale setup, handle, or tool messages against the closed socket.
- **Root cause / impact:** The fallback checks only generation, not socket identity/current readiness. Production reachability is low because Node normally honors `binaryType="arraybuffer"`.
- **Fix direction:** Capture and compare socket identity or increment the connection generation on close.

#### P3 — Crash-log path ignores `PI_AGENT_DIR`

- **Location:** `crashlog.ts:62-75`; the rest of the package uses `keychain.ts:25-27`.
- **Trigger → failure:** Pi uses a custom `PI_AGENT_DIR` and `PI_SESSION_FILE` is unset → crash records go to `~/.pi/agent/pi-voice-crash.log` rather than the configured agent directory.
- **Root cause / impact:** Diagnostics are split from Pi’s other crash files, so `/voice diagnose` may not find the relevant record.
- **Fix direction:** Resolve the default from the same `PI_AGENT_DIR`-aware helper used for auth/config.

#### P3 — Arbitrary Live URL overrides receive the real API key

- **Location:** `live/protocol.ts:20-29`.
- **Trigger → failure:** `PI_VOICE_LIVE_URL` points to a remote plaintext `ws://` endpoint or an unintended host → the real Gemini key is appended as a query parameter and transmitted to that endpoint.
- **Root cause / impact:** Exposure requires a hostile or misconfigured override, but the override path has no scheme/host trust boundary.
- **Fix direction:** Permit plaintext `ws://` only for loopback; require `wss://` for remote targets and make forwarding the credential an explicit opt-in.

### Test gaps

- `test/smoke.ts:238-245` tests only `resumable:true`; no test covers `resumable:false` handle retention.
- `test/lifecycle.ts:894-899` exercises one reconnect, not repeated post-`setupComplete` closes or the five-attempt cap.
- No tests reference `probeLiveModel` or `diagnoseLive`; constructor/send failures, timeout, and error-frame parsing are uncovered.
- `test/smoke.ts:587-599` and `test/smoke.ts:668-706` cover only literal API keys, not Pi-supported `$VAR`/`${VAR}`/`env`/command credential forms.
- `test/smoke.ts:743-767` covers default extended-thinking setup only; it does not cover configured 3.8 thinking, unsupported levels, language codes, or proactivity.
- No test covers tool-call cancellation, extended-thinking `turnComplete` versus `IDLE`, outbox overflow, setup timeout, or Blob-close races.
- `test/crashlog.ts` has four checks but no module-reload, custom-agent-directory, corrupt-tail, or log-growth test.

### Technical debt

- `capabilities.ts:21-31` defines `toolScheduling`, `nativeAudio`, and `contextWindow`, but none has an effective consumer. `toolScheduling` is especially misleading because `FunctionResponse` at `live/protocol.ts:39-43` cannot represent the scheduling field.
- `probe.ts:111-118` duplicates protocol parsing with substring matching instead of using `parseServerMessage` from `live/protocol.ts:117-133`, allowing the two implementations to drift.
- The hand-maintained capability table has already drifted from current Live contracts: 3.8 thinking semantics/default tool behavior, extended-thinking completion, 2.5 affective-dialog support, native-audio language handling, and proactive-audio support are not represented accurately.

### Merge verdict

**BLOCK** — four confirmed P1 defects can respectively destroy resumable context, create an unbounded reconnect loop, permanently strand setup, or reject a valid configured 3.8 setup.