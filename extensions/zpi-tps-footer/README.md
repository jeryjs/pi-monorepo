# @semanaut/zpi-tps-footer

> **Vendored copy — not my work.** This is a copy I (jeryjs) made on 2026-12-13 because
> the extension was **removed from npm** (`npm:@semanaut/zpi-tps-footer` now 404s on
> npmjs, npmmirror, yarnpkg, unpkg and jsdelivr) and I could not find it on **GitHub**
> anymore either.
>
> **Credit for everything here goes to the original author:**
> **[@semanaut](https://www.npmjs.com/~semanaut)** — upstream repo
> [`github.com/spaceater/zpi-tps-footer`](https://github.com/spaceater/zpi-tps-footer)
> (now unavailable).
>
> The extension source is included **without a single change** (only *"yet"*).
> Recovered from a local `pi install` of `@semanaut/zpi-tps-footer@1.2.8`
> (`~/.pi/agent/npm/node_modules/@semanaut/zpi-tps-footer`); the sole edit is this note
> plus `package.json`'s `files`/`pi.extensions` paths, adjusted for this flat folder
> layout. Source sha256:
> `1ee6e56e41322a168bb115e158a7c0fcea43760455258e496ee9f74ad442dc64`.

---

Live model **output speed (tokens/s)** in the [pi](https://github.com/earendil-works/pi) footer, plus the session id.

The headline feature is the throughput readout: while the model is generating, every completed token is counted and the current output rate — `<t/s>` — is displayed after the model name, updating live. It is always rendered (`NULL t/s` only before the first measurement), so you can watch how fast your model actually streams.

Replaces pi's built-in footer via `ctx.ui.setFooter()` and reproduces it, adding exactly two elements:

- line 2, after the model name: `• <t/s>` — the live output rate
- line 1, right-aligned: the session id

## Install

```bash
pi install ./extensions/zpi-tps-footer
```

(Upstream published it as `pi install npm:@semanaut/zpi-tps-footer`; that no longer resolves.)
