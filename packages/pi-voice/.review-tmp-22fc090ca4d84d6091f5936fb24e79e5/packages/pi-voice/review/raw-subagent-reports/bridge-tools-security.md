Script completed
Wall time 0.1 seconds
Output:

Subagent sa-4728b (general · nvidia/minimaxai/minimax-m3.1-flash:high · 755.5kin/88.0kout) status: done

## Review

- **Correct**
  - The full `npm test` suite passed (`smoke`, `lifecycle`, `process`, `crashlog`, and `sherpa`).
  - Conversation extraction correctly excludes tool results and system messages from assistant replies (`bridge/agent.ts:73-81`, `bridge/agent.ts:177-200`).
  - Question inputs are bounded and reject malformed option sets (`question.ts:128-143`, `question.ts:184-257`); questions also have a five-minute TTL (`question.ts:28`).
  - Approval resolution uses pending-request identities, and question matching refuses ambiguous choices rather than guessing (`question.ts:372-420`, `question.ts:428-492`).
  - No standalone P0–P2 defect was proven in `completions.ts` or `ui.ts`.

- **Fixed**
  - None. This was a read-only review; no production files were changed.

- **Findings**
  - **P0:** None found.

  - **P1 — Concierge autonomy still permits steering a running Pi turn**
    - **Location:** `bridge/tools.ts:58-69`, `bridge/tools.ts:203-221`; documented contract at `README.md:570-576`.
    - **Trigger:** Set `autonomy: "concierge"` and call `pi_ask` without `mode`, which the schema documents as defaulting to `steer`. Dispatch accepts that mode without checking autonomy.
    - **Impact:** A request that must be queued is injected into Pi’s active turn, violating the documented concierge boundary.
    - **Fix:** In concierge mode, force `queue`/`followUp`; omit `steer` from the schema and prompt, and reject it at dispatch.

  - **P1 — First-owner lock acquisition still has a two-writer race**
    - **Location:** `lock.ts:147-205` (`acquireLock`), `lock.ts:214-242` (`writeLock`).
    - **Trigger:** Process A wins `openSync(path, "wx")` but pauses before writing JSON. Process B sees the empty file, takes the stale/empty path under its claim, writes and verifies its lock. A then renames its lock over B’s file and also verifies successfully.
    - **Impact:** Both sessions can receive `ok: true`, allowing duplicate Live sockets/microphones—the exact condition the workspace lock is intended to prevent.
    - **Root cause:** Exclusive creation reserves the pathname, but the payload is not written through that exclusive descriptor; the later atomic rename can overwrite the other owner.
    - **Fix:** For the creator, write and fsync the complete JSON through the `wx` descriptor and never rename afterward. Reserve rename-based replacement exclusively for claim-serialized takeover.

  - **P1 — A live owner is forcibly displaced after 12 hours**
    - **Location:** `lock.ts:30-32`, `lock.ts:73-78`, `lock.ts:181-201`.
    - **Trigger:** Keep a Pi/voice process alive for more than 12 hours, then start a second session in the same workspace. `isStale` uses `startedAt` even though the recorded PID is still alive.
    - **Impact:** The second process takes over the lock while the original session may still own the microphone and socket, enabling duplicate sessions.
    - **Fix:** Refresh a heartbeat while the owner is alive and determine staleness from liveness/heartbeat, not age alone. If PID-reuse detection is required, also record and compare process-start identity.

  - **P1 — Secret redaction misses common credential forms**
    - **Location:** `util.ts:96-137`.
    - **Trigger:** `redactSecrets` receives `Authorization: Basic <base64>` or a quoted JSON field such as `{"api_key":"secret-value"}`. The implementation handles Bearer tokens and unquoted assignments, but not these forms.
    - **Impact:** Credentials can still be spoken, logged, or sent to Gemini, contradicting the function’s stated guarantee at `util.ts:96-104`.
    - **Fix:** Add and test Basic-auth, quoted structured assignments, cookie, private-key, and connection-string forms. Avoid making an absolute “nothing can carry a credential” claim unless enforceable by structured detection.

  - **P1 — Redaction is bypassed on replies, digests, and status output**
    - **Location:** `bridge/agent.ts:334-345`, `bridge/agent.ts:357-361`, `bridge/prompt.ts:153-164`, `bridge/tools.ts:188-200`.
    - **Trigger:** A Pi reply or transcript contains credential-shaped text. `digest`, `recentMessages`, `pi_status`, and `agentReplyNotice` return it without calling `redactSecrets`.
    - **Impact:** The credential can be transmitted to Gemini and spoken by the voice model despite the package’s stated redaction boundary.
    - **Fix:** Centralize redaction at every model/TTS boundary. Preserve structural identifiers separately from redactable prose.

  - **P1 — The public tool interface does not type-check**
    - **Location:** `bridge/tools.ts:17-31` declares `VoiceControl.answerQuestion` without `freeText`; `bridge/tools.ts:282-287` accesses `result.freeText`; the implementation includes it at `controller.ts:1255-1285`.
    - **Trigger:** Run the repository’s strict TypeScript configuration (`tsconfig.json`, `"strict": true`).
    - **Impact:** TypeScript reports that `freeText` does not exist on the declared result union; the package’s test command does not detect this because it has no type-check step.
    - **Fix:** Add `freeText?: boolean` to the interface’s answer result and add a `typecheck` script/CI job.

  - **P2 — `pi_ask` reports success before asynchronous delivery is known**
    - **Location:** `bridge/agent.ts:365-382`, `bridge/tools.ts:203-221`; the current extension API declares `sendUserMessage` as returning `void` (`@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:1324-1331`).
    - **Trigger:** `sendUserMessage` rejects asynchronously, for example during session teardown. The extension API reports that as a background extension error, while `AgentBridge.ask` has already returned `true`.
    - **Impact:** The voice model tells the user “sent” although the request never reached Pi.
    - **Fix:** Use a promise-aware delivery path where available, or distinguish “submitted” from “delivered” and surface later delivery failures to the voice channel.

  - **P2 — Aborted runs can be announced as successful stale replies**
    - **Location:** `bridge/agent.ts:149-153`; the event explicitly includes `aborted` (`@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:837-840`); the text is announced at `controller.ts:1655-1684`.
    - **Trigger:** The user aborts a turn before a new assistant message arrives. `agent_settled` ignores `aborted` and emits the previous `lastAssistant`.
    - **Impact:** The voice can repeat an old answer—or announce a partial answer—as the result of the aborted turn.
    - **Fix:** Carry assistant text per run and suppress settled announcements when `event.aborted` is true, unless a deliberate partial-response policy is defined.

  - **P2 — Parallel tool execution corrupts `activeTool` status**
    - **Location:** `bridge/agent.ts:164-171`.
    - **Trigger:** Pi starts two tools in parallel. The bridge stores only one tool name, and the first `tool_execution_end` clears it while the other tool remains active. Pi supports parallel execution (`@earendil-works/pi-agent-core/dist/agent-loop.js:414-447`).
    - **Impact:** `pi_status` and the digest can report that Pi is idle or show the wrong tool while work is still running.
    - **Fix:** Track active calls in a `Map`/`Set` keyed by `toolCallId`, and derive the displayed status from that collection.

  - **P2 — A hostile question payload can escape the parser**
    - **Location:** `question.ts:184-257`; handler at `extension.ts:434-460`.
    - **Trigger:** A payload uses a throwing/revoked getter for `id`, `questions`, or a question field. Direct property access throws before the parser returns `undefined`.
    - **Impact:** The handler never emits the malformed/rejected acknowledgement, so a headless provider can wait for its full timeout.
    - **Fix:** Wrap the complete parse in a safe boundary and read all fields defensively, preserving a usable top-level request ID when possible.

  - **P2 — `allowOther` is coerced rather than validated**
    - **Location:** `question.ts:231-248`.
    - **Trigger:** A malformed provider sends `allowOther: "false"` or another non-boolean. Only literal `false` is recognized; every other value is stored as `true`.
    - **Impact:** A choices-only question can silently accept free-text answers, contrary to provider intent.
    - **Fix:** Accept only `boolean | undefined`; reject the whole request for any other type.

  - **P2 — Question identity fields can be silently rewritten**
    - **Location:** `question.ts:253` truncates `toolCallId` using ordinary text handling; `question.ts:577` applies secret redaction to the complete notice, including request/question IDs.
    - **Trigger:** A tool-call ID exceeds 120 characters, or an ID contains a credential-shaped substring such as `token=...` or `sk-...`.
    - **Impact:** The provider’s original ID no longer matches the ID shown to the model or stored for tool-call matching, so a valid answer is rejected or answered as an unknown ID.
    - **Fix:** Treat all identity fields as immutable identities, validate rather than trim/truncate them, and keep them outside prose redaction. Opaque model-facing handles are another viable design.

  - **P2 — Concurrent takeover requests can both report success**
    - **Location:** `lock.ts:313-350` (`requestTakeover`).
    - **Trigger:** Two processes both observe no pending request, then each writes and renames its own request file.
    - **Impact:** The owner honours only the last request; the other caller was incorrectly told its handover was pending.
    - **Fix:** Serialize request creation with an exclusive create/claim or use per-requester request files and deterministic arbitration.

  - **P3 — Expiry notices claim the wrong cause**
    - **Location:** `question.ts:580-582`, used for expiry at `controller.ts:1092-1108`.
    - **Trigger:** A question expires rather than being answered on screen.
    - **Impact:** The voice model is told the user answered on screen, even though the provider received the correct `expired` reason.
    - **Fix:** Pass the withdrawal reason into `questionWithdrawnNotice` and render reason-specific text.

  - **Test gaps and technical debt**
    - No test forces the initial lock interleaving, a live lock older than 12 hours, or concurrent takeover requests.
    - No test covers concierge `pi_ask` dispatch, aborted `agent_settled`, parallel tools, hostile question getters, malformed `allowOther`, or credential-shaped question IDs.
    - Secret tests cover only a few token shapes; they do not cover Basic auth, quoted structured assignments, or raw Pi replies/digests.
    - `voice_sleep` refers to a nonexistent `voice_listen` tool (`bridge/tools.ts:94-100`, `bridge/tools.ts:234-237`).
    - Function declarations always expose `pi_stop` and `voice_approve` even when autonomy does not permit them (`bridge/tools.ts:87-128`); dispatch rejects some calls later, but the schema remains misleading.
    - `pi_ask` and `voice_note` have no explicit size/rate quotas (`bridge/tools.ts:54-72`, `bridge/tools.ts:154-156`, `bridge/agent.ts:393-400`).

- **Merge verdict: BLOCK**
  - The passing tests do not cover several confirmed P1 contract, lock, secret-handling, and type-check defects. The lock acquisition race and long-lived-owner takeover should be fixed before merge because they can defeat the package’s single-session guarantee.