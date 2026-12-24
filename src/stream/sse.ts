/** A parsed server-sent event. `data` is the decoded JSON object/array, or the raw string (e.g. `[DONE]`). */
export interface SSEEvent {
  event?: string
  data: unknown
}

function decode(raw: string): unknown {
  const head = raw.trimStart()[0]
  if (head !== '{' && head !== '[') return raw
  try {
    const v: unknown = JSON.parse(raw)
    // Only containers are decoded so that formatSSE(parseSSE(x)) round-trips scalars unchanged.
    return typeof v === 'object' && v !== null ? v : raw
  } catch {
    return raw
  }
}

/** Incremental SSE parser (WHATWG event-stream format). Feed decoded text chunks of any size. */
export class SSEParser {
  private buf = ''
  private data: string[] = []
  private event: string | undefined

  push(chunk: string): SSEEvent[] {
    this.buf += chunk
    const out: SSEEvent[] = []
    for (;;) {
      const nl = this.buf.search(/[\r\n]/)
      if (nl < 0) break
      // A trailing CR may be the first half of CRLF split across chunks.
      if (this.buf[nl] === '\r' && nl === this.buf.length - 1) break
      const line = this.buf.slice(0, nl)
      this.buf = this.buf.slice(this.buf[nl] === '\r' && this.buf[nl + 1] === '\n' ? nl + 2 : nl + 1)
      this.line(line, out)
    }
    return out
  }

  /** Flushes a final event even without the closing blank line, so a file missing its last newline still yields its terminal event. */
  end(): SSEEvent[] {
    const out: SSEEvent[] = []
    if (this.buf !== '') this.line(this.buf.replace(/\r$/, ''), out)
    this.buf = ''
    this.line('', out)
    return out
  }

  private line(line: string, out: SSEEvent[]): void {
    if (line === '') {
      if (this.data.length > 0) {
        const ev: SSEEvent = this.event !== undefined ? { event: this.event, data: undefined } : { data: undefined }
        ev.data = decode(this.data.join('\n'))
        out.push(ev)
      }
      this.data = []
      this.event = undefined
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'data') this.data.push(value)
    else if (field === 'event') this.event = value
  }
}

/** Parse a whole SSE stream (a string or an iterable of chunks) into events. */
export function parseSSE(input: string | Iterable<string>): SSEEvent[] {
  const p = new SSEParser()
  const out: SSEEvent[] = []
  for (const chunk of typeof input === 'string' ? [input] : input) out.push(...p.push(chunk))
  out.push(...p.end())
  return out
}

/** Serialize one event to SSE wire format, including the terminating blank line. */
export function formatSSE(ev: SSEEvent): string {
  let s = ev.event !== undefined ? `event: ${ev.event}\n` : ''
  const data = typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data)
  for (const line of data.split(/\r\n|\r|\n/)) s += `data: ${line}\n`
  return `${s}\n`
}
