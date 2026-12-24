import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { convertRequest, convertResponse, convertStream, type Protocol, type SSEEvent } from '../src'

const NOW = 1766563200
const root = join(__dirname, '..', 'fixtures')

interface Fixture {
  description: string
  kind: 'request' | 'response'
  options?: Record<string, unknown>
  source: { protocol: Protocol; body: unknown }
  expect: Record<string, { body: unknown; losses: Array<{ param: string; path: string; action: string }> }>
}

for (const kind of ['request', 'response'] as const) {
  describe(`${kind} fixtures`, () => {
    for (const file of readdirSync(join(root, kind)).filter((f) => f.endsWith('.json'))) {
      const fx = JSON.parse(readFileSync(join(root, kind, file), 'utf8')) as Fixture
      for (const [to, want] of Object.entries(fx.expect)) {
        it(`${file.replace('.json', '')}: ${fx.source.protocol} → ${to}`, () => {
          const opts = { ...(fx.options ?? {}), from: fx.source.protocol, to: to as Protocol, now: NOW }
          const got = kind === 'request' ? convertRequest(fx.source.body, opts) : convertResponse(fx.source.body, opts)
          expect(got.body).toEqual(want.body)
          expect(got.losses.map(({ param, path, action }) => ({ param, path, action }))).toEqual(want.losses)
        })
      }
    }
  })
}

interface StreamFixture {
  description: string
  options?: Record<string, unknown>
  source: { protocol: Protocol; events: SSEEvent[] }
  expect: Record<string, Record<string, unknown>>
}

describe('stream fixtures', () => {
  for (const file of readdirSync(join(root, 'stream')).filter((f) => f.endsWith('.json'))) {
    const fx = JSON.parse(readFileSync(join(root, 'stream', file), 'utf8')) as StreamFixture
    for (const [to, want] of Object.entries(fx.expect)) {
      it(`${file.replace('.json', '')}: ${fx.source.protocol} → ${to}`, () => {
        const r = convertStream(fx.source.events, { ...(fx.options ?? {}), from: fx.source.protocol, to: to as Protocol, now: NOW })
        expect(r.events).toEqual(want.events)
        expect(r.losses.map(({ param, path, action }) => ({ param, path, action }))).toEqual(want.losses)
        expect(r.finish ?? null).toEqual(want.finish)
        expect(r.usage ?? null).toEqual(want.usage)
        expect(r.truncated).toBe(want.truncated)
        expect(r.committed).toBe(want.committed)
        expect(r.error).toEqual(want.error)
      })
    }
  }
})
