import type { IRImage, IRText } from './ir'
import type { LossLog } from './loss'

export type Obj = Record<string, unknown>

export function tag<T extends { src?: string }>(x: T, src: string): T {
  x.src = src
  return x
}

export function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined
}

export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

export function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined
}

/** Assign only when the value is defined, so emitted bodies stay minimal. */
export function put<T extends object>(target: T, key: string, value: unknown): void {
  if (value !== undefined) (target as Obj)[key] = value
}

/** Unknown fields are the main source of silent drops, so every one is reported. */
export function reportUnknown(
  obj: Obj,
  known: ReadonlySet<string>,
  path: string,
  log: LossLog,
): void {
  for (const key of Object.keys(obj)) {
    if (!known.has(key)) {
      log.drop(`unknown:${key}`, path ? `${path}.${key}` : key, 'field is not part of the source protocol as understood by llm-wire')
    }
  }
}

const DATA_URL = /^data:([^;,]+);base64,(.*)$/s

export function imageFromUrl(url: string, detail?: string): IRImage {
  const m = DATA_URL.exec(url)
  const img: IRImage = m ? { type: 'image', mediaType: m[1], data: m[2] } : { type: 'image', url }
  if (detail !== undefined) img.detail = detail
  return img
}

export function imageToUrl(img: IRImage): string {
  if (img.url !== undefined) return img.url
  return `data:${img.mediaType ?? 'application/octet-stream'};base64,${img.data ?? ''}`
}

/** Text parts or a plain string → IR text parts. */
export function textParts(content: unknown): IRText[] {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  const out: IRText[] = []
  for (const p of asArray(content)) {
    if (isObj(p) && typeof p.text === 'string') out.push({ type: 'text', text: p.text })
  }
  return out
}

export function joinText(parts: ReadonlyArray<{ type: string }>): string {
  return parts
    .filter((p): p is IRText => p.type === 'text')
    .map((p) => p.text)
    .join('')
}

/** Parse JSON tool arguments; returns undefined on invalid JSON. */
export function parseArgs(args: string): Obj | undefined {
  if (args.trim() === '') return {}
  try {
    const v: unknown = JSON.parse(args)
    return isObj(v) ? v : undefined
  } catch {
    return undefined
  }
}
