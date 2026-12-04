/**
 * Test-only stand-in for `@deepseek-ai/dsh-llm`. Only the shapes the plugin
 * touches are implemented; the real package is resolved by the DSH loader.
 */

export class LlmError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }

  static fromFailure({ message, code }) {
    return new LlmError(message, code)
  }
}

/** Mirrors the host's default retryable failure set. */
export const RETRYABLE_CODES = ['EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT']

/**
 * Test-only stand-in for the host resolver. It exists so the adapter can be
 * checked against a real policy shape without importing the harness package.
 */
export function resolveRetryPolicy(config, path = 'retryPolicy') {
  const source = config ?? {}
  const mode = source.mode ?? 'normal'
  if (mode !== 'normal' && mode !== 'always') throw new TypeError(`${path}: unknown retry mode "${String(mode)}"`)
  if (mode === 'always') {
    // The host's always policy has no maxRetries and no retryable-code filter.
    return Object.freeze({
      mode: 'always',
      initialDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.1,
    })
  }
  const maxRetries = source.maxRetries ?? 5
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0) {
    throw new TypeError(`${path}: maxRetries must be a non-negative integer`)
  }
  return Object.freeze({
    mode,
    maxRetries,
    retryableCodes: Object.freeze([...RETRYABLE_CODES]),
    initialDelayMs: 500,
    maxDelayMs: 10_000,
    jitterRatio: 0.1,
  })
}

export class LlmAdapter {
  providerInfo(provider) {
    return { id: provider, name: provider }
  }

  providerRetryPolicy() {
    return undefined
  }

  imageRequestPricing() {
    return undefined
  }

  imageRequestTarget() {
    return undefined
  }

  async listModels() {
    return []
  }

  async resolveModel(provider, model) {
    return { provider, id: model, name: model }
  }

  prepareCall() {
    throw new Error('stub: prepareCall is not used by the router tests')
  }

  stream() {
    throw new Error('stub: stream is not used by the router tests')
  }
}
