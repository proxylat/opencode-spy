/** Shared record shapes + compact formatters (server + TUI import this). */

export interface TokenSplit {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface StepRecord {
  sessionID: string
  at: number
  model: string
  cost: number
  tokens: TokenSplit
}

export interface ToolRecord {
  sessionID: string
  at: number
  tool: string
  ms: number
  status: string
}

export const zeroTokens = (): TokenSplit => ({
  input: 0,
  output: 0,
  reasoning: 0,
  cacheRead: 0,
  cacheWrite: 0,
})

export function isString(value: unknown): value is string {
  return typeof value === "string"
}

export function isNumber(value: unknown): value is number {
  return typeof value === "number"
}

export function isBigInt(value: unknown): value is bigint {
  return typeof value === "bigint"
}

export function isFunction(value: any): value is (...args: any[]) => any {
  return typeof value === "function"
}

export function isObject(value: any): value is object {
  return typeof value === "object" && value !== null
}

export function num(v: any): number {
  const n = isString(v) ? Number(v) : v

  return isNumber(n) && Number.isFinite(n) ? n : 0
}

/** Read a token split from any opencode message/step shape (incl. cache.read). */
export function splitOf(src: any): TokenSplit {
  const t = src?.tokens ?? src?.info?.tokens ?? src?.usage ?? {}
  const cache = t.cache ?? {}

  return {
    input: num(t.input),
    output: num(t.output),
    reasoning: num(t.reasoning),
    cacheRead: num(cache.read ?? t.cacheRead),
    cacheWrite: num(cache.write ?? t.cacheWrite),
  }
}

export function totalOf(t: TokenSplit): number {
  return t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite
}

export function costOf(src: any): number {
  for (const c of [src?.cost, src?.info?.cost, src?.usage?.cost, src?.metrics?.cost]) {
    const n = num(c)

    if (n > 0) return n
  }

  return 0
}

export function modelOf(src: any): string {
  return String(src?.modelID ?? src?.model ?? src?.info?.modelID ?? "unknown")
}

/** 1234 -> "1.2k", 1500000 -> "1.5M" */
export function compact(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`

  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`

  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`

  return String(Math.round(n))
}

/** 1500 -> "$0.002", 0.004 -> "<$0.01" */
export function money(n: number): string {
  if (!(n > 0)) return "$0.00"

  if (n < 0.01) return "<$0.01"

  if (n < 1) return `$${n.toFixed(3)}`

  return `$${n.toFixed(2)}`
}

/** ms -> "850ms" | "2.1s" | "1.2m" */
export function dur(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`

  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`

  return `${(ms / 60000).toFixed(1)}m`
}
