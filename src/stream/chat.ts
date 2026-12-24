/** OpenAI Chat Completions streams: `chat.completion.chunk` objects, then `data: [DONE]`. */
import type { IRFinish, IRUsage } from '../ir'
import type { LossLog } from '../loss'
import { emitChatFinish, emitChatUsage, FINISH_FROM_CHAT, parseChatUsage } from '../protocols/chat'
import { asArray, isObj, num, str, type Obj } from '../util'
import { ParserBase, type IRPartKind, type IRStreamEvent, type StreamEmitter } from './events'
import type { SSEEvent } from './sse'

export class ChatStreamParser extends ParserBase {
  private textPart?: number
  private refusalPart?: number
  private reasoningPart?: number
  private readonly tools = new Map<number, number>()

  protected handle(ev: SSEEvent, at: string): void {
    const d = ev.data
    if (d === '[DONE]') return this.terminate()
    if (!isObj(d)) {
      this.once('unknown:event', () => this.log.drop('unknown:event', at, 'event data is neither a chunk object nor [DONE]'))
      return
    }
    // Not in the API reference, but OpenAI-compatible servers send it; treat it as the error it is.
    if (isObj(d.error)) return this.fail(str(d.error.message) ?? 'error', str(d.error.type) ?? str(d.error.code), at)
    this.start(str(d.id) ?? '', str(d.model) ?? '', num(d.created))

    asArray(d.choices).forEach((c, k) => {
      if (!isObj(c)) return
      const cp = `${at}.choices[${k}]`
      if ((num(c.index) ?? k) !== 0) {
        this.once('n', () => this.log.drop('n', cp, 'only the first choice (index 0) is converted'))
        return
      }
      if (c.logprobs !== undefined && c.logprobs !== null) {
        this.once('logprobs', () => this.log.drop('logprobs', `${cp}.logprobs`, 'logprobs are not converted in this version'))
      }
      const delta = isObj(c.delta) ? c.delta : {}
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') {
        this.reasoningPart ??= this.openPart('reasoning', `${cp}.delta.reasoning_content`)
        this.delta(this.reasoningPart, delta.reasoning_content)
      }
      if (typeof delta.content === 'string' && delta.content !== '') {
        this.textPart ??= this.openPart('text', `${cp}.delta.content`)
        this.delta(this.textPart, delta.content)
      }
      if (typeof delta.refusal === 'string' && delta.refusal !== '') {
        this.refusalPart ??= this.openPart('refusal', `${cp}.delta.refusal`)
        this.delta(this.refusalPart, delta.refusal)
      }
      asArray(delta.tool_calls).forEach((tc, j) => {
        if (!isObj(tc)) return
        const fn = isObj(tc.function) ? tc.function : {}
        const key = num(tc.index) ?? j
        let part = this.tools.get(key)
        if (part === -1) return
        if (part === undefined) {
          if (tc.type !== undefined && tc.type !== 'function') {
            this.tools.set(key, -1)
            this.log.drop('tools', `${cp}.delta.tool_calls[${j}]`, `tool call type "${String(tc.type)}" is not supported`)
            return
          }
          part = this.openPart('tool_call', `${cp}.delta.tool_calls[${j}]`, { id: str(tc.id) ?? '', name: str(fn.name) ?? '' })
          this.tools.set(key, part)
        }
        this.delta(part, str(fn.arguments) ?? '')
      })
      if (delta.function_call !== undefined) {
        this.once('function_call', () => this.log.drop('tools', `${cp}.delta.function_call`, 'legacy function_call is not converted'))
      }
      if (delta.audio !== undefined) this.once('audio', () => this.log.drop('content.audio', `${cp}.delta.audio`, 'assistant audio has no equivalent'))
      const fr = str(c.finish_reason)
      if (fr !== undefined) this.finish({ type: 'finish', finish: FINISH_FROM_CHAT[fr] ?? 'other' })
    })

    const usage = parseChatUsage(d.usage)
    if (usage) this.out.push({ type: 'usage', usage })
  }
}

export interface ChatStreamEmitOptions {
  /** Emit the trailing usage chunk (`choices: []`), as with `stream_options.include_usage`. Default true. */
  includeUsage?: boolean
}

export class ChatStreamEmitter implements StreamEmitter {
  private id = ''
  private model = ''
  private created: number
  private readonly kinds = new Map<number, IRPartKind>()
  private readonly toolIndex = new Map<number, number>()
  private usage?: IRUsage
  private failed = false

  constructor(
    private readonly log: LossLog,
    now: number,
    private readonly opts: ChatStreamEmitOptions = {},
  ) {
    this.created = now
  }

  private chunk(delta: Obj, finish: string | null = null): SSEEvent {
    return {
      data: {
        id: this.id,
        object: 'chat.completion.chunk',
        created: this.created,
        model: this.model,
        choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }],
      },
    }
  }

  push(e: IRStreamEvent): SSEEvent[] {
    switch (e.type) {
      case 'start':
        this.id = e.id
        this.model = e.model
        if (e.created !== undefined) this.created = e.created
        if (e.usage) this.usage = e.usage
        return [this.chunk({ role: 'assistant', content: '' })]
      case 'part_start':
        this.kinds.set(e.index, e.kind)
        if (e.kind === 'reasoning') {
          this.log.drop('content.reasoning', e.src, 'Chat responses have no standard reasoning field')
          return []
        }
        if (e.kind !== 'tool_call') return []
        this.toolIndex.set(e.index, this.toolIndex.size)
        return [this.chunk({ tool_calls: [{ index: this.toolIndex.get(e.index), id: e.id ?? '', type: 'function', function: { name: e.name ?? '', arguments: '' } }] })]
      case 'delta': {
        const kind = this.kinds.get(e.index)
        if (kind === 'text') return [this.chunk({ content: e.text })]
        if (kind === 'refusal') return [this.chunk({ refusal: e.text })]
        if (kind === 'tool_call') return [this.chunk({ tool_calls: [{ index: this.toolIndex.get(e.index), function: { arguments: e.text } }] })]
        return []
      }
      case 'usage':
        this.usage = e.usage
        return []
      case 'finish':
        return [this.finishChunk(e.finish, e.stopSequence)]
      case 'error':
        if (!e.truncated) {
          this.log.approx('stream.error', e.src, 'Chat Completions documents no stream error event; sent as a data: {"error": …} chunk (which the OpenAI SDKs raise on) and no [DONE]')
        }
        this.failed = true
        return [{ data: { error: { message: e.message, type: e.code ?? 'server_error', param: null, code: e.code ?? null } } }]
      case 'end': {
        if (this.failed) return []
        const out: SSEEvent[] = []
        if (this.usage && this.opts.includeUsage !== false) {
          out.push({ data: { id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [], usage: emitChatUsage(this.usage, this.log) } })
        }
        out.push({ data: '[DONE]' })
        return out
      }
      default:
        return []
    }
  }

  private finishChunk(finish: IRFinish, stopSequence: string | undefined): SSEEvent {
    const reason = emitChatFinish(finish, this.log)
    if (stopSequence) this.log.drop('stop_sequence', 'stop_sequence', 'Chat does not report which stop sequence matched')
    return this.chunk({}, reason)
  }
}
