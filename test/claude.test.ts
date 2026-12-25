import { describe, expect, it } from 'vitest'
import { claudeRules, convertRequest, HARD_PARAMS, LossError, type ConvertOptions } from '../src'

const tool = { type: 'function', function: { name: 'f', parameters: {} } }
const conv = (model: string, body: Record<string, unknown>, opts: Partial<ConvertOptions> = {}) =>
  convertRequest({ messages: [{ role: 'user', content: 'hi' }], ...body, model }, { from: 'chat', to: 'messages', ...opts })
const params = (r: ReturnType<typeof conv>): string[] => r.losses.map((l) => l.param)

describe('claudeRules', () => {
  it.each([
    // model, thinking, canDisable, sampling, forcedTool, prefill
    ['claude-3-5-sonnet-20241022', 'budget', true, true, true, true],
    ['claude-opus-4-20250514', 'budget', true, true, true, true],
    ['claude-haiku-4-5-20251001', 'budget', true, true, true, true],
    ['claude-sonnet-4-6', 'adaptive', true, true, true, false],
    ['claude-opus-4-7', 'adaptive', true, false, true, false],
    ['claude-opus-5', 'adaptive', true, false, true, false],
    ['claude-haiku-5-5', 'adaptive', true, false, true, false],
    ['claude-fable-5', 'adaptive', false, false, true, false],
    ['claude-mythos-preview', 'adaptive', false, false, true, false],
    ['claude-fable-5-2', 'adaptive', false, false, false, false],
    ['claude-sonnet-5-5', 'adaptive', false, false, false, false],
    ['us.anthropic.claude-opus-5-6-v1:0', 'adaptive', false, false, false, false],
    ['claude-next', 'adaptive', false, false, false, false],
  ])('%s', (model, thinking, canDisableThinking, sampling, forcedTool, prefill) => {
    expect(claudeRules(model)).toMatchObject({ thinking, canDisableThinking, sampling, forcedTool, prefill })
  })

  it('leaves other models alone', () => {
    expect(claudeRules('glm-5.3')).toBeUndefined()
    expect(conv('glm-5.3', { reasoning_effort: 'low' }).body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 })
  })
})

describe('requests a Claude model would reject', () => {
  it('uses adaptive thinking and effort, and drops sampling', () => {
    const r = conv('claude-opus-5-6', { reasoning_effort: 'high', temperature: 0.2, top_p: 0.9 })
    expect(r.body).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'high' } })
    expect(r.body).not.toHaveProperty('temperature')
    expect(r.body).not.toHaveProperty('top_p')
    expect(params(r)).toEqual(['max_tokens', 'temperature', 'top_p'])
  })

  it('falls back to a supported effort', () => {
    expect(conv('claude-opus-5-6', { reasoning_effort: 'minimal' }).body.output_config).toEqual({ effort: 'low' })
    expect(conv('claude-opus-4-6', { reasoning_effort: 'xhigh' }).body.output_config).toEqual({ effort: 'high' })
  })

  it('turns thinking off only where the model allows it', () => {
    expect(conv('claude-opus-5', { reasoning_effort: 'none' }).body.thinking).toEqual({ type: 'disabled' })
    const r = conv('claude-opus-5-6', { reasoning_effort: 'none' })
    expect(r.body.thinking).toBeUndefined()
    expect(r.body.output_config).toEqual({ effort: 'low' })
    expect(params(r)).toContain('reasoning')
  })

  it('relaxes a forced tool only where it is rejected, and strict still refuses', () => {
    const body = { tools: [tool], tool_choice: 'required', reasoning_effort: 'high' }
    expect(conv('claude-opus-5', body).body).toMatchObject({ tool_choice: { type: 'any' }, thinking: { type: 'adaptive' } })
    const r = conv('claude-opus-5-6', body)
    expect(r.body.tool_choice).toEqual({ type: 'auto' })
    expect(params(r)).toContain('tool_choice')
    expect(() => conv('claude-opus-5-6', body, { strict: HARD_PARAMS })).toThrow(LossError)
  })

  it('never ends with an assistant message on models without prefill', () => {
    const messages = [{ role: 'user', content: 'x' }, { role: 'assistant', content: '{' }]
    expect(conv('claude-haiku-4-5', { messages }).body.messages).toHaveLength(2)
    const r = conv('claude-opus-5-6', { messages })
    expect((r.body.messages as unknown[]).at(-1)).toEqual({ role: 'user', content: 'Continue.' })
    expect(params(r)).toContain('messages.prefill')
  })

  it('does not send temperature with top_p, or sampling with the 2026-10-21 API', () => {
    const body = { temperature: 0.5, top_p: 0.9 }
    const both = conv('claude-haiku-4-5', body)
    expect(both.body.temperature).toBe(0.5)
    expect(both.body).not.toHaveProperty('top_p')
    expect(conv('claude-haiku-4-5', body, { anthropicVersion: '2026-10-21' }).body).not.toHaveProperty('temperature')
  })
})

describe('shapes Messages rejects', () => {
  it('leaves out blank text and empty messages', () => {
    const r = conv('m', { messages: [{ role: 'user', content: 'a' }, { role: 'assistant', content: '' }, { role: 'user', content: ' \n' }] })
    expect(r.body.messages).toEqual([{ role: 'user', content: 'a' }])
    expect(params(r)).toContain('messages.blank')
  })

  it('sends a system-only request as a user message', () => {
    const r = conv('m', { messages: [{ role: 'system', content: 's' }] })
    expect(r.body.messages).toEqual([{ role: 'user', content: 's' }])
    expect(r.body).not.toHaveProperty('system')
    expect(params(r)).toContain('system')
  })

  it('sends the system prompt as a user message when the other messages are blank', () => {
    const r = conv('m', { messages: [{ role: 'system', content: ' ' }, { role: 'system', content: 's' }, { role: 'user', content: '' }] })
    expect(r.body.messages).toEqual([{ role: 'user', content: 's' }])
  })

  it('trims trailing whitespace from a prefill', () => {
    const r = conv('claude-haiku-4-5', { messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'A: ' }] })
    expect((r.body.messages as unknown[]).at(-1)).toEqual({ role: 'assistant', content: 'A:' })
  })

  it('drops whitespace stop sequences and tool_choice without tools', () => {
    const r = conv('m', { stop: ['\n', 'END'], tool_choice: 'required', parallel_tool_calls: false })
    expect(r.body.stop_sequences).toEqual(['END'])
    expect(r.body).not.toHaveProperty('tool_choice')
    expect(params(r)).toEqual(expect.arrayContaining(['stop', 'tool_choice']))
  })

  it('completes tool schemas and cleans tool ids on both sides', () => {
    const r = conv('m', {
      tools: [tool],
      messages: [
        { role: 'user', content: 'x' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'functions.f:0', type: 'function', function: { name: 'f', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'functions.f:0', content: 'ok' },
      ],
    })
    expect(r.body.tools).toEqual([{ name: 'f', input_schema: { type: 'object' } }])
    const text = JSON.stringify(r.body.messages)
    expect(text).toContain('"id":"functions_f_0"')
    expect(text).toContain('"tool_use_id":"functions_f_0"')
  })
})
