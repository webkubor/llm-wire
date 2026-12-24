// Runs every fixture against the built package with no dev dependencies, so each supported
// Node runtime is checked against what actually ships.
import { readdirSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { convertRequest, convertResponse, convertStream } from '../dist/index.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures')
let pass = 0
const fails = []
for (const kind of ['request', 'response']) {
  for (const file of readdirSync(join(root, kind)).filter((f) => f.endsWith('.json'))) {
    const fx = JSON.parse(readFileSync(join(root, kind, file), 'utf8'))
    for (const [to, want] of Object.entries(fx.expect)) {
      const opts = { ...(fx.options ?? {}), from: fx.source.protocol, to, now: 1766563200 }
      const got = kind === 'request' ? convertRequest(fx.source.body, opts) : convertResponse(fx.source.body, opts)
      const losses = got.losses.map(({ param, path, action }) => ({ param, path, action }))
      if (isDeepStrictEqual(got.body, want.body) && isDeepStrictEqual(losses, want.losses)) pass++
      else fails.push(`${kind}/${file} → ${to}`)
    }
  }
}
for (const file of readdirSync(join(root, 'stream')).filter((f) => f.endsWith('.json'))) {
  const fx = JSON.parse(readFileSync(join(root, 'stream', file), 'utf8'))
  for (const [to, want] of Object.entries(fx.expect)) {
    const r = convertStream(fx.source.events, { ...(fx.options ?? {}), from: fx.source.protocol, to, now: 1766563200 })
    const got = { events: r.events, losses: r.losses.map(({ param, path, action }) => ({ param, path, action })), finish: r.finish ?? null, usage: r.usage ?? null, truncated: r.truncated, committed: r.committed }
    if (r.error) got.error = r.error
    if (isDeepStrictEqual(got, want)) pass++
    else fails.push(`stream/${file} → ${to}`)
  }
}
if (fails.length) {
  console.error(fails.map((f) => `✘ ${f}`).join('\n'))
  process.exit(1)
}
console.log(`✔ ${pass} fixture conversions on Node ${process.version}`)
