# pi-extensions

Monorepo for my [Pi](https://pi.dev/) extensions. Packages that get released to
npm live in `packages/`; small single-feature extensions that are never published
live in `extensions/`.

`extensions/zpi-tps-footer/` is the one exception: a **vendored copy** of someone
else's package (`@semanaut/zpi-tps-footer`) that was deleted from npm and could no
longer be found on GitHub, kept here verbatim so it isn't lost.

| Name | Directory |
| --- | --- |
| keyrouter | [`packages/pi-keyrouter`](./packages/pi-keyrouter) — credential pools, automatic key/OAuth rotation on 429 failovers |
| bg_terminal | [`packages/pi-bg-terminal`](./packages/pi-bg-terminal) — background commands, attachable PTY/TUI sessions |
| unify_provider | [`packages/pi-unify-provider`](./packages/pi-unify-provider) — multi-provider LLM management and model discovery |
| oc_proxy | [`extensions/opencode-429-proxy`](./extensions/opencode-429-proxy) — egress-proxy fallback for `opencode-free` rate limits — **requires the `hook-stream` patch** |
| compaction_model | [`extensions/compaction-model.ts`](./extensions/compaction-model.ts) — compaction on a dedicated large-context free model |
| cx_providers | [`extensions/cx-providers.ts`](./extensions/cx-providers.ts) — custom providers with curated model catalogs |
| reverse_gateway | [`extensions/pi-reverse-gateway.ts`](./extensions/pi-reverse-gateway.ts) — OpenAI/Anthropic-compatible API over pi's live registry — **requires the `hook-stream` patch** |
| screen | [`extensions/screen.ts`](./extensions/screen.ts) — screen and window capture tool |
| skills | [`extensions/skills.ts`](./extensions/skills.ts) — browse, inspect and load agent skills |
| zpi_tps_footer | [`extensions/zpi-tps-footer`](./extensions/zpi-tps-footer) — live tokens/s + session id in the footer — **vendored copy** of `@semanaut/zpi-tps-footer`, deleted upstream; see its [README](./extensions/zpi-tps-footer/README.md) |

## Install

```bash
pi install npm:@jeryjs/pi-keyrouter
pi install npm:@jeryjs/pi-bg-terminal
pi install npm:@jeryjs/pi-unify-provider
```

The npm names are independent of the folder names; check each package's
`package.json` for the published name.

## Layout

```
packages/               # released npm packages, workspaces
  pi-keyrouter/         # package.json, sources, tests, own docs
  pi-bg-terminal/
  pi-unify-provider/
extensions/             # single-feature extensions, never published
  opencode-429-proxy/   # index.ts only; config lives beside the folder
  zpi-tps-footer/       # vendored third-party package (deleted upstream) — the
                        # only extensions/ entry that ships a package.json
  *.ts                  # single-file extensions (skills, screen, ...)
patches/                # pi-patches runner + patch modules for pi internals
  all-patches/          # image-resize, refresh-coalesce, hermes-*, hook-stream
```

Each package in `packages/` keeps its own `package.json`, lockfile, tests, docs,
and README. The root `package.json` only declares the workspace (`packages/*`)
and is never published. Entries under `extensions/` are deliberately outside the
workspace: no `package.json`, no dependency graph, nothing to keep in sync. The
vendored `zpi-tps-footer/` is the single exception, since it arrived as a real
published npm package before it disappeared.

`patches/` is the [pi-patches](./patches/README.md) runner vendored here so the
patches that extensions depend on are versioned next to them. `~/.pi/agent/patches`
is a junction to this directory; the runner and its `patches.json` registry keep
working unchanged.

## Patch dependencies

Some extensions are not standalone — they only work on a pi whose internals are
patched:

| Extension | Needs | Why |
| --- | --- | --- |
| `extensions/opencode-429-proxy` | `hook-stream` | the 429 retry streams through pi's provider-request hook pipeline, which only the patch exposes |
| `extensions/pi-reverse-gateway.ts` | `hook-stream` | proxied requests must go through `before_provider_*` / `provider_stream_event`, so credential pools and payload rewriters still apply |

Apply and verify:

```bash
node patches/mainrunner.js run       # apply every registered patch
node patches/mainrunner.js status    # hook-stream must read "clean yes"
```

Without the patch such an extension does nothing at all — there is no degraded
mode, and nothing in pi reports the missing dependency at load time.

## History

This repository was created by renaming `jeryjs/pi-keyrouter` and importing the
histories of `jeryjs/pi-unify-provider` and the standalone working copy of
`pi-bg-terminal` into `packages/`. `opencode-429-proxy` had no git history and
arrived as a single commit. Commit messages carry the package they belong
to as a prefix:

- `[keyrouter]` — `packages/pi-keyrouter` (original commits, hashes unchanged)
- `[bg_terminal]` — `packages/pi-bg-terminal`
- `[unify_provider]` — `packages/pi-unify-provider`
- `[oc_proxy]` — `extensions/opencode-429-proxy` (no git history existed; imported as one commit)
- `[monorepo]` — repo-root scaffolding

Imported commits had their paths rewritten to their package directory, so their
hashes differ from the standalone repositories. Authors, dates, messages, and
contents were preserved.

## Tags and releases

GitHub release tags are `<folder-name>@<version>` — the repository-side name,
not the npm name. The npm scope (`@jeryjs/...`) is a separate decision and stays
out of the tags:

```bash
git tag pi-keyrouter@1.10.0
git tag pi-bg-terminal@3.0.1
git tag pi-unify-provider@2.0.0
```

Tags created before the move keep their original `vX.Y.Z` names.

`packages/pi-keyrouter/.github/workflows/publish.yml` is the original
single-package workflow, kept for reference. The active one is
`.github/workflows/publish-keyrouter.yml` at the repo root, which publishes
`packages/pi-keyrouter` when a `pi-keyrouter@<version>` tag is pushed.

## Workspace commands

```bash
bun install                             # install every package
npm test -w packages/pi-keyrouter       # run one package's tests
npm publish -w packages/pi-bg-terminal  # publish one package
```

## License

MIT. Each package retains its own `LICENSE`.
