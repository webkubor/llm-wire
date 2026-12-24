// Fills each fixture's `expect` from the reference implementation. Review the diff before committing:
// a fixture is a claim about correct behaviour, not a snapshot of whatever the code does.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { convertRequest, convertResponse, convertStream, PROTOCOLS } from '../dist/index.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')
const NOW = 1766563200
for (const kind of ['request', 'response']) {
  for (const file of readdirSync(join(root, kind)).filter((f) => f.endsWith('.json'))) {
    const path = join(root, kind, file)
    const fx = JSON.parse(readFileSync(path, 'utf8'))
    fx.expect = {}
    for (const to of PROTOCOLS) {
      if (to === fx.source.protocol) continue
      const opts = { ...(fx.options ?? {}), from: fx.source.protocol, to, now: NOW }
      const r = kind === 'request' ? convertRequest(fx.source.body, opts) : convertResponse(fx.source.body, opts)
      fx.expect[to] = { body: r.body, losses: r.losses.map(({ param, path, action }) => ({ param, path, action })) }
    }
    writeFileSync(path, JSON.stringify(fx, null, 2) + '\n')
  }
}
for (const file of readdirSync(join(root, 'stream')).filter((f) => f.endsWith('.json'))) {
  const path = join(root, 'stream', file)
  const fx = JSON.parse(readFileSync(path, 'utf8'))
  fx.expect = {}
  for (const to of PROTOCOLS) {
    if (to === fx.source.protocol) continue
    const r = convertStream(fx.source.events, { ...(fx.options ?? {}), from: fx.source.protocol, to, now: NOW })
    fx.expect[to] = streamExpect(r)
  }
  writeFileSync(path, JSON.stringify(fx, null, 2) + '\n')
}
console.log('recorded')

function streamExpect(r) {
  const e = { events: r.events, losses: r.losses.map(({ param, path, action }) => ({ param, path, action })), finish: r.finish ?? null, usage: r.usage ?? null, truncated: r.truncated, committed: r.committed }
  if (r.error) e.error = r.error
  return e
}
