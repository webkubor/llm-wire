import { describe, expect, it } from 'vitest'
import { convertRequest, convertResponse, HARD_PARAMS, LossError, lossHeader, PROTOCOLS } from '../src'
import spec from '../spec/params.json'

const chat = {
  model: 'm',
  messages: [{ role: 'user', content: 'hi' }],
  n: 3,
  seed: 1,
}

describe('strict mode', () => {
  it('reports by default', () => {
    const r = convertRequest(chat, { from: 'chat', to: 'messages' })
    expect(r.losses.map((l) => l.param)).toEqual(expect.arrayContaining(['n', 'seed']))
  })

  it('strict: true throws on any drop', () => {
    expect(() => convertRequest(chat, { from: 'chat', to: 'messages', strict: true })).toThrow(LossError)
  })

  it('strict: HARD_PARAMS only throws for hard params', () => {
    const soft = { ...chat, n: undefined }
    expect(() => convertRequest(soft, { from: 'chat', to: 'messages', strict: HARD_PARAMS })).not.toThrow()
    try {
      convertRequest(chat, { from: 'chat', to: 'messages', strict: HARD_PARAMS })
      expect.unreachable()
    } catch (e) {
      expect((e as LossError).losses.map((l) => l.param)).toEqual(['n'])
    }
  })

  it('defaulted values never throw', () => {
    const r = convertRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, { from: 'chat', to: 'messages', strict: true })
    expect(r.body.max_tokens).toBe(4096)
    expect(r.losses).toEqual([expect.objectContaining({ param: 'max_tokens', action: 'defaulted' })])
  })
})

describe('unknown fields', () => {
  it('are reported, never silently ignored', () => {
    const r = convertRequest({ ...chat, n: undefined, seed: undefined, brand_new_param: true }, { from: 'chat', to: 'responses' })
    expect(r.losses).toContainEqual(expect.objectContaining({ param: 'unknown:brand_new_param', action: 'dropped' }))
  })
})

describe('same protocol', () => {
  it('is a lossless copy', () => {
    for (const p of PROTOCOLS) {
      const body = { model: 'm', anything: { nested: [1] } }
      const r = convertRequest(body, { from: p, to: p })
      expect(r.body).toEqual(body)
      expect(r.body).not.toBe(body)
      expect(r.losses).toEqual([])
    }
  })
})

describe('usage normalisation', () => {
  it('Anthropic cache tokens round-trip through OpenAI totals', () => {
    const msg = {
      id: 'x', type: 'message', role: 'assistant', model: 'c', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn',
      usage: { input_tokens: 50, cache_creation_input_tokens: 2000, cache_read_input_tokens: 8000, output_tokens: 5 },
    }
    const toChat = convertResponse(msg, { from: 'messages', to: 'chat', now: 0 })
    expect(toChat.body.usage).toMatchObject({ prompt_tokens: 10050, prompt_tokens_details: { cached_tokens: 8000 } })
    const back = convertResponse(toChat.body, { from: 'chat', to: 'messages' })
    // cache writes are not representable in Chat, so they come back as fresh input — and that loss was reported
    expect(back.body.usage).toMatchObject({ input_tokens: 2050, cache_read_input_tokens: 8000, output_tokens: 5 })
    expect(toChat.losses.map((l) => l.param)).toContain('usage.cache_write')
  })
})

describe('thinking constraints on Messages', () => {
  it('forced tool disables thinking instead of producing an invalid request', () => {
    const r = convertRequest(
      { model: 'm', messages: [{ role: 'user', content: 'x' }], tools: [{ type: 'function', function: { name: 't', parameters: {} } }], tool_choice: 'required', reasoning_effort: 'high', max_completion_tokens: 30000 },
      { from: 'chat', to: 'messages' },
    )
    expect(r.body.thinking).toBeUndefined()
    expect(r.body.tool_choice).toEqual({ type: 'any' })
  })

  it('temperature is dropped while thinking is on', () => {
    const r = convertRequest(
      { model: 'm', messages: [{ role: 'user', content: 'x' }], reasoning_effort: 'low', temperature: 0.3, max_completion_tokens: 8000 },
      { from: 'chat', to: 'messages' },
    )
    expect(r.body.temperature).toBeUndefined()
    expect(r.body.thinking).toEqual({ type: 'enabled', budget_tokens: 2048 })
  })
})

describe('lossHeader', () => {
  it('lists unique dropped/approximated params, excluding defaults', () => {
    const r = convertRequest(chat, { from: 'chat', to: 'messages' })
    expect(lossHeader(r.losses)).toBe('n, seed')
  })
})

describe('spec', () => {
  it('HARD_PARAMS matches the spec', () => {
    const hard = spec.params.filter((p) => p.hard).map((p) => p.id).sort()
    expect([...HARD_PARAMS].sort()).toEqual(hard)
  })
})

describe('input validation', () => {
  it('rejects unknown protocols and non-object bodies', () => {
    expect(() => convertRequest({}, { from: 'gemini' as never, to: 'chat' })).toThrow(TypeError)
    expect(() => convertRequest([], { from: 'chat', to: 'messages' })).toThrow(TypeError)
  })
})
