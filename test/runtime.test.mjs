import test from 'node:test'
import assert from 'node:assert/strict'
import { checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { Session } from '@deepseek-ai/dsh-session-store'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { Config as RepeatReminderConfig, apply as applyRepeatToolReminder } from '@deepseek-ai/dsh-repeat-tool-reminder'
import { apply, MISSING_TEXT, PARTIAL_TEXT, routeKey } from '../lib/index.js'

function streamOf(chunks) {
  return (async function* () {
    for (const chunk of chunks) yield chunk
  })()
}

function deferred() {
  let resolve
  const promise = new Promise((resume) => { resolve = resume })
  return { promise, resolve }
}

async function collectStream(iterable) {
  const output = []
  for await (const chunk of iterable) output.push(chunk)
  return output
}

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve))
}

/**
 * A detached real Session over array-backed data. DSH 0.3.0 moved the concrete
 * class out of `@deepseek-ai/dsh-session` (which now exports only the
 * interface) and dropped its `Session.create` factory, so `Session.fromData`
 * is the supported construction path. The bound state service is never read on
 * this path, which makes a stub sufficient for the append/derive contract this
 * harness exercises.
 */
function createRawSession(id) {
  const data = new ArraySessionData(checkSessionLog(id, undefined, undefined, undefined, 'snapshot'), {})
  return Session.fromData(data, { mode: 'create' })
}

function makeHarness(config) {
  const listeners = new Map()
  const appended = []
  const injected = []
  const steered = []
  const agentById = new Map()
  let currentConfig = config
  let syntheticWarmupId = 0
  // The loader hands `apply` a box per volatile field instead of the document
  // value frozen at activation: `get()` answers whatever is current. That is
  // exactly what makes a saved setting reach the next step with no reload, so
  // the harness models it rather than passing a plain array.
  const modelsBox = { get: () => currentConfig.models }
  const ctx = {
    agents: { get: (id) => agentById.get(id) },
    logger: { warn: () => {} },
    on: (name, listener) => { listeners.set(name, listener); return () => {} },
  }
  apply(ctx, { models: modelsBox })
  const preStep = listeners.get('agent/pre-step')
  listeners.set('agent/pre-step', (payload, next) => preStep({
    modelSelection: { ...payload.agent.options }, ...payload,
  }, next))

  function createTestSession(id, existingRaw = createRawSession(id)) {
    const raw = existingRaw
    let publishing = false
    const session = {
      id: raw.id,
      // The supported host exposes the durable log through `snapshotEvents()`;
      // this convenience accessor keeps the assertions readable.
      get events() { return raw.snapshotEvents() },
      get header() { return raw.header },
      get surface() { return raw.surface },
      deriveMessages: () => raw.deriveMessages(),
      append(type, data, options) {
        if (publishing) throw new Error('session append cannot reenter while another append is being published')
        publishing = true
        try {
          const event = raw.append(type, data, options)
          appended.push(event)
          listeners.get('session/event')?.(session, event)
          return event
        } finally {
          publishing = false
        }
      },
      raw,
    }
    return session
  }

  function emitSessionEvent(session, event) {
    listeners.get('session/event')?.(session, event)
  }

  function routeIsSelected(route) {
    return (currentConfig.models ?? []).some((entry) => routeKey(entry.provider, entry.model) === routeKey(route.provider, route.model))
  }

  function primeRoute(agent, route) {
    const turn = 100000 + (++syntheticWarmupId)
    const step = 1
    const admitted = listeners.get('agent/pre-step')(
      { agent, turn, step, modelSelection: route },
      async () => ({ kind: 'enter', messages: [] }),
    )
    emitSessionEvent(agent.session, { type: 'step/start', time: Date.now(), data: { turn, step } })
    emitRuntimeToolLifecycle({ emitSessionEvent }, agent, { turn, step, callId: `synthetic-warmup-${syntheticWarmupId}` })
    return admitted
  }

  const autoPrime = config.autoPrime !== false
  return {
    listeners,
    appended,
    injected,
    steered,
    agentById,
    createTestSession,
    emitSessionEvent,
    primeRoute,
    autoPrime,
    routeIsSelected,
    updateSettings(next) {
      // Rewriting the box's source is the whole write path: no watcher exists to
      // notify, because the plugin re-reads the box whenever it needs the value.
      currentConfig = next
    },
  }
}

function makeAgent(harness, id = 'session-1', existingSession = undefined) {
  const inbox = []
  const session = existingSession ?? harness.createTestSession(id)
  const agent = {
    id,
    options: { provider: 'cotton-codex', model: 'gpt-5.6-luna' },
    inject(message) {
      this.session.append('agent/inbox/spliced', {
        target: 'next-step',
        start: inbox.length,
        inserted: [message],
      })
      inbox.push(message)
      harness.injected.push(message)
    },
    steer(message) {
      this.session.append('agent/inbox/spliced', {
        target: 'next-step',
        start: inbox.length,
        inserted: [message],
      })
      inbox.push(message)
      harness.steered.push(message)
    },
    takeInbox() {
      return inbox.splice(0)
    },
    session,
    ctx: { logger: { warn: () => {} } },
  }
  harness.agentById.set(id, agent)
  if (harness.autoPrime && harness.routeIsSelected(agent.options)) harness.primeRoute(agent, agent.options)
  return agent
}

function mainStreamOptions(agent, signal) {
  return {
    sessionId: agent.id,
    ...(signal === undefined ? {} : { signal }),
  }
}

function textStart(index = 0) {
  return { type: 'block-start', index, blockType: 'text' }
}

function textDelta(text, index = 0) {
  return { type: 'text-delta', index, text }
}

function textEnd(text, index = 0) {
  return { type: 'block-end', index, block: { type: 'text', text } }
}

function toolFrames(id, index = 0) {
  return [
    { type: 'block-start', index, blockType: 'tool-call' },
    { type: 'tool-call-delta', index, id, name: 'read_file', argumentsDelta: '{}' },
    { type: 'block-end', index, block: { type: 'tool-call', id, name: 'read_file', arguments: '{}' } },
  ]
}

function finish(kind = 'stop') {
  return { type: 'finish', reason: { kind } }
}

function textFrom(chunks) {
  return chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join('')
}

function mergeReasoningBlocks(chunks) {
  const blocks = []
  let current
  for (const chunk of chunks) {
    if (chunk.type === 'block-start' && chunk.blockType === 'reasoning') {
      assert.equal(current, undefined, 'reasoning blocks must close before the next block starts')
      current = ''
    } else if (chunk.type === 'reasoning-delta') {
      assert.notEqual(current, undefined, 'reasoning delta must follow its block-start')
      current += chunk.text
    } else if (chunk.type === 'block-end' && chunk.block.type === 'reasoning') {
      assert.notEqual(current, undefined, 'reasoning block-end must follow its block-start')
      blocks.push(current)
      current = undefined
    }
  }
  assert.equal(current, undefined, 'reasoning blocks must be complete')
  return blocks
}

function appendAssistant(agent, turn, step, content) {
  // `assistant/message` embeds its own provider stream: the event carries the
  // (empty, for these synthetic commits) `stream` array and must NOT cite
  // `sourceEventSeqs`, which the surface contract reserves for the other
  // message-producing event types.
  return agent.session.append('assistant/message', {
    turn,
    step,
    message: createAssistantMessage({
      content,
      source: { provider: agent.options.provider, model: agent.options.model },
    }),
    stream: [],
  }, { surfaceOp: 'append' })
}

function appendToolResult(agent, turn, step, callId, text = 'tool output') {
  const call = agent.session.append('tool/call', {
    turn,
    step,
    callId,
    name: 'read_file',
    arguments: '{}',
  })
  return agent.session.append('tool/result', {
    turn,
    step,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text }],
      isError: false,
    }),
  }, {
    surfaceOp: 'append',
    sourceEventSeqs: [call.seq],
  })
}

function relayEvents(session) {
  return session.events.filter((event) => event.type === 'user/message' && event.data.source?.form === 'relay')
}

function relayMessages(session) {
  return session.deriveMessages().filter((message) => message.source?.form === 'relay')
}

function appendUserMessage(agent, text, source = {}) {
  return agent.session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }],
    source,
  }), { surfaceOp: 'append' })
}

function appendDecisionMessages(agent, decision) {
  if (decision.kind !== 'enter') return
  for (const message of decision.messages) {
    agent.session.append('user/message', message, { surfaceOp: 'append' })
  }
}

function isProtocolMessage(message) {
  // The protocol context is the plugin's only form-less message: every relay and
  // notice declares a `form`, so this identifies it without restating the copy.
  return message.source?.kind === 'reasoning-summary'
    && message.source.form === undefined
}

function promptText(messages) {
  return messages.find(isProtocolMessage)?.content?.[0]?.text ?? ''
}

function assertProtocolPrompt(prompt) {
  assert.notEqual(prompt, '', 'expected the protocol context message')
}

async function admitRoute(harness, agent, { provider, model, turn, step, messages = [], signal }) {
  const preStep = harness.listeners.get('agent/pre-step')
  const decision = await preStep({
    agent,
    modelSelection: { provider, model },
    turn,
    step,
    messages,
    ...(signal === undefined ? {} : { signal }),
  }, async () => ({ kind: 'enter', messages }))
  appendDecisionMessages(agent, decision)
  if (decision.kind === 'enter') {
    harness.emitSessionEvent(agent.session, {
      type: 'step/start',
      time: Date.now(),
      data: { turn, step },
    })
  }
  return { decision, prompt: promptText(decision.messages) }
}

function emitRuntimeToolLifecycle(harness, agent, { turn, step, callId, time = Date.now(), interrupted = false, error = false }) {
  harness.emitSessionEvent(agent.session, {
    type: 'assistant/message',
    time,
    data: {
      turn,
      step,
      ...(interrupted ? { interrupted: true } : {}),
      message: { content: [{ type: 'tool-call', id: callId }] },
    },
  })
  harness.emitSessionEvent(agent.session, {
    type: 'tool/call',
    time,
    data: { turn, step, callId },
  })
  harness.emitSessionEvent(agent.session, {
    type: 'tool/result',
    time,
    data: { turn, step, message: { source: { callId } } },
  })
  harness.emitSessionEvent(agent.session, { type: 'step/end', time, data: { turn, step } })
  if (error) harness.listeners.get('agent/error')?.({ agent, turn, step })
}

async function completeConcludedToolStep(harness, agent, { turn, step, summary, callId }) {
  const stream = harness.listeners.get('llm/stream')
  const toolResult = harness.listeners.get('tools/result')
  const chunks = [
    textStart(),
    textDelta(`<summary>${summary}</summary>`, 0),
    textEnd(`<summary>${summary}</summary>`, 0),
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name: 'read_file', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' } },
    finish(),
  ]
  const output = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) output.push(chunk)
  appendAssistant(agent, turn, step, [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }])
  toolResult({ agent, callId, parent: undefined }, { concludesTurn: true })
  appendToolResult(agent, turn, step, callId)
  harness.emitSessionEvent(agent.session, {
    type: 'step/end',
    time: Date.now(),
    data: { turn, step },
  })
  await flushMicrotasks()
  return { chunks, output }
}

async function completeTransparentStep(harness, agent, { turn, step, chunks }) {
  const stream = harness.listeners.get('llm/stream')
  const output = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) output.push(chunk)
  const text = textFrom(chunks)
  harness.emitSessionEvent(agent.session, {
    type: 'assistant/message',
    time: Date.now(),
    data: { turn, step, message: { content: [{ type: 'text', text }] } },
  })
  harness.emitSessionEvent(agent.session, {
    type: 'step/end',
    time: Date.now(),
    data: { turn, step },
  })
  await flushMicrotasks()
  return { chunks, output }
}

test('an offered but uncommitted protocol is offered again on the next admitted step', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const h = makeHarness({ models: [route] })
  const agent = makeAgent(h)
  const pre = h.listeners.get('agent/pre-step')
  const offer = await pre({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  assertProtocolPrompt(promptText(offer.messages))
  h.listeners.get('agent/error')({ agent, turn: 1, step: 1 })
  assertProtocolPrompt((await admitRoute(h, agent, { ...route, turn: 2, step: 1 })).prompt)
})

test('switching away and back through plain answers does not resurrect old warm-up evidence', async () => {
  const a = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const h = makeHarness({ models: [a] })
  const agent = makeAgent(h)
  for (const [turn, model] of [[1, 'other'], [2, a.model]]) {
    await admitRoute(h, agent, { ...a, model, turn, step: 1 })
    appendAssistant(agent, turn, 1, [{ type: 'text', text: 'done' }])
    agent.session.append('step/end', { turn, step: 1 })
  }
  assert.equal((await admitRoute(h, agent, { ...a, turn: 3, step: 1 })).prompt, '')
  const step = { turn: 3, step: 1 }
  emitRuntimeToolLifecycle(h, agent, { ...step, callId: 'warm' })
  assertProtocolPrompt((await admitRoute(h, agent, { ...a, turn: 3, step: 2 })).prompt)
})

test('discarded successful attempts cannot leave notices or suppress the accepted retry', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const h = makeHarness({ models: [route] })
  const agent = makeAgent(h)
  const pos = { turn: 1, step: 1 }
  await admitRoute(h, agent, { ...route, ...pos })
  const run = chunks => collectStream(h.listeners.get('llm/stream')(mainStreamOptions(agent), () => streamOf(chunks)))
  for (const chunk of [textDelta('<summary>a</summary><summary>b</summary>'), { type: 'reasoning-delta', index: 0, text: 'plan' }]) {
    await run([chunk, finish()])
    h.emitSessionEvent(agent.session, { type: 'assistant/attempt', data: pos })
    await flushMicrotasks()
    assert.deepEqual(agent.takeInbox(), [])
  }
  await completeConcludedToolStep(h, agent, { ...pos, summary: 'accepted', callId: 'success' })
  assert.deepEqual(relayMessages(agent.session).map(m => m.content[0].text), ['[Action summary]\naccepted'])
  await admitRoute(h, agent, { ...route, turn: 2, step: 1 })
  await completeConcludedToolStep(h, agent, { turn: 2, step: 1, summary: 'ready', callId: 'next' })
  assert.equal(relayMessages(agent.session).length, 2)
})

test('max-tokens drops unexecuted actions without a false relay, notice or continuation', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const h = makeHarness({ models: [route] })
  const agent = makeAgent(h)
  await admitRoute(h, agent, { ...route, turn: 1, step: 1 })
  const chunks = [textDelta('incomplete answer'), ...toolFrames('dropped', 1), finish('max-tokens')]
  const output = await collectStream(h.listeners.get('llm/stream')(mainStreamOptions(agent), () => streamOf(chunks)))
  assert.deepEqual(output, chunks)
  appendAssistant(agent, 1, 1, [{ type: 'reasoning', text: 'interrupted' }])
  await flushMicrotasks()
  assert.deepEqual(agent.takeInbox(), [])
  assert.deepEqual(relayMessages(agent.session), [])
})

test('block-end wins over deltas, replay metadata stays aligned and all root calls must settle', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const h = makeHarness({ models: [route] })
  const agent = makeAgent(h)
  await admitRoute(h, agent, { ...route, turn: 1, step: 1 })
  const replayState = { response: 'opaque', blocks: ['r', 'hidden', 'a', 'b'] }
  const chunks = [{ type: 'reasoning-delta', index: 2, text: 'plan' }, textDelta('<summary>stale', 8),
    textEnd('<summary>final</summary>', 8), ...toolFrames('a', 4), ...toolFrames('b', 1),
    { ...finish('tool-calls'), replayState, requestId: 'id' }]
  const output = await collectStream(h.listeners.get('llm/stream')(mainStreamOptions(agent), () => streamOf(chunks)))
  assert.deepEqual(output.at(-1), { ...finish('tool-calls'), replayState: { response: 'opaque', blocks: ['r', 'a', 'b'] }, requestId: 'id' })
  assert.equal(replayState.blocks.length, 4)
  appendAssistant(agent, 1, 1, ['a', 'b'].map(id => toolFrames(id).at(-1).block))
  for (const id of ['nested', 'a', 'a']) appendToolResult(agent, 1, 1, id)
  await flushMicrotasks()
  assert.deepEqual(h.injected, [])
  appendToolResult(agent, 1, 1, 'b')
  await flushMicrotasks()
  assert.deepEqual(h.injected.map(m => m.content[0].text), ['[Action summary]\nfinal'])
})

test('a cold selected route warms transparently after its first real tool step', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route], autoPrime: false })
  const agent = makeAgent(harness)

  const warmup = await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  assert.equal(warmup.prompt, '')
  const warmupChunks = [textStart(), textDelta('transparent warm-up'), textEnd('transparent warm-up'), finish()]
  const warmupOutput = await collectStream(harness.listeners.get('llm/stream')(mainStreamOptions(agent), () => streamOf(warmupChunks)))
  assert.deepEqual(warmupOutput, warmupChunks)
  await completeConcludedToolStep(harness, agent, {
    turn: 1, step: 1, summary: 'the first real tool action completed', callId: 'cold-1',
  })
  assert.equal(relayMessages(agent.session).length, 0)
  assert.equal(agent.session.events.some((event) => event.type === 'reasoning-summary/warmup'), false)

  const active = await admitRoute(harness, agent, { ...route, turn: 1, step: 2 })
  assertProtocolPrompt(active.prompt)
  await completeConcludedToolStep(harness, agent, {
    turn: 1, step: 2, summary: 'the next tool action was processed', callId: 'cold-2',
  })
  assert.equal(relayMessages(agent.session).length, 1)
})

test('a final answer without a tool keeps the selected route cold', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route], autoPrime: false })
  const agent = makeAgent(harness)
  const first = await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  assert.equal(first.prompt, '')
  const finalChunks = [textStart(), textDelta('a direct answer'), textEnd('a direct answer'), finish()]
  assert.deepEqual(
    await collectStream(harness.listeners.get('llm/stream')(mainStreamOptions(agent), () => streamOf(finalChunks))),
    finalChunks,
  )
  harness.emitSessionEvent(agent.session, { type: 'step/end', time: Date.now(), data: { turn: 1, step: 1 } })

  const second = await admitRoute(harness, agent, { ...route, turn: 2, step: 1 })
  assert.equal(second.prompt, '')
  await completeConcludedToolStep(harness, agent, {
    turn: 2, step: 1, summary: 'the first tool step of the second turn warmed the route', callId: 'direct-then-tool',
  })
  const afterWarmup = await admitRoute(harness, agent, { ...route, turn: 2, step: 2 })
  assertProtocolPrompt(afterWarmup.prompt)
})

test('a route switch rewarms even a route that was ready earlier', async () => {
  const A = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const B = { provider: 'bailian', model: 'deepseek-v4-flash' }
  const harness = makeHarness({ models: [A, B] })
  const agent = makeAgent(harness)

  await admitRoute(harness, agent, { ...A, turn: 1, step: 1 })
  await completeConcludedToolStep(harness, agent, { turn: 1, step: 1, summary: 'A used a ready route', callId: 'switch-ready-a' })

  agent.options.provider = B.provider
  agent.options.model = B.model
  const bWarmup = await admitRoute(harness, agent, { ...B, turn: 2, step: 1 })
  assert.equal(bWarmup.prompt, '')
  await completeConcludedToolStep(harness, agent, { turn: 2, step: 1, summary: 'B completed its warm-up action', callId: 'switch-warm-b' })

  agent.options.provider = A.provider
  agent.options.model = A.model
  const aWarmup = await admitRoute(harness, agent, { ...A, turn: 3, step: 1 })
  assert.equal(aWarmup.prompt, '')
  await completeConcludedToolStep(harness, agent, { turn: 3, step: 1, summary: 'A completed its new warm-up action', callId: 'switch-warm-a' })
  const activeA = await admitRoute(harness, agent, { ...A, turn: 3, step: 2 })
  assert.equal(activeA.prompt, '')
})

test('warm-up reuse expires at 30 minutes from the last tool step', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const originalNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const harness = makeHarness({ models: [route], autoPrime: false })
    const agent = makeAgent(harness)
    await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
    await completeConcludedToolStep(harness, agent, { turn: 1, step: 1, summary: 'the reference tool step completed', callId: 'time-1' })

    now += 30 * 60 * 1000 - 1
    const withinWindow = await admitRoute(harness, agent, { ...route, turn: 2, step: 1 })
    assertProtocolPrompt(withinWindow.prompt)

    now += 1
    const atBoundary = await admitRoute(harness, agent, { ...route, turn: 3, step: 1 })
    assert.equal(atBoundary.prompt, '')
  } finally {
    Date.now = originalNow
  }
})

test('a recent non-tool step does not refresh the last tool timestamp', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const originalNow = Date.now
  const base = 2_000_000
  Date.now = () => base
  try {
    const harness = makeHarness({ models: [route], autoPrime: false })
    const agent = makeAgent(harness)
    await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
    emitRuntimeToolLifecycle(harness, agent, { turn: 1, step: 1, callId: 'timer-tool', time: base })

    Date.now = () => base + 10 * 60 * 1000
    const nonTool = await admitRoute(harness, agent, { ...route, turn: 2, step: 1 })
    assertProtocolPrompt(nonTool.prompt)
    harness.emitSessionEvent(agent.session, {
      type: 'assistant/message',
      time: base + 10 * 60 * 1000,
      data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'direct answer' }] } },
    })
    harness.emitSessionEvent(agent.session, {
      type: 'step/end',
      time: base + 10 * 60 * 1000,
      data: { turn: 2, step: 1 },
    })

    Date.now = () => base + 30 * 60 * 1000
    const expired = await admitRoute(harness, agent, { ...route, turn: 3, step: 1 })
    assert.equal(expired.prompt, '')
  } finally {
    Date.now = originalNow
  }
})

test('a failed tool step does not mark the route ready', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route], autoPrime: false })
  const agent = makeAgent(harness)
  await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  emitRuntimeToolLifecycle(harness, agent, { turn: 1, step: 1, callId: 'failed-tool', error: true })
  assert.equal(agent.session.events.some((event) => event.type === 'reasoning-summary/warmup'), false)
  const retry = await admitRoute(harness, agent, { ...route, turn: 2, step: 1 })
  assert.equal(retry.prompt, '')
})

test('an interrupted tool step does not mark the route ready', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route], autoPrime: false })
  const agent = makeAgent(harness)
  const controller = new AbortController()
  await admitRoute(harness, agent, { ...route, turn: 1, step: 1, signal: controller.signal })
  controller.abort()
  emitRuntimeToolLifecycle(harness, agent, { turn: 1, step: 1, callId: 'aborted-tool', interrupted: true })
  const retry = await admitRoute(harness, agent, { ...route, turn: 2, step: 1 })
  assert.equal(retry.prompt, '')
})

test('runtime warm-up state is isolated per Session', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route], autoPrime: false })
  const first = makeAgent(harness, 'warmup-first')
  const second = makeAgent(harness, 'warmup-second')
  await admitRoute(harness, first, { ...route, turn: 1, step: 1 })
  emitRuntimeToolLifecycle(harness, first, { turn: 1, step: 1, callId: 'first-tool' })
  const firstReady = await admitRoute(harness, first, { ...route, turn: 1, step: 2 })
  const secondCold = await admitRoute(harness, second, { ...route, turn: 1, step: 1 })
  assertProtocolPrompt(firstReady.prompt)
  assert.equal(secondCold.prompt, '')
})
test('protocol context is present only for the selected ready route', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-terra' }
  const harness = makeHarness({ models: [route], autoPrime: false })
  const agent = makeAgent(harness)
  const warmup = await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  assert.equal(warmup.prompt, '')
  emitRuntimeToolLifecycle(harness, agent, { turn: 1, step: 1, callId: 'context-warmup' })
  const selected = await admitRoute(harness, agent, { ...route, turn: 1, step: 2 })
  assertProtocolPrompt(selected.prompt)
  // The core emission sentence is asserted with `includes`: it contains a literal
  // `<summary>` tag, which a RegExp would treat as metacharacters.
  assert.equal(selected.prompt.includes(
    'emit exactly one closed <summary> tag as visible assistant text immediately before the first tool call',
  ), true)
  assert.match(selected.prompt, /A summary written only in reasoning or thinking counts as missing; a tag left unclosed counts as partial/)
  assert.match(selected.prompt, /never write tool-call syntax as visible text/)
  assert.match(selected.prompt, /specific and actionable/)
  assert.match(selected.prompt, /anything outside it is discarded/)
  assert.match(selected.prompt, /never emit partial progress or stop after reasoning alone/)
  assert.match(selected.prompt, /<summary>[^<]*<\/summary>/)
  assert.equal(selected.decision.messages.at(-1).source.form, undefined)

  const other = makeAgent(harness, 'context-other')
  const disabled = await admitRoute(harness, other, { provider: 'cotton', model: 'gpt-5.6-terra', turn: 1, step: 1 })
  assert.equal(disabled.prompt, '')
})
test('protocol context is emitted once per Session', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-terra' }
  const harness = makeHarness({ models: [route] })
  const agent = makeAgent(harness)

  await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  emitRuntimeToolLifecycle(harness, agent, { turn: 1, step: 1, callId: 'once-per-session-warmup' })
  const first = await admitRoute(harness, agent, { ...route, turn: 1, step: 2 })
  const laterStep = await admitRoute(harness, agent, { ...route, turn: 1, step: 3 })
  const nextTurn = await admitRoute(harness, agent, { ...route, turn: 2, step: 1 })

  assertProtocolPrompt(first.prompt)
  assert.equal(laterStep.prompt, '')
  assert.equal(nextTurn.prompt, '')
  assert.equal(agent.session.deriveMessages().filter(isProtocolMessage).length, 1)
})

test('protocol context stays suppressed after plugin reactivation over the same durable Session', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-terra' }
  const firstHarness = makeHarness({ models: [route], autoPrime: false })
  const firstAgent = makeAgent(firstHarness, 'reactivation-before')

  await admitRoute(firstHarness, firstAgent, { ...route, turn: 1, step: 1 })
  emitRuntimeToolLifecycle(firstHarness, firstAgent, {
    turn: 1, step: 1, callId: 'reactivation-warmup',
  })
  const first = await admitRoute(firstHarness, firstAgent, { ...route, turn: 1, step: 2 })
  assertProtocolPrompt(first.prompt)
  assert.equal(firstAgent.session.deriveMessages().filter(isProtocolMessage).length, 1)

  const secondHarness = makeHarness({ models: [route], autoPrime: false })
  const secondSession = secondHarness.createTestSession(firstAgent.session.id, firstAgent.session.raw)
  const secondAgent = makeAgent(secondHarness, 'reactivation-after', secondSession)
  await secondHarness.primeRoute(secondAgent, route)
  const reactivated = await admitRoute(secondHarness, secondAgent, { ...route, turn: 2, step: 1 })

  assert.equal(reactivated.prompt, '')
  assert.equal(secondAgent.session.deriveMessages().filter(isProtocolMessage).length, 1)
})

test('a step that already carries the protocol context is not injected a second time', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-terra' }
  const harness = makeHarness({ models: [route] })
  const agent = makeAgent(harness, 'protocol-dedup')

  // A cold route never receives the prompt, so warm it with one real tool step.
  await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  emitRuntimeToolLifecycle(harness, agent, { turn: 1, step: 1, callId: 'protocol-dedup-warmup' })

  // Something else already admitted a protocol context for this step: a second
  // instance of this plugin (the profile patch layer inserting the entry twice),
  // or a context written by an earlier prompt revision. The durably derived flag
  // is still false here, so only the structural check can keep the step from
  // carrying two copies. The text is deliberately not the shipped prompt:
  // recognition is by message shape, not by copy.
  const seeded = createUserMessage({
    content: [{ type: 'text', text: 'protocol context admitted by another writer' }],
    source: { kind: 'reasoning-summary' },
  })
  const inner = { kind: 'enter', messages: [seeded] }
  const decision = await harness.listeners.get('agent/pre-step')({ agent, turn: 1, step: 2, modelSelection: route }, async () => inner)

  assert.equal(decision, inner, 'the admitted decision must pass through unchanged')
  assert.equal(decision.messages.length, 1, 'no second protocol context may be appended')

  appendDecisionMessages(agent, decision)
  assert.equal(agent.session.deriveMessages().filter(isProtocolMessage).length, 1)

  // Recognizing it also marks the Session as having its protocol context, so the
  // following step stays clean without injecting one of its own.
  const laterStep = await admitRoute(harness, agent, { ...route, turn: 1, step: 3 })
  assert.equal(laterStep.prompt, '')
  assert.equal(agent.session.deriveMessages().filter(isProtocolMessage).length, 1)
})

test('the step selection overrides stale Agent options without intercepting prompt assembly', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route] })
  const agent = makeAgent(harness)
  assert.equal(harness.listeners.has('system-prompt/assemble'), false)
  agent.options.model = 'stale'
  const incoming = appendUserMessage(agent, 'other context', { kind: 'user' }).data
  const decision = await harness.listeners.get('agent/pre-step')(
    { agent, turn: 1, step: 1, modelSelection: route },
    async () => ({ kind: 'enter', startsRequestSeries: true, messages: [incoming] }),
  )
  assert.equal(decision.startsRequestSeries, true)
  assert.equal(decision.messages[0], incoming)
  assertProtocolPrompt(promptText(decision.messages))
})

test('disabled routes pass through without prompt or stream changes', async () => {
  const harness = makeHarness({ models: [] })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  const chunks = [textStart(), textDelta('ordinary'), textEnd('ordinary'), finish()]
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) result.push(chunk)
  assert.deepEqual(result, chunks)
  assert.equal(harness.injected.length, 0)
  assert.equal(harness.appended.length, 0)
})

test('an unselected route keeps every existing summary but does not process new summaries', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  agent.options.provider = 'bailian'
  agent.options.model = 'deepseek-v4-flash'
  const staleRoute = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const legacyRelay = appendUserMessage(agent, '[Reasoning summary history]\nlegacy summary', {
    kind: 'reasoning-summary', form: 'relay',
  })
  const taggedRelay = appendUserMessage(agent, '[Reasoning summary history]\nA summary', {
    kind: 'reasoning-summary', form: 'relay', ...staleRoute,
  })
  const continuation = appendUserMessage(agent, '[Reasoning summary continuation]\ncontinue prior work', {
    kind: 'reasoning-summary', form: 'notice',
    summary: 'Continue after a reasoning-only response.', ...staleRoute,
  })
  const external = appendUserMessage(agent, 'context from another plugin', {
    kind: 'dsh-openwolf', form: 'notice', summary: 'external plugin context',
  })
  const preStep = harness.listeners.get('agent/pre-step')
  await preStep({ agent, turn: 9, step: 1, messages: [] }, async () => ({ kind: 'enter', messages: [] }))

  const snapshot = agent.session.deriveMessages()
  assert.equal(snapshot.some((message) => message.id === legacyRelay.data.id), true)
  assert.equal(snapshot.some((message) => message.id === taggedRelay.data.id), true)
  assert.equal(snapshot.some((message) => message.id === continuation.data.id), true)
  assert.equal(snapshot.some((message) => message.id === external.data.id), true)
  assert.equal(agent.session.events.some((event) => event.surfaceOp?.op === 'replace'), false)
})

test('an unselected route never creates a relay or continuation', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  agent.options.provider = 'bailian'
  agent.options.model = 'deepseek-v4-flash'
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 12, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  const reasoning = [
    { type: 'reasoning-delta', index: 0, text: 'I should inspect the workspace.' },
    finish(),
  ]
  const reasoningResult = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(reasoning))) reasoningResult.push(chunk)
  assert.deepEqual(reasoningResult, reasoning)

  const callId = 'call-unselected-route'
  const toolChunks = [
    textStart(),
    textDelta('<summary>prepared an unavailable-route tool action</summary>', 0),
    textEnd('<summary>prepared an unavailable-route tool action</summary>', 0),
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name: 'read_file', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' } },
    finish(),
  ]
  const toolResult = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(toolChunks))) toolResult.push(chunk)
  assert.deepEqual(toolResult, toolChunks)

  appendAssistant(agent, 12, 1, [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }])
  appendToolResult(agent, 12, 1, callId)
  await flushMicrotasks()
  assert.equal(harness.injected.length, 0)
  assert.equal(harness.steered.length, 0)
  assert.equal(relayEvents(agent.session).length, 0)
})

test('every route sees the complete existing relay history', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const legacyRelay = appendUserMessage(agent, 'legacy relay remains durable history', {
    kind: 'reasoning-summary', form: 'relay',
  })
  const otherRouteRelay = appendUserMessage(agent, 'relay created by another route remains visible', {
    kind: 'reasoning-summary', form: 'relay',
    provider: 'bailian', model: 'deepseek-v4-flash',
  })
  const other = appendUserMessage(agent, 'other plugin context remains', {
    kind: 'dsh-openwolf', form: 'notice', summary: 'external plugin context',
  })
  const preStep = harness.listeners.get('agent/pre-step')
  await preStep({ agent, turn: 10, step: 1, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  const selectedSnapshot = agent.session.deriveMessages()
  assert.equal(selectedSnapshot.some((message) => message.id === legacyRelay.data.id), true)
  assert.equal(selectedSnapshot.some((message) => message.id === otherRouteRelay.data.id), true)
  assert.equal(selectedSnapshot.some((message) => message.id === other.data.id), true)

  agent.options.provider = 'bailian'
  agent.options.model = 'deepseek-v4-flash'
  await preStep({ agent, turn: 10, step: 2, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  const unselectedSnapshot = agent.session.deriveMessages()
  assert.equal(unselectedSnapshot.some((message) => message.id === legacyRelay.data.id), true)
  assert.equal(unselectedSnapshot.some((message) => message.id === otherRouteRelay.data.id), true)
  assert.equal(unselectedSnapshot.some((message) => message.id === other.data.id), true)
  assert.equal(agent.session.events.some((event) => event.surfaceOp?.op === 'replace'), false)
})

test('an admitted enabled step keeps stream normalization after settings change', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const stream = harness.listeners.get('llm/stream')
  await admitRoute(harness, agent, {
    provider: 'cotton-codex', model: 'gpt-5.6-luna', turn: 11, step: 1,
  })
  const source = (async function* () {
    yield textStart()
    yield textDelta('buffered before settings change')
    harness.updateSettings({ models: [] })
    yield textDelta(' and the admitted step still finishes')
    yield textEnd('buffered before settings change and the admitted step still finishes')
    yield finish()
  })()
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => source)) result.push(chunk)
  assert.equal(textFrom(result), 'buffered before settings change and the admitted step still finishes')
  assert.equal(result.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'text'), true)
  assert.equal(harness.steered.length, 0)
  assert.equal(harness.injected.length, 0)
})

test('an admitted A tool step persists its summary after switching to disabled B mid-stream', async () => {
  const A = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const B = { provider: 'bailian', model: 'deepseek-v4-flash' }
  const harness = makeHarness({ models: [A] })
  const agent = makeAgent(harness)
  const stream = harness.listeners.get('llm/stream')
  await admitRoute(harness, agent, { ...A, turn: 30, step: 1 })

  const callId = 'mid-stream-switch'
  const source = (async function* () {
    yield textStart()
    yield textDelta('<summary>A prepared the tool before the route switch</summary>')
    yield textEnd('<summary>A prepared the tool before the route switch</summary>')
    yield { type: 'block-start', index: 1, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 1, id: callId, name: 'read_file', argumentsDelta: '{}' }
    harness.updateSettings({ models: [] })
    agent.options.provider = B.provider
    agent.options.model = B.model
    yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' } }
    yield finish()
  })()
  const output = []
  for await (const chunk of stream(mainStreamOptions(agent), () => source)) output.push(chunk)

  appendAssistant(agent, 30, 1, [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }])
  harness.listeners.get('tools/result')({ agent, callId, parent: undefined }, { concludesTurn: true })
  appendToolResult(agent, 30, 1, callId, 'done')
  await flushMicrotasks()

  const relays = relayMessages(agent.session)
  assert.equal(relays.length, 1)
  assert.match(relays[0].content[0].text, /A prepared the tool before the route switch/)
  assert.deepEqual(relays[0].source, {
    kind: 'reasoning-summary', form: 'relay',
  })
  await admitRoute(harness, agent, { ...B, turn: 31, step: 1 })
  assert.equal(relayMessages(agent.session).length, 1)
})

test('A enabled then B disabled then A enabled shares history but only A creates summaries', async () => {
  const A = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const B = { provider: 'bailian', model: 'deepseek-v4-flash' }
  const harness = makeHarness({ models: [A] })
  const agent = makeAgent(harness)

  await admitRoute(harness, agent, { ...A, turn: 1, step: 1 })
  await completeConcludedToolStep(harness, agent, {
    turn: 1, step: 1, summary: 'A inspected the workspace', callId: 'a-1',
  })
  assert.equal(relayMessages(agent.session).length, 1)

  agent.options.provider = B.provider
  agent.options.model = B.model
  const beforeB = relayMessages(agent.session)
  await admitRoute(harness, agent, { ...B, turn: 2, step: 1 })
  assert.equal(relayMessages(agent.session).length, 1)
  assert.deepEqual(relayMessages(agent.session).map((message) => message.id), beforeB.map((message) => message.id))
  const disabledOutput = []
  const disabledChunks = [textStart(), textDelta('B reads A history'), textEnd('B reads A history'), finish()]
  for await (const chunk of harness.listeners.get('llm/stream')({ sessionId: agent.id }, () => streamOf(disabledChunks))) disabledOutput.push(chunk)
  assert.deepEqual(disabledOutput, disabledChunks)
  assert.equal(relayMessages(agent.session).length, 1)

  agent.options.provider = A.provider
  agent.options.model = A.model
  const beforeSecondA = relayMessages(agent.session)
  await admitRoute(harness, agent, { ...A, turn: 3, step: 1 })
  assert.deepEqual(relayMessages(agent.session).map((message) => message.id), beforeSecondA.map((message) => message.id))
  await completeConcludedToolStep(harness, agent, {
    turn: 3, step: 1, summary: 'A warmed the route after switching back', callId: 'a-warmup',
  })
  assert.equal(relayMessages(agent.session).length, 1)
  await admitRoute(harness, agent, { ...A, turn: 3, step: 2 })
  await completeConcludedToolStep(harness, agent, {
    turn: 3, step: 2, summary: 'A completed the next workspace action', callId: 'a-2',
  })
  assert.equal(relayMessages(agent.session).length, 2)
})

test('disabling and re-enabling A pauses new summaries without hiding old ones', async () => {
  const A = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [A] })
  const agent = makeAgent(harness)

  await admitRoute(harness, agent, { ...A, turn: 1, step: 1 })
  await completeConcludedToolStep(harness, agent, {
    turn: 1, step: 1, summary: 'A recorded the first action', callId: 'toggle-1',
  })
  const firstHistory = relayMessages(agent.session)
  assert.equal(firstHistory.length, 1)

  harness.updateSettings({ models: [] })
  const disabled = await admitRoute(harness, agent, { ...A, turn: 2, step: 1 })
  assert.equal(disabled.decision.kind, 'enter')
  assert.deepEqual(relayMessages(agent.session).map((message) => message.id), firstHistory.map((message) => message.id))
  const disabledOutput = []
  const disabledChunks = [textStart(), textDelta('the disabled interval creates no summary'), textEnd('the disabled interval creates no summary'), finish()]
  for await (const chunk of harness.listeners.get('llm/stream')({ sessionId: agent.id }, () => streamOf(disabledChunks))) disabledOutput.push(chunk)
  assert.deepEqual(disabledOutput, disabledChunks)
  assert.equal(relayMessages(agent.session).length, 1)

  harness.updateSettings({ models: [A] })
  await admitRoute(harness, agent, { ...A, turn: 3, step: 1 })
  assert.equal(relayMessages(agent.session).length, 1)
  await completeConcludedToolStep(harness, agent, {
    turn: 3, step: 1, summary: 'A resumed summary generation', callId: 'toggle-2',
  })
  assert.equal(relayMessages(agent.session).length, 2)
})

test('a successful tool step on an unselected route can warm later selection', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [] })
  const agent = makeAgent(harness)

  const disabled = await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  assert.equal(disabled.prompt, '')
  const disabledTool = await completeConcludedToolStep(harness, agent, {
    turn: 1, step: 1, summary: 'the unselected route still used a tool', callId: 'unselected-tool',
  })
  assert.deepEqual(disabledTool.output, disabledTool.chunks)
  assert.equal(relayMessages(agent.session).length, 0)

  harness.updateSettings({ models: [route] })
  const reenabled = await admitRoute(harness, agent, { ...route, turn: 2, step: 1 })
  assertProtocolPrompt(reenabled.prompt)
  await completeConcludedToolStep(harness, agent, {
    turn: 2, step: 1, summary: 'the re-enabled route reused the prior tool warm-up', callId: 'reenabled-active',
  })
  assert.equal(relayMessages(agent.session).length, 1)
})

test('A enabled B disabled C enabled D disabled exposes complete history to every route', async () => {
  const A = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const B = { provider: 'bailian', model: 'deepseek-v4-flash' }
  const C = { provider: 'cotton-codex', model: 'gpt-5.6-mini' }
  const D = { provider: 'openai', model: 'gpt-4.1-mini' }
  const harness = makeHarness({ models: [A, C] })
  const agent = makeAgent(harness)

  await admitRoute(harness, agent, { ...A, turn: 1, step: 1 })
  await completeConcludedToolStep(harness, agent, {
    turn: 1, step: 1, summary: 'A created the first history entry', callId: 'abcd-a',
  })
  const historyAfterA = relayMessages(agent.session)
  assert.equal(historyAfterA.length, 1)

  agent.options.provider = B.provider
  agent.options.model = B.model
  await admitRoute(harness, agent, { ...B, turn: 2, step: 1 })
  assert.deepEqual(relayMessages(agent.session).map((message) => message.id), historyAfterA.map((message) => message.id))

  agent.options.provider = C.provider
  agent.options.model = C.model
  await admitRoute(harness, agent, { ...C, turn: 3, step: 1 })
  assert.deepEqual(relayMessages(agent.session).map((message) => message.id), historyAfterA.map((message) => message.id))
  await completeConcludedToolStep(harness, agent, {
    turn: 3, step: 1, summary: 'C warmed the route after switching', callId: 'abcd-c-warmup',
  })
  const historyAfterCWarmup = relayMessages(agent.session)
  assert.equal(historyAfterCWarmup.length, 1)
  await admitRoute(harness, agent, { ...C, turn: 3, step: 2 })
  assert.deepEqual(relayMessages(agent.session).map((message) => message.id), historyAfterCWarmup.map((message) => message.id))
  await completeConcludedToolStep(harness, agent, {
    turn: 3, step: 2, summary: 'C added the second history entry', callId: 'abcd-c',
  })
  const historyAfterC = relayMessages(agent.session)
  assert.equal(historyAfterC.length, 2)

  agent.options.provider = D.provider
  agent.options.model = D.model
  await admitRoute(harness, agent, { ...D, turn: 4, step: 1 })
  assert.deepEqual(relayMessages(agent.session).map((message) => message.id), historyAfterC.map((message) => message.id))
  const disabledOutput = []
  const disabledChunks = [textStart(), textDelta('D reads both prior summaries'), textEnd('D reads both prior summaries'), finish()]
  for await (const chunk of harness.listeners.get('llm/stream')({ sessionId: agent.id }, () => streamOf(disabledChunks))) disabledOutput.push(chunk)
  assert.deepEqual(disabledOutput, disabledChunks)
  assert.equal(relayMessages(agent.session).length, 2)
})

test('a B-only initial session creates no summary, then switching to A starts fresh history', async () => {
  const A = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const B = { provider: 'bailian', model: 'deepseek-v4-flash' }
  const harness = makeHarness({ models: [A] })
  const agent = makeAgent(harness)
  agent.options.provider = B.provider
  agent.options.model = B.model

  await admitRoute(harness, agent, { ...B, turn: 1, step: 1 })
  const disabledOutput = []
  const disabledChunks = [textStart(), textDelta('B has no summary history yet'), textEnd('B has no summary history yet'), finish()]
  for await (const chunk of harness.listeners.get('llm/stream')({ sessionId: agent.id }, () => streamOf(disabledChunks))) disabledOutput.push(chunk)
  assert.deepEqual(disabledOutput, disabledChunks)
  assert.equal(relayMessages(agent.session).length, 0)

  agent.options.provider = A.provider
  agent.options.model = A.model
  await admitRoute(harness, agent, { ...A, turn: 2, step: 1 })
  assert.equal(relayMessages(agent.session).length, 0)
  const warmupChunks = [textStart(), textDelta('A warms after the route switch'), textEnd('A warms after the route switch'), finish()]
  const warmupOutput = []
  for await (const chunk of harness.listeners.get('llm/stream')(mainStreamOptions(agent), () => streamOf(warmupChunks))) warmupOutput.push(chunk)
  assert.deepEqual(warmupOutput, warmupChunks)
  await completeConcludedToolStep(harness, agent, {
    turn: 2, step: 1, summary: 'A completed the warm-up tool action', callId: 'switch-a-warmup',
  })
  assert.equal(relayMessages(agent.session).length, 0)
  await admitRoute(harness, agent, { ...A, turn: 2, step: 2 })
  await completeConcludedToolStep(harness, agent, {
    turn: 2, step: 2, summary: 'A created the first summary after switching', callId: 'switch-a',
  })
  assert.equal(relayMessages(agent.session).length, 1)
  assert.match(relayMessages(agent.session)[0].content[0].text, /A created the first summary after switching/)
})

test('a step admitted while enabled keeps its continuation after a later route switch', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const stream = harness.listeners.get('llm/stream')
  await admitRoute(harness, agent, {
    provider: 'cotton-codex', model: 'gpt-5.6-luna', turn: 21, step: 1,
  })
  harness.updateSettings({ models: [] })
  const reasoning = [
    { type: 'reasoning-delta', index: 0, text: 'I was preparing an action.' },
    finish(),
  ]
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(reasoning))) result.push(chunk)
  appendAssistant(agent, 21, 1, [{ type: 'reasoning', text: reasoning[0].text }])
  await flushMicrotasks()
  assert.deepEqual(result, reasoning)
  assert.equal(harness.steered.length, 1)
})

test('an unmarked session-title stream cannot consume an active agent-step buffer', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const stream = harness.listeners.get('llm/stream')
  const mainSignal = new AbortController().signal
  await admitRoute(harness, agent, {
    provider: 'cotton-codex', model: 'gpt-5.6-luna', turn: 1, step: 1, signal: mainSignal,
  })

  const mainPaused = deferred()
  const resumeMain = deferred()
  const mainChunks = [
    { type: 'reasoning-delta', index: 0, text: 'I have an answer.' },
    textStart(0),
    textDelta('The main answer must stay on the main stream.', 0),
    textEnd('The main answer must stay on the main stream.', 0),
    finish(),
  ]
  const mainSource = (async function* () {
    yield mainChunks[0]
    yield mainChunks[1]
    yield mainChunks[2]
    mainPaused.resolve()
    await resumeMain.promise
    yield mainChunks[3]
    yield mainChunks[4]
  })()
  const mainOutputPromise = collectStream(stream(mainStreamOptions(agent, mainSignal), () => mainSource))
  await mainPaused.promise

  const titleChunks = [
    textStart(1),
    textDelta('Concise session title', 1),
    textEnd('Concise session title', 1),
    finish(),
  ]
  const titleOutput = await collectStream(stream({
    sessionId: agent.id,
    purpose: 'session-title',
    signal: new AbortController().signal,
  }, () => streamOf(titleChunks)))
  resumeMain.resolve()
  const mainOutput = await mainOutputPromise

  assert.deepEqual(titleOutput, titleChunks)
  assert.deepEqual(mainOutput, mainChunks)
  assert.equal(harness.steered.length, 0)
})

test('an unpurposed same-session stream with a different or missing signal cannot affect an admitted step', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const stream = harness.listeners.get('llm/stream')
  const mainSignal = new AbortController().signal
  await admitRoute(harness, agent, {
    provider: 'cotton-codex', model: 'gpt-5.6-luna', turn: 1, step: 1, signal: mainSignal,
  })

  const foreignChunks = [
    { type: 'reasoning-delta', index: 0, text: 'This belongs to a different same-session call.' },
    finish(),
  ]
  const foreignOptions = [
    { sessionId: agent.id, signal: new AbortController().signal },
    { sessionId: agent.id },
  ]
  for (const options of foreignOptions) {
    const output = await collectStream(stream(options, () => streamOf(foreignChunks)))
    assert.deepEqual(output, foreignChunks)
  }
  await flushMicrotasks()

  assert.equal(harness.steered.length, 0)
})

test('a reasoning-only first step steers a bounded internal continuation', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  const reasoning = [
    { type: 'reasoning-delta', index: 0, text: 'I need to inspect the workspace first.' },
    finish(),
  ]

  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const first = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(reasoning))) first.push(chunk)

  assert.deepEqual(harness.steered, [], 'an uncommitted stream cannot steer')
  appendAssistant(agent, 1, 1, [{ type: 'reasoning', text: reasoning[0].text }])
  await flushMicrotasks()
  assert.deepEqual(first, reasoning)
  assert.equal(harness.injected.length, 0)
  assert.equal(harness.steered.length, 1)
  const continuation = harness.steered[0]
  assert.equal(continuation.role, 'user')
  // A producer-declared kind, never 'user' — a user-sourced message would clear
  // dsh-repeat-tool-reminder's repeat chain; see the note on `relay.source.kind`
  // later in this file.
  assert.equal(continuation.source.kind, 'reasoning-summary')
  assert.equal(continuation.source.form, 'notice')
  assert.ok(continuation.content[0].text.trim().length > 0)
  assert.match(continuation.content[0].text, /^\[Continue after reasoning-only response\]\n/)
  assert.match(continuation.content[0].text, /reasoned without calling a tool or answering the user/)
  assert.match(continuation.content[0].text, /Act now: either call the appropriate tool or provide the complete user-facing answer\./)
  assert.doesNotMatch(continuation.content[0].text, /Reasoning summary continuation|Normalized summary from the previous response/)

  const preStep2 = harness.listeners.get('agent/pre-step')
  const decision = await preStep2({ agent, turn: 1, step: 2 }, async () => ({
    kind: 'enter',
    messages: agent.takeInbox(),
  }))
  assert.strictEqual(decision.messages[0], continuation)

  // A provider that repeatedly emits reasoning alone must not create an
  // unbounded loop. Each new step receives at most one further continuation.
  for (let step = 2; step <= 5; step++) {
    const result = []
    for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(reasoning))) result.push(chunk)
    appendAssistant(agent, 1, step, [{ type: 'reasoning', text: reasoning[0].text }])
    await flushMicrotasks()
    if (step < 4) assert.equal(harness.steered.length, step)
    else assert.equal(harness.steered.length, 3)
    if (step < 5) {
      await preStep2({ agent, turn: 1, step: step + 1 }, async () => ({
        kind: 'enter',
        messages: agent.takeInbox(),
      }))
    }
  }
  assert.equal(harness.steered.length, 3)
})

test('an admitted enabled tool step publishes its relay after settings are disabled', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  await admitRoute(harness, agent, {
    provider: 'cotton-codex', model: 'gpt-5.6-luna', turn: 22, step: 1,
  })
  harness.updateSettings({ models: [] })
  await completeConcludedToolStep(harness, agent, {
    turn: 22, step: 1, summary: 'completed the admitted tool action', callId: 'call-route-switch',
  })

  assert.equal(relayEvents(agent.session).length, 1)
  assert.deepEqual(relayEvents(agent.session)[0].data.source, {
    kind: 'reasoning-summary', form: 'relay',
  })
})

test('a steered continuation remains durable and visible after the next step', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  for await (const _chunk of stream(mainStreamOptions(agent), () => streamOf([
    { type: 'reasoning-delta', index: 0, text: 'I need one more action.' },
    finish(),
  ]))) {}

  appendAssistant(agent, 1, 1, [{ type: 'reasoning', text: 'still working' }])
  await flushMicrotasks()
  const continuation = harness.steered.at(-1)
  assert.ok(continuation)
  const decision = await preStep({ agent, turn: 1, step: 2, messages: agent.takeInbox() }, async () => ({
    kind: 'enter',
    messages: [continuation],
  }))
  assert.strictEqual(decision.messages[0], continuation)
  agent.session.append('user/message', continuation, { surfaceOp: 'append' })

  // Both the current request and every later route retain the continuation;
  // no agent/request hook removes or masks this durable context.
  assert.equal(agent.session.deriveMessages().some((message) => message.id === continuation.id), true)
  agent.options.provider = 'bailian'
  agent.options.model = 'deepseek-v4-flash'
  await preStep({ agent, turn: 1, step: 3, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(agent.session.deriveMessages().some((message) => message.id === continuation.id), true)
  assert.equal(agent.session.events.some((event) => event.surfaceOp?.op === 'replace'), false)
})

test('a disabled next step keeps an existing continuation but creates no new plugin output', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  for await (const _chunk of stream(mainStreamOptions(agent), () => streamOf([
    { type: 'reasoning-delta', index: 0, text: 'I must inspect before answering.' },
    finish(),
  ]))) {}
  appendAssistant(agent, 1, 1, [{ type: 'reasoning', text: 'still working' }])
  await flushMicrotasks()
  const continuation = harness.steered.at(-1)
  assert.ok(continuation)

  harness.updateSettings({ models: [] })
  const decision = await preStep({ agent, turn: 1, step: 2, messages: agent.takeInbox() }, async () => ({
    kind: 'enter',
    messages: [continuation],
  }))
  assert.deepEqual(decision.messages, [continuation])

  const chunks = [textStart(), textDelta('ordinary disabled-route output'), textEnd('ordinary disabled-route output'), finish()]
  const output = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) output.push(chunk)
  assert.deepEqual(output, chunks)
  assert.equal(harness.steered.length, 1)
  assert.equal(harness.injected.length, 0)
})

test('a committed reasoning-only message steers once outside the append boundary', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  // The accepted message alone is authoritative, even without a stream wrapper.
  appendAssistant(agent, 1, 1, [{ type: 'reasoning', text: 'I am still planning the first action.' }])
  assert.equal(harness.steered.length, 0)
  await flushMicrotasks()

  assert.equal(harness.steered.length, 1)
  assert.ok(harness.steered[0].content[0].text.trim().length > 0)
  assert.match(harness.steered[0].content[0].text, /Do not stop after reasoning alone/)
})

test('a pending durable continuation survives the step-close boundary race', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const turnStopping = harness.listeners.get('agent/turn-stopping')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  appendAssistant(agent, 1, 1, [{ type: 'reasoning', text: 'The close boundary raced the microtask.' }])

  // If the session event's microtask has not run yet, the turn-stopping hook
  // must still steer the next step outside the Session.append boundary.
  agent.session.append('step/end', { turn: 1, step: 1 })
  turnStopping({ agent, turn: 1 })
  await flushMicrotasks()

  assert.equal(harness.steered.length, 1)
  assert.ok(harness.steered[0].content[0].text.trim().length > 0)
})

test('error and aborted tool attempts hide buffered prose without creating a relay', async () => {
  for (const kind of ['error', 'aborted']) {
    const harness = makeHarness({
      models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
    })
    const agent = makeAgent(harness, `failed-${kind}`)
    const preStep = harness.listeners.get('agent/pre-step')
    const stream = harness.listeners.get('llm/stream')
    await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
    const result = []
    for await (const chunk of stream(mainStreamOptions(agent), () => streamOf([
      textStart(0),
      textDelta('Internal parser and test mechanics must not appear after a failed tool attempt.', 0),
      textEnd('Internal parser and test mechanics must not appear after a failed tool attempt.', 0),
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 1, id: `failed-${kind}`, name: 'read_file', argumentsDelta: '{}' },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: `failed-${kind}`, name: 'read_file', arguments: '{}' } },
      finish(kind),
    ]))) result.push(chunk)

    assert.equal(textFrom(result), '')
    assert.equal(result.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'text'), false)
    assert.equal(result.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'text'), false)
    assert.equal(result.some((chunk) => chunk.type === 'tool-call-delta'), true)
    assert.equal(result.at(-1).reason.kind, kind)
    assert.equal(harness.injected.length, 0)
    assert.equal(relayEvents(agent.session).length, 0)
  }
})

test('a thrown tool-stream failure hides buffered prose without creating a relay', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness, 'thrown-tool-error')
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const result = []
  const source = (async function* () {
    yield textStart(0)
    yield textDelta('Internal stream ownership diagnostics must remain hidden after failure.', 0)
    yield textEnd('Internal stream ownership diagnostics must remain hidden after failure.', 0)
    yield { type: 'block-start', index: 1, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 1, id: 'thrown-tool-error', name: 'read_file', argumentsDelta: '{}' }
    yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'thrown-tool-error', name: 'read_file', arguments: '{}' } }
    throw new Error('provider stream failed')
  })()

  await assert.rejects(async () => {
    for await (const chunk of stream(mainStreamOptions(agent), () => source)) result.push(chunk)
  }, /provider stream failed/)

  assert.equal(textFrom(result), '')
  assert.equal(result.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'text'), false)
  assert.equal(result.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'text'), false)
  assert.equal(result.some((chunk) => chunk.type === 'tool-call-delta'), true)
  assert.equal(harness.injected.length, 0)
  assert.equal(relayEvents(agent.session).length, 0)
})

test('max-token reasoning output remains terminal and does not seed another step', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf([
    { type: 'reasoning-delta', index: 0, text: 'The response reached its output limit.' },
    finish('max-tokens'),
  ]))) result.push(chunk)

  assert.equal(harness.injected.length, 0)
  assert.equal(result.at(-1).reason.kind, 'max-tokens')
})

test('a visible durable assistant answer is not mistaken for a reasoning-only response', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  appendAssistant(agent, 1, 1, [
    { type: 'reasoning', text: 'I have enough information now.' },
    { type: 'text', text: 'Here is the user-facing answer.' },
  ])
  await flushMicrotasks()

  assert.equal(harness.injected.length, 0)
  assert.equal(agent.session.deriveMessages().some((message) => message.role === 'assistant' && message.content.some((block) => block.type === 'text' && block.text === 'Here is the user-facing answer.')), true)
})

test('the summary filter lets upstream middleware complete after its terminal chunk', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route] })
  const agent = makeAgent(harness)
  await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  const stream = harness.listeners.get('llm/stream')
  let completed = false
  async function* upstream() {
    yield textDelta('done')
    yield finish()
    completed = true
  }
  assert.deepEqual(await collectStream(stream(mainStreamOptions(agent), upstream)), [textDelta('done'), finish()])
  assert.equal(completed, true)
})

test('ordinary assistant text remains visible after summary normalization', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf([
    textStart(),
    textDelta('<summary>prepared the response</summary>\\nVisible answer remains here.', 0),
    textEnd('<summary>prepared the response</summary>\\nVisible answer remains here.', 0),
    finish(),
  ]))) result.push(chunk)
  assert.match(textFrom(result), /Visible answer remains here/)
  assert.doesNotMatch(textFrom(result), /source="reasoning-summary"/)
})

test('reasoning block frames stay ordered for downstream merging', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness, 'reasoning-order')
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'inspect ' },
    { type: 'reasoning-delta', index: 0, text: 'the stream' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'inspect the stream' } },
    { type: 'block-start', index: 1, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 1, text: 'then verify output' },
    { type: 'block-end', index: 1, block: { type: 'reasoning', text: 'then verify output' } },
    { type: 'usage', usage: { inputTokens: 4, outputTokens: 6 } },
    finish(),
  ]
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) result.push(chunk)

  assert.deepEqual(result, chunks)
  assert.deepEqual(mergeReasoningBlocks(result), ['inspect the stream', 'then verify output'])
})

test('completed reasoning blocks are released before later chunks finish', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness, 'reasoning-immediate-release')
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  const gate = deferred()
  async function* source() {
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 0, text: 'release this block' }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'release this block' } }
    await gate.promise
    yield { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } }
    yield finish()
  }

  const iterator = stream(mainStreamOptions(agent), () => source())[Symbol.asyncIterator]()
  assert.deepEqual((await iterator.next()).value, { type: 'block-start', index: 0, blockType: 'reasoning' })
  assert.deepEqual((await iterator.next()).value, { type: 'reasoning-delta', index: 0, text: 'release this block' })
  assert.deepEqual((await iterator.next()).value, { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'release this block' } })

  gate.resolve()
  assert.deepEqual((await iterator.next()).value, { type: 'usage', usage: { inputTokens: 2, outputTokens: 3 } })
  assert.deepEqual((await iterator.next()).value, finish())
  assert.equal((await iterator.next()).done, true)
})

test('a reasoning block waits for its matching block-end before release', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness, 'reasoning-matching-end')
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  const gate = deferred()
  async function* source() {
    yield { type: 'block-start', index: 3, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 3, text: 'do not close early' }
    await gate.promise
    yield { type: 'block-end', index: 3, block: { type: 'reasoning', text: 'do not close early' } }
    yield finish()
  }

  const iterator = stream(mainStreamOptions(agent), () => source())[Symbol.asyncIterator]()
  const pending = iterator.next()
  const early = await Promise.race([
    pending.then(() => 'emitted'),
    new Promise((resolve) => setImmediate(() => resolve('waiting'))),
  ])
  assert.equal(early, 'waiting')

  gate.resolve()
  assert.deepEqual((await pending).value, { type: 'block-start', index: 3, blockType: 'reasoning' })
  assert.deepEqual((await iterator.next()).value, { type: 'reasoning-delta', index: 3, text: 'do not close early' })
  assert.deepEqual((await iterator.next()).value, { type: 'block-end', index: 3, block: { type: 'reasoning', text: 'do not close early' } })
  assert.deepEqual((await iterator.next()).value, finish())
})

test('a buffered text prefix prevents reasoning from being reordered', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness, 'reasoning-order-barrier')
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  const gate = deferred()
  const visible = 'answer before reasoning'
  async function* source() {
    yield textStart(0)
    yield textDelta(visible, 0)
    yield textEnd(visible, 0)
    yield { type: 'block-start', index: 1, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 1, text: 'must not overtake text' }
    yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: 'must not overtake text' } }
    await gate.promise
    yield finish()
  }

  const iterator = stream(mainStreamOptions(agent), () => source())[Symbol.asyncIterator]()
  const pending = iterator.next()
  const early = await Promise.race([
    pending.then(() => 'emitted'),
    new Promise((resolve) => setImmediate(() => resolve('waiting'))),
  ])
  assert.equal(early, 'waiting')

  gate.resolve()
  assert.deepEqual((await pending).value, textStart(0))
  assert.deepEqual((await iterator.next()).value, textDelta(visible, 0))
  assert.deepEqual((await iterator.next()).value, textEnd(visible, 0))
  assert.deepEqual((await iterator.next()).value, { type: 'block-start', index: 1, blockType: 'reasoning' })
  assert.deepEqual((await iterator.next()).value, { type: 'reasoning-delta', index: 1, text: 'must not overtake text' })
  assert.deepEqual((await iterator.next()).value, { type: 'block-end', index: 1, block: { type: 'reasoning', text: 'must not overtake text' } })
  assert.deepEqual((await iterator.next()).value, finish())
})

test('reasoning and tool frames preserve their interleaved order', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness, 'reasoning-tool-order')
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  const callId = 'ordered-tool-call'
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  const chunks = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'prepare the call' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'prepare the call' } },
    textStart(1),
    textDelta('<summary>prepared the call</summary>', 1),
    textEnd('<summary>prepared the call</summary>', 1),
    { type: 'block-start', index: 2, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 2, id: callId, name: 'read_file', argumentsDelta: '{}' },
    { type: 'block-end', index: 2, block: { type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' } },
    { type: 'usage', usage: { inputTokens: 5, outputTokens: 7 } },
    finish(),
  ]
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) result.push(chunk)

  assert.deepEqual(result.filter((chunk) => chunk.type !== 'text-delta' && !(chunk.type === 'block-start' && chunk.blockType === 'text') && !(chunk.type === 'block-end' && chunk.block.type === 'text')), [
    chunks[0], chunks[1], chunks[2], chunks[6], chunks[7], chunks[8], chunks[9], chunks[10],
  ])
  assert.equal(result.some((chunk) => chunk.type === 'text-delta'), false)
  assert.equal(result.findIndex((chunk) => chunk.type === 'reasoning-delta'), 1)
  assert.equal(result.findIndex((chunk) => chunk.type === 'tool-call-delta'), 4)
})

test('error and aborted finish preserve buffered non-text order while hiding text', async () => {
  for (const kind of ['error', 'aborted']) {
    const harness = makeHarness({
      models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
    })
    const agent = makeAgent(harness, `ordered-failure-${kind}`)
    const preStep = harness.listeners.get('agent/pre-step')
    const stream = harness.listeners.get('llm/stream')
    const callId = `ordered-failure-call-${kind}`
    await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

    const chunks = [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'explain before calling' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'explain before calling' } },
      textStart(1),
      textDelta('hidden provider prose', 1),
      textEnd('hidden provider prose', 1),
      { type: 'block-start', index: 2, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 2, id: callId, name: 'read_file', argumentsDelta: '{}' },
      { type: 'block-end', index: 2, block: { type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' } },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 7 } },
      finish(kind),
    ]
    const result = []
    for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) result.push(chunk)

    assert.equal(textFrom(result), '')
    assert.deepEqual(result.filter((chunk) => chunk.type !== 'finish' && !(chunk.type === 'block-start' && chunk.blockType === 'text') && !(chunk.type === 'block-end' && chunk.block.type === 'text')), [
      chunks[0], chunks[1], chunks[2], chunks[6], chunks[7], chunks[8], chunks[9],
    ])
    assert.equal(result.at(-1).reason.kind, kind)
  }
})

test('no-tool summary-looking text is preserved instead of being parsed', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 2 }, async () => ({ kind: 'enter', messages: [] }))

  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf([
    textStart(),
    textDelta('<summary>only hidden summary</summary>', 0),
    textEnd('<summary>only hidden summary</summary>', 0),
    finish(),
  ]))) result.push(chunk)

  const literal = '<summary>only hidden summary</summary>'
  assert.equal(textFrom(result), literal)
  assert.equal(result.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'text'), true)
  assert.equal(result.some((chunk) => chunk.type === 'text-delta' && chunk.text === literal), true)
  assert.equal(result.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'text' && chunk.block.text === literal), true)
})

test('selected tool steps remove the canonical tag and inject one relay only after durable tool result commit', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  const toolResult = harness.listeners.get('tools/result')
  const callId = 'call-1'
  const chunks = [
    textStart(0),
    textDelta('<summary>inspected the workspace</summary>\nNext, call the tool.', 0),
    textEnd('<summary>inspected the workspace</summary>\nNext, call the tool.', 0),
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name: 'read_file', argumentsDelta: '{"path":"x"}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'read_file', arguments: '{"path":"x"}' } },
    finish(),
  ]
  const initialDecision = await preStep({ agent, turn: 2, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  appendDecisionMessages(agent, initialDecision)
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) result.push(chunk)

  assert.equal(textFrom(result), '')
  assert.equal(result.some((chunk) => chunk.type === 'text-delta'), false)
  assert.equal(result.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'text'), false)
  assert.equal(result.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'text'), false)

  appendAssistant(agent, 2, 1, [
    { type: 'tool-call', id: callId, name: 'read_file', arguments: '{"path":"x"}' },
  ])
  toolResult({ agent, callId, parent: undefined }, { concludesTurn: undefined })
  assert.equal(harness.injected.length, 0)

  appendToolResult(agent, 2, 1, callId)
  assert.equal(harness.injected.length, 0)
  await flushMicrotasks()
  assert.equal(harness.injected.length, 1)
  const relay = harness.injected[0]
  assert.equal(relay.role, 'user')
  // `source.kind` must stay this producer's own term — never 'user': that is a
  // cross-plugin contract, not cosmetics. dsh-repeat-tool-reminder clears its
  // per-agent repeat chain on `agent/pre-step` when any inbox message satisfies
  // `message.source.kind === 'user'` (dsh-repeat-tool-reminder/lib/index.js:1592),
  // so a relay or notice claiming to be a user message would silently reset the
  // 3/5/8-repeat reminders for the rest of the session. DSH no longer has a
  // shared catch-all `plugin` kind — each producer declares its own term in its
  // own module — so this one word already names the producer. The `role: 'user'`
  // above is the LLM role and is unrelated: `createUserMessage` spreads the
  // caller's input and forces only `role`, so the source passed here survives
  // verbatim. See the notice assertion earlier in this file for the same invariant.
  assert.equal(relay.source.kind, 'reasoning-summary')
  assert.equal(relay.source.form, 'relay')
  // The relay carries only the tag content; the natural prose after the tag
  // is suppressed tool-step text and is never merged into the summary.
  assert.equal(relay.content[0].text, '[Action summary]\ninspected the workspace')
  assert.doesNotMatch(relay.content[0].text, /<summary|source=|turn=|step=|Reasoning summary history/)
  assert.equal(relayEvents(agent.session).length, 0)

  const decision = await preStep({ agent, turn: 2, step: 2 }, async () => ({
    kind: 'enter',
    messages: agent.takeInbox(),
  }))
  appendDecisionMessages(agent, decision)
  assert.equal(decision.messages.length, 1)
  assert.strictEqual(decision.messages[0], relay)
  assert.equal(relayEvents(agent.session).length, 1)
  assert.equal(agent.session.deriveMessages().filter(isProtocolMessage).length, 1)
})

test('untagged tool-step prose is hidden and reports missing instead of inferring', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  const toolResult = harness.listeners.get('tools/result')
  const callId = 'call-untagged'
  await preStep({ agent, turn: 8, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf([
    textStart(0),
    textDelta('Read src/index.ts, confirmed the parser location, and will update the nearest-pair regression.', 0),
    textEnd('Read src/index.ts, confirmed the parser location, and will update the nearest-pair regression.', 0),
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name: 'read_file', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' } },
    finish(),
  ]))) result.push(chunk)

  assert.equal(textFrom(result), '')
  assert.equal(result.some((chunk) => chunk.type === 'text-delta'), false)
  appendAssistant(agent, 8, 1, [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }])
  toolResult({ agent, callId, parent: undefined }, { concludesTurn: true })
  appendToolResult(agent, 8, 1, callId)
  await flushMicrotasks()

  const relay = relayMessages(agent.session)[0]
  // Untagged visible prose is never promoted to a summary: the relay is the
  // missing reminder, not the model's own words.
  assert.equal(
    relay.content[0].text,
    `[Action summary: missing]\n${MISSING_TEXT}`,
  )
  assert.doesNotMatch(relay.content[0].text, /source=|turn=|step=|Reasoning summary history/)
  // The reminder states both discard rules the model must act on: reasoning
  // content is unread, and visible text outside the tag is discarded.
  assert.match(relay.content[0].text, /reasoning\/thinking content is never read/)
  assert.match(relay.content[0].text, /text outside the tag is discarded/)
  // The only literal tag permitted is the intentional <summary>...</summary>
  // template embedded in MISSING_TEXT; the model's own prose and tags are gone.
  const templateTags = (MISSING_TEXT.match(/<summary/g) ?? []).length
  assert.equal((relay.content[0].text.match(/<summary/g) ?? []).length, templateTags)
})

test('consecutive tool-only steps add no messages and keep the route warm', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route] })
  const agent = makeAgent(harness)
  const stream = harness.listeners.get('llm/stream')
  const steps = [
    toolFrames('a'),
    [...toolFrames('b'), ...toolFrames('c', 1)],
    [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: '' } },
      textStart(1), textDelta('  ', 1), textEnd('  ', 1), ...toolFrames('d', 2),
    ],
  ]
  for (const [i, frames] of steps.entries()) {
    const step = i + 1
    await admitRoute(harness, agent, { ...route, turn: 1, step })
    const chunks = [...frames, finish('tool-calls')]
    const output = await collectStream(stream(mainStreamOptions(agent), () => streamOf(chunks)))
    const calls = frames.filter((c) => c.type === 'block-end' && c.block.type === 'tool-call').map((c) => c.block)
    assert.deepEqual(output, chunks.filter((c) => c.type !== 'text-delta' && c.blockType !== 'text' && c.block?.type !== 'text'))
    appendAssistant(agent, 1, step, calls)
    for (const { id } of calls) {
      harness.listeners.get('tools/result')({ agent, callId: id }, { concludesTurn: step === steps.length })
      appendToolResult(agent, 1, step, id)
    }
    harness.emitSessionEvent(agent.session, { type: 'step/end', data: { turn: 1, step } })
    await flushMicrotasks()
  }
  const pluginMessages = agent.session.deriveMessages().filter(m => m.source?.kind === 'reasoning-summary')
  assert.equal(pluginMessages.filter(isProtocolMessage).length, 1)
  assert.deepEqual(harness.injected, [])
  assert.deepEqual(harness.steered, [])
  assert.deepEqual(pluginMessages.filter(m => !isProtocolMessage(m)), [])

  await admitRoute(harness, agent, { ...route, turn: 2, step: 1 })
  await completeConcludedToolStep(harness, agent, { turn: 2, step: 1, summary: 'new plan', callId: 'e' })
  assert.deepEqual(relayMessages(agent.session).map(m => m.content[0].text), ['[Action summary]\nnew plan'])
})

test('partial and missing tool summaries retain only compact degraded-status headers', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness, 'degraded-summary-headers')
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  const toolResult = harness.listeners.get('tools/result')

  const cases = [
    {
      step: 1,
      callId: 'partial-summary',
      text: '<summary>the model was still collecting evidence',
      expected: `[Action summary: partial]\nthe model was still collecting evidence\n\n${PARTIAL_TEXT}`,
    },
    {
      step: 2,
      callId: 'missing-summary',
      reasoning: 'choose a file',
      expected: `[Action summary: missing]\n${MISSING_TEXT}`,
    },
  ]

  for (const entry of cases) {
    await preStep({ agent, turn: 12, step: entry.step }, async () => ({ kind: 'enter', messages: [] }))
    const chunks = [
      ...(entry.reasoning ? [
        { type: 'block-start', index: 0, blockType: 'reasoning' },
        { type: 'block-end', index: 0, block: { type: 'reasoning', text: entry.reasoning } },
      ] : [textStart(), textDelta(entry.text), textEnd(entry.text)]),
      ...toolFrames(entry.callId, 1),
      finish(),
    ]
    const output = await collectStream(stream(mainStreamOptions(agent), () => streamOf(chunks)))
    assert.equal(textFrom(output), '')
    appendAssistant(agent, 12, entry.step, [{ type: 'tool-call', id: entry.callId, name: 'read_file', arguments: '{}' }])
    toolResult({ agent, callId: entry.callId, parent: undefined }, { concludesTurn: true })
    appendToolResult(agent, 12, entry.step, entry.callId)
    await flushMicrotasks()
  }

  const relays = relayMessages(agent.session)
  assert.deepEqual(relays.map((relay) => relay.content[0].text), cases.map((entry) => entry.expected))
  for (const relay of relays) {
    const text = relay.content[0].text
    // Degraded relays stay compact: no provenance metadata and no copy of any
    // model-supplied tag or content. The only literal tag permitted is the
    // intentional <summary>...</summary> template embedded in MISSING_TEXT.
    assert.doesNotMatch(text, /source=|turn=|step=|Reasoning summary history/)
    const templateTags = (MISSING_TEXT.match(/<summary/g) ?? []).length
    assert.equal((text.match(/<summary/g) ?? []).length, text.includes(MISSING_TEXT) ? templateTags : 0)
  }
})

test('a late summary and all tool-step prose are hidden without reordering provider blocks', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 5, step: 2 }, async () => ({ kind: 'enter', messages: [] }))
  const chunks = [
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'call-late', name: 'read_file', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call-late', name: 'read_file', arguments: '{}' } },
    textStart(0),
    textDelta('<summary>discovered the required file</summary> after the tool', 0),
    textEnd('<summary>discovered the required file</summary> after the tool', 0),
    finish(),
  ]
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) result.push(chunk)
  const firstText = result.findIndex((chunk) => chunk.type === 'text-delta')
  const firstTool = result.findIndex((chunk) => chunk.type === 'tool-call-delta')
  assert.ok(firstTool >= 0)
  assert.equal(firstText, -1)
  assert.equal(textFrom(result), '')
  assert.equal(result.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'text'), false)
  assert.equal(result.some((chunk) => chunk.type === 'block-end' && chunk.block.type === 'text'), false)
})

test('block-end-only tool-step text streams are hidden after removing the first summary', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 6, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf([
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'call-end-only', name: 'read_file', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call-end-only', name: 'read_file', arguments: '{}' } },
    textEnd('<summary>read the file metadata</summary> then call the tool', 0),
    finish(),
  ]))) result.push(chunk)
  const textEndChunk = result.find((chunk) => chunk.type === 'block-end' && chunk.block.type === 'text')
  assert.equal(textEndChunk, undefined)
  assert.equal(textFrom(result), '')
  assert.equal(result.some((chunk) => chunk.type === 'block-start' && chunk.blockType === 'text'), false)
})

test('final output preserves literal summary markup without parsing or relaying it', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 3, step: 3 }, async () => ({ kind: 'enter', messages: [] }))
  const finalText = '<summary>final response was prepared</summary>\nHere is the final answer.'
  const result = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf([
    textStart(),
    textDelta(finalText, 0),
    textEnd(finalText, 0),
    finish(),
  ]))) result.push(chunk)

  assert.equal(textFrom(result), finalText)
  assert.equal(harness.injected.length, 0)
  assert.equal(relayEvents(agent.session).length, 0)

  appendAssistant(agent, 3, 3, [{ type: 'text', text: finalText }])
  assert.equal(agent.session.events.some((event) => event.type === 'assistant/message' && event.data.message.content.length === 0), false)
  assert.equal(agent.session.deriveMessages().some((message) => message.role === 'assistant' && message.content[0]?.text === finalText), true)
})

test('durable final text containing literal summary markup does not trigger continuation', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  await preStep({ agent, turn: 3, step: 4 }, async () => ({ kind: 'enter', messages: [] }))
  const finalText = '<summary>literal documentation example</summary>'
  appendAssistant(agent, 3, 4, [
    { type: 'reasoning', text: 'The answer is ready.' },
    { type: 'text', text: finalText },
  ])
  await flushMicrotasks()

  assert.equal(harness.injected.length, 0)
  assert.equal(harness.steered.length, 0)
  assert.equal(agent.session.deriveMessages().some((message) => message.role === 'assistant' && message.content.some((block) => block.type === 'text' && block.text === finalText)), true)
})

test('a concluded tool turn persists a final relay for every later route', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  await admitRoute(harness, agent, {
    provider: 'cotton-codex', model: 'gpt-5.6-luna', turn: 7, step: 1,
  })
  await completeConcludedToolStep(harness, agent, {
    turn: 7, step: 1, summary: 'the tool completed the requested operation', callId: 'call-concluded',
  })

  const relays = relayEvents(agent.session)
  assert.equal(relays.length, 1)
  assert.equal(agent.session.events.some((event) => event.type === 'assistant/message'
    && event.data.message.content.length === 0), false)
  assert.equal(agent.session.deriveMessages().some((message) => message.source?.form === 'relay'), true)

  harness.updateSettings({ models: [] })
  agent.options.provider = 'bailian'
  agent.options.model = 'deepseek-v4-flash'
  const preStep = harness.listeners.get('agent/pre-step')
  await preStep({ agent, turn: 8, step: 1, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(agent.session.deriveMessages().some((message) => message.id === relays[0].data.id), true)
  assert.equal(agent.session.deriveMessages().some((message) => message.source?.form === 'relay'), true)
})

test('a terminal relay survives step/end winning the durable-result microtask race', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  await admitRoute(harness, agent, {
    provider: 'cotton-codex', model: 'gpt-5.6-luna', turn: 40, step: 1,
  })
  const stream = harness.listeners.get('llm/stream')
  const toolResult = harness.listeners.get('tools/result')
  const callId = 'race-concluded'
  for await (const _chunk of stream(mainStreamOptions(agent), () => streamOf([
    textStart(),
    textDelta('<summary>preserved the result before the step closed</summary>', 0),
    textEnd('<summary>preserved the result before the step closed</summary>', 0),
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name: 'read_file', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' } },
    finish(),
  ]))) {}
  appendAssistant(agent, 40, 1, [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }])
  toolResult({ agent, callId, parent: undefined }, { concludesTurn: true })
  appendToolResult(agent, 40, 1, callId)
  agent.session.append('step/end', { turn: 40, step: 1 })
  await flushMicrotasks()

  assert.equal(relayEvents(agent.session).length, 1)
  assert.equal(relayMessages(agent.session).length, 1)
})

test('duplicate durable tool results cannot release a second relay', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  const toolResult = harness.listeners.get('tools/result')
  const callId = 'call-once'
  await preStep({ agent, turn: 8, step: 1 }, async () => ({ kind: 'enter', messages: [] }))
  for await (const _chunk of stream(mainStreamOptions(agent), () => streamOf([
    textStart(),
    textDelta('<summary>recorded one tool result</summary>', 0),
    textEnd('<summary>recorded one tool result</summary>', 0),
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name: 'read_file', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' } },
    finish(),
  ]))) {}
  appendAssistant(agent, 8, 1, [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{}' }])
  toolResult({ agent, callId, parent: undefined }, { concludesTurn: undefined })
  appendToolResult(agent, 8, 1, callId)
  appendToolResult(agent, 8, 1, callId, 'duplicate event')
  await flushMicrotasks()
  assert.equal(harness.injected.length, 1)
  assert.equal(relayEvents(agent.session).length, 0)
})

// ---------------------------------------------------------------------------
// Cross-plugin contract: dsh-repeat-tool-reminder's repeat chain
//
// The guard clears its per-agent chain when the batch handed to `agent/pre-step`
// contains any message with `source.kind === 'user'`
// (dsh-repeat-tool-reminder/lib/index.js:1592). Everything this plugin puts in
// that batch must therefore carry a producer kind of its own — `'reasoning-summary'`,
// never `'user'` — or it would silently reset the 3/5/8-repeat reminders for the
// rest of the session.
//
// These tests run the REAL guard, not a transcription of its rule. It needs only
// `ctx.on` and its config (dsh-repeat-tool-reminder/lib/index.js:1532-1592), so
// a two-line ctx is enough to install it next to this plugin.
// ---------------------------------------------------------------------------

// Fill the guard's defaults through its own schema rather than transcribing its
// fields: DSH 0.3.0 added `restartCountAfter`, and a hand-kept fixture silently
// lags every future field — the failure then looks like a broken guard.
const REMINDER_CONFIG = RepeatReminderConfig['~standard'].validate({ thresholds: [3, 5, 8] }).value

/** Install the real guard over a minimal `ctx.on` capture; returns its handlers. */
function installRepeatToolReminder(config = REMINDER_CONFIG) {
  const handlers = new Map()
  applyRepeatToolReminder({
    on: (event, listener) => {
      handlers.set(event, listener)
      return () => {}
    },
  }, config)
  return handlers
}

/**
 * One `tools/post-execute` pass. The host dispatches this waterfall with the
 * default `() => Promise.resolve({ kind: 'accept' })`, handing the normalized
 * result object as the second argument. DSH 0.3.0's guard reads
 * `result.isError`, so the stub must carry that field (undefined used to hit a
 * TypeError inside the real guard instead of exercising the chain).
 */
async function attemptTool(handlers, agent, name, args, result = { isError: false }) {
  const decision = await handlers.get('tools/post-execute')(
    { agent, name, arguments: args },
    result,
    async () => ({ kind: 'accept' }),
  )
  return decision.additionalContexts ?? []
}

// Hand the guard the same claimed messages the loop passes to agent/pre-step.
async function claimIntoPreStep(handlers, agent) {
  const messages = agent.takeInbox()
  await handlers.get('agent/pre-step')(
    { agent, messages, turn: 1, step: 1, signal: undefined },
    async () => ({ kind: 'enter', messages }),
  )
  return messages
}

/** Drive one tool step whose summary is delivered into the next-step inbox. */
async function injectRelayThroughToolStep(harness, agent, turn, step) {
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  const toolResult = harness.listeners.get('tools/result')
  const callId = `call-${turn}-${step}`
  await preStep({ agent, turn, step }, async () => ({ kind: 'enter', messages: [] }))
  for await (const _chunk of stream(mainStreamOptions(agent), () => streamOf([
    textStart(),
    textDelta('<summary>inspected the workspace</summary>', 0),
    textEnd('<summary>inspected the workspace</summary>', 0),
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: callId, name: 'read_file', argumentsDelta: '{"path":"x"}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: callId, name: 'read_file', arguments: '{"path":"x"}' } },
    finish(),
  ]))) {}
  appendAssistant(agent, turn, step, [{ type: 'tool-call', id: callId, name: 'read_file', arguments: '{"path":"x"}' }])
  toolResult({ agent, callId, parent: undefined }, { concludesTurn: undefined })
  appendToolResult(agent, turn, step, callId)
  await flushMicrotasks()
}

test('the next-step relay keeps the repeat-tool reminder chain alive', async () => {
  const handlers = installRepeatToolReminder()
  const harness = makeHarness({ models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }] })
  const agent = makeAgent(harness)
  await admitRoute(harness, agent, { provider: 'cotton-codex', model: 'gpt-5.6-luna', turn: 2, step: 1 })
  await injectRelayThroughToolStep(harness, agent, 2, 1)
  assert.equal(harness.injected.length, 1, 'the relay must reach the inbox for this test to mean anything')

  // Two identical attempts leave the chain at 2: below the first threshold.
  assert.deepEqual(await attemptTool(handlers, agent, 'read_file', { path: 'x' }), [])
  assert.deepEqual(await attemptTool(handlers, agent, 'read_file', { path: 'x' }), [])

  // The next step claims the plugin's relay — this is the batch the guard scans.
  const claimed = await claimIntoPreStep(handlers, agent)
  const mine = claimed.filter((message) => message.source?.kind === 'reasoning-summary')
  assert.equal(mine.length, 1)
  assert.equal(mine[0].source.kind, 'reasoning-summary')
  assert.equal(claimed.some((message) => message.source?.kind === 'user'), false)

  // A third identical attempt is still the third in the run, so the guard fires.
  const contexts = await attemptTool(handlers, agent, 'read_file', { path: 'x' })
  assert.equal(contexts.length, 1)
  assert.match(contexts[0].content[0].text, /^You are repeating the exact same tool call/)
  // The guard's reminder carries the guard's own producer kind, which is what
  // keeps it distinguishable from this plugin's messages in the same batch.
  assert.equal(contexts[0].source.kind, 'repeat-tool-reminder')
})

test('control: a user-sourced message in that same batch does reset the chain', async () => {
  const handlers = installRepeatToolReminder()
  const harness = makeHarness({ models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }] })
  const agent = makeAgent(harness)

  assert.deepEqual(await attemptTool(handlers, agent, 'read_file', { path: 'x' }), [])
  assert.deepEqual(await attemptTool(handlers, agent, 'read_file', { path: 'x' }), [])

  // Same batch size as the test above, differing in exactly one respect: the
  // source kind. If this did not reset the chain, the test above would pass for
  // the wrong reason (the reset path never running at all).
  agent.inject(createUserMessage({
    content: [{ type: 'text', text: 'stop repeating that call' }],
    source: { kind: 'user' },
  }))
  const claimed = await claimIntoPreStep(handlers, agent)
  assert.equal(claimed.length, 1)
  assert.equal(claimed[0].source.kind, 'user')

  assert.deepEqual(await attemptTool(handlers, agent, 'read_file', { path: 'x' }), [])
})

test('two complete summaries without a tool call release the step and inject the plugin notice', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  const chunks = [
    textStart(0),
    textDelta('<summary>first planned action</summary>', 0),
    textEnd('<summary>first planned action</summary>', 0),
    textStart(1),
    textDelta('<summary>second planned action</summary>', 1),
    textEnd('<summary>second planned action</summary>', 1),
    finish(),
  ]
  const output = []
  async function* source() {
    yield* chunks.slice(0, -1)
    // An early release lets the user interrupt, but is not a verdict yet.
    assert.deepEqual(output, chunks.slice(0, -1))
    assert.deepEqual(harness.injected, [])
    yield chunks.at(-1)
  }
  for await (const chunk of stream(mainStreamOptions(agent), source)) output.push(chunk)
  assert.deepEqual(output, chunks)
  appendAssistant(agent, 1, 1, [{ type: 'text', text: textFrom(chunks) }])
  await flushMicrotasks()
  // The plugin's own notice is queued for the next step — never one of the
  // model's unexecuted summaries.
  assert.equal(harness.injected.length, 1)
  const notice = harness.injected[0]
  assert.equal(notice.source.kind, 'reasoning-summary')
  assert.equal(notice.source.form, 'notice')
  assert.match(notice.content[0].text, /^\[No tool call received\]\n/)
  assert.match(notice.content[0].text, /DSH executes tools only when the assistant emits structured DSH tool-call blocks\. Text that imitates a tool invocation is ordinary assistant text and is not executed\./)
  assert.doesNotMatch(notice.content[0].text, /first planned action|second planned action/)
  // A released non-tool step produces no action-summary relay.
  assert.equal(relayEvents(agent.session).length, 0)
  assert.equal(relayMessages(agent.session).length, 0)
  assert.equal(harness.steered.length, 0)
})

test('spin suppression keeps later steps transparent until a non-spin tool succeeds', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route] })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')

  await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  const spinChunks = [
    textStart(0),
    textDelta('<summary>first spin plan</summary>', 0),
    textEnd('<summary>first spin plan</summary>', 0),
    textStart(1),
    textDelta('<summary>second spin plan</summary>', 1),
    textEnd('<summary>second spin plan</summary>', 1),
    finish(),
  ]
  const spinOutput = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(spinChunks))) spinOutput.push(chunk)
  assert.deepEqual(spinOutput, spinChunks)
  harness.emitSessionEvent(agent.session, {
    type: 'assistant/message',
    time: Date.now(),
    data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'spin released' }] } },
  })
  harness.emitSessionEvent(agent.session, {
    type: 'step/end',
    time: Date.now(),
    data: { turn: 1, step: 1 },
  })
  await flushMicrotasks()
  assert.equal(harness.injected.length, 1)
  assert.match(harness.injected[0].content[0].text, /^\[No tool call received\]/)

  const notice = agent.takeInbox()
  const second = await admitRoute(harness, agent, {
    ...route, turn: 1, step: 2, messages: notice,
  })
  assert.equal(second.prompt, '')
  const secondChunks = [textStart(), textDelta('transparent after spin'), textEnd('transparent after spin'), finish()]
  const secondResult = await completeTransparentStep(harness, agent, {
    turn: 1, step: 2, chunks: secondChunks,
  })
  assert.deepEqual(secondResult.output, secondChunks)

  const third = await admitRoute(harness, agent, { ...route, turn: 1, step: 3 })
  assert.equal(third.prompt, '')
  const thirdChunks = [
    textStart(0),
    textDelta('<summary>still spinning without a tool</summary>', 0),
    textEnd('<summary>still spinning without a tool</summary>', 0),
    textStart(1),
    textDelta('<summary>still planning without a tool</summary>', 1),
    textEnd('<summary>still planning without a tool</summary>', 1),
    finish(),
  ]
  const thirdResult = await completeTransparentStep(harness, agent, {
    turn: 1, step: 3, chunks: thirdChunks,
  })
  assert.deepEqual(thirdResult.output, thirdChunks)

  const recovery = await admitRoute(harness, agent, { ...route, turn: 1, step: 4 })
  assert.equal(recovery.prompt, '')
  const recoveredTool = await completeConcludedToolStep(harness, agent, {
    turn: 1, step: 4, summary: 'a non-spin tool step clears suppression', callId: 'spin-recovery',
  })
  assert.deepEqual(recoveredTool.output, recoveredTool.chunks)
  assert.equal(relayMessages(agent.session).length, 0)

  const active = await admitRoute(harness, agent, { ...route, turn: 2, step: 1 })
  assert.equal(active.prompt, '')
})

test('a failed recovery tool step keeps spin suppression active', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route] })
  const agent = makeAgent(harness)
  const stream = harness.listeners.get('llm/stream')

  await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  const spinChunks = [
    textStart(0),
    textDelta('<summary>first failed plan</summary>', 0),
    textEnd('<summary>first failed plan</summary>', 0),
    textStart(1),
    textDelta('<summary>second failed plan</summary>', 1),
    textEnd('<summary>second failed plan</summary>', 1),
    finish(),
  ]
  for await (const _chunk of stream(mainStreamOptions(agent), () => streamOf(spinChunks))) {}
  harness.emitSessionEvent(agent.session, {
    type: 'assistant/message',
    time: Date.now(),
    data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'spin released' }] } },
  })
  harness.emitSessionEvent(agent.session, { type: 'step/end', time: Date.now(), data: { turn: 1, step: 1 } })
  await flushMicrotasks()
  agent.takeInbox()

  const failedRecovery = await admitRoute(harness, agent, { ...route, turn: 1, step: 2 })
  assert.equal(failedRecovery.prompt, '')
  emitRuntimeToolLifecycle(harness, agent, { turn: 1, step: 2, callId: 'failed-recovery', error: true })

  const stillSuppressed = await admitRoute(harness, agent, { ...route, turn: 1, step: 3 })
  assert.equal(stillSuppressed.prompt, '')

  await completeConcludedToolStep(harness, agent, {
    turn: 1, step: 3, summary: 'the later recovery tool completed', callId: 'successful-recovery',
  })
  const active = await admitRoute(harness, agent, { ...route, turn: 2, step: 1 })
  assert.equal(active.prompt, '')
})

test('a tool arriving after repeated summaries prevents a false notice and suppression', async () => {
  const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
  const harness = makeHarness({ models: [route] })
  const agent = makeAgent(harness)
  const stream = harness.listeners.get('llm/stream')
  await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
  const text = '<summary>first</summary><summary>second</summary>'
  const chunks = [textStart(), textDelta(text), textEnd(text), ...toolFrames('late', 1), finish('tool-calls')]
  const output = await collectStream(stream(mainStreamOptions(agent), () => streamOf(chunks)))
  assert.deepEqual(output.filter(c => c.index === 1), toolFrames('late', 1))
  emitRuntimeToolLifecycle(harness, agent, { turn: 1, step: 1, callId: 'late' })
  await flushMicrotasks()
  assert.deepEqual(harness.injected, [])
  await admitRoute(harness, agent, { ...route, turn: 1, step: 2 })
  await completeConcludedToolStep(harness, agent, { turn: 1, step: 2, summary: 'next action', callId: 'next' })
  assert.deepEqual(relayMessages(agent.session).map(m => m.content[0].text), ['[Action summary]\nnext action'])
})

test('failed and aborted attempts do not leave a premature spin notice', async () => {
  for (const kind of ['error', 'aborted']) {
    const route = { provider: 'cotton-codex', model: 'gpt-5.6-luna' }
    const harness = makeHarness({ models: [route] })
    const agent = makeAgent(harness)
    await admitRoute(harness, agent, { ...route, turn: 1, step: 1 })
    const text = '<summary>first</summary><summary>second</summary>'
    const chunks = [textStart(), textDelta(text), textEnd(text), finish(kind)]
    const stream = harness.listeners.get('llm/stream')
    assert.deepEqual(await collectStream(stream(mainStreamOptions(agent), () => streamOf(chunks))), chunks)
    assert.deepEqual(harness.injected, [])
  }
})

test('summaries beside a real tool call do not trigger the spin release', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  const chunks = [
    textStart(0),
    textDelta('<summary>first planned action</summary>', 0),
    textEnd('<summary>first planned action</summary>', 0),
    { type: 'block-start', index: 1, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 1, id: 'call_1', name: 'read_file', argumentsDelta: '{}' },
    { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{}' } },
    textStart(2),
    textDelta('<summary>second planned action</summary>', 2),
    textEnd('<summary>second planned action</summary>', 2),
    finish(),
  ]
  const output = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) output.push(chunk)

  // A real executed call keeps the step on the normal path: no spin release,
  // no notice, and the tool step's prose stays hidden.
  assert.equal(harness.injected.length, 0)
  assert.equal(harness.steered.length, 0)
  assert.equal(output.some((chunk) => chunk.type === 'text-delta'), false)
  assert.ok(output.some((chunk) => chunk.type === 'finish'))
})

test('a single summary without a tool call neither releases nor injects', async () => {
  const harness = makeHarness({
    models: [{ provider: 'cotton-codex', model: 'gpt-5.6-luna' }],
  })
  const agent = makeAgent(harness)
  const preStep = harness.listeners.get('agent/pre-step')
  const stream = harness.listeners.get('llm/stream')
  await preStep({ agent, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [] }))

  const chunks = [
    textStart(0),
    textDelta('<summary>only planned action</summary>', 0),
    textEnd('<summary>only planned action</summary>', 0),
    finish(),
  ]
  const output = []
  for await (const chunk of stream(mainStreamOptions(agent), () => streamOf(chunks))) output.push(chunk)

  assert.deepEqual(output, chunks)
  assert.equal(harness.injected.length, 0)
  assert.equal(harness.steered.length, 0)
  assert.equal(relayEvents(agent.session).length, 0)
})
