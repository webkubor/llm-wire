/** Hub events between a protocol's stream parser and another protocol's stream emitter (see docs/streaming.md). */
import type { IRFinish, IRUsage } from '../ir'
import type { LossLog } from '../loss'
import type { SSEEvent } from './sse'

export type IRPartKind = 'text' | 'refusal' | 'reasoning' | 'tool_call'

export type IRStreamEvent =
  | { type: 'start'; id: string; model: string; created?: number; usage?: IRUsage }
  | { type: 'part_start'; index: number; kind: IRPartKind; src: string; id?: string; name?: string; redacted?: string }
  | { type: 'delta'; index: number; text: string }
  | { type: 'signature'; index: number; signature: string }
  | { type: 'part_end'; index: number }
  | { type: 'usage'; usage: IRUsage }
  | { type: 'finish'; finish: IRFinish; stopSequence?: string }
  /** `truncated`: the source ended without its terminal event; otherwise the source sent an error. */
  | { type: 'error'; message: string; code?: string; truncated?: boolean; src: string }
  | { type: 'end' }

export interface StreamEmitter {
  push(e: IRStreamEvent): SSEEvent[]
}

export interface StreamParser {
  push(ev: SSEEvent, i: number): IRStreamEvent[]
  /** True once the source protocol's terminal event (or an error event) was seen. */
  readonly terminated: boolean
}

/** Bookkeeping shared by the three stream parsers: part numbering, open parts, one-time loss reports. */
export abstract class ParserBase implements StreamParser {
  terminated = false
  protected out: IRStreamEvent[] = []
  protected readonly text = new Map<number, string>()
  protected readonly kinds = new Map<number, IRPartKind>()
  private started = false
  private finished = false
  private next = 0
  private readonly open: number[] = []
  private readonly reported = new Set<string>()

  constructor(protected readonly log: LossLog) {}

  push(ev: SSEEvent, i: number): IRStreamEvent[] {
    this.out = []
    if (!this.terminated) this.handle(ev, `events[${i}]`)
    return this.out
  }

  protected abstract handle(ev: SSEEvent, at: string): void

  protected start(id: string, model: string, created?: number, usage?: IRUsage): void {
    if (this.started) return
    this.started = true
    const e: IRStreamEvent = { type: 'start', id, model }
    if (created !== undefined) e.created = created
    if (usage !== undefined) e.usage = usage
    this.out.push(e)
  }

  protected openPart(kind: IRPartKind, src: string, extra: { id?: string; name?: string; redacted?: string } = {}): number {
    this.start('', '')
    const index = this.next++
    this.open.push(index)
    this.kinds.set(index, kind)
    this.text.set(index, '')
    this.out.push({ type: 'part_start', index, kind, src, ...extra })
    return index
  }

  protected delta(index: number, text: string): void {
    if (text === '' || !this.open.includes(index)) return
    this.text.set(index, (this.text.get(index) ?? '') + text)
    this.out.push({ type: 'delta', index, text })
  }

  /** Emits whatever part of `full` has not been streamed yet, for sources that repeat the full value in a `done` event. */
  protected reconcile(index: number, full: string | undefined): void {
    const seen = this.text.get(index) ?? ''
    if (full !== undefined && full.startsWith(seen)) this.delta(index, full.slice(seen.length))
  }

  protected isOpen(index: number): boolean {
    return this.open.includes(index)
  }

  protected closePart(index: number): void {
    const k = this.open.indexOf(index)
    if (k < 0) return
    this.open.splice(k, 1)
    this.out.push({ type: 'part_end', index })
  }

  protected closeAll(): void {
    for (const index of [...this.open]) this.closePart(index)
  }

  protected finish(e: IRStreamEvent & { type: 'finish' }): void {
    this.closeAll()
    this.finished = true
    this.out.push(e)
  }

  protected terminate(): void {
    this.start('', '')
    if (!this.finished) this.finish({ type: 'finish', finish: 'other' })
    this.out.push({ type: 'end' })
    this.terminated = true
  }

  protected fail(message: string, code: string | undefined, src: string): void {
    this.start('', '')
    const e: IRStreamEvent = { type: 'error', message, src }
    if (code !== undefined) e.code = code
    this.out.push(e)
    this.terminated = true
  }

  /** Report a loss once per stream, not once per chunk. */
  protected once(key: string, report: () => void): void {
    if (this.reported.has(key)) return
    this.reported.add(key)
    report()
  }
}
