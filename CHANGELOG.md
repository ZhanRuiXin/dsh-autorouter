# Changelog

Notable changes to `dsh-autorouter`. The shape follows
[Keep a Changelog](https://keepachangelog.com/) and the project uses semantic versioning.
Every version below was a working bundle: the suite passes on each tagged commit.

## 0.4.3

- the host's own retry count is configurable: the new top-level `retry.maxRetries`
  (`5` by default, `0` retries forever) replaces the hard-wired
  `providerRetryPolicy() → undefined`, which forced every virtual model onto DSH's implicit
  five retries. Saving the count re-prepares the provider routes through
  `handle.replace(['autorouter'])`, so the next failure sees the new policy instead of waiting
  for a restart. The value is plugin-wide, not per profile, because DSH captures a retry policy
  once per provider and `dsh-llm-retry` never receives a model id. The Chain tab gained a page-level
  **Host retries (DSH)** card that states the shared scope and distinguishes the host retry from
  AutoRouter's own `chainPasses`; the other host policy fields (retryable codes, backoff) stay at
  DSH defaults.
- both READMEs now carry three localized SVG figures: the virtual model in front of the route DSH
  already owns, the two retry layers, and the Chain tab with the page-level Host retries card.
  Example routes use `provider1` / `provider2` placeholders instead of real provider ids, and the
  local Windows path and profile line references are gone.
- the CLI install example in both READMEs named `dsh-autorouter@0.2.1`, five releases behind the
  tag it sat under. It now names the current release, `0.4.3`. Documentation only: no code, no
  behaviour. The already published 0.4.2 tarball still carries the old line.

## 0.4.2

- the provider catalog is bounded per provider: `listModels` calls run in parallel, each with its
  own timeout (2500ms by default, overridable), and a slow or broken provider only yields an empty
  model list for that provider plus `partial: true` on the catalog. Before this, one provider that
  never answered held the whole settings page open.
- the settings page no longer treats a catalog failure as a page failure. `/api/autorouter/state`
  is fetched and rendered first; the catalog is a separate request whose failure is shown as a
  local notice, so route editing stays available. Only a failed state read puts the page into its
  full error state.
- the catalog route is cached for 30 seconds by default; `?refresh=1` forces a rebuild, and a
  failed forced rebuild serves the last successful catalog marked `stale: true` instead of a 500.
  The routes tab gained a **Refresh catalog** button, and a partial catalog is labelled.
- settings requests now time out after 10 seconds with readable text, and HTTP 401/403 says the
  session expired and asks for a reload/re-authorization instead of showing a bare `HTTP 401`.
- `policy.fixedMaxTokens` is read only when `maxTokensPolicy` is `fixed`: `min` still advertises the
  weakest declared route and `max` the largest one, so an unused fixed value can no longer look like
  an input to the aggregation. The settings page hides the fixed budget input in the other two modes
  and says on the policy selector that the value applies only to the fixed policy.
- declared output budgets and context windows accept a quantity string as well as a number:
  `284K`, `284k`, `1.5M` and `' 284000 '` all resolve, with `K`/`M`/`G` scaling by
  1000/1,000,000/1,000,000,000. A malformed value such as `'0'`, `'-5'`, `'1.5.2'` or `'284 K'`
  is treated as undeclared.
- a new profile starts from the host's default policy instead of inheriting its neighbour's edited one, so
  the trigger error codes and HTTP statuses are already populated when the card first appears. Copy still
  clones the source profile.
- the live status tab no longer crashes after a failed attempt: the host flattens `stats.lastError` into one
  readable string in its snapshot, and the page renders that line as text even when an older host sends an
  object.

## 0.4.1

- a provider storm no longer disables the virtual model. When every route is cooling, the step keeps
  going by probing those routes, soonest recovery first, instead of failing with `NO_HEALTHY_ROUTE`
  until the first cooldown expires. A successful probe clears that route's cooldown, so the workflow
  resumes as soon as any upstream answers. `policy.probeWhenCooled` (default `true`) restores the old
  hard failure when switched off.
- escalated cooldowns stop at `policy.maxCooldownMs` (`15` minutes by default, `0` = no cap). A
  half-open profile used to multiply the base cooldown up to 16×, which turned one bad streak into
  an outage longer than the storm. An explicit upstream `Retry-After` still wins over the cap.
- the settings page gained the two matching controls (max cooldown in minutes, the probe toggle), and
  both READMEs explain what happens when every provider fails at once.
- `policy.chainPasses` (default `1`) makes a step configurable in how many times it may walk the
  whole chain. Each further pass waits first, doubling `policy.backoffBaseMs` up to
  `policy.backoffMaxMs`, so a short storm can be ridden out inside one request instead of ending
  the step. Passes only follow a transient failure, never a request-scoped one, and an abort during
  the wait stops at once. `maxSwitches` still caps the attempts across all passes.
- the recovery selector now offers the two modes that exist (`timer`, `half-open`) instead of a
  "never" option that was silently normalized back to `timer`.
- the virtual model's advertised `defaultMaxTokens` is no longer always the chain minimum:
  `policy.maxTokensPolicy` picks `min` (default, the old behaviour), `max` (the weakest route can
  still take a long answer), or `fixed` (`policy.fixedMaxTokens`, `16384` by default, published
  even when no route declares one). The minimum was safe but pressed the whole profile's
  single-turn budget down to its weakest route, and a long answer that hit `finish_reason: length`
  failed the whole turn.

## 0.4.0

- a failure that arrives **after** output was committed now cools its route, clears the session pin
  and records the last error. The attempt is still never replayed — the caller keeps the half
  answer it already saw — but the next step starts on another route instead of retrying the one
  that just died. Before this, a provider that broke mid-answer cost one failed step per turn until
  its own cooldown from an earlier connect failure expired.
- new `policy.attemptIdleMs` (default `0`, off): an attempt that receives no chunk for that long is
  aborted through a child `AbortController` and classified as `NETWORK`, so a provider that accepts
  the connection and then goes quiet is handled like any other failure instead of hanging until the
  host gives up. Before output it hands the step to the next route; after output it reports the
  failure and books the route. The host's own abort is relayed but never blamed on the route, and
  the setting is exposed as **Idle timeout (s)** in the policy section.

## 0.3.0

- a profile can be copied from its card head: the copy keeps the whole configuration (chain, its
  per-window orders, policy) and lands right below the source. Because the profile id is the model
  id the picker shows, the copy takes `-copy` (then `-copy-2`, …) and the display name carries the
  same marker, so two rows never read alike.

## 0.2.1

- README rewritten in the house style of the sibling `research-team-preset` plugin: badge row,
  at-a-glance table, install specs for both the plugins page and the CLI, first-run walkthrough,
  one troubleshooting entry per symptom, and limitations stated as limitations.
- the Chinese translation now lives in `docs/README.zh-CN.md` and cross-links both ways; the root
  `README.zh-CN.md` is gone, and `docs` ships in the package.

## 0.2.0

- **a fresh install ships no route plan**: `DEFAULT_PROFILE` is gone and
`normalizeConfig` no longer re-adds default profiles, so nothing is routed until the
operator builds a chain from the providers they actually have credentials for. The routes tab
explains the empty state, and an unknown model reports "no profile yet" instead of a
four-entry list. A configuration that already exists on disk is never rewritten.
- locale completeness is now a test, not a habit: both dictionaries must carry the same keys,
and every `t('…')` the page uses must exist in both.
- README is English-first with a Chinese translation next to it; the package gained a
licence, keywords and author metadata.

## 0.1.15
- feat(ui): drop the gateway enable switch too

## 0.1.14
- feat(ui): drop the per-profile enable switch
- docs: describe the post-restart self-check and the current behaviour

## 0.1.13
- fix: never report a failed routed call as success

## 0.1.12
- fix: drop an effort the target cannot declare instead of failing the call

## 0.1.11
- fix: never hand the host metadata its validator rejects

## 0.1.10
- feat: drop the peak/off-peak preset and let the page try one real request
- fix(ui): name the old-host case when the try check has no route

## 0.1.9
- fix: answer a save with the written config, not a lagging projection
- feat: show which host build the page is talking to

## 0.1.8
- feat: let one named time window cover several disjoint stretches

## 0.1.7
- feat(ui): give every time window its own fallback chain

## 0.1.6
- fix(ui): fold time windows and policy into the card as visible sections

## 0.1.5
- feat(ui): keep windows and policy inside each profile card, split live status into its own tab

## 0.1.4
- feat: drop the request budget and let the settings cards collapse
- chore: pin line endings to LF so a checkout never rewrites the sources
- fix(ui): drop the unlabelled selector dot from the profile card

## 0.1.3
- feat: route strictly by chain order and add peak/off-peak time windows
- docs(ui): explain the request budget and drop dead weight labels
- fix: await settings.replace so a save response carries the new revision

## 0.1.2
- fix: mark the Config schema volatile so settings.describe projects it

## 0.1.1
- fix: declare @deepseek-ai peers so the linked bundle resolves at import
- test: boot apply() and client registration against stubbed peers
- docs: record the peerDependencies rule and the recompose-without-restart path
- fix(client): keep profile input focus, follow host dark scheme, add nav icon
- fix: resolve the settings row by entry id, follow the painted theme for select popups
- docs: the settings section needs a profile row

## 0.1.0
- feat: AutoRouter provider with settings page, routing core and tests
- fix(http): probe provider directory shapes and keep conflict config live
