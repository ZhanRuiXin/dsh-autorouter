# Changelog

Notable changes to `dsh-autorouter`. The shape follows
[Keep a Changelog](https://keepachangelog.com/) and the project uses semantic versioning.
Every version below was a working bundle: the suite passes on each tagged commit.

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
