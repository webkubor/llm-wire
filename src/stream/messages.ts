/** Anthropic Messages streams: message_start, content_block_start/delta/stop, message_delta, message_stop, plus ping and error. */
import type { IRFinish, IRUsage } from '../ir'
import type { LossLog } from '../loss'
import { emitMessagesStopReason, emitMessagesUsage, FINISH_FROM_MESSAGES, parseMessagesUsage } from '../protocols/messages'
import { isObj, num, parseArgs, str, type Obj } from '../util'
import { ParserBase, type IRPartKind, type IRStreamEvent, type StreamEmitter } from './events'
import type { SSEEvent } from './sse'

const ERROR_TYPES = new Set([
  'invalid_request_error', 'authentication_error', 'billing_error', 'permission_error', 'not_found_error',
  'request_too_large', 'rate_limit_error', 'timeout_error', 'api_error', 'overloaded_error',
])

export class MessagesStreamParser extends ParserBase {
  private readonly blocks = new Map<number, number>()
  private readonly inputs = new Map<number, string>()
  private usage: Obj = {}

  protected handle(ev: SSEEvent, at: string): void {
    const d = ev.data
    if (!isObj(d)) {
      this.once('unknown:event', () => this.log.drop('unknown:event', at, 'event data is not a JSON object'))
      return
    }
    const type = str(d.type) ?? ev.event ?? ''
    const bi = num(d.index) ?? 0
    switch (type) {
      case 'message_start': {
        const m = isObj(d.message) ? d.message : {}
        if (isObj(m.usage)) this.usage = { ...m.usage }
        this.start(str(m.id) ?? '', str(m.model) ?? '', undefined, parseMessagesUsage(m.usage))
        return
      }
      case 'content_block_start': {
        const b = isObj(d.content_block) ? d.content_block : {}
        const path = `${at}.content_block`
        let p: number | undefined
        if (b.type === 'text') {
          p = this.openPart('text', path)
          this.delta(p, str(b.text) ?? '')
          if (Array.isArray(b.citations) && b.citations.length > 0) this.dropCitations(path)
        } else if (b.type === 'tool_use') {
          p = this.openPart('tool_call', path, { id: str(b.id) ?? '', name: str(b.name) ?? '' })
          // Kept so a tool call with no input_json_delta still yields its input (normally `{}`).
          this.inputs.set(p, JSON.stringify(isObj(b.input) ? b.input : {}))
        } else if (b.type === 'thinking') {
          p = this.openPart('reasoning', path)
          this.delta(p, str(b.thinking) ?? '')
        } else if (b.type === 'redacted_thinking') {
          p = this.openPart('reasoning', path, { redacted: str(b.data) ?? '' })
        } else if (b.type === 'server_tool_use' || (typeof b.type === 'string' && b.type.endsWith('_tool_result'))) {
          this.log.drop('tools.hosted', path, `server tool block "${b.type}" ran on Anthropic and has no portable equivalent`)
        } else {
          this.log.drop(`unknown:${String(b.type)}`, path, 'content block type is not converted')
        }
        if (p !== undefined) this.blocks.set(bi, p)
        return
      }
      case 'content_block_delta': {
        const p = this.blocks.get(bi)
        const delta = isObj(d.delta) ? d.delta : {}
        if (p === undefined) return
        if (delta.type === 'text_delta') this.delta(p, str(delta.text) ?? '')
        else if (delta.type === 'input_json_delta') this.delta(p, str(delta.partial_json) ?? '')
        else if (delta.type === 'thinking_delta') this.delta(p, str(delta.thinking) ?? '')
        else if (delta.type === 'signature_delta') {
          if (this.isOpen(p) && typeof delta.signature === 'string') this.out.push({ type: 'signature', index: p, signature: delta.signature })
        } else if (delta.type === 'citations_delta') this.dropCitations(`${at}.delta`)
        else this.once(`unknown:${String(delta.type)}`, () => this.log.drop(`unknown:${String(delta.type)}`, `${at}.delta`, 'content block delta type is not converted'))
        return
      }
      case 'content_block_stop': {
        const p = this.blocks.get(bi)
        if (p === undefined) return
        const input = this.inputs.get(p)
        if (input !== undefined && (this.text.get(p) ?? '') === '') this.delta(p, input)
        this.closePart(p)
        return
      }
      case 'message_delta': {
        const delta = isObj(d.delta) ? d.delta : {}
        if (isObj(d.usage)) for (const [k, v] of Object.entries(d.usage)) if (v !== null) this.usage[k] = v
        const usage = parseMessagesUsage(this.usage)
        const reason = str(delta.stop_reason)
        if (reason !== undefined) {
          const e: IRStreamEvent & { type: 'finish' } = { type: 'finish', finish: FINISH_FROM_MESSAGES[reason] ?? 'other' }
          const seq = str(delta.stop_sequence)
          if (seq) e.stopSequence = seq
          this.finish(e)
        }
        if (usage && isObj(d.usage)) this.out.push({ type: 'usage', usage })
        return
      }
      case 'message_stop':
        return this.terminate()
      case 'ping':
        return
      case 'error': {
        const err = isObj(d.error) ? d.error : {}
        return this.fail(str(err.message) ?? 'error', str(err.type), at)
      }
      default:
        this.once(`unknown:${type}`, () => this.log.drop(`unknown:${type}`, at, 'stream event type is not converted'))
    }
  }

  private dropCitations(at: string): void {
    this.once('annotations', () => this.log.drop('annotations', at, 'citations/annotations are not converted'))
  }
}

interface Block {
  kind: IRPartKind
  /** Output block index, or -1 while a thinking block is held back waiting for its signature. */
  out: number
  src: string
  text: string
  signature?: string
  redacted?: string
}

export class MessagesStreamEmitter implements StreamEmitter {
  private next = 0
  private readonly blocks = new Map<number, Block>()
  private finish: IRFinish = 'other'
  private stopSequence?: string
  private usage?: IRUsage
  private failed = false

  constructor(private readonly log: LossLog) {}

  push(e: IRStreamEvent): SSEEvent[] {
    switch (e.type) {
      case 'start': {
        if (e.usage) this.usage = e.usage
        let usage: Obj
        if (this.usage) usage = emitMessagesUsage(this.usage, this.log)
        else {
          this.log.defaulted('usage', 'message_start.message.usage', 'the source reports usage only at the end; message_start carries 0 and message_delta carries the totals')
          usage = { input_tokens: 0, output_tokens: 0 }
        }
        const message = { id: e.id, type: 'message', role: 'assistant', model: e.model, content: [], stop_reason: null, stop_sequence: null, usage }
        return [ev('message_start', { message })]
      }
      case 'part_start':
        return this.partStart(e)
      case 'delta': {
        const b = this.blocks.get(e.index)
        if (!b) return []
        b.text += e.text
        if (b.out < 0) return []
        if (b.kind === 'tool_call') return [ev('content_block_delta', { index: b.out, delta: { type: 'input_json_delta', partial_json: e.text } })]
        return [ev('content_block_delta', { index: b.out, delta: { type: 'text_delta', text: e.text } })]
      }
      case 'signature': {
        const b = this.blocks.get(e.index)
        if (b) b.signature = (b.signature ?? '') + e.signature
        return []
      }
      case 'part_end':
        return this.partEnd(e.index)
      case 'usage':
        this.usage = e.usage
        return []
      case 'finish':
        this.finish = e.finish
        if (e.stopSequence) this.stopSequence = e.stopSequence
        return []
      case 'error': {
        this.failed = true
        let type = e.code ?? 'api_error'
        if (!ERROR_TYPES.has(type)) {
          if (e.code !== undefined) this.log.approx('stream.error', e.src, `error code "${e.code}" has no Messages error type; reported as api_error`)
          type = 'api_error'
        }
        return [ev('error', { error: { type, message: e.message } })]
      }
      case 'end': {
        if (this.failed) return []
        const stop = emitMessagesStopReason(this.finish, this.stopSequence, this.log)
        let usage: Obj
        if (this.usage) usage = emitMessagesUsage(this.usage, this.log)
        else {
          this.log.defaulted('usage', 'usage.output_tokens', 'the source stream reported no usage; output_tokens set to 0')
          usage = { output_tokens: 0 }
        }
        return [ev('message_delta', { delta: { stop_reason: stop, stop_sequence: this.stopSequence ?? null }, usage }), ev('message_stop', {})]
      }
      default:
        return []
    }
  }

  private partStart(e: IRStreamEvent & { type: 'part_start' }): SSEEvent[] {
    const b: Block = { kind: e.kind, out: -1, src: e.src, text: '' }
    this.blocks.set(e.index, b)
    if (e.kind === 'reasoning') {
      if (e.redacted !== undefined) b.redacted = e.redacted
      return []
    }
    b.out = this.next++
    if (e.kind === 'refusal') this.log.approx('content.refusal', e.src, 'refusal message returned as plain text')
    const block = e.kind === 'tool_call' ? { type: 'tool_use', id: e.id ?? '', name: e.name ?? '', input: {} } : { type: 'text', text: '' }
    return [ev('content_block_start', { index: b.out, content_block: block })]
  }

  private partEnd(index: number): SSEEvent[] {
    const b = this.blocks.get(index)
    if (!b) return []
    this.blocks.delete(index)
    if (b.kind !== 'reasoning') {
      if (b.kind === 'tool_call' && b.text !== '' && parseArgs(b.text) === undefined) {
        this.log.approx('tools', `${b.src}.arguments`, 'tool call arguments are not a JSON object; the streamed input_json will not parse')
      }
      return [ev('content_block_stop', { index: b.out })]
    }
    // Thinking is held until its end because only a signed (or redacted) block may be returned.
    const i = this.next
    if (b.redacted !== undefined) {
      this.next++
      return [ev('content_block_start', { index: i, content_block: { type: 'redacted_thinking', data: b.redacted } }), ev('content_block_stop', { index: i })]
    }
    if (b.signature === undefined) {
      this.log.drop('content.reasoning', b.src, 'reasoning without an Anthropic signature cannot be returned as a thinking block')
      return []
    }
    this.next++
    return [
      ev('content_block_start', { index: i, content_block: { type: 'thinking', thinking: '' } }),
      ev('content_block_delta', { index: i, delta: { type: 'thinking_delta', thinking: b.text } }),
      ev('content_block_delta', { index: i, delta: { type: 'signature_delta', signature: b.signature } }),
      ev('content_block_stop', { index: i }),
    ]
  }
}

function ev(type: string, body: Obj): SSEEvent {
  return { event: type, data: { type, ...body } }
}
