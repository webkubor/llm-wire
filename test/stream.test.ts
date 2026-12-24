import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { convertStream, createStreamConverter, formatSSE, LossError, parseSSE, SSEParser, type Protocol, type SSEEvent } from '../src'

const load = (name: string): { source: { protocol: Protocol; events: SSEEvent[] } } =>
  JSON.parse(readFileSync(join(__dirname, '..', 'fixtures', 'stream', `${name}.json`), 'utf8'))

describe('SSE helpers', () => {
  it('parses events split at any byte boundary, with CRLF, comments and multi-line data', () => {
    const text = ': keep-alive\r\nevent: ping\r\ndata: {"type":"ping"}\r\n\r\ndata: line1\ndata: line2\n\ndata: [DONE]\n\n'
    const want = [{ event: 'ping', data: { type: 'ping' } }, { data: 'line1\nline2' }, { data: '[DONE]' }]
    expect(parseSSE(text)).toEqual(want)
    for (let cut = 1; cut < text.length; cut++) expect(parseSSE([text.slice(0, cut), text.slice(cut)])).toEqual(want)
  })

  it('flushes a final event that lacks the closing blank line', () => {
    const p = new SSEParser()
    expect(p.push('event: message_stop\ndata: {"type":"message_stop"}')).toEqual([])
    expect(p.end()).toEqual([{ event: 'message_stop', data: { type: 'message_stop' } }])
  })

  it('formatSSE and parseSSE round-trip every fixture', () => {
    for (const name of ['chat-text', 'messages-thinking', 'responses-function-call']) {
      const { events } = load(name).source
      expect(parseSSE(events.map(formatSSE).join(''))).toEqual(events)
    }
  })
})

describe('createStreamConverter', () => {
  it('gives the same result fed byte-by-byte from raw SSE as from parsed events', () => {
    const { protocol, events } = load('chat-parallel-tools').source
    const whole = convertStream(events, { from: protocol, to: 'messages', now: 0 })
    const raw = events.map(formatSSE).join('')
    const c = createStreamConverter({ from: protocol, to: 'messages', now: 0 })
    const p = new SSEParser()
    const out: SSEEvent[] = []
    for (const ch of raw) for (const e of p.push(ch)) out.push(...c.push(e))
    for (const e of p.end()) out.push(...c.push(e))
    out.push(...c.end())
    expect(out).toEqual(whole.events)
  })

  it('is not committed until model output is emitted', () => {
    const { events } = load('messages-thinking').source
    const c = createStreamConverter({ from: 'messages', to: 'chat', now: 0 })
    c.push(events[0] as SSEEvent)
    expect(c.committed).toBe(false)
    for (const e of events.slice(1, 6)) c.push(e)
    // thinking is dropped for Chat, so nothing the client can see has been sent yet
    expect(c.committed).toBe(false)
    for (const e of events.slice(6, 9)) c.push(e)
    expect(c.committed).toBe(true)
  })

  it('reports usage and finish only after the source does', () => {
    const { events } = load('messages-cache-usage').source
    const c = createStreamConverter({ from: 'messages', to: 'responses', now: 0 })
    c.push(events[0] as SSEEvent)
    expect(c.finish).toBeUndefined()
    for (const e of events.slice(1)) c.push(e)
    c.end()
    expect(c.finish).toBe('stop')
    expect(c.usage).toEqual({ input: 10050, output: 12, cacheRead: 8000, cacheWrite: 2000 })
    expect(c.truncated).toBe(false)
  })

  it('same protocol passes events through untouched but still detects truncation', () => {
    const { events } = load('responses-truncated').source
    const r = convertStream(events, { from: 'responses', to: 'responses' })
    expect(r.events).toEqual(events)
    expect(r.truncated).toBe(true)
    expect(r.finish).toBeUndefined()
    expect(r.committed).toBe(true)
    expect(r.losses.map((l) => l.param)).toEqual(['stream.truncated'])
  })

  it('same protocol reports nothing for a complete stream', () => {
    const { events } = load('messages-thinking').source
    const r = convertStream(events, { from: 'messages', to: 'messages' })
    expect(r.events).toEqual(events)
    expect(r.losses).toEqual([])
    expect(r.finish).toBe('stop')
  })

  it('strict mode throws from push as soon as a loss happens', () => {
    const { events } = load('messages-thinking').source
    const c = createStreamConverter({ from: 'messages', to: 'chat', strict: true, now: 0 })
    c.push(events[0] as SSEEvent)
    expect(() => {
      for (const e of events.slice(1)) c.push(e)
    }).toThrow(LossError)
  })

  it('strict: [stream.truncated] throws from end() on a cut-off stream', () => {
    const { events } = load('chat-truncated').source
    const c = createStreamConverter({ from: 'chat', to: 'responses', strict: ['stream.truncated'], now: 0 })
    for (const e of events) c.push(e)
    expect(() => c.end()).toThrow(LossError)
  })

  it('a Chat error chunk is read back as an error, not a finish', () => {
    const toChat = convertStream(load('messages-error').source.events, { from: 'messages', to: 'chat', now: 0 })
    const back = convertStream(toChat.events, { from: 'chat', to: 'messages', now: 0 })
    expect(back.finish).toBeUndefined()
    expect(back.error).toEqual({ message: 'Overloaded', code: 'overloaded_error' })
    expect(back.events.at(-1)).toEqual({ event: 'error', data: { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } } })
  })

  it('rejects unknown protocols and push after end', () => {
    expect(() => createStreamConverter({ from: 'gemini' as never, to: 'chat' })).toThrow(TypeError)
    const c = createStreamConverter({ from: 'chat', to: 'messages' })
    c.end()
    expect(() => c.push({ data: '[DONE]' })).toThrow()
  })
})

describe('round trips', () => {
  const cases: Array<[string, Protocol]> = [
    ['chat-parallel-tools', 'messages'],
    ['chat-parallel-tools', 'responses'],
    ['messages-tool-use', 'chat'],
    ['messages-tool-use', 'responses'],
    ['responses-function-call', 'messages'],
  ]
  for (const [name, via] of cases) {
    it(`${name} via ${via} keeps every tool call's id, name and arguments`, () => {
      const { protocol, events } = load(name).source
      const calls = (evs: SSEEvent[], p: Protocol): string[] => {
        const r = convertStream(evs, { from: p, to: 'chat', now: 0 })
        const acc = new Map<number, { id: string; name: string; args: string }>()
        for (const e of r.events) {
          const d = e.data as { choices?: Array<{ delta: { tool_calls?: Array<{ index: number; id?: string; function: { name?: string; arguments?: string } }> } }> }
          for (const tc of d.choices?.[0]?.delta.tool_calls ?? []) {
            const cur = acc.get(tc.index) ?? { id: '', name: '', args: '' }
            if (tc.id) cur.id = tc.id
            if (tc.function.name) cur.name = tc.function.name
            cur.args += tc.function.arguments ?? ''
            acc.set(tc.index, cur)
          }
        }
        return [...acc.values()].map((c) => `${c.id}:${c.name}:${JSON.stringify(JSON.parse(c.args))}`)
      }
      const direct = protocol === 'chat' ? calls(events, 'chat') : calls(events, protocol)
      const via1 = convertStream(events, { from: protocol, to: via, now: 0 })
      expect(calls(via1.events, via)).toEqual(direct)
      expect(direct.length).toBeGreaterThan(0)
    })
  }
})
