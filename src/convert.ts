import type { IRRequest, IRResponse, Protocol } from './ir'
import { PROTOCOLS } from './ir'
import { enforceStrict, LossLog, type Loss, type StrictOption } from './loss'
import { emitChatRequest, emitChatResponse, parseChatRequest, parseChatResponse, type ChatEmitOptions } from './protocols/chat'
import { emitMessagesRequest, emitMessagesResponse, parseMessagesRequest, parseMessagesResponse, type MessagesEmitOptions } from './protocols/messages'
import { emitResponsesRequest, emitResponsesResponse, parseResponsesRequest, parseResponsesResponse } from './protocols/responses'
import { isObj, type Obj } from './util'

export interface ConvertOptions extends ChatEmitOptions, MessagesEmitOptions {
  from: Protocol
  to: Protocol
  /** `true`: any drop/approximation throws `LossError`. An array: only those param ids throw. */
  strict?: StrictOption
  /** Override the target model name. */
  model?: string
}

export interface ConvertResponseOptions {
  from: Protocol
  to: Protocol
  strict?: StrictOption
  /** Unix seconds used when the source has no creation time. Defaults to now. */
  now?: number
}

export interface ConvertResult<T = Obj> {
  body: T
  losses: Loss[]
}

function assertProtocol(p: unknown, which: string): asserts p is Protocol {
  if (!PROTOCOLS.includes(p as Protocol)) {
    throw new TypeError(`llm-wire: unknown ${which} protocol "${String(p)}"; expected one of ${PROTOCOLS.join(', ')}`)
  }
}

function assertBody(body: unknown): asserts body is Obj {
  if (!isObj(body)) throw new TypeError('llm-wire: body must be a JSON object')
}

export function parseRequest(protocol: Protocol, body: unknown, log = new LossLog()): IRRequest {
  assertProtocol(protocol, 'source')
  assertBody(body)
  if (protocol === 'chat') return parseChatRequest(body, log)
  if (protocol === 'responses') return parseResponsesRequest(body, log)
  return parseMessagesRequest(body, log)
}

export function emitRequest(protocol: Protocol, ir: IRRequest, log = new LossLog(), opts: ChatEmitOptions & MessagesEmitOptions = {}): Obj {
  assertProtocol(protocol, 'target')
  if (protocol === 'chat') return emitChatRequest(ir, log, opts)
  if (protocol === 'responses') return emitResponsesRequest(ir, log)
  return emitMessagesRequest(ir, log, opts)
}

export function parseResponse(protocol: Protocol, body: unknown, log = new LossLog()): IRResponse {
  assertProtocol(protocol, 'source')
  assertBody(body)
  if (protocol === 'chat') return parseChatResponse(body, log)
  if (protocol === 'responses') return parseResponsesResponse(body, log)
  return parseMessagesResponse(body, log)
}

export function emitResponse(protocol: Protocol, res: IRResponse, log = new LossLog(), now = Math.floor(Date.now() / 1000)): Obj {
  assertProtocol(protocol, 'target')
  if (protocol === 'chat') return emitChatResponse(res, log, now)
  if (protocol === 'responses') return emitResponsesResponse(res, log, now)
  return emitMessagesResponse(res, log)
}

/** Convert a request body. Same-protocol conversion is a lossless copy. */
export function convertRequest(body: unknown, opts: ConvertOptions): ConvertResult {
  if (opts.from === opts.to) {
    assertProtocol(opts.from, 'source')
    assertBody(body)
    const copy = structuredClone(body)
    if (opts.model !== undefined) copy.model = opts.model
    return { body: copy, losses: [] }
  }
  const log = new LossLog()
  const ir = parseRequest(opts.from, body, log)
  if (opts.model !== undefined) ir.model = opts.model
  const out = emitRequest(opts.to, ir, log, opts)
  enforceStrict(log.items, opts.strict)
  return { body: out, losses: log.items }
}

/** Convert a non-streaming response body (upstream protocol → caller protocol). */
export function convertResponse(body: unknown, opts: ConvertResponseOptions): ConvertResult {
  if (opts.from === opts.to) {
    assertProtocol(opts.from, 'source')
    assertBody(body)
    return { body: structuredClone(body), losses: [] }
  }
  const log = new LossLog()
  const ir = parseResponse(opts.from, body, log)
  const out = emitResponse(opts.to, ir, log, opts.now)
  enforceStrict(log.items, opts.strict)
  return { body: out, losses: log.items }
}

/** Header value listing params that did not survive, e.g. for `X-LLM-Wire-Dropped`. */
export function lossHeader(losses: Loss[]): string {
  const ids = new Set(losses.filter((l) => l.action !== 'defaulted').map((l) => l.param))
  return [...ids].sort().join(', ')
}
