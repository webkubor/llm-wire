import type { IRPartKind, IRStreamEvent } from './events'

type PartStart = IRStreamEvent & { type: 'part_start' }

interface Slot {
  src: number
  start: PartStart
  buf: IRStreamEvent[]
  ended: boolean
  out?: number
}

const splittable = (k: IRPartKind): boolean => k === 'text' || k === 'refusal'

/** Makes every part contiguous, since Chat interleaves parallel tool calls but Responses/Messages cannot (see docs/streaming.md). */
export class Sequencer {
  private next = 0
  private current: Slot | undefined
  private readonly live = new Map<number, Slot>()
  private readonly starts = new Map<number, PartStart>()
  private queue: Slot[] = []

  push(e: IRStreamEvent): IRStreamEvent[] {
    const out: IRStreamEvent[] = []
    switch (e.type) {
      case 'part_start': {
        this.starts.set(e.index, e)
        const slot: Slot = { src: e.index, start: e, buf: [], ended: false }
        this.live.set(e.index, slot)
        this.place(slot, out)
        break
      }
      case 'delta':
      case 'signature': {
        let slot = this.live.get(e.index)
        if (!slot) {
          const start = this.starts.get(e.index)
          if (!start) break
          // More text for a part that was split off: continue it as a new contiguous part.
          slot = { src: e.index, start, buf: [], ended: false }
          this.live.set(e.index, slot)
          this.place(slot, out)
        }
        if (slot === this.current) out.push({ ...e, index: slot.out as number })
        else slot.buf.push(e)
        break
      }
      case 'part_end': {
        const slot = this.live.get(e.index)
        this.starts.delete(e.index)
        if (!slot) break
        this.live.delete(e.index)
        if (slot === this.current) {
          out.push({ type: 'part_end', index: slot.out as number })
          this.current = undefined
          this.drain(out, false)
        } else slot.ended = true
        break
      }
      case 'finish':
      case 'end':
        this.flush(out)
        out.push(e)
        break
      default:
        out.push(e)
    }
    return out
  }

  private place(slot: Slot, out: IRStreamEvent[]): void {
    if (this.current && splittable(this.current.start.kind)) this.suspend(this.current, out)
    if (!this.current) this.open(slot, out)
    else this.queue.push(slot)
  }

  private open(slot: Slot, out: IRStreamEvent[]): void {
    slot.out = this.next++
    this.current = slot
    out.push({ ...slot.start, index: slot.out })
    for (const b of slot.buf) out.push({ ...b, index: slot.out } as IRStreamEvent)
    slot.buf = []
  }

  private suspend(slot: Slot, out: IRStreamEvent[]): void {
    out.push({ type: 'part_end', index: slot.out as number })
    if (this.live.get(slot.src) === slot) this.live.delete(slot.src)
    this.current = undefined
  }

  private drain(out: IRStreamEvent[], all: boolean): void {
    while (!this.current && this.queue.length > 0) {
      const slot = this.queue.shift() as Slot
      this.open(slot, out)
      if (slot.ended) {
        out.push({ type: 'part_end', index: slot.out as number })
        this.current = undefined
      } else if (all || (splittable(slot.start.kind) && this.queue.length > 0)) this.suspend(slot, out)
    }
  }

  private flush(out: IRStreamEvent[]): void {
    if (this.current) {
      const slot = this.current
      this.live.delete(slot.src)
      out.push({ type: 'part_end', index: slot.out as number })
      this.current = undefined
    }
    this.drain(out, true)
    this.live.clear()
    this.starts.clear()
  }
}
