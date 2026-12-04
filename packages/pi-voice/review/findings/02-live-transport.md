# Gemini Live transport findings

Scope: `live/session.ts`, `live/setup.ts`, `live/protocol.ts`, `probe.ts`, `capabilities.ts`, `crashlog.ts`, `keychain.ts`.

## LIVE-001 (P1, contract-dependent) — Resumption state is interpreted backwards

**Evidence:** `live/session.ts:769-789`; persistence side effect `controller.ts:1378-1383`.

**Trigger:** the server ends a session with a close that carries `sessionResumptionUpdate.resumable === false` (or an expired handle).

**What happens:** the handler treats "not resumable" as "keep the handle and keep resuming", while a genuinely resumable update is the case that advances the stored handle. The controller then persists the dead handle (`controller.ts:1391-1398`), so the next process start resumes a token the server has already invalidated and lands in the 1008/"not permitted" loop.

**Root cause:** the boolean is consumed as "a handle exists" rather than "this handle may be resumed".

**Impact:** the user's voice conversation context is destroyed and every later start needs a manual `/voice restart`.

**Fix direction:** on `resumable === false` clear `#handle`, emit `handleInvalid`, and persist the cleared state. Add a fake-server test that sends `resumable:false` and asserts no further resume attempt plus a cleared persisted handle.

## LIVE-002 (P1) — A clean close after setup reconnects forever without consuming the retry budget

**Evidence:** `live/session.ts:273` (`#attempt` only incremented in the non-clean branch), `live/session.ts:625-724` (`#scheduleReconnect`).

**Trigger:** the server accepts setup, then closes with 1000/undefined repeatedly (rotation loop, upstream restart loop, quota-driven clean close).

**What happens:** `const clean = code === 1000 || code === undefined` (`:709`) skips the increment, and the `#attempt >= MAX_RECONNECT_ATTEMPTS` guard at `:687,694` therefore never trips. Every 300 ms a new socket is dialled, forever.

**Root cause:** "clean" is used both to mean "reconnect promptly" and "do not count this as a failure".

**Impact:** unbounded socket churn against the user's project (quota/billing), a hot reconnect loop that also re-runs setup and re-sends the system instruction each time.

**Fix direction:** always increment a *consecutive clean close* counter; reset it only after a period of stable live state. Keep the prompt 300 ms delay but let the cap apply.

## LIVE-003 (P1) — Setup timeout followed by a fatal close strands the session

**Evidence:** `live/session.ts:291-338` (setup timer), `live/session.ts:676-705` (fatal branch), `:752-768`.

**Trigger:** the server never sends `setupComplete` and then closes with a code classified as fatal (auth/quota).

**What happens:** the setup timeout clears the socket and emits `error`, but the fatal branch sets `#fatal = true`, emits `error` and returns *without* scheduling a reconnect; the wake path is not armed either because the session never went `dormant`. The controller is left `running` with a dead session and no way back except a manual restart.

**Root cause:** the fatal path assumes setup already completed; the setup-timeout path assumes a retry will be scheduled by the close handler.

**Impact:** "voice is on" but permanently silent, with the wake phrase unable to help.

**Fix direction:** unify termination: any terminal state must either schedule a retry or emit `dormant` so the wake path can re-enter. Test the timeout-then-fatal sequence explicitly.

## LIVE-004 (P1, contract-dependent) — Configured Gemini 3.8 setup sends an unsupported thinking configuration

**Evidence:** `live/setup.ts:37-50`, `capabilities.ts:35-46`, `config.ts:243` (`thinkingLevel` validator), `config.ts:113-121` (default model `gemini-3.8-live`).

**Trigger:** default config (`model: gemini-3.8-live`, `thinkingLevel: ""`) or an explicit `minimal|low|medium|high`.

**What happens:** the setup builder emits a thinking config for 3.8 using the 2.5 field shape/levels; the model rejects setup, and the rejection surfaces as the LIVE-003 dead end.

**Root cause:** the capability table is hand-maintained and 3.8's thinking semantics/default tool behaviour are not represented.

**Impact:** the *default* configuration can fail to connect at all — the highest-blast-radius item in this file.

**Fix direction:** verify the current 3.8 setup contract, encode it in the capability table, and add a setup-shape test per supported model. Until verified, treat any 3.8 setup rejection as a release blocker.

## LIVE-005 (P2) — A GoAway timer can outlive its socket and strand reconnection

**Evidence:** `live/session.ts:359-429` (connect/close), `:573-581` (GoAway arm), `:791-829`.

The GoAway timer is armed per connection but cleared only in `connect()`/`close()`. If the socket closes first, the timer still fires and calls `reconnectNow()`/`connect()` on a closed session, clearing `#reconnectTimer` state and confusing `#closing` bookkeeping; the observed result is a session that never dials again.

**Fix direction:** scope the timer to the socket generation (clear it in the close handler) and no-op when `#ws` is not the socket that armed it.

## LIVE-006 (P2) — Protobuf response frames are ignored

**Evidence:** `live/session.ts:727-750` (`asText` returns undefined for non-JSON), `live/protocol.ts:117-133`.

The transport assumes JSON. A server that selects protobuf (the API supports it) yields no setup, no audio, no tool calls, and the session sits in `connecting` until the setup timeout — which then hits LIVE-003.

**Fix direction:** either negotiate JSON explicitly and fail loudly on a binary non-JSON frame, or implement the protobuf decode path.

## LIVE-007 (P2) — Capability fields are dead or wrong; the table has drifted

**Evidence:** `capabilities.ts:21-31` (`toolScheduling`, `nativeAudio`, `contextWindow` have no effective consumer), `live/protocol.ts:39-43` (`FunctionResponse` cannot express the scheduling field the table promises), `live/setup.ts:53-59,148-153` (setup fields are not actually filtered by capabilities), `bridge/tools.ts:47-73`.

Documented drift: 3.8 thinking/default tools, extended-thinking completion, 2.5 affective dialog, native-audio language handling, proactive audio.

**Fix direction:** delete unused fields or wire them; derive setup filtering from the table so the claim in `setup.ts` becomes true; add a per-model setup snapshot test.

## LIVE-008 (P2) — Extended thinking completion is treated as model idle

**Evidence:** `live/session.ts:884-898`, consumer `controller.ts:1336-1341`.

`generationComplete` is handled like `turnComplete`, so `#modelTurnOpen` clears while the model is still thinking; the idle gate can then mute the mic mid-answer and a notice can be pushed into the still-open generation.

**Fix direction:** only `turnComplete`/`interrupted` clear the turn flag; keep a separate "generating" state for extended thinking.

## LIVE-009 (P2) — Queued critical messages can be silently dropped

**Evidence:** `live/session.ts:238-243` (`OUTBOX_LIMIT = 64`), `:412-414` (`sendText` while not setup), `:557-571` (flush).

Text sent while the socket is not yet `setupComplete` is queued, and the queue is a plain array capped at 64 with drop-on-overflow. A long outage plus several notices/answers loses the *oldest* messages, which are exactly the ones the user is waiting on, with no signal to the controller.

**Fix direction:** classify queued items (notice/answer/approval) and never silently drop the important classes; surface overflow to the controller so the user is told.

## LIVE-010 (P2) — `probe.ts` error handling can throw or misreport success

**Evidence:** `probe.ts:24-32`, `:91-118`.

The probe parses server frames with substring matching, throws on an unexpected shape in one branch, and returns `ok` for a frame it only partially understood.

**Fix direction:** reuse `parseServerMessage`, return a discriminated result, and add tests for malformed frames.

## LIVE-011 (P2) — Crash diagnostics lose post-reload activity and grow forever

**Evidence:** `crashlog.ts:38-49,79-96,116-119,158-165`.

The trail and recorder are module-local, so `pi.reload` resets them; the log file is appended without rotation.

**Fix direction:** keep state on `globalThis`; rotate by size/record count and read only the tail for `lastCrash()`.

## LIVE-012 (P3) — Blob fallback can process stale frames

**Evidence:** `live/session.ts:727-750` with close handling at `:359-374`.

If a platform delivers a `Blob` and the socket closes before `blob.text()` resolves, the close handler does not bump the generation, so the resolved text is processed against a dead socket. Low reachability because Node honours `binaryType = "arraybuffer"`.

**Fix direction:** compare socket identity, or increment the generation on close.

## LIVE-013 (P3) — Crash-log path ignores `PI_AGENT_DIR`

**Evidence:** `crashlog.ts:62-75` vs `keychain.ts:25-27`.

With a custom agent directory and no `PI_SESSION_FILE`, crash records land in `~/.pi/agent` while the rest of the package uses the configured directory, so `/voice diagnose` may not find them.

## LIVE-014 (P3) — Arbitrary Live URL override receives the real API key

**Evidence:** `live/protocol.ts:15-29`.

`PI_VOICE_LIVE_URL` is appended with the real Gemini key with no scheme/host trust boundary; a plaintext remote `ws://` override exfiltrates the credential. Requires a hostile or misconfigured override.

**Fix direction:** allow `ws://` only for loopback, require `wss://` remotely, and make credential forwarding an explicit opt-in.

## Credential references are sent literally (P2, security-adjacent)

**Evidence:** `keychain.ts:39-75,100-113`; Pi's contract `node_modules/@earendil-works/pi-coding-agent/dist/core/auth-storage.js:185-216` and `.../resolve-config-value.js:117-128`.

Pi supports `$VAR`, `${VAR}`, `env:` and command credential forms in config values. `resolveGeminiKey` only expands a plain `$VAR`/`${VAR}` shape (and not the other forms), so `apiKey: "env:GEMINI_API_KEY"` is transmitted verbatim as the API key and every start fails authentication.

**Fix direction:** reuse Pi's exported resolver instead of a partial reimplementation, and add tests for each supported form (the current tests at `test/smoke.ts:587-599,668-706` cover only literal keys).
