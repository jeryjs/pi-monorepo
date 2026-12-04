# Locking, persistence, configuration and security

Scope: `lock.ts`, `persist.ts`, `config.ts`, `keychain.ts`, `util.ts` (redaction), `live/protocol.ts` (URL trust), `bridge/prompt.ts` (prompt boundary).

## Locking

### LOCK-001 (P1) — First-owner acquisition has a two-writer race

**Evidence:** `lock.ts:147-205` (`acquireLock`), `lock.ts:214-242` (`writeLock`).

**Interleaving:**

1. Process A wins `openSync(path, "wx")` and pauses before writing the JSON payload.
2. Process B observes the empty file, takes the stale/empty branch under its own claim, writes and verifies its lock.
3. A finishes writing and renames its lock over B's file, then verifies successfully.

Both callers return `ok: true`.

**Root cause:** exclusive creation reserves the *pathname*, but the payload is not written through that exclusive descriptor; the later atomic rename can overwrite another owner's file.

**Impact:** two Live sockets and two microphones — precisely what the lock exists to prevent.

**Fix direction:** for the creator, write and `fsync` the complete JSON through the `wx` descriptor and never rename afterwards. Reserve rename-based replacement for claim-serialized takeover only. Test the interleaving deterministically (pause the creator with a hook).

### LOCK-002 (P1) — A live owner is displaced after 12 hours

**Evidence:** `lock.ts:30-32` (the 12 h constant), `:73-78` (`isStale`), `:181-201` (the takeover branch of `acquireLock`).

`isStale` compares `startedAt` against the age limit *even when the recorded pid is alive*, so a long-running Pi session loses voice to a second session that starts later.

**Fix direction:** refresh a heartbeat while the owner lives and derive staleness from liveness/heartbeat, not age alone; if pid-reuse protection is needed, record process-start identity too. Test with a lock older than the limit whose pid is alive.

### LOCK-003 (P2) — Concurrent takeover requests can both succeed

**Evidence:** `lock.ts:313-350` (`requestTakeover`).

Two processes that both observe "no pending request" each write and rename their own request file; the owner honours only the last, and the other caller was told its handover was pending.

**Fix direction:** serialize creation with an exclusive create/claim, or use per-requester files with deterministic arbitration.

## Persistence

### STATE-001 (P2) — Read/modify/write is not atomic across workspaces

**Evidence:** `persist.ts:110-138`.

`savePersistedHandle` does `readAll()` → mutate → `writeAll({...readAll(), [key]: entry})`. The second `readAll` narrows the window but does not close it: two processes can still lose one another's workspace entry.

**Fix direction:** lock the file (or write per-workspace files) around the whole update.

### STATE-002 (P2) — Shared state file created without restrictive mode

**Evidence:** `persist.ts:50-63`.

`writeFileSync(temporary, ...)` uses the default umask, and the rename publishes it. The file contains resumption handles — bearer-equivalent credentials for the voice session.

**Fix direction:** create with `mode: 0o600` (as `config.ts:298` already does for the API key) and tighten an existing file on write.

### STATE-003 (P2) — A malformed entry disables later writes and leaves temp files

**Evidence:** `persist.ts:40-64,110-138`.

`readAll()` swallows every parse error and returns `{}`; `writeAll` swallows all failures. A corrupt file therefore looks empty, the next save replaces it (losing other workspaces), and a failed rename leaves the `.tmp` behind with no diagnostic.

**Fix direction:** distinguish "missing" from "corrupt" (back up and rename corrupt files), surface write failures through `warn`, and clean the temp file on failure.

## Configuration

### CFG-001 / LIFE-012 (P2) — Save failures are reported as success

**Evidence:** `extension.ts:243-256`, `config.ts:287-309`, `tui.ts` save path.

Both callers catch and only `warn()`. With debug off nothing is printed, so `/voice set` and the TUI report an update that never reached disk — including `voice key <secret>`, where the user believes the key was stored.

**Fix direction:** notify the user with an error, mark the TUI row unsaved, and test against a read-only config path.

### LIFE-013 (P2 risk) — A malformed config is silently replaced by defaults

**Evidence:** `config.ts:273-285`. See [01-lifecycle-controller.md](01-lifecycle-controller.md).

### LIFE-011 (P2) — Empty numeric TUI input persists an extreme value

**Evidence:** `tui.ts:487-488`, `config.ts:188-196,244-251`. See [01-lifecycle-controller.md](01-lifecycle-controller.md).

## Security

### SEC-001 (P1) — Redaction misses common credential forms

**Evidence:** `util.ts:96-137`.

`redactSecrets` handles `Bearer` tokens and unquoted `key=value` assignments. It does **not** handle `Authorization: Basic <base64>`, quoted structured assignments (`{"api_key":"secret-value"}`), cookies, private-key blocks or connection strings — all of which the function's own doc (`util.ts:96-104`) claims are covered.

**Impact:** credentials can be spoken, logged, or sent to Gemini.

**Fix direction:** add the missing forms with tests, and soften the absolute guarantee unless it is enforceable by structured detection.

### SEC-002 (P1) — Redaction is bypassed at the model/TTS boundary

**Evidence:** `bridge/agent.ts:334-345` (`digest`), `:357-361` (`recentMessages`), `bridge/prompt.ts:153-164` (`pi_status`), `bridge/tools.ts:188-200` (`agentReplyNotice`).

These paths return Pi/transcript text without calling `redactSecrets`, so a credential-shaped string in a reply or transcript reaches Gemini and the speakers. Redaction is applied to approval/withdrawal notices only, which creates a false sense of coverage.

**Fix direction:** centralize redaction at every boundary that leaves the process (model payload, TTS text, log line), keeping structural ids out of the redactable prose (see QUESTION-003).

### SEC-003 (P3) — Live URL override receives the real key

**Evidence:** `live/protocol.ts:15-29`. Requires a hostile or misconfigured `PI_VOICE_LIVE_URL`; `ws://` to a remote host sends the Gemini key in the query string.

### Prompt trust boundary (P2, design)

**Evidence:** `bridge/prompt.ts:24-157`, `capabilities.ts:21-31`.

The system instruction interpolates `cwd`, the session name, the model id and the digest into a *trusted* prompt with no delimiter or escaping. Any of those containing instruction-like text (a repo path, a branch name, a pasted transcript) is interpreted as instructions by the voice model, which can then drive `pi_ask`/`pi_stop`/`voice_approve`.

**Fix direction:** fence untrusted values, label them as data, and keep the tool policy (BRIDGE-001) enforced in code rather than in the prompt.

## Already correct

- `saveVoiceConfig` writes the API key file with `mode: 0o600` via a unique `wx` temp file and cleans up on failure (`config.ts:287-309`).
- The persisted-handle sequence number correctly prevents an older connection from overwriting a newer handle (`persist.ts:115-122`, tested at `test/smoke.ts:997-1011`).
- Takeover requests are withdrawn when the asker gives up, so a slow owner does not stop voice for a caller that already failed (`controller.ts:501-509`).
