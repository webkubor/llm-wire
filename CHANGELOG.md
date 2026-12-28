# Changelog

## Unreleased

- Playground at https://llm-wire.webkubor.online (`site/`): convert requests, responses and SSE streams in the browser, and browse the parameter matrix.
- Requests to Claude no longer use parameters the target model rejects with a 400: adaptive thinking + effort on Claude 4.6 and later, no sampling parameters on 4.7 and later, no forced tool or disabled thinking where unsupported, no final assistant message on 4.6 and later. Every change is reported.
- Messages requests leave out blank text, empty messages, whitespace-only stop sequences and `tool_choice` without tools; tool schemas always have a `type`, tool ids only allowed characters; a system-only request is sent as a user message.
- Requests to OpenAI models: efforts are moved to one the model accepts, sampling parameters and `stop` are dropped while it reasons, tools on Chat with GPT-5.4 and later turn reasoning off, empty `tools` / empty messages are left out, more than 4 stop sequences are cut, `max_output_tokens` is at least 16.
- Reasoning summaries: `reasoning.summary` ↔ `thinking.display: "summarized"`, so newer Claude models return thinking text when it is asked for.
- Messages requests with `thinking: {type: "adaptive"}` and `output_config.effort` are converted instead of dropped.
- `anthropicVersion` option, `claudeRules(model)` and `openaiRules(model)`.
- New params `messages.prefill` (hard) and `messages.blank`.

## 0.2.0

- Streaming response conversion in all six directions: `createStreamConverter({ from, to, strict?, now? })` with `push` / `end`, `losses`, `committed`, `usage`, `finish`, `truncated` and `error`; `convertStream` for buffered event lists. Same-protocol streams pass through unchanged.
- SSE helpers: `parseSSE`, `SSEParser` (incremental), `formatSSE`.
- Interleaved parallel Chat tool calls are reordered into contiguous items/blocks for Responses and Messages, keeping each call's id, name and arguments.
- A stream that ends without its terminal event is reported as `stream.truncated` (a hard parameter) and re-sent as the target's error signal; source error events are forwarded and reported (`stream.error`).
- Stream fixtures (`fixtures/stream/`, 12 sources × 2 targets) covering text, parallel tool calls, thinking with signature, refusal, max-tokens cut-off, cache usage, truncation and an error event mid-stream.
- `llm-wire convert --stream`.
- Requires Node 22+ (Node 18 and 20 are end-of-life).

## 0.1.0

- Parameter matrix (`spec/params.yaml`, 56 parameters) for OpenAI Chat Completions, OpenAI Responses and Anthropic Messages, generated into `spec/params.json` and `docs/matrix.md`.
- Conformance fixtures for requests and non-streaming responses in all six directions.
- Reference implementation: `convertRequest`, `convertResponse`, strict mode, `HARD_PARAMS`, `lossHeader`, and the IR-level `parse*`/`emit*` functions.
- `llm-wire convert` CLI.
