Script completed
Wall time 0.1 seconds
Output:

Subagent sa-58971 (general · nvidia/minimaxai/minimax-m3.1-flash:high · 830.8kin/95.5kout) status: done

## Review

### Correct

- **No files were modified.** This was a static, read-only review; no test commands were run.
- The Pi extension API usage checked is consistent with the installed API: `pi.appendEntry()` custom entries, branch reconstruction through `ctx.sessionManager.getBranch()`, `tool_call` blocking, `pi.events`, and TUI-only `ctx.ui.custom()` usage (`state.ts:28-41,79-84`; `extension.ts:435-474,505-532`; `tui.ts:628-636`).
- Config replacement is atomic and owner-only on POSIX, with temporary-file cleanup (`config.ts:287-307`).
- The normal controller teardown clears timers, cancels prompts, disposes bridge subscriptions, and awaits both the Live socket and native transport before releasing the workspace lock (`controller.ts:667-746`).
- **No P0 or P3 findings.**

### Fixed

- None; review was read-only as requested.

## Confirmed defects

### P1 — Turning “Voice enabled” off does not stop an active voice session

**Location:** `config.ts:19-21`; `extension.ts:243-276`; `controller.ts:762-816`

- **Trigger:** Start voice, then set `enabled: false` through `/voice set {"enabled":false}` or the TUI “Voice enabled” switch.
- **Root cause:** `applyConfig()` forwards the new config to `controller.updateConfig()`, but `updateConfig()` neither treats `enabled` as a restart key nor stops an already-running controller. The documented master switch only gates future starts (`config.ts:19-21`).
- **Impact:** The socket, microphone, and wake transport remain active even though the UI/configuration says voice is disabled. This is a privacy-relevant state mismatch and can leave the user believing recording has stopped when it has not.
- **Fix direction:** Handle `enabled` transitions centrally in the extension/controller lifecycle: transition `true → false` through the serialized stop path, and reject or explicitly start on `false → true` according to the intended master-switch semantics.

### P1 — A stop racing start can release the workspace lock before the old socket is closed

**Location:** `controller.ts:519-533,667-763`

- **Trigger:** Call `/voice off` while `start()` is awaiting native startup or another asynchronous startup step, after the Live session has been created.
- **Root cause:** `stop()` and the failing/cancelled `#start()` can invoke `#teardown()` concurrently. The first teardown removes `#session` and awaits `session.close()`; the second sees no session, completes, and reaches `releaseLock()` while the first teardown is still awaiting the old socket close. Teardown is not single-flight or reentrancy-safe.
- **Impact:** Another Pi process can acquire the lock and dial while the old server client slot is still occupied, producing the documented 1008 “already connected” failure or a duplicate/ambiguous ownership transition.
- **Fix direction:** Serialize teardown with a shared promise/single-flight cleanup path. Only the teardown that actually closes the session and native transport should release the lock, and release must occur after all close promises have settled.

### P1 — `/voice sherpa` and `/voice asr` can start two overlapping restarts while voice is running

**Location:** `commands.ts:379-390,432-441`; `extension.ts:241-273`; `controller.ts:783-787`

- **Trigger:** Run `/voice sherpa` or `/voice asr` while voice is already running.
- **Root cause:** `runtime.patch({ wakeEngine: ... })` reaches `applyConfig()`. Since `wakeEngine` is a transport restart key, `applyConfig()` already launches an asynchronous stop/start rebuild (`extension.ts:262-273`). The command then independently calls `runtime.stop()` and `runtime.start()` (`commands.ts:383-386,434-437`). The two lifecycles share and reassign the mutable extension-level `controller` variable.
- **Impact:** Overlapping stop/start operations can remove a newly registered controller from the registry, orphan a running controller, or make the replacement fail on the workspace lock. The command can also report a successful restart when a hidden controller—not the reported one—was restarted.
- **Fix direction:** Give configuration changes one restart owner. Either make `runtime.patch()` expose an awaitable rebuild promise, or have these commands request a restart and await that single operation rather than performing a second stop/start.

### P2 — Config and persisted-state updates are vulnerable to cross-process lost updates

**Location:** `config.ts:273-299`; `persist.ts:40-64,110-128`

- **Trigger:** Two Pi processes save different settings or resumption state concurrently. For persisted state, two workspaces may update the shared state file at nearly the same time.
- **Root cause:** Both implementations perform an unlocked read-modify-write followed by `renameSync()`. `persist.savePersistedHandle()` re-reads at line 128, but there is still a time-of-check/time-of-use window between that read and the rename. A writer can therefore rename a stale merged snapshot over a newer one. Unique temporary names prevent malformed JSON but do not prevent lost updates.
- **Impact:** A config change can silently disappear; a workspace’s valid resumption handle can be removed; and the sequence check in `persist.ts:115-122` can be evaluated against stale state, allowing an older connection’s handle to overwrite a newer one.
- **Fix direction:** Serialize read/merge/rename with a cross-process file lock, and revalidate sequence state while holding that lock. Separate per-workspace persisted-state files would also remove the cross-workspace contention.

### P2 — `/reload` leaves the controller’s config-change callback attached to the disposed extension instance

**Location:** `controller.ts:216,225,1022-1043`; `extension.ts:181-189,363-390`

- **Trigger:** Reload Pi while voice is running, then let the voice model invoke `voice_always_on`.
- **Root cause:** The controller survives reload, but `#onConfigChange` is a readonly callback created by the old extension instance. Reload correctly replaces the question-answer relay (`extension.ts:367-369`; `controller.ts:1121-1123`) but does not replace the config-change callback. The old callback updates the old module instance’s local `config` and writes the file, while the new extension instance retains its own stale `config`.
- **Impact:** `/voice status` and subsequent TUI/command patches use stale config. A later patch can overwrite the just-persisted `alwaysOn` change and revert the effective controller setting.
- **Fix direction:** Add a rebindable config-change relay analogous to `setAnswerRelay()`, and install the new extension callback during reload. Alternatively, make the controller’s persisted config the single source of truth and expose it to the current extension runtime.

### P2 — Wake phrases and wake sensitivity appear changed but are not applied to a running transport

**Location:** `controller.ts:610-621,783-787`; `tui.ts:463-464`

- **Trigger:** While voice is running, edit `wakePhrases` or `wakeSensitivity` in the TUI or with `/voice set`.
- **Root cause:** These options are consumed when the native transport is constructed, but neither is included in `controller.updateConfig()`’s transport restart keys. `applyConfig()` therefore updates and persists the config without rebuilding the transport.
- **Impact:** The settings UI reports the new value, but ASR wake phrases and native/sherpa sensitivity continue using the old values until a manual restart.
- **Fix direction:** Add both options to the transport restart set, or expose explicit hot-update methods on `AudioSink` for the affected engines.

### P2 — Clearing a numeric TUI field silently writes zero and can trigger an extreme clamped value

**Location:** `tui.ts:381-418,515-528`; `config.ts:248-252`

- **Trigger:** Open a numeric setting such as “Idle sleep (ms)” or “Max session (ms)”, clear the text, and press Enter.
- **Root cause:** `TextField` permits an empty submitted string, while `applyChange()` executes `Number(value)`. JavaScript converts `""` to `0`; normalization then clamps that zero to the field minimum.
- **Impact:** An accidental clear can change, for example, idle sleep from 45 seconds to the 5-second minimum or max session to 60 seconds. The change is persisted immediately.
- **Fix direction:** Treat an empty string as “no change” or require an explicit non-empty value before converting. Preserve the previous value when conversion fails.

### P2 — Configuration-save failures are reported as successful updates

**Location:** `config.ts:287-307`; `extension.ts:243-251`; `commands.ts:450-463,498-521`

- **Trigger:** Point `PI_VOICE_CONFIG` at an unwritable file/directory, make the config file read-only, or otherwise cause `saveVoiceConfig()` to throw, then run `/voice key`, `/voice set`, or edit the TUI.
- **Root cause:** `applyConfig()` catches the save error and records only a warning; `runtime.patch()` still returns normally. Commands then unconditionally print messages such as “api key saved” or “config updated”.
- **Impact:** The UI falsely reports that the change was persisted. An API key or setting can disappear on restart, with the only immediate evidence hidden behind warning/debug reporting.
- **Fix direction:** Propagate a typed persistence result/error through `runtime.patch()` and make command/TUI callers report failure explicitly. Do not claim “saved” unless the atomic write completed.

### P2 — A malformed persisted-state entry silently disables all later state writes and can leave temporary files behind

**Location:** `persist.ts:40-65,67-77`

- **Trigger:** Corrupt `pi-voice-state.json` into valid JSON containing a null/non-object workspace value, or cause the temporary write/rename to fail.
- **Root cause:** `readAll()` casts the parsed object without validating each entry. `prune()` assumes every entry is an object and dereferences `entry.updatedAt`/`entry.handle`. Its resulting exception is swallowed by the broad catch in `writeAll()`. That catch also does not remove the unique temporary file created at line 59.
- **Impact:** Every subsequent resumption-handle write can fail silently, so continuity is no longer persisted. Repeated write/rename failures accumulate partial or stale temporary files containing session data.
- **Fix direction:** Validate and discard malformed individual entries, make cleanup unconditional in `writeAll()`’s catch path, and surface/log write failures rather than silently discarding them.

## Risks / uncertainties

### P2 risk — A malformed config file is treated as an empty file and then replaced

**Location:** `config.ts:273-299`

- **Trigger:** Put invalid JSON in `pi-voice.json`, then save any setting.
- **Evidence:** `readSettingsFile()` catches parse errors and returns `{}`; `saveVoiceConfig()` reuses that result and renames a newly generated file over the original.
- **Impact:** If the file is dedicated exclusively to pi-voice, this acts as recovery. If other namespaces or hand-authored data are present, they are irrecoverably discarded.
- **Fix direction:** Confirm the file’s ownership contract. If it is shared, distinguish “missing” from “malformed” and refuse destructive replacement without explicit confirmation or backup.

### P2 risk — Extension-level controller replacement is vulnerable to concurrent lifecycle callers

**Location:** `extension.ts:168-237,241-273`

- **Trigger:** A command, session shutdown, and config-triggered rebuild overlap.
- **Evidence:** The extension stores the current controller in one mutable variable; `stop()` removes the registry entry using whatever controller variable is current after an `await`, then unconditionally clears it.
- **Impact:** A replacement controller can be removed from the registry or hidden from the extension.
- **Fix direction:** Snapshot the controller being stopped and use identity-checked removal/clearing. Prefer one serialized lifecycle queue shared by commands, shutdown, and rebuilds.
- **Confidence note:** The exact concurrency depends on Pi’s event/command serialization guarantees, which were not established for every caller.

## Strong test gaps

- No direct tests in `test/` exercise `registerVoiceCommands()`, `openVoiceTui()`, `getController()`, or `readVoiceState()`; the command, TUI, registry, and session-state wrappers are therefore largely untested.
- Persistence tests are sequential only (`test/smoke.ts:995-1011`). Add forced-interleaving tests for config/state lost updates, stale sequence races, malformed entries, failed writes, and temporary-file cleanup.
- No extension-level reload test covers a config-changing voice tool after rebind.
- No delayed-close fake-server test proves that the workspace lock remains held until the old Live socket is fully closed when stop races start.
- No test covers `/voice sherpa` or `/voice asr` while already running; this is needed to detect the double-restart path.
- No TUI component test covers empty, malformed, or out-of-range numeric submissions.
- No test makes `saveVoiceConfig()` fail and asserts that commands/TUIs report “not saved” rather than success.

## Notable debt

- `controller.ts:107-1824` is a very large state-machine class combining ownership, audio, Live socket lifecycle, configuration transitions, persistence, approvals, questions, and status rendering. The separate catch-path and stop-path teardown calls are a direct consequence of that consolidation and made the cleanup race difficult to prevent.
- Restart ownership is split between `extension.ts` and `commands.ts`; a single lifecycle orchestrator would remove duplicate stop/start semantics.
- `state.ts:26-35` and `controller.ts:1617-1637` use broad `unknown` casts around Pi session APIs. The current API is compatible, but these casts can hide future contract drift.
- `persist.ts` suppresses all write failures, including corruption-induced exceptions, which materially reduces diagnosability.

## Merge verdict

**BLOCK** — three P1 lifecycle/state defects remain: disabling voice does not stop it, stop/start cleanup can release ownership early, and the sherpa/ASR command path can launch overlapping restarts.