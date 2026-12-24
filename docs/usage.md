# Token usage across protocols

The same request can be reported with very different `input` numbers depending on the protocol, because the providers disagree on whether cached tokens are part of the input.

| | total prompt | cached read | cache write |
|---|---|---|---|
| OpenAI Chat | `prompt_tokens` (includes cached) | `prompt_tokens_details.cached_tokens` | — |
| OpenAI Responses | `input_tokens` (includes cached) | `input_tokens_details.cached_tokens` | — |
| Anthropic Messages | `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` | `cache_read_input_tokens` | `cache_creation_input_tokens` |

Anthropic's `input_tokens` is only the **uncached** part. Forwarding it as OpenAI `prompt_tokens` under-reports a cache-heavy request by an order of magnitude; forwarding OpenAI `prompt_tokens` as Anthropic `input_tokens` double-counts the cache. Both bugs are common in multi-provider gateways and both move money.

llm-wire normalises to one definition:

```ts
interface IRUsage {
  input: number        // total prompt, cached tokens included
  output: number       // reasoning tokens included
  cacheRead?: number   // part of input
  cacheWrite?: number  // part of input (Anthropic only)
  reasoning?: number   // part of output (OpenAI only)
}
```

and re-derives each protocol's fields on the way out. Fields the target cannot express are reported (`usage.cache_write`, `usage.reasoning`) and stay counted in the total, so totals are always preserved.

Example (`fixtures/response/messages-cache-usage.json`): Anthropic reports `input_tokens: 50, cache_read: 8000, cache_write: 2000`. The Chat conversion reports `prompt_tokens: 10050, cached_tokens: 8000` — not 50.
