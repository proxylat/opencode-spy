/**
 * opencode-spy — merged server plugin (v2 `{ id, setup }` shape).
 *
 * Combines the passive capture observer (see ./capture.ts) with the session
 * vitals tracker (per-tool latency, per-step cost/tokens, history, /spy):
 * one plugin id, one setup, one live dir. Either half failing never breaks
 * the other — every boundary is guarded.
 */

import capturePlugin from "./capture.ts"
import { isFunction, isString } from "./spy-core.ts"
import {
  costOf,
  modelOf,
  splitOf,
  totalOf,
  type TokenSplit,
  type ToolRecord,
  zeroTokens,
} from "./spy-core.ts"
import { existsSync, openSync, readdirSync, readFileSync, readSync, closeSync, statSync, writeFileSync } from "node:fs"
import { spawn } from "node:child_process"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const ID = "opencode-spy"
const HIST_KEY = "spy.history.v1"
const MAX_SESSIONS = 50
const MAX_TOOL_ROWS = 500

interface SessionHist {
  id: string
  endedAt: number
  model: string
  cost: number
  tokens: TokenSplit
  steps: number
  tools: Record<string, { calls: number; ms: number; errors: number }>
}

interface Hist {
  sessions: SessionHist[]
  tools: ToolRecord[]
}

const emptyHist = (): Hist => ({ sessions: [], tools: [] })

async function loadHist(storage: any): Promise<Hist> {
  try {
    const raw = await storage.get(HIST_KEY)

    if (!raw) return emptyHist()
    const h = isString(raw) ? JSON.parse(raw) : raw

    if (!Array.isArray(h.sessions)) return emptyHist()

    return { sessions: h.sessions, tools: Array.isArray(h.tools) ? h.tools : [] }
  } catch {
    return emptyHist()
  }
}

async function saveHist(storage: any, h: Hist): Promise<void> {
  try {
    await storage.set(
      HIST_KEY,
      JSON.stringify({
        sessions: h.sessions.slice(-MAX_SESSIONS),
        tools: h.tools.slice(-MAX_TOOL_ROWS),
      }),
    )
  } catch {}
}

function addTokens(a: TokenSplit, b: TokenSplit): TokenSplit {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    reasoning: a.reasoning + b.reasoning,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  }
}

// --- spy-JS ONL reseed -------------------------------------------------------
// opencode-spy (when `"capture": true` in ~/.config/opencode/opencode-spy.json)
// logs every raw server event to
//   ~/.local/share/opencode-spy/<projectID>/<sessionID>.jsonl
// (legacy: ~/.local/share/harness-spy/...), envelope:
//   { v, seq, at, hook, sessionID, payload }
// with payload = raw event ({ type, properties }). Its message.updated lines
// carry properties.info.tokens for EVERY assistant message — including ones
// from before a server restart, which spy's own live map never saw. So the
// spy file is the most durable floor source: parse per-message max tokens/
// cost (max-wins per message id, same dedup the TUI uses) and take max()
// against the live+storage sums. Fully guarded: missing files, bad JSON,
// huge files (tail-capped), unknown shapes all yield zero, never throw.
const SPY_MAX_BYTES = 8 * 1024 * 1024
const spyCache = new Map<string, { mtimeMs: number; size: number; result: { tokens: number; cost: number; steps: number; ttftMs: number | null } }>()

function spyRoots(): string[] {
  const roots = [
    join(homedir(), ".local", "share", "opencode-spy"),
    join(homedir(), ".local", "share", "harness-spy"),
  ]

  try {
    for (const p of [
      join(homedir(), ".config", "opencode", "opencode-spy.json"),
      join(homedir(), ".config", "opencode", "harness-spy.json"),
    ]) {
      const cfg = JSON.parse(readFileSync(p, "utf8"))

      if (isString(cfg?.dir) && cfg.dir) roots.unshift(cfg.dir)
    }
  } catch {}

  return roots
}

interface SpyTotal {
  tokens: number
  cost: number
  steps: number
  ttftMs: number | null
}

function spyTotalFor(sessionID: string): SpyTotal {
  const zero: SpyTotal = { tokens: 0, cost: 0, steps: 0, ttftMs: null }
  const sid = String(sessionID ?? "")

  if (!sid) return zero

  try {
    const name = `${sid.replace(/[^\w.-]/g, "_")}.jsonl`
    let newest = { mtimeMs: 0, size: 0, path: "" }

    for (const root of spyRoots()) {
      let projects: string[] = []

      try {
        projects = readdirSync(root)
      } catch {
        continue
      }

      for (const proj of projects) {
        const fp = join(root, proj, name)

        try {
          const st = statSync(fp)

          if (st.isFile() && st.mtimeMs >= newest.mtimeMs) {
            newest = { mtimeMs: st.mtimeMs, size: st.size, path: fp }
          }
        } catch {}
      }
    }

    if (!newest.path) return zero
    const hit = spyCache.get(sid)

    if (hit && hit.mtimeMs === newest.mtimeMs && hit.size === newest.size) return hit.result
    let text = ""

    try {
      if (newest.size > SPY_MAX_BYTES) {
        const fd = openSync(newest.path, "r")

        try {
          const buf = Buffer.alloc(SPY_MAX_BYTES)
          const n = readSync(fd, buf, 0, SPY_MAX_BYTES, newest.size - SPY_MAX_BYTES)
          text = buf.toString("utf8", 0, n)
        } finally {
          try {
            closeSync(fd)
          } catch {}
        }
      } else {
        text = readFileSync(newest.path, "utf8")
      }
    } catch {
      return zero
    }

    const perMsg = new Map<string, { tokens: number; cost: number }>()
    let pendingStart: number | null = null
    let ttftMs: number | null = null

    for (const line of text.split("\n")) {
      if (line.indexOf("execution.started") !== -1 || line.indexOf("text.delta") !== -1) {
        try {
          const tenv = JSON.parse(line)

          if (tenv?.hook === "event") {
            const tev = tenv?.payload ?? {}
            const ttp = String(tev?.type ?? "")
            const tcr = Number(tev?.created)

            if (ttp === "session.execution.started") {
              if (Number.isFinite(tcr)) pendingStart = tcr
            } else if (ttp === "session.text.delta" && pendingStart != null) {
              if (Number.isFinite(tcr) && tcr >= pendingStart) {
                ttftMs = Math.max(0, tcr - pendingStart)
                pendingStart = null
              }
            }
          }
        } catch {}
      }

      if (!line || line.indexOf("message.updated") === -1) continue

      try {
        const env = JSON.parse(line)

        if (env?.hook !== "event") continue
        const ev = env?.payload ?? {}

        if (String(ev?.type ?? "") !== "message.updated") continue
        const info = ev?.properties?.info ?? ev?.info ?? {}

        if ((info?.role ?? info?.type) !== "assistant") continue
        const id = String(info?.id ?? ev?.properties?.messageID ?? "")

        if (!id) continue
        const t = splitOf(info)
        const n = (Number(t.input) || 0) + (Number(t.output) || 0) + (Number(t.reasoning) || 0)
        const c = Number(costOf(info)) || 0
        const prev = perMsg.get(id)

        if (!prev || n > prev.tokens || c > prev.cost) {
          perMsg.set(id, { tokens: Math.max(n, prev?.tokens ?? 0), cost: Math.max(c, prev?.cost ?? 0) })
        }
      } catch {}
    }

    const result: SpyTotal = { tokens: 0, cost: 0, steps: 0, ttftMs: null }

    for (const v of perMsg.values()) {
      result.tokens += v.tokens
      result.cost += v.cost

      if (v.tokens > 0) result.steps += 1
    }

    result.ttftMs = ttftMs

    try {
      if (result.ttftMs != null && newest.path) {
        const safe = String(sessionID).replace(/[^\w.-]/g, "_")
        writeFileSync(join(dirname(newest.path), `ttft-${safe}.json`), JSON.stringify({ ttftMs: result.ttftMs }))
      }
    } catch {}

    spyCache.set(sid, { mtimeMs: newest.mtimeMs, size: newest.size, result })

    if (spyCache.size > 50) {
      const first = spyCache.keys().next().value

      if (first) spyCache.delete(first)
    }

    return result
  } catch {
    return zero
  }
}

async function setupVitals(ctx: any) {
  const storage = ctx?.storage
  const live = new Map<string, SessionHist>()
  const pending = new Map<string, number>() // callID -> start epoch ms

  const sess = (sessionID: string): SessionHist => {
    let s = live.get(sessionID)

    if (!s) {
      s = {
        id: sessionID,
        endedAt: 0,
        model: "unknown",
        cost: 0,
        tokens: zeroTokens(),
        steps: 0,
        tools: {},
      }
      live.set(sessionID, s)
    }

    return s
  }

  const flush = async (sessionID: string) => {
    const s = live.get(sessionID)

    if (!s || !storage) return
    live.delete(sessionID)

    if (s.steps === 0 && Object.keys(s.tools).length === 0) return
    s.endedAt = Date.now()
    const h = await loadHist(storage)
    h.sessions.push(s)
    await saveHist(storage, h)
  }

  // --- per-tool latency (self-timed; the hook carries no timing) ---
  try {
    await ctx.tool.hook("execute.before", async (event: any) => {
      if (event?.callID) pending.set(String(event.callID), Date.now())
    })
    await ctx.tool.hook("execute.after", async (event: any) => {
      const callID = event?.callID ? String(event.callID) : ""
      const start = pending.get(callID)
      pending.delete(callID)
      const ms = start ? Date.now() - start : 0
      const tool = String(event?.tool ?? "unknown")
      const sessionID = String(event?.sessionID ?? "")
      const status = String(event?.status ?? "completed")

      if (storage && sessionID) {
        const h = await loadHist(storage)
        h.tools.push({ sessionID, at: Date.now(), tool, ms, status })
        await saveHist(storage, h)
      }

      if (sessionID) {
        const s = sess(sessionID)
        const t = s.tools[tool] ?? { calls: 0, ms: 0, errors: 0 }
        t.calls += 1
        t.ms += ms

        if (status === "error") t.errors += 1
        s.tools[tool] = t
      }
    })
  } catch {}

  // --- unified event stream (single AbortSignal, filter by type) ---
  const controller = new AbortController()

  const stepTypes = new Set([
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "message.updated",
  ])

  void (async () => {
    try {
      for await (const ev of ctx.event.subscribe({
        signal: controller.signal,
      })) {
        const type = String(ev?.type ?? "")

        const p =
          ev?.data ??
          ev?.properties ??
          ev?.payload ??
          ev ??
          {}

        if (stepTypes.has(type)) {
          if (type === "message.updated") {
            const info = p?.info ?? p

            if ((info?.role ?? info?.info?.role) !== "assistant") continue
            const completed = Number(info?.time?.completed ?? info?.info?.time?.completed)

            if (!Number.isFinite(completed)) continue
          }

          const sessionID = String(p.sessionID ?? p.session_id ?? p?.info?.sessionID ?? "")

          if (!sessionID) continue
          const s = sess(sessionID)
          s.steps += 1
          const src = p?.info ?? p
          s.model = modelOf(src)
          s.cost += costOf(src)
          s.tokens = addTokens(s.tokens, splitOf(src))
        } else if (type === "session.deleted" || type === "session.idle") {
          const sessionID = String(p.sessionID ?? p.session_id ?? p.id ?? p?.info?.id ?? "")

          if (sessionID) await flush(sessionID)
        }
      }
    } catch {}
  })()

  const spyViewer = async (): Promise<{ url: string; state: string }> => {
    let port = 0

    for (const k of ["OPENCODE_SPY_PORT", "HARNESS_SPY_PORT"]) {
      const n = Number(process.env[k])

      if (Number.isFinite(n) && n > 0) { port = n; break }
    }

    if (!port) {
      for (const f of [join(homedir(), ".config", "opencode", "opencode-spy.json"), join(homedir(), ".config", "opencode", "harness-spy.json")]) {
        try {
          const n = Number(JSON.parse(readFileSync(f, "utf8"))?.port)

          if (Number.isFinite(n) && n > 0) { port = n; break }
        } catch {}
      }
    }

    if (!port) port = 7717
    const url = `http://127.0.0.1:${port}`
    let state = "not running"

    try {
      const ctl = new AbortController()
      const to = setTimeout(() => ctl.abort(), 300)

      try {
        const r = await fetch(`${url}/api/sessions?limit=1`, { signal: ctl.signal })
        state = r.ok ? "running" : `http ${r.status}`
      } finally { clearTimeout(to) }
    } catch {}

    return { url, state }
  }

  // --- RPC: let the TUI reseed cumulative floors after ITS restart ---
  // Server storage outlives TUI restarts, so sessionTotal() restores
  // tokens the fresh TUI never saw (compacted-away history included).
  // Fully guarded: dynamic import (a static one would kill the whole
  // server plugin if @opencode-ai/plugin doesn't resolve for local
  // plugins), lazy zod, missing ctx.rpc — any failure just skips RPC
  // and the TUI falls back to its local window sum.
  try {
    const mod: any = await import("@opencode-ai/plugin").catch(() => null)
    const z = mod?.tool?.schema

    if (ctx?.rpc?.register && z) {
      let rpcDef: any = null

      try {
        rpcDef = (await import("./rpc.ts"))?.SpyRpc ?? null
      } catch {
        rpcDef = null
      }

      if (!rpcDef) {
        rpcDef = {
          id: ID,
          methods: {
            sessionTotal: {
              input: z.object({ sessionID: z.string() }),
              output: z.object({
                tokens: z.number(),
                cost: z.number(),
                steps: z.number(),
                ttftMs: z.number().nullable(),
              }),
            },
          },
        }
      }

      await ctx.rpc.register(
        rpcDef,
        {
          sessionTotal: async ({ sessionID }: any) => {
            const sid = String(sessionID ?? "")
            let tokens = 0
            let cost = 0
            let steps = 0
            const s = sid ? live.get(sid) : undefined

            if (s) {
              tokens += totalOf(s.tokens)
              cost += s.cost
              steps += s.steps
            }

            if (storage) {
              const h = await loadHist(storage)

              for (const x of h.sessions) {
                if (x.id !== sid) continue
                tokens += totalOf(x.tokens)
                cost += x.cost
                steps += x.steps
              }
            }

            // Spy JSONL floor: survives server restarts too (spy's live
            // map does not). Max-wins against the live+storage sums.
            let ttftMs: number | null = null

            if (sid) {
              const spy = spyTotalFor(sid)

              if (spy.tokens > tokens) tokens = spy.tokens

              if (spy.cost > cost) cost = spy.cost

              if (spy.steps > steps) steps = spy.steps

              if (spy.ttftMs != null) ttftMs = spy.ttftMs
            }

            return { tokens, cost, steps, ttftMs }
          },
          // One /spy: TUI calls this, server starts the viewer if needed.
          ensureViewer: async () => {
              let vw = await spyViewer()

              if (vw.state === "running") return vw

              try {
                const abs = join(homedir(), ".local", "bin", "opencode-spy")
                const bin = existsSync(abs) ? abs : "opencode-spy"
                const child = spawn(bin, [], { detached: true, stdio: "ignore" })
                child.unref()
              } catch (e) {
                const msg = e instanceof Error ? e.message : String(e)

                return { url: vw.url, state: `failed: ${msg.slice(0, 80)}` }
              }

              return { url: vw.url, state: "started" }
            },
        },
      )
    }
  } catch {}

  return () => {
    try {
      controller.abort()
    } catch {}
  }
}

export default {
  id: "opencode-spy",
  async setup(ctx: any) {
    const cleanups: Array<() => void> = []

    try {
      const c = await capturePlugin?.setup?.(ctx)

      if (isFunction(c)) cleanups.push(c)
    } catch {}

    try {
      const v = await setupVitals(ctx)

      if (isFunction(v)) cleanups.push(v)
    } catch {}

    return () => {
      for (const c of cleanups) {
        try {
          c()
        } catch {}
      }
    }
  },
}
