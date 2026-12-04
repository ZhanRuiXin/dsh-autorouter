import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_POLICY,
  activeTimeWindow,
  applyTimeWindow,
  matchSettingsEntry,
  normalizeConfig,
  resolveProfile,
  entryKey,
} from '../src/config.js'
import { mapEffort, unionEfforts } from '../src/router/effort.js'
import { classifyFailure } from '../src/router/classify.js'
import { resolveProfileInfo, toModelInfo } from '../src/router/model-info.js'
import { orderCandidates } from '../src/router/select.js'
import { RouterState } from '../src/state.js'

const NOW = 1_760_000_000_000

function profileOf(raw, index = 0) {
  return normalizeConfig(raw).profiles[index]
}

test('a fresh install ships no profile at all', () => {
  const config = normalizeConfig({})
  assert.equal(config.enabled, true)
  assert.deepEqual(config.profiles, [], 'a shipped chain would point at providers the operator may not own')
  assert.equal(normalizeConfig({ profiles: [] }).profiles.length, 0)
})

test('normalizeConfig fills defaults and bounds numbers', () => {
  const config = normalizeConfig({})
  assert.equal(config.enabled, true)
  const profile = normalizeConfig({
    profiles: [{ id: 'auto', name: 'Auto', chain: [{ provider: 'provider1', model: 'deepseek-v4.1-flash-eco' }] }],
  }).profiles[0]
  assert.equal(profile.id, 'auto')
  assert.equal(profile.name, 'Auto')
  assert.equal(profile.chain.length, 1)
  assert.equal(profile.policy.maxSwitches, 8)
  assert.equal(profile.policy.chainPasses, 1)
  assert.equal(profile.policy.effortPolicy, 'clamp')

  const bounded = normalizeConfig({
    profiles: [{ id: 'p', chain: [], policy: { maxSwitches: 999, cooldownMs: -5, stickinessTtlMs: 1, defaultContextWindow: 10 } }],
  }).profiles[0]
  assert.equal(bounded.policy.maxSwitches, 32)
  assert.equal(bounded.policy.chainPasses, 1)
  assert.equal(bounded.policy.cooldownMs, 0)
  assert.equal(bounded.policy.stickinessTtlMs, 60_000)
  assert.equal(bounded.policy.defaultContextWindow, 8_000)
})

test('retry.maxRetries defaults to the host value and stays within the host bounds', () => {
  assert.equal(normalizeConfig({}).retry.maxRetries, 5, 'omitting it keeps the host default of five retries')
  assert.equal(normalizeConfig({ retry: {} }).retry.maxRetries, 5)
  assert.equal(normalizeConfig({ retry: { maxRetries: '0' } }).retry.maxRetries, 0, '0 is valid and means unlimited retries')
  assert.equal(normalizeConfig({ retry: { maxRetries: -3 } }).retry.maxRetries, 0, 'a negative count is clamped to zero')
  assert.equal(normalizeConfig({ retry: { maxRetries: 999 } }).retry.maxRetries, 100)
  assert.equal(normalizeConfig({ retry: { maxRetries: 2.9 } }).retry.maxRetries, 2, 'a retry count is a whole number')
  assert.equal(normalizeConfig({ retry: { maxRetries: 'nope' } }).retry.maxRetries, 5)
  assert.equal(normalizeConfig({ retry: { mode: 'always' } }).retry.maxRetries, 5, 'the mode belongs to the host, not this config')
})

test('chainPasses is clamped to at least one pass', () => {
  const config = normalizeConfig({
    profiles: [{ id: 'p', chain: [], policy: { chainPasses: 0 } }],
  })
  assert.equal(config.profiles[0].policy.chainPasses, 1)

  const high = normalizeConfig({
    profiles: [{ id: 'p', chain: [], policy: { chainPasses: 99 } }],
  })
  assert.equal(high.profiles[0].policy.chainPasses, 20)
})

test('maxTokensPolicy normalizes to the three known modes and bounds the fixed budget', () => {
  const defaults = profileOf({ profiles: [{ id: 'p', chain: [] }] })
  assert.equal(defaults.policy.maxTokensPolicy, 'min')
  assert.equal(defaults.policy.fixedMaxTokens, 16384)

  const nonsense = profileOf({ profiles: [{ id: 'p', chain: [], policy: { maxTokensPolicy: 'greedy' } }] })
  assert.equal(nonsense.policy.maxTokensPolicy, 'min')

  const zero = profileOf({
    profiles: [{ id: 'p', chain: [], policy: { maxTokensPolicy: 'fixed', fixedMaxTokens: 0 } }],
  })
  assert.equal(zero.policy.maxTokensPolicy, 'fixed')
  assert.equal(zero.policy.fixedMaxTokens, 1)

  const huge = profileOf({
    profiles: [{ id: 'p', chain: [], policy: { maxTokensPolicy: 'fixed', fixedMaxTokens: 9_000_000 } }],
  })
  assert.equal(huge.policy.fixedMaxTokens, 2_000_000)
})

test('normalizeConfig drops invalid and self-referential entries', () => {
  const profile = profileOf({
    profiles: [
      {
        id: 'p',
        chain: [
          { provider: 'autorouter', model: 'auto' },
          { provider: 'a', model: '' },
          { provider: 'a', model: 'm' },
          { provider: 'a', model: 'm' },
        ],
      },
    ],
  })
  assert.equal(profile.chain.length, 1)
  assert.equal(entryKey(profile.chain[0]), 'a/m')
})

test('the same upstream route may appear in two profiles', () => {
  const config = normalizeConfig({
    profiles: [
      { id: 'p1', chain: [{ provider: 'a', model: 'm' }] },
      { id: 'p2', chain: [{ provider: 'a', model: 'm' }] },
    ],
  })
  assert.equal(config.profiles[0].chain.length, 1)
  assert.equal(config.profiles[1].chain.length, 1)
})

test('resolveProfile resolves ids and aliases', () => {
  const config = normalizeConfig({ profiles: [{ id: 'auto', aliases: ['default', 'flash'], chain: [] }] })
  assert.equal(resolveProfile(config, 'auto').id, 'auto')
  assert.equal(resolveProfile(config, 'flash').id, 'auto')
  assert.equal(resolveProfile(config, 'nope'), undefined)
})

test('activeTimeWindow matches numeric windows against the policy offset', () => {
  const policy = { utcOffsetMinutes: 480, timeWindows: [{ id: 'w', label: 'w', from: 0, to: 1439, order: ['b/n'] }] }
  const window = activeTimeWindow(policy, NOW)
  assert.equal(window.id, 'w')
  const entries = [{ id: 'a', provider: 'a', model: 'm' }, { id: 'b', provider: 'b', model: 'n' }]
  assert.deepEqual(applyTimeWindow(entries, window).map((entry) => entry.id), ['b', 'a'])
})

test('unionEfforts merges, sorts and keeps a valid default', () => {
  const union = unionEfforts([
    { efforts: [{ id: 'high' }, { id: 'low', name: 'Low' }] },
    { efforts: [{ id: 'max' }], defaultEffort: 'max' },
    undefined,
  ])
  assert.deepEqual(union.efforts.map((effort) => effort.id), ['low', 'high', 'max'])
  assert.equal(union.efforts[0].name, 'Low')
  assert.equal(union.defaultEffort, 'max')
  assert.equal(unionEfforts([{}, { efforts: undefined }]), undefined)
})

const TARGET = { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' }

test('mapEffort inherits, maps, drops and clamps', () => {
  assert.equal(mapEffort(undefined, TARGET).effort, undefined)
  assert.equal(mapEffort('high', TARGET).effort, 'high')
  assert.equal(mapEffort('max', TARGET).effort, 'low')
  assert.equal(mapEffort('max', TARGET).coerced, true)
  assert.equal(mapEffort('max', TARGET, { max: 'high' }).effort, 'high')
  assert.equal(mapEffort('max', TARGET, { max: null }).effort, undefined)
  assert.equal(mapEffort('max', undefined).effort, 'max')
  assert.equal(mapEffort('max', { efforts: [] }).effort, undefined)
})

test('mapEffort can fail instead of clamping', () => {
  const verdict = mapEffort('max', TARGET, {}, { effortPolicy: 'fail' })
  assert.equal(verdict.error.code, 'UNSUPPORTED_REASONING_EFFORT')
  assert.equal(verdict.effort, undefined)
})

const POLICY = DEFAULT_POLICY

test('classifyFailure uses trigger codes and statuses', () => {
  assert.equal(classifyFailure({ code: 'QUOTA', status: 429 }, POLICY).retryable, true)
  assert.equal(classifyFailure({ status: 503 }, POLICY).retryable, true)
  assert.equal(classifyFailure({ code: 'MISSING_CREDENTIAL' }, POLICY).retryable, true)
  assert.equal(classifyFailure({ message: 'fetch failed' }, POLICY).code, 'NETWORK_ERROR')
  assert.equal(classifyFailure({ message: 'fetch failed' }, POLICY).retryable, true)
})

test('classifyFailure relabels auth and respects commit', () => {
  const auth = classifyFailure({ status: 401, message: 'bad token' }, POLICY)
  assert.equal(auth.code, 'AUTH')
  assert.equal(auth.authish, true)
  assert.equal(auth.retryable, true)
  assert.equal(classifyFailure({ code: 'QUOTA' }, POLICY, { alreadyCommitted: true }).retryable, false)
})

test('classifyFailure marks request-scoped failures without booking them', () => {
  const verdict = classifyFailure({ code: 'CONTEXT_WINDOW_EXCEEDED' }, POLICY)
  assert.equal(verdict.requestScoped, true)
  assert.equal(verdict.retryable, false)
})

test('retry-after is honored only when enabled', () => {
  assert.equal(classifyFailure({ providerRetryAfterMs: 5000 }, POLICY).retryAfterMs, 5000)
  const off = { ...POLICY, honorRetryAfter: false }
  assert.equal(classifyFailure({ providerRetryAfterMs: 5000 }, off).retryAfterMs, undefined)
})

test('resolveProfileInfo intersects capabilities conservatively', async () => {
  const profile = profileOf({
    profiles: [{ id: 'p', chain: [{ provider: 'a', model: 'm' }, { provider: 'b', model: 'n' }] }],
  })
  const infos = {
    'a/m': {
      inputModalities: ['text', 'image'],
      context: { contextWindow: 100_000 },
      defaultMaxTokens: 8000,
      reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' },
      toolUpdate: 'addition-only',
    },
    'b/n': {
      inputModalities: ['text'],
      context: { contextWindow: 200_000 },
      reasoning: { efforts: [{ id: 'max' }] },
      toolUpdate: 'in-history',
    },
  }
  const resolved = await resolveProfileInfo(profile, async (provider, model) => infos[`${provider}/${model}`], profile.policy)
  assert.deepEqual(resolved.inputModalities, ['text'])
  assert.equal(resolved.context.contextWindow, 100_000)
  assert.equal(resolved.defaultMaxTokens, 8000)
  assert.equal(resolved.reasoning.defaultEffort, 'low')
  assert.deepEqual(resolved.reasoning.efforts.map((effort) => effort.id), ['low', 'high', 'max'])
  assert.equal(resolved.toolUpdate, 'addition-only')
  assert.equal(resolved.systemPromptUpdate, 'in-history')

  const info = toModelInfo('autorouter', profile, resolved)
  assert.equal(info.provider, 'autorouter')
  assert.equal(info.id, 'p')
  assert.equal(info.entryCount, undefined)
  assert.equal(info.resolvedCount, undefined)
  assert.equal(info.reasoning.defaultEffort, 'low')
})

test('resolveProfileInfo falls back when the target is unknown', async () => {
  const profile = profileOf({ profiles: [{ id: 'p', chain: [{ provider: 'a', model: 'm' }] }] })
  const resolved = await resolveProfileInfo(profile, async () => undefined, profile.policy)
  assert.deepEqual(resolved.inputModalities, ['text'])
  assert.equal(resolved.context.contextWindow, 128_000)
  assert.equal(resolved.reasoning, undefined)
  assert.equal(resolved.toolUpdate, 'in-history')
})

function selectFixture() {
  const profile = profileOf({
    profiles: [
      {
        id: 'p',
        chain: [
          { id: 'a', provider: 'a', model: 'm' },
          { id: 'b', provider: 'b', model: 'n' },
        ],
      },
    ],
  })
  return profile
}

test('orderCandidates keeps chain order and treats a time window as a reorder', () => {
  const state = new RouterState({ now: () => NOW })
  const plain = selectFixture()
  assert.deepEqual(orderCandidates({ profile: plain, state, now: NOW }).order, ['a/m', 'b/n'])

  const windowed = selectFixture()
  windowed.policy.timeWindows = [{ id: 'w', label: 'w', from: 0, to: 1439, order: ['b/n'] }]
  const ordered = orderCandidates({ profile: windowed, state: new RouterState({ now: () => NOW }), now: NOW })
  assert.deepEqual(ordered.order, ['b/n', 'a/m'])
  assert.deepEqual(ordered.candidates.map((entry) => entry.provider), ['b', 'a'])
})

test('orderCandidates keeps cooling routes out of the primary order and appends them as probes', () => {
  const state = new RouterState({ now: () => NOW })
  const profile = selectFixture()

  state.suppress('a/m', 60_000, NOW)
  const cooling = orderCandidates({ profile, state, now: NOW })
  assert.equal(cooling.usable, 1)
  assert.deepEqual(cooling.order, ['b/n', 'a/m'])
  assert.equal(cooling.blocked[0].reason, 'cooldown')
})

test('with every route cooling, probes follow the soonest recovery', () => {
  const state = new RouterState({ now: () => NOW })
  const profile = selectFixture()
  state.suppress('a/m', 60_000, NOW)
  state.suppress('b/n', 10_000, NOW)
  const selection = orderCandidates({ profile, state, now: NOW })
  assert.equal(selection.usable, 0)
  assert.deepEqual(selection.order, ['b/n', 'a/m'])
  assert.equal(selection.blocked.length, 2)
})

test('probeWhenCooled can switch the fallback off', () => {
  const state = new RouterState({ now: () => NOW })
  const profile = selectFixture()
  profile.policy.probeWhenCooled = false
  state.suppress('a/m', 60_000, NOW)
  state.suppress('b/n', 60_000, NOW)
  assert.deepEqual(orderCandidates({ profile, state, now: NOW }).order, [])
})

test('sticky sessions win over the chain order', () => {
  const state = new RouterState({ now: () => NOW })
  const profile = selectFixture()
  state.pin('session-1', 'p', 'b/n', NOW)
  const selection = orderCandidates({ profile, state, now: NOW, sessionId: 'session-1' })
  assert.equal(selection.sticky, true)
  assert.deepEqual(selection.order, ['b/n', 'a/m'])
})

test('one window may span several disjoint stretches of the day', () => {
  const state = new RouterState({ now: () => NOW })
  const profile = selectFixture()
  // 16:00-18:00 and 22:00-23:30 local, one chain. NOW (16:53) is in the first
  // stretch only, and NOW + 4h (20:53) falls in the gap between them.
  profile.policy.timeWindows = [
    {
      id: 'w',
      label: 'w',
      ranges: [{ from: 960, to: 1080 }, { from: 1320, to: 1410 }],
      utcOffsetMinutes: 480,
      order: ['b/n'],
    },
  ]
  assert.deepEqual(orderCandidates({ profile, state, now: NOW }).order, ['b/n', 'a/m'])

  const outside = NOW + 4 * 3600_000
  assert.deepEqual(orderCandidates({ profile, state, now: outside }).order, ['a/m', 'b/n'])
})

test('a time window reorders the chain', () => {
  const state = new RouterState({ now: () => NOW })
  const profile = selectFixture()
  profile.policy.timeWindows = [
    { id: 'w', label: 'w', ranges: [{ from: 0, to: 1439 }], utcOffsetMinutes: 480, order: ['b'] },
  ]
  assert.deepEqual(orderCandidates({ profile, state, now: NOW }).order, ['b/n', 'a/m'])
})

test('a target that declares no reasoning gets the effort dropped, not forwarded', () => {
  // null means the adapter reported the model itself, without a reasoning block.
  const dropped = mapEffort('max', null, {}, {})
  assert.deepEqual(dropped, { effort: undefined, coerced: true, reason: 'no-reasoning:max' })
  const strict = mapEffort('max', null, {}, { effortPolicy: 'fail' })
  assert.equal(strict.error?.code, 'UNSUPPORTED_REASONING_EFFORT')
  // Undefined still means the lookup failed, which is not the same fact.
  assert.deepEqual(mapEffort('max', undefined, {}, {}), {
    effort: 'max',
    coerced: false,
    reason: 'target-unknown',
  })
  // An explicit mapping wins even when the target declared nothing.
  assert.equal(mapEffort('max', null, { max: 'high' }, {}).effort, 'high')
})

test('a time window carries a whole fallback chain, not just a hint', () => {
  const state = new RouterState({ now: () => NOW })
  const profile = selectFixture()
  profile.chain.push({ id: 'c/p', enabled: true, provider: 'c', model: 'p', cooldownMs: 300000, effortMap: {} })
  profile.policy.timeWindows = [
    { id: 'w', label: 'w', ranges: [{ from: 0, to: 1439 }], utcOffsetMinutes: 480, order: ['c/p', 'b/n'] },
  ]
  // A full permutation: the window decides the entire order, and a route it
  // leaves out still runs last instead of disappearing.
  assert.deepEqual(orderCandidates({ profile, state, now: NOW }).order, ['c/p', 'b/n', 'a/m'])
})

test('matchSettingsEntry resolves the plain and the include-prefixed profile row', () => {
  const plain = [{ ns: 'ui-settings-account' }, { ns: 'llm-autorouter', revision: 4 }]
  assert.equal(matchSettingsEntry(plain)?.revision, 4)

  const prefixed = [{ ns: 'include:llm-autorouter', revision: 7 }]
  assert.equal(matchSettingsEntry(prefixed)?.revision, 7)

  const suffixed = [{ ns: 'some-layer:llm-autorouter', revision: 9 }]
  assert.equal(matchSettingsEntry(suffixed)?.revision, 9)

  assert.equal(matchSettingsEntry([{ ns: 'llm-fallbacks' }]), undefined)
  assert.equal(matchSettingsEntry(undefined), undefined)
})

test('the state snapshot flattens a structured last error into one line', () => {
  const state = new RouterState({ now: () => NOW })
  const config = { profiles: [] }

  state.setLastError({ key: 'a/m', code: 'HTTP_429', status: 429, message: 'rate limited', at: NOW })
  const snapshot = state.snapshot(config)
  assert.equal(typeof snapshot.stats.lastError, 'string')
  assert.equal(snapshot.stats.lastError, 'a/m → HTTP_429 429 · rate limited')
  assert.deepEqual(
    state.stats.lastError,
    { key: 'a/m', code: 'HTTP_429', status: 429, message: 'rate limited', at: NOW },
    'the snapshot must not rewrite the retained object',
  )

  state.setLastError('plain failure')
  assert.equal(state.snapshot(config).stats.lastError, 'plain failure', 'a string is passed through unchanged')

  state.setLastError({ key: 'a/m', code: 'X', message: 'm'.repeat(300) })
  const truncated = state.snapshot(config).stats.lastError
  assert.equal(typeof truncated, 'string')
  assert.equal(truncated.length, 200, 'a long message is cut to 200 characters')

  state.setLastError(undefined)
  assert.equal(state.snapshot(config).stats.lastError, undefined)
})
