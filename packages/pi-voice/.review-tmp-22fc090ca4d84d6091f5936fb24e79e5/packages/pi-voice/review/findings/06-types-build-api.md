# Type safety, build and public API surface

## BUILD-001 (P1) — The package does not type-check

**Evidence:** [../evidence/typecheck-production-sources.txt](../evidence/typecheck-production-sources.txt), [../evidence/typecheck-full-package.txt](../evidence/typecheck-full-package.txt). Toolchain: the monorepo's TypeScript **6.0.3** with `--strict`.

There is no `typecheck` script in `package.json:11-13`, so `npm test` (which runs only the five test files) never invokes the compiler. That is why 24 diagnostics can coexist with a green suite.

### Production sources — 12 diagnostics

| Location | Diagnostic | Meaning |
|---|---|---|
| `audio/native.ts:285,774,873` | TS2322 `"ignore"` is not assignable to `StdioPipe` | `stdio: ["ignore", "pipe", "pipe"]` is cast to `ChildProcessWithoutNullStreams`; the tuple's first element is not a pipe, so the cast is unsound and the declared type is a lie |
| `bridge/tools.ts:284` | TS2339 `freeText` does not exist on the `answerQuestion` result | See BRIDGE-004; the "unknown answer" branch depends on an undeclared field |
| `config.ts:228,243,255,256` | TS2322 validator return type widened to `string | number | boolean | string[]` | `oneOf()` returns `T | VoiceConfig[keyof VoiceConfig]` because the default is indexed by the *key* type, not narrowed to `T`; the `VALIDATORS` mapped type then rejects it. Four union-typed settings lose their type guarantee |
| `extension.ts:283` | TS2322 `() => Promise<StartResult>` not assignable to `() => Promise<void>` | `VoiceRuntime.start()` is declared `Promise<void>` (`runtime.ts:10`) but the extension returns the richer result; callers that want the model/voice cannot get it |
| `extension.ts:409` | TS2339 `setAlwaysOn` does not exist on type `never` | `controller` is narrowed to `never` because the closure assignment at `:364` is not visible to control-flow analysis on that path; the code works at runtime but the type is meaningless |
| `extension.ts:597` | TS2322 tool result missing `details` | The `voice` tool returns `{content:[...]}` while `AgentToolResult` requires `details`; the handler signature also omits `signal`/`onUpdate`/`ctx` |
| `live/session.ts:775` | TS2345 `string | undefined` passed where `string` is required | An optional close reason is forwarded into a parameter typed `string` |

### Test sources — 12 further diagnostics

- `test/process.ts:35,70,112,113,124,145` — the same `stdio: "ignore"` tuple problem (8 diagnostics).
- `test/sherpa.ts:91,97` — `tokens` accessed on the `tokenizeKeyword` union without narrowing (2).
- `test/smoke.ts:113` — a config literal that no longer satisfies `VoiceConfig`.
- `test/smoke.ts:884` — `Float32Array<ArrayBufferLike>` vs `Float32Array<ArrayBuffer>` (TS 5.7+ typed-array generics).

### Why this is a release blocker, not cosmetics

Three of these are not merely annotations:

1. `bridge/tools.ts:284` is a live behavioural dependency on a field the interface hides (BRIDGE-004).
2. `extension.ts:409` shows the reload path's controller variable is `never` to the compiler — the exact area where LIFE-009 (stale config sink) lives.
3. `audio/native.ts` stdio casts hide the process-lifetime bugs in AUDIO-004/AUDIO-005 behind a type assertion.

**Fix direction:** add `typecheck` to `package.json` scripts and to CI (PACK-001); fix the `oneOf` generic so union settings keep their types (`function oneOf<K extends keyof VoiceConfig>(key: K, allowed: readonly VoiceConfig[K][])`); model stdio explicitly (`["ignore","pipe","pipe"] as const` with a narrow child type, or spawn without the assertion); declare `details` on the tool result; align `VoiceRuntime.start()` with `StartResult`.

## Public API surface

**Evidence:** `index.ts:1-7`, `package.json:25-30`.

The package ships **raw TypeScript with no declarations**: no `types`/`typings` field, no `exports` map, no `.d.ts` emit. Consumers rely on Pi's TS loader. That is workable inside Pi but makes `VoiceController`, `AudioSink` and the config types unusable from a normal TS/JS project without the monorepo's compiler settings.

`index.ts` re-exports the extension default, `VoiceController`, four config helpers, three capability helpers, argument completions and the voice list. Deliberately *not* exported: the question protocol (`question.ts`), `AudioSink`, `LiveSession`, the lock/persist helpers. The question protocol is intentionally event-based (documented at `question.ts:1-30`), so that omission is a design choice; the rest means the package's most reusable pieces are unreachable.

**Debt:** if the package is meant to be embeddable, publish declarations and an `exports` map; if it is Pi-only, say so in the README and drop the implied generality.

## Type-safety debt that hides defects

- `state.ts:25-49` and `controller.ts:1615-1625` cast Pi's `sessionManager` through `unknown` and probe for `getBranch`/`getEntries`/`entries` at runtime. Compatible today; a future Pi rename silently returns "no context".
- `bridge/agent.ts:376-378` casts `sendUserMessage` to a synchronous void signature — the direct cause of LIFE-005.
- `live/session.ts` uses `asText` + `JSON.parse` in a `try` with no schema validation, so a shape change surfaces as "no setup" rather than a parse error (LIVE-006).
- `capabilities.ts` is a hand-written table with no compile-time link to `live/setup.ts` consumers (LIVE-007).
