# Reproduction and verification notes

All commands were run from `packages/pi-voice`. The repository was clean before `review/` was created.

## 1. TypeScript production sources

Command:

```bash
/home/jery/all-projects/pi-monorepo/node_modules/.bun/typescript@6.0.3/node_modules/typescript/bin/tsc \
  --ignoreConfig --noEmit \
  --target ES2023 --module ESNext --moduleResolution Bundler --lib ES2023 \
  --strict --skipLibCheck --allowImportingTsExtensions --resolveJsonModule \
  --verbatimModuleSyntax --forceConsistentCasingInFileNames \
  $(rg --files -g '*.ts' -g '!test/**' | sort) --pretty false
```

Result: **12 production diagnostics**, including:

- `audio/native.ts:285,774,873`
- `bridge/tools.ts:284`
- `config.ts:228,243,255,256`
- `extension.ts:283,409,597`
- `live/session.ts:775`

Full output: [typecheck-production-sources.txt](typecheck-production-sources.txt).

## 2. Full package type-check

Command:

```bash
/home/jery/all-projects/pi-monorepo/node_modules/.bun/typescript@6.0.3/node_modules/typescript/bin/tsc \
  --noEmit -p tsconfig.json --pretty false
```

Result: **24 diagnostics** across production and test sources. Full output: [typecheck-full-package.txt](typecheck-full-package.txt).

The package has no `typecheck` script in `package.json`, so `npm test` never runs the compiler.

## 3. Runtime test suite

Command:

```bash
npm test
```

Result: **passes**, 179 checks total:

- smoke: 98
- lifecycle: 59
- process: 5
- crash-log: 4
- sherpa: 13

Full output: [npm-test.txt](npm-test.txt).

The passing suite is useful but does not invalidate the P1 findings; several are missing negative-path or failure-path assertions.

## 4. npm publish artifact

Command:

```bash
npm pack --dry-run --json
```

Result: exit 0, 35 entries, approximately 134 KB packed / 465 KB unpacked. The artifact contains the README, source files, and `package.json`, but **does not contain `LICENSE` or `CHANGELOG.md`** even though the repository root has a LICENSE and the package has a changelog.

Full output: [npm-pack-dry-run.txt](npm-pack-dry-run.txt).

## 5. Rejected async Pi request is falsely reported as success

A minimal fake API whose `sendUserMessage()` returns a rejected Promise produced:

```text
ask returned true
unhandledRejection pi rejected
```

The source path is:

- `bridge/agent.ts:376-385` casts `sendUserMessage` to a synchronous void function and only catches synchronous exceptions.
- The installed Pi implementation performs the underlying send asynchronously.
- `bridge/tools.ts:185-199` trusts `AgentBridge.ask() === true` and reports `sent`.

This is a deterministic reproduction of the defect; it does not require a real Pi session.

## 6. Stop/start drops the controller bridge listener

Code trace:

1. `controller.ts:691` calls `this.#bridge.dispose()`.
2. `bridge/agent.ts:214-217` disposes subscriptions **and clears all listeners**.
3. On restart, `controller.ts:1634` calls `attach()`, which restores only Pi event subscriptions.
4. `controller.ts:1637-1639` returns early because `#wiredBridge` still points at the same bridge, so the controller's approval/reply listener is never re-added.

Result: after `/voice off` followed by `/voice on`, Pi replies and approvals can no longer be announced to the voice model, even though the bridge itself still receives Pi events.

## 7. Wake matcher accepts a near-miss joined phrase

Observed with `matchWakePhrase("hey up", ["hey pi"])`: matched, one edit in the short second word. The behavior is deliberate in comments but conflicts with the module-level claim that ordinary speech should not wake it.

## 8. Evidence boundaries

The following were not exercised and remain explicit uncertainties:

- real speaker/microphone echo and delay;
- actual Sherpa native memory finalization;
- real Gemini model behavior for contract-sensitive findings;
- Windows-only process wrappers and signals.
