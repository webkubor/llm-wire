/**
 * OpenAI Chat Completions (POST /v1/chat/completions).
 */
import type {
  IRFinish,
  IRMessage,
  IRPart,
  IRRequest,
  IRResponse,
  IRResponseFormat,
  IRTool,
  IRToolChoice,
  IRToolResult,
  IRUsage,
} from '../ir'
import type { LossLog } from '../loss'
import { dropSampling, objectSchema, openaiRules, openaiSettings } from '../openai'
import {
  asArray,
  bool,
  imageFromUrl,
  imageToUrl,
  isObj,
  joinText,
  num,
  put,
  reportUnknown,
  str,
  tag,
  textParts,
  type Obj,
} from '../util'

const KNOWN_REQUEST = new Set([
  'model', 'messages', 'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'stop', 'n',
  'seed', 'presence_penalty', 'frequency_penalty', 'logit_bias', 'logprobs', 'top_logprobs', 'stream',
  'stream_options', 'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'reasoning_effort',
  'verbosity', 'user', 'safety_identifier', 'metadata', 'store', 'service_tier', 'prompt_cache_key',
  'modalities', 'audio', 'prediction', 'web_search_options', 'functions', 'function_call',
])

/** Chat-only request fields that no other supported protocol can express. */
const CHAT_ONLY: Record<string, string> = {
  seed: 'deterministic sampling seed has no equivalent',
  presence_penalty: 'presence penalty has no equivalent',
  frequency_penalty: 'frequency penalty has no equivalent',
  logit_bias: 'token logit bias has no equivalent',
  modalities: 'output modalities (audio output) have no equivalent',
  audio: 'audio output settings have no equivalent',
  prediction: 'predicted outputs have no equivalent',
  web_search_options: 'Chat web search options have no equivalent; configure a hosted search tool on the target instead',
}

export function parseChatRequest(body: Obj, log: LossLog): IRRequest {
  reportUnknown(body, KNOWN_REQUEST, '', log)
  for (const [key, reason] of Object.entries(CHAT_ONLY)) {
    if (body[key] !== undefined) log.drop(key, key, reason)
  }
  if (body.functions !== undefined || body.function_call !== undefined) {
    log.drop('tools', body.functions !== undefined ? 'functions' : 'function_call', 'legacy `functions`/`function_call` are not converted; use `tools`/`tool_choice`')
  }

  const ir: IRRequest = { model: str(body.model) ?? '', messages: parseChatMessages(body.messages, log) }
  put(ir, 'maxTokens', num(body.max_completion_tokens) ?? num(body.max_tokens))
  put(ir, 'temperature', num(body.temperature))
  put(ir, 'topP', num(body.top_p))
  if (typeof body.stop === 'string') ir.stop = [body.stop]
  else if (Array.isArray(body.stop)) ir.stop = body.stop.filter((s): s is string => typeof s === 'string')
  put(ir, 'n', num(body.n))
  put(ir, 'logprobs', bool(body.logprobs))
  put(ir, 'topLogprobs', num(body.top_logprobs))
  put(ir, 'stream', bool(body.stream))

  if (Array.isArray(body.tools)) ir.tools = parseChatTools(body.tools, log)
  const choice = parseChatToolChoice(body.tool_choice)
  if (choice) ir.toolChoice = choice
  put(ir, 'parallelToolCalls', bool(body.parallel_tool_calls))
  const rf = parseChatResponseFormat(body.response_format)
  if (rf) ir.responseFormat = rf
  put(ir, 'verbosity', str(body.verbosity))
  const effort = str(body.reasoning_effort)
  if (effort !== undefined) ir.reasoning = effort === 'none' ? { effort, enabled: false } : { effort }

  put(ir, 'user', str(body.user))
  put(ir, 'safetyIdentifier', str(body.safety_identifier))
  if (isObj(body.metadata)) ir.metadata = body.metadata as Record<string, string>
  put(ir, 'store', bool(body.store))
  put(ir, 'serviceTier', str(body.service_tier))
  put(ir, 'promptCacheKey', str(body.prompt_cache_key))
  return ir
}

function parseChatMessages(raw: unknown, log: LossLog): IRMessage[] {
  const out: IRMessage[] = []
  asArray(raw).forEach((m, i) => {
    const path = `messages[${i}]`
    if (!isObj(m)) return
    const role = str(m.role)
    if (m.name !== undefined) log.drop('message.name', `${path}.name`, 'participant names have no equivalent')

    if (role === 'system' || role === 'developer') {
      out.push({ role, content: textParts(m.content), src: path })
      return
    }
    if (role === 'tool') {
      const result: IRToolResult = {
        src: path,
        type: 'tool_result',
        id: str(m.tool_call_id) ?? '',
        content: textParts(m.content),
      }
      const last = out[out.length - 1]
      if (last && last.role === 'tool') last.content.push(result)
      else out.push({ role: 'tool', content: [result] })
      return
    }
    if (role === 'user') {
      out.push({ role: 'user', content: parseUserContent(m.content, `${path}.content`, log), src: path })
      return
    }
    if (role === 'assistant') {
      const content: IRPart[] = []
      if (typeof m.content === 'string') {
        if (m.content !== '') content.push({ type: 'text', text: m.content, src: `${path}.content` })
      } else {
        asArray(m.content).forEach((p, j) => {
          if (!isObj(p)) return
          if (p.type === 'text' && typeof p.text === 'string') content.push({ type: 'text', text: p.text, src: `${path}.content[${j}]` })
          else if (p.type === 'refusal' && typeof p.refusal === 'string') content.push({ type: 'refusal', text: p.refusal, src: `${path}.content[${j}]` })
          else log.drop(`unknown:${String(p.type)}`, `${path}.content[${j}]`, 'unsupported assistant content part')
        })
      }
      if (typeof m.refusal === 'string') content.push({ type: 'refusal', text: m.refusal, src: `${path}.refusal` })
      if (typeof m.reasoning_content === 'string' && m.reasoning_content !== '') {
        content.unshift({ type: 'reasoning', text: m.reasoning_content, src: `${path}.reasoning_content` })
      }
      asArray(m.tool_calls).forEach((tc, j) => {
        if (!isObj(tc)) return
        const fn = isObj(tc.function) ? tc.function : undefined
        if (tc.type !== undefined && tc.type !== 'function') {
          log.drop('tools', `${path}.tool_calls[${j}]`, `tool call type "${String(tc.type)}" is not supported`)
          return
        }
        content.push({
          type: 'tool_call',
          src: `${path}.tool_calls[${j}]`,
          id: str(tc.id) ?? '',
          name: str(fn?.name) ?? '',
          arguments: str(fn?.arguments) ?? '',
        })
      })
      if (m.function_call !== undefined) log.drop('tools', `${path}.function_call`, 'legacy function_call is not converted')
      if (m.audio !== undefined) log.drop('content.audio', `${path}.audio`, 'assistant audio has no equivalent')
      out.push({ role: 'assistant', content, src: path })
      return
    }
    log.drop(`unknown:${String(role)}`, `${path}.role`, 'unsupported message role')
  })
  return out
}

function parseUserContent(content: unknown, path: string, log: LossLog): IRPart[] {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  const out: IRPart[] = []
  asArray(content).forEach((p, j) => {
    if (!isObj(p)) return
    const at = `${path}[${j}]`
    if (p.type === 'text' && typeof p.text === 'string') out.push({ type: 'text', text: p.text, src: at })
    else if (p.type === 'image_url' && isObj(p.image_url) && typeof p.image_url.url === 'string') {
      out.push(tag(imageFromUrl(p.image_url.url, str(p.image_url.detail)), at))
    } else if (p.type === 'input_audio') log.drop('content.audio', at, 'audio input is not converted')
    else if (p.type === 'file') log.drop('content.file', at, 'file input is not converted in this version')
    else log.drop(`unknown:${String(p.type)}`, at, 'unsupported content part')
  })
  return out
}

function parseChatTools(tools: unknown[], log: LossLog): IRTool[] {
  const out: IRTool[] = []
  tools.forEach((t, i) => {
    if (!isObj(t)) return
    if (t.type !== 'function' || !isObj(t.function)) {
      log.drop('tools.hosted', `tools[${i}]`, `tool type "${String(t.type)}" is not a function tool`)
      return
    }
    const fn = t.function
    const tool: IRTool = {
      name: str(fn.name) ?? '',
      parameters: isObj(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
    }
    put(tool, 'description', str(fn.description))
    put(tool, 'strict', bool(fn.strict))
    out.push(tool)
  })
  return out
}

function parseChatToolChoice(v: unknown): IRToolChoice | undefined {
  if (v === 'auto' || v === 'none' || v === 'required') return { type: v }
  if (isObj(v) && isObj(v.function) && typeof v.function.name === 'string') return { type: 'tool', name: v.function.name }
  return undefined
}

function parseChatResponseFormat(v: unknown): IRResponseFormat | undefined {
  if (!isObj(v)) return undefined
  if (v.type === 'text') return { type: 'text' }
  if (v.type === 'json_object') return { type: 'json_object' }
  if (v.type === 'json_schema' && isObj(v.json_schema)) {
    const js = v.json_schema
    const rf: IRResponseFormat = { type: 'json_schema', schema: isObj(js.schema) ? js.schema : {} }
    put(rf, 'name', str(js.name))
    put(rf, 'description', str(js.description))
    put(rf, 'strict', bool(js.strict))
    return rf
  }
  return undefined
}

export interface ChatEmitOptions {
  /** Which field carries the output limit. Default `max_completion_tokens`. */
  chatMaxTokensField?: 'max_tokens' | 'max_completion_tokens'
}

export function emitChatRequest(source: IRRequest, log: LossLog, opts: ChatEmitOptions = {}): Obj {
  const settings = openaiSettings(source, 'chat', chatEffort(source, log), log)
  const ir = settings.reasoning ? dropSampling(source, log) : source
  const body: Obj = { model: ir.model, messages: emitChatMessages(ir.messages, log) }
  put(body, opts.chatMaxTokensField ?? 'max_completion_tokens', ir.maxTokens)
  put(body, 'temperature', ir.temperature)
  put(body, 'top_p', ir.topP)
  if (ir.topK !== undefined) log.drop('top_k', 'top_k', 'top-k sampling has no equivalent')
  if (ir.stop !== undefined && ir.stop.length > 0) {
    if (ir.stop.length > 4) log.approx('stop', 'stop', `Chat Completions accepts 4 stop sequences; the first 4 of ${ir.stop.length} were kept`)
    body.stop = ir.stop.slice(0, 4)
  }
  put(body, 'n', ir.n)
  put(body, 'logprobs', ir.logprobs)
  put(body, 'top_logprobs', ir.topLogprobs)
  if (ir.stream) {
    body.stream = true
    body.stream_options = { include_usage: true }
    log.defaulted('stream_options', 'stream_options.include_usage', 'Chat streams omit usage unless asked; the source protocol always reports it')
  } else put(body, 'stream', ir.stream)

  const hasTools = ir.tools !== undefined && ir.tools.length > 0
  if (ir.tools && hasTools) {
    body.tools = ir.tools.map((t) => {
      const fn: Obj = { name: t.name }
      put(fn, 'description', t.description)
      fn.parameters = objectSchema(t.parameters)
      put(fn, 'strict', t.strict)
      return { type: 'function', function: fn }
    })
  }
  if (!hasTools && (ir.toolChoice?.type === 'required' || ir.toolChoice?.type === 'tool')) {
    log.drop('tool_choice', 'tool_choice', 'OpenAI rejects tool_choice when the request has no tools')
  }
  if (hasTools && ir.toolChoice) {
    body.tool_choice =
      ir.toolChoice.type === 'tool' ? { type: 'function', function: { name: ir.toolChoice.name } } : ir.toolChoice.type
  }
  if (hasTools) put(body, 'parallel_tool_calls', ir.parallelToolCalls)
  if (ir.responseFormat) {
    const rf = ir.responseFormat
    if (rf.type === 'json_schema') {
      const js: Obj = { name: rf.name ?? 'response' }
      put(js, 'description', rf.description)
      js.schema = rf.schema
      put(js, 'strict', rf.strict)
      body.response_format = { type: 'json_schema', json_schema: js }
    } else body.response_format = { type: rf.type }
  }
  put(body, 'verbosity', ir.verbosity)

  if (settings.effort !== undefined) body.reasoning_effort = settings.effort

  put(body, 'user', ir.user)
  put(body, 'safety_identifier', ir.safetyIdentifier)
  put(body, 'metadata', ir.metadata)
  put(body, 'store', ir.store)
  put(body, 'service_tier', ir.serviceTier)
  put(body, 'prompt_cache_key', ir.promptCacheKey)
  return body
}

/** The effort the source asks for, before checking what the model accepts. */
function chatEffort(ir: IRRequest, log: LossLog): string | undefined {
  const r = ir.reasoning
  if (r?.summary !== undefined) log.drop('reasoning.summary', 'reasoning.summary', 'Chat Completions does not return reasoning summaries')
  if (r?.effort !== undefined) return r.effort
  if (r?.enabled === false) {
    if (openaiRules(ir.model)) return 'none'
    log.drop('reasoning', 'thinking', 'cannot express "thinking disabled" without an effort level')
    return undefined
  }
  if (r?.budgetTokens === undefined) return undefined
  const effort = effortFromBudget(r.budgetTokens)
  log.approx('reasoning', 'thinking.budget_tokens', `token budget ${r.budgetTokens} mapped to reasoning_effort "${effort}"`)
  return effort
}

export function effortFromBudget(budget: number): string {
  if (budget <= 2048) return 'low'
  if (budget <= 8192) return 'medium'
  return 'high'
}

function emitChatMessages(messages: IRMessage[], log: LossLog): Obj[] {
  const out: Obj[] = []
  messages.forEach((m, i) => {
    const path = m.src ?? `messages[${i}]`
    if (m.role === 'system' || m.role === 'developer') {
      out.push({ role: m.role, content: joinText(m.content) })
      return
    }
    if (m.role === 'tool') {
      m.content.forEach((p, j) => {
        if (p.type !== 'tool_result') return
        if (p.content.some((c) => c.type === 'image')) {
          log.drop('tool_result.image', p.src ?? `${path}.content[${j}]`, 'Chat tool messages carry text only')
        }
        if (p.isError) log.drop('tool_result.is_error', `${p.src ?? `${path}.content[${j}]`}.is_error`, 'Chat tool messages have no error flag')
        out.push({ role: 'tool', tool_call_id: p.id, content: joinText(p.content) })
      })
      return
    }
    if (m.role === 'user') {
      const hasImage = m.content.some((p) => p.type === 'image')
      if (!hasImage) {
        out.push({ role: 'user', content: joinText(m.content) })
        return
      }
      const parts: Obj[] = []
      for (const p of m.content) {
        if (p.type === 'text') parts.push({ type: 'text', text: p.text })
        else if (p.type === 'image') {
          const image_url: Obj = { url: imageToUrl(p) }
          put(image_url, 'detail', p.detail)
          parts.push({ type: 'image_url', image_url })
        }
      }
      out.push({ role: 'user', content: parts })
      return
    }
    // assistant
    const msg: Obj = { role: 'assistant' }
    const text = joinText(m.content)
    msg.content = text === '' ? null : text
    const refusal = m.content.filter((p) => p.type === 'refusal').map((p) => (p as { text: string }).text).join('')
    if (refusal !== '') msg.refusal = refusal
    const calls = m.content.filter((p) => p.type === 'tool_call')
    if (calls.length > 0) {
      msg.tool_calls = calls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.arguments },
      }))
    }
    m.content.forEach((p, j) => {
      if (p.type === 'reasoning') log.drop('content.reasoning', p.src ?? `${path}.content[${j}]`, 'Chat Completions cannot replay reasoning/thinking')
    })
    // Without text or tool calls (a turn that was only thinking) there is nothing Chat would accept.
    if (msg.content === null && refusal === '' && calls.length === 0) return
    out.push(msg)
  })
  return out
}

// ---------------------------------------------------------------- responses

export const FINISH_FROM_CHAT: Record<string, IRFinish> = {
  stop: 'stop',
  length: 'length',
  tool_calls: 'tool_calls',
  function_call: 'tool_calls',
  content_filter: 'content_filter',
}

export function parseChatResponse(body: Obj, log: LossLog): IRResponse {
  const choices = asArray(body.choices)
  if (choices.length > 1) log.drop('n', 'choices', `only the first of ${choices.length} choices is converted`)
  const choice = isObj(choices[0]) ? choices[0] : {}
  const msg = isObj(choice.message) ? choice.message : {}
  const parts: IRPart[] = []
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content !== '') {
    parts.push({ type: 'reasoning', text: msg.reasoning_content, src: 'choices[0].message.reasoning_content' })
  }
  if (typeof msg.content === 'string' && msg.content !== '') parts.push({ type: 'text', text: msg.content, src: 'choices[0].message.content' })
  if (typeof msg.refusal === 'string' && msg.refusal !== '') parts.push({ type: 'refusal', text: msg.refusal, src: 'choices[0].message.refusal' })
  for (const [k, tc] of asArray(msg.tool_calls).entries()) {
    if (!isObj(tc)) continue
    const fn = isObj(tc.function) ? tc.function : {}
    parts.push({ type: 'tool_call', src: `choices[0].message.tool_calls[${k}]`, id: str(tc.id) ?? '', name: str(fn.name) ?? '', arguments: str(fn.arguments) ?? '' })
  }
  if (choice.logprobs !== undefined && choice.logprobs !== null) {
    log.drop('logprobs', 'choices[0].logprobs', 'logprobs are not converted in this version')
  }
  const res: IRResponse = {
    id: str(body.id) ?? '',
    model: str(body.model) ?? '',
    parts,
    finish: FINISH_FROM_CHAT[str(choice.finish_reason) ?? ''] ?? 'other',
  }
  put(res, 'created', num(body.created))
  const usage = parseChatUsage(body.usage)
  if (usage) res.usage = usage
  return res
}

export function parseChatUsage(u: unknown): IRUsage | undefined {
  if (!isObj(u)) return undefined
  const usage: IRUsage = { input: num(u.prompt_tokens) ?? 0, output: num(u.completion_tokens) ?? 0 }
  const pd = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : {}
  const cd = isObj(u.completion_tokens_details) ? u.completion_tokens_details : {}
  put(usage, 'cacheRead', num(pd.cached_tokens))
  put(usage, 'reasoning', num(cd.reasoning_tokens))
  return usage
}

export function emitChatUsage(u: IRUsage, log: LossLog): Obj {
  if (u.cacheWrite) log.drop('usage.cache_write', 'usage.cache_creation_input_tokens', 'Chat usage has no cache-write field; the tokens stay counted in prompt_tokens')
  const out: Obj = {
    prompt_tokens: u.input,
    completion_tokens: u.output,
    total_tokens: u.input + u.output,
  }
  if (u.cacheRead !== undefined) out.prompt_tokens_details = { cached_tokens: u.cacheRead }
  if (u.reasoning !== undefined) out.completion_tokens_details = { reasoning_tokens: u.reasoning }
  return out
}

export function emitChatFinish(finish: IRFinish, log: LossLog): string {
  switch (finish) {
    case 'stop':
    case 'length':
    case 'tool_calls':
    case 'content_filter':
      return finish
    case 'refusal':
      log.approx('finish_reason', 'finish_reason', 'model refusal reported as content_filter')
      return 'content_filter'
    default:
      log.approx('finish_reason', 'finish_reason', `stop reason "${finish}" has no Chat equivalent; reported as stop`)
      return 'stop'
  }
}

export function emitChatResponse(res: IRResponse, log: LossLog, now: number): Obj {
  const message: Obj = { role: 'assistant' }
  const text = joinText(res.parts)
  message.content = text === '' ? null : text
  const refusal = res.parts.filter((p) => p.type === 'refusal').map((p) => (p as { text: string }).text).join('')
  if (refusal !== '') message.refusal = refusal
  const calls = res.parts.filter((p) => p.type === 'tool_call')
  if (calls.length > 0) {
    message.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.name, arguments: c.arguments } }))
  }
  res.parts.forEach((p, i) => {
    if (p.type === 'reasoning') log.drop('content.reasoning', p.src ?? `parts[${i}]`, 'Chat responses have no standard reasoning field')
  })

  const finish = emitChatFinish(res.finish, log)
  if (res.stopSequence) log.drop('stop_sequence', 'stop_sequence', 'Chat does not report which stop sequence matched')

  const body: Obj = {
    id: res.id,
    object: 'chat.completion',
    created: res.created ?? now,
    model: res.model,
    choices: [{ index: 0, message, logprobs: null, finish_reason: finish }],
  }
  if (res.usage) body.usage = emitChatUsage(res.usage, log)
  return body
}
