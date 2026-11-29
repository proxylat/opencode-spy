/** @jsxImportSource @opentui/solid */
/** @jsxRuntime automatic */

import { For, Show, createMemo, createSignal } from "solid-js"
import {
  compact,
  costOf,
  dur,
  modelOf,
  money,
  splitOf,
  totalOf,
  zeroTokens,
  isFunction,
  isObject,
  isString,
} from "./spy-core.ts"

// opencode-spy TUI — footer-only session readout.
//
// Session vitals merged with session-tokens:
// single-line stats in `prompt.footer` (same container as chat-find's
// ⌕/≡ icons, separate slot item so nothing overrides), ahead of the
// native context readout below the typing box. No sidebar widget.
// Event API: single `data.listen` (notifier proof) + 2s polling fallback.
type Ctx = any

const ID = "opencode-spy"

const CTX_CACHE_MS = 3000

function themeOf(api: Ctx): any {
  const t: any = api?.theme ?? {}
  // v2 plugin host: api.theme = { current: TuiThemeCurrent } where colors
  // are RGBA instances (not strings) — pass through directly, <text fg>
  // accepts ColorInput (string | RGBA). Keep string fallbacks for older shapes.
  const cur = t.current ?? t
  const s = (...vs: any[]) => vs.find((v) => isString(v) || isObject(v))
  const text = s(cur.text?.base, cur.text, t.text?.base, t.text)
  const muted = s(cur.text?.muted, cur.textMuted, t.text?.muted, t.textMuted, text)

  return { text, muted }
}

function routeSessionID(api: Ctx): string {
  try {
    const r = api?.ui?.router?.current?.() ?? api?.route?.current

    if (r && (r.type === "session" || r.name === "session")) {
      const sid = r.sessionID ?? r.params?.sessionID

      if (isString(sid)) return sid
    }
  } catch {}

  return ""
}

/** modelOf() String()s objects into "[object Object]" — unwrap first. */
function cleanModel(src: any): string {
  const raw = src?.modelID ?? src?.model ?? src?.info?.modelID ?? src?.info?.model

  if (isString(raw) && raw && raw !== "[object Object]") return raw

  if (isObject(raw)) {
    const inner = raw.modelID ?? raw.id ?? raw.name

    if (isString(inner) && inner) return inner
  }

  const fb = modelOf(src)

  return fb && fb !== "[object Object]" ? fb : "unknown"
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "—"

  if (n >= 1000) return n.toFixed(0)

  if (n >= 100) return n.toFixed(1)

  return n.toFixed(1)
}

const plugin = {
  id: ID,
  setup(api: Ctx) {
    const g: any = globalThis

    if (g.__spySetupDone) return
    g.__spySetupDone = true

    const seenCompleted = new Map<string, string>()
    // Cumulative per-message token peaks, keyed `${sessionID}:${messageID}`.
    // session.messages() only holds the CURRENT context window — after a
    // compaction old messages vanish and a plain sum would drop. Max-wins
    // per id + never delete = session-tokens-style running total.
    const tokSeen = new Map<string, number>()
    // Server-persisted floors, keyed by sessionID: { tokens, cost }.
    // Seeded lazily via the spy RPC (server storage survives TUI
    // restarts). Displayed value = max(server floor, local sum) — both
    // are lower bounds of the truth, so max() is strictly closer.
    // Never fetched at setup (DCP's "RPC is unavailable" race) — only
    // from the poll loop, always in try/catch.
    const rpcFloor = new Map<string, { tokens: number; cost: number }>()
    // Last measured TTFT per session (server sessionTotal.ttftMs).
    // Refreshed on every poll tick: unlike floors, it changes per turn.
    const ttft = new Map<string, number | null>()
    // RPC subclient (docs shape: client.rpc(Schema)). Dynamic import:
    // a missing module must never take down footer/sidebar.
    let SpyRpc: any = null
    let rpcProbed = false

    const rpcSub = async (): Promise<any> => {
      try {
        if (!rpcProbed) {
          rpcProbed = true

          try {
            SpyRpc = (await import("./rpc.ts"))?.SpyRpc ?? null
          } catch {
            SpyRpc = null
          }
        }

        const a: any = api
        const client = a?.client

        if (SpyRpc && isFunction(client?.rpc)) return client.rpc(SpyRpc)
      } catch {}

      return null
    }

    let fsMod: any = null
    let fsProbed = false

    const readTtftFile = async (sessionID: string): Promise<number | null> => {
      try {
        if (!fsProbed) {
          fsProbed = true

          try {
            fsMod = await import("node:fs")
          } catch {
            fsMod = null
          }
        }

        if (fsMod == null) return null
        const safe = String(sessionID).replace(/[^\w.-]/g, "_")
        const roots: string[] = []

        try {
          const osMod: any = await import("node:os").catch(() => null)
          const home = String(osMod?.homedir?.() ?? "")

          if (home) roots.push(home + "/.local/share/opencode-spy")
        } catch {}

        for (const root of roots) {
          const cands = [`${root}/ttft-${safe}.json`]

          try {
            for (const d of fsMod.readdirSync(root)) cands.push(`${root}/${d}/ttft-${safe}.json`)
          } catch {}

          for (const c of cands) {
            try {
              const raw = fsMod.readFileSync(c, "utf8")
              const v = Number(JSON.parse(raw)?.ttftMs)

              if (Number.isFinite(v)) return Math.max(0, v)
            } catch {}
          }
        }

        return null
      } catch {
        return null
      }
    }

    const refreshTtft = (sessionID: string) => {
      if (!sessionID) return
      void (async () => {
        try {
          const f = await readTtftFile(sessionID)

          if (f != null) {
            ttft.set(sessionID, f)

            return
          }
        } catch {}

        try {
          const sub = await rpcSub()

          if (!sub?.sessionTotal) return
          const r = await sub.sessionTotal({ sessionID })
          const v = Number(r?.ttftMs)
          ttft.set(sessionID, Number.isFinite(v) ? Math.max(0, v) : null)
        } catch {}
      })()
    }

    const fetchRpcFloor = (sessionID: string) => {
      if (!sessionID || rpcFloor.has(sessionID)) return
      void (async () => {
        try {
          const sub = await rpcSub()

          if (!sub?.sessionTotal) return
          const r = await sub.sessionTotal({ sessionID })
          const t = Number(r?.tokens)

          if (Number.isFinite(t)) {
            rpcFloor.set(sessionID, {
              tokens: Math.max(0, t),
              cost: Math.max(0, Number(r?.cost ?? 0) || 0),
            })
            bump()
          }
        } catch {}
      })()
    }

    const ctxCache = new Map<string, { at: number; msgs: any[] }>()
    const [tick, setTick] = createSignal(0)

    const bump = () => {
      try {
        setTick((t) => t + 1)
      } catch {}
    }

    const refreshCtxCache = (sid: string) => {
      if (!sid) return
      const hit = ctxCache.get(sid)

      if (hit && Date.now() - hit.at < CTX_CACHE_MS) return

      try {
        const p = api?.client?.session?.context?.({ sessionID: sid })

        if (p && isFunction(p.then)) {
          ctxCache.set(sid, { at: Date.now(), msgs: hit?.msgs ?? [] })
          p.then((msgs: any) => {
            if (Array.isArray(msgs)) ctxCache.set(sid, { at: Date.now(), msgs })
            bump()
          }).catch(() => {})
        } else if (Array.isArray(p)) {
          ctxCache.set(sid, { at: Date.now(), msgs: p })
          bump()
        }
      } catch {}
    }

    // Role check tolerant of BOTH message shapes:
    // - TUI state / SDK Message: { info: { role: "assistant" } } or { role }
    // - session.context SessionMessage union: { type: "assistant" }, no role field
    const isAssistant = (m: any): boolean => {
      const o = m?.info ?? m ?? {}

      return (o.role ?? o.type) === "assistant"
    }

    const readMessages = (sessionID: string): any[] => {
      const tries: Array<() => any> = [
        () => api.state?.session?.messages?.(sessionID),
        () => ctxCache.get(sessionID)?.msgs,
      ]

      for (const fn of tries) {
        try {
          const v = fn()

          if (Array.isArray(v) && v.length) return v
        } catch {}
      }

      refreshCtxCache(sessionID)

      return ctxCache.get(sessionID)?.msgs ?? []
    }

    // v2 TUI event object: { id, type: "message.updated"|..., properties: {...} }.
    // (NOT the v1 data.listen details shape — api.data does not exist in v2.)
    const onDetails = (details: any) => {
      const d = details?.properties ?? details?.data ?? details ?? {}
      const type = String(details?.type ?? "")

      const sidOf = (...objs: any[]) => {
        for (const o of objs) {
          const v = o?.sessionID ?? o?.session_id

          if (isString(v) && v) return v
        }

        return ""
      }

      if (type === "message.part.delta") {
        bump()

        return
      }

      if (type === "message.updated") {
        const info = d.info ?? d.message ?? d

        if (!isAssistant(info)) return
        const mid = String(info.id ?? info?.info?.id ?? "")
        const completed = Number(info.time?.completed ?? info?.info?.time?.completed)

        if (!Number.isFinite(completed)) return
        const fp = `${info.tokens?.output ?? 0}|${info.cost ?? 0}`

        if (mid && seenCompleted.get(mid) === fp) return

        if (mid) {
          seenCompleted.set(mid, fp)

          if (seenCompleted.size > 2000) {
            const it = seenCompleted.keys()

            for (let i = 0; i < 1000; i++) seenCompleted.delete(it.next().value)
          }
        }

        const sid2 = sidOf(info, d)

        if (sid2) {
          // Just-completed step: bypass the CTX_CACHE_MS throttle so the new
          // tokens are fetched now instead of on the next poll tick.
          ctxCache.delete(sid2)
          refreshCtxCache(sid2)
        }

        bump()

        return
      }

      if (type === "message.removed") {
        bump()

        return
      }

      const sid = sidOf(d)

      if (sid && (type.startsWith("session.") || type.startsWith("message."))) {
        // Force a footer recompute even when the ctx cache is fresh.
        refreshCtxCache(sid)
        bump()
      }
    }

    // v2 TUI bus: api.event.on(type, handler). api.data does NOT exist in v2
    // (proven: TuiPluginApi has event/state/client/theme but no data field),
    // so the old data.listen call threw silently and no event ever arrived —
    // which is why TTFT/live-TPS never showed and only polling worked.
    let stopListen: (() => void) | undefined

    try {
      const a: any = api
      const bus = a.event

      if (bus && isFunction(bus.on)) {
        const stops: Array<() => void> = []

        for (const t of ["message.updated", "message.part.delta", "message.part.updated", "message.removed"]) {
          try {
            const r = bus.on(t, (ev: any) => {
              try {
                onDetails(ev)
              } catch {}
            })

            if (isFunction(r)) stops.push(r)
          } catch {}
        }

        if (stops.length) stopListen = () => stops.forEach((s) => { try { s() } catch {} })
      }
    } catch {}

    let pollTimer: any = null

    try {
      pollTimer = setInterval(() => {
        try {
          const sid = routeSessionID(api)

          if (sid) refreshCtxCache(sid)

          if (sid) fetchRpcFloor(sid)

          if (sid) refreshTtft(sid)
          bump()
        } catch {}
      }, 1000)
    } catch {}

    // Session totals from message list. Numbers only — never render objects.
    const vitals = (sessionID: string) => {
      tick()
      const msgs = readMessages(sessionID)
      const seen = new Set<string>()
      let reqs = 0
      const totals = zeroTokens()
      let cost = 0

      for (const m of msgs) {
        const id = String(m?.id ?? m?.info?.id ?? "")

        if (id && seen.has(id)) continue

        if (id) seen.add(id)

        // Old patch counted completed assistant turns, not every timeline entry
        if (!isAssistant(m)) continue
        const t = splitOf(m)
        const c = costOf(m)
        void cleanModel(m)
        totals.input += t.input
        totals.output += t.output
        totals.reasoning += t.reasoning
        totals.cacheRead += t.cacheRead
        totals.cacheWrite += t.cacheWrite
        cost += c
        reqs += 1
      }

      return { reqs, totals, total: totals.input + totals.output + totals.reasoning, cost }
    }

    // Footer headline: HH:MM:SS · reqs · last-turn IO · TTFT · hit%. No Lat/TPS here:
    // native already shows per-message latency and tok/s (decode-only),
    // which the plugin cannot reproduce from created/completed alone.
    const headlineText = (sessionID: string): string | null => {
      tick()

      try {
        const v = vitals(sessionID)
        const parts: string[] = []
        // Last-message scope, mirroring core's turn-usage row: total = input +
        // output + reasoning + cache.read + cache.write, hit = cache.read /
        // total. Same message, same formula as the native + Tokens line, so
        // the numbers always agree.
        const msgs = readMessages(sessionID)

        let lastIn = 0
        let lastOut = 0
        let lastCRead = 0
        let lastTotal = 0
        let lastCompleted = -1

        for (const m of msgs) {
          if (!isAssistant(m)) continue
          const msg: any = m
          const t = splitOf(msg)
          const z = totalOf(t)

          if (!(z > 0)) continue
          const completed = Number(msg?.info?.time?.completed ?? msg?.time?.completed)
          const comp = Number.isFinite(completed) ? completed : -1

          // Prefer the latest completed step; fall back to array order when
          // no timestamps exist (mid-stream).
          if (comp >= 0 ? comp >= lastCompleted : lastCompleted < 0) {
            lastIn = t.input
            lastOut = t.output
            lastCRead = t.cacheRead
            lastTotal = z

            if (comp >= 0) lastCompleted = comp
          }
        }

        if (lastCompleted > 0) {
          try {
            parts.push(new Date(lastCompleted).toLocaleTimeString("en-GB", { hour12: false }))
          } catch {}
        }

        const tt = ttft.get(sessionID)

        if (tt != null) parts.push(`TTFT ${(tt / 1000).toFixed(1)}s`)

        if (lastIn > 0 || lastOut > 0) {
          parts.push(`↑${compact(lastIn)} ↓${compact(lastOut)}`)
        }

        if (v.reqs > 0) parts.push(`${v.reqs} req${v.reqs === 1 ? "" : "s"}`)

        if (lastTotal > 0) parts.push(`hit ${Math.round((lastCRead / lastTotal) * 100)}%`)

        if (parts.length === 0) return null

        return parts.join(" · ") + "  ·"
      } catch {
        return null
      }
    }

    // Footer-only readout. Separate slot item from chat-find's icons
    // (own api.ui.slot call) so it never overrides them. Primary target is
    // the status sub-slot next to the native context value; fallback is the
    // footer's prepend segment.
    const Footer = (props: { sessionID?: string }) => {
      const sid = createMemo(() => String(props.sessionID ?? "") || routeSessionID(api))

      const text = createMemo(() => {
        const id = sid()

        if (!id) return null

        return headlineText(id)
      })

      // Resolve theme per-render (like chat-find): api.theme may not be
      // populated yet when setup() runs, which froze fg to undefined.
      const fg = createMemo(() => themeOf(api).muted)

      return (
        <Show when={text()}>
          <text fg={fg()}>{text()}</text>
        </Show>
      )
    }

    // Footer readout: status sub-slot (the other side) — proven by
    // screenshots to render before the native context/cost items:
    // spy · context · $0.04 · ctrl+p · ⌕≡. Separate slot call, so the
    // find icons are never overridden.
    try {
      api.ui.slot({
        append: "prompt.footer.status",
        render: ({ sessionID }: any) => <Footer sessionID={sessionID} />,
      })
    } catch {
      try {
        api.ui.slot({
          append: "prompt.footer",
          render: ({ sessionID }: any) => <Footer sessionID={sessionID} />,
        })
      } catch {}
    }

    // Sidebar widget: full per-model data, minimized (collapsed) by
    // default — click the header to expand. Per-model line format:
    // `model avgTPS/s avgLatency ↑in ↓out $cost`, plus Recent turns.
    const truncModel = (s: string, max = 28) =>
      s.length > max ? s.slice(0, max - 1) + "." : s

    const Widget = () => {
      const [open, setOpen] = createSignal(false)

      const sid = createMemo(() => {
        tick()

        return routeSessionID(api)
      })

      const rows = createMemo(() => {
        tick()
        const id = sid()

        if (!id) return { models: [], recent: [], reqs: 0, cost: 0, tok: 0 }
        const msgs = readMessages(id)

        const byModel = new Map<
          string,
          { count: number; inSum: number; outSum: number; secSum: number; latSum: number; costSum: number }
        >()

        const recent: Array<{ model: string; tps: number | null; lat: number; inp: number; out: number }> = []
        let reqs = 0
        let cost = 0

        for (const m of msgs) {
          if (!isAssistant(m)) continue
          const msg: any = m
          const info = msg?.info ?? msg ?? {}

          // Cumulative capture FIRST: tok counts every assistant message ever
          // seen, even ones failing the time guard below. Max-wins per id,
          // never deleted — survives compaction.
          try {
            const mid0 = String(msg?.id ?? info?.id ?? "")

            if (mid0) {
              const t0 = splitOf(m)

              const cur =
                (t0.input > 0 ? t0.input : 0) +
                (t0.output > 0 ? t0.output : 0) +
                (t0.reasoning > 0 ? t0.reasoning : 0)

              const k = `${id}:${mid0}`

              if (cur > (tokSeen.get(k) ?? 0)) tokSeen.set(k, cur)
            }
          } catch {}

          const created = Number(info.time?.created)
          const completed = Number(info.time?.completed)

          if (!Number.isFinite(created) || !Number.isFinite(completed) || completed <= created) continue
          const cm = cleanModel(info)
          const model = truncModel(String(cm.split("/").pop() ?? cm))
          const inp = Number(info.tokens?.input ?? 0)
          const out = Number(info.tokens?.output ?? 0)
          const sec = (completed - created) / 1000
          const c = costOf(info)

          reqs++
          cost += c
          let r = byModel.get(model)

          if (!r) {
            r = { count: 0, inSum: 0, outSum: 0, secSum: 0, latSum: 0, costSum: 0 }
            byModel.set(model, r)
          }

          r.count++

          if (inp > 0) r.inSum += inp

          if (out > 0) {
            r.outSum += out
            r.secSum += sec
          }

          r.latSum += completed - created
          r.costSum += c
          recent.push({
            model,
            tps: out > 0 ? out / sec : null,
            lat: completed - created,
            inp,
            out,
          })
        }

        recent.sort((a, b) => b.lat - a.lat)

        return {
          models: [...byModel.entries()].map(([model, r]) => ({
            model,
            line:
              `${model} ` +
              `${r.secSum > 0 && r.outSum > 0 ? fmtNum(r.outSum / r.secSum) : "—"}/s ` +
              `${dur(r.latSum / r.count)} ` +
              `↑${compact(r.inSum)} ↓${compact(r.outSum)} ` +
              `${money(r.costSum)}`,
          })),
          recent: recent.slice(-10).map(
            (e) =>
              `${e.model} ` +
              `${e.tps != null ? fmtNum(e.tps) : "—"}/s ${dur(e.lat)} ` +
              `↑${compact(e.inp)} ↓${compact(e.out)}`,
          ),
          reqs,
          cost: Math.max(cost, rpcFloor.get(id)?.cost ?? 0),
          // Sum of per-message peaks for THIS session only — includes
          // compacted-away messages the context window no longer holds —
          // floored by the server-persisted total (survives TUI restarts).
          tok: (() => {
            let s = 0
            const p = `${id}:`
            tokSeen.forEach((v, k) => {
              if (k.startsWith(p)) s += v
            })

            return Math.max(s, rpcFloor.get(id)?.tokens ?? 0)
          })(),
          cacheStat: (() => {
            let r = 0, w = 0, i = 0

            try {
              for (const m of readMessages(id)) {
                if (!isAssistant(m)) continue
                const sp = splitOf(m)
                r += Number(sp.cacheRead) || 0
                w += Number(sp.cacheWrite) || 0
                i += Number(sp.input) || 0
              }
            } catch {}

            const d = i + r + w

            return { pct: d > 0 ? Math.round((r / d) * 100) : null, fresh: i, cached: r }
          })(),
        }
      })

      const fg = createMemo(() => themeOf(api).muted)

      return (
        <Show when={rows().reqs > 0}>
          <box flexDirection="column">
            <box flexDirection="row" gap={1} onMouseDown={() => setOpen((x) => !x)}>
              <text fg={fg()}>{open() ? "▼" : "▶"}</text>
              <text fg={fg()}>
                {rows().reqs} reqs · {money(rows().cost)} · {compact(rows().tok)} total tok · cache {rows().cacheStat.pct != null ? rows().cacheStat.pct + "%" : "—"} · {compact(rows().cacheStat.fresh)} new · {compact(rows().cacheStat.cached)} cached
              </text>
            </box>
            <Show when={open()}>
              <For each={rows().models}>
                {(line) => <text fg={fg()}>{"  " + line.line}</text>}
              </For>
              <Show when={rows().recent.length > 0}>
                <text fg={fg()}>{"  Recent"}</text>
                <For each={rows().recent}>
                  {(line) => <text fg={fg()}>{"  " + line}</text>}
                </For>
              </Show>
            </Show>
          </box>
        </Show>
      )
    }

    // Sidebar widget: above the native Context panel (natives use default
    // order, so a negative order sorts first — same trick as the old
    // order:-10 footer attempts, which rendered fine). All muted, matching
    // the footer readout — no bright text.
    try {
      api.ui.slot({
        append: "sidebar.content",
        order: -10,
        render: () => <Widget />,
      })
    } catch {}

    // Slash "spy" shadow test: if the TUI wins, one /spy pops the dialog;
    // if the server wins, this stays dead and the split stands.
    try {
      api.keymap.layer(() => ({
        mode: "global",
        commands: [
          {
            id: "spy.viewer",
            title: "Spy vitals + viewer",
            group: "Spy",
            palette: true,
            slash: { name: "spy" },
            run: () => {
              void (async () => {
                let url = "http://127.0.0.1:7717", state = "not running"

                try {
                  const r = await (await rpcSub())?.ensureViewer?.({})

                  if (isString(r?.url)) url = r.url

                  if (isString(r?.state)) state = r.state
                } catch {}

                const msg = `viewer: ${url} (${state})` + (state === "running" || state === "started" ? "" : "\nstart: opencode-spy")

                try {
                  const ui: any = api.ui
                  const dlg = ui?.dialog

                  if (dlg?.alert) await dlg.alert({ title: "Spy", message: msg })
                  else api.ui.toast.show({ variant: "info", message: msg })
                } catch {
                  try { api.ui.toast.show({ variant: "info", message: msg }) } catch {}
                }
              })()
            },
          },
        ],
      }))
    } catch {}

    return () => {
      try {
        const g: any = globalThis
        g.__spySetupDone = false
      } catch {}

      try {
        if (pollTimer != null) clearInterval(pollTimer)
      } catch {}

      try {
        stopListen?.()
      } catch {}
    }
  },

  // Dual entry like chat-find/DCP: host may call setup or tui.
  async tui(api: Ctx) {
    return plugin.setup(api)
  },
}

export default plugin
