# Changelog

## 0.1.0

- Parameter matrix (`spec/params.yaml`, 56 parameters) for OpenAI Chat Completions, OpenAI Responses and Anthropic Messages, generated into `spec/params.json` and `docs/matrix.md`.
- Conformance fixtures for requests and non-streaming responses in all six directions.
- Reference implementation: `convertRequest`, `convertResponse`, strict mode, `HARD_PARAMS`, `lossHeader`, and the IR-level `parse*`/`emit*` functions.
- `llm-wire convert` CLI.
