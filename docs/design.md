# Design

## One rule: lossless or loud

A conversion either carries a value with the same meaning, or it records a `Loss`. There is no third option. Every `Loss` has:

| field | meaning |
|---|---|
| `param` | the id of the row in [`spec/params.yaml`](../spec/params.yaml), or `unknown:<field>` |
| `path` | JSON path of the value in the **source** body (target body for `defaulted`) |
| `action` | `dropped` — removed · `approximated` — carried with a changed meaning · `defaulted` — the target required a value the source did not set |
| `reason` | a human sentence |

Fields the parser does not recognise are reported as `unknown:<field>` rather than ignored. This is the single biggest difference from converters embedded in gateways, which usually pick the fields they know and let the rest fall on the floor.

## Hub, not pairs

```
chat ──parse──┐            ┌──emit──▶ chat
responses ────┼──▶  IR  ───┼────────▶ responses
messages ─────┘            └────────▶ messages
```

Each protocol has one parser and one emitter. N protocols cost N parser/emitter pairs instead of N×(N−1) converters, and a behaviour fix in one emitter applies to every source.

The IR (`src/ir.ts`) models what at least two protocols can express. Protocol-only fields are reported at parse time. Each IR message and content part keeps a `src` path back into the original body so a loss discovered at emit time still points at the caller's input.

Same-protocol conversion is a deep copy, not a parse/emit round trip, so passthrough never rewrites a body.

## Constraints are resolved, not forwarded

Some targets reject combinations that are fine at the source. The emitter resolves them and reports what it gave up, instead of producing a request that will 400 upstream:

- What a Claude model accepts depends on its version, so the Messages emitter reads the target model name (`src/claude.ts`). Pass `model` when the source body names another provider's model; without a Claude name only the general rules below apply.
  - Claude 4.6 and later: `thinking: {type: "adaptive"}` + `output_config.effort` instead of a token budget; a final assistant message gets a `Continue.` user message after it.
  - Claude 4.7 and later: `temperature`, `top_p` and `top_k` are dropped. API version 2026-10-21 rejects them on every model; pass `anthropicVersion` if you send it.
  - Models that reject forced tools or turning thinking off get `tool_choice: auto` / effort `low`.
- OpenAI models are handled the same way (`src/openai.ts`): an effort the model rejects becomes the nearest accepted one; `temperature`, `top_p`, `logprobs` and `stop` are dropped while the model reasons; GPT-5.4 and later take tools on Chat Completions only with effort `none`, so reasoning is turned off there.
- Not solvable by changing the body: GPT-6 Astra, GPT-6.1 Sol and GPT-6.2 or later accept no tools on Chat Completions, and Pro and some Codex models exist on Responses only. Convert to `responses` for them.
- Messages rejects blank text, empty messages, whitespace-only stop sequences, `tool_choice` without tools and tool schemas without `type` → removed or filled in.
- Budget-based Anthropic thinking cannot be combined with a forced `tool_choice` → thinking is dropped, the tool choice kept.
- Anthropic thinking forbids changing `temperature`/`top_k` and `top_p < 0.95` → those are dropped.
- Anthropic `budget_tokens` must be below `max_tokens` → a budget that does not fit is cut to half of `max_tokens` (min 1024) so the visible answer keeps room.
- Anthropic `temperature` is 0–1, OpenAI 0–2 → clamped, reported as approximated.

## What llm-wire deliberately does not do

Streams follow the same rule; see [streaming.md](streaming.md) for how ordering, errors and truncation are handled.

No HTTP, no keys, no routing, no retries, no billing. Those depend on server state and belong to the gateway. llm-wire gives the gateway the inputs it needs: the converted body, the loss list (to log, to put in a header, or to refuse the request), and normalised usage ([usage.md](usage.md)).

## Fixtures are claims, not snapshots

`scripts/record-fixtures.mjs` fills `expect` from the implementation, which is only a convenience. Every recorded expectation is reviewed against the provider's public API reference before it is committed. When the implementation and the docs disagree, the fixture follows the docs and the implementation is fixed.
