# Lifecycle and controller findings

Scope: `extension.ts`, `controller.ts`, `commands.ts`, `runtime.ts`, `registry.ts`, `tui.ts`.

The controller is the package's central state machine (`controller.ts:107-1824`). It owns the Live socket, the audio transport, the workspace lock, the bridge, pending approvals, the question registry, resumption persistence, idle/max-session timers and status rendering. Almost every P1 in this review is a symptom of that concentration: two callers can reach the same fields without a single serialization point.

## LIFE-001 (P1) — Disabling voice does not stop an active session

**Evidence:** `config.ts:19-21` (the `enabled` field), `extension.ts:243-276` (`applyConfig`), `controller.ts:762-816` (`updateConfig`).

**Trigger:** start voice, then run `/voice set {"enabled":false}` or flip the TUI "Voice enabled" switch.

**What happens:** `applyConfig` normalizes and saves the config, then only consults `result.restart`. `updateConfig` computes `restart` from transport-shaped fields (model, voice, language, AEC, device, VAD, gain, …) and never looks at `enabled`, so `restart` stays false. The socket stays open, the microphone stays hot, the idle timer keeps running and the wake engine keeps listening. Only a full Pi restart clears it, because `session_start` is the only place that reads `config.enabled` (`extension.ts:404`).

**Root cause:** "enabled" is treated as a boot-time flag by the loader but as a live setting by the TUI and `/voice set`; no layer reconciles the two.

**User impact:** the user believes voice is off (the switch says so) while the model keeps streaming audio, holding a Gemini session and reacting to the wake phrase.

**Fix direction:** make `enabled` a first-class transition in the lifecycle orchestrator: `false` must `await stop()` (persist handle, close socket, kill transport, release lock) and `true` must `await start()`. Add a lifecycle test that flips the flag and asserts the socket closed, the sink stopped and the lock released.

## LIFE-002 (P1) — Stop racing start can release the lock before the old socket closes

**Evidence:** `controller.ts:743-757` (`stop()`), `controller.ts:670-741` (`#teardown`), `controller.ts:513-523` (the `start` catch path).

**Trigger:** call `start()` and `stop()` concurrently (the harness already does this at `test/lifecycle.ts:624`), or let a settings/install restart fire while a start is in flight.

**What happens:** `stop()` bumps the generation, awaits its own `#teardown(true)` (which calls `releaseLock` at `controller.ts:740`), and only then awaits the in-flight start. The pending `start()` is still inside `#startInner` and, on cancellation, runs its own `#teardown(false)` (`controller.ts:519`), which calls `releaseLock` again. The second release can drop the lock the *new* owner just took, so two processes can both believe they own voice.

**Root cause:** cleanup is duplicated across the stop path and the catch path, and neither is guarded by an ownership token.

**User impact:** the "one microphone, one Live socket" guarantee breaks; the second Pi session can open a duplicate socket and the server answers later resumes with 1008 "already connected".

**Fix direction:** single teardown entry point, idempotent, that only releases the lock if this controller still holds it (compare pid/token read back from the lock file). Await the in-flight start *before* the first teardown, or have the cancelled start skip its own release.

## LIFE-003 (P1) — `/voice sherpa` and `/voice asr` can start overlapping restarts

**Evidence:** `commands.ts:345-426` (both install branches), `extension.ts:240-274` (`rebuilding` coalescer).

**Trigger:** run `/voice sherpa` or `/voice asr` while voice is running; repeat, or run both.

**What happens:** the command captures `wasRunning`, performs a long install, then calls `runtime.stop()` followed by `runtime.start()` without consulting the `rebuilding` promise that `applyConfig` uses. Two installs (or an install plus a settings change) each build their own stop/start pair, so a start can land between another pair's stop and start and be torn down, or two starts can race for the lock.

**Root cause:** restart ownership is split between `extension.ts` (coalesced) and `commands.ts` (not coalesced).

**User impact:** after installing a wake model the session can end up stopped, or the user gets a "voice is busy"/takeover prompt against their own process.

**Fix direction:** expose one `runtime.restart()` that is coalesced process-wide and have every caller (config change, sherpa, asr, `/voice restart`) go through it.

## LIFE-004 (P1) — A stop/start cycle clears the bridge listener and never re-registers it

**Evidence:** `controller.ts:691` (`#teardown` calls `this.#bridge.dispose()`), `bridge/agent.ts:214-217` (`dispose()` = `detach()` + `#listeners.clear()`), `controller.ts:1631-1642` (`#wireBridge` early-return), `bridge/agent.ts:237-239` (`attach()` only re-subscribes to Pi).

**Trigger:** `/voice off` then `/voice on` (same process, same controller instance is reused only across `/reload`; a plain restart rebuilds the controller but the *bridge* listener wiring still goes through the same `dispose`/`#wiredBridge` logic).

**What happens:** teardown clears the controller's listener on the bridge. On the next start, `#wireBridge` calls `attach()` (Pi subscriptions return) but then returns early because `#wiredBridge === this.#bridge`, so the `approval`/`activity` listener installed at `controller.ts:1642-1686` is never added back.

**Root cause:** `dispose()` conflates "unsubscribe from Pi" with "drop my own consumers", while the idempotence guard assumes the listener set survived.

**User impact:** after a restart the voice model is never told about Pi's answer or about approval requests, so `announce`, spoken approvals and "I'll report back" behaviour silently die until Pi restarts.

**Fix direction:** keep `dispose()` for Pi unsubscription only, or reset `#wiredBridge` in teardown. Add a lifecycle assertion that a reply/approval emitted after a stop/start still reaches the controller listener.

## LIFE-005 (P1) — `pi_ask` reports success when the Pi request rejects

**Evidence:** `bridge/agent.ts:364-385`, `bridge/tools.ts:185-199`; installed Pi implementation `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js:318-321` delegating to `agent-session.js:2052+` (async `sendUserMessage`).

**Trigger:** ask Pi something while Pi is busy in a way that makes prompt delivery reject.

**What happens:** `ask()` casts `sendUserMessage` to `(content, options) => void` and only wraps the call in `try/catch`. The real method returns a Promise; a rejection becomes an unhandled rejection and `ask()` still returns `true`. `pi_ask` then answers `{status:"sent"}`.

**Reproduced:** with a fake API whose `sendUserMessage` returns `Promise.reject(new Error("pi rejected"))`, the call printed `ask returned true` followed by `unhandledRejection pi rejected` (see [../evidence/reproduction-notes.md](../evidence/reproduction-notes.md)).

**Root cause:** the bridge assumes a synchronous, void-returning API; the file's own comment claims the opposite ("only reports the rejection as an extension error") without handling it.

**User impact:** the voice model tells the user the request was delivered when it was dropped; the process also carries an unhandled rejection.

**Fix direction:** await the returned value when it is thenable, resolve `ask()` to a real boolean, and have `pi_ask` report a failure the user can hear. Add a test with a rejecting fake.

## LIFE-006 (P2) — Extension stop/start can orphan a new controller or remove the wrong registry entry

**Evidence:** `extension.ts:168-237`.

`start()` and `stop()` mutate the module-level `controller` and call `setController`/`removeController` without a shared in-flight promise. A slow `stop()` finishing after a new `start()` has registered a replacement will `removeController(ctx.cwd, controller)` with the *new* value already assigned, or set `controller = undefined` for the replacement. Command serialization in Pi makes this hard to hit, hence P2, but the code has no guard of its own.

**Fix direction:** route both through the same coalesced lifecycle primitive as LIFE-003 and compare controller identity before mutating the registry.

## LIFE-007 (P2) — Tool-call cancellation is ignored; a stale response can be sent

**Evidence:** `live/session.ts:819-834` (cancellation handler), `controller.ts:1343-1365` (dispatch), `live/session.ts:923-941`.

The session emits `toolCallCancellation` but the controller keeps no ledger of in-flight calls, so a long `pi_ask`/`pi_read` still completes and `sendToolResult` is called unconditionally. Local behaviour is certain; whether the server rejects the late response is API-dependent.

**Fix direction:** track call ids with an aborted flag, skip the response for cancelled ids, and reconcile on reconnect.

## LIFE-008 (P2) — Barge-in muting can expire mid-sentence

**Evidence:** `controller.ts:1318-1341` (audio handler), `controller.ts:1533-1560` (`#cutPlayback`), `controller.ts:1598-1605` (`#endDroppedAudio`).

**`#dropAudio` is cleared by a 4 s timer.** A server that keeps generating past 4 s (long answer, slow tool call, extended thinking) has the remainder of the cut sentence played after the timer fires, which is the double-voice problem the mute existed to prevent. `turnComplete`/`interrupted` also clear it, correctly.

**Fix direction:** keep the timer only as a dead-man's switch, and re-arm it while frames are still arriving with `turnComplete` not yet seen; or gate on `#modelTurnOpen` in `#endDroppedAudio`.

## LIFE-009 (P2) — `/reload` leaves the config-change callback on the disposed instance

**Evidence:** `extension.ts:177-197` (the `onConfigChange` closure created per module instance), `extension.ts:347-393` (reload path reuses the surviving controller without re-pointing the callback).

The surviving controller holds the *old* module's `onConfigChange`, which writes the old closure's `config` variable. After a reload, a `voice_always_on` tool call persists a config the new module instance does not see, so the next `/voice set` can resurrect the pre-reload value. `setAnswerRelay` exists for exactly this problem; `onConfigChange` has no equivalent.

**Fix direction:** add a `setConfigSink` re-pointed on reload, mirroring `setAnswerRelay`.

## LIFE-010 (P2) — Wake phrases/sensitivity look changed but are not applied

**Evidence:** `controller.ts:762-816` (`updateConfig`), `audio/native.ts` wake engine construction.

`wakePhrases`, `kwsKeywords` and `wakeSensitivity` are read when the transport is built, but `updateConfig` does not include them in its `restart` predicate, and the running KWS/ASR spotter keeps the phrase list captured at `create()` (`audio/asr-wake.ts:98-102`). The TUI reports success and the file is written; the running session keeps the old phrase.

**Fix direction:** either include them in the restart set (and say so in the TUI), or push a new phrase list into the live spotter.

## LIFE-011 (P2) — Clearing a numeric TUI field writes 0 and clamps to an extreme

**Evidence:** `tui.ts:487-488` and the numeric item implementation, `config.ts:188-196,244-251`.

An empty numeric submission becomes `Number("")`/`0`, which the validators clamp to the *minimum* (for example `digestChars` 200, `idleSleepMs` 5000, `maxSessionMs` 60000, `vadSilenceMs` 80). The user clearing a field to retype gets the most extreme legal value persisted.

**Fix direction:** treat an empty submission as "keep current", and show the clamped result in the field.

## LIFE-012 (P2) — Config-save failures are reported as success

**Evidence:** `extension.ts:243-256`, `config.ts:287-309`, `tui.ts` save path.

`saveVoiceConfig` throws on a read-only/unwritable path; both callers catch and `warn()` only. With debug off nothing is printed, so the TUI and `/voice set` report an update that never reached disk.

**Fix direction:** surface the failure through `ctx.ui.notify(..., "error")` and mark the TUI row unsaved. Test with a read-only config path.

## LIFE-013 (P2 risk) — A malformed config file is silently replaced

**Evidence:** `config.ts:273-285`.

`readSettingsFile` returns `{}` on any parse error, so a truncated `pi-voice.json` (interrupted write, disk full, manual edit) is loaded as "all defaults" and the next save overwrites the user's real settings with defaults.

**Fix direction:** back up and rename a corrupt file before writing defaults, and tell the user.

## Structural debt in this area

- `controller.ts` is 1824 lines spanning ownership, audio, socket, config, persistence, approvals, questions and rendering. The duplicated teardown paths (LIFE-002) are a direct consequence.
- Restart ownership is split three ways: `extension.applyConfig`, `extension.session_start`, and `commands.ts` install branches.
- `state.ts:25-49` and `controller.ts:1615-1625` cast Pi's session APIs through `unknown`; compatible today, silent drift tomorrow.
