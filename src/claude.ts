/**
 * What each Claude model rejects with a 400, so the Messages emitter can avoid it.
 * Sources: the "Thinking configuration", "Effort", "Define tools" and "Errors" pages on platform.claude.com.
 */
export interface ClaudeRules {
  /** `adaptive`: thinking {type: adaptive} + output_config.effort. `budget`: thinking {type: enabled, budget_tokens}. */
  thinking: 'adaptive' | 'budget'
  /** Accepts thinking {type: disabled}. */
  canDisableThinking: boolean
  /** Accepts temperature / top_p / top_k (API versions before 2026-10-21). */
  sampling: boolean
  /** Accepts tool_choice any / tool. */
  forcedTool: boolean
  /** Accepts a final assistant message to continue. */
  prefill: boolean
  efforts: readonly string[]
}

const BASE_EFFORTS = ['low', 'medium', 'high'] as const

/**
 * Rules for a Claude model id, including Bedrock/Vertex style ids; undefined when the name is not a Claude model.
 * Claude names without a readable version get the newest, most restrictive rules.
 */
export function claudeRules(model: string): ClaudeRules | undefined {
  const name = /claude.*$/i.exec(model)?.[0].toLowerCase()
  if (name === undefined) return undefined
  const m = /(opus|sonnet|haiku|fable|mythos)-(\d{1,2})(?:[-.](\d{1,2}))?(?!\d)/.exec(name)
  // claude-3-5-sonnet-…, claude-2.1, claude-instant-…: the version comes before the family, or there is none.
  const old = /^claude-(?:[123](?!\d)|instant)/.test(name)
  const family = m?.[1] ?? ''
  const v = old ? 0 : m ? Number(m[2]) * 100 + Number(m[3] ?? 0) : Number.POSITIVE_INFINITY
  if (v < 406) return { thinking: 'budget', canDisableThinking: true, sampling: true, forcedTool: true, prefill: true, efforts: [] }

  const always = family === 'fable' || family === 'mythos'
  const haiku = family === 'haiku'
  return {
    thinking: 'adaptive',
    canDisableThinking: !always && v < (haiku ? 506 : 505),
    sampling: v === 406,
    forcedTool: name.includes('mythos-preview') || v < (haiku ? 506 : always ? 501 : 505),
    prefill: false,
    efforts: v === 406 || name.includes('mythos-preview') ? [...BASE_EFFORTS, 'max'] : [...BASE_EFFORTS, 'xhigh', 'max'],
  }
}
