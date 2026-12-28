// Copies the built library, the matrix and the fixture sources next to the page. Run after `pnpm build`.
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { field, GROUPS, note } from '../site/public/zh.js'

const out = 'site/public/gen'
mkdirSync(out, { recursive: true })
writeFileSync(`${out}/llm-wire.js`, readFileSync('dist/index.js', 'utf8').replace(/\n\/\/# sourceMappingURL=.*\s*$/, '\n'))
copyFileSync('spec/params.json', `${out}/params.json`)
const samples = ['request', 'response', 'stream'].flatMap((kind) =>
  readdirSync(`fixtures/${kind}`).sort().map((file) => {
    const { options, source } = JSON.parse(readFileSync(`fixtures/${kind}/${file}`, 'utf8'))
    return { kind, name: file.replace('.json', ''), model: options?.model, source }
  }),
)
writeFileSync(`${out}/samples.json`, JSON.stringify(samples))
console.log(`site: ${samples.length} samples`)

const { params } = JSON.parse(readFileSync('spec/params.json', 'utf8'))
const missing = params.flatMap((p) => [
  ...(field(p.id)[1] ? [] : [`field ${p.id}`]),
  ...(GROUPS[p.group] ? [] : [`group ${p.group}`]),
  ...[p.note, ...Object.values(p.matrix).map((c) => c.note)].filter((n) => n && note(n) === n).map((n) => `note ${n}`),
])
if (missing.length) throw new Error(`site/public/zh.js has no Chinese for:\n${[...new Set(missing)].join('\n')}`)
