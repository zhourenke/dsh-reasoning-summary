// Optional integration check. Run with Node from a DSH Web session after building.
// The installed packages are read-only inputs. Only the disposable profile runs.
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { mock } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const cli = process.env.DSH_INSTALL_DIR
const profile = process.env.DSH_PROFILE_DIR
assert(cli && profile, 'Set DSH_INSTALL_DIR and DSH_PROFILE_DIR to the CLI and the profile containing dsh-pause')
const root = dirname(import.meta.dirname)
const load = createRequire(join(cli, 'package.json'))
const installed = join(profile, 'node_modules', 'dsh-pause')
const manifest = dir => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
const summary = manifest(root)
const pause = manifest(installed)
assert.equal(manifest(cli).name, '@deepseek-ai/dsh')
assert.equal(summary.name, '@zhourenke/dsh-reasoning-summary')
assert.equal(pause.name, 'dsh-pause')
const home = mkdtempSync(join(root, '.tmp-pause-'))
const name = 'pause-check'
const dir = join(home, 'profiles', name)
process.env.DSH_HOME = home
process.env.DSH_PROFILE = name
process.env.DSH_PROFILE_DIR = dir
process.env.DSH_TELEMETRY_DISABLED = '1'

function stage(source, pkg, files) {
  const target = join(dir, 'node_modules', pkg.name)
  for (const file of ['package.json', 'cordis.patch.yml', 'lib/index.js', 'lib/client.js', ...files]) {
    mkdirSync(dirname(join(target, file)), { recursive: true })
    copyFileSync(join(source, file), join(target, file))
  }
}

// Exercise the host half's own setEnabled/status/release handlers in process.
// No browser, network client, access to an existing session, or real provider.
function observePauseChannel(WebServer) {
  let handler
  const register = WebServer.prototype.register
  mock.method(WebServer.prototype, 'register', function (route) {
    if (route.path === '/dsh-pause') handler = route.handler
    return register.call(this, route)
  })
  return async (method, payload) => {
    assert(handler, 'dsh-pause did not register its RPC channel')
    const req = Readable.from([JSON.stringify({ type: 'client-request', rpcId: 'probe', method, payload })])
    Object.assign(req, { method: 'POST', url: `/dsh-pause/${method}`, headers: { 'content-type': 'application/json' } })
    const res = new EventEmitter()
    let result
    res.writeHead = status => assert.equal(status, 200)
    res.end = body => { result = JSON.parse(body).result }
    await handler(req, res)
    assert(result.ok, result.error?.message)
    return result.value
  }
}

const pluginMessages = messages => messages.filter(m => m.source?.kind === 'reasoning-summary')
const text = message => message.content.map(block => block.text ?? '').join('')
const steps = ['', '<summary>check second file</summary>', '', 'untagged progress', '<summary>check last file', 'done']
const tool = {
  name: 'pause_probe', description: 'Return the input step number.',
  parameters: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'], additionalProperties: false },
  output: {
    schema: { type: 'object', properties: { step: { type: 'integer' } }, required: ['step'], additionalProperties: false },
    render: value => [{ type: 'text', text: String(value.step) }],
  },
}

function* response(index, body, callTool) {
  if (body) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: body }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
  }
  if (callTool) {
    const id = `probe-${index}`
    const args = JSON.stringify({ step: index })
    const i = body ? 1 : 0
    yield { type: 'block-start', index: i, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: i, id, name: tool.name, argumentsDelta: args }
    yield { type: 'block-end', index: i, block: { type: 'tool-call', id, name: tool.name, arguments: args } }
  }
  yield { type: 'finish', reason: { kind: callTool ? 'tool-calls' : 'stop' } }
}

// A pause is only effective if the tool result is committed AND the next request has not started.
async function assertPaused(call, agent, requests, n) {
  const deadline = Date.now() + 5000
  while (!(await call('status')).paused) {
    assert(requests.length <= n && agent.status !== 'idle' && Date.now() < deadline,
      `missed pause after tool ${n}, requests=${requests.length}`)
    await delay(5)
  }
  await delay(50)
  assert.deepEqual(await call('status'), { enabled: true, paused: true })
  assert.equal(requests.length, n, `advanced before releasing tool ${n}`)
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'tool/result').length, n)
}

async function checkCase(ctx, rpc, createUserMessage, requests, { model, mode, stops }) {
  const initiallyEnabled = mode === 'on' || mode === 'interject'
  requests.length = 0
  const sessionId = `session-${crypto.randomUUID()}`
  const handle = await ctx.agents.create({ sessionId, meta: { cwd: home }, agentOptions: { provider: 'pause-test', model } })
  const { agent } = handle
  const call = (method, args = {}) => rpc(method, { sessionId, ...args })
  const disposeTool = ctx.tools.register({
    ...tool,
    async execute(args) {
      // Exercise the real controls while tool 2 is still executing.
      if (args.step === 1) {
        if (mode === 'toggle') await call('setEnabled', { enabled: true })
        if (mode === 'interject') {
          const result = await call('release', { text: 'sent during tool' })
          assert.deepEqual(result, { released: false, delivered: true })
        }
      }
      return args
    },
  })
  try {
    await call('setEnabled', { enabled: initiallyEnabled })
    assert.deepEqual(await call('status'), { enabled: initiallyEnabled, paused: false })
    agent.followup(createUserMessage({ content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } }))
    for (const n of stops) {
      await assertPaused(call, agent, requests, n)
      if (mode === 'toggle' && n === 3) {
        await call('setEnabled', { enabled: false })
      } else {
        const extra = n === 2 ? 'added at pause' : ''
        assert.deepEqual(await call('release', { text: extra }), { released: true, delivered: Boolean(extra) })
      }
    }
    const timeout = new AbortController()
    try {
      await Promise.race([agent.whenIdle(), delay(5000, null, { signal: timeout.signal }).then(() => {
        assert.fail(`unexpected wait in ${model}/${mode} after ${requests.length} requests`)
      })])
    } finally {
      timeout.abort()
    }
    assert.equal(requests.length, steps.length)
    const results = agent.session.snapshotEvents().filter(e => e.type === 'tool/result')
    assert.equal(results.length, steps.length - 1)
    assert(results.every(e => e.data.message.isError === false))
    const human = requests[2].filter(m => m.source?.kind === 'user').map(text)
    assert.equal(human.filter(t => t === 'added at pause').length, Number(stops.includes(2)))
    assert.equal(human.filter(t => t === 'sent during tool').length, Number(mode === 'interject'))
    // The selected route must see the prior summary and the human addition together.
    assert.equal(requests[2].filter(m => m.role === 'tool').length, 2)
    const records = pluginMessages(requests.at(-1))
    const headers = records.filter(m => m.source.form === 'relay').map(m => text(m).split('\n')[0])
    assert.deepEqual(headers, model === 'selected' ? ['[Action summary]', '[Action summary: missing]', '[Action summary: partial]'] : [])
    assert.equal(records.filter(m => !m.source.form).length, Number(model === 'selected'))
    assert.equal(pluginMessages(requests[2]).some(m => text(m).includes('check second file')), model === 'selected')
    assert.deepEqual(await call('status'), { enabled: initiallyEnabled, paused: false })
    console.log(`${model} ${mode}: ${requests.length} requests, pauses after [${stops}], ${headers.length} relays`)
  } finally {
    disposeTool()
    await handle.dispose()
  }
}

async function main() {
  stage(root, summary, ['locale/en.json', 'locale/zh.json', 'icon.svg'])
  stage(installed, pause, [])
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', summary.name, pause.name]
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, private: true, dsh: { profile: { bundles } } }))
  writeFileSync(join(dir, 'cordis.yml'), '[]')
  writeFileSync(join(dir, 'cordis.patch.yml'), '- id: reasoning-summary\n  config: { models: [{provider: pause-test, model: selected}] }\n')
  const { runProfile } = await import(pathToFileURL(join(cli, 'lib', 'profile-boot.js')))
  const { loadLayeredEnv } = load('@deepseek-ai/dsh-app-boot')
  const { LlmAdapter, createUserMessage } = load('@deepseek-ai/dsh-llm')
  const rpc = observePauseChannel(load('@deepseek-ai/dsh-host-webserver').WebServer)
  const session = await runProfile({ environment: loadLayeredEnv('dsh'), profile: name, patchFiles: [],
    args: ['--host', '127.0.0.1', '--port', '0', '--no-open'] })
  const { ctx } = session
  try {
    console.log(`DSH ${manifest(cli).version}, ${pause.name} ${pause.version}, ${summary.name} ${summary.version}`)
    const requests = []
    const adapter = new class extends LlmAdapter {
      async resolveModel(provider, model) { return { provider, id: model, name: model } }
      async *stream(options) {
        if (options.purpose !== undefined) return yield* response(0, 'title', false)
        const i = requests.push(options.messages) - 1
        yield* response(i, steps[i] ?? 'unexpected', i < steps.length - 1)
      }
    }()
    ctx.llm.registerAdapter(['pause-test'], adapter)
    const cases = [
      { model: 'unselected', mode: 'on', stops: [1, 2, 3, 4, 5] },
      { model: 'selected', mode: 'on', stops: [1, 2, 3, 4, 5] },
      { model: 'selected', mode: 'off', stops: [] },
      { model: 'selected', mode: 'toggle', stops: [2, 3] },
      { model: 'selected', mode: 'interject', stops: [1, 3, 4, 5] },
    ]
    for (const scenario of cases) await checkCase(ctx, rpc, createUserMessage, requests, scenario)
  } finally {
    await session.shutdown.shutdown(0)
  }
}

try {
  await main()
} finally {
  mock.restoreAll()
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
}
