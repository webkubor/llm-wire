/**
 * Anthropic Messages (POST /v1/messages).
 */
import type {
  IRFinish,
  IRImage,
  IRMessage,
  IRPart,
  IRRequest,
  IRResponse,
  IRText,
  IRTool,
  IRToolResult,
  IRUsage,
} from '../ir'
import type { LossLog } from '../loss'
import { asArray, bool, isObj, joinText, num, parseArgs, put, reportUnknown, str, tag, type Obj } from '../util'

const KNOWN_REQUEST = new Set([
  'model', 'messages', 'system', 'max_tokens', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'stream',
  'tools', 'tool_choice', 'thinking', 'metadata', 'service_tier',
])

/** Effort → thinking budget. Budgets must be ≥ 1024 and < max_tokens. */
export const BUDGET_FOR_EFFORT: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 24576,
  xhigh: 32768,
}

export interface MessagesEmitOptions {
  /** Messages requires max_tokens; used when the source did not set a limit. Default 4096. */
  defaultMaxTokens?: number
}

// ---------------------------------------------------------------- requests

export function parseMessagesRequest(body: Obj, log: LossLog): IRRequest {
  reportUnknown(body, KNOWN_REQUEST, '', log)
  const messages: IRMessage[] = []

  if (typeof body.system === 'string') {
    if (body.system !== '') messages.push({ role: 'system', content: [{ type: 'text', text: body.system }], src: 'system' })
  } else if (Array.isArray(body.system)) {
    const content: IRText[] = []
    body.system.forEach((b, i) => {
      if (!isObj(b)) return
      if (b.cache_control !== undefined) log.drop('cache_control', `system[${i}].cache_control`, 'explicit cache breakpoints have no equivalent; OpenAI caches prompt prefixes automatically')
      if (typeof b.text === 'string') content.push({ type: 'text', text: b.text })
    })
    if (content.length > 0) messages.push({ role: 'system', content, src: 'system' })
  }

  asArray(body.messages).forEach((m, i) => {
    if (!isObj(m)) return
    const path = `messages[${i}]`
    const role = str(m.role)
    if (role !== 'user' && role !== 'assistant') {
      log.drop(`unknown:${String(role)}`, `${path}.role`, 'unsupported message role')
      return
    }
    if (typeof m.content === 'string') {
      messages.push({ role, content: m.content === '' ? [] : [{ type: 'text', text: m.content, src: `${path}.content` }], src: path })
      return
    }
    // Split user turns into runs so tool results become their own IR message.
    let current: IRMessage | undefined
    const push = (r: IRMessage['role'], part: IRPart): void => {
      if (!current || current.role !== r) {
        current = { role: r, content: [], src: path }
        messages.push(current)
      }
      current.content.push(part)
    }
    asArray(m.content).forEach((b, j) => {
      if (!isObj(b)) return
      const at = `${path}.content[${j}]`
      if (b.cache_control !== undefined) log.drop('cache_control', `${at}.cache_control`, 'explicit cache breakpoints have no equivalent; OpenAI caches prompt prefixes automatically')
      const part = parseBlock(b, at, role, log)
      if (part) part.src = at
      if (part) push(part.type === 'tool_result' ? 'tool' : role, part)
    })
    if (!current) messages.push({ role, content: [], src: path })
  })

  const ir: IRRequest = { model: str(body.model) ?? '', messages }
  put(ir, 'maxTokens', num(body.max_tokens))
  put(ir, 'temperature', num(body.temperature))
  put(ir, 'topP', num(body.top_p))
  put(ir, 'topK', num(body.top_k))
  if (Array.isArray(body.stop_sequences)) ir.stop = body.stop_sequences.filter((s): s is string => typeof s === 'string')
  put(ir, 'stream', bool(body.stream))

  if (Array.isArray(body.tools)) ir.tools = parseTools(body.tools, log)
  if (isObj(body.tool_choice)) {
    const tc = body.tool_choice
    if (tc.type === 'auto' || tc.type === 'none') ir.toolChoice = { type: tc.type }
    else if (tc.type === 'any') ir.toolChoice = { type: 'required' }
    else if (tc.type === 'tool' && typeof tc.name === 'string') ir.toolChoice = { type: 'tool', name: tc.name }
    if (tc.disable_parallel_tool_use === true) ir.parallelToolCalls = false
  }

  if (isObj(body.thinking)) {
    if (body.thinking.type === 'enabled') {
      ir.reasoning = { enabled: true }
      put(ir.reasoning, 'budgetTokens', num(body.thinking.budget_tokens))
    } else if (body.thinking.type === 'disabled') ir.reasoning = { enabled: false }
    else log.drop('reasoning', 'thinking', `thinking type "${String(body.thinking.type)}" is not converted`)
  }

  if (isObj(body.metadata)) {
    put(ir, 'user', str(body.metadata.user_id))
    reportUnknown(body.metadata, new Set(['user_id']), 'metadata', log)
  }
  const tier = str(body.service_tier)
  if (tier === 'auto') ir.serviceTier = 'auto'
  else if (tier === 'standard_only') ir.serviceTier = 'default'
  return ir
}

function parseBlock(b: Obj, at: string, role: 'user' | 'assistant', log: LossLog): IRPart | undefined {
  switch (b.type) {
    case 'text':
      if (asArray(b.citations).length > 0) log.drop('annotations', `${at}.citations`, 'citations are not converted')
      return typeof b.text === 'string' ? { type: 'text', text: b.text } : undefined
    case 'image':
      return parseImage(b, at, log)
    case 'tool_use':
      return { type: 'tool_call', id: str(b.id) ?? '', name: str(b.name) ?? '', arguments: JSON.stringify(b.input ?? {}) }
    case 'tool_result': {
      const result: IRToolResult = { type: 'tool_result', id: str(b.tool_use_id) ?? '', content: [] }
      if (typeof b.content === 'string') {
        if (b.content !== '') result.content.push({ type: 'text', text: b.content })
      } else {
        asArray(b.content).forEach((c, k) => {
          if (!isObj(c)) return
          if (c.type === 'text' && typeof c.text === 'string') result.content.push({ type: 'text', text: c.text })
          else if (c.type === 'image') {
            const img = parseImage(c, `${at}.content[${k}]`, log)
            if (img) result.content.push(tag(img, `${at}.content[${k}]`))
          } else log.drop(`unknown:${String(c.type)}`, `${at}.content[${k}]`, 'unsupported tool result content')
        })
      }
      if (b.is_error === true) result.isError = true
      return result
    }
    case 'thinking':
      return { type: 'reasoning', text: str(b.thinking) ?? '', ...(typeof b.signature === 'string' ? { signature: b.signature } : {}) }
    case 'redacted_thinking':
      return { type: 'reasoning', text: '', redacted: str(b.data) ?? '' }
    case 'document':
      log.drop('content.file', at, 'document blocks are not converted in this version')
      return undefined
    default:
      log.drop(`unknown:${String(b.type)}`, at, `${role} content block type is not converted`)
      return undefined
  }
}

function parseImage(b: Obj, at: string, log: LossLog): IRImage | undefined {
  const src = isObj(b.source) ? b.source : {}
  if (src.type === 'base64' && typeof src.data === 'string') {
    return { type: 'image', data: src.data, ...(typeof src.media_type === 'string' ? { mediaType: src.media_type } : {}) }
  }
  if (src.type === 'url' && typeof src.url === 'string') return { type: 'image', url: src.url }
  log.drop('content.image', at, `image source "${String(src.type)}" cannot be carried`)
  return undefined
}

function parseTools(tools: unknown[], log: LossLog): IRTool[] {
  const out: IRTool[] = []
  tools.forEach((t, i) => {
    if (!isObj(t)) return
    if (t.type !== undefined && t.type !== 'custom') {
      log.drop('tools.hosted', `tools[${i}]`, `server tool "${String(t.type)}" runs on Anthropic and has no portable equivalent`)
      return
    }
    if (t.cache_control !== undefined) log.drop('cache_control', `tools[${i}].cache_control`, 'explicit cache breakpoints have no equivalent')
    const tool: IRTool = {
      name: str(t.name) ?? '',
      parameters: isObj(t.input_schema) ? t.input_schema : { type: 'object', properties: {} },
    }
    put(tool, 'description', str(t.description))
    put(tool, 'strict', bool(t.strict))
    out.push(tool)
  })
  return out
}

export function emitMessagesRequest(ir: IRRequest, log: LossLog, opts: MessagesEmitOptions = {}): Obj {
  const body: Obj = { model: ir.model }

  // System: Anthropic has a single top-level system prompt.
  const system: string[] = []
  const rest: IRMessage[] = []
  let leading = true
  ir.messages.forEach((m, i) => {
    if (m.role === 'system' || m.role === 'developer') {
      if (!leading) log.approx('system', m.src ?? `messages[${i}]`, 'mid-conversation system message moved to the top-level system prompt')
      const text = joinText(m.content)
      if (text !== '') system.push(text)
    } else {
      leading = false
      rest.push(m)
    }
  })
  if (system.length > 0) body.system = system.join('\n\n')
  body.messages = emitMessages(rest, log)

  let maxTokens = ir.maxTokens
  if (maxTokens === undefined) {
    maxTokens = opts.defaultMaxTokens ?? 4096
    log.defaulted('max_tokens', 'max_tokens', `Messages requires max_tokens; ${maxTokens} was filled in`)
  }
  body.max_tokens = maxTokens

  // Thinking first: it constrains temperature, top_k and tool_choice.
  let thinking: Obj | undefined
  const r = ir.reasoning
  if (r) {
    if (r.enabled === false) thinking = { type: 'disabled' }
    else {
      let budget = r.budgetTokens
      if (budget === undefined && r.effort !== undefined) {
        budget = BUDGET_FOR_EFFORT[r.effort]
        if (budget !== undefined) log.approx('reasoning', 'reasoning_effort', `effort "${r.effort}" mapped to a ${budget}-token thinking budget`)
        else log.drop('reasoning', 'reasoning_effort', `effort "${r.effort}" has no thinking budget mapping`)
      }
      if (budget !== undefined) {
        if (budget >= maxTokens) {
          // Leave half of max_tokens for the visible answer instead of starving it to 1 token.
          const fitted = Math.max(1024, Math.floor(maxTokens / 2))
          if (fitted < maxTokens) {
            log.approx('reasoning', 'thinking.budget_tokens', `thinking budget ${budget} must be below max_tokens ${maxTokens}; reduced to ${fitted}`)
            budget = fitted
          } else {
            log.drop('reasoning', 'thinking', `max_tokens ${maxTokens} is too small for the 1024-token minimum thinking budget`)
            budget = undefined
          }
        }
        if (budget !== undefined) thinking = { type: 'enabled', budget_tokens: budget }
      }
    }
    if (r.summary !== undefined) log.drop('reasoning.summary', 'reasoning.summary', 'Messages has no reasoning summary setting')
  }
  const forcedTool = ir.toolChoice?.type === 'required' || ir.toolChoice?.type === 'tool'
  if (thinking?.type === 'enabled' && forcedTool) {
    log.drop('reasoning', 'thinking', 'extended thinking cannot be combined with a forced tool_choice; tool_choice was kept')
    thinking = undefined
  }
  const thinkingOn = thinking?.type === 'enabled'

  if (ir.temperature !== undefined) {
    if (thinkingOn && ir.temperature !== 1) {
      log.drop('temperature', 'temperature', 'temperature cannot be changed while extended thinking is on')
    } else if (ir.temperature > 1) {
      body.temperature = 1
      log.approx('temperature', 'temperature', `Messages accepts 0–1; ${ir.temperature} clamped to 1`)
    } else body.temperature = ir.temperature
  }
  if (ir.topP !== undefined) {
    if (thinkingOn && ir.topP < 0.95) log.drop('top_p', 'top_p', 'top_p below 0.95 is not allowed while extended thinking is on')
    else body.top_p = ir.topP
  }
  if (ir.topK !== undefined) {
    if (thinkingOn) log.drop('top_k', 'top_k', 'top_k cannot be set while extended thinking is on')
    else body.top_k = ir.topK
  }
  if (ir.stop !== undefined && ir.stop.length > 0) body.stop_sequences = ir.stop
  if (ir.n !== undefined && ir.n > 1) log.drop('n', 'n', `Messages returns one candidate; ${ir.n} were requested`)
  if (ir.logprobs) log.drop('logprobs', 'logprobs', 'Messages does not return logprobs')
  if (ir.topLogprobs !== undefined) log.drop('top_logprobs', 'top_logprobs', 'Messages does not return logprobs')
  put(body, 'stream', ir.stream)

  if (ir.tools) {
    body.tools = ir.tools.map((t) => {
      const tool: Obj = { name: t.name }
      put(tool, 'description', t.description)
      tool.input_schema = t.parameters
      return tool
    })
    if (ir.tools.some((t) => t.strict === true)) {
      log.drop('tools.strict', 'tools[].strict', 'strict tool schema enforcement is not requested on Messages')
    }
  }
  if (ir.toolChoice || ir.parallelToolCalls === false) {
    const choice = ir.toolChoice ?? { type: 'auto' as const }
    const tc: Obj =
      choice.type === 'tool' ? { type: 'tool', name: choice.name } : { type: choice.type === 'required' ? 'any' : choice.type }
    if (ir.parallelToolCalls === false && choice.type !== 'none') tc.disable_parallel_tool_use = true
    body.tool_choice = tc
  }

  if (ir.responseFormat && ir.responseFormat.type !== 'text') {
    log.drop('response_format', 'response_format', `${ir.responseFormat.type} output is not enforced on Messages in this version; instruct the model or use a forced tool`)
  }
  if (ir.verbosity !== undefined) log.drop('verbosity', 'verbosity', 'Messages has no verbosity setting')
  if (thinking) body.thinking = thinking

  if (ir.user !== undefined) body.metadata = { user_id: ir.user }
  if (ir.safetyIdentifier !== undefined) log.drop('safety_identifier', 'safety_identifier', 'Messages has no safety identifier; pass a user id instead')
  if (ir.metadata !== undefined) log.drop('metadata', 'metadata', 'Messages metadata only carries user_id')
  if (ir.store === true) log.drop('store', 'store', 'Messages does not store conversations')
  if (ir.serviceTier !== undefined) {
    if (ir.serviceTier === 'auto') body.service_tier = 'auto'
    else if (ir.serviceTier === 'default') body.service_tier = 'standard_only'
    else log.drop('service_tier', 'service_tier', `service tier "${ir.serviceTier}" has no Messages equivalent`)
  }
  if (ir.promptCacheKey !== undefined) log.drop('prompt_cache_key', 'prompt_cache_key', 'Messages uses cache_control breakpoints instead of a cache key')
  return body
}

function emitMessages(messages: IRMessage[], log: LossLog): Obj[] {
  const out: Array<{ role: 'user' | 'assistant'; content: Obj[] }> = []
  messages.forEach((m, i) => {
    const path = m.src ?? `messages[${i}]`
    const role = m.role === 'assistant' ? 'assistant' : 'user'
    const blocks: Obj[] = []
    m.content.forEach((p, j) => {
      const at = p.src ?? `${path}.content[${j}]`
      switch (p.type) {
        case 'text':
          blocks.push({ type: 'text', text: p.text })
          break
        case 'image':
          blocks.push(imageBlock(p, at, log))
          break
        case 'tool_call': {
          const input = parseArgs(p.arguments)
          if (input === undefined) log.approx('tools', `${at}.arguments`, 'tool call arguments are not a JSON object; sent as {}')
          blocks.push({ type: 'tool_use', id: p.id, name: p.name, input: input ?? {} })
          break
        }
        case 'tool_result': {
          const block: Obj = { type: 'tool_result', tool_use_id: p.id }
          block.content = p.content.some((c) => c.type === 'image')
            ? p.content.map((c, k) => (c.type === 'text' ? { type: 'text', text: c.text } : imageBlock(c, `${at}.content[${k}]`, log)))
            : joinText(p.content)
          if (p.isError) block.is_error = true
          blocks.push(block)
          break
        }
        case 'reasoning':
          if (p.redacted !== undefined) blocks.push({ type: 'redacted_thinking', data: p.redacted })
          else if (p.signature !== undefined) blocks.push({ type: 'thinking', thinking: p.text, signature: p.signature })
          else log.drop('content.reasoning', at, 'reasoning without an Anthropic signature cannot be replayed')
          break
        case 'refusal':
          log.drop('content.refusal', at, 'assistant refusals in history are not replayed')
          break
      }
    })
    const last = out[out.length - 1]
    if (last && last.role === role) last.content.push(...blocks)
    else out.push({ role, content: blocks })
  })
  return out.map((m) => {
    const only = m.content[0]
    if (m.content.length === 1 && only && only.type === 'text') return { role: m.role, content: only.text }
    return m
  })
}

function imageBlock(p: IRImage, at: string, log: LossLog): Obj {
  if (p.detail !== undefined) log.drop('content.image.detail', at, 'Messages has no image detail setting')
  if (p.url !== undefined) return { type: 'image', source: { type: 'url', url: p.url } }
  return { type: 'image', source: { type: 'base64', media_type: p.mediaType ?? 'image/png', data: p.data ?? '' } }
}

// ---------------------------------------------------------------- responses

export const FINISH_FROM_MESSAGES: Record<string, IRFinish> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  model_context_window_exceeded: 'length',
  tool_use: 'tool_calls',
  pause_turn: 'pause',
  refusal: 'refusal',
}

export function parseMessagesResponse(body: Obj, log: LossLog): IRResponse {
  const parts: IRPart[] = []
  asArray(body.content).forEach((b, i) => {
    if (!isObj(b)) return
    const part = parseBlock(b, `content[${i}]`, 'assistant', log)
    if (part && part.type !== 'tool_result') parts.push(tag(part, `content[${i}]`))
  })
  const res: IRResponse = {
    id: str(body.id) ?? '',
    model: str(body.model) ?? '',
    parts,
    finish: FINISH_FROM_MESSAGES[str(body.stop_reason) ?? ''] ?? 'other',
  }
  const seq = str(body.stop_sequence)
  if (seq) res.stopSequence = seq
  const usage = parseMessagesUsage(body.usage)
  if (usage) res.usage = usage
  return res
}

/** Anthropic `input_tokens` excludes cache reads and writes; the IR includes them. */
export function parseMessagesUsage(u: unknown): IRUsage | undefined {
  if (!isObj(u)) return undefined
  const fresh = num(u.input_tokens) ?? 0
  const cacheRead = num(u.cache_read_input_tokens)
  const cacheWrite = num(u.cache_creation_input_tokens)
  const usage: IRUsage = { input: fresh + (cacheRead ?? 0) + (cacheWrite ?? 0), output: num(u.output_tokens) ?? 0 }
  put(usage, 'cacheRead', cacheRead)
  put(usage, 'cacheWrite', cacheWrite)
  return usage
}

export function emitMessagesUsage(u: IRUsage, log: LossLog): Obj {
  if (u.reasoning) log.drop('usage.reasoning', 'usage', 'Messages does not break out reasoning tokens; they stay counted in output_tokens')
  const cacheRead = u.cacheRead ?? 0
  const cacheWrite = u.cacheWrite ?? 0
  return {
    input_tokens: Math.max(0, u.input - cacheRead - cacheWrite),
    output_tokens: u.output,
    cache_creation_input_tokens: cacheWrite,
    cache_read_input_tokens: cacheRead,
  }
}

export function emitMessagesStopReason(finish: IRFinish, stopSequence: string | null | undefined, log: LossLog): string {
  switch (finish) {
    case 'stop':
      return stopSequence ? 'stop_sequence' : 'end_turn'
    case 'length':
      return 'max_tokens'
    case 'tool_calls':
      return 'tool_use'
    case 'refusal':
      return 'refusal'
    case 'pause':
      return 'pause_turn'
    case 'content_filter':
      log.approx('finish_reason', 'finish_reason', 'content_filter reported as refusal')
      return 'refusal'
    default:
      log.approx('finish_reason', 'finish_reason', `stop reason "${finish}" has no Messages equivalent; reported as end_turn`)
      return 'end_turn'
  }
}

export function emitMessagesResponse(res: IRResponse, log: LossLog): Obj {
  const content: Obj[] = []
  res.parts.forEach((p, i) => {
    const at = p.src ?? `parts[${i}]`
    if (p.type === 'text') content.push({ type: 'text', text: p.text })
    else if (p.type === 'refusal') {
      content.push({ type: 'text', text: p.text })
      log.approx('content.refusal', at, 'refusal message returned as plain text')
    } else if (p.type === 'tool_call') {
      const input = parseArgs(p.arguments)
      if (input === undefined) log.approx('tools', `${at}.arguments`, 'tool call arguments are not a JSON object; returned as {}')
      content.push({ type: 'tool_use', id: p.id, name: p.name, input: input ?? {} })
    } else if (p.type === 'reasoning') {
      if (p.redacted !== undefined) content.push({ type: 'redacted_thinking', data: p.redacted })
      else if (p.signature !== undefined) content.push({ type: 'thinking', thinking: p.text, signature: p.signature })
      else log.drop('content.reasoning', at, 'reasoning without an Anthropic signature cannot be returned as a thinking block')
    }
  })

  const stop = emitMessagesStopReason(res.finish, res.stopSequence, log)

  const body: Obj = {
    id: res.id,
    type: 'message',
    role: 'assistant',
    model: res.model,
    content,
    stop_reason: stop,
    stop_sequence: res.stopSequence ?? null,
  }
  if (res.usage) body.usage = emitMessagesUsage(res.usage, log)
  return body
}

export type { IRText }
