# Bridge, voice tools, approvals and question protocol

Scope: `bridge/agent.ts`, `bridge/tools.ts`, `bridge/prompt.ts`, `question.ts`, `controller.ts` (question registry), `extension.ts` (question channel).

## BRIDGE-001 (P1) — `concierge` autonomy still permits steering a running turn

**Evidence:** `bridge/tools.ts:58-69` (the `pi_ask` declaration, whose `mode` description says it defaults to `steer`), `bridge/tools.ts:203-221` (dispatch), documented contract `README.md:570-576`.

**Trigger:** `autonomy: "concierge"`, then call `pi_ask` without `mode`.

**What happens:** dispatch accepts `mode: "steer"` (and the schema default is steer) without consulting autonomy, so the request is injected into Pi's *active* turn. The documented promise is that concierge only queues.

**Root cause:** the autonomy gate is applied to some tools (`pi_stop`, `voice_approve`) but not to the `pi_ask` mode.

**Impact:** the model interrupts work the user asked it not to interrupt — the exact boundary "concierge" is supposed to guarantee.

**Fix direction:** in concierge mode force `queue`/`followUp`, remove `steer` from the schema and prompt, and reject it at dispatch. Test dispatch under each autonomy level.

## BRIDGE-002 (P2) — An aborted run can be announced as a stale successful reply

**Evidence:** `bridge/agent.ts:149-153` (`agent_settled` handler ignores `event.aborted`), the event contract `node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/types.d.ts:837-840`, announcement at `controller.ts:1655-1684`.

**Trigger:** the user aborts a turn before a new assistant message arrives.

**What happens:** the handler emits `{kind:"activity", activity:{kind:"settled", text: lastAssistant}}` with the *previous* answer, and the controller speaks it as the result of the aborted turn.

**Fix direction:** carry assistant text per run (keyed by run/turn id) and suppress the settled announcement when `aborted` is true, unless a deliberate partial-response policy is defined.

## BRIDGE-003 (P2) — Parallel tool execution corrupts `activeTool`

**Evidence:** `bridge/agent.ts:164-174`.

`#status.activeTool` holds a single name. Pi runs tools in parallel (`node_modules/@earendil-works/pi-agent-core/dist/agent-loop.js:414-447`), so the first `tool_execution_end` clears the field while another tool is still running. `pi_status` and the digest then claim Pi is idle or name the wrong tool.

**Fix direction:** keep a `Map<toolCallId, name>` and derive the displayed status from it.

## BRIDGE-004 (P2) — `answerQuestion.freeText` is read from a type that cannot contain it

**Evidence:** `bridge/tools.ts:17-31` (the `VoiceControl.answerQuestion` result union has `status/count/unknown` only), `bridge/tools.ts:276-285` (reads `result.freeText`), implementation `controller.ts:1255-1285` (does return it).

This is simultaneously the clearest type-check failure and a latent runtime bug: the "unknown answer" branch depends on a field the declared contract hides, so a refactor of the interface can silently change behaviour.

**Fix direction:** add `freeText?: boolean` to the interface result and cover both branches in a test.

## BRIDGE-005 (P2) — `pi_ask` size/rate has no quota

**Evidence:** `bridge/tools.ts:54-72,154-199`, `bridge/agent.ts:393-400`.

`pi_ask` accepts an arbitrarily long message and can be called in a loop by the model; `voice_note` appends to the session without limit. Long-term this grows the session file and the digest cost.

**Fix direction:** cap message length (and reject with a spoken reason) and rate-limit notes per turn.

## Question protocol

### QUESTION-001 (P2) — A hostile payload escapes the parser

**Evidence:** `question.ts:184-257`; handler `extension.ts:434-460`.

The parser reads `payload.id`, `payload.questions` and each question's fields directly. A payload with a throwing or revoked getter throws *before* the parser can return `undefined`, so the handler never emits the `rejected`/`malformed` acknowledgement and a headless provider waits out its full timeout.

**Fix direction:** wrap the entire parse in a defensive boundary, read every field through a safe accessor, and always emit a top-level acknowledgement when a request id can be recovered.

### QUESTION-002 (P2) — `allowOther` is coerced, not validated

**Evidence:** `question.ts:231-248`.

Only the literal `false` disables free text; every other value (including the string `"false"`) leaves `allowOther` true, so a choices-only question silently accepts free-text answers.

**Fix direction:** accept only `boolean | undefined` and reject the whole request otherwise.

### QUESTION-003 (P2) — Identity fields can be rewritten

**Evidence:** `question.ts:253` (truncation), `question.ts:577` (redaction applied to the whole notice, including ids).

A `toolCallId` longer than the truncation limit, or one containing a credential-shaped substring (`token=...`, `sk-...`), no longer matches the provider's id, so a valid answer is rejected as unknown.

**Fix direction:** treat ids as immutable identities — validate rather than trim, and keep them out of prose redaction. Opaque model-facing handles are a workable alternative.

### QUESTION-004 (P3) — Expiry notices claim the wrong cause

**Evidence:** `question.ts:580-582`, used by `controller.ts:1092-1108`.

The withdrawal notice tells the voice model the user answered on screen even when the real reason was `expired`. The provider receives the correct reason; only the spoken text lies.

**Fix direction:** pass the reason into `questionWithdrawnNotice` and render reason-specific text.

## What is already correct here

- Conversation extraction excludes tool results and system messages, so a shell output is never spoken as Pi's reply (`bridge/agent.ts:70-82,177-206`).
- Pending approvals are resolved on dispose/detach, so a restart does not leave a provider blocked (`bridge/agent.ts:307-315`).
- Answer relay is re-pointable across `/reload` via `setAnswerRelay`, and the reload path cancels prompts while the old bus is still valid (`extension.ts:419-432`, `controller.ts:256-285`).
- Duplicate live prompt ids are refused rather than overwriting the first (`controller.ts` question registry, covered at `test/lifecycle.ts:1753-1762`).
