/**
 * Virtual model metadata: the union/intersection of what the chain can do.
 * A conservative virtual model is what makes host-side compaction and the
 * model picker behave when the actual upstream changes between calls.
 */

import { enabledEntries } from '../config.js'
import { unionEfforts } from './effort.js'

export function profileDisplayName(profile) {
  return profile.name === '' ? profile.id : profile.name
}

const QUANTITY_PATTERN = /^(\d+(?:\.\d+)?)([kmg])?$/i
const QUANTITY_MULTIPLIERS = { k: 1000, m: 1_000_000, g: 1_000_000_000 }

/**
 * Read a token quantity declared by a provider. Accepts a positive number or a
 * string such as `284000`, `284K`, `284k` or `1.5M`. K/M/G scale by 1000,
 * 1,000,000 and 1,000,000,000 (decimal, not 1024). Anything malformed is
 * treated as undeclared, and a positive value below 1 is raised to 1.
 */
export function readQuantity(value) {
  let amount
  let suffix = ''
  if (typeof value === 'number') {
    amount = value
  } else if (typeof value === 'string') {
    const match = QUANTITY_PATTERN.exec(value.trim())
    if (match === null) return undefined
    amount = Number(match[1])
    suffix = (match[2] ?? '').toLowerCase()
  } else {
    return undefined
  }
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  const scaled = amount * (QUANTITY_MULTIPLIERS[suffix] ?? 1)
  if (!Number.isFinite(scaled)) return undefined
  const quantity = Math.max(1, Math.floor(scaled))
  return Number.isSafeInteger(quantity) ? quantity : undefined
}

function intersectModalities(infos) {
  const known = infos
    .map((info) => info?.inputModalities)
    .filter((modalities) => Array.isArray(modalities) && modalities.length > 0)
  if (known.length === 0) return ['text']
  let result = [...new Set(known[0])]
  for (const modalities of known.slice(1)) {
    const set = new Set(modalities)
    result = result.filter((modality) => set.has(modality))
  }
  return result.length === 0 ? ['text'] : result
}

/**
 * @param {object} profile
 * @param {(provider: string, model: string) => Promise<object | undefined>} infoOf
 * @param {{contextPolicy?: 'min' | 'fixed', defaultContextWindow?: number, maxTokensPolicy?: 'min' | 'max' | 'fixed', fixedMaxTokens?: number}} policy
 */
export async function resolveProfileInfo(profile, infoOf, policy = {}) {
  const entries = enabledEntries(profile)
  const infos = await Promise.all(
    entries.map(async (entry) => {
      try {
        return await infoOf(entry.provider, entry.model)
      } catch {
        return undefined
      }
    }),
  )
  const known = infos.filter((info) => info !== undefined && info !== null)

  const windows = known
    .map((info) => readQuantity(info.context?.contextWindow))
    .filter((value) => value !== undefined)
  const fallbackWindow = policy.defaultContextWindow ?? 128000
  // The host validates this as a positive integer and throws otherwise, so the
  // last step is a coercion rather than a hope.
  const contextWindow = Math.max(
    1,
    Math.round(
      policy.contextPolicy === 'fixed' ? fallbackWindow : windows.length > 0 ? Math.min(...windows) : fallbackWindow,
    ),
  )

  const declaredMaxTokens = known
    .map((info) => readQuantity(info.defaultMaxTokens))
    .filter((value) => value !== undefined)

  // The advertised single-turn budget is the profile's own choice. `min` keeps
  // the conservative behaviour (the weakest route must survive it); `max` is
  // for a chain where every route can take a long answer; `fixed` publishes one
  // number even when no route declares anything. `fixedMaxTokens` belongs to
  // the fixed policy alone, so it is computed inside that branch: an unused
  // value never sits next to the aggregation and cannot look like an input to it.
  const defaultMaxTokens =
    policy.maxTokensPolicy === 'fixed'
      ? Math.max(
          1,
          Math.floor(
            typeof policy.fixedMaxTokens === 'number' && Number.isFinite(policy.fixedMaxTokens)
              ? policy.fixedMaxTokens
              : 16384,
          ),
        )
      : declaredMaxTokens.length === 0
        ? undefined
        : policy.maxTokensPolicy === 'max'
          ? Math.max(...declaredMaxTokens)
          : Math.min(...declaredMaxTokens)

  const reasoning = unionEfforts(
    known.map((info) => ({ efforts: info.reasoning?.efforts, defaultEffort: info.reasoning?.defaultEffort })),
  )

  const toolUpdate = known.some((info) => info.toolUpdate === 'addition-only') ? 'addition-only' : 'in-history'

  return {
    inputModalities: intersectModalities(known),
    context: { contextWindow },
    ...(defaultMaxTokens === undefined ? {} : { defaultMaxTokens }),
    ...(reasoning === undefined ? {} : { reasoning }),
    systemPromptUpdate: 'in-history',
    toolUpdate,
    // Diagnostics, not part of LlmResolvedModelInfo; stripped before returning.
    entryCount: entries.length,
    resolvedCount: known.length,
  }
}

/** Shape a resolved profile for the llm service (no diagnostic fields). */
export function toModelInfo(provider, profile, resolved) {
  return {
    provider,
    id: profile.id,
    name: profileDisplayName(profile),
    ...(profile.description === '' ? {} : { description: profile.description }),
    inputModalities: resolved.inputModalities,
    context: resolved.context,
    ...(resolved.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: resolved.defaultMaxTokens }),
    ...(resolved.reasoning === undefined
      ? {}
      : {
          reasoning: {
            efforts: resolved.reasoning.efforts,
            ...(resolved.reasoning.defaultEffort === undefined ? {} : { defaultEffort: resolved.reasoning.defaultEffort }),
          },
        }),
    systemPromptUpdate: resolved.systemPromptUpdate,
    toolUpdate: resolved.toolUpdate,
  }
}
