/**
 * Relay tool-step summaries only after the host has committed the assistant
 * message and every root tool result. Retained summaries survive model changes.
 */

import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AssistantMessage, ContextFormed, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm/types'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'

export const name = 'reasoning-summary'

/**
 * Declare this producer's own message source. DSH has no shared catch-all
 * `plugin` kind: `MessageSourceMap` is merge-extensible and every producer
 * declares its own term in its own module, which is also what makes
 * `source.kind` a reliable statement of *who wrote this*. `ContextFormed` mixes
 * in the optional `form` vocabulary, so the relay and notice forms below stay
 * type-checked against their required fields.
 */
declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'reasoning-summary': {
      kind: 'reasoning-summary'
    } & ContextFormed
  }
}

/**
 * The stamp on every message this plugin writes. `kind` alone identifies the
 * producer, so no separate plugin-name field is carried. The context form is
 * added per message: relays and notices declare `form`, the one-time protocol
 * context declares none.
 */
const MESSAGE_SOURCE = { kind: 'reasoning-summary' } as const
/**
 * The row's configuration namespace, and one of the three consumers of the same
 * id: the profile patch entry's `id`, the namespace the client reads through
 * `ctx.configForms`, and the `<row id>` half of the `plugins.row.config` key.
 * It must match the `id` in `cordis.patch.yml` character for character; a
 * mismatch leaves the page's form permanently absent, with only a warning.
 */
export const SETTINGS_NAMESPACE = 'reasoning-summary'

export interface ModelSelection {
  provider: string
  model: string
}

/**
 * The profile entry's configuration as the loader hands it over: `models` is
 * volatile, so it arrives as a box whose `get()` answers the current value
 * rather than the array frozen at activation.
 */
export interface PluginConfig {
  models: Volatile<ModelSelection[]>
}

const ModelSelectionSchema = z.object({
  provider: z.string().min(1).required(),
  model: z.string().min(1).required(),
})

/**
 * The row's configuration, limited to model routes. `models` carries the
 * volatile marker, and that marker is what keeps the value live for the running
 * plugin. It lands on the field's own ref (`meta.volatile`), so the schema has
 * to stay a plain object: wrapping it in `z.transform` or `.default()` moves the
 * marker onto the wrapper and the loader would then freeze the value at apply
 * time, leaving a saved setting invisible until the next restart.
 */
// The schemastery implementation carries internal package types in its
// inferred generic; this public annotation keeps generated declarations
// portable for consumers using a different pnpm layout.
export const Config = z.object({
  models: z.array(ModelSelectionSchema).default([]).volatile(),
}) as unknown as ReturnType<typeof z.any>

const MISSING_TEXT = 'Missing action summary: no <summary> tag was received in visible text — reasoning/thinking content is never read, and text outside the tag is discarded. Before your next tool call, emit the summary as visible assistant text in a literal <summary>...</summary> tag.'
const PARTIAL_TEXT = 'Summary incomplete: the response ended before the closing tag; only a fully closed tag counts as a summary.'
const SUMMARY_TAG = /<summary\b[^>]*>|<\/summary\s*>/gi

interface SummaryInfo {
  status: 'complete' | 'partial' | 'missing'
  content: string
}

const MAX_REASONING_CONTINUATIONS = 3

interface StepState {
  readonly agent: Agent
  readonly turn: number
  readonly step: number
  readonly route: string
  readonly signal: AbortSignal
  readonly enabled: boolean
  readonly runtime: RuntimeSessionState
  // Only root calls from the committed assistant message count.
  readonly outstanding: Set<string>
  toolCallAt?: number
  toolConcluded?: boolean
  entered?: boolean
  ended?: boolean
  blocked?: boolean
  spinReleased?: boolean
  relay?: UserMessage
  pending?: 'relay' | 'spin' | 'continue'
  previousWarmup?: Warmup
}

interface Warmup {
  route: string
  at: number
}

interface RuntimeSessionState {
  current?: StepState
  warmup?: Warmup
  protocolInjected?: boolean
  turn: number
  continuations: number
}

const WARMUP_WINDOW_MS = 30 * 60 * 1000

function isWarm(runtime: RuntimeSessionState, route: string): boolean {
  if (runtime.warmup?.route !== route) return false
  const elapsed = Date.now() - runtime.warmup.at
  return elapsed >= 0 && elapsed < WARMUP_WINDOW_MS
}

function routeKey(provider: unknown, model: unknown): string {
  return `${String(provider ?? '')}\u0000${String(model ?? '')}`
}

type SummaryTag = {
  kind: 'open' | 'close'
  index: number
  end: number
}

function summaryTags(text: string): SummaryTag[] {
  const tags: SummaryTag[] = []
  // A single pass over one alternation keeps the tags in document order, so
  // the pair scan below never needs to sort them.
  for (const match of text.matchAll(SUMMARY_TAG)) {
    if (match.index === undefined) continue
    const raw = match[0]
    tags.push({
      kind: raw.startsWith('</') ? 'close' : 'open',
      index: match.index,
      end: match.index + raw.length,
    })
  }
  return tags
}

/**
 * Read the first nearest-neighbor summary pair from one text block. A stray
 * opening tag cannot claim a later pair when another opening tag appears
 * first; the nearest complete pair is authoritative. If no pair closes, the
 * last opening tag remains eligible for the existing partial-stream behavior.
 */
function inspectSummary(text: string): {
  start: number
  end: number
  info: 'complete' | 'partial'
  content: string
} | undefined {
  const tags = summaryTags(text)
  for (let index = 0; index + 1 < tags.length; index++) {
    const open = tags[index]
    const close = tags[index + 1]
    if (open.kind !== 'open' || close.kind !== 'close') continue
    return {
      start: open.index,
      end: close.end,
      info: 'complete',
      content: text.slice(open.end, close.index),
    }
  }

  // A truncated stream leaves the last opening tag eligible for the partial
  // status. Scanning backwards finds it without copying the tag list.
  for (let index = tags.length - 1; index >= 0; index--) {
    const tag = tags[index]
    if (tag.kind !== 'open') continue
    return {
      start: tag.index,
      end: text.length,
      info: 'partial',
      content: text.slice(tag.end),
    }
  }
  return undefined
}

function normalizeSummaryContent(content: string, status: 'complete' | 'partial' | 'missing'): string {
  const trimmed = content.trim()
  if (status === 'missing') return MISSING_TEXT
  if (status === 'partial') {
    const withoutNotice = trimmed.endsWith(PARTIAL_TEXT)
      ? trimmed.slice(0, -PARTIAL_TEXT.length).trim()
      : trimmed
    return withoutNotice ? `${withoutNotice}\n\n${PARTIAL_TEXT}` : PARTIAL_TEXT
  }
  return trimmed
}

function makeInfo(status: 'complete' | 'partial' | 'missing', content: string): SummaryInfo {
  return {
    status,
    content: normalizeSummaryContent(content, status),
  }
}

function findSummary(texts: readonly string[]): { block: number; found: NonNullable<ReturnType<typeof inspectSummary>> } | undefined {
  let partial: { block: number; found: NonNullable<ReturnType<typeof inspectSummary>> } | undefined
  for (let index = 0; index < texts.length; index++) {
    const found = inspectSummary(texts[index])
    if (!found) continue
    if (found.info === 'complete') return { block: index, found }
    // A literal or truncated opening tag in an earlier text block must not
    // preempt a complete nearest-neighbor pair emitted in a later block.
    partial ??= { block: index, found }
  }
  return partial
}

/**
 * Remove the authoritative summary and only the line breaks it directly
 * owns. This keeps ordinary text layout intact while preventing a hidden
 * summary from leaving a blank line at the start/end of a text block.
 */
function removeSummaryMarkup(text: string, summary: NonNullable<ReturnType<typeof inspectSummary>>): string {
  let before = text.slice(0, summary.start)
  let after = text.slice(summary.end)
  const lineBreak = /(?:\r\n|\r|\n)/

  if (before.trim() === '') {
    return after.replace(/^(?:\r\n|\r|\n)+/, '')
  }
  if (after.trim() === '') {
    return before.replace(/(?:\r\n|\r|\n)+$/, '')
  }

  if (lineBreak.test(before.slice(-2)) && /^(?:\r\n|\r|\n)/.test(after)) {
    after = after.replace(/^(?:\r\n|\r|\n)/, '')
  }
  return before + after
}

/**
 * Normalize model-emitted summary markup in pure text-block form. The
 * authoritative input tag is removed from the returned block and represented
 * by a compact action-summary relay; direct callers retain later literal tags.
 * Tool-step finalization applies the stronger UI policy by hiding every text
 * block; only an explicit tag may supply relay content.
 */
function normalizeTextBlocks(texts: readonly string[], required: boolean, forcedStatus?: 'partial'): { texts: string[]; summary?: SummaryInfo } {
  const found = findSummary(texts)
  // A model may emit the requested tag even on a step that does not call a
  // tool. If a tag is present, normalize it consistently; only a tag-free
  // optional step passes through unchanged.
  if (!found && !required) return { texts: [...texts] }

  const info = found
    ? makeInfo(forcedStatus ?? found.found.info, found.found.content)
    : makeInfo(forcedStatus ?? 'missing', '')
  const ordinary = texts.map((text, index) => {
    if (!found || index !== found.block) return text
    return removeSummaryMarkup(text, found.found)
  })

  return { texts: ordinary, summary: info }
}

function isTextChunk(chunk: StreamChunk): boolean {
  return chunk.type === 'text-delta'
    || (chunk.type === 'block-start' && chunk.blockType === 'text')
    || (chunk.type === 'block-end' && chunk.block.type === 'text')
}

// Removing text also removes those entries from the provider’s opaque replay
// envelope. Positions follow first-seen block order, not numeric block indexes.
type FinishChunk = Extract<StreamChunk, { type: 'finish' }>
function withoutTextReplay(chunk: FinishChunk, hidden: Map<number, boolean>): FinishChunk {
  const replay = chunk.replayState
  if (!replay?.blocks) return chunk
  const positions = [...hidden.values()]
  if (!positions.includes(true)) return chunk
  if (replay.blocks.length !== positions.length) {
    const { replayState: _misaligned, ...rest } = chunk
    return rest
  }
  return { ...chunk, replayState: { ...replay, blocks: replay.blocks.filter((_, i) => !positions[i]) } }
}

function textBlocks(assembler: BlockAssembler): string[] {
  return assembler.blocks().flatMap(block => block.type === 'text' ? [block.text] : [])
}

/**
 * Count complete nearest-neighbor summary pairs in combined text. Each close
 * tag pairs with the nearest unmatched open tag, so nested or interleaved tags
 * count only their complete pairs.
 */
function countCompleteSummaryPairs(text: string): number {
  const tags = summaryTags(text)
  let pairs = 0
  let opens = 0
  for (const tag of tags) {
    if (tag.kind === 'open') opens++
    else if (opens > 0) {
      opens--
      pairs++
    }
  }
  return pairs
}

function flushCompletedReasoningPrefix(deferred: StreamChunk[]): StreamChunk[] {
  // Only a contiguous leading run can leave early: a preceding text or tool
  // frame may still need filtering, and emitting a later reasoning block would
  // reorder the provider stream.
  let end = 0
  let reasoningIndex: number | undefined
  for (let index = 0; index < deferred.length; index++) {
    const chunk = deferred[index]
    if (reasoningIndex === undefined) {
      if (chunk.type !== 'block-start' || chunk.blockType !== 'reasoning') break
      reasoningIndex = chunk.index
      continue
    }
    if (chunk.type === 'reasoning-delta' && chunk.index === reasoningIndex) continue
    if (chunk.type === 'block-end'
      && chunk.index === reasoningIndex
      && chunk.block.type === 'reasoning') {
      end = index + 1
      reasoningIndex = undefined
      continue
    }
    break
  }
  if (end === 0) return []
  return deferred.splice(0, end)
}

function isToolChunk(chunk: StreamChunk): boolean {
  return chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call') || (chunk.type === 'block-end' && chunk.block.type === 'tool-call')
}

function relayMessage(info: SummaryInfo): UserMessage {
  // Message provenance is carried in `source`; this compact, model-facing
  // header distinguishes a retained action record without duplicating plugin
  // identity or turn/step coordinates in every subsequent model request.
  const header = info.status === 'complete'
    ? '[Action summary]'
    : `[Action summary: ${info.status}]`
  return createUserMessage({
    content: [{ type: 'text', text: `${header}\n${info.content}` }],
    source: {
      ...MESSAGE_SOURCE,
      form: 'relay',
    },
  })
}

function assistantNeedsContinuation(message: AssistantMessage): boolean {
  return message.content.some(block => block.type === 'reasoning' && block.text.trim())
    && !message.content.some(block => block.type === 'text' && block.text.trim())
}

const REASONING_CONTINUATION_TEXT = [
  '[Continue after reasoning-only response]',
  'The previous response reasoned without calling a tool or answering the user.',
  'Act now: either call the appropriate tool or provide the complete user-facing answer. Do not stop after reasoning alone.',
].join('\n')

/** Release the text early; a tool may still arrive before the response ends. */
const SPIN_RELEASE_SUMMARIES = 2

const SPIN_NOTICE_TEXT = [
  '[No tool call received]',
  'DSH executes tools only when the assistant emits structured DSH tool-call blocks. Text that imitates a tool invocation is ordinary assistant text and is not executed.',
  'Use the appropriate structured DSH tool-call block(s) now, or stop writing summaries and provide the complete user-facing answer.',
].join('\n')

function makeReasoningContinuation(): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: REASONING_CONTINUATION_TEXT }],
    source: {
      ...MESSAGE_SOURCE,
      form: 'notice',
      summary: 'Continue after a reasoning-only response.',
    },
  })
}

function makeSpinNotice(): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: SPIN_NOTICE_TEXT }],
    source: {
      ...MESSAGE_SOURCE,
      form: 'notice',
      summary: 'Two action summaries without a tool call.',
    },
  })
}

// Session.append cannot be re-entered from session/event. Schedule only after
// commit, and let turn-stopping drain the same pending action if it wins the race.
function schedule(state: StepState, action: NonNullable<StepState['pending']>): void {
  if (state.pending || state.signal?.aborted) return
  state.pending = action
  queueMicrotask(() => publish(state))
}

function publish(state: StepState): void {
  const { agent, runtime, pending } = state
  if (!pending || runtime.current !== state || state.signal?.aborted) return
  state.pending = undefined
  try {
    if (pending === 'continue') {
      if (runtime.continuations >= MAX_REASONING_CONTINUATIONS) return
      agent.steer(makeReasoningContinuation())
      runtime.continuations++
    } else if (pending === 'spin') {
      runtime.warmup = undefined
      agent.inject(makeSpinNotice())
    } else if (state.relay) {
      if (state.toolConcluded) agent.session.append('user/message', state.relay, { surfaceOp: 'append' })
      else agent.inject(state.relay)
    }
  } catch (error) {
    agent.ctx.logger?.warn(`reasoning-summary: failed to publish ${pending}: ${String(error)}`)
  }
}

// An attempt may be retried even after a successful finish. Never publish from
// the stream: only assistant/message (not assistant/attempt) confirms acceptance.
async function* transformStream(state: StepState, source: AsyncIterable<StreamChunk>): AsyncIterable<StreamChunk> {
  const text = new BlockAssembler()
  const deferred: StreamChunk[] = []
  const hidden = new Map<number, boolean>()
  let sawTool = false
  let sawReasoning = false
  let finished = false
  state.relay = undefined
  state.blocked = false
  state.spinReleased = false

  function finish(chunk?: FinishChunk): StreamChunk[] {
    finished = true
    const kind = chunk?.reason.kind
    state.blocked = kind === 'max-tokens' || kind === 'aborted' || kind === 'error'
    // DSH drops incomplete calls at the token limit. Keep any user-visible
    // answer, but never report those unexecuted calls as completed actions.
    if (!sawTool || state.spinReleased || kind === 'max-tokens') return deferred
    if (!state.blocked) {
      const texts = textBlocks(text)
      if (sawReasoning || texts.some(t => t.trim())) {
        const tag = findSummary(texts)?.found
        const summary = tag && (tag.info === 'partial' || tag.content.trim())
          ? makeInfo(tag.info, tag.content)
          : makeInfo('missing', '')
        state.relay = relayMessage(summary)
      }
    }
    return deferred.filter(item => !isTextChunk(item))
  }

  try {
    for await (const chunk of source) {
      if (state.runtime.current !== state) {
        yield* deferred.splice(0)
        yield chunk
        continue
      }
      if (chunk.type === 'finish') {
        yield* finish(chunk)
        yield sawTool && !state.spinReleased && chunk.reason.kind !== 'max-tokens'
          ? withoutTextReplay(chunk, hidden) : chunk
        // Let upstream middleware resume normally after yielding finish.
        continue
      }
      if (isToolChunk(chunk)) sawTool = true
      if (state.spinReleased) {
        yield chunk
        continue
      }
      const isText = isTextChunk(chunk)
      if ('index' in chunk && !hidden.has(chunk.index)) hidden.set(chunk.index, isText)
      if (isText) text.push(chunk)
      if (chunk.type === 'reasoning-delta' && chunk.text.trim()) sawReasoning = true
      if (chunk.type === 'block-end' && chunk.block.type === 'reasoning' && chunk.block.text.trim()) sawReasoning = true
      deferred.push(chunk)
      // Scan a reasoning prefix only when a block actually closes.
      if (chunk.type === 'block-end' && chunk.block.type === 'reasoning') {
        yield* flushCompletedReasoningPrefix(deferred)
      }
      // A new complete pair requires a closing bracket or an authoritative
      // block-end. Avoid reconstructing the whole response for every token.
      if (!sawTool && isText && (chunk.type === 'block-end' || (chunk.type === 'text-delta' && chunk.text.includes('>')))
        && countCompleteSummaryPairs(textBlocks(text).join('\n')) >= SPIN_RELEASE_SUMMARIES) {
        state.spinReleased = true
        yield* deferred.splice(0)
      }
    }
    if (finished) return
    if (state.runtime.current === state) yield* finish()
    else yield* deferred
  } catch (error) {
    state.blocked = true
    if (!finished) yield* sawTool ? deferred.filter(item => !isTextChunk(item)) : deferred
    throw error
  }
}

const PROMPT = `When a step calls tools, emit exactly one closed <summary> tag as visible assistant text immediately before the first tool call, then the tool calls as structured DSH tool-call blocks. Only structured blocks execute; never write tool-call syntax as visible text.

<summary>target or artifact, the concrete evidence or current state, and the immediate operation or decision</summary>

A summary written only in reasoning or thinking counts as missing; a tag left unclosed counts as partial.

The next step reads this tag as this step's record, so be specific and actionable: say what you are working on (request, file, function, command), what you found or changed, and what you will do next, with the results or constraints the next action needs. Vague status such as “continue analysis”, “make progress”, or “check the implementation” is useless.

In a tool-calling step, keep all visible text inside the tag: anything outside it is discarded — not shown to the user, not carried forward, not counted as a summary.

When a step calls no tools, emit no tag: give one complete user-facing answer instead, and never emit partial progress or stop after reasoning alone.`

// Only the services this half actually reads. Subscribing to `llm/stream` or
// `tools/result` does not require those packages' services in `inject` — the
// official `dsh-repeat-tool-reminder` declares no host inject at all while
// listening on the same stream — so `llm` and `tools` are deliberately absent.
// `settings` is absent too: configuration reaches the plugin through the
// loader (`apply(ctx, config)`), not through a service lookup. The runtime test
// harness provides exactly these services, so a reintroduced read of anything
// else fails there instead of silently widening the declaration.
export const inject = ['agents']

function protocolContextMessage(): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: PROMPT }],
    // No context form is intentional: this is an ordinary plugin user message,
    // not a durable relay, notice, or snapshot-projection message. The Agent Loop
    // persists the returned decision message in its normal user-message history.
    source: { ...MESSAGE_SOURCE },
  })
}

function isProtocolContextMessage(message: { source: { kind: string; form?: string } }): boolean {
  return message.source.kind === MESSAGE_SOURCE.kind && message.source.form === undefined
}

export function apply(ctx: Context, config: PluginConfig): void {
  const sessions = new WeakMap<Agent['session'], RuntimeSessionState>()
  const current = (agent: Agent) => sessions.get(agent.session)?.current

  ctx.on('agent/pre-step', async ({ agent, turn, step, modelSelection, signal }, next) => {
    // The loop fixes this route before prompt assembly and reuses it on retries.
    const route = routeKey(modelSelection.provider, modelSelection.model)
    let runtime = sessions.get(agent.session)
    if (!runtime) {
      runtime = { turn, continuations: 0 }
      sessions.set(agent.session, runtime)
    }
    if (runtime.turn !== turn) {
      runtime.turn = turn
      runtime.continuations = 0
    }
    const enabled = isWarm(runtime, route)
      && config.models.get().some(item => routeKey(item.provider, item.model) === route)
    const state: StepState = { agent, turn, step, route, signal, runtime, enabled, outstanding: new Set() }
    runtime.current = state
    try {
      const decision = await next()
      if (decision.kind === 'reject' || signal?.aborted || runtime.current !== state) {
        if (runtime.current === state) runtime.current = undefined
        return decision
      }
      if (!enabled) return decision
      // A pre-step offer can still be cancelled or rewritten. Remember the
      // protocol only when user/message commits, not when we first offer it.
      runtime.protocolInjected ??= agent.session.deriveMessages().some(isProtocolContextMessage)
      if (runtime.protocolInjected || decision.messages.some(isProtocolContextMessage)) return decision
      return { ...decision, messages: [...decision.messages, protocolContextMessage()] }
    } catch (error) {
      if (runtime.current === state) runtime.current = undefined
      throw error
    }
  }, { prepend: true })

  ctx.on('llm/stream', (options, next) => {
    // Auxiliary calls may share a session id but not the main request signal.
    if (options.purpose !== undefined || options.sessionId === undefined) return next()
    const agent = ctx.agents.get(options.sessionId)
    const state = agent && current(agent)
    if (!state?.enabled || state.ended || options.signal !== state.signal) return next()
    return transformStream(state, next())
  })

  ctx.on('tools/result', (exec, result) => {
    if (!exec.agent || exec.parent !== undefined || !result.concludesTurn) return
    const state = current(exec.agent)
    if (state?.relay) state.toolConcluded = true
  })

  ctx.on('session/event', (session, event) => {
    const runtime = sessions.get(session)
    const state = runtime?.current
    if (!runtime || !state) return
    if (event.type === 'user/message') {
      if (isProtocolContextMessage(event.data)) runtime.protocolInjected = true
      return
    }
    if (event.type !== 'step/start' && event.type !== 'step/end' && event.type !== 'assistant/message'
      && event.type !== 'assistant/attempt' && event.type !== 'tool/result') return
    if (event.data.turn !== state.turn || event.data.step !== state.step || state.ended) return

    if (event.type === 'step/start') {
      state.entered = true
      if (runtime.warmup?.route !== state.route) runtime.warmup = undefined
    } else if (event.type === 'assistant/attempt') {
      // The retry waterfall can discard even successful attempts. Its action
      // and beforeResend callback belong entirely to the host.
      state.relay = undefined
      state.spinReleased = false
    } else if (event.type === 'assistant/message') {
      if (event.data.interrupted || state.blocked || state.signal?.aborted) return
      const { message } = event.data
      for (const block of message.content) {
        if (block.type === 'tool-call') state.outstanding.add(block.id)
      }
      if (state.outstanding.size) {
        state.toolCallAt = event.time
      } else if (state.enabled) {
        if (state.spinReleased) schedule(state, 'spin')
        else if (assistantNeedsContinuation(message)) schedule(state, 'continue')
      }
    } else if (event.type === 'tool/result') {
      // Nested and duplicate results cannot settle a different root call.
      if (state.outstanding.delete(event.data.message.source.callId) && !state.outstanding.size && state.relay) {
        schedule(state, 'relay')
      }
    } else {
      state.ended = true
      if (state.entered && state.toolCallAt !== undefined && !state.outstanding.size && !state.signal?.aborted) {
        state.previousWarmup = runtime.warmup
        runtime.warmup = { route: state.route, at: state.toolCallAt }
      }
    }
  })

  ctx.on('agent/turn-stopping', ({ agent, turn }) => {
    const state = current(agent)
    if (!state || state.turn !== turn) return
    publish(state)
    state.runtime.current = undefined
  })
  ctx.on('agent/error', ({ agent, turn, step }) => {
    const state = current(agent)
    if (!state || state.turn !== turn || state.step !== step) return
    if ('previousWarmup' in state) state.runtime.warmup = state.previousWarmup
    state.runtime.current = undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    const state = current(agent)
    if (state) state.runtime.current = undefined
    sessions.delete(agent.session)
  })
}

export {
  MISSING_TEXT,
  PARTIAL_TEXT,
  inspectSummary,
  normalizeTextBlocks,
  routeKey,
}
