# Quota

_See the [README](../README.md) for what pi-keyrouter is and how to install it._

keyrouter reacts to a 429 by rotating. Quota is the other half: knowing *before* the next request
which credential still has room, so entries can be ordered, a spent one skipped, and a bar shown.
Ready-made configs per provider: [provider-recipes.md](provider-recipes.md).

- **Advisory only.** A reading never fails, blocks or delays a request. Probes are fire-and-forget
  and only affect the *next* decision, and a failed probe keeps the previous reading and reports why.
- **Free when you do not use it.** Without a `quota` block nothing is fetched, allocated or
  scheduled — exactly today's behaviour, where the 429 is the first news of a limit. The one module
  that can reach a provider (`quota-probe.ts`) is not even loaded, there are no timers, and freshness
  is checked at pi's own moments (turn end, session start, model select).
- **A bench, until its own reset.** A reading can take *its own* entry out of selection, and only on
  the allowance the pool's `quota` block marks as primary. The rules are spelled out below, because
  exclusion is the one place a reading changes what keyrouter is allowed to do.
- **Nothing is written back.** Readings and benches live in the session; the config is never edited.

## The exclusion policy

Exclusion is deliberately narrow. These are the rules the code implements, and nothing else benches:

- **Only the primary bucket.** A spent secondary window — the weekly allowance, say — never benches an
  entry whose primary allowance still has room.
- **Only a DECLARED primary.** When the config marks a `primary` and the snapshot holds no reading
  for that bucket, nothing is claimed and nothing is benched. The fallback to another bucket is for
  *display* only (the footer and the table fall back to the first bucket with a reading); enforcement
  never borrows it. A pool that declares no `primary` at all is the one case where the first bucket is
  consulted. A bucket carried over from an earlier reading by the merge still counts — the cap below
  is what keeps that honest.
- **The provider's own verdict counts, but only with a reset.** A true `exhausted` path benches the
  entry until the reset instant it reported. Without a reset instant nothing is benched: an entry
  excluded with no way back is worse than a 429.
- **`unlimited` never benches.** A provider that reports a spent-looking number beside its `unlimited`
  flag is taken at its word, so the flag outranks the number.
- **`limit: 0` is not exhaustion.** A zero limit means "no cap configured" (providers without a budget
  commonly send `0` or `null`), so a limit is a denominator, never a verdict. A *spent reading* is the
  only derived verdict: `usedPct` at 100, or `remaining` at or below 0, and only when that number is
  actually there.
- **The bench is capped at 15 minutes** (`EXHAUSTION_CAP_MS`). A provider reporting a weekly reset
  benches the entry for a quarter hour at most, so the next reading gets to disagree with it — and
  every bench expires on its own, so none ever has to be cleared by hand.
- **A bench is a preference, not a lock.** It removes the entry from selection; when every entry is
  benched, rotation falls back to the one that becomes available soonest rather than refusing to pick.

## Where the numbers come from

| `from` | What it costs | Where it works |
|---|---|---|
| `"headers"` | **Nothing.** The numbers ride on responses keyrouter already receives through `after_provider_response`. | Providers that echo their own limits: Anthropic subscription logins (`anthropic-ratelimit-unified-*`), any OpenAI-compatible API (`x-ratelimit-*`), anything reporting a remaining or limit header. |
| `"endpoint"` | **One request per entry per TTL** (60s by default), sent with that entry's own credential. | Providers with a usage URL: tokenharbor, OpenRouter, DeepSeek, GitHub Copilot, Codex, Gemini. |

Both may be declared, and the readings are **merged bucket by bucket**, not chosen between. A reading
updates only the buckets it actually reported; a bucket only the *other* source knows survives as it
was, keeping its own age and its own `source`. That is the whole point of reading both: the header map
is fresh but narrow (only the allowances the provider chooses to put in headers), while the endpoint
is complete but can be minutes old. So a pool with both keeps a live number for the window the headers
carry *and* the buckets only the endpoint can see. Each bucket therefore records where it came from,
and the `[headers]` / `[endpoint]` marker on a line means "what we learned most recently" — not "where
every number on this line came from".

**Cost.** `endpoint` is the only source that spends anything — **N entries × (1 request / TTL)**. At
the default 60s TTL an 11-key pool makes at most 11 requests a minute (660 an hour) while that
provider is in use, and none while it is idle. `scope: "active"` is the default and the cheap mode:
one request a minute for the pool, for the entry in effect. `scope: "all"` sweeps every entry, which
is what `quota-first` needs in order to compare them.

**The TTL throttles attempts, not readings.** A probe that *fails* is retried on the same TTL, not on
the next turn or the next request, so a usage endpoint that is broken costs one request a minute
instead of one per turn. Nothing is polled: a probe is considered only at pi's own moments (turn end,
session start, model select), and `ttlMs: 0` — the one setting that means "ask every time" — is what
turns a failing endpoint back into a per-turn request. Note also which reading counts as "already
have one": only an *endpoint* reading can cancel the endpoint probe. A fresh header reading never
does — headers keep arriving while a request is answered, so letting one veto the probe would mean a
`from: ["headers", "endpoint"]` pool never asks its endpoint at all.

## Configuring quota

`quota` sits on a provider, next to `strategy`:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `from` | `"headers"` \| `"endpoint"` \| both | — | Which sources to read. Required. |
| `headers` | alias → header name | — | Required when `from` includes `headers`. Matched case-insensitively, so the config can name the header the way the provider documents it. Buckets then reference the *alias*: `"usedPct": "fiveHourUsed"`. |
| `endpoint` | object | — | Required when `from` includes `endpoint`. |
| `quotas` | bucket[] | — | The allowances. At least one. |
| `status` | template | adaptive (see below) | Footer template. Omitted, the default adapts to the primary bucket's shape. |
| `footer` | boolean | `false` | Render that line while this pool's provider is active. |

`endpoint`:

| Field | Default | Meaning |
|---|---|---|
| `url` | — | Full URL, required. Interpolates `{{env.NAME}}`, `{{key}}` and `{{credential.<path>}}`. |
| `method` | `"GET"` | `GET` or `POST`. |
| `authFrom` | `"key"` / `"oauth"` | Which credential to send: the entry's key, its OAuth access token, an env var (`"env"`, named by `authEnv`), or nothing (`"none"`). The default follows the pool kind, because sending the wrong one is a guaranteed 401. |
| `authHeader` | `"Authorization"` | Header the credential goes in. |
| `authPrefix` | `"Bearer "` | Prefix before the credential. `""` for a raw token, `"token "` for GitHub's scheme. |
| `headers` | — | Static headers, merged over the credential header. Values interpolate; this is where a provider's required version headers belong. |
| `body` | — | JSON body for a `POST`. Strings inside it may interpolate. |
| `timeoutMs` | `10000` | Hard cap on one attempt, so a hung provider cannot hold the slot. |
| `ttlMs` | `60000` | How long a reading stays fresh. Raising this is the cheapest way to cut cost. |
| `scope` | `"active"` | `"active"` probes only the entry in effect; `"all"` probes every entry, one request each. |

Each bucket:

| Field | Default | Meaning |
|---|---|---|
| `id` | — | Stable name, required. Referenced by `primary` and by templates. |
| `primary` | `false` | The bucket used for ordering, the footer and exhaustion checks. The first bucket wins when none is marked. |
| `kind` | `"window"` | `"window"`, `"balance"` or `"count"`. See below. |
| `unit` | `"percent"` / `"usd"` | `percent`, `ratio`, `requests`, `tokens`, `usd`, `credits`, `count`. Defaults to `percent`, or `usd` for a `balance`. |
| `used` / `limit` / `remaining` | — | Paths to the raw numbers. `limit` together with `used` or `remaining` derives a percentage; a single number is reported as an amount. |
| `usedPct` | — | Path to an already-computed percentage or ratio. Takes precedence over a derived one. |
| `resetAt` | — | Path to the instant the window refills. Ignored for a `balance`. |
| `resetFormat` | `"auto"` | `auto`, `iso`, `epochSec`, `epochMs`, `duration`, `date`. |
| `scale` | from `unit` | `ratio` (0-1, ×100 for display) or `percent` (0-100, clamped). |
| `unlimited` | — | Path that resolves truthy when the plan has no cap. |
| `exhausted` | — | Path that resolves truthy when the provider itself says the allowance is spent. |
| `pick` | — | For a path that resolves to an array: keep the element whose properties equal these values. |

**`kind` decides whether a reset exists.** A `window` refills, so its reset instant is meaningful to
order by. A `balance` — money or credits — only ever decreases: nothing refills, so `resetAt` is
ignored for it and no config can invent a reset the provider does not have. A `count` is a plain call
counter, such as a daily free-request allowance. `kind` is independent of `unit`: OpenRouter's budget
is a `window` in `usd`, DeepSeek's balance is a `balance` in `usd`.

**A `QuotaPath` is a string or a list of strings.** A list is tried in order, first hit wins — that is
how one bucket reads either source: `["five_hour.resets_at", "fiveHourReset"]`. A path that does not
resolve is a miss, never an error and never a zero, so a header map without the rate-limit headers —
or a bucket this plan does not have — produces no reading for that bucket rather than "0% used".
A `null` in the middle of a path is a miss too.

**`resetFormat`** is where the provider zoo collapses into one number. `"duration"` is the one that
surprises people: `6m0s` is a **delta** — "in six minutes" — so it is added to now instead of being
parsed as an instant. `auto` tries the formats most-specific-first: a number over `1e11` is epoch
milliseconds, anything smaller (or a string) is epoch seconds, and a bare date means local midnight
and is tried before ISO, so a day can never be mistaken for a timestamp.

**`pick`** narrows a path that resolves to an array down to one element, by property equality and
nothing else: `pick: { "currency": "USD" }` reads DeepSeek's USD balance. A value the array does not
contain is "no reading", not zero.

## The `quota-first` strategy

Set `strategy: "quota-first"` on a pool with a `quota` block — the Anthropic endpoint recipe in
[provider-recipes.md](provider-recipes.md) is exactly this shape. It serves each turn from the
available entry whose allowance is most urgent to spend, because an allowance about to reset is about
to be discarded: spending it first wastes nothing, while the entry that just reset keeps a whole
window in reserve. Round-robin spreads evenly and lets everyone expire at 60%.

It is not `stalest-first`, though both pick something soonest: that one orders by OAuth token expiry
(a credential fact, about keeping logins refreshed), this one by the provider's own usage reset (a
billing fact, about spending an allowance).

- **Windows** rank by `resetAt` ascending. Equal resets drain the *fuller* window first — of two
  expiring together, the one with more left loses more if skipped. A window that reads as spent does
  not rank in front, however soon it resets.
- **Balances** never refill, so "soonest reset" says nothing about them: they rank by `remaining`
  descending, and behind every window that still has room, since a window's remainder expires and a
  balance's does not.
- **Requirements.** A `quota` block, and a reading for *every* entry it should compare: an entry with
  no reading sorts last, so a pool where only one entry is ever read pins itself to that entry.
- **The `scope: "active"` trap.** An endpoint-only block with the default `scope: "active"` probes
  only the entry in effect, so the others never get a reading and the ordering cannot spread load.
  keyrouter warns about exactly that combination and does **not** change the strategy — the setup is
  legal, and widening it costs one request per entry, so the choice stays yours. The fix is
  `scope: "all"`, or a `headers` source, whose readings accumulate as the pool serves whatever
  request is already going out.
- **Degradation.** No reading, a stale reading or a failed probe changes nothing and the turn is
  picked as `round-robin` would pick it. Ordering only ever sorts an entry later; it never excludes
  one.

## `/keyrouter quota`, and the footer

```
/keyrouter quota                one line per entry, for every pool that declares quota
/keyrouter quota anthropic      just that pool
/keyrouter quota --all          probe every entry now instead of using the cached reading
```

Plain `quota` is read-only: it rotates nothing, installs nothing and probes nothing. `--all` awaits a
fresh sweep — one request per entry — for when you want to trust an ordering decision rather than a
cached number. An entry with no reading yet is reported, with that hint:

```
  cached readings only — /keyrouter quota --all fetches fresh ones.
```

```
▶ personal █████████░░░░░  62%  seven_day 41%  resets in 3h12m  [endpoint]
  work     ██░░░░░░░░░░░░  14%  resets in 6d4h  [endpoint]
  backup   ██████░░░░░░░░  41%  resets in 2d3h  (stale)  [endpoint]
  spare    ERR: HTTP 401
```

`▶` marks the active entry, as in `/keyrouter status`. Other buckets follow the primary reading, and
`[headers]` or `[endpoint]` says which source produced it (the most recent one, for a merged reading).
A reading older than the pool's TTL is still shown — it is the last thing the provider told you — but
it is marked `(stale)`, because an hours-old percentage reads as a live one. Only an endpoint reading
can go stale: a header reading describes the response that just happened, so there is no fetch it is
overdue for. A failed probe prints its reason instead of an empty row; the footer follows the same
rule, showing no line rather than a line of zeroes.

`footer: true` keeps a status line visible while that pool's provider is active, rendered from
`status` — a closed set of tokens, no expressions and no conditionals:

| Token | Renders |
|---|---|
| `{{primary.usedPct}}` | used percentage, rounded |
| `{{primary.bar}}` | a 14-cell progress bar |
| `{{primary.remaining}}`, `{{primary.limit}}`, `{{primary.used}}` | an amount with its unit (`$12.40`, `38`) |
| `{{primary.resetIn}}` | a countdown (`3h12m`, `45m`, `now`) |
| `{{primary.resetAt}}` | the reset instant, locally formatted |
| `{{primary.id}}`, `{{primary.unit}}`, `{{primary.kind}}` | which bucket this is |
| `{{primary.exhausted}}`, `{{primary.unlimited}}` | a note when the provider says so |
| `{{<bucketId>.<field>}}` | any bucket by id, e.g. `{{seven_day.resetIn}}` |
| `{{count}}` | how many buckets produced a reading |

An unknown token renders as an empty string, and a template that renders nothing clears the line.

With no `status`, the default adapts to the shape of the primary bucket. A bucket that reports a
percentage gets `{{primary.bar}} {{primary.usedPct}}% · {{primary.resetIn}}`; a bucket that reports
only `remaining` — a plain balance, or a provider with no cap — gets
`{{primary.bar}} {{primary.remaining}} left · {{primary.resetIn}}` instead, because there is no
percentage to show and `%` would dangle. An explicit `status` is never swapped for the adaptive
default: the tokens you wrote are the tokens rendered.

## Known limitations

The design is declarative on purpose — a bucket is a path into a JSON document plus a closed set of
enums, and nothing here executes code, so an undocumented endpoint is fixed by editing JSON. These are
the boundaries of that design, not defects: each one is a shape it cannot express, and knowing where
they are is how you avoid a config that silently reads nothing.

- **No inversion, and no arithmetic.** A provider that reports only a remaining *fraction* — Gemini's
  `buckets[].remainingFraction` — cannot be turned into a percentage. `scale` converts a number the
  provider already computed, and a percentage is derived from `used` + `limit` or `limit` +
  `remaining`, but a lone fraction carries no inverted cap to compute one from.
- **A `limit` cannot be a literal constant.** Every field is a path into the document, so the trick
  that would make that fraction usable — "pretend the cap is `1`" — has nowhere to be written.
- **`pick` requires an exact match.** There is no "whichever element is present" form, so
  `pick: { currency: "USD" }` against an account holding only CNY yields no reading rather than falling
  back to the currency that exists. Leave `pick` out when the array holds a single element.
- **`{{key}}` inside `endpoint.url` is accepted with no warning.** It is the author's choice, and
  keyrouter itself never logs the URL — the trace and the notifications carry status codes and
  provider ids, and a probe failure reports its status or the transport's own wording — but it places a
  credential where the headers are, and a URL is far likelier than a header value to end up in a log or
  on a screen.
- **An unbalanced `{{` is passed through literally**, in the footer template and in interpolated
  values alike. There is no escaping rule and no warning: `{{` with no matching `}}` is just text.
