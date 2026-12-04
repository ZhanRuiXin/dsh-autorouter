/**
 * Integration smoke test: boots the plugin's `apply()` against a fake Cordis
 * context and a fake llm/settings/webServer, then drives the HTTP surface.
 *
 * `@deepseek-ai/*` peers are mapped to local stubs by test/stubs/hooks.mjs, so
 * this runs on plain Node without the harness.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { register } from 'node:module'
import test from 'node:test'

register(new URL('./stubs/hooks.mjs', import.meta.url))
const plugin = await import('../index.js')
const { installRoutes } = await import('../src/http.js')

const ENTRY_ID = 'llm-autorouter'
const PROVIDER_ID = 'autorouter'
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

const FIXTURE_PROFILE = {
  id: 'auto',
  name: 'Auto',
  enabled: true,
  chain: [
    { id: 'provider1-flash-eco', provider: 'provider1', model: 'deepseek-v4.1-flash-eco', cooldownMs: 300_000, effortMap: {} },
    { id: 'provider2-flash', provider: 'provider2', model: 'deepseek/deepseek-v4.1-flash', cooldownMs: 300_000, effortMap: {} },
    { id: 'deepseek-account-flash', provider: 'deepseek-account', model: 'deepseek-flash', cooldownMs: 300_000, effortMap: {} },
  ],
}

function makeHarness() {
  const provided = {}
  const routes = new Map()
  const adapters = []
  const replaces = []
  const saved = []
  const effects = []
  const listeners = new Map()
  let revision = 3
  let value = { enabled: true, profiles: [FIXTURE_PROFILE] }
  let visible = value
  let visibleRevision = revision

  const harness = {
    /** Simulates a host whose settings projection lags behind the write. */
    lag(active) {
      if (!active && visible !== value) {
        visible = value
        visibleRevision = revision
      }
      lagging = active
    },
  }
  let lagging = false
  let failing = false
  let failingProvider = undefined
  const attempts = []
  let rejectedEfforts = 0

  const settings = {
    describe: () => [{ ns: ENTRY_ID, value: visible, revision: visibleRevision }],
    async replace(ns, next, expected) {
      if (expected !== visibleRevision) throw new Error('revision conflict')
      await Promise.resolve()
      value = next
      revision += 1
      if (!lagging) {
        visible = next
        visibleRevision = revision
      }
      saved.push({ ns, revision, value: next })
    },
  }

  const llm = {
    /** Dispatches like the host does: our own provider goes through the adapter. */
    stream(options) {
      const registration = adapters.find((item) => item.providers.includes(options.provider))
      if (registration !== undefined) return registration.adapter.stream(options)
      return (async function* upstream() {
        // The host validates an explicit effort against the target before any
        // I/O and throws rather than yielding a finish chunk.
        const info = await llm.resolveModelInfo(options.provider, options.model)
        if (options.reasoningEffort !== undefined) {
          const declared = info.reasoning?.efforts ?? []
          if (info.reasoning === undefined || !declared.some((effort) => effort.id === options.reasoningEffort)) {
            rejectedEfforts += 1
            throw Object.assign(
              new Error(
                `provider "${options.provider}" model "${options.model}" does not support reasoning effort "${options.reasoningEffort}"`,
              ),
              { code: 'UNSUPPORTED_REASONING_EFFORT' },
            )
          }
        }
        attempts.push({
          provider: options.provider,
          model: options.model,
          reasoningEffort: options.reasoningEffort,
        })
        if (failing || options.provider === failingProvider) {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'upstream boom', code: 'AUTH' } } }
          return
        }
        yield { type: 'text-delta', text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 3, outputTokens: 1 } }
      })()
    },
    registerAdapter(providers, adapter) {
      const entry = { providers: [...providers], adapter }
      // The host snapshots the policy inside `prepareRoutes`, once per
      // registration and again on `replace`; mirror that timing so a test can
      // tell which policy the next request would see.
      entry.policy = adapter.providerRetryPolicy(providers[0])
      adapters.push(entry)
      const dispose = () => {
        entry.live = false
        const index = adapters.indexOf(entry)
        if (index >= 0) adapters.splice(index, 1)
      }
      dispose.replace = (nextProviders) => {
        if (entry.live === false) throw new Error('registration is disposed')
        entry.providers = [...nextProviders]
        entry.policy = adapter.providerRetryPolicy(nextProviders[0])
        replaces.push({ providers: [...nextProviders], maxRetries: entry.policy.maxRetries })
      }
      entry.live = true
      return dispose
    },
    listProviders: () => [
      { id: 'provider1', name: 'Provider 1' },
      { id: 'provider2', displayName: 'Provider 2' },
    ],
    async listModels(provider) {
      return provider === 'provider1'
        ? [{ id: 'deepseek-v4.1-flash-eco', name: 'Flash Eco' }]
        : [{ id: 'deepseek/deepseek-v4.1-flash', name: 'Flash' }]
    },
    async resolveModelInfo(provider, model) {
      // llm-deepseek declares no reasoning efforts, and that difference is the
      // whole point of the effort-mapping tests.
      return {
        provider,
        id: model,
        name: model,
        inputModalities: ['text', 'image'],
        context: { contextWindow: 1_000_000 },
        ...(provider === 'deepseek-account'
          ? {}
          : {
              reasoning: {
                efforts: [
                  { id: 'low', name: 'Low' },
                  { id: 'max', name: 'Max' },
                ],
                defaultEffort: 'low',
              },
            }),
        toolUpdate: 'addition-only',
      }
    },
    imageRequestPricing: () => undefined,
  }

  const webServer = {
    getOrigin: () => 'http://127.0.0.1:0',
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }

  const ctx = {
    logger: () => ({ info() {}, warn() {}, debug() {}, error() {} }),
    provide(name, impl) {
      provided[name] = impl
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    on(event, listener) {
      listeners.set(event, listener)
      return () => {}
    },
    inject(names, callback) {
      const subset = {}
      for (const name of names) {
        const service = { llm, settings, webServer }[name]
        if (service === undefined) return
        subset[name] = service
      }
      callback({ ...ctx, ...subset })
    },
  }

  return { ctx, provided, routes, adapters, replaces, saved, effects, listeners, lag: harness.lag,
    failStream(active) {
      failing = active
    },
    failProvider(id) {
      failingProvider = id
    },
    attempts,
    get rejectedEfforts() { return rejectedEfforts },
    get revision() { return revision } }
}

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers
    },
    end(text) {
      this.body = text
    },
  }
}

function fakeReq(method, body) {
  const req = new EventEmitter()
  req.method = method
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)))
    req.emit('end')
  })
  return req
}

async function call(harness, path, { method = 'GET', body, url } = {}) {
  const route = harness.routes.get(path)
  assert.ok(route, `route ${path} is registered`)
  const res = fakeRes()
  const req = fakeReq(method, body)
  req.url = url ?? path
  await route.handler(req, res)
  return { status: res.status, body: res.body === '' ? undefined : JSON.parse(res.body) }
}

/**
 * A route harness of its own, so a test can inject the catalog timeout the
 * plugin normally reads from its default. The state route is installed too,
 * because the point is that it stays independent of the catalog.
 */
function makeRouteHarness({ timeoutMs, providers, listModels, getLlm } = {}) {
  const routes = new Map()
  const llm = {
    listProviders: () => providers ?? [],
    listModels: listModels ?? (async (id) => [{ id: `${id}-model`, name: id }]),
  }
  installRoutes({
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    version: VERSION,
    getConfig: () => ({ enabled: true, profiles: [], gateway: {}, service: { token: '' } }),
    getSettings: () => undefined,
    getLlm: getLlm ?? (() => llm),
    getState: () => ({
      cooldowns: new Map(),
      clearCooldown() {},
      snapshot: () => ({ version: VERSION, routes: [], stats: {}, sessions: [] }),
    }),
    getSelection: () => ({ at: 0, entryId: ENTRY_ID, profiles: {} }),
    logger: { info() {}, warn() {}, debug() {}, error() {} },
    catalogTimeoutMs: timeoutMs,
  })
  return { routes, llm }
}

test('apply registers one provider, one default virtual model and seven routes', async () => {
  const harness = makeHarness()
  plugin.apply(harness.ctx, {})

  assert.equal(harness.adapters.length, 1)
  assert.deepEqual(harness.adapters[0].providers, [PROVIDER_ID])
  assert.deepEqual(harness.provided.autorouter.name, PROVIDER_ID)
  assert.equal(harness.provided.autorouter.version, VERSION)

  const adapter = harness.adapters[0].adapter
  assert.deepEqual(adapter.providerInfo(PROVIDER_ID), { id: PROVIDER_ID, name: 'AutoRouter' })

  const models = await adapter.listModels(PROVIDER_ID)
  assert.deepEqual(models.map((model) => model.id), ['auto'])
  assert.equal(models[0].name, 'Auto')
  assert.deepEqual(models[0].inputModalities, ['text', 'image'])

  const resolved = await adapter.resolveModel(PROVIDER_ID, 'auto')
  assert.equal(resolved.context.contextWindow, 1_000_000)
  assert.deepEqual(resolved.reasoning.efforts.map((effort) => effort.id), ['low', 'max'])
  assert.equal(resolved.reasoning.defaultEffort, 'low')
  assert.equal(resolved.toolUpdate, 'addition-only')

  const unknown = await adapter.resolveModel(PROVIDER_ID, 'missing')
  assert.deepEqual(unknown, { provider: PROVIDER_ID, id: 'missing', name: 'missing' })

  assert.deepEqual([...harness.routes.keys()].sort(), [
    '/api/autorouter/catalog',
    '/api/autorouter/config',
    '/api/autorouter/cooldown',
    '/api/autorouter/probe',
    '/api/autorouter/selection',
    '/api/autorouter/state',
    '/api/autorouter/try',
  ])
  for (const route of harness.routes.values()) assert.equal(route.auth, 'required')
})

test('a saved retry count is recaptured by the host registration', async () => {
  const harness = makeHarness()
  plugin.apply(harness.ctx, {})

  const policy = harness.adapters[0].policy
  assert.equal(policy.mode, 'normal')
  assert.equal(policy.maxRetries, 5, 'omitting the count uses the host default of five retries')
  assert.ok(policy.retryableCodes.includes('RATE_LIMIT'), 'the host keeps its own retryable set')
  assert.equal(harness.replaces.length, 0, 'the boot registration already captured the boot value')

  const state = await call(harness, '/api/autorouter/state')
  const value = { ...state.body.config, retry: { maxRetries: 2 } }
  const saved = await call(harness, '/api/autorouter/config', {
    method: 'PUT',
    body: { value, revision: state.body.revision },
  })
  assert.equal(saved.status, 200)
  assert.equal(harness.replaces.length, 1, 'the save re-prepares the provider routes')
  assert.deepEqual(harness.replaces[0].providers, [PROVIDER_ID], 'the same provider is re-prepared, nothing is unregistered')
  assert.equal(harness.adapters[0].policy.maxRetries, 2, 'the next request sees the saved count')

  const zero = await call(harness, '/api/autorouter/config', {
    method: 'PUT',
    body: { value: { ...value, retry: { maxRetries: 0 } }, revision: harness.revision },
  })
  assert.equal(zero.status, 200)
  assert.equal(harness.replaces.length, 2)
  assert.equal(harness.adapters[0].policy.mode, 'always', '0 becomes the host policy for unlimited retries')
  assert.equal('maxRetries' in harness.adapters[0].policy, false, 'the always policy has no retry cap')

  // The document event arrives after the write and must not capture again:
  // the policy it reports is already the one the registration holds.
  harness.listeners.get('settings/document-updated')(ENTRY_ID)
  assert.equal(harness.replaces.length, 2, 'a redundant event leaves the registration alone')
})

test('state and config handlers are well formed, and a stale revision is refused', async () => {
  const harness = makeHarness()
  plugin.apply(harness.ctx, {})

  const state = await call(harness, '/api/autorouter/state')
  assert.equal(state.status, 200)
  assert.equal(state.body.entryId, ENTRY_ID)
  assert.equal(state.body.providerId, PROVIDER_ID)
  assert.equal(state.body.revision, 3)
  assert.equal(state.body.config.service.token, '')
  assert.equal(state.body.config.service.hasToken, false)
  assert.equal(state.body.status.routes.length, 3)
  assert.match(state.body.status.version, /^\d+\.\d+\.\d+$/, 'the page must be able to tell which host code is running')
  assert.ok(Array.isArray(state.body.status.sessions))
  assert.deepEqual(
    state.body.defaults.policy.triggerCodes,
    ['AUTH', 'QUOTA', 'RATE_LIMIT'],
    'the page seeds a new profile from the host defaults',
  )
  assert.deepEqual(state.body.defaults.policy.triggerStatuses, [401, 402, 403, 408, 409, 425, 429, 500, 502, 503, 504, 529])
  assert.equal(state.body.defaults.retry.maxRetries, 5, 'the page seeds a new retry field from the host default')

  const stale = await call(harness, '/api/autorouter/config', {
    method: 'PUT',
    body: { value: { enabled: false }, revision: 1 },
  })
  assert.equal(stale.status, 409)
  assert.equal(harness.saved.length, 0)

  const saved = await call(harness, '/api/autorouter/config', {
    method: 'PUT',
    body: { value: { enabled: false }, revision: 3 },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  assert.equal(saved.body.revision, 4)
  assert.equal(harness.saved.length, 1)
  assert.equal(harness.saved[0].value.enabled, false)
  assert.equal(harness.saved[0].value.profiles.length, 1)
})

test('a save answers with the written config even while the host projection lags', async () => {
  const harness = makeHarness()
  plugin.apply(harness.ctx, {})
  harness.lag(true)

  const saved = await call(harness, '/api/autorouter/config', {
    method: 'PUT',
    body: { value: { enabled: false }, revision: 3 },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.config.enabled, false, 'the response must echo the write, not the stale document')
  assert.equal(harness.saved[0].value.enabled, false)

  const state = await call(harness, '/api/autorouter/state')
  assert.equal(state.status, 200)
  assert.equal(state.body.config.enabled, false, 'the status read must see the write before the loader catches up')

  harness.lag(false)
  const settled = await call(harness, '/api/autorouter/state')
  assert.equal(settled.body.config.enabled, false)
  assert.equal(settled.body.revision, 4)
})

test('a fallback onto a model without reasoning keeps the request alive', async () => {
  const harness = makeHarness()
  plugin.apply(harness.ctx, {})

  const put = await call(harness, '/api/autorouter/config', {
    method: 'PUT',
    body: {
      revision: harness.revision,
      value: {
        enabled: true,
        profiles: [
          {
            id: 'auto',
            name: 'Auto',
            chain: [
              { provider: 'provider1', model: 'deepseek-v4.1-flash-eco' },
              { provider: 'deepseek-account', model: 'deepseek-flash' },
            ],
            policy: { cooldownMs: 60_000, maxSwitches: 4 },
          },
        ],
      },
    },
  })
  assert.equal(put.status, 200)
  harness.failProvider('provider1')

  const chunks = []
  for await (const chunk of harness.adapters[0].adapter.stream({
    provider: 'autorouter',
    model: 'auto',
    reasoningEffort: 'max',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    sessionId: 'session-1',
  })) {
    chunks.push(chunk)
  }

  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(harness.attempts[0].reasoningEffort, 'max')
  const fallback = harness.attempts.filter((attempt) => attempt.provider === 'deepseek-account')
  assert.equal(fallback.length, 1)
  assert.equal(fallback[0].reasoningEffort, undefined, 'a model that declares no effort must not receive one')
  assert.equal(harness.rejectedEfforts, 0, 'the router must not rely on the host rejecting the effort')
})

test('a try request streams through the router and reports the route that served it', async () => {
  const harness = makeHarness()
  plugin.apply(harness.ctx, {})

  const result = await call(harness, '/api/autorouter/try', { method: 'POST', body: { prompt: 'hi' } })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, true, JSON.stringify(result.body))
  assert.equal(result.body.reason, 'stop')
  assert.equal(result.body.profile, 'auto')
  assert.equal(result.body.route, 'provider1/deepseek-v4.1-flash-eco')
  assert.equal(result.body.text, 'ok')
})

test('a try request surfaces a terminal failure instead of throwing', async () => {
  const harness = makeHarness()
  harness.failStream(true)
  plugin.apply(harness.ctx, {})

  const result = await call(harness, '/api/autorouter/try', { method: 'POST', body: {} })
  assert.equal(result.status, 200)
  assert.equal(result.body.ok, false)
  assert.ok(typeof result.body.error === 'string' && result.body.error !== '')
})

test('catalog, probe and cooldown answer from the live llm runtime', async () => {
  const harness = makeHarness()
  plugin.apply(harness.ctx, {})

  const catalog = await call(harness, '/api/autorouter/catalog')
  assert.equal(catalog.status, 200)
  assert.deepEqual(catalog.body.providers.map((provider) => provider.id), ['provider1', 'provider2'])
  assert.deepEqual(catalog.body.providers[1].models.map((model) => model.id), ['deepseek/deepseek-v4.1-flash'])

  const probe = await call(harness, '/api/autorouter/probe', {
    method: 'POST',
    body: { provider: 'provider1', model: 'deepseek-v4.1-flash-eco' },
  })
  assert.equal(probe.status, 200)
  assert.equal(probe.body.ok, true)
  assert.equal(probe.body.info.context.contextWindow, 1_000_000)

  const missing = await call(harness, '/api/autorouter/probe', {
    method: 'POST',
    body: { provider: 'provider1', model: 'nope' },
  })
  assert.equal(missing.body.ok, false)
  assert.equal(missing.body.found, false)

  const cooldown = await call(harness, '/api/autorouter/cooldown', { method: 'POST', body: { key: 'x' } })
  assert.deepEqual(cooldown.body, { ok: true })

  const selection = await call(harness, '/api/autorouter/selection')
  assert.equal(selection.status, 200)
  assert.equal(selection.body.entryId, ENTRY_ID)
  assert.ok(Array.isArray(selection.body.profiles.auto.candidates))
  assert.ok(selection.body.profiles.auto.candidates.length > 0)
})

test('a provider that never answers listModels cannot hold or fail the catalog', async () => {
  let calls = 0
  const catalog = makeRouteHarness({
    timeoutMs: 10,
    providers: [{ id: 'fast', name: 'Fast' }, { id: 'hung' }, { id: PROVIDER_ID }],
    listModels(provider) {
      calls += 1
      if (provider === 'hung') return new Promise(() => {})
      return Promise.resolve([{ id: 'fast-model', name: 'Fast model' }])
    },
  })
  const started = Date.now()
  const result = await call(catalog, '/api/autorouter/catalog')
  const elapsed = Date.now() - started

  assert.equal(result.status, 200)
  assert.equal(result.body.partial, true, 'a timed-out provider marks the catalog partial')
  assert.deepEqual(
    result.body.providers.map((provider) => provider.id),
    ['fast', 'hung'],
    'a timed-out provider still appears, with no models',
  )
  assert.deepEqual(result.body.providers[0].models.map((model) => model.id), ['fast-model'])
  assert.deepEqual(result.body.providers[1].models, [], 'the timed-out provider contributes no models')
  assert.ok(!result.body.providers.some((provider) => provider.id === PROVIDER_ID), 'the router never lists itself')
  assert.ok(elapsed < 1000, `the catalog must return on one short timeout, took ${elapsed}ms`)
  assert.ok(calls >= 2, 'both providers were asked once')

  // The state route never waits for the catalog.
  const stateStarted = Date.now()
  const state = await call(catalog, '/api/autorouter/state')
  assert.equal(state.status, 200)
  assert.ok(Date.now() - stateStarted < 1000, 'state must stay independent of the catalog')

  // A default read is served from cache now, so a second open does no work.
  const cached = await call(catalog, '/api/autorouter/catalog')
  assert.equal(cached.status, 200)
  assert.equal(cached.body.partial, true)
  assert.deepEqual(cached.body.providers.map((provider) => provider.id), ['fast', 'hung'])
  assert.equal(calls, 2, 'the default catalog read is cached')

  // Only an explicit refresh asks the providers again.
  const refreshed = await call(catalog, '/api/autorouter/catalog', { url: '/api/autorouter/catalog?refresh=1' })
  assert.equal(refreshed.status, 200)
  assert.equal(refreshed.body.partial, true)
  assert.equal(calls, 4, '?refresh=1 bypasses the cache')
})

test('a failed force refresh falls back to the last cached catalog instead of a 500', async () => {
  let llmCalls = 0
  const catalog = makeRouteHarness({
    timeoutMs: 10,
    providers: [{ id: 'fast', name: 'Fast' }],
    listModels: async () => [{ id: 'fast-model' }],
    getLlm() {
      llmCalls += 1
      if (llmCalls > 1) throw new Error('llm runtime went away')
      return catalog.llm
    },
  })

  const first = await call(catalog, '/api/autorouter/catalog')
  assert.equal(first.status, 200)
  assert.equal(first.body.stale, undefined)
  assert.deepEqual(first.body.providers.map((provider) => provider.id), ['fast'])

  const refreshed = await call(catalog, '/api/autorouter/catalog', { url: '/api/autorouter/catalog?refresh=1' })
  assert.equal(refreshed.status, 200, 'a failed refresh must not turn into a 500')
  assert.equal(refreshed.body.stale, true, 'the last good catalog is marked stale')
  assert.deepEqual(refreshed.body.providers.map((provider) => provider.id), ['fast'], 'the cached models survive')
})
