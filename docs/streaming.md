# Streaming

`createStreamConverter` converts a streamed response from the upstream protocol to the caller's protocol one SSE event at a time, in all six directions. The rule is the same as for bodies: anything that cannot be carried is reported in `losses`.

```ts
import { createStreamConverter, formatSSE, SSEParser, HARD_PARAMS } from 'llm-wire'

// client speaks Chat, upstream (Anthropic) streams Messages
const conv = createStreamConverter({ from: 'messages', to: 'chat', strict: HARD_PARAMS })
const sse = new SSEParser()
for await (const chunk of upstream.body.pipeThrough(new TextDecoderStream())) {
  for (const ev of sse.push(chunk)) for (const out of conv.push(ev)) res.write(formatSSE(out))
}
for (const ev of sse.end()) for (const out of conv.push(ev)) res.write(formatSSE(out))
for (const out of conv.end()) res.write(formatSSE(out))
res.end()

log(conv.losses, conv.usage, conv.finish) // finish is undefined if the stream errored or was cut off
```

| member | meaning |
|---|---|
| `push(event)` | convert one parsed source event; returns zero or more target events |
| `end()` | call when the upstream connection closes; if no terminal event arrived it reports `stream.truncated` and emits the target's error signal |
| `losses` | everything dropped, approximated or defaulted so far |
| `committed` | true once model output (text, refusal, a tool call) has been sent to the client; before that a gateway can still fall back to another upstream without the client seeing duplicate output |
| `usage` | normalised `IRUsage` once the source reported it ([usage.md](usage.md)) |
| `finish` | stop reason once the source reported it; stays `undefined` for an errored or truncated stream |
| `truncated` / `error` | the source ended without its terminal event / sent an error event |

`convertStream(events, opts)` runs a whole buffered event list and returns the same fields; the fixtures use it. `parseSSE` / `SSEParser` / `formatSSE` read and write the WHATWG event-stream format; `data` is decoded JSON when it is an object or array, otherwise the raw string (so `[DONE]` stays `'[DONE]'`).

From the command line: `curl -N … | llm-wire convert --from messages --to chat --stream`. Exit code 3 means the source stream errored or was cut off.

## What each protocol sends

Based on the providers' public streaming references.

| | Chat Completions | Responses | Messages |
|---|---|---|---|
| start | first `chat.completion.chunk` (`delta.role`) | `response.created`, `response.in_progress` | `message_start` (input usage) |
| text | `delta.content` | `response.output_text.delta` inside a message item / content part | `content_block_delta` `text_delta` |
| tool call | `delta.tool_calls[]` keyed by `index`; `id` and `name` on the first fragment, then `function.arguments` fragments; calls may interleave | `response.output_item.added` (`function_call`) + `response.function_call_arguments.delta/done` | `content_block_start` `tool_use` + `input_json_delta` |
| reasoning | `delta.reasoning_content` (non-standard) | `response.reasoning_summary_text.delta` | `thinking_delta` + `signature_delta` |
| stop reason | `finish_reason` on the last choice chunk | `response.completed` / `incomplete` / `failed` | `message_delta.delta.stop_reason` |
| usage | extra chunk with `choices: []` when `stream_options.include_usage` | in the terminal `response` object | input in `message_start`, cumulative output in `message_delta` |
| end | `data: [DONE]` | terminal response event | `message_stop` |
| error | none documented; compatible servers send `data: {"error": …}` | `error` event | `error` event (e.g. `overloaded_error`) |

## How the conversion works

Each protocol has a stream parser that turns source events into hub events (`start`, `part_start`, `delta`, `signature`, `part_end`, `usage`, `finish`, `error`, `end`) and a stream emitter that turns hub events into target events. Stop reasons and usage go through the same mapping functions as non-streaming responses, so a stream and its non-streaming equivalent report the same `finish`, `usage` and losses.

Chat interleaves parallel tool calls; Responses and Messages need each output item / content block to be contiguous. A sequencer between parser and emitter reorders: text is split into consecutive parts when something else starts, while a tool call or a reasoning part cannot be split, so a second tool call is buffered until the first one is complete. Every call keeps its own id, name and arguments. The cost is latency: with Chat as the source, the second call's fragments reach a Messages or Responses client only after the first call ends (in practice at `finish_reason`).

Thinking going to Messages is held until its block ends, because a thinking block may only be returned with its signature. Reasoning without a signature (from Chat or Responses) cannot be returned to Anthropic and is reported as dropped, as in the non-streaming converter.

## Errors and truncation

A stream that ends without its terminal event is never passed off as finished. `end()` records `stream.truncated` (a [hard parameter](hard-params.md)) and emits the target's failure signal instead of a normal ending:

| target | sent instead of a normal end |
|---|---|
| Chat | `data: {"error": …}` and no `[DONE]` (the OpenAI SDKs raise on an `error` chunk) |
| Responses | an `error` event, no `response.completed` |
| Messages | an `error` event with type `api_error`, no `message_stop` |

An `error` event from the source is forwarded the same way and sets `error`. Chat has no documented error event, so that direction is reported as `stream.error` approximated.

## Losses specific to streams

- `usage` (defaulted) when the target is Messages and the source sends usage only at the end: `message_start` carries zeros and `message_delta` carries the totals. If the source never sends usage (Chat without `include_usage`), `message_delta.usage.output_tokens` is 0 and that is reported too.
- `content.reasoning` for reasoning that the target cannot carry, once per reasoning part.
- `unknown:<event type>` once per stream for source event types that are not converted.

## Known gaps

- Only the first choice of a Chat stream is converted (`n` > 1 is reported).
- Hosted tool items (web search, code interpreter, Anthropic server tools) are reported and skipped, not converted.
- Responses `reasoning_text` (raw reasoning) is reported and skipped; only reasoning summaries are converted.
- Logprobs and citations/annotations are reported and dropped.
