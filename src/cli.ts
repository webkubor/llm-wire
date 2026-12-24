import { createReadStream, readFileSync } from 'node:fs'
import { convertRequest, convertResponse } from './convert'
import { PROTOCOLS, type Protocol } from './ir'
import { HARD_PARAMS, LossError, type Loss, type StrictOption } from './loss'
import { createStreamConverter } from './stream/convert'
import { formatSSE, SSEParser, type SSEEvent } from './stream/sse'

const HELP = `llm-wire — convert LLM API bodies between protocols and report what does not survive

Usage
  llm-wire convert --from <p> --to <p> [--response | --stream] [--strict | --strict-hard] [--json] [file]

  <p>            chat | responses | messages
  --response     the body is a (non-streaming) response, not a request
  --stream       the input is a streamed response as SSE text; writes SSE as events arrive.
                 Exits 3 if the source stream errored or ended without its terminal event
  --strict       exit 2 if anything would be dropped or approximated
  --strict-hard  exit 2 only for hard params (n, response_format, tools, images, …)
  --json         print {"body", "losses"} instead of the body plus a report on stderr
  file           JSON file to read; stdin when omitted or "-"

Examples
  llm-wire convert --from chat --to messages request.json
  curl … | llm-wire convert --from messages --to chat --response
  curl -N … | llm-wire convert --from messages --to chat --stream
`

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

function protocol(v: string | undefined, flag: string): Protocol {
  if (!v || !PROTOCOLS.includes(v as Protocol)) {
    process.stderr.write(`${flag} must be one of ${PROTOCOLS.join(', ')}\n`)
    process.exit(64)
  }
  return v as Protocol
}

function report(losses: Loss[]): string {
  if (losses.length === 0) return '✔ nothing lost\n'
  const mark = { dropped: '✗', approximated: '≈', defaulted: '+' } as const
  return losses.map((l) => `${mark[l.action]} ${l.param.padEnd(22)} ${l.path}  ${l.reason}`).join('\n') + '\n'
}

function main(argv: string[]): void {
  const cmd = argv[0]
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(HELP)
    return
  }
  if (cmd !== 'convert') {
    process.stderr.write(`unknown command "${cmd}"\n\n${HELP}`)
    process.exit(64)
  }
  const rest = argv.slice(1)
  const from = protocol(arg(rest, '--from'), '--from')
  const to = protocol(arg(rest, '--to'), '--to')
  const strict = rest.includes('--strict') ? true : rest.includes('--strict-hard') ? HARD_PARAMS : undefined
  const valued = new Set(['--from', '--to'])
  const file = rest.find((a, i) => !a.startsWith('--') && !valued.has(rest[i - 1] ?? ''))
  if (rest.includes('--stream')) {
    void stream(file, from, to, strict)
    return
  }
  const text = readFileSync(file && file !== '-' ? file : 0, 'utf8')

  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (e) {
    process.stderr.write(`input is not valid JSON: ${(e as Error).message}\n`)
    process.exit(65)
  }
  try {
    const result = rest.includes('--response') ? convertResponse(body, { from, to, strict }) : convertRequest(body, { from, to, strict })
    if (rest.includes('--json')) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    else {
      process.stdout.write(JSON.stringify(result.body, null, 2) + '\n')
      process.stderr.write(report(result.losses))
    }
  } catch (e) {
    if (e instanceof LossError) {
      process.stderr.write(report(e.losses))
      process.exit(2)
    }
    process.stderr.write(`${(e as Error).message}\n`)
    process.exit(65)
  }
}

async function stream(file: string | undefined, from: Protocol, to: Protocol, strict: StrictOption | undefined): Promise<void> {
  const conv = createStreamConverter({ from, to, strict })
  const sse = new SSEParser()
  const write = (events: SSEEvent[]): void => {
    for (const e of events) process.stdout.write(formatSSE(e))
  }
  const input = file && file !== '-' ? createReadStream(file, 'utf8') : process.stdin.setEncoding('utf8')
  try {
    for await (const chunk of input) for (const e of sse.push(chunk as string)) write(conv.push(e))
    for (const e of sse.end()) write(conv.push(e))
    write(conv.end())
  } catch (e) {
    if (e instanceof LossError) {
      process.stderr.write(report(e.losses))
      process.exit(2)
    }
    process.stderr.write(`${(e as Error).message}\n`)
    process.exit(65)
  }
  process.stderr.write(report(conv.losses))
  if (conv.error) process.stderr.write(`✗ source stream error: ${conv.error.code ?? ''} ${conv.error.message}\n`)
  if (conv.truncated) process.stderr.write('✗ source stream ended without its terminal event\n')
  if (conv.error || conv.truncated) process.exitCode = 3
}

main(process.argv.slice(2))
