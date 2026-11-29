/**
 * Candidate selection: cooldowns, time windows and sticky sessions. The chain is
 * tried strictly in its configured order; a matching
 * time window may rotate which routes come first, but never filters and never
 * sorts by cost or quality.
 */

import {
  activeTimeWindow,
  applyTimeWindow,
  enabledEntries,
  entryKey,
  isEntryEligible,
} from '../config.js'

/** @returns {{usable: boolean, reason?: string, until?: number}} */
export function usability(entry, state, policy, now) {
  if (!isEntryEligible(entry)) return { usable: false, reason: 'invalid-entry' }
  const key = entryKey(entry)
  const until = state.coolingUntil(key)
  if (until > now) return { usable: false, reason: 'cooldown', until }
  return { usable: true }
}

/**
 * Build the attempt order for one virtual call.
 *
 * Routes inside a cooldown are normally skipped. That is right while a healthy
 * route exists, but when every route is cooling the walk could only fail the
 * whole step, and a provider storm would take the virtual model offline for the
 * entire cooldown. So cooling routes are appended as last-resort probes,
 * soonest recovery first: the step keeps retrying and the first route that
 * recovered serves it. `policy.probeWhenCooled = false` restores the old
 * behaviour.
 *
 * @returns {{
 *   candidates: object[],
 *   blocked: Array<{entry: object, reason: string, until?: number}>,
 *   window: object | undefined,
 *   sticky: boolean,
 *   order: string[],
 *   usable: number,
 * }}
 */
export function orderCandidates({ profile, state, now = Date.now(), sessionId }) {
  const policy = profile.policy
  const configured = enabledEntries(profile).filter(isEntryEligible)
  const window = activeTimeWindow(policy, now)

  const usableEntries = []
  const blocked = []
  for (const entry of configured) {
    const verdict = usability(entry, state, policy, now)
    if (verdict.usable) {
      usableEntries.push(entry)
    } else {
      blocked.push({ entry, reason: verdict.reason, until: verdict.until })
    }
  }

  let sticky = false
  let pinnedKey
  if (policy.sticky === true && usableEntries.length > 1) {
    const pin = state.session(sessionId, now, policy.stickinessTtlMs)
    if (
      pin !== undefined &&
      pin.profileId === profile.id &&
      usableEntries.some((entry) => entryKey(entry) === pin.key)
    ) {
      pinnedKey = pin.key
      sticky = true
    }
  }

  // Chain order is the baseline. A time window is a routing seed, not a
  // filter: it moves the named routes to the front and keeps everything else
  // in its original relative order behind them.
  let ordered = usableEntries
  if (window !== undefined) ordered = applyTimeWindow(ordered, window)

  // Stickiness wins over the window: the pinned route goes first so the prompt
  // cache survives, and the rest of the chain stays intact behind it.
  if (pinnedKey !== undefined) {
    const index = ordered.findIndex((entry) => entryKey(entry) === pinnedKey)
    if (index > 0) {
      const next = [...ordered]
      const [pinned] = next.splice(index, 1)
      next.unshift(pinned)
      ordered = next
    }
  }

  // A route that failed recently is not necessarily a route that is still
  // broken: its cooldown is a hint, not a lock. Only cooling entries qualify —
  // an entry that is invalid or switched off cannot be attempted at all.
  const probes =
    policy.probeWhenCooled === false
      ? []
      : blocked
          .filter((item) => item.reason === 'cooldown')
          .sort((left, right) => (left.until ?? 0) - (right.until ?? 0))
          .map((item) => item.entry)

  const candidates = [...ordered, ...probes]

  return {
    candidates,
    blocked,
    window,
    sticky,
    order: candidates.map(entryKey),
    usable: ordered.length,
  }
}

export function nextCandidate(candidates, fromKey) {
  const index = candidates.findIndex((entry) => entryKey(entry) === fromKey)
  if (index < 0) return undefined
  return candidates[index + 1]
}

export function firstCandidate(candidates) {
  return candidates[0]
}

/** Small human-readable summary for logs and the status route. */
export function describeOrder(selection) {
  return {
    window: selection.window?.label,
    sticky: selection.sticky,
    candidates: selection.order,
    probes: Math.max(0, selection.candidates.length - selection.usable),
    blocked: selection.blocked.map((item) => `${entryKey(item.entry)} (${item.reason})`),
  }
}
