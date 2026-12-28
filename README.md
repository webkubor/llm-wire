<h1 align="center">llm-wire</h1>

<p align="center"><strong>English</strong> / <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">Lossless-or-loud protocol conversion between <b>OpenAI Chat Completions</b>, <b>OpenAI Responses</b> and <b>Anthropic Messages</b>.<br>A language-agnostic parameter matrix, a conformance fixture suite, and a zero-dependency TypeScript reference implementation that tells you every parameter it could not carry.</p>

<p align="center"><a href="https://llm-wire.webkubor.online"><b>Try it in your browser</b></a> (page in Chinese)</p>

---

Every LLM gateway, proxy and router converts between these three APIs. Almost all of them do it the same way: map the fields they know, and let everything else fall on the floor. `n: 2` becomes one answer. A JSON schema becomes free text. `seed`, `logit_bias`, an image inside a tool result, a hosted web-search tool — gone, with a `200 OK`.

llm-wire takes the opposite position: **a value is either carried with the same meaning, or reported.**

## The three protocols and six directions

A protocol here is the JSON format of a model API: field names, nesting, and how a stream is sent.

| name in llm-wire | API | endpoint | what sets it apart |
|---|---|---|---|
| `chat` | OpenAI Chat Completions | `/v1/chat/completions` | the conversation is `messages`; the system prompt is one of them. Many third-party models accept this format |
| `responses` | OpenAI Responses | `/v1/responses` | the conversation is `input`; the system prompt can go in `instructions`; the server can store the conversation |
| `messages` | Anthropic Messages | `/v1/messages` | the system prompt is a separate `system` field; `max_tokens` is required |

Each pair converts both ways, so 3 pairs × 2 = 6 directions:

```mermaid
flowchart LR
  C["chat"] <--> R["responses"]
  R <--> M["messages"]
  M <--> C
```

`chat → responses` · `responses → chat` · `chat → messages` · `messages → chat` · `responses → messages` · `messages → responses`

The two ways of a pair are listed separately because they lose different things: `n: 2` is dropped in `chat → messages`, while Messages has no `n` to lose on the way back.

One call normally uses both ways of a pair. For an app that speaks Chat and a model that speaks Messages:

```mermaid
sequenceDiagram
  participant A as Your app (chat)
  participant W as llm-wire
  participant U as Claude (messages)
  A->>W: request, chat format
  W->>U: request, messages format
  U->>W: response, messages format
  W->>A: response, chat format
```

llm-wire only converts the bodies and reports losses; your gateway sends the HTTP requests.

## What a conversion reports

```console
$ llm-wire convert --from chat --to messages request.json
{ "model": "gpt-5.2", "system": "Reply in JSON.", "max_tokens": 32000,
  "thinking": { "type": "enabled", "budget_tokens": 24576 }, ... }
≈ reasoning         reasoning_effort  effort "high" mapped to a 24576-token thinking budget
✗ n                 n                 Messages returns one candidate; 2 were requested
✗ logprobs          logprobs          Messages does not return logprobs
✗ response_format   response_format   json_schema output is not enforced on Messages in this version
✗ verbosity         verbosity         Messages has no verbosity setting

$ llm-wire convert --from chat --to messages --strict-hard request.json; echo $?
✗ n                 n                 Messages returns one candidate; 2 were requested
✗ response_format   response_format   json_schema output is not enforced on Messages in this version
2
```

## Three layers, use any of them

| layer | what it is | who it is for |
|---|---|---|
| [`spec/params.yaml`](spec/params.yaml) → [**compatibility matrix**](docs/matrix.md) | 60 parameters × 6 directions: carried, mapped, approximated, dropped or defaulted, with the reason | anyone writing a gateway in any language; anyone choosing which API to target |
| [`fixtures/`](fixtures) | conformance cases: *this body (or event stream) in → this body + these losses out*, as plain JSON | gateway authors in Go, Python, Rust… — run them against your own converter |
| `llm-wire` (npm) | zero-dependency TypeScript reference implementation + CLI | Node gateways, proxies, agents, and debugging from the terminal |

## What it gets right that converters usually don't

- **Unknown fields are reported**, not ignored — a new provider parameter shows up as `unknown:<field>` the day it ships.
- **Usage is normalised.** Anthropic's `input_tokens` excludes cache reads and writes; OpenAI's includes them. Forwarding one as the other mis-bills cache-heavy traffic by 10× or more. llm-wire normalises and re-derives ([docs/usage.md](docs/usage.md)).
- **Target constraints are resolved, not forwarded.** Anthropic rejects thinking + forced `tool_choice`, `temperature` changes while thinking, budgets ≥ `max_tokens`. llm-wire produces a valid request and reports what it gave up instead of producing a guaranteed 400.
- **Privacy defaults don't flip.** Responses stores conversations unless told otherwise; Chat and Messages don't. Converting into Responses writes `store: false` explicitly and reports it.
- **Streams fail loudly.** A stream that ends without `[DONE]` / `response.completed` / `message_stop`, or with an error event, is reported and re-sent as the target's error signal — never as a clean finish. Parallel tool calls keep their identity when Chat's interleaved fragments are converted into Responses or Messages ([docs/streaming.md](docs/streaming.md)).
- **Strict mode** — throw on any loss, or only on [hard parameters](docs/hard-params.md) whose loss silently changes the result (`n`, structured output, tools, attachments, conversation state).

## Library

```bash
npm i llm-wire
```

```ts
import { convertRequest, convertResponse, HARD_PARAMS, lossHeader, LossError } from 'llm-wire'

// client speaks Chat, upstream speaks Messages
// model: the Claude model you will call; what it rejects is left out. Omit `strict` to never throw on a loss
const req = convertRequest(body, { from: 'chat', to: 'messages', model: 'claude-opus-5-6', strict: HARD_PARAMS })
// req.body   → send upstream
// req.losses → log it, or expose it:
res.setHeader('X-LLM-Wire-Dropped', lossHeader(req.losses)) // "logprobs, seed, verbosity"

const upstream = await callAnthropic(req.body)
const out = convertResponse(upstream, { from: 'messages', to: 'chat' })
```

Streaming responses, one SSE event at a time ([docs/streaming.md](docs/streaming.md)):

```ts
import { createStreamConverter, formatSSE, SSEParser } from 'llm-wire'

const conv = createStreamConverter({ from: 'messages', to: 'chat' })
const sse = new SSEParser()
for await (const chunk of upstreamText) for (const ev of sse.push(chunk)) for (const out of conv.push(ev)) res.write(formatSSE(out))
for (const out of [...sse.end().flatMap((ev) => conv.push(ev)), ...conv.end()]) res.write(formatSSE(out))
// conv.committed: output already reached the client, so no fallback; conv.usage, conv.finish, conv.truncated, conv.losses
```

`strict: true` throws `LossError` on any drop or approximation; `strict: [...ids]` throws only for those parameters; defaults never throw. Lower-level `parseRequest` / `emitRequest` / `parseResponse` / `emitResponse` expose the IR if you want to inspect or rewrite it in between.

## CLI

```text
llm-wire convert --from <chat|responses|messages> --to <…> [--response | --stream] [--strict | --strict-hard] [--json] [file]
```

Reads stdin when no file is given. The body goes to stdout, the loss report to stderr. Exit code `2` means strict mode refused the conversion. With `--stream` the input is SSE text and SSE is written as events arrive; exit code `3` means the source stream errored or ended without its terminal event.

## Using the fixtures from another language

Each fixture is self-contained:

```jsonc
{
  "description": "…",
  "kind": "request",                       // or "response"
  "source": { "protocol": "chat", "body": { … } },
  "expect": {
    "messages":  { "body": { … }, "losses": [{ "param": "n", "path": "n", "action": "dropped" }] },
    "responses": { "body": { … }, "losses": [ … ] }
  }
}
```

Stream fixtures (`fixtures/stream/`) have `kind: "stream"`, `source.events` (parsed SSE events `{ event?, data }`, `data` being the JSON object or the raw string such as `"[DONE]"`), and per target the expected `events`, `losses`, `finish`, `usage`, `truncated`, `committed` and, for failed streams, `error`.

Compare bodies structurally; compare losses by `(param, path, action)`. `param` ids are the ids in [`spec/params.json`](spec/params.json). Fixtures are reviewed against the providers' public API references — they are claims about correct behaviour, not snapshots ([docs/design.md](docs/design.md)).

## Scope

In: request bodies, non-streaming responses and streaming responses (SSE) for Chat Completions, Responses and Messages; function tools and tool round trips; images; structured output; reasoning/thinking; usage; stop reasons.

Out, by design: HTTP, keys, routing, retries, billing — those depend on server state and belong to your gateway.

## Roadmap

- ~~**v0.2** — streaming~~ — shipped: `createStreamConverter`, SSE helpers, `--stream`, stream fixtures.
- **v0.3** — Gemini `generateContent`; file/PDF and audio inputs.
- **v0.4** — `llm-wire proxy`: a local endpoint so Claude Code can talk to OpenAI-compatible models and Codex to Anthropic models, reporting losses per request.
- **v0.5** — `llm-wire check <gateway-url>`: run the fixtures as black-box probes against any gateway and report what it drops.

Disagree with a row in the matrix? Open an issue with a link to the provider's documentation — the spec follows the docs.

## License

MIT
