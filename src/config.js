/**
 * AutoRouter configuration: defaults, normalization and pure helpers.
 *
 * This module deliberately imports nothing from DSH so it can be unit-tested
 * with plain `node --test` outside the harness.
 */

export const PROVIDER_ID = 'autorouter'
export const PROVIDER_NAME = 'AutoRouter'
/** Profile-entry id / settings namespace. Must match bundle/cordis.patch.yml. */
export const ENTRY_ID = 'llm-autorouter'
export const CONFIG_VERSION = 1

/**
 * The loader materialises a bundle-inserted row as `include:<patch id>`, while
 * a row written directly into the profile patch keeps its own id. Resolve both
 * instead of pinning one spelling.
 */
export function matchSettingsEntry(descriptors, entryId = ENTRY_ID) {
  const list = Array.isArray(descriptors) ? descriptors : []
  for (const ns of [entryId, `include:${entryId}`]) {
    const hit = list.find((item) => item?.ns === ns)
    if (hit !== undefined) return hit
  }
  return list.find((item) => typeof item?.ns === 'string' && item.ns.endsWith(`:${entryId}`))
}

export const DEFAULT_TRIGGER_CODES = ['AUTH', 'QUOTA', 'RATE_LIMIT']
export const DEFAULT_TRIGGER_STATUSES = [401, 402, 403, 408, 409, 425, 429, 500, 502, 503, 504, 529]

export const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'max']

export const DEFAULT_POLICY = {
  sticky: true,
  stickinessTtlMs: 30 * 60 * 1000,
  maxSwitches: 8,
  /**
   * How many times one step may walk the whole chain. One pass is the default;
   * raising it makes a step wait `backoffBaseMs` (doubling, capped by
   * `backoffMaxMs`) between passes, which rides out a short provider storm
   * instead of ending the step on it.
   */
  chainPasses: 1,
  cooldownMs: 5 * 60 * 1000,
  /** Upper bound for an escalated cooldown. 0 means "no cap". */
  maxCooldownMs: 15 * 60 * 1000,
  cooldownJitterRatio: 0.2,
  recovery: 'timer',
  /**
   * When every route is cooling, still try the ones closest to recovery
   * instead of failing the step with NO_HEALTHY_ROUTE.
   */
  probeWhenCooled: true,
  triggerCodes: [...DEFAULT_TRIGGER_CODES],
  triggerStatuses: [...DEFAULT_TRIGGER_STATUSES],
  failureWindowMs: 2 * 60 * 1000,
  failureThreshold: 3,
  backoffBaseMs: 1000,
  backoffMaxMs: 15 * 1000,
  honorRetryAfter: true,
  retryOnNetwork: true,
  attemptIdleMs: 0,
  effortPolicy: 'clamp',
  contextPolicy: 'min',
  /**
   * How the virtual model aggregates the per-route `defaultMaxTokens` it
   * advertises: `min` (the weakest route is the safest single-turn budget),
   * `max` (the whole chain can take a long answer), `fixed` (the operator
   * names one number in `fixedMaxTokens`).
   */
  maxTokensPolicy: 'min',
  fixedMaxTokens: 16384,
  defaultContextWindow: 128000,
  timezone: 'Asia/Shanghai',
  utcOffsetMinutes: 480,
  timeWindows: [],
}

/**
 * The host's own retry policy for this provider. DSH captures a provider's
 * retry policy when the adapter registers and keys its retry state by that
 * policy, so there is exactly one value for the whole plugin: every virtual
 * model shares it. Only the count is exposed; the retryable codes and the
 * backoff stay at the host defaults so a future DSH release can move them
 * without AutoRouter pinning an old copy. `0` means unlimited retries, which
 * the adapter maps to the host's `always` policy.
 */
export const DEFAULT_RETRY = { maxRetries: 5 }

export const DEFAULT_CONFIG = {
  version: CONFIG_VERSION,
  enabled: true,
  debug: false,
  // Empty on purpose: a fresh install routes nothing until the operator
  // builds a chain from the providers they actually have credentials for.
  profiles: [],
  retry: { ...DEFAULT_RETRY },
  gateway: {
    enabled: false,
    /** Served model id -> profile id. Empty means "every enabled profile". */
    models: {},
  },
  service: {
    url: '',
    token: '',
    timeoutMs: 8000,
  },
}

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const clone = (value) => (typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value)))

function finiteNumber(value, fallback, { min = -Infinity, max = Infinity } = {}) {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof number !== 'number' || !Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

function text(value, fallback = '') {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function boolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function stringList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback]
  const list = value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
  return list.length > 0 ? [...new Set(list)] : [...fallback]
}

function statusList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback]
  const list = value.map((item) => Number(item)).filter((item) => Number.isInteger(item) && item >= 100 && item <= 599)
  return list.length > 0 ? [...new Set(list)] : [...fallback]
}

/** `HH:MM` or already-normalized minutes -> minutes since local midnight. */
export function parseClock(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const minutes = Math.round(value)
    return minutes >= 0 && minutes < 1440 ? minutes : undefined
  }
  if (typeof value !== 'string') return undefined
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 23 || minutes > 59) return undefined
  return hours * 60 + minutes
}

function normalizeRange(raw) {
  if (!isObject(raw)) return undefined
  const from = parseClock(raw.from)
  const to = parseClock(raw.to)
  if (from === undefined || to === undefined) return undefined
  return { from, to }
}

function normalizeTimeWindow(raw, index) {
  if (!isObject(raw)) return undefined
  // One named window = one fallback chain, but it may be spread over several
  // disjoint stretches of the day (e.g. 00:30–08:30 and 22:00–23:30). A config
  // still written as a single `{ from, to }` pair is folded into a one-range
  // list, so old files load unchanged.
  const source = Array.isArray(raw.ranges) ? raw.ranges : [{ from: raw.from, to: raw.to }]
  const ranges = source.map(normalizeRange).filter((item) => item !== undefined)
  if (ranges.length === 0) return undefined
  const id = text(raw.id, `window-${index + 1}`)
  return {
    id,
    label: text(raw.label, id),
    ranges,
    utcOffsetMinutes: finiteNumber(raw.utcOffsetMinutes, DEFAULT_POLICY.utcOffsetMinutes, { min: -720, max: 840 }),
    order: Array.isArray(raw.order)
      ? raw.order.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
      : [],
  }
}

function normalizeEffortMap(raw) {
  if (!isObject(raw)) return {}
  const map = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || key === '') continue
    if (value === null || value === false || value === '') {
      map[key] = null
    } else if (typeof value === 'string') {
      map[key] = value
    }
  }
  return map
}

function normalizeEntry(raw, index, seen) {
  if (!isObject(raw)) return undefined
  const provider = text(raw.provider)
  const model = text(raw.model)
  if (provider === '' || model === '' || provider === PROVIDER_ID) return undefined
  const key = `${provider}/${model}`
  if (seen.has(key)) return undefined
  seen.add(key)
  const id = text(raw.id, key).replace(/\s+/g, '-')
  return {
    id,
    enabled: boolean(raw.enabled, true),
    provider,
    model,
    label: text(raw.label, `${provider} · ${model}`),
    cooldownMs: finiteNumber(raw.cooldownMs, DEFAULT_POLICY.cooldownMs, { min: 0, max: 7 * 24 * 60 * 60 * 1000 }),
    effortMap: normalizeEffortMap(raw.effortMap),
  }
}

function normalizePolicy(raw) {
  const source = isObject(raw) ? raw : {}
  const base = DEFAULT_POLICY
  const recovery = source.recovery === 'half-open' ? 'half-open' : 'timer'
  const effortPolicy = source.effortPolicy === 'drop' || source.effortPolicy === 'fail' ? source.effortPolicy : 'clamp'
  const contextPolicy = source.contextPolicy === 'fixed' ? 'fixed' : 'min'
  const maxTokensPolicy = source.maxTokensPolicy === 'max' || source.maxTokensPolicy === 'fixed' ? source.maxTokensPolicy : 'min'
  return {
    sticky: boolean(source.sticky, base.sticky),
    stickinessTtlMs: finiteNumber(source.stickinessTtlMs, base.stickinessTtlMs, { min: 60_000, max: 24 * 60 * 60 * 1000 }),
    maxSwitches: Math.floor(finiteNumber(source.maxSwitches, base.maxSwitches, { min: 0, max: 32 })),
    chainPasses: Math.floor(finiteNumber(source.chainPasses, base.chainPasses, { min: 1, max: 20 })),
    cooldownMs: finiteNumber(source.cooldownMs, base.cooldownMs, { min: 0, max: 24 * 60 * 60 * 1000 }),
    maxCooldownMs: finiteNumber(source.maxCooldownMs, base.maxCooldownMs, { min: 0, max: 24 * 60 * 60 * 1000 }),
    cooldownJitterRatio: finiteNumber(source.cooldownJitterRatio, base.cooldownJitterRatio, { min: 0, max: 1 }),
    recovery,
    probeWhenCooled: boolean(source.probeWhenCooled, base.probeWhenCooled),
    triggerCodes: stringList(source.triggerCodes, base.triggerCodes),
    triggerStatuses: statusList(source.triggerStatuses, base.triggerStatuses),
    failureWindowMs: finiteNumber(source.failureWindowMs, base.failureWindowMs, { min: 0, max: 24 * 60 * 60 * 1000 }),
    failureThreshold: Math.floor(finiteNumber(source.failureThreshold, base.failureThreshold, { min: 1, max: 100 })),
    backoffBaseMs: finiteNumber(source.backoffBaseMs, base.backoffBaseMs, { min: 0, max: 10 * 60 * 1000 }),
    backoffMaxMs: finiteNumber(source.backoffMaxMs, base.backoffMaxMs, { min: 0, max: 30 * 60 * 1000 }),
    honorRetryAfter: boolean(source.honorRetryAfter, base.honorRetryAfter),
    retryOnNetwork: boolean(source.retryOnNetwork, base.retryOnNetwork),
    attemptIdleMs: Math.floor(finiteNumber(source.attemptIdleMs, base.attemptIdleMs, { min: 0, max: 600_000 })),
    effortPolicy,
    contextPolicy,
    maxTokensPolicy,
    fixedMaxTokens: Math.floor(finiteNumber(source.fixedMaxTokens, base.fixedMaxTokens, { min: 1, max: 2_000_000 })),
    defaultContextWindow: Math.floor(finiteNumber(source.defaultContextWindow, base.defaultContextWindow, { min: 8_000, max: 10_000_000 })),
    timezone: text(source.timezone, base.timezone),
    utcOffsetMinutes: Math.floor(finiteNumber(source.utcOffsetMinutes, base.utcOffsetMinutes, { min: -720, max: 840 })),
    timeWindows: Array.isArray(source.timeWindows)
      ? source.timeWindows.map((item, index) => normalizeTimeWindow(item, index)).filter((item) => item !== undefined)
      : [],
  }
}

function normalizeProfile(raw, index) {
  if (!isObject(raw)) return undefined
  const id = text(raw.id, index === 0 ? 'auto' : `profile-${index + 1}`)
  // Dedupe within this profile only: the same upstream route may legitimately
  // appear in more than one profile's chain.
  const seenEntryKeys = new Set()
  const chain = Array.isArray(raw.chain)
    ? raw.chain.map((entry, entryIndex) => normalizeEntry(entry, entryIndex, seenEntryKeys)).filter((entry) => entry !== undefined)
    : []
  return {
    id,
    name: text(raw.name, id === 'auto' ? 'Auto' : id),
    aliases: Array.isArray(raw.aliases)
      ? raw.aliases.filter((alias) => typeof alias === 'string' && alias.trim() !== '' && alias.trim() !== id).map((alias) => alias.trim())
      : [],
    enabled: boolean(raw.enabled, true),
    description: text(raw.description, ''),
    chain,
    policy: normalizePolicy(raw.policy),
  }
}

/**
 * Turn whatever the settings file / UI sent into a complete, bounded config.
 * Unknown keys are dropped on purpose: the wire format is the schema.
 */
export function normalizeConfig(raw, { fallback = DEFAULT_CONFIG } = {}) {
  const source = isObject(raw) ? raw : {}
  const profiles = Array.isArray(source.profiles) ? source.profiles : fallback.profiles
  const seenProfileIds = new Set()
  const normalizedProfiles = []
  for (const [index, profile] of profiles.entries()) {
    const next = normalizeProfile(profile, index)
    if (next === undefined) continue
    if (seenProfileIds.has(next.id)) continue
    seenProfileIds.add(next.id)
    normalizedProfiles.push(next)
  }
  const gateway = isObject(source.gateway) ? source.gateway : {}
  const service = isObject(source.service) ? source.service : {}
  const retry = isObject(source.retry) ? source.retry : {}
  return {
    version: CONFIG_VERSION,
    enabled: boolean(source.enabled, fallback.enabled),
    debug: boolean(source.debug, fallback.debug),
    profiles: normalizedProfiles,
    retry: {
      // 0 = unlimited (host `always` policy); 1..100 = that many retries.
      maxRetries: Math.floor(finiteNumber(retry.maxRetries, DEFAULT_RETRY.maxRetries, { min: 0, max: 100 })),
    },
    gateway: {
      enabled: boolean(gateway.enabled, false),
      models: isObject(gateway.models)
        ? Object.fromEntries(
            Object.entries(gateway.models).filter(
              ([key, value]) => keysAreText(key) && typeof value === 'string' && value.trim() !== '',
            ),
          )
        : {},
    },
    service: {
      url: text(service.url, ''),
      token: text(service.token, ''),
      timeoutMs: Math.floor(finiteNumber(service.timeoutMs, 8000, { min: 500, max: 120_000 })),
    },
  }
}

function keysAreText(key) {
  return typeof key === 'string' && key.trim() !== ''
}

/** Resolve a virtual model id (profile id or alias) to its profile. */
export function resolveProfile(config, model) {
  const id = typeof model === 'string' ? model.trim() : ''
  if (id === '') return undefined
  return config.profiles.find((profile) => profile.id === id || profile.aliases.includes(id))
}

export function routeKey(provider, model) {
  return `${provider}/${model}`
}

export function entryKey(entry) {
  return routeKey(entry.provider, entry.model)
}

export function enabledProfiles(config) {
  return config.profiles.filter((profile) => profile.enabled)
}

export function enabledEntries(profile) {
  return profile.chain.filter((entry) => entry.enabled)
}

export function localMinutes(now, utcOffsetMinutes) {
  const shifted = new Date(now + utcOffsetMinutes * 60_000)
  return shifted.getUTCHours() * 60 + shifted.getUTCMinutes()
}

export function timeWindowMatches(window, now, utcOffsetMinutes = window.utcOffsetMinutes ?? 0) {
  const minutes = localMinutes(now, utcOffsetMinutes)
  // A window may cover several disjoint stretches of the day. A stored window
  // that still carries a single `{ from, to }` pair is read the same way, so
  // configs written before ranges existed keep matching.
  const ranges = Array.isArray(window.ranges) ? window.ranges : [{ from: window.from, to: window.to }]
  return ranges.some((range) => {
    const from = Number(range.from)
    const to = Number(range.to)
    if (!Number.isFinite(from) || !Number.isFinite(to)) return false
    if (from === to) return true
    if (from < to) return minutes >= from && minutes < to
    return minutes >= from || minutes < to
  })
}

/** The first matching time window in config order, or `undefined`. */
export function activeTimeWindow(policy, now) {
  return (policy.timeWindows ?? []).find((window) => timeWindowMatches(window, now, policy.utcOffsetMinutes))
}

/**
 * Reorder a chain for the active time window. Entries named in `order` come
 * first in that order; the rest keep their configured order.
 */
export function applyTimeWindow(entries, window) {
  if (window === undefined) return entries
  const rank = new Map(window.order.map((id, index) => [id, index]))
  const rankOf = (entry) => rank.get(entry.id) ?? rank.get(`${entry.provider}/${entry.model}`)
  return [...entries].sort((left, right) => {
    const leftRank = rankOf(left)
    const rightRank = rankOf(right)
    if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank
    if (leftRank !== undefined) return -1
    if (rightRank !== undefined) return 1
    return 0
  })
}

export function isEntryEligible(entry) {
  return entry.enabled && entry.provider !== PROVIDER_ID && typeof entry.model === 'string' && entry.model !== ''
}
