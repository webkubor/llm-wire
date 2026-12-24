/** Hub format: each protocol has one parser and one emitter (see docs/design.md). */

export type Protocol = 'chat' | 'responses' | 'messages'

export const PROTOCOLS: readonly Protocol[] = ['chat', 'responses', 'messages']

export const PROTOCOL_NAMES: Record<Protocol, string> = {
  chat: 'OpenAI Chat Completions',
  responses: 'OpenAI Responses',
  messages: 'Anthropic Messages',
}

/** `src` is the JSON path of the item in the original body, used in loss reports. */
export interface Src {
  src?: string
}

export interface IRText extends Src {
  type: 'text'
  text: string
}

export interface IRImage extends Src {
  type: 'image'
  /** Remote URL. Mutually exclusive with `data`. */
  url?: string
  /** Base64 payload without the `data:` prefix. */
  data?: string
  mediaType?: string
  detail?: string
}

export interface IRToolCall extends Src {
  type: 'tool_call'
  id: string
  name: string
  /** JSON-encoded arguments, exactly as the model produced them. */
  arguments: string
}

export interface IRToolResult extends Src {
  type: 'tool_result'
  id: string
  content: Array<IRText | IRImage>
  isError?: boolean
}

export interface IRReasoning extends Src {
  type: 'reasoning'
  text: string
  /** Anthropic thinking signature; required to replay thinking to Anthropic. */
  signature?: string
  /** Opaque redacted thinking payload. */
  redacted?: string
}

export interface IRRefusal extends Src {
  type: 'refusal'
  text: string
}

export type IRPart = IRText | IRImage | IRToolCall | IRToolResult | IRReasoning | IRRefusal

export type IRRole = 'system' | 'developer' | 'user' | 'assistant' | 'tool'

export interface IRMessage extends Src {
  role: IRRole
  content: IRPart[]
}

export interface IRTool {
  name: string
  description?: string
  parameters: Record<string, unknown>
  strict?: boolean
}

export type IRToolChoice =
  | { type: 'auto' | 'none' | 'required' }
  | { type: 'tool'; name: string }

export type IRResponseFormat =
  | { type: 'text' }
  | { type: 'json_object' }
  | {
      type: 'json_schema'
      name?: string
      description?: string
      schema: Record<string, unknown>
      strict?: boolean
    }

export interface IRReasoningConfig {
  /** OpenAI-style effort: none | minimal | low | medium | high | ... */
  effort?: string
  /** Anthropic-style thinking budget. */
  budgetTokens?: number
  /** Explicit on/off. `false` means the caller asked for no reasoning. */
  enabled?: boolean
  /** Responses reasoning summary mode (auto | concise | detailed). */
  summary?: string
}

export interface IRRequest {
  model: string
  messages: IRMessage[]
  maxTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  stop?: string[]
  n?: number
  logprobs?: boolean
  topLogprobs?: number
  stream?: boolean
  tools?: IRTool[]
  toolChoice?: IRToolChoice
  parallelToolCalls?: boolean
  responseFormat?: IRResponseFormat
  verbosity?: string
  reasoning?: IRReasoningConfig
  user?: string
  safetyIdentifier?: string
  metadata?: Record<string, string>
  store?: boolean
  serviceTier?: string
  promptCacheKey?: string
}

/** `refusal`/`pause` come only from Anthropic, `error` only from Responses. */
export type IRFinish =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'refusal'
  | 'pause'
  | 'error'
  | 'other'

/** `input` always includes cached tokens; Anthropic's `input_tokens` does not (see docs/usage.md). */
export interface IRUsage {
  input: number
  output: number
  /** Prompt tokens served from cache. Included in `input`. */
  cacheRead?: number
  /** Prompt tokens written to cache (Anthropic only). Included in `input`. */
  cacheWrite?: number
  /** Reasoning tokens. Included in `output`. */
  reasoning?: number
}

export interface IRResponse {
  id: string
  model: string
  created?: number
  parts: IRPart[]
  finish: IRFinish
  /** Which stop sequence matched, when the protocol says so. */
  stopSequence?: string | null
  usage?: IRUsage
}
