#!/usr/bin/env bash
# opencode-spy installer — deploys Lab sources to their runtime locations.
# Safe to re-run (idempotent): copies files, migrates harness-spy leftovers once.
# Layout: each plugin owns a folder under ~/.config/opencode/plugins/.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CFG="$HOME/.config/opencode"
DATA="$HOME/.local/share"
BIN="$HOME/.local/bin"
DEST="$CFG/plugins/opencode-spy"

mkdir -p "$DEST/viewer" "$DEST/node_modules/@opentui" "$BIN"

# Merged plugin: capture observer + vitals server + footer/sidebar TUI.
cp "$SRC/plugins/opencode-spy/index.ts" "$SRC/plugins/opencode-spy/capture.ts" \
   "$SRC/plugins/opencode-spy/tui.tsx" "$SRC/plugins/opencode-spy/tui.ts" \
   "$SRC/plugins/opencode-spy/spy-core.ts" "$SRC/plugins/opencode-spy/rpc.ts" "$SRC/plugins/opencode-spy/package.json" "$DEST/"
cp "$SRC/viewer/serve.mjs" "$SRC/viewer/ui.html" "$DEST/viewer/"
cp "$SRC/bin/opencode-spy" "$BIN/"
chmod +x "$BIN/opencode-spy"

# TUI imports resolve solid via the DCP npm cache (same pattern as before).
DCPMOD="$HOME/.cache/opencode/npm/@tarquinen/opencode-dcp@3.2.0/1790572659584/node_modules"
if [[ -d "$DCPMOD/solid-js" ]]; then
  ln -sfn "$DCPMOD/solid-js" "$DEST/node_modules/solid-js"
  ln -sfn "$DCPMOD/@opentui/core" "$DEST/node_modules/@opentui/core"
  ln -sfn "$DCPMOD/@opentui/solid" "$DEST/node_modules/@opentui/solid"
fi

# Config: keep existing tuning; adopt legacy file once; otherwise install example.
if [[ ! -f "$CFG/opencode-spy.json" ]]; then
  if [[ -f "$CFG/harness-spy.json" ]]; then
    cp "$CFG/harness-spy.json" "$CFG/opencode-spy.json"
    echo "adopted harness-spy.json -> opencode-spy.json"
  else
    cp "$SRC/opencode-spy.json.example" "$CFG/opencode-spy.json"
  fi
fi

# Data: move legacy captures once (serve.mjs also falls back to the old dir).
if [[ ! -d "$DATA/opencode-spy" && -d "$DATA/harness-spy" ]]; then
  mv "$DATA/harness-spy" "$DATA/opencode-spy"
  echo "migrated captures -> $DATA/opencode-spy"
fi

# Data: merge per-project duplicate session files into one shared sessions/
# dir (the bus broadcasts every event to each project dir, ~7x duplication),
# gzipping quiet sessions. Idempotent: re-runnable, merges new stubs too.
# Low-RAM design: node streams a fixed-width time prefix per line, then
# external sort(1) dedupes + orders on disk (constant memory).
if command -v node >/dev/null 2>&1 && [[ -d "$DATA/opencode-spy" ]]; then
SPY_ROOT="$DATA/opencode-spy" node <<'EOF'
const { execFileSync } = require("node:child_process")
const { readdirSync, statSync, readFileSync, existsSync, mkdirSync, createWriteStream } = require("node:fs")
const { createInterface } = require("node:readline")
const { createReadStream } = require("node:fs")
const { createGunzip } = require("node:zlib")
const { join } = require("node:path")
const ROOT = process.env.SPY_ROOT
const SEAL_MS = 30 * 60 * 1000
const sessionsDir = join(ROOT, "sessions")
const tmpDir = join(ROOT, ".migrate-tmp")
mkdirSync(sessionsDir, { recursive: true })
mkdirSync(tmpDir, { recursive: true })
const bySession = new Map() // session -> {eventFiles: [], metaFiles: []}
const note = (session, file, isMeta) => {
  let e = bySession.get(session)
  if (!e) { e = { eventFiles: [], metaFiles: [] }; bySession.set(session, e) }
  const list = isMeta ? e.metaFiles : e.eventFiles
  if (!list.includes(file)) list.push(file)
}
for (const proj of readdirSync(ROOT)) {
  if (proj === "sessions" || proj === ".migrate-tmp") continue
  const dir = join(ROOT, proj)
  try { if (!statSync(dir).isDirectory()) continue } catch { continue }
  let files
  try { files = readdirSync(dir) } catch { continue }
  for (const f of files) {
    if (f.endsWith(".meta.json") && f.startsWith("ses_")) note(f.slice(0, -".meta.json".length), join(dir, f), true)
    const m = f.match(/^(ses_.*)\.jsonl(\.gz)?$/)
    if (!m || m[1] === "_global") continue
    note(m[1], join(dir, f), false)
    const meta = join(dir, `${m[1]}.meta.json`)
    if (existsSync(meta)) note(m[1], meta, true)
  }
}
try {
  for (const f of readdirSync(sessionsDir)) {
    const m = f.match(/^(ses_.*)\.jsonl(\.gz)?$/)
    if (m) note(m[1], join(sessionsDir, f), false)
  }
} catch {}
const sort = (args) => execFileSync("sort", ["-S", "256M", "-T", tmpDir, ...args])
let merged = 0, bytesBefore = 0, bytesAfter = 0
const prefix = async (files, outPath) => {
  // Dedupe here: same bus event recorded by N processes differs only in the
  // envelope (seq/at/src) — payload.id is the stable identity. Hook lines
  // have no payload.id and are genuinely per-process; keep by full line.
  const seen = new Set()
  let maxAt = 0
  const out = createWriteStream(outPath)
  for (const f of files) {
    const stream = createReadStream(f)
    const input = f.endsWith(".gz") ? stream.pipe(createGunzip()) : stream
    const rl = createInterface({ input, crlfDelay: Infinity })
    for await (const line of rl) {
      if (!line) continue
      let at = 0, seq = 0, key = line
      try {
        const o = JSON.parse(line)
        at = +o.at || 0; seq = +o.seq || 0
        if (at > maxAt) maxAt = at
        // Drop fat/redundant bus events (full message history per firing).
        // Old captures stored the event type as hook; new ones use hook:"event".
        const pt = o?.hook === "event" ? o?.payload?.type : o?.hook
        if (pt === "chat.params" || pt === "experimental.chat.messages.transform" ||
            pt === "experimental.chat.system.transform" || pt === "experimental.session.compacting") continue
        const id = o?.payload?.id
        if (typeof id === "string" && id) key = "id:" + id
      } catch {}
      if (seen.has(key)) continue
      seen.add(key)
      if (!out.write(`${String(at).padStart(13, "0")} ${String(seq).padStart(10, "0")} ${line}\n`)) {
        await new Promise((r) => out.once("drain", r))
      }
    }
  }
  await new Promise((r) => out.end(r))
  return maxAt
}
;(async () => {
  for (const [session, e] of bySession) {
    if (!e.eventFiles.length) continue
    let maxMtime = 0
    let maxAt = 0
    try {
      const pre = join(tmpDir, `${session}.pre`)
      const uniq = join(tmpDir, `${session}.uniq`)
      const sorted = join(tmpDir, `${session}.sorted`)
      for (const f of e.eventFiles) {
        try { bytesBefore += statSync(f).size; maxMtime = Math.max(maxMtime, statSync(f).mtimeMs) } catch {}
      }
      await prefix(e.eventFiles, pre).then((v) => { maxAt = Math.max(maxAt, v) })
      sort(["-u", pre, "-o", uniq]) // exact-line dedupe (prefix derives from content)
      sort(["-n", "-k1,1", "-k2,2", uniq, "-o", sorted]) // time order
      const plain = join(sessionsDir, `${session}.jsonl`)
      const gz = `${plain}.gz`
      // Quiet by content time: file mtimes are "now" (live capture appends),
      // but the events themselves may be days old and safe to seal.
      const quiet = Date.now() - maxAt > SEAL_MS
      if (quiet) {
        execFileSync("sh", ["-c", `cut -c26- ${JSON.stringify(sorted)} | gzip > ${JSON.stringify(gz + ".tmp")}`])
        execFileSync("mv", [gz + ".tmp", gz])
        bytesAfter += statSync(gz).size
        try { execFileSync("rm", ["-f", plain]) } catch {}
      } else {
        execFileSync("sh", ["-c", `cut -c26- ${JSON.stringify(sorted)} > ${JSON.stringify(plain)}`])
        bytesAfter += statSync(plain).size
        try { execFileSync("rm", ["-f", gz]) } catch {}
      }
      const metas = []
      for (const mf of e.metaFiles) {
        try { metas.push(JSON.parse(readFileSync(mf, "utf8"))) } catch {}
      }
      metas.sort((a, b) => (b.updated || 0) - (a.updated || 0))
      if (metas.length) {
        const m = { id: session, updated: Date.now() }
        for (const k of ["title", "slug", "directory", "projectID", "model", "agent"]) {
          for (const src of metas) {
            if (src[k] != null) { m[k] = src[k]; break }
          }
        }
        const { writeFileSync } = require("node:fs")
        writeFileSync(join(sessionsDir, `${session}.meta.json`), JSON.stringify(m))
      }
      for (const f of e.eventFiles) {
        if (!f.startsWith(sessionsDir + "/")) { try { execFileSync("rm", ["-f", f]) } catch {} }
      }
      for (const t of [pre, uniq, sorted]) { try { execFileSync("rm", ["-f", t]) } catch {} }
      merged++
    } catch (err) { console.error(`merge ${session}: ${String(err)}`) }
  }
  console.log(`merged ${merged} sessions (${(bytesBefore / 1e9).toFixed(2)}G -> ${(bytesAfter / 1e9).toFixed(2)}G)`)
})().catch((err) => { console.error(String(err)); process.exit(1) })
EOF
fi

# tui.json: sidebar removed — analysis is external (viewer only).
# Strip any opencode-spy/harness-spy TUI slot refs so nothing loads in-TUI.
# Missing tui.json is fine (fresh installs may not have one yet).
if [[ -f "$CFG/tui.json" ]]; then
python3 - "$CFG/tui.json" <<'EOF'
import json, sys
p = sys.argv[1]
d = json.load(open(p))
drop = {
  "./plugins/opencode-spy/opencode-spy.tsx",
  "./plugins/opencode-spy.tsx",
  "./plugins/harness-spy.tsx",
}
plugins = [x for x in d.get("plugin", []) if x not in drop]
d["plugin"] = plugins
json.dump(d, open(p, "w"), indent=2)
print("tui.json sidebar refs removed")
EOF
fi

# Remove legacy files so old + new plugins don't double-capture.
# Superseded by the merge: standalone capture file (logic now in index.ts
# via capture.ts) and the old opencode-pulse plugin (same code, new home).
for f in "$CFG/plugins/harness-spy-capture.ts" "$CFG/plugins/harness-spy.tsx" \
         "$CFG/plugins/opencode-spy-capture.ts" "$CFG/plugins/opencode-spy.tsx" \
         "$DEST/opencode-spy-capture.ts" "$DEST/opencode-spy.tsx" \
         "$CFG/opencode-spy/serve.mjs" "$CFG/opencode-spy/ui.html" \
         "$CFG/harness-spy.json" "$BIN/harness-spy"; do
  [[ -e "$f" ]] && rm -f "$f" && echo "removed legacy $f"
done
[[ -d "$CFG/plugins/opencode-pulse" ]] && rm -rf "$CFG/plugins/opencode-pulse" && echo "removed legacy $CFG/plugins/opencode-pulse (merged into opencode-spy)"
[[ -d "$CFG/harness-spy" ]] && rm -rf "$CFG/harness-spy" && echo "removed legacy $CFG/harness-spy"
[[ -d "$CFG/opencode-spy" ]] && rmdir "$CFG/opencode-spy" 2>/dev/null && echo "removed empty $CFG/opencode-spy" || true

echo "OK. Restart opencode (new capture plugin) and (re)start the viewer: opencode-spy"
