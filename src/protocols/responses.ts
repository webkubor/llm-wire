/**
 * OpenAI Responses (POST /v1/responses).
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
  IRToolCall,
  IRToolChoice,
  IRToolResult,
  IRUsage,
} from '../ir'
import type { LossLog } from '../loss'
import { dropSampling, objectSchema, openaiRules, openaiSettings } from '../openai'
import { effortFromBudget } from './chat'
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
  type Obj,
} from '../util'

const KNOWN_REQUEST = new Set([
  'model', 'input', 'instructions', 'max_output_tokens', 'temperature', 'top_p', 'tools', 'tool_choice',
  'parallel_tool_calls', 'text', 'reasoning', 'stream', 'stream_options', 'store', 'previous_response_id',
  'metadata', 'user', 'safety_identifier', 'service_tier', 'truncation', 'include', 'top_logprobs',
  'background', 'prompt_cache_key', 'conversation',
])

const RESPONSES_ONLY: Record<string, string> = {
  previous_response_id: 'server-side conversation state cannot be carried; resend the full history instead',
  conversation: 'server-side conversation state cannot be carried; resend the full history instead',
  truncation: 'automatic context truncation has no equivalent',
  background: 'background mode has no equivalent',
}

const LOGPROBS_INCLUDE = 'message.output_text.logprobs'

export function parseResponsesRequest(body: Obj, log: LossLog): IRRequest {
  reportUnknown(body, KNOWN_REQUEST, '', log)
  for (const [key, reason] of Object.entries(RESPONSES_ONLY)) {
    if (body[key] !== undefined) log.drop(key, key, reason)
  }

  const messages: IRMessage[] = []
  const instructions = str(body.instructions)
  if (instructions) messages.push({ role: 'system', content: [{ type: 'text', text: instructions }], src: 'instructions' })
  if (typeof body.input === 'string') messages.push({ role: 'user', content: [{ type: 'text', text: body.input, src: 'input' }], src: 'input' })
  else parseInputItems(asArray(body.input), messages, log)

  const ir: IRRequest = { model: str(body.model) ?? '', messages }
  put(ir, 'maxTokens', num(body.max_output_tokens))
  put(ir, 'temperature', num(body.temperature))
  put(ir, 'topP', num(body.top_p))
  put(ir, 'topLogprobs', num(body.top_logprobs))
  put(ir, 'stream', bool(body.stream))

  const include = asArray(body.include).filter((s): s is string => typeof s === 'string')
  if (include.includes(LOGPROBS_INCLUDE)) ir.logprobs = true
  const otherInclude = include.filter((s) => s !== LOGPROBS_INCLUDE)
  if (otherInclude.length > 0) log.drop('include', 'include', `include values ${otherInclude.join(', ')} have no equivalent`)

  if (Array.isArray(body.tools)) ir.tools = parseTools(body.tools, log)
  const choice = parseToolChoice(body.tool_choice, log)
  if (choice) ir.toolChoice = choice
  put(ir, 'parallelToolCalls', bool(body.parallel_tool_calls))

  if (isObj(body.text)) {
    const fmt = body.text.format
    if (isObj(fmt)) {
      if (fmt.type === 'text') ir.responseFormat = { type: 'text' }
      else if (fmt.type === 'json_object') ir.responseFormat = { type: 'json_object' }
      else if (fmt.type === 'json_schema') {
        ir.responseFormat = { type: 'json_schema', schema: isObj(fmt.schema) ? fmt.schema : {} }
        put(ir.responseFormat, 'name', str(fmt.name))
        put(ir.responseFormat, 'description', str(fmt.description))
        put(ir.responseFormat, 'strict', bool(fmt.strict))
      }
    }
    put(ir, 'verbosity', str(body.text.verbosity))
  }
  if (isObj(body.reasoning)) {
    const effort = str(body.reasoning.effort)
    const summary = str(body.reasoning.summary)
    ir.reasoning = {}
    if (effort !== undefined) {
      ir.reasoning.effort = effort
      if (effort === 'none') ir.reasoning.enabled = false
    }
    if (summary !== undefined) ir.reasoning.summary = summary
  }

  put(ir, 'user', str(body.user))
  put(ir, 'safetyIdentifier', str(body.safety_identifier))
  if (isObj(body.metadata)) ir.metadata = body.metadata as Record<string, string>
  put(ir, 'store', bool(body.store))
  put(ir, 'serviceTier', str(body.service_tier))
  put(ir, 'promptCacheKey', str(body.prompt_cache_key))
  return ir
}

function lastAssistant(messages: IRMessage[]): IRMessage {
  const last = messages[messages.length - 1]
  if (last && last.role === 'assistant') return last
  const m: IRMessage = { role: 'assistant', content: [] }
  messages.push(m)
  return m
}

function parseInputItems(items: unknown[], messages: IRMessage[], log: LossLog): void {
  items.forEach((item, i) => {
    const path = `input[${i}]`
    if (!isObj(item)) return
    const type = str(item.type) ?? (item.role !== undefined ? 'message' : undefined)

    if (type === 'message') {
      const role = str(item.role)
      if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'developer') {
        log.drop(`unknown:${String(role)}`, `${path}.role`, 'unsupported message role')
        return
      }
      const content = parseMessageContent(item.content, `${path}.content`, log)
      if (role === 'assistant') lastAssistant(messages).content.push(...content)
      else messages.push({ role, content, src: path })
      return
    }
    if (type === 'function_call') {
      lastAssistant(messages).content.push({
        type: 'tool_call',
        src: path,
        id: str(item.call_id) ?? '',
        name: str(item.name) ?? '',
        arguments: str(item.arguments) ?? '',
      })
      return
    }
    if (type === 'function_call_output') {
      const result: IRToolResult = {
        type: 'tool_result',
        src: path,
        id: str(item.call_id) ?? '',
        content: typeof item.output === 'string'
          ? (item.output === '' ? [] : [{ type: 'text', text: item.output }])
          : (parseMessageContent(item.output, `${path}.output`, log).filter((p) => p.type === 'text' || p.type === 'image') as Array<IRText | IRImage>),
      }
      const last = messages[messages.length - 1]
      if (last && last.role === 'tool') last.content.push(result)
      else messages.push({ role: 'tool', content: [result] })
      return
    }
    if (type === 'reasoning') {
      log.drop('content.reasoning', path, 'OpenAI reasoning items are opaque to other providers')
      return
    }
    log.drop(`unknown:${String(type)}`, path, 'unsupported input item type')
  })
}

function parseMessageContent(content: unknown, path: string, log: LossLog): IRPart[] {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  const out: IRPart[] = []
  asArray(content).forEach((p, j) => {
    if (!isObj(p)) return
    const at = `${path}[${j}]`
    if ((p.type === 'input_text' || p.type === 'output_text') && typeof p.text === 'string') {
      out.push({ type: 'text', text: p.text, src: at })
    } else if (p.type === 'refusal' && typeof p.refusal === 'string') {
      out.push({ type: 'refusal', text: p.refusal, src: at })
    } else if (p.type === 'input_image') {
      if (typeof p.image_url === 'string') out.push(tag(imageFromUrl(p.image_url, str(p.detail)), at))
      else log.drop('content.image', at, 'images referenced by file_id cannot be carried')
    } else if (p.type === 'input_file') {
      log.drop('content.file', at, 'file input is not converted in this version')
    } else if (p.type === 'input_audio') {
      log.drop('content.audio', at, 'audio input is not converted')
    } else log.drop(`unknown:${String(p.type)}`, at, 'unsupported content part')
  })
  return out
}

function parseTools(tools: unknown[], log: LossLog): IRTool[] {
  const out: IRTool[] = []
  tools.forEach((t, i) => {
    if (!isObj(t)) return
    if (t.type !== 'function') {
      log.drop('tools.hosted', `tools[${i}]`, `hosted tool "${String(t.type)}" runs on OpenAI and has no portable equivalent`)
      return
    }
    const tool: IRTool = {
      name: str(t.name) ?? '',
      parameters: isObj(t.parameters) ? t.parameters : { type: 'object', properties: {} },
    }
    put(tool, 'description', str(t.description))
    // Responses defaults `strict` to true; make that explicit in the IR.
    tool.strict = bool(t.strict) ?? true
    out.push(tool)
  })
  return out
}

function parseToolChoice(v: unknown, log: LossLog): IRToolChoice | undefined {
  if (v === 'auto' || v === 'none' || v === 'required') return { type: v }
  if (isObj(v)) {
    if (v.type === 'function' && typeof v.name === 'string') return { type: 'tool', name: v.name }
    log.drop('tool_choice', 'tool_choice', `tool_choice type "${String(v.type)}" has no equivalent`)
  }
  return undefined
}

/** The effort the source asks for, before checking what the model accepts. */
function responsesEffort(ir: IRRequest, log: LossLog): string | undefined {
  const r = ir.reasoning
  if (r?.effort !== undefined) return r.effort
  if (r?.enabled === false) {
    if (!openaiRules(ir.model)) log.approx('reasoning', 'thinking', '"thinking disabled" mapped to effort "none", which older models reject')
    return 'none'
  }
  if (r?.budgetTokens === undefined) return undefined
  const effort = effortFromBudget(r.budgetTokens)
  log.approx('reasoning', 'thinking.budget_tokens', `token budget ${r.budgetTokens} mapped to effort "${effort}"`)
  return effort
}

export function emitResponsesRequest(source: IRRequest, log: LossLog): Obj {
  const settings = openaiSettings(source, 'responses', responsesEffort(source, log), log)
  const ir = settings.reasoning ? dropSampling(source, log) : source
  const body: Obj = { model: ir.model, input: emitInputItems(ir.messages, log) }
  if (ir.maxTokens !== undefined && ir.maxTokens < 16) log.approx('max_tokens', 'max_tokens', `Responses needs at least 16 output tokens; ${ir.maxTokens} was raised to 16`)
  put(body, 'max_output_tokens', ir.maxTokens === undefined ? undefined : Math.max(16, ir.maxTokens))
  put(body, 'temperature', ir.temperature)
  put(body, 'top_p', ir.topP)
  if (ir.topK !== undefined) log.drop('top_k', 'top_k', 'top-k sampling has no equivalent')
  if (ir.stop !== undefined && ir.stop.length > 0) log.drop('stop', 'stop', 'Responses has no stop sequences')
  if (ir.n !== undefined && ir.n > 1) log.drop('n', 'n', `Responses returns one candidate; ${ir.n} were requested`)
  if (ir.logprobs) body.include = [LOGPROBS_INCLUDE]
  put(body, 'top_logprobs', ir.topLogprobs)
  put(body, 'stream', ir.stream)

  const hasTools = ir.tools !== undefined && ir.tools.length > 0
  if (ir.tools && hasTools) {
    body.tools = ir.tools.map((t) => {
      const out: Obj = { type: 'function', name: t.name }
      put(out, 'description', t.description)
      out.parameters = objectSchema(t.parameters)
      out.strict = t.strict ?? false
      return out
    })
    if (ir.tools.some((t) => t.strict === undefined)) {
      log.defaulted('tools.strict', 'tools[].strict', 'Responses enforces strict schemas unless told otherwise; set strict:false to keep the source behaviour')
    }
  }
  if (!hasTools && (ir.toolChoice?.type === 'required' || ir.toolChoice?.type === 'tool')) {
    log.drop('tool_choice', 'tool_choice', 'OpenAI rejects tool_choice when the request has no tools')
  }
  if (hasTools && ir.toolChoice) {
    body.tool_choice = ir.toolChoice.type === 'tool' ? { type: 'function', name: ir.toolChoice.name } : ir.toolChoice.type
  }
  if (hasTools) put(body, 'parallel_tool_calls', ir.parallelToolCalls)

  const text: Obj = {}
  const rf = ir.responseFormat
  if (rf) {
    if (rf.type === 'json_schema') {
      const fmt: Obj = { type: 'json_schema', name: rf.name ?? 'response' }
      put(fmt, 'description', rf.description)
      fmt.schema = rf.schema
      put(fmt, 'strict', rf.strict)
      text.format = fmt
    } else text.format = { type: rf.type }
  }
  put(text, 'verbosity', ir.verbosity)
  if (Object.keys(text).length > 0) body.text = text

  const reasoning: Obj = {}
  put(reasoning, 'effort', settings.effort)
  if (openaiRules(ir.model)?.efforts.length === 0) {
    if (ir.reasoning?.summary !== undefined) log.drop('reasoning.summary', 'reasoning.summary', `${ir.model} does not reason`)
  } else put(reasoning, 'summary', ir.reasoning?.summary)
  if (Object.keys(reasoning).length > 0) body.reasoning = reasoning

  put(body, 'user', ir.user)
  put(body, 'safety_identifier', ir.safetyIdentifier)
  put(body, 'metadata', ir.metadata)
  if (ir.store === undefined) {
    body.store = false
    log.defaulted('store', 'store', 'Responses stores conversations by default; the source protocol does not, so store:false is set explicitly')
  } else body.store = ir.store
  put(body, 'service_tier', ir.serviceTier)
  put(body, 'prompt_cache_key', ir.promptCacheKey)
  return body
}

function emitInputItems(messages: IRMessage[], log: LossLog): Obj[] {
  const out: Obj[] = []
  messages.forEach((m, i) => {
    const path = m.src ?? `messages[${i}]`
    if (m.role === 'system' || m.role === 'developer' || m.role === 'user') {
      const content: Obj[] = []
      for (const p of m.content) {
        if (p.type === 'text') content.push({ type: 'input_text', text: p.text })
        else if (p.type === 'image') {
          const img: Obj = { type: 'input_image', image_url: imageToUrl(p) }
          put(img, 'detail', p.detail)
          content.push(img)
        }
      }
      if (content.length > 0) out.push({ type: 'message', role: m.role, content })
      return
    }
    if (m.role === 'tool') {
      m.content.forEach((p, j) => {
        if (p.type !== 'tool_result') return
        if (p.isError) log.drop('tool_result.is_error', `${p.src ?? `${path}.content[${j}]`}.is_error`, 'Responses function outputs have no error flag')
        const output = p.content.some((c) => c.type === 'image')
          ? p.content.map((c) => (c.type === 'text' ? { type: 'input_text', text: c.text } : { type: 'input_image', image_url: imageToUrl(c) }))
          : joinText(p.content)
        out.push({ type: 'function_call_output', call_id: p.id, output })
      })
      return
    }
    // assistant: keep the original order of text and tool calls
    let buffer = ''
    const flush = (): void => {
      if (buffer !== '') out.push({ type: 'message', role: 'assistant', content: buffer })
      buffer = ''
    }
    m.content.forEach((p, j) => {
      if (p.type === 'text') buffer += p.text
      else if (p.type === 'tool_call') {
        flush()
        out.push({ type: 'function_call', call_id: p.id, name: p.name, arguments: p.arguments })
      } else if (p.type === 'reasoning') {
        log.drop('content.reasoning', p.src ?? `${path}.content[${j}]`, 'Responses cannot replay reasoning produced by another provider')
      } else if (p.type === 'refusal') {
        log.drop('content.refusal', p.src ?? `${path}.content[${j}]`, 'assistant refusals in history are not replayed')
      }
    })
    flush()
  })
  return out
}

// ---------------------------------------------------------------- responses

export function parseResponsesResponse(body: Obj, log: LossLog): IRResponse {
  const parts: IRPart[] = []
  let hasCall = false
  asArray(body.output).forEach((item, i) => {
    if (!isObj(item)) return
    const path = `output[${i}]`
    if (item.type === 'message') {
      asArray(item.content).forEach((c, j) => {
        if (!isObj(c)) return
        if (c.type === 'output_text' && typeof c.text === 'string') {
          parts.push({ type: 'text', text: c.text, src: `${path}.content[${j}]` })
          if (asArray(c.annotations).length > 0) log.drop('annotations', `${path}.content[${j}].annotations`, 'citations/annotations are not converted')
          if (asArray(c.logprobs).length > 0) log.drop('logprobs', `${path}.content[${j}].logprobs`, 'logprobs are not converted in this version')
        } else if (c.type === 'refusal' && typeof c.refusal === 'string') parts.push({ type: 'refusal', text: c.refusal, src: `${path}.content[${j}]` })
        else log.drop(`unknown:${String(c.type)}`, `${path}.content[${j}]`, 'unsupported output content')
      })
    } else if (item.type === 'function_call') {
      hasCall = true
      parts.push({ type: 'tool_call', src: path, id: str(item.call_id) ?? '', name: str(item.name) ?? '', arguments: str(item.arguments) ?? '' })
    } else if (item.type === 'reasoning') {
      const text = asArray(item.summary)
        .map((s) => (isObj(s) && typeof s.text === 'string' ? s.text : ''))
        .join('\n\n')
      if (text !== '') parts.push({ type: 'reasoning', text, src: path })
    } else if (typeof item.type === 'string' && item.type.endsWith('_call')) {
      log.drop('tools.hosted', path, `hosted tool output "${item.type}" ran on OpenAI and has no portable equivalent`)
    } else log.drop(`unknown:${String(item.type)}`, path, 'output item type is not converted')
  })

  const reason = isObj(body.incomplete_details) ? str(body.incomplete_details.reason) : undefined
  const finish = parseResponsesFinish(str(body.status), reason, hasCall)
  const res: IRResponse = { id: str(body.id) ?? '', model: str(body.model) ?? '', parts, finish }
  put(res, 'created', num(body.created_at))
  const usage = parseResponsesUsage(body.usage)
  if (usage) res.usage = usage
  return res
}

export function parseResponsesFinish(status: string | undefined, reason: string | undefined, hasCall: boolean): IRFinish {
  if (status === 'incomplete') return reason === 'content_filter' ? 'content_filter' : 'length'
  if (status === 'failed' || status === 'cancelled') return 'error'
  return hasCall ? 'tool_calls' : 'stop'
}

export function parseResponsesUsage(u: unknown): IRUsage | undefined {
  if (!isObj(u)) return undefined
  const usage: IRUsage = { input: num(u.input_tokens) ?? 0, output: num(u.output_tokens) ?? 0 }
  const id = isObj(u.input_tokens_details) ? u.input_tokens_details : {}
  const od = isObj(u.output_tokens_details) ? u.output_tokens_details : {}
  put(usage, 'cacheRead', num(id.cached_tokens))
  put(usage, 'reasoning', num(od.reasoning_tokens))
  return usage
}

export function emitResponsesUsage(u: IRUsage, log: LossLog): Obj {
  if (u.cacheWrite) log.drop('usage.cache_write', 'usage.cache_creation_input_tokens', 'Responses usage has no cache-write field; the tokens stay counted in input_tokens')
  return {
    input_tokens: u.input,
    input_tokens_details: { cached_tokens: u.cacheRead ?? 0 },
    output_tokens: u.output,
    output_tokens_details: { reasoning_tokens: u.reasoning ?? 0 },
    total_tokens: u.input + u.output,
  }
}

export function emitResponsesStatus(finish: IRFinish, log: LossLog): { status: string; incomplete: Obj | null } {
  switch (finish) {
    case 'length':
      return { status: 'incomplete', incomplete: { reason: 'max_output_tokens' } }
    case 'content_filter':
      return { status: 'incomplete', incomplete: { reason: 'content_filter' } }
    case 'refusal':
      log.approx('finish_reason', 'stop_reason', 'model refusal reported as incomplete/content_filter')
      return { status: 'incomplete', incomplete: { reason: 'content_filter' } }
    case 'error':
      return { status: 'failed', incomplete: null }
    case 'pause':
    case 'other':
      log.approx('finish_reason', 'finish_reason', `stop reason "${finish}" has no Responses equivalent; reported as completed`)
      return { status: 'completed', incomplete: null }
    default:
      return { status: 'completed', incomplete: null }
  }
}

export function emitResponsesResponse(res: IRResponse, log: LossLog, now: number): Obj {
  const output: Obj[] = []
  let text: Obj[] = []
  let n = 0
  const flush = (): void => {
    if (text.length > 0) output.push({ type: 'message', id: `msg_${res.id}_${n++}`, status: 'completed', role: 'assistant', content: text })
    text = []
  }
  res.parts.forEach((p, i) => {
    if (p.type === 'text') text.push({ type: 'output_text', text: p.text, annotations: [] })
    else if (p.type === 'refusal') text.push({ type: 'refusal', refusal: p.text })
    else if (p.type === 'tool_call') {
      flush()
      output.push({ type: 'function_call', id: `fc_${res.id}_${n++}`, call_id: p.id, name: p.name, arguments: p.arguments, status: 'completed' })
    } else if (p.type === 'reasoning') {
      flush()
      output.push({ type: 'reasoning', id: `rs_${res.id}_${n++}`, summary: p.text === '' ? [] : [{ type: 'summary_text', text: p.text }] })
      log.approx('content.reasoning', p.src ?? `parts[${i}]`, 'provider thinking exposed as a reasoning summary; signature/encrypted content is not carried')
    }
  })
  flush()

  const { status, incomplete } = emitResponsesStatus(res.finish, log)
  if (res.stopSequence) log.drop('stop_sequence', 'stop_sequence', 'Responses does not report which stop sequence matched')

  const body: Obj = {
    id: res.id,
    object: 'response',
    created_at: res.created ?? now,
    status,
    incomplete_details: incomplete,
    model: res.model,
    output,
  }
  if (res.usage) body.usage = emitResponsesUsage(res.usage, log)
  return body
}

export type { IRToolCall }
