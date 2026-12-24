import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { convertRequest, convertResponse, type Protocol } from '../src'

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
