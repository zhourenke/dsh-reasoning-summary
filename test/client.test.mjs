import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Contract tests for the compiled ModuleLoader factory, not a visual preview.
const definitions = []
globalThis.window = { __ModuleLoader__: { load: (definition) => definitions.push(definition) } }
await import('../lib/client.js')

const definition = definitions[0]
const PACKAGE_NAME = '@zhourenke/dsh-reasoning-summary'
const NS = 'reasoning-summary'

/**
 * Build a factory `require` that satisfies the one module the card imports.
 * `elements` records every `createElement` call, which is how a test observes
 * what the card would render.
 */
function makeRequire() {
  const requested = []
  const elements = []
  // Preserve useState slots between passes of the same form.
  const hooks = { slots: [], cursor: 0 }
  const require = (id) => {
    requested.push(id)
    if (id === 'react') {
      return {
        createElement: (component, props, ...children) => {
          const element = { component, props, children }
          elements.push(element)
          return element
        },
        useState: (initial) => {
          const slot = hooks.cursor
          hooks.cursor += 1
          if (hooks.slots.length <= slot) hooks.slots.push(typeof initial === 'function' ? initial() : initial)
          return [hooks.slots[slot], (next) => {
            hooks.slots[slot] = typeof next === 'function' ? next(hooks.slots[slot]) : next
          }]
        },
      }
    }
    throw new Error(`unexpected require("${id}")`)
  }
  return { require, requested, elements, hooks }
}

/** The official translator's own substitution rule, used to compose `kit.t`. */
function interpolate(template, params) {
  return String(template).replace(/\{(\w+)\}/g, (match, name) => (
    params && name in params ? String(params[name]) : match
  ))
}

const route = { provider: 'one', model: 'shared' }
const other = { provider: 'two', model: 'shared' }
const groups = [route, other].map(({ provider, model }) => ({
  id: provider, name: provider, models: [{ id: model, name: model }],
}))

function setup(models = []) {
  const { hooks, elements, requested, require } = makeRequire()
  const plugin = definition.factory(require)
  const writes = []
  const form = {
    state: { status: 'ready', revision: 7, value: { models }, writable: true },
    async mutate(ops, revision) {
      writes.push({ ops, revision })
      form.state = { ...form.state, value: { models: ops[0].value }, revision: revision + 1 }
      return true
    },
  }
  const catalog = { status: 'ready', value: { groups, failures: [] } }
  let seat, render, dictionaries, retries = 0
  plugin.apply({
    effect: fn => fn(),
    locale: { register(ns, data) { assert.equal(ns, NS); dictionaries = data } },
    slots: {
      inject(name, fn) { assert.equal(name, 'plugins.row.config'); return fn() },
      register(spec, fn) { seat = spec; render = fn },
    },
    configForms: { whileServed(ids, fn) { assert.deepEqual(ids, [NS]); return fn() } },
    modelDirectories: {
      catalogState: catalog,
      pickerGroups: list => list.toReversed(),
      refreshCatalog: async () => { retries++ },
    },
  })
  const { hooks: sources, ...actions } = seat.inject()
  assert.equal(sources.catalog, catalog)
  const t = (key, params) => interpolate(dictionaries.en[key], params)
  const page = (override = {}) => {
    hooks.cursor = 0
    elements.length = 0
    const element = render({ view: 'page', form, t, ...actions, useCatalog: f => f(catalog), ...override })
    if (typeof element?.component !== 'function') return element
    return element.component(element.props)
  }
  const inputs = () => elements.filter(e => e.component === 'input').map(e => e.props)
  const button = key => elements.find(e => e.component === 'button' && e.children.includes(t(key)))?.props
  const has = key => elements.some(e => e.children.includes(t(key)))
  const toggle = index => { inputs()[index].onChange(); page() }
  const save = () => button('save').onClick()
  return { page, inputs, toggle, button, has, save, seat, plugin, requested, form, catalog, writes, elements, retries: () => retries }
}

test('the browser entry uses only React and the served plugin row with shared catalog hooks', () => {
  assert.equal(definitions.length, 1)
  assert.equal(definition.id, PACKAGE_NAME)
  const h = setup()
  assert.deepEqual(h.requested, ['react'])
  assert.deepEqual(h.plugin.inject, ['slots', 'configForms', 'locale', 'modelDirectories'])
  assert.equal(h.seat.name, 'plugins.row.config')
  assert.equal(h.seat.key, `${PACKAGE_NAME}#${NS}`)
  assert.equal(h.seat.locale, NS)
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-model-selection'))
})

test('summary, loading and unavailable views do not render editing controls', () => {
  const h = setup()
  assert.equal(h.page({ view: 'summary', form: undefined }).component, 'span')
  assert.equal(h.page({ form: undefined }), null)
  h.form.state.status = 'loading'
  assert.equal(h.page(), null)
  h.form.state.status = 'unavailable'
  h.page()
  assert.ok(h.has('formUnavailable'))
  assert.deepEqual(h.inputs(), [])
})

test('live catalog order, exact routes, count and clean-state detection', () => {
  const h = setup([route])
  h.page()
  assert.deepEqual(h.inputs().map(i => i.checked), [false, true])
  assert.ok(h.button('save').disabled)
  h.toggle(0)
  assert.ok(h.elements.some(e => e.children.includes('2 model(s) selected')))
  assert.equal(h.button('save').disabled, false)
  h.toggle(0)
  assert.ok(h.button('save').disabled)
  h.catalog.value = { groups: [groups[0]], failures: [] }
  h.page()
  assert.equal(h.inputs().length, 1)
})

test('save sends one complete revision-fenced list and clears the draft', async () => {
  const h = setup([route])
  h.page()
  h.toggle(0)
  await h.save()
  assert.deepEqual(h.writes, [{ revision: 7, ops: [{ op: 'set', path: ['models'], value: [route, other] }] }])
  h.page()
  assert.ok(h.button('save').disabled)
  h.form.state.value.models = [other]
  h.page()
  assert.deepEqual(h.inputs().map(i => i.checked), [true, false])
})

test('a different editor cannot silently rebase an old draft onto a new revision', async () => {
  const h = setup()
  h.page()
  h.toggle(1)
  h.form.state = { ...h.form.state, revision: 8, value: { models: [other] } }
  h.page()
  assert.ok(h.has('conflict'))
  assert.ok(h.inputs().every(i => i.disabled))
  await h.save()
  assert.deepEqual(h.writes, [])
  h.button('reload').onClick()
  h.page()
  assert.deepEqual(h.inputs().map(i => i.checked), [true, false])
  h.toggle(1)
  await h.save()
  assert.equal(h.writes[0].revision, 8)
})

test('failed writes keep the draft, read-only and in-flight forms never write again', async () => {
  const h = setup()
  h.page()
  h.toggle(1)
  let finish
  h.form.mutate = () => new Promise(resolve => { finish = resolve })
  const saving = h.save()
  h.page()
  assert.ok(h.button('saving').disabled)
  assert.ok(h.inputs().every(i => i.disabled))
  finish(false)
  await saving
  h.page()
  assert.ok(h.has('saveFailed'))
  assert.equal(h.inputs()[1].checked, true)
  h.form.state.writable = false
  h.page()
  assert.ok(h.has('readOnly'))
  assert.ok(h.inputs().every(i => i.disabled))
  h.form.mutate = () => assert.fail('read-only write')
  await h.save()
})

test('a removed model remains selectable until its removal is saved', async () => {
  const h = setup([route])
  h.catalog.value.groups = []
  h.page()
  assert.ok(h.has('unavailableGroup'))
  h.toggle(0)
  assert.equal(h.inputs()[0].checked, false)
  await h.save()
  h.page()
  assert.ok(h.has('noModels'))
  assert.deepEqual(h.inputs(), [])
})

for (const status of ['loading', 'error', 'partial']) {
  test(`catalog ${status} does not mislabel saved selections as unavailable`, async () => {
    const h = setup([route])
    if (status === 'partial') h.catalog.value = { groups: [groups[1]], failures: [{ id: route.provider }] }
    else Object.assign(h.catalog, { status, value: null })
    h.page()
    assert.ok(h.has('unverified'))
    assert.ok(!h.has('unavailableGroup'))
    assert.equal(h.inputs().at(-1).checked, true)
    if (status === 'loading') assert.ok(h.has('loading'))
    else {
      await h.button('retry').onClick()
      assert.equal(h.retries(), 1)
    }
  })
}
