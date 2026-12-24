import type { IRFinish, IRUsage, Protocol } from '../ir'
import { PROTOCOLS } from '../ir'
import { enforceStrict, LossLog, type Loss, type StrictOption } from '../loss'
import { ChatStreamEmitter, ChatStreamParser, type ChatStreamEmitOptions } from './chat'
import type { IRStreamEvent, StreamEmitter, StreamParser } from './events'
import { MessagesStreamEmitter, MessagesStreamParser } from './messages'
import { ResponsesStreamEmitter, ResponsesStreamParser } from './responses'
import { Sequencer } from './sequencer'
import type { SSEEvent } from './sse'

export interface StreamConvertOptions extends ChatStreamEmitOptions {
  from: Protocol
  to: Protocol
  /** `true`: any drop/approximation throws `LossError` from `push`/`end`. An array: only those param ids throw. */
  strict?: StrictOption
  /** Unix seconds used when the source has no creation time. Defaults to now. */
  now?: number
}

export interface StreamError {
  message: string
  code?: string
}

export interface StreamConverter {
  /** Convert one source event; returns zero or more target events. */
  push(event: SSEEvent): SSEEvent[]
  /** Call when the source stream closes. Reports a stream that ended without its terminal event. */
  end(): SSEEvent[]
  readonly losses: Loss[]
  /** True once model output (a text, refusal, reasoning or tool-call delta) has been emitted; after that a fallback would duplicate output. */
  readonly committed: boolean
  /** Normalised usage, once the source reported it. */
  readonly usage: IRUsage | undefined
  /** Stop reason, once the source reported one. `undefined` after `end()` means the stream failed or was cut off. */
  readonly finish: IRFinish | undefined
  /** The source ended without its terminal event (no `[DONE]`, `response.completed`, `message_stop`, …). */
  readonly truncated: boolean
  /** Set when the source sent an error event. */
  readonly error: StreamError | undefined
}

function parser(p: Protocol, log: LossLog): StreamParser {
  if (p === 'chat') return new ChatStreamParser(log)
  if (p === 'responses') return new ResponsesStreamParser(log)
  return new MessagesStreamParser(log)
}

function emitter(p: Protocol, log: LossLog, now: number, opts: ChatStreamEmitOptions): StreamEmitter {
  if (p === 'chat') return new ChatStreamEmitter(log, now, opts)
  if (p === 'responses') return new ResponsesStreamEmitter(log, now)
  return new MessagesStreamEmitter(log)
}

const isOutput = (e: IRStreamEvent): boolean => (e.type === 'delta' && e.text !== '') || (e.type === 'part_start' && e.kind === 'tool_call')

/** Convert a streaming response (upstream protocol → caller protocol), one SSE event at a time. Same-protocol: passthrough. */
export function createStreamConverter(opts: StreamConvertOptions): StreamConverter {
  for (const [p, which] of [[opts.from, 'source'], [opts.to, 'target']] as const) {
    if (!PROTOCOLS.includes(p)) throw new TypeError(`llm-wire: unknown ${which} protocol "${String(p)}"; expected one of ${PROTOCOLS.join(', ')}`)
  }
  const log = new LossLog()
  const passthrough = opts.from === opts.to
  // Passthrough still parses, into a throwaway log, to learn usage, finish, commit and termination.
  const src = parser(opts.from, passthrough ? new LossLog() : log)
  const seq = new Sequencer()
  const out = passthrough ? undefined : emitter(opts.to, log, opts.now ?? Math.floor(Date.now() / 1000), opts)
  let count = 0
  let ended = false
  let checked = 0
  const state = { committed: false, usage: undefined as IRUsage | undefined, finish: undefined as IRFinish | undefined, truncated: false, error: undefined as StreamError | undefined }

  const observe = (e: IRStreamEvent): void => {
    if (e.type === 'usage') state.usage = e.usage
    else if (e.type === 'start' && e.usage) state.usage = e.usage
    else if (e.type === 'finish') state.finish = e.finish
    else if (e.type === 'error') {
      state.finish = undefined
      if (!e.truncated) state.error = e.code !== undefined ? { message: e.message, code: e.code } : { message: e.message }
    }
  }

  const run = (ir: IRStreamEvent[]): SSEEvent[] => {
    const res: SSEEvent[] = []
    for (const e of ir) {
      observe(e)
      if (!out) {
        if (isOutput(e)) state.committed = true
        continue
      }
      for (const s of seq.push(e)) {
        const emitted = out.push(s)
        if (emitted.length > 0 && isOutput(s)) state.committed = true
        res.push(...emitted)
      }
    }
    if (log.items.length > checked) {
      enforceStrict(log.items.slice(checked), opts.strict)
      checked = log.items.length
    }
    return res
  }

  return {
    push(event: SSEEvent): SSEEvent[] {
      if (ended) throw new Error('llm-wire: push() after end()')
      const converted = run(src.push(event, count++))
      return out ? converted : [event]
    },
    end(): SSEEvent[] {
      if (ended) return []
      ended = true
      if (src.terminated) return []
      state.truncated = true
      log.drop('stream.truncated', `events[${count}]`, 'the source stream ended without its terminal event; the response is incomplete')
      return run([{ type: 'error', message: 'upstream stream ended before completion', truncated: true, src: `events[${count}]` }])
    },
    get losses() {
      return log.items
    },
    get committed() {
      return state.committed
    },
    get usage() {
      return state.usage
    },
    get finish() {
      return state.finish
    },
    get truncated() {
      return state.truncated
    },
    get error() {
      return state.error
    },
  }
}

export interface StreamConvertResult {
  events: SSEEvent[]
  losses: Loss[]
  usage: IRUsage | undefined
  finish: IRFinish | undefined
  truncated: boolean
  error: StreamError | undefined
  committed: boolean
}

/** Convert a complete, already-buffered event list. For live streams use `createStreamConverter`. */
export function convertStream(events: Iterable<SSEEvent>, opts: StreamConvertOptions): StreamConvertResult {
  const c = createStreamConverter(opts)
  const out: SSEEvent[] = []
  for (const e of events) out.push(...c.push(e))
  out.push(...c.end())
  return { events: out, losses: c.losses, usage: c.usage, finish: c.finish, truncated: c.truncated, error: c.error, committed: c.committed }
}
