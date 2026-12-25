/**
 * What each OpenAI model rejects with a 400, so the Chat and Responses emitters can avoid it.
 * Sources: the model pages, "Using GPT-…" guides and "Migrate to Responses" on developers.openai.com.
 */
import type { IRRequest } from './ir'
import type { LossLog } from './loss'

export interface OpenAIRules {
  /** Accepted reasoning efforts, lowest first; empty when the model takes no reasoning setting. */
  efforts: readonly string[]
  /** The effort used when the request sets none. */
  defaultEffort?: string
  /** Chat Completions accepts function tools only with effort `none` (GPT-5.4 and later). */
  chatToolsNeedNone: boolean
}

const ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** Rules for an OpenAI model id; undefined when the name is not a GPT or o-series model. */
export function openaiRules(model: string): OpenAIRules | undefined {
  const name = model.toLowerCase().replace(/^.*\//, '')
  if (/^o\d/.test(name)) return { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', chatToolsNeedNone: false }
  const m = /^gpt-(\d)(?:\.(\d+))?/.exec(name)
  if (!m || name.startsWith('gpt-oss')) return undefined
  const v = Number(m[1]) * 100 + Number(m[2] ?? 0)
  if (v < 500 || name.startsWith('gpt-5-chat')) return { efforts: [], chatToolsNeedNone: false }

  const chatToolsNeedNone = v >= 504
  if (/-pro\b/.test(name)) return { efforts: v === 500 ? ['high'] : ['medium', 'high', 'xhigh'], defaultEffort: 'high', chatToolsNeedNone }
  if (v === 500) {
    const efforts = name.includes('codex') ? ['low', 'medium', 'high'] : ['minimal', 'low', 'medium', 'high']
    return { efforts, defaultEffort: 'medium', chatToolsNeedNone }
  }
  const efforts = ['low', 'medium', 'high']
  if (v >= 502 || name.includes('codex-max')) efforts.push('xhigh')
  if (v >= 506) efforts.push('max')
  // `none` exists from GPT-5.1 to GPT-6.1, but not on Codex models, GPT-6 Astra or GPT-6.1 Sol.
  const hasNone = v < 602 && !name.includes('codex') && !/^gpt-6-astra|^gpt-6\.1-sol/.test(name)
  if (hasNone) efforts.unshift('none')
  return { efforts, defaultEffort: hasNone && v < 505 ? 'none' : 'medium', chatToolsNeedNone }
}

export interface OpenAISettings {
  effort?: string
  /** The model is reasoning, so temperature, top_p, logprobs and stop are rejected. */
  reasoning: boolean
}

/** Picks an effort the model accepts and tells whether sampling parameters may be sent. */
export function openaiSettings(ir: IRRequest, api: 'chat' | 'responses', wanted: string | undefined, log: LossLog): OpenAISettings {
  const rules = openaiRules(ir.model)
  if (!rules) return wanted === undefined ? { reasoning: false } : { effort: wanted, reasoning: false }
  if (rules.efforts.length === 0) {
    if (wanted !== undefined && wanted !== 'none') log.drop('reasoning', 'reasoning', `${ir.model} has no reasoning setting`)
    return { reasoning: false }
  }
  // GPT-6 and later document `max` for Responses only.
  const allowed = rules.efforts.filter((e) => !(e === 'max' && api === 'chat' && /gpt-[6-9]/i.test(ir.model)))
  let effort = wanted
  if (api === 'chat' && rules.chatToolsNeedNone && ir.tools?.length && allowed.includes('none')) {
    if ((effort ?? rules.defaultEffort) !== 'none') {
      log.approx('reasoning', 'reasoning', `${ir.model} accepts tools on Chat Completions only with effort "none"; use Responses to keep reasoning`)
      effort = 'none'
    }
  } else if (effort !== undefined && !allowed.includes(effort)) {
    const at = ORDER.indexOf(effort)
    // The nearest accepted level: the next one up, or the highest there is.
    const next = at < 0 ? undefined : (allowed.find((e) => ORDER.indexOf(e) > at) ?? allowed[allowed.length - 1])
    if (next === undefined) log.drop('reasoning', 'reasoning', `effort "${effort}" is not supported by ${ir.model}`)
    else log.approx('reasoning', 'reasoning', `effort "${effort}" is not supported by ${ir.model}; "${next}" was used`)
    effort = next
  }
  const reasoning = (effort ?? rules.defaultEffort) !== 'none'
  return effort === undefined ? { reasoning } : { effort, reasoning }
}

/** Sampling fields a reasoning model rejects, reported and removed. Values equal to the default are removed silently. */
export function dropSampling(ir: IRRequest, log: LossLog): IRRequest {
  const { temperature, topP, logprobs, topLogprobs, stop, ...rest } = ir
  const why = `${ir.model} rejects it while reasoning`
  if (temperature !== undefined && temperature !== 1) log.drop('temperature', 'temperature', why)
  if (topP !== undefined && topP !== 1) log.drop('top_p', 'top_p', why)
  if (logprobs) log.drop('logprobs', 'logprobs', why)
  if (topLogprobs !== undefined) log.drop('top_logprobs', 'top_logprobs', why)
  if (stop !== undefined && stop.length > 0) log.drop('stop', 'stop', why)
  return rest
}

/** OpenAI rejects an object schema without `properties`. */
export function objectSchema(schema: Record<string, unknown>): Record<string, unknown> {
  return schema.type === 'object' && schema.properties === undefined ? { ...schema, properties: {} } : schema
}
