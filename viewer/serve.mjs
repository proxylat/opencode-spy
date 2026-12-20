#!/usr/bin/env node
// OpencodeSpy viewer — localhost web UI over the captured JSONL stream.
//
// Separate process from opencode on purpose: if this crashes, the observed
// agent is untouched. Binds 127.0.0.1 only, no auth, read-only on captures.
//
// Usage: opencode-spy [--port N] [--host 127.0.0.1]
// Data:  ~/.local/share/opencode-spy/<project>/<session>.jsonl

import http from "node:http"
import { promises as fsp, createReadStream, existsSync } from "node:fs"
import { readFileSync, realpathSync } from "node:fs"
import { homedir } from "node:os"
import { join, dirname, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline"
import { createGunzip, gzip } from "node:zlib"
import { promisify } from "node:util"
import { isNumber, isString } from "./decode.ts"

const gzipAsync = promisify(gzip)

const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = join(homedir(), ".config", "opencode", "opencode-spy.json")
const LEGACY_CONFIG_PATH = join(homedir(), ".config", "opencode", "harness-spy.json")
const DEFAULT_ROOT = join(homedir(), ".local", "share", "opencode-spy")
const LEGACY_ROOT = join(homedir(), ".local", "share", "harness-spy")
const UI_PATH = join(HERE, "ui.html")

function readConfig() {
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

function resolveRoot(cfg) {
  if (isString(cfg.dir) && cfg.dir) return cfg.dir

  try {
    if (existsSync(DEFAULT_ROOT)) return DEFAULT_ROOT

    if (existsSync(LEGACY_ROOT)) return LEGACY_ROOT
  } catch {}

  return DEFAULT_ROOT
}

const cfg = readConfig()
const argv = process.argv.slice(2)
const argPort = argv.includes("--port") ? Number(argv[argv.indexOf("--port") + 1]) : undefined
const PORT = Number(process.env.OPENCODE_SPY_PORT || process.env.HARNESS_SPY_PORT || argPort || cfg.port || 7717)
const HOST = "127.0.0.1"
const ROOT = resolveRoot(cfg)
const TAIL_MB = Math.min(256, Math.max(1, Number(cfg.tailMB) > 0 ? Number(cfg.tailMB) : 32))

// Single shared dir for session events (capture writes here; per-project dirs
// are legacy). Quiet files get gzipped on read; active tails stay plain.
const SESSIONS_DIR = join(ROOT, "sessions")
const SEAL_MS = (Number(cfg.sealMinutes) > 0 ? Number(cfg.sealMinutes) : 30) * 60 * 1000
const COMPRESS = cfg.compress !== false

function isGz(file) {
  return file.endsWith(".gz")
}

// Readline over a plain file or a .jsonl.gz (streaming, constant memory).
function lineStream(file) {
  const stream = createReadStream(file)
  const input = isGz(file) ? stream.pipe(createGunzip()) : stream
  const rl = createInterface({ input, crlfDelay: Infinity })
  rl.on("error", () => {})
  stream.on("error", () => {})

  return rl
}

// Last `keepLast` raw lines across files (ring buffer; files ordered old→new).
async function tailRawLines(files, keepLast) {
  const buf = []

  for (const file of files) {
    try {
      const rl = lineStream(file)

      for await (const line of rl) {
        if (!line) continue
        buf.push(line)

        if (buf.length > keepLast) buf.shift()
      }
    } catch {}
  }

  return buf
}

function parseLines(lines) {
  const events = []

  for (const line of lines) {
    try {
      events.push(JSON.parse(line))
    } catch {}
  }

  return events
}

function byTime(a, b) {
  return (a.at || 0) - (b.at || 0) || (a.seq || 0) - (b.seq || 0)
}

const SAFE = /^[A-Za-z0-9._-]+$/

// All on-disk copies of a session, oldest-data-first: shared plain, shared
// gz, legacy plain, legacy gz. Live tail uses the first (appendable) entry.
async function resolveSession(project, session) {
  if (!SAFE.test(project) || !SAFE.test(session)) return []
  const root = resolve(ROOT)
  const out = []

  const cands = [
    join(SESSIONS_DIR, `${session}.jsonl`),
    join(SESSIONS_DIR, `${session}.jsonl.gz`),
    join(root, project, `${session}.jsonl`),
    join(root, project, `${session}.jsonl.gz`),
  ]

  for (const full of cands) {
    if (!full.startsWith(root + sep)) continue

    // project "sessions" IS the shared dir: same path listed twice otherwise
    if (out.includes(full)) continue

    try {
      await fsp.stat(full)
      out.push(full)
    } catch {}
  }

  // Gz holds sealed (older) history, plain holds newer appends.
  out.sort((a, b) => (isGz(a) ? 0 : 1) - (isGz(b) ? 0 : 1))

  return out
}

function send(res, code, body, type = "application/json") {
  const data = isString(body) ? body : JSON.stringify(body)
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store" })
  res.end(data)
}

async function guessTitle(files) {
  // Scan the tail for the latest session.* title.
  try {
    const events = parseLines(await tailRawLines(files, 500))

    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      const d = ev?.payload?.data
      const t = ev?.payload?.type

      // Hook is "event" in new captures, the event type itself in old ones.
      if ((ev?.hook === "event" || ev?.hook === t) && (t === "session.updated" || t === "session.created" || t === "session.renamed")) {
        if (d?.title) return d.title
      }
    }
  } catch {}

  // Fallback: first user prompt (old captures lack session.* title events).
  try {
    let n = 0

    outer: for (const f of files) {
      const rl = lineStream(f)

      for await (const line of rl) {
        let ev

        try {
          ev = JSON.parse(line)
        } catch {
          continue
        }

        const t = ev?.payload?.type

        if ((ev?.hook === "event" || ev?.hook === t) && t === "session.inbox.enqueued") {
          const item = ev?.payload?.data?.item || {}
          const text = item.type === "user" ? item.payload?.text : null

          if (isString(text) && text.trim()) return text.trim().slice(0, 60)
        }

        if (++n > 300) break outer
      }
    }
  } catch {}

  return null
}

// Project display name: basename of the worktree directory recorded in _start.
async function projectName(project) {
  try {
    const fh = await fsp.open(join(ROOT, project, "_global.jsonl"), "r")

    try {
      const { size } = await fh.stat()
      const buf = Buffer.alloc(Math.min(size, 4096))
      await fh.read(buf, 0, buf.length, 0)

      for (const line of buf.toString("utf8").split("\n")) {
        try {
          const ev = JSON.parse(line)
          const dir = ev?.payload?.directory || ev?.payload?.data?.location?.directory

          if (ev?.hook === "_start" && dir) return String(dir).split("/").filter(Boolean).pop()
        } catch {}
      }
    } finally {
      await fh.close()
    }
  } catch {}

  return null
}

// session -> project resolved by scanning legacy _global.jsonl files
// (pre-meta era: bus lines carry data.sessionID but no sidecar existed).
const globalOwnerCache = new Map()

async function ownersFromGlobals(ids) {
  const need = new Set([...ids].filter((id) => !globalOwnerCache.has(id)))

  if (!need.size) return

  try {
    for (const p of await fsp.readdir(ROOT, { withFileTypes: true })) {
      if (!p.isDirectory() || !SAFE.test(p.name) || p.name === "sessions") continue

      if (!need.size) break

      try {
        const rl = lineStream(join(ROOT, p.name, "_global.jsonl"))

        for await (const line of rl) {
          for (const id of need) {
            if (line.includes(id)) {
              globalOwnerCache.set(id, p.name)
              need.delete(id)
            }
          }

          if (!need.size) break
        }
      } catch {}
    }
  } catch {}

  for (const id of need) globalOwnerCache.set(id, null)
}

const rollupCache = new Map() // key -> {key, r}

async function rollupCached(files) {
  let key = ""

  try {
    for (const f of files) {
      const info = await fsp.stat(f)
      key += `${f}:${info.size}:${info.mtimeMs}|`
    }
  } catch {
    return rollup(files)
  }

  const hit = rollupCache.get(key)

  if (hit) return hit
  const r = await rollup(files)

  if (rollupCache.size > 500) rollupCache.clear()
  rollupCache.set(key, r)

  return r
}

async function rollup(files) {
  // Streaming pass over every copy: prompts / tool calls / token+cost maxima.
  // Shapes vary by opencode version; unknown shapes contribute zero.
  const r = { turns: 0, tools: 0, tokIn: 0, tokOut: 0, cost: 0, aborted: 0, startedAt: null }
  const assts = new Set(), kids = new Set()

  const onLine = (line) => {
    let ev

    try {
      ev = JSON.parse(line)
    } catch {
      return
    }

    if (isNumber(ev.at) && (r.startedAt == null || ev.at < r.startedAt)) r.startedAt = ev.at

    if (ev.hook === "chat.message") r.turns++

    if (ev.hook === "tool.execute.before") r.tools++

    if (ev.hook !== "event" && ev.hook !== ev.payload?.type) return
    const t = ev.payload?.type
    const d = ev.payload?.data

    if (t === "session.tool.called") r.tools++

    if (t === "session.text.started" && d?.assistantMessageID) assts.add(d.assistantMessageID)

    if (t === "session.usage.updated" && d?.tokens) {
      if (Number.isFinite(+d.tokens.input)) r.tokIn = Math.max(r.tokIn, +d.tokens.input)

      if (Number.isFinite(+d.tokens.output)) r.tokOut = Math.max(r.tokOut, +d.tokens.output)

      if (Number.isFinite(+d.cost)) r.cost = Math.max(r.cost, +d.cost)
    }

    if (t === "session.tool.failed") r.aborted++
    // parent → child link: progress carries the spawned subagent session id
    const meta = d?.metadata ?? ev.payload?.properties?.metadata

    if (t === "session.tool.progress" && isString(meta?.sessionID) && meta.sessionID !== d?.sessionID) kids.add(meta.sessionID)

    if (isString(ev.payload?.finish) && /abort|cancel|error/i.test(ev.payload.finish)) r.aborted++
  }

  for (const file of files) {
    try {
      const rl = lineStream(file)

      for await (const line of rl) onLine(line)
    } catch {}
  }

  if (!r.turns) r.turns = assts.size
  r.kids = [...kids]

  return r
}

async function readMeta(session, project) {
  // Shared copy first, legacy per-project copy second.
  for (const p of [join(SESSIONS_DIR, `${session}.meta.json`), join(ROOT, project, `${session}.meta.json`)]) {
    try {
      return JSON.parse(await fsp.readFile(p, "utf8"))
    } catch {}
  }

  return null
}

// Gzip a quiet plain file in the background: active tails stay appendable.
const sealing = new Set()

function maybeSeal(file) {
  if (!COMPRESS || isGz(file) || sealing.has(file)) return
  sealing.add(file)
  ;(async () => {
    try {
      const info = await fsp.stat(file)

      if (Date.now() - info.mtimeMs < SEAL_MS) return

      if (existsSync(`${file}.gz`)) return
      const raw = await fsp.readFile(file)
      const tmp = `${file}.gz.tmp`
      await fsp.writeFile(tmp, await gzipAsync(raw))
      await fsp.rename(tmp, `${file}.gz`)

      try {
        const after = await fsp.stat(file)

        if (after.size === info.size && after.mtimeMs === info.mtimeMs) await fsp.unlink(file)
        else await fsp.unlink(`${file}.gz`) // grew while sealing; keep plain
      } catch {}
    } catch {} finally {
      sealing.delete(file)
    }
  })()
}

async function listSessions() {
  // Shared sessions/ dir first (single copy), legacy per-project dirs second
  // (pre-migration duplicates: dedupe preferring the owning project, else the
  // largest file). Quiet plain files are scheduled for background gzip.
  const byId = new Map()
  const projNames = new Map()
  const candidates = []
  // Legacy per-project meta files survive migration: their presence tells us
  // which project owns a shared session even when meta content is empty.
  const ownerOf = new Map()

  try {
    for (const p of await fsp.readdir(ROOT, { withFileTypes: true })) {
      if (!p.isDirectory() || !SAFE.test(p.name) || p.name === "sessions") continue
      let files = []

      try {
        files = await fsp.readdir(join(ROOT, p.name))
      } catch {
        continue
      }

      for (const f of files) {
        const m = f.match(/^(ses_.*)\.meta\.json$/)

        if (m && !ownerOf.has(m[1])) ownerOf.set(m[1], p.name)
      }
    }
  } catch {}

  try {
    for (const f of await fsp.readdir(SESSIONS_DIR)) {
      const m = f.match(/^(ses_.*)\.jsonl(\.gz)?$/)

      if (!m) continue
      const session = m[1]
      const jsonl = join(SESSIONS_DIR, f)

      try {
        const info = await fsp.stat(jsonl)
        const meta = await readMeta(session, "")
        candidates.push({ project: meta?.projectID ?? ownerOf.get(session) ?? null, session, jsonl, size: info.size, mtimeMs: info.mtimeMs, meta, shared: true })

        if (!isGz(jsonl)) maybeSeal(jsonl)
      } catch {}
    }
  } catch {}

  let projects = []

  try {
    projects = await fsp.readdir(ROOT, { withFileTypes: true })
  } catch {
    return []
  }

  // Legacy per-project dirs (pre-migration copies): dedupe against shared.
  for (const project of projects) {
    if (!project.isDirectory() || !SAFE.test(project.name)) continue

    if (project.name === "sessions") continue
    let files = []

    try {
      files = await fsp.readdir(join(ROOT, project.name), { withFileTypes: true })
    } catch {
      continue
    }

    if (!projNames.has(project.name)) projNames.set(project.name, (await projectName(project.name)) || project.name)

    for (const file of files) {
      if (!file.isFile()) continue
      const m = file.name.match(/^(ses_.*)\.jsonl(\.gz)?$/)

      if (!m) continue
      const session = m[1]

      if (session === "_global") continue
      const jsonl = join(ROOT, project.name, file.name)

      try {
        const info = await fsp.stat(jsonl)
        const meta = await readMeta(session, project.name)
        candidates.push({ project: project.name, session, jsonl, size: info.size, mtimeMs: info.mtimeMs, meta, shared: false })
      } catch {}
    }
  }

  const unresolved = new Set()

  for (const c of candidates) if (c.shared && !c.project) unresolved.add(c.session)

  if (unresolved.size) {
    await ownersFromGlobals(unresolved)

    for (const c of candidates) if (c.shared && !c.project) c.project = globalOwnerCache.get(c.session) ?? null
  }

  const winners = new Map()

  for (const c of candidates) {
    const owner = c.meta?.projectID ?? null
    const score = (c.shared ? 1e14 : 0) + (c.project === owner ? 1e15 : 0) + c.size

    if (!winners.has(c.session) || score > winners.get(c.session).score) winners.set(c.session, { ...c, score })
  }

  for (const w of winners.values()) {
    try {
      const title = w.meta?.title ?? w.meta?.slug ?? await guessTitle([w.jsonl])
      const r = await rollupCached([w.jsonl])
      byId.set(w.session, {
        project: w.project ?? w.meta?.projectID ?? "sessions", session: w.session, title,
        slug: w.meta?.slug ?? null, directory: w.meta?.directory ?? null,
        model: w.meta?.model ?? null, agent: w.meta?.agent ?? null,
        owner: w.meta?.projectID ?? null, size: w.size, mtime: w.mtimeMs, ...r,
      })
    } catch {}
  }

  // parent → child links: sessions spawned as subagents nest under their chat
  for (const s of byId.values()) {
    s.kids = (s.kids || []).filter((k) => k !== s.session && byId.has(k))

    for (const k of s.kids) if (!byId.get(k).parent) byId.get(k).parent = s.session
  }

  const out = [...byId.values()].map((s) => ({ ...s, projectName: projNames.get(s.project) || (s.directory ? String(s.directory).split("/").filter(Boolean).pop() : null) || s.project }))
  out.sort((a, b) => b.mtime - a.mtime)

  return out
}

// Newest-first paging over the logical stream (files in resolve order).
// `before` = logical line index (exclusive); null = from the end.
// Positional, so duplicate `seq` values can't skip or repeat events.
// Each page holds up to `limit` lines and `tailMB` raw megabytes.
async function tailLines(files, limit, before) {
  const PAGE_MAX_BYTES = TAIL_MB * 1024 * 1024
  const per = []

  for (const file of files) {
    const lines = []

    try {
      if (!isGz(file)) {
        const buf = await fsp.readFile(file).catch(() => null)

        if (buf) lines.push(...buf.toString("utf8").split("\n"))
      } else {
        for await (const line of lineStream(file)) lines.push(line)
      }
    } catch {}

    per.push(lines)
  }

  const total = per.reduce((n, ls) => n + ls.length, 0)
  let end = total

  if (before != null && Number.isFinite(Number(before))) end = Math.max(0, Math.min(total, Math.floor(Number(before))))
  const offsets = []
  let acc = 0

  for (const ls of per) { offsets.push(acc); acc += ls.length }

  const page = [] // {gidx, line}, newest-first
  let bytes = 0
  let g = end - 1

  while (g >= 0 && page.length < limit && bytes < PAGE_MAX_BYTES) {
    let f = per.length - 1

    while (f > 0 && g < offsets[f]) f--
    const line = per[f][g - offsets[f]]
    page.push({ gidx: g, line })
    bytes += line.length
    g--
  }

  page.reverse() // oldest-first
  const events = []

  for (const { line } of page) {
    const t = line.trim()

    if (!t) continue

    try { events.push(JSON.parse(t)) } catch {}
  }

  events.sort(byTime)
  const oldestIdx = page.length ? page[0].gidx : end

  return {
    events,
    size: per.reduce((n, ls) => n + ls.reduce((m, l) => m + l.length, 0), 0),
    truncated: bytes >= PAGE_MAX_BYTES,
    oldestIdx,
    exhausted: oldestIdx <= 0,
  }
}

async function summarize(files) {
  const hooks = {}
  const types = {}
  let first = null
  let last = null
  let lines = 0

  for (const file of files) {
    try {
      const rl = lineStream(file)

      for await (const line of rl) {
        lines++

        try {
          const ev = JSON.parse(line)
          hooks[ev.hook] = (hooks[ev.hook] ?? 0) + 1

          if ((ev.hook === "event" || ev.hook === ev.payload?.type) && ev.payload?.type) types[ev.payload.type] = (types[ev.payload.type] ?? 0) + 1

          if (isNumber(ev.at)) {
            if (first == null || ev.at < first) first = ev.at

            if (last == null || ev.at > last) last = ev.at
          }
        } catch {}
      }
    } catch {}
  }

  return { lines, hooks, types, first, last }
}

export function isAllowedHost(host, port = PORT) {
  if (!isString(host)) return false
  const normalized = host.toLowerCase()

  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  )
}

export function isAllowedOrigin(origin, port = PORT) {
  if (origin === undefined) return true

  if (!isString(origin)) return false
  const normalized = origin.toLowerCase()

  return (
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}` ||
    normalized === `http://[::1]:${port}`
  )
}

export const server = http.createServer(async (req, res) => {
  try {
    if (!isAllowedHost(req.headers.host) || !isAllowedOrigin(req.headers.origin)) {
      return send(res, 403, { error: "forbidden" })
    }

    const url = new URL(req.url, `http://${HOST}`)
    const path = url.pathname

    if (path === "/" || path === "/index.html") {
      try {
        const html = await fsp.readFile(UI_PATH, "utf8")

        return send(res, 200, html, "text/html; charset=utf-8")
      } catch {
        return send(res, 500, "ui.html missing", "text/plain")
      }
    }

    if (path === "/api/sessions") {
      return send(res, 200, { root: ROOT, sessions: await listSessions() })
    }

    if (path === "/api/root") {
      return send(res, 200, { root: ROOT })
    }

    if (path === "/api/events") {
      const project = url.searchParams.get("project") ?? ""
      const session = url.searchParams.get("session") ?? ""
      const limit = Math.min(20000, Math.max(1, Number(url.searchParams.get("limit")) || 500))
      const beforeRaw = url.searchParams.get("before")
      const before = beforeRaw == null || beforeRaw === "" ? null : Number(beforeRaw)
      const files = await resolveSession(project, session)

      if (!files.length) return send(res, 404, { error: "not found" })

      try {
        return send(res, 200, await tailLines(files, limit, before))
      } catch {
        return send(res, 404, { error: "not found" })
      }
    }

    if (path === "/api/summary") {
      const project = url.searchParams.get("project") ?? ""
      const session = url.searchParams.get("session") ?? ""
      const files = await resolveSession(project, session)

      if (!files.length) return send(res, 404, { error: "not found" })

      try {
        return send(res, 200, await summarize(files))
      } catch {
        return send(res, 404, { error: "not found" })
      }
    }

    if (path === "/api/live") {
      const project = url.searchParams.get("project") ?? ""
      const session = url.searchParams.get("session") ?? ""
      const files = await resolveSession(project, session)

      if (!files.length) return send(res, 400, { error: "bad project/session" })
      const file = files[0] // appendable copy first (plain preferred)
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      })
      let offset = 0

      try {
        offset = (await fsp.stat(file)).size
      } catch {}

      let closed = false
      let busy = false
      req.on("close", () => {
        closed = true
      })

      const tick = async () => {
        if (closed || busy) return
        busy = true

        try {
          const info = await fsp.stat(file)

          if (info.size < offset) {
            offset = 0
            res.write(`event: reset\ndata: {}\n\n`)
          }

          if (info.size > offset) {
            const length = info.size - offset
            const buf = Buffer.alloc(length)
            const fh = await fsp.open(file, "r")

            try {
              await fh.read(buf, 0, length, offset)
            } finally {
              await fh.close()
            }

            offset = info.size
            let text = buf.toString("utf8")

            if (!text.endsWith("\n")) text = text.slice(0, text.lastIndexOf("\n") + 1)

            for (const line of text.split("\n")) {
              if (line) res.write(`data: ${line}\n\n`)
            }
          }
        } catch {}

        busy = false
      }

      const poll = setInterval(tick, 700)

      const ping = setInterval(() => {
        if (!closed) res.write(`: ping\n\n`)
      }, 15000)

      req.on("close", () => {
        clearInterval(poll)
        clearInterval(ping)
      })

      return
    }

    send(res, 404, { error: "not found" })
  } catch (error) {
    console.error("[opencode-spy] request failed:", error)

    try {
      send(res, 500, { error: "internal server error" })
    } catch {}
  }
})

function isMainModule() {
  if (!process.argv[1]) return false

  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  }
}

if (isMainModule()) {
  server.listen(PORT, HOST, () => {
    console.log(`OpencodeSpy viewer  http://${HOST}:${PORT}  (data: ${ROOT})`)
  })
}
