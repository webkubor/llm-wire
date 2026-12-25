import { describe, expect, it } from 'vitest'
import { convertRequest, openaiRules, type Protocol } from '../src'

const conv = (to: Protocol, model: string, body: Record<string, unknown>) =>
  convertRequest({ max_tokens: 1000, messages: [{ role: 'user', content: 'hi' }], ...body }, { from: 'messages', to, model })
const params = (r: ReturnType<typeof conv>): string[] => r.losses.map((l) => l.param)
const tools = [{ name: 'f', input_schema: { type: 'object' } }]
const effort = (e: string) => ({ thinking: { type: 'adaptive' }, output_config: { effort: e } })

describe('openaiRules', () => {
  it.each([
    ['o3', 'low,medium,high', 'medium'],
    ['gpt-4o', '', undefined],
    ['gpt-5-mini', 'minimal,low,medium,high', 'medium'],
    ['gpt-5-pro', 'high', 'high'],
    ['gpt-5.1', 'none,low,medium,high', 'none'],
    ['openai/gpt-5.2', 'none,low,medium,high,xhigh', 'none'],
    ['gpt-5.3-codex', 'low,medium,high,xhigh', 'medium'],
    ['gpt-5.5', 'none,low,medium,high,xhigh', 'medium'],
    ['gpt-6-sol', 'none,low,medium,high,xhigh,max', 'medium'],
    ['gpt-6-astra', 'low,medium,high,xhigh,max', 'medium'],
    ['gpt-6.1-sol', 'low,medium,high,xhigh,max', 'medium'],
    ['gpt-6.3-astra', 'low,medium,high,xhigh,max', 'medium'],
  ])('%s', (model, efforts, def) => {
    const r = openaiRules(model)
    expect(r?.efforts.join()).toBe(efforts)
    expect(r?.defaultEffort).toBe(def)
  })

  it('leaves other models alone', () => {
    for (const m of ['glm-5.3', 'gpt-oss-120b', 'deepseek-chat']) expect(openaiRules(m)).toBeUndefined()
    const r = conv('chat', 'glm-5.3', { temperature: 0.2, ...effort('max') })
    expect(r.body).toMatchObject({ temperature: 0.2, reasoning_effort: 'max' })
  })
})

describe('requests an OpenAI model would reject', () => {
  it('drops sampling and stop only while the model reasons', () => {
    const body = { temperature: 0.2, top_p: 0.5, stop_sequences: ['END'] }
    expect(conv('chat', 'gpt-5.2', body).body).toMatchObject({ temperature: 0.2, top_p: 0.5, stop: ['END'] })
    for (const [model, extra] of [['gpt-5.2', effort('high')], ['gpt-6.3-astra', {}]] as const) {
      const r = conv('chat', model, { ...body, ...extra })
      for (const k of ['temperature', 'top_p', 'stop']) expect(r.body).not.toHaveProperty(k)
      expect(params(r)).toEqual(expect.arrayContaining(['temperature', 'top_p', 'stop']))
    }
  })

  it('uses the nearest accepted effort', () => {
    const off = { thinking: { type: 'disabled' } }
    expect(conv('responses', 'gpt-5.2', off).body.reasoning).toEqual({ effort: 'none' })
    expect(conv('responses', 'gpt-6.3-astra', off).body.reasoning).toEqual({ effort: 'low' })
    expect(conv('responses', 'gpt-5.2', effort('max')).body.reasoning).toEqual({ effort: 'xhigh' })
    expect(conv('responses', 'gpt-6.3-astra', effort('max')).body.reasoning).toEqual({ effort: 'max' })
    expect(conv('chat', 'gpt-6.3-astra', effort('max')).body.reasoning_effort).toBe('xhigh')
    expect(conv('chat', 'gpt-4o', effort('high')).body).not.toHaveProperty('reasoning_effort')
  })

  it('turns reasoning off for tools on Chat where the model requires it', () => {
    const r = conv('chat', 'gpt-6-sol', { tools, ...effort('high') })
    expect(r.body.reasoning_effort).toBe('none')
    expect(params(r)).toContain('reasoning')
    expect(conv('responses', 'gpt-6-sol', { tools, ...effort('high') }).body.reasoning).toEqual({ effort: 'high' })
  })

  it('leaves out empty tools and messages, and keeps limits in range', () => {
    const hosted = { tools: [{ type: 'web_search_20250305', name: 'web_search' }], tool_choice: { type: 'any' } }
    for (const to of ['chat', 'responses'] as const) {
      const r = conv(to, 'gpt-5.2', hosted)
      expect(r.body).not.toHaveProperty('tools')
      expect(r.body).not.toHaveProperty('tool_choice')
    }
    const messages = [{ role: 'user', content: 'x' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 't', signature: 's' }] }, { role: 'user', content: 'y' }]
    expect(conv('chat', 'gpt-5.2', { messages }).body.messages).toHaveLength(2)
    expect(conv('responses', 'gpt-5.2', { max_tokens: 1 }).body.max_output_tokens).toBe(16)
    expect(conv('chat', 'gpt-5.2', { stop_sequences: ['1', '2', '3', '4', '5'] }).body.stop).toHaveLength(4)
    expect(conv('responses', 'gpt-5.2', { tools }).body.tools).toMatchObject([{ parameters: { type: 'object', properties: {} } }])
  })
})

describe('thinking text', () => {
  it('is requested from Claude when a Responses caller wants summaries', () => {
    const body = { input: 'hi', reasoning: { effort: 'high', summary: 'auto' } }
    const r = convertRequest(body, { from: 'responses', to: 'messages', model: 'claude-opus-5-6' })
    expect(r.body).toMatchObject({ thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'high' } })
    expect(params(r)).toEqual(['max_tokens'])
  })

  it('converts adaptive thinking and effort from Messages', () => {
    const r = conv('responses', 'gpt-6.3-astra', { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort: 'medium' } })
    expect(r.body.reasoning).toEqual({ effort: 'medium', summary: 'auto' })
  })
})
