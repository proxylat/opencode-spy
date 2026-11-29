// OpencodeSpy capture — passive observer for every opencode plugin hook.
//
// Safety contract ("do not let the observer break the observed"):
//   - never throws: every path is wrapped, failures are swallowed
//   - never mutates hook input/output: payloads are read and copied only
//   - never blocks: hooks push a line into a bounded queue and return;
//     an async timer drains the queue to disk
//   - raw payloads are kept verbatim inside a thin envelope (schemas evolve;
//     flattening would discard tomorrow's fields)
//
// Config: ~/.config/opencode/opencode-spy.json  { "capture": true, ... }
// Output: ~/.local/share/opencode-spy/<projectID>/<sessionID>.jsonl
// Viewer: opencode-spy  (localhost web UI, separate process)

import { isBigInt, isFunction, isNumber, isObject, isString } from "./spy-core.ts"
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { promises as fsp } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const CONFIG_PATH = join(homedir(), ".config", "opencode", "opencode-spy.json")
const LEGACY_CONFIG_PATH = join(homedir(), ".config", "opencode", "harness-spy.json")
const DEFAULT_ROOT = join(homedir(), ".local", "share", "opencode-spy")
const LEGACY_ROOT = join(homedir(), ".local", "share", "harness-spy")
const SECRET_KEY = /^(api[-_]?key|authorization|password|secret|access[-_]?token|refresh[-_]?token|token)$/i

function readConfig(): any {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8"))
  } catch {
    try {
      return JSON.parse(readFileSync(LEGACY_CONFIG_PATH, "utf8"))
    } catch {
      return {}
    }
  }
}

function resolveRoot(cfg: any): string {
  if (isString(cfg.dir) && cfg.dir) return cfg.dir

  try {
    if (existsSync(DEFAULT_ROOT)) return DEFAULT_ROOT

    if (existsSync(LEGACY_ROOT)) return LEGACY_ROOT
  } catch {}

  return DEFAULT_ROOT
}

function clamp(value: any, min: number, max: number, fallback: number): number {
  const n = isNumber(value) && Number.isFinite(value) ? value : fallback

  return Math.min(max, Math.max(min, n))
}

function safeJson(value: any, redact: boolean): string {
  const seen = new WeakSet<object>()

  return JSON.stringify(value, (key, v) => {
    if (redact && SECRET_KEY.test(key)) return "[redacted]"

    if (isBigInt(v)) return String(v)

    if (isFunction(v)) return "[function]"

    if (isObject(v)) {
      if (seen.has(v)) return "[shared]"
      seen.add(v)
    }

    return v
  })
}

function sessionOf(value: any): string | undefined {
  if (!isObject(value)) return undefined

  // Current bus shape: payload.data.sessionID, fallback durable.aggregateID.
  const candidates = [
    value.data?.sessionID,
    value.durable?.aggregateID,
    value.sessionID,
    value.session_id,
    value.session?.id,
    value.properties?.sessionID,
    value.properties?.session_id,
    value.properties?.part?.sessionID,
    value.properties?.info?.sessionID,
    value.properties?.info?.id,
    value.properties?.message?.sessionID,
  ]

  for (const candidate of candidates) {
    if (isString(candidate) && candidate) return candidate
  }

  return undefined
}

export default {
  id: "opencode-spy-capture",
  async setup(ctx: any) {
    let cfg = readConfig()
    let capture = cfg.capture === true
    let redact = cfg.redactSecrets === true

    const projectID = String(ctx.location?.project?.id ?? "unknown").replace(/[^\w.-]/g, "_")
    const root = resolveRoot(cfg)
    const baseDir = join(root, projectID)
    // Session events go to ONE shared dir: the bus broadcasts every event to
    // every project process, so per-project files duplicated each session ~7x.
    const sessionsDir = join(root, "sessions")
    const flushMs = clamp(cfg.flushMs, 100, 10_000, 500)
    const bufferMax = clamp(cfg.bufferMax, 100, 200_000, 5000)
    const uncapped = cfg.maxSessionMB === "unlimited" || cfg.maxSessionMB === 0
    const maxBytes = uncapped ? Infinity : clamp(cfg.maxSessionMB, 1, 100_000, 256) * 1024 * 1024
    const run = `${projectID}.${process.pid}.${Date.now().toString(36)}`

    const buffer = new Map<string, string[]>()
    const dropped = new Map<string, number>()
    const sealed = new Set<string>()
    const meta = new Map<string, any>()
    const metaDirty = new Set<string>()
    let seq = 0
    let timer: ReturnType<typeof setInterval> | null = null

    const fileFor = (sessionID?: string) => {
      if (!sessionID) return join(baseDir, "_global.jsonl")
      const name = String(sessionID).replace(/[^\w.-]/g, "_")

      return join(sessionsDir, `${name}.jsonl`)
    }

    const record = (hook: string, sessionID: string | undefined, payload: any, redactPayload = false) => {
      try {
        cfg = readConfig()
        capture = cfg.capture === true
        redact = cfg.redactSecrets === true

        if (!capture) return
        const target = fileFor(sessionID)

        if (sealed.has(target)) return

        const line = safeJson(
          { v: 1, seq: seq++, at: Date.now(), src: run, hook, sessionID: sessionID ?? null, payload },
          redact || redactPayload,
        )

        let list = buffer.get(target)

        if (list) {
          if (list.length >= bufferMax) {
            dropped.set(target, (dropped.get(target) ?? 0) + 1)

            return
          }

          list.push(line)
        } else {
          buffer.set(target, [line])
        }
      } catch {}
    }

    const flush = async () => {
      const entries = [...buffer]
      buffer.clear()

      for (const [target, lines] of entries) {
        try {
          await fsp.mkdir(dirname(target), { recursive: true })
          const lost = dropped.get(target)

          if (lost) {
            dropped.delete(target)
            lines.push(safeJson({ v: 1, seq: seq++, at: Date.now(), hook: "_dropped", count: lost }, false))
          }

          try {
            const info = await fsp.stat(target)

            if (!uncapped && info.size >= maxBytes) {
              sealed.add(target)
              lines.push(safeJson({ v: 1, seq: seq++, at: Date.now(), hook: "_sealed", reason: "maxSessionMB" }, false))
            }
          } catch {}

          if (lines.length) await fsp.appendFile(target, lines.join("\n") + "\n")
        } catch {}
      }

      for (const id of metaDirty) {
        try {
          const info = meta.get(id)

          if (!info) {
            metaDirty.delete(id)
            continue
          }

          const target = join(sessionsDir, `${String(id).replace(/[^\w.-]/g, "_")}.meta.json`)
          await fsp.writeFile(target, JSON.stringify(info))
          metaDirty.delete(id)
        } catch {}
      }
    }

    const flushSync = () => {
      for (const [target, lines] of buffer) {
        try {
          mkdirSync(dirname(target), { recursive: true })
          appendFileSync(target, lines.join("\n") + "\n")
        } catch {}
      }

      buffer.clear()
    }

    try {
      mkdirSync(baseDir, { recursive: true })
      mkdirSync(sessionsDir, { recursive: true })
      record("_start", undefined, {
        observedAt: new Date().toISOString(),
        directory: ctx.location?.directory ?? null,
        worktree: ctx.location?.worktree ?? null,
        projectID,
        config: { flushMs, bufferMax, maxSessionMB: uncapped ? "unlimited" : maxBytes / 1024 / 1024, redactSecrets: redact },
      })
      timer = setInterval(() => {
        flush().catch(() => {})
      }, flushMs)

      if (timer && isFunction(timer.unref)) timer.unref()
    } catch {}

    // Fat hook records (full message histories) never cross the bus, so the
    // FAT_FLAGS gate in the event loop never sees them — honor the toggles here.
    const FAT_HOOK_FLAGS = new Map([
      ["chat.params", "captureChatParams"],
      ["experimental.chat.messages.transform", "captureChatMessagesTransform"],
      ["experimental.chat.system.transform", "captureChatSystemTransform"],
      ["experimental.session.compacting", "captureSessionCompacting"],
    ])

    // Passive read-only observer: snapshot the event without touching it.
    const observe = (hook: string, sessionID: string | undefined, event: any, redactPayload = false) => {
      try {
        const flag = FAT_HOOK_FLAGS.get(hook)

        if (flag) {
          const c = cfg()

          if (c[flag] !== true) {
            const allow = c.captureFat

            if (!Array.isArray(allow) || !(allow.includes(hook) || allow.includes("*"))) return
          }
        }

        record(hook, sessionID, event, redactPayload)
      } catch {}
    }

    const controller = new AbortController()

    // Fat bus events (full message history, ~70MB per firing): dropped unless
    // allowlisted via config `captureFat` (opencode-spy.json). Default: drop.
    // Fat bus snapshots (full message history per firing). Each has an
    // explicit boolean toggle ("captureChatParams", etc.); the legacy
    // "captureFat" array of event-type names (or "*") also allowlists.
    const FAT_FLAGS: Array<[string, string]> = [["chat.params", "captureChatParams"],
      ["experimental.chat.messages.transform", "captureChatMessagesTransform"],
      ["experimental.chat.system.transform", "captureChatSystemTransform"],
      ["experimental.session.compacting", "captureSessionCompacting"]]

    void (async () => {
      try {
        // TTFT: armed turn-start stamps per session (first text delta wins).
        const ttftStart = new Map<string, number>()

        for await (const e of ctx.event.subscribe({ signal: controller.signal })) {
          try {
            const event = e?.event ?? e
            const t = event?.type
            const flag = isString(t) ? FAT_FLAGS.find(([ev]) => ev === t)?.[1] : undefined

            if (flag && cfg[flag] !== true) {
              const allow = cfg.captureFat

              if (!Array.isArray(allow) || !(allow.includes(t) || allow.includes("*"))) continue
            }

            try {
              const created = Number(event?.created)
              const sid = sessionOf(event)

              if (t === "session.execution.started") {
                if (sid && Number.isFinite(created)) ttftStart.set(sid, created)
              } else if (t === "session.text.delta" && sid) {
                const start = ttftStart.get(sid)

                if (start != null && Number.isFinite(created) && created >= start) {
                  ttftStart.delete(sid)
                  const safe = String(sid).replace(/[^\w.-]/g, "_")
                  writeFileSync(join(dirname(fileFor(sid)), `ttft-${safe}.json`), JSON.stringify({ ttftMs: Math.max(0, created - start) }))
                }
              }
            } catch {}

            record("event", sessionOf(event), event)
            // Current bus shape: data.{sessionID,title,slug,projectID,model,agent,location}.
            const d = event?.data

            if ((t === "session.created" || t === "session.updated" || t === "session.renamed") && d?.sessionID) {
              meta.set(d.sessionID, {
                id: d.sessionID,
                title: d.title ?? meta.get(d.sessionID)?.title ?? null,
                slug: d.slug ?? meta.get(d.sessionID)?.slug ?? null,
                directory: d.location?.directory ?? d.directory ?? meta.get(d.sessionID)?.directory ?? null,
                projectID: d.projectID ?? meta.get(d.sessionID)?.projectID ?? null,
                model: d.model?.id ?? d.model ?? meta.get(d.sessionID)?.model ?? null,
                agent: d.agent ?? meta.get(d.sessionID)?.agent ?? null,
                updated: Date.now(),
              })
              metaDirty.add(d.sessionID)
            }
          } catch {}
        }
      } catch {}
    })()

    // Direct v2 equivalents — observe only, never mutate, never throw.
    await ctx.session.hook("prompt", (event: any) => {
      observe("chat.message", sessionOf(event) ?? event?.sessionID, { input: event })
    })
    await ctx.session.hook("context", (event: any) => {
      observe("chat.params", sessionOf(event) ?? event?.sessionID, { input: event })
      observe("experimental.chat.messages.transform", sessionOf(event) ?? event?.sessionID, { input: event })
      observe("experimental.chat.system.transform", sessionOf(event) ?? event?.sessionID, { input: event })
      observe("experimental.session.compacting", sessionOf(event) ?? event?.sessionID, { input: event })
    })
    await ctx.session.hook("compaction", (event: any) => {
      observe("experimental.session.compacting", sessionOf(event) ?? event?.sessionID, { input: event })
    })
    await ctx.session.hook("model.request", (event: any) => {
      observe("chat.headers", sessionOf(event) ?? event?.sessionID, { input: event }, true)
    })
    await ctx.permission.hook("evaluate", (event: any) => {
      observe("permission.ask", sessionOf(event) ?? event?.sessionID, { input: event })
    })
    await ctx.tool.hook("execute.before", (event: any) => {
      observe("tool.execute.before", sessionOf(event) ?? sessionOf(event?.input) ?? event?.sessionID, { input: event })
    })
    await ctx.tool.hook("execute.after", (event: any) => {
      observe("tool.execute.after", sessionOf(event) ?? sessionOf(event?.input) ?? event?.sessionID, { input: event })
    })
    await ctx.shell.hook("create.before", (event: any) => {
      observe("shell.env", sessionOf(event) ?? event?.sessionID, { input: event })
    })

    // Slash-command usage: command.execute.before is hook-only (never on the
    // bus), input carries {command, sessionID, arguments}. Guarded: older
    // opencode versions have no ctx.command — skip silently instead of
    // breaking setup (hooks below would never subscribe).
    try {
      const ch = ctx?.command

      if (ch && isFunction(ch.hook)) {
        await ch.hook("execute.before", (event: any) => {
          const inp = event?.input || event || {}
          observe("command.execute.before", sessionOf(event) ?? sessionOf(inp) ?? inp?.sessionID, { input: event })
        })
      }
    } catch {}

    return () => {
      try {
        controller.abort()

        if (timer) clearInterval(timer)
        timer = null
        void flush().then(() => {
          try { flushSync() } catch {}
        })
      } catch {}
    }
  },
}
