/**
 * In-memory routing state: per-session stickiness, cooldowns, failure streaks,
 * and counters. Nothing here is persisted: a restart
 * clears every cooldown, which is the behaviour we want after a config change.
 */

import { entryKey } from './config.js'

const HOUR = 60 * 60 * 1000

/**
 * The settings page puts the last failure into one text line, so a structured
 * error must become a string here rather than reaching React as an object.
 * The stored value stays untouched: only the snapshot is flattened.
 */
function formatLastError(value) {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  if (value !== null && typeof value === 'object') {
    const code = value.code ?? ''
    const status = value.status ? ` ${value.status}` : ''
    const message = value.message ? ` · ${value.message}` : ''
    return `${value.key ?? '?'} → ${code}${status}${message}`.slice(0, 200)
  }
  return String(value)
}

export class RouterState {
  constructor({ now = Date.now, maxSessions = 1024 } = {}) {
    this.now = now
    this.maxSessions = maxSessions
    this.sessions = new Map()
    this.cooldowns = new Map()
    this.failures = new Map()
    this.stats = {
      startedAt: now(),
      attempts: 0,
      successes: 0,
      failures: 0,
      switches: 0,
      lastRoute: undefined,
      lastError: undefined,
    }
  }

  // ---- sessions ---------------------------------------------------------

  session(sessionId, now = this.now(), ttlMs = 30 * 60 * 1000) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const record = this.sessions.get(sessionId)
    if (record === undefined) return undefined
    if (now - record.at > ttlMs) {
      this.sessions.delete(sessionId)
      return undefined
    }
    return record
  }

  pin(sessionId, profileId, key, now = this.now()) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    this.sessions.delete(sessionId)
    this.sessions.set(sessionId, { profileId, key, at: now })
    if (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next().value
      if (oldest !== undefined) this.sessions.delete(oldest)
    }
  }

  unpin(sessionId) {
    if (typeof sessionId === 'string') this.sessions.delete(sessionId)
  }

  touch(sessionId, now = this.now()) {
    const record = typeof sessionId === 'string' ? this.sessions.get(sessionId) : undefined
    if (record !== undefined) record.at = now
  }

  // ---- cooldowns --------------------------------------------------------

  coolingUntil(key) {
    return this.cooldowns.get(key)?.until ?? 0
  }

  isCooling(key, now = this.now()) {
    return this.coolingUntil(key) > now
  }

  suppress(key, durationMs, now = this.now(), meta = {}) {
    const until = Math.max(this.coolingUntil(key), now + Math.max(0, durationMs))
    this.cooldowns.set(key, { ...this.cooldowns.get(key), ...meta, until, at: now })
    return until
  }

  clearCooldown(key) {
    this.cooldowns.delete(key)
  }

  // ---- failure streaks --------------------------------------------------

  failureStreak(key, now = this.now(), windowMs = 2 * 60 * 1000) {
    const record = this.failures.get(key)
    if (record === undefined) return 0
    if (now - record.lastAt > windowMs) {
      this.failures.delete(key)
      return 0
    }
    return record.count
  }

  recordFailure(key, now = this.now(), windowMs = 2 * 60 * 1000) {
    const previous = this.failures.get(key)
    const fresh = previous === undefined || now - previous.lastAt > windowMs
    const count = fresh ? 1 : previous.count + 1
    this.failures.set(key, { count, lastAt: now })
    this.stats.failures += 1
    return count
  }

  recordSuccess(key, now = this.now()) {
    this.failures.delete(key)
    this.clearCooldown(key)
    this.stats.successes += 1
    this.stats.lastRoute = key
    this.stats.lastError = undefined
    return now
  }

  // ---- counters ---------------------------------------------------------

  noteAttempt(key) {
    this.stats.attempts += 1
    this.stats.lastRoute = key
  }

  // ---- bookkeeping ------------------------------------------------------

  prune(now = this.now(), { sessionTtlMs = 30 * 60 * 1000, cooldownGraceMs = HOUR } = {}) {
    for (const [key, record] of this.sessions) {
      if (now - record.at > sessionTtlMs) this.sessions.delete(key)
    }
    for (const [key, record] of this.cooldowns) {
      if (record.until + cooldownGraceMs < now) this.cooldowns.delete(key)
    }
    for (const [key, record] of this.failures) {
      if (now - record.lastAt > HOUR) this.failures.delete(key)
    }
  }

  setLastError(error) {
    this.stats.lastError = error
  }

  /**
   * Serializable view for the settings page. Contains no prompts, no message
   * bodies and no credentials — only route ids and counters.
   */
  snapshot(config, now = this.now()) {
    const routes = []
    for (const profile of config.profiles) {
      for (const entry of profile.chain) {
        const key = entryKey(entry)
        routes.push({
          profileId: profile.id,
          entryId: entry.id,
          key,
          provider: entry.provider,
          model: entry.model,
          label: entry.label,
          enabled: entry.enabled,
          coolingUntil: this.coolingUntil(key) || undefined,
          failures: this.failureStreak(key, now),
        })
      }
    }
    return {
      at: now,
      stats: { ...this.stats, lastError: formatLastError(this.stats.lastError) },
      routes,
      sessions: [...this.sessions].map(([sessionId, record]) => ({
        sessionId,
        profileId: record.profileId,
        key: record.key,
        ageMs: now - record.at,
      })),
    }
  }
}
