/** Every drop, approximation or filled-in default is recorded; `param` ids match spec/params.yaml. */

export type LossAction =
  /** The value could not be carried and was removed. */
  | 'dropped'
  /** The value was carried, but its meaning changed (clamped, mapped, moved). */
  | 'approximated'
  /** The target needed a value the source did not set, so one was filled in. */
  | 'defaulted'

export interface Loss {
  /** Parameter id from the compatibility matrix, or `unknown:<field>`. */
  param: string
  /** Where the value lived: a JSON path in the source (or target, for `defaulted`). */
  path: string
  action: LossAction
  reason: string
}

export class LossLog {
  readonly items: Loss[] = []

  drop(param: string, path: string, reason: string): void {
    this.items.push({ param, path, action: 'dropped', reason })
  }

  approx(param: string, path: string, reason: string): void {
    this.items.push({ param, path, action: 'approximated', reason })
  }

  defaulted(param: string, path: string, reason: string): void {
    this.items.push({ param, path, action: 'defaulted', reason })
  }
}

/** Losses callers rarely notice but always care about (see docs/hard-params.md). */
export const HARD_PARAMS: readonly string[] = [
  'messages.prefill',
  'n',
  'response_format',
  'tools',
  'tools.hosted',
  'tool_choice',
  'previous_response_id',
  'content.image',
  'content.file',
  'content.audio',
  'tool_result.image',
  'stream.truncated',
]

export class LossError extends Error {
  readonly losses: Loss[]

  constructor(losses: Loss[]) {
    const head = losses
      .slice(0, 5)
      .map((l) => `${l.param} (${l.action} at ${l.path}): ${l.reason}`)
      .join('; ')
    const more = losses.length > 5 ? ` …and ${losses.length - 5} more` : ''
    super(`llm-wire: conversion would lose ${losses.length} parameter(s): ${head}${more}`)
    this.name = 'LossError'
    this.losses = losses
  }
}

/** `true` = any dropped/approximated loss throws; array = only those params throw. */
export type StrictOption = boolean | readonly string[]

export function enforceStrict(losses: Loss[], strict: StrictOption | undefined): void {
  if (!strict) return
  const blocking = losses.filter((l) => {
    if (l.action === 'defaulted') return false
    if (strict === true) return true
    return strict.includes(l.param)
  })
  if (blocking.length > 0) throw new LossError(blocking)
}
