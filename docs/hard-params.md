# Hard parameters

A **hard** parameter is one whose loss changes the result in a way the caller is unlikely to notice from the response alone. Marked `hard: true` in [`spec/params.yaml`](../spec/params.yaml) and exported as `HARD_PARAMS`.

| param | what the caller silently gets instead |
|---|---|
| `n` | one candidate when several were requested |
| `response_format` | free text when a JSON schema was required |
| `tools` | a model that cannot call the functions it was given |
| `tools.hosted` | no web search / code execution, and an answer that does not say so |
| `tool_choice` | a model that may skip a tool the caller forced |
| `previous_response_id` | a model that has lost the conversation |
| `content.image` / `content.file` / `content.audio` | an answer to a prompt with the attachment missing |
| `tool_result.image` | a tool result without its screenshot |
| `stream.truncated` | a partial streamed answer that ends like a finished one (see [streaming](streaming.md)) |

Suggested policy for a gateway:

```ts
convertRequest(body, { from, to, strict: HARD_PARAMS }) // refuse hard losses, log the rest
```

Everything else is reported but carried on, and `lossHeader(losses)` gives a compact value for a response header so clients can see what did not take effect.
