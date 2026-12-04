Script completed
Wall time 0.1 seconds
Output:

Subagent sa-d5a68 (general · nvidia/minimaxai/minimax-m3.1-flash:high · 505.2kin/65.9kout) status: done

## Review

### Correct

- Capture is explicitly normalized to 16 kHz, mono, signed 16-bit PCM at `audio/native.ts:856-869`. Partial ffmpeg reads are carried into complete 20 ms/640-byte frames rather than dropped at `audio/native.ts:961-972`.
- Playback is requested as raw 24 kHz s16le at `audio/native.ts:169-186`; output gain is applied before the AEC reference is generated, keeping the reference and speaker signal consistent at `audio/native.ts:692-735`.
- Asynchronous playback-pipe failures are absorbed so `EPIPE` cannot escape as an uncaught exception at `audio/process.ts:144-158`.
- The ASR path resets its recognizer at reported endpoints at `audio/asr-wake.ts:202-205`.
- `npm test` completed successfully: smoke, lifecycle, process, crashlog, and sherpa test suites all passed.

### Fixed

- None; review was read-only.

## Confirmed defects

### P1 — AEC reference is aligned to enqueue time, not speaker time

**Locations:** `audio/aec.ts:73-78`, `audio/aec.ts:121-137`, `audio/native.ts:708-735`

**Trigger/failure sequence:**

1. The model supplies a playback chunk larger than one 20 ms capture frame, or ffplay already has queued audio.
2. `play()` submits the chunk and immediately pushes the entire resampled chunk into the AEC reference ring at `audio/native.ts:717-735`.
3. The next 20 ms microphone frame is processed at `audio/aec.ts:75-78`, where `#write` is treated as the sample time at the end of that microphone frame.
4. With a 100 ms reference chunk, the ring already contains samples that will not leave the speaker for another 80 ms. The filter correlates the microphone with that future/queued portion instead of the playback sample currently producing the echo.

The delay option cannot repair this: it is a fixed 40 ms at `audio/aec.ts:42`, not the unknown queue and chunk offset. In addition, `resample24kTo16k()` is stateless per call, so each playback chunk restarts the 1.5× resampling phase at sample zero at `audio/aec.ts:121-137`; linear interpolation is also not anti-aliased for 24→16 kHz downsampling.

**Root cause:** The reference ring has sample counts but no timestamps or common capture/playback sample clock. Enqueue time, ffplay consumption time, and microphone capture time are conflated.

**Impact:** Under normal multi-frame playback chunks or any backlog, the default NLMS filter learns the wrong acoustic path. Echo can remain audible to the model, the filter can attenuate near-end speech, and model speech can be falsely detected as a wake word.

**Fix direction:** Resample the reference into capture-sized frames using a stateful resampler with retained fractional phase and an anti-alias filter. Attach timestamps or maintain an estimated playback-consumption clock, and align reference and microphone samples by absolute sample time rather than by the latest enqueue index.

---

### P1 — KWS stream is never reset after a keyword result

**Location:** `audio/kws.ts:39-49`, `audio/kws.ts:188-195`

**Trigger/failure sequence:**

1. `decode()` returns a keyword and `getResult()` contains it.
2. `feed()` fires the callback at `audio/kws.ts:192-194` but never resets the stream; the local stream interface does not even expose `reset()`.
3. Sherpa retains the keyword result until the stream is reset. The installed runtime version is 2.0.3 (`test/sherpa.ts:10`); its Node wrapper exposes `reset(stream)` at https://unpkg.com/sherpa-onnx-node@2.0.3/keyword-spotter.js, and Sherpa’s official example says “Remember to call reset right after detected a keyword” at https://github.com/k2-fsa/sherpa-onnx/blob/master/python-api-examples/keyword-spotter.py.
4. After the transport later returns to sleep and resumes feeding the same stream, the stale result can fire again without a new wake utterance. It can also prevent a different keyword from being recognized.

**Root cause:** The wrapper consumes a stateful native stream but omits the state-clearing operation required by the upstream API.

**Impact:** False wake sessions after a prior KWS detection, repeated callbacks for the same keyword, and inability to recognize subsequent keyword variants reliably.

**Fix direction:** Extend `KwsStream` with `reset(stream)`, reset immediately after consuming a result, and reset the stream on wake/sleep transitions. Reset before invoking user code so a throwing callback cannot leave the native result uncleared.

---

### P1 — ASR segment state survives a wake and can suppress the next wake

**Locations:** `audio/asr-wake.ts:169-205`, `audio/native.ts:996-1053`

**Trigger/failure sequence:**

1. The ASR recognizes the wake phrase and sets `#firedInSegment = true` at `audio/asr-wake.ts:194-198`.
2. If the endpoint has not yet been reported, the segment state remains uncleared.
3. The normal wake path changes the transport to streaming, after which the recognizer is no longer fed because ASR/KWS calls occur only inside the `!this.#streaming` branch at `audio/native.ts:996-1053`.
4. Consequently, trailing silence cannot reach the recognizer and trigger its endpoint reset.
5. On the next sleep cycle, the old stream is resumed. If its text is identical, `text === this.#heard` skips it at `audio/asr-wake.ts:169-170`; if the old and new text are combined, `#firedInSegment` remains true and the new phrase is skipped at `audio/asr-wake.ts:188-189`.

**Root cause:** The recognizer’s segment/fired state is reset only by a detected endpoint, but the transport stops supplying audio before that endpoint can be observed.

**Impact:** The first wake can work while the next wake after a sleep cycle is missed, despite the user speaking the phrase again.

**Fix direction:** Explicitly reset the ASR stream and clear `#heard`/`#firedInSegment` after a successful wake or on every transition into streaming/sleeping. Alternatively, continue feeding trailing silence until the endpoint is reached.

---

### P1 — Tree cleanup is skipped when the directly spawned wrapper has exited

**Locations:** `audio/process.ts:88-115`, `audio/native.ts:904-909`

**Trigger/failure sequence:**

1. A Windows shim or another wrapper launches the real ffmpeg process and then exits while that descendant remains alive.
2. The capture `exit` handler calls `killTree(child)` at `audio/native.ts:904-908`, intending to remove the surviving tree.
3. At an `exit` event, `child.exitCode` or `child.signalCode` is already set. `killTree()` therefore returns immediately at `audio/process.ts:91-95`.
4. The POSIX process-group kill at `audio/process.ts:107-115` and the Windows `taskkill /T /F` path at `audio/process.ts:97-106` are never reached.

**Root cause:** The “tracked child is dead” check is incorrectly treated as “the entire descendant tree is dead.” The direct child and the process tree have different lifetimes.

**Impact:** The real ffmpeg can remain holding the microphone after the wrapper exits. The subsequent capture restart then encounters “device busy,” and the original leak/restart problem remains despite the tree-kill implementation.

**Fix direction:** Keep the POSIX process-group ID independently of the leader’s exit state and signal the group even after the leader exits. On Windows, use a Job Object or capture/track descendants before the wrapper can exit; `taskkill` rooted at an already-dead PID is not a reliable descendant cleanup mechanism.

---

### P1 — POSIX signal termination bypasses the audio-child cleanup hook

**Locations:** `audio/process.ts:29-37`, `audio/process.ts:56-62`

**Trigger/failure sequence:**

1. ffplay/ffmpeg is spawned detached into a separate POSIX process group at `audio/process.ts:56-62`.
2. Pi receives `SIGINT` or `SIGTERM`, or otherwise terminates through Node’s default signal path.
3. Cleanup depends solely on `process.once("exit", ...)` at `audio/process.ts:29-37`.
4. Node’s default `SIGINT`/`SIGTERM` handlers do not run the JavaScript `exit` listener; this is documented at https://nodejs.org/api/process.html#signal-events and confirmed by nodejs/node#2853.
5. Because the children are in another process group, they do not receive the terminal’s foreground `SIGINT`.

**Root cause:** The comment at `audio/process.ts:31-32` assumes the `exit` event catches crashes and signal exits. It does not cover Node’s default signal termination path.

**Impact:** Pi can exit while ffplay/ffmpeg continue running with the microphone or speaker device open, producing the same device-busy and orphan-process failures the managed-process code is intended to prevent.

**Fix direction:** Register explicit `SIGINT`, `SIGTERM`, and `SIGHUP` handlers that synchronously kill managed trees and then preserve the original exit status. Use a Windows Job Object as the corresponding parent-death guarantee. Fatal signals such as `SIGKILL` cannot be handled in-process and require OS-level parent-death/job mechanisms.

### P2 — `stop()` can race `start()` and be undone by the pending start

**Locations:** `audio/native.ts:500-505`, `audio/native.ts:523`, `audio/native.ts:549-585`, `audio/native.ts:599-615`

**Trigger/failure sequence:**

1. `start()` spawns ffplay at `audio/native.ts:523` and then awaits ASR or KWS creation at `audio/native.ts:549` or `audio/native.ts:563`.
2. `stop()` runs during that await. It clears the player/capture references and kills the currently known player at `audio/native.ts:599-615`.
3. The pending `start()` resumes and spawns capture at `audio/native.ts:584`, then sets `#started = true` at `audio/native.ts:585`.

**Root cause:** There is no start/stop generation or cancellation token, and `stop()` does not invalidate an in-progress start.

**Impact:** `stop()` can resolve while the transport subsequently becomes active with an open microphone, violating the `AudioSink.stop()` contract at `audio/native.ts:55-57`.

**Fix direction:** Add a lifecycle epoch. `stop()` must invalidate the current epoch, and `start()` must check it after every await and before spawning either child. Reset `#starting` in a `finally` block.

---

### P2 — Documented project-local Sherpa resolution is ignored

**Locations:** `audio/native.ts:27-30`, `audio/native.ts:563-571`, `audio/kws.ts:91`, `audio/kws.ts:118`, `audio/asr-wake.ts:106`, `sherpa.ts:153-158`, `sherpa.ts:179-185`

**Trigger/failure sequence:**

1. The caller supplies a workspace where `sherpa-onnx-node` is installed locally, as promised by `audio/native.ts:29-30`.
2. The transport passes that workspace to KWS creation at `audio/native.ts:563-571`.
3. KWS discards it in the `_cwd` parameter at `audio/kws.ts:91`; ASR has no cwd parameter at all.
4. Both call `loadSherpaModule()`, whose resolution references are only the managed directory, package root, and `process.cwd()` at `sherpa.ts:153-158`.

**Root cause:** The workspace value is not threaded into module resolution.

**Impact:** When `process.cwd()` differs from the session workspace and Sherpa exists only in that workspace, both ASR and KWS report “not installed” and the transport silently falls back to energy VAD.

**Fix direction:** Add a cwd/resolution-root parameter to `loadSherpaModule()`, `resolveSherpaEntry()`, and both recognizer factories. Include the supplied workspace’s `package.json` as a resolution reference.

---

### P2 — `auto` skips KWS whenever the ASR model is present, even if ASR cannot start or later fails

**Locations:** `audio/native.ts:537-582`, `audio/native.ts:1050-1063`

**Trigger/failure sequence:**

1. The ASR model is installed, so `wantsAsr` becomes true at `audio/native.ts:541`.
2. `wantsKws` is then false at `audio/native.ts:542`.
3. ASR construction fails because of an incompatible/incomplete model or provider-specific error. The code logs a fallback to energy VAD at `audio/native.ts:557-559`.
4. Even if ASR initially constructs but later reaches its failed state at `audio/asr-wake.ts:209-223`, no KWS was constructed to take over.

**Root cause:** The advertised ASR → KWS → energy fallback chain is implemented as a one-time choice based only on model-file presence.

**Impact:** A healthy KWS installation is not used when ASR is present but unusable, causing missed wake words.

**Fix direction:** In `auto` mode, attempt KWS after ASR creation fails. Construct KWS lazily if ASR later fails at runtime, or create both initially and choose the live engine by health state.

---

### P2 — ffplay spawn failure or early exit permanently disables playback

**Locations:** `audio/native.ts:781`, `audio/native.ts:831-853`, `audio/native.ts:895-901`

**Trigger/failure sequence:**

1. ffplay is removed, becomes unexecutable, or otherwise fails during `spawn()` after the earlier `hasBinary()` check.
2. The player error handler only reports the error at `audio/native.ts:781`.
3. As the capture handler itself documents at `audio/native.ts:895-901`, a spawn failure emits `error` and `close`, not `exit`; therefore the player `exit` recovery handler does not run.
4. `#player` remains assigned to the failed child at `audio/native.ts:853`, and subsequent `play()` calls drop audio.
5. Separately, an ffplay process that exits within its first second also is not respawned because of the age check at `audio/native.ts:844`.

**Root cause:** Spawn errors and early exits are not converted into the same retry state used for a healthy player crash.

**Impact:** The model can remain completely silent until the entire transport is restarted.

**Fix direction:** On player spawn error, clear the current player and schedule bounded backoff respawn. Apply the same recovery path to exits before the one-second health threshold, while retaining a crash-loop limit.

---

### P2 — Half-duplex barge-in discards the first 60 ms of the user’s speech

**Locations:** `audio/native.ts:1084-1105`

**Trigger/failure sequence:**

1. The model is speaking and half-duplex mode is active.
2. The user crosses the 0.05 RMS threshold.
3. The first three 20 ms frames are returned without being sent at `audio/native.ts:1095-1099`.
4. Only the fourth frame reaches `flush()` and `onMic()` at `audio/native.ts:1101-1107`.

**Root cause:** The onset-detection interval is used as a discard interval rather than as a prefix to retain.

**Impact:** The beginning of a barge-in is clipped. A short or consonant-initial command can become unintelligible or fail server-side activity detection.

**Fix direction:** Buffer the 60 ms used for onset confirmation. On confirmed barge-in, flush playback and then emit the buffered prefix followed by the current frame.

---

### P2 — Energy VAD treats sustained noise above the initial threshold as speech

**Locations:** `audio/native.ts:415`, `audio/native.ts:1065-1078`

**Trigger/failure sequence:**

1. The initial noise floor is 0.012 and the default multiplier is 2.2, giving an initial threshold of 0.0264 RMS.
2. A steady fan, hiss, or other background noise at 0.03 RMS is always above that threshold.
3. The floor is updated only in the below-threshold branch at `audio/native.ts:1068-1070`, so it can never rise to classify this noise as background.
4. Every frame increments `#voicedMs`; after six 20 ms frames, `audio/native.ts:1075-1078` emits a false energy wake.

**Root cause:** Noise-floor adaptation is conditional on already deciding that the signal is below the speech threshold.

**Impact:** Continuous non-speech noise can open a voice session roughly 120 ms after entering sleep mode.

**Fix direction:** Update the noise floor independently of the voice decision, using asymmetric rise/fall rates and hangover. For stronger discrimination, require speech-specific features rather than RMS alone.

---

### P2 — Concurrent KWS and ASR downloads share and delete the same staging directory

**Locations:** `sherpa.ts:105-125`, `sherpa.ts:648-670`, `sherpa.ts:689-710`, `sherpa.ts:712-754`

**Trigger/failure sequence:**

1. Managed KWS and ASR models have the same parent directory at `sherpa.ts:105-125`.
2. `downloadKwsModel()` and `downloadAsrModel()` call `fetchModel()` concurrently.
3. Both derive the same staging path, `.staging-${process.pid}`, at `sherpa.ts:689`, and both use `model.tar.bz2` at `sherpa.ts:690`.
4. Either call’s `cleanup()` at `sherpa.ts:692-700` can delete the other call’s archive or extracted files; both can also write the same archive path.

**Root cause:** Staging identity is based only on parent directory and process PID, not target or operation.

**Impact:** Concurrent installs can corrupt each other, fail extraction, or remove the other operation’s partially downloaded model.

**Fix direction:** Use a unique staging directory per operation, preferably via `mkdtemp`, including the target basename or a random suffix. Keep the archive inside that unique directory.

---

### P2 — npm timeout kills only the npm parent and reports completion before termination

**Locations:** `sherpa.ts:458-478`

**Trigger/failure sequence:**

1. `npm install` hangs or exceeds the 15-minute timeout.
2. The timeout calls `child.kill()` at `sherpa.ts:471-478`.
3. This kills the directly spawned npm process, not necessarily npm’s lifecycle/node-gyp descendants.
4. The promise resolves immediately at `sherpa.ts:478`, without waiting for `close`.

**Root cause:** The installer uses an ordinary `spawn()` rather than the project’s managed process-group helper and does not await process termination.

**Impact:** A child installer process can continue modifying the managed dependency directory after the UI reports a timeout, or survive indefinitely on Windows where killing a shell/wrapper does not kill its descendants.

**Fix direction:** Spawn npm in a managed process group, kill the complete group on timeout, and resolve only after the process tree is confirmed dead.

---

### P2 — Windows default-input cache has no invalidation or device validation

**Locations:** `audio/native.ts:113-126`, `audio/native.ts:140-152`

**Trigger/failure sequence:**

1. Windows auto-detection selects and caches the first audio device at `audio/native.ts:140-152`.
2. The microphone is later unplugged, renamed, disabled, or replaced.
3. Every subsequent start returns the cached name immediately at `audio/native.ts:118-126` without re-enumerating devices or testing the cached device.
4. The cache is never invalidated after capture failure.

**Root cause:** The cache has neither a TTL nor a failure-driven invalidation path and is not tied to the configured ffmpeg path.

**Impact:** Native capture can remain broken across restarts until the temporary cache file is manually removed.

**Fix direction:** Re-enumerate on capture-open failure, validate the cached device, expire the cache by age, and include the ffmpeg path/device identity in the cache key.

### P3 — Non-unity output gain corrupts a sample split across playback chunks

**Locations:** `audio/native.ts:383-398`, `audio/native.ts:692-718`

**Trigger/failure sequence:**

1. The live server supplies a PCM chunk whose byte count is odd, splitting an int16 sample across messages.
2. `outputGain !== 1` causes `scalePcm16()` to process only complete pairs within that chunk at `audio/native.ts:393-395`.
3. The trailing byte remains zero, and the next chunk starts a new sample boundary rather than completing the split sample.

**Root cause:** Playback has no one-byte carry analogous to capture’s frame carry at `audio/native.ts:961-972`.

**Impact:** With output gain enabled, split samples produce byte-level PCM corruption, clicks, and occasional pitch artifacts.

**Fix direction:** Carry an odd trailing byte between `play()` calls and process complete samples only. Validate or explicitly document an even-byte server chunk contract.

---

### P3 — Microphone probe resolves before the capture process has released the device

**Locations:** `audio/native.ts:303-320`, `audio/native.ts:353-368`

**Trigger/failure sequence:**

1. The probe reaches its sample count or timeout.
2. `finish()` calls `killTree(child)` and immediately resolves the promise at `audio/native.ts:309-320`.
3. On POSIX, `killTree()` returns after sending the signal; it does not wait for process exit or device closure.
4. A caller can immediately start the native transport while the probe process still owns the device.

**Root cause:** The probe has the same “signal sent” versus “process reaped and device released” distinction that `NativeTransport.stop()` explicitly handles elsewhere.

**Impact:** An immediate probe-to-start sequence can intermittently fail with “device busy.”

**Fix direction:** Await the child’s `close` event, with a bounded escalation to `SIGKILL`, before resolving the probe.

---

### P3 — Joined wake matching accepts ordinary phrases such as “HEY UP”

**Location:** `audio/wake-match.ts:116-145`

**Trigger/failure sequence:**

1. The configured phrase is `hey pi`.
2. The ASR transcript is `HEY UP`.
3. The joined candidate is `HEYUP`; the split compares `HEY` with `HEY` at distance 0 and `UP` with `PI` at distance 1.
4. The condition at `audio/wake-match.ts:137` accepts both halves, so the phrase matches.

**Root cause:** The joined path permits one edit in the short second word. This tradeoff is deliberate at `audio/wake-match.ts:109-114`, but it conflicts with the module-level claim that ordinary speech should not wake it.

**Root impact:** Common conversational phrases can open a voice session.

**Fix direction:** Require an exact short token in the joined path, or use a phoneme-aware score with an explicit whitelist of observed ASR variants. Add negative transcripts such as `HEY UP`, `HEY PO`, and `HEY P` to the matching test corpus.

## Uncertainty requiring upstream/runtime verification

### Native FFI handle lifetime — potentially P1/P2 if the addon has no finalizer

**Locations:** `audio/asr-wake.ts:30-41`, `audio/kws.ts:39-49`, `audio/native.ts:411-413`, `audio/native.ts:599-615`

- Local ASR/KWS wrappers retain native recognizer/stream handles but expose no `close`/`dispose`.
- `NativeTransport.stop()` does not clear its `#asr`/`#kws` references.
- The inspected Sherpa Node JS wrapper exposes `reset` but no explicit disposal method. Whether the native addon releases handles through a C++ finalizer was not established by repository evidence.
- If no finalizer exists, repeated transport recreation can leak native model/session memory. If finalizers exist, this is debt rather than a confirmed leak.
- **Verification needed:** Audit the native addon’s finalizer/ownership implementation and add a create-stop-create loop that observes native handle/memory counts.

### Playback format assumption — not a confirmed defect under the current server contract

**Locations:** `audio/native.ts:169-186`, `audio/native.ts:692-718`; upstream emit site `live/session.ts:873-879`

- Playback hardcodes 24 kHz mono s16le.
- The upstream session emits decoded PCM bytes without validating the `inlineData.mimeType` in the reviewed path.
- The current Gemini Live contract is expected to be 24 kHz PCM, so no current contract conflict was proven. A server-side format change or a different provider would silently change speed/channel interpretation.

### AEC double-talk detector behavior — plausible but not proven as a separate defect

**Location:** `audio/aec.ts:68-70`

- Adaptation freezes only after a previous echo estimate exists and microphone energy exceeds four times that estimate.
- Before convergence, a near-end utterance can be learned as an echo path. The current tests contain no simultaneous near-end plus echo case, so the practical severity depends on the acoustic path and convergence time.

## Test gaps and debt

- The AEC test at `test/smoke.ts:827-873` pushes exactly one 320-sample reference frame immediately before each matching 320-sample microphone frame. It does not test real playback chunk sizes, ffplay backlog, clock drift, a 24→16 kHz chunk sequence, or near-end speech. The resampler test at `test/smoke.ts:895-897` checks only output length.
- There is no fake-stream KWS test proving reset behavior, stale-result suppression, or behavior across wake/sleep transitions.
- There is no fake-recognizer ASR test for “wake before endpoint,” repeated identical phrases, endpoint ordering, or state reset across sleep cycles.
- The process-tree test at `test/process.ts:79-109` kills a live parent. It does not cover the parent exiting first while a grandchild survives, `SIGINT`/`SIGTERM`, uncaught termination, or Windows wrapper semantics.
- Native transport lifecycle tests use a fake sink; there is no test for the `start()`/`stop()` race, ffplay spawn failure, early ffplay exit, half-duplex prefix retention, or energy-VAD behavior under sustained noise.
- The sherpa installer tests at `test/sherpa.ts:291-330` cover one download at a time. There is no concurrent KWS+ASR download test, project-local cwd resolution test, or npm-descendant timeout test.
- No test covers odd-length PCM chunks with non-unity gain, Windows cache invalidation, or waiting for device release after `probeMic()`.
- Native FFI finalization and repeated create/stop memory behavior remain untested.

## Merge verdict

**BLOCK** — confirmed P1 defects remain in AEC timing, wake-engine state reset, and process-tree/signal cleanup.