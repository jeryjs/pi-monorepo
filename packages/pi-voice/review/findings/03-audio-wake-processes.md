# Audio, wake engine and process findings

Scope: `audio/aec.ts`, `audio/native.ts`, `audio/kws.ts`, `audio/asr-wake.ts`, `audio/wake-match.ts`, `audio/process.ts`, `sherpa.ts`.

What is already right: capture is normalized to 16 kHz mono s16le (`audio/native.ts:856-869`) and partial reads are carried into whole 20 ms/640-byte frames instead of being dropped (`:961-972`). The defects below are all in the *state* around that path.

## AUDIO-001 (P1) — AEC reference is aligned to enqueue time, not speaker time

**Evidence:** `audio/aec.ts:45-51,73-78,121-137`; `audio/native.ts:692-735`.

**Trigger:** any playback chunk larger than one 20 ms capture frame, or any ffplay backlog.

**What happens:** `play()` writes the chunk into ffplay's stdin and *immediately* pushes the whole resampled chunk into the AEC ring (`audio/native.ts:717-735`). `process()` then aligns the reference so that the newest pushed sample sits at the end of the mic frame (`aec.ts:75`). With a backlog of `queuedMs` the real loudspeaker is still playing audio from hundreds of milliseconds ago, so the canceller subtracts a signal the speaker has not produced yet and fails to cancel the one it has. `#playingUntil` (`:712-715`) already computes the backlog — the reference path simply ignores it.

**Root cause:** the reference timeline is "when bytes were handed to the player", the mic timeline is "when sound left the speaker"; no clock translation exists.

**Impact:** with the default `nativeAec: "nlms"` (`config.ts:161`), the model hears itself exactly when the answer is long — the case the feature exists for. Users are pushed to `half-duplex`, which loses barge-in.

**Fix direction:** delay the reference by the measured backlog (a reference ring that is advanced by wall-clock playback progress, or push reference only as `queuedMs` drains), and drive the AEC from a single playback clock. Test with realistic chunk sizes (e.g. 60–120 ms), a pre-seeded backlog, and 24→16 kHz chunk boundaries.

## AUDIO-002 (P1) — KWS stream is never reset after a keyword result

**Evidence:** `audio/kws.ts:62-176` (feed/result path), `audio/native.ts:1134-1146` (`#onKeyword`).

The spotter emits a keyword when the model reports one, but nothing calls `reset()` on the stream afterwards, and the internal "fired" bookkeeping is not cleared. The recognizer keeps the matched audio in its state, so the next phrase either does not fire or fires immediately on the tail of the previous one. The 1200 ms cooldown in `#onKeyword` masks the second case briefly, then the engine is deaf.

**Root cause:** the wake engine models "detect" but not "detect → reset → detect".

**Impact:** the wake word works once per process; the user must restart Pi to be heard again.

**Fix direction:** reset the stream after every accepted keyword (and on `setStreaming` transitions), expose the reset in the fake-stream test, and assert two consecutive wakes.

## AUDIO-003 (P1) — ASR segment state survives a wake and can suppress the next wake

**Evidence:** `audio/asr-wake.ts:155-206`, `audio/native.ts:1149-1159`.

**`#firedInSegment`/`#heard` are cleared only on an endpoint or a rewrite.** After a wake the controller replays pre-roll into the mic (`#emitWake`), the recognizer extends the *same* segment with the replayed audio, and `text.startsWith(this.#heard)` keeps `firedInSegment` true, so the 1200 ms cooldown plus the segment flag swallow the next real phrase. The comment at `:173-179` acknowledges the rewrite case but not the replay case.

**Fix direction:** reset the recognizer stream in `reset()/on wake`, and clear `firedInSegment` when the transport is told the wake was consumed. Add a fake-recognizer test for wake → replay → second wake.

## AUDIO-004 (P1) — Tree cleanup skipped when the wrapper exits first

**Evidence:** `audio/process.ts:88-142` (`killTree`), `audio/native.ts:895-910` (capture `exit` handler).

**`killTree` walks `#managed` to find the child's descendants.** When the directly spawned shim exits first (a wrapper that backgrounds the real binary), the child is no longer in the managed set by the time `exit` fires, so the `killTree(child)` at `:908` is a no-op and the real ffmpeg keeps the microphone. The next spawn then fails with "device busy" and the restart ladder burns its five attempts.

**Fix direction:** record the process group/session id at spawn time on the child object itself and kill by group, independent of the managed-set lookup. Test with a parent that exits while a grandchild survives.

## AUDIO-005 (P1) — POSIX signal termination bypasses the cleanup hook

**Evidence:** `audio/process.ts:88-173` (including the `process.on("exit")`/`SIGINT`/`SIGTERM` handlers), `audio/native.ts:630-664` (`stopGracefully`).

The signal handlers call `killAllManaged()`, but `killTree`'s POSIX branch sends the signal to the *child pid only* (no `process.kill(-pid)`), and the audio children are spawned detached without a controlling group in the path the handler uses. On `SIGINT`/`SIGTERM` the real ffmpeg/ffplay survive as orphans holding the device and the pipe.

**Fix direction:** spawn with `detached: true` and kill `-pid` (group) in both `killTree` and the signal path; verify with a real orphan test on Linux and the Windows job-object path on Windows.

## AUDIO-006 (P2) — Native `stop()` can race `start()`

**Evidence:** `audio/native.ts:437-560` (`start`), `:618-664` (`stopGracefully`).

`start()` sets `#started = true` early and awaits device probing; a `stop()` landing mid-start runs `stopGracefully`, but the pending `start()` then spawns capture/player and sets `#started` again, leaving a transport the controller believes is stopped. Mirrors LIFE-002 at the audio layer.

**Fix direction:** a generation counter inside the transport; `stop()` bumps it and `start()` aborts if its generation is stale.

## AUDIO-007 (P2) — Documented project-local Sherpa resolution is ignored

**Evidence:** `sherpa.ts:162-193` (`resolveSherpaEntry` searches only managed dirs), `:421-445` (`npmInvocation`), README instructions for a project-local install.

A user who follows the documented `npm install sherpa-onnx-node` in their project is still told the runtime is missing, because resolution never looks at `cwd`.

**Fix direction:** resolve from `cwd` first, then the managed dir; test with a fake project-local `node_modules`.

## AUDIO-008 (P2) — `auto` skips KWS whenever the ASR model exists

**Evidence:** `audio/native.ts:599-615`.

The `auto` selection checks only "is the ASR model directory present", not whether `NativeAsrWakeSpotter.create()` succeeded. A corrupt/incomplete ASR model therefore disables wake entirely instead of falling back to KWS, and a later ASR failure (`#failed`) does not re-arm KWS either.

**Fix direction:** decide after attempting creation, and fall back to KWS on `failed`.

## AUDIO-009 (P2) — ffplay spawn failure/early exit permanently disables playback

**Evidence:** `audio/native.ts:790-853`.

The respawn is gated on `Date.now() - #playerSpawnedAt > 1000`, so a player that dies within the first second (missing binary, rejected option on a new ffmpeg build) never respawns; `play()` then returns early forever (`:688-690`). The `PLAYER_OPTION_ERROR` minimal-args retry (`:190,812`) only helps if the process stays alive long enough.

**Fix direction:** count attempts like capture does, retry with the minimal arg set on early death, and surface an error after the ladder is exhausted.

## AUDIO-010 (P2) — Half-duplex barge-in discards the first 60 ms

**Evidence:** `audio/native.ts:1084-1107`.

The 60 ms voiced-count gate returns before `onMic`, so the first syllable of the barge-in is never sent — the model is cut off but does not hear the interruption.

**Fix direction:** buffer those frames and flush them with the barge-in, or keep the pre-roll and submit it.

## AUDIO-011 (P2) — Energy VAD treats sustained noise as speech

**Evidence:** `audio/native.ts:1062-1079`.

The noise floor is only adapted while `wakeRms < threshold`; a fan or air conditioner that starts above the initial 0.012 floor keeps every frame above threshold and the 120 ms counter fires a wake.

**Fix direction:** adapt the floor on a slow percentile of frame energy regardless of threshold, and require a rise *over the adapted floor* plus a minimum duration.

## AUDIO-012 (P2) — Concurrent KWS+ASR downloads share one staging dir

**Evidence:** `sherpa.ts:672-758`.

`staging = .staging-<pid>` and `archive = "model.tar.bz2"` are per-process, not per-target, so `/voice sherpa` and `/voice asr` in one process collide and `cleanup()` deletes the other's partial extract.

**Fix direction:** include a per-target hash (and a random suffix) in the staging path.

## AUDIO-013 (P2) — npm timeout kills only the parent

**Evidence:** `sherpa.ts:448-508`.

`child.kill()` on the npm shim leaves the actual `node` install running, and `finish()` resolves the step as failed while the install continues to write into the managed dir.

**Fix direction:** spawn the npm invocation through `spawnManaged`/`killTree`, and await the group's exit before resolving.

## AUDIO-014 (P3) — Windows input cache never invalidated

**Evidence:** `audio/native.ts:106-159`.

The cached `audio=<name>` is returned without re-enumeration or validation and is never cleared after a capture failure, so a removed/renamed device keeps failing until the user deletes `/tmp/pi-voice-input-cache.txt` by hand.

**Fix direction:** TTL + invalidation on capture-open failure, and key the cache by ffmpeg path.

## AUDIO-015 (P3) — Non-unity output gain corrupts a split sample

**Evidence:** `audio/native.ts:383-398,692-718`.

`scalePcm16` processes only complete pairs within a chunk; an odd trailing byte is left zero and the next chunk starts a new boundary, clicking/pitch-shifting. Capture has a carry; playback does not.

**Fix direction:** carry the odd byte between `play()` calls.

## AUDIO-016 (P3) — Mic probe resolves before the device is released

**Evidence:** `audio/native.ts:263-368`.

`finish()` sends the signal and resolves immediately; on POSIX the probe process may still hold the device, so an immediate start fails "device busy".

**Fix direction:** await `close` with bounded `SIGKILL` escalation, as `NativeTransport.stop()` already does.

## AUDIO-017 (P3) — Joined wake matching accepts ordinary phrases

**Evidence:** `audio/wake-match.ts:116-145`; reproduced: `matchWakePhrase("hey up", ["hey pi"])` matches with one edit in the short word.

Deliberate per the comment at `:109-114`, but it contradicts the module doc at `:1-14` ("must not fire on ordinary speech").

**Fix direction:** exact short token in the joined path, or a phoneme-aware score; add `HEY UP`/`HEY PO`/`HEY P` negatives to the corpus.

## Runtime-dependent: native FFI handle lifetime

**Evidence:** `audio/asr-wake.ts:30-41`, `audio/kws.ts:39-49`, `audio/native.ts:411-413`, `:599-615`.

Neither wrapper exposes `close`/`dispose`, and `NativeTransport.stop()` does not clear `#asr`/`#kws`. If the installed addon has no finalizer, every transport recreation leaks model/session memory. Verify the addon's ownership implementation and add a create/stop loop that watches native memory.

## Not a defect today: 24 kHz playback assumption

`audio/native.ts:169-186,692-718` hardcodes 24 kHz mono s16le and `live/session.ts:873-879` does not validate `inlineData.mimeType`. The current contract is 24 kHz PCM, so this is a latent coupling, not a bug.
