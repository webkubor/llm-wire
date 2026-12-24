/** OpenAI Responses streams: typed events (`response.created` … `response.completed`), each with a `sequence_number`. */
import type { IRFinish, IRUsage } from '../ir'
import type { LossLog } from '../loss'
import { emitResponsesStatus, emitResponsesUsage, parseResponsesFinish, parseResponsesUsage } from '../protocols/responses'
import { isObj, num, str, type Obj } from '../util'
import { ParserBase, type IRPartKind, type IRStreamEvent, type StreamEmitter } from './events'
import type { SSEEvent } from './sse'

export class ResponsesStreamParser extends ParserBase {
  private readonly parts = new Map<string, number>()
  private readonly reasoning = new Map<string, number>()
  private readonly skipped = new Set<string>()
  private hasCall = false

  protected handle(ev: SSEEvent, at: string): void {
    const d = ev.data
    if (!isObj(d)) {
      this.once('unknown:event', () => this.log.drop('unknown:event', at, 'event data is not a JSON object'))
      return
    }
    const type = str(d.type) ?? ev.event ?? ''
    const itemId = str(d.item_id) ?? ''
    const key = `${itemId}#${num(d.content_index) ?? 0}`
    switch (type) {
      case 'response.created':
      case 'response.in_progress':
      case 'response.queued': {
        const r = isObj(d.response) ? d.response : {}
        this.start(str(r.id) ?? '', str(r.model) ?? '', num(r.created_at))
        return
      }
      case 'response.output_item.added': {
        const item = isObj(d.item) ? d.item : {}
        const id = str(item.id) ?? ''
        const path = `${at}.item`
        if (item.type === 'function_call') {
          this.hasCall = true
          const p = this.openPart('tool_call', path, { id: str(item.call_id) ?? '', name: str(item.name) ?? '' })
          this.parts.set(`${id}#0`, p)
          this.delta(p, str(item.arguments) ?? '')
        } else if (item.type === 'message' || item.type === 'reasoning') {
          return
        } else if (typeof item.type === 'string' && item.type.endsWith('_call')) {
          this.skipped.add(id)
          this.log.drop('tools.hosted', path, `hosted tool output "${item.type}" ran on OpenAI and has no portable equivalent`)
        } else {
          this.skipped.add(id)
          this.log.drop(`unknown:${String(item.type)}`, path, 'output item type is not converted')
        }
        return
      }
      case 'response.content_part.added': {
        const part = isObj(d.part) ? d.part : {}
        const kind: IRPartKind | undefined = part.type === 'output_text' ? 'text' : part.type === 'refusal' ? 'refusal' : undefined
        if (!kind) {
          this.log.drop(`unknown:${String(part.type)}`, `${at}.part`, 'unsupported output content')
          this.skipped.add(key)
          return
        }
        const p = this.openPart(kind, `${at}.part`)
        this.parts.set(key, p)
        this.delta(p, kind === 'text' ? (str(part.text) ?? '') : (str(part.refusal) ?? ''))
        return
      }
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        return this.deltaFor(key, str(d.delta))
      case 'response.output_text.done':
        return this.reconcileFor(key, str(d.text))
      case 'response.refusal.done':
        return this.reconcileFor(key, str(d.refusal))
      case 'response.output_text.annotation.added':
        this.once('annotations', () => this.log.drop('annotations', `${at}.annotation`, 'citations/annotations are not converted'))
        return
      case 'response.content_part.done': {
        const p = this.parts.get(key)
        if (p !== undefined) this.closePart(p)
        return
      }
      case 'response.function_call_arguments.delta':
        return this.deltaFor(`${itemId}#0`, str(d.delta))
      case 'response.function_call_arguments.done':
        return this.reconcileFor(`${itemId}#0`, str(d.arguments))
      case 'response.reasoning_summary_part.added': {
        const p = this.reasoning.get(itemId)
        if (p === undefined) this.reasoning.set(itemId, this.openPart('reasoning', at))
        // Matches the non-streaming parser, which joins summary parts with a blank line.
        else if ((this.text.get(p) ?? '') !== '') this.delta(p, '\n\n')
        return
      }
      case 'response.reasoning_summary_text.delta': {
        let p = this.reasoning.get(itemId)
        if (p === undefined) {
          p = this.openPart('reasoning', at)
          this.reasoning.set(itemId, p)
        }
        this.delta(p, str(d.delta) ?? '')
        return
      }
      case 'response.reasoning_text.delta':
        this.once('reasoning_text', () => this.log.drop('content.reasoning', at, 'raw reasoning text is not converted; only reasoning summaries are'))
        return
      case 'response.output_item.done': {
        const item = isObj(d.item) ? d.item : {}
        const id = str(item.id) ?? ''
        if (item.type === 'function_call') this.reconcileFor(`${id}#0`, str(item.arguments))
        for (const [k, p] of this.parts) if (k.startsWith(`${id}#`)) this.closePart(p)
        const r = this.reasoning.get(id)
        if (r !== undefined) this.closePart(r)
        return
      }
      case 'response.completed':
      case 'response.incomplete':
      case 'response.failed': {
        const r = isObj(d.response) ? d.response : {}
        this.start(str(r.id) ?? '', str(r.model) ?? '', num(r.created_at))
        const usage = parseResponsesUsage(r.usage)
        const reason = isObj(r.incomplete_details) ? str(r.incomplete_details.reason) : undefined
        const status = str(r.status) ?? type.slice('response.'.length)
        this.finish({ type: 'finish', finish: parseResponsesFinish(status, reason, this.hasCall) })
        if (usage) this.out.push({ type: 'usage', usage })
        return this.terminate()
      }
      case 'error':
        return this.fail(str(d.message) ?? 'error', str(d.code) ?? undefined, at)
      default:
        if (type.startsWith('response.') && this.skipped.has(itemId)) return
        if (/^response\.(?:content_part|output_item|reasoning_summary_(?:part|text))\.done$|^response\.reasoning_text\.done$/.test(type)) return
        this.once(`unknown:${type}`, () => this.log.drop(`unknown:${type}`, at, 'stream event type is not converted'))
    }
  }

  private deltaFor(key: string, text: string | undefined): void {
    const p = this.parts.get(key)
    if (p !== undefined && text !== undefined) this.delta(p, text)
  }

  private reconcileFor(key: string, full: string | undefined): void {
    const p = this.parts.get(key)
    if (p !== undefined) this.reconcile(p, full)
  }
}

interface OpenItem {
  index: number
  item: Obj
  kind: IRPartKind | 'message'
  text: string
  content: Obj[]
}

export class ResponsesStreamEmitter implements StreamEmitter {
  private seq = 0
  private id = ''
  private model = ''
  private created: number
  private readonly output: Obj[] = []
  private message?: OpenItem
  private readonly items = new Map<number, OpenItem>()
  private finish: IRFinish = 'other'
  private stopSequence?: string
  private usage?: IRUsage
  private failed = false
  private n = 0
  private nextOut = 0

  constructor(
    private readonly log: LossLog,
    now: number,
  ) {
    this.created = now
  }

  private ev(type: string, body: Obj): SSEEvent {
    return { event: type, data: { type, sequence_number: this.seq++, ...body } }
  }

  private response(status: string, extra: Obj = {}): Obj {
    return { id: this.id, object: 'response', created_at: this.created, status, error: null, incomplete_details: null, model: this.model, output: this.output.filter(Boolean), usage: null, ...extra }
  }

  push(e: IRStreamEvent): SSEEvent[] {
    const out: SSEEvent[] = []
    switch (e.type) {
      case 'start':
        this.id = e.id
        this.model = e.model
        if (e.created !== undefined) this.created = e.created
        if (e.usage) this.usage = e.usage
        out.push(this.ev('response.created', { response: this.response('in_progress') }))
        out.push(this.ev('response.in_progress', { response: this.response('in_progress') }))
        break
      case 'part_start':
        this.partStart(e, out)
        break
      case 'delta':
        this.partDelta(e.index, e.text, out)
        break
      case 'part_end':
        this.partEnd(e.index, out)
        break
      case 'usage':
        this.usage = e.usage
        break
      case 'finish':
        this.closeMessage(out)
        this.finish = e.finish
        if (e.stopSequence) this.stopSequence = e.stopSequence
        break
      case 'error':
        this.failed = true
        out.push(this.ev('error', { code: e.code ?? null, message: e.message, param: null }))
        break
      case 'end': {
        if (this.failed) break
        this.closeMessage(out)
        const { status, incomplete } = emitResponsesStatus(this.finish, this.log)
        if (this.stopSequence) this.log.drop('stop_sequence', 'stop_sequence', 'Responses does not report which stop sequence matched')
        const extra: Obj = { incomplete_details: incomplete }
        if (this.usage) extra.usage = emitResponsesUsage(this.usage, this.log)
        const type = status === 'incomplete' ? 'response.incomplete' : status === 'failed' ? 'response.failed' : 'response.completed'
        out.push(this.ev(type, { response: this.response(status, extra) }))
        break
      }
    }
    return out
  }

  private addItem(item: Obj, kind: OpenItem['kind'], out: SSEEvent[]): OpenItem {
    const open: OpenItem = { index: this.nextOut++, item, kind, text: '', content: [] }
    out.push(this.ev('response.output_item.added', { output_index: open.index, item }))
    return open
  }

  private doneItem(open: OpenItem, done: Obj, out: SSEEvent[]): void {
    out.push(this.ev('response.output_item.done', { output_index: open.index, item: done }))
    this.output[open.index] = done
  }

  private partStart(e: IRStreamEvent & { type: 'part_start' }, out: SSEEvent[]): void {
    if (e.kind === 'text' || e.kind === 'refusal') {
      this.message ??= this.addItem({ id: `msg_${this.id}_${this.n++}`, type: 'message', status: 'in_progress', role: 'assistant', content: [] }, 'message', out)
      const m = this.message
      m.text = ''
      const part = e.kind === 'text' ? { type: 'output_text', text: '', annotations: [] } : { type: 'refusal', refusal: '' }
      out.push(this.ev('response.content_part.added', { item_id: m.item.id, output_index: m.index, content_index: m.content.length, part }))
      this.items.set(e.index, { ...m, kind: e.kind })
      return
    }
    this.closeMessage(out)
    if (e.kind === 'tool_call') {
      const item = { id: `fc_${this.id}_${this.n++}`, type: 'function_call', status: 'in_progress', arguments: '', call_id: e.id ?? '', name: e.name ?? '' }
      this.items.set(e.index, this.addItem(item, 'tool_call', out))
      return
    }
    const item = { id: `rs_${this.id}_${this.n++}`, type: 'reasoning', summary: [] }
    const open = this.addItem(item, 'reasoning', out)
    this.items.set(e.index, open)
    this.log.approx('content.reasoning', e.src, 'provider thinking exposed as a reasoning summary; signature/encrypted content is not carried')
    out.push(this.ev('response.reasoning_summary_part.added', { item_id: item.id, output_index: open.index, summary_index: 0, part: { type: 'summary_text', text: '' } }))
  }

  private partDelta(index: number, text: string, out: SSEEvent[]): void {
    const open = this.items.get(index)
    if (!open) return
    open.text += text
    const at = { item_id: open.item.id, output_index: open.index }
    if (open.kind === 'text') out.push(this.ev('response.output_text.delta', { ...at, content_index: this.message?.content.length ?? 0, delta: text, logprobs: [] }))
    else if (open.kind === 'refusal') out.push(this.ev('response.refusal.delta', { ...at, content_index: this.message?.content.length ?? 0, delta: text }))
    else if (open.kind === 'tool_call') out.push(this.ev('response.function_call_arguments.delta', { ...at, delta: text }))
    else out.push(this.ev('response.reasoning_summary_text.delta', { ...at, summary_index: 0, delta: text }))
  }

  private partEnd(index: number, out: SSEEvent[]): void {
    const open = this.items.get(index)
    if (!open) return
    this.items.delete(index)
    const at = { item_id: open.item.id, output_index: open.index }
    if (open.kind === 'text' || open.kind === 'refusal') {
      const m = this.message as OpenItem
      const ci = m.content.length
      if (open.kind === 'text') {
        out.push(this.ev('response.output_text.done', { ...at, content_index: ci, text: open.text, logprobs: [] }))
        m.content.push({ type: 'output_text', text: open.text, annotations: [] })
      } else {
        out.push(this.ev('response.refusal.done', { ...at, content_index: ci, refusal: open.text }))
        m.content.push({ type: 'refusal', refusal: open.text })
      }
      out.push(this.ev('response.content_part.done', { ...at, content_index: ci, part: m.content[ci] }))
    } else if (open.kind === 'tool_call') {
      out.push(this.ev('response.function_call_arguments.done', { ...at, arguments: open.text }))
      this.doneItem(open, { ...open.item, status: 'completed', arguments: open.text }, out)
    } else {
      const part = { type: 'summary_text', text: open.text }
      out.push(this.ev('response.reasoning_summary_text.done', { ...at, summary_index: 0, text: open.text }))
      out.push(this.ev('response.reasoning_summary_part.done', { ...at, summary_index: 0, part }))
      this.doneItem(open, { ...open.item, summary: open.text === '' ? [] : [part] }, out)
    }
  }

  /** Text and refusal parts share one message item until something else starts, as in the non-streaming emitter. */
  private closeMessage(out: SSEEvent[]): void {
    const m = this.message
    if (!m) return
    for (const [i, open] of this.items) if (open.kind === 'text' || open.kind === 'refusal') this.partEnd(i, out)
    this.message = undefined
    this.doneItem(m, { ...m.item, status: 'completed', content: m.content }, out)
  }
}
