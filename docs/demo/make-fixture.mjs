#!/usr/bin/env node
// Generates 3 synthetic opencode-spy sessions for the demo screenshot.
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const root = join(homedir(), ".local", "share", "opencode-spy", "sessions")

mkdirSync(root, { recursive: true })

const now = Date.now()

function writeSession(id, title, slug, model, steps) {
  const lines = []
  let seq = 1

  const push = (hook, payload, at) => {
    lines.push(JSON.stringify({ seq: seq++, at, hook, sessionID: id, payload }))
  }

  push("event", {
    type: "session.created",
    data: { sessionID: id, title, slug, location: { directory: "/workspace/demo-app" }, model, agent: "build" },
  }, now - 120_000)

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]
    const base = now - 100_000 + i * 25_000
    const amid = `${id}-a-${i}`
    const callID = `${id}-call-${i}`

    push("chat.message", {
      input: { messageID: `${id}-u-${i}`, prompt: { text: s.prompt, files: [] } },
    }, base)

    push("event", {
      type: "session.step.started",
      data: { assistantMessageID: amid, agent: "build", model, started: base + 120 },
    }, base + 120)

    push("event", {
      type: "session.reasoning.delta",
      data: { assistantMessageID: amid, delta: s.reasoning },
    }, base + 450)

    push("tool.execute.before", { input: { id: callID, tool: s.tool } }, base + 700)
    push("event", {
      type: "session.tool.called",
      data: { assistantMessageID: amid, id: callID, input: s.toolInput },
    }, base + 720)
    push("tool.execute.after", { input: { id: callID }, output: { title: s.toolTitle } }, base + 1150)
    push("event", {
      type: "session.tool.success",
      data: { assistantMessageID: amid, id: callID, content: [{ type: "text", text: s.toolOutput }] },
    }, base + 1180)

    push("event", {
      type: "session.text.ended",
      data: { assistantMessageID: amid, text: s.answer },
    }, base + 1900)

    push("event", {
      type: "session.step.ended",
      data: { assistantMessageID: amid, cost: s.cost, tokens: s.tokens },
    }, base + 2100)
  }

  writeFileSync(join(root, `${id}.jsonl`), lines.join("\n") + "\n")
}

writeSession("ses_demo_01", "Refactor auth middleware", "refactor-auth", "claude-sonnet-4-5", [
  {
    prompt: "Check why JWT expiry is ignored in middleware.ts",
    reasoning: "Inspecting middleware.ts for token verification options and clockTolerance.",
    tool: "read_file",
    toolTitle: "src/auth/middleware.ts",
    toolInput: { path: "src/auth/middleware.ts" },
    toolOutput: "jwt.verify(token, secret, { ignoreExpiration: true })",
    answer: "Found `ignoreExpiration: true` on line 42. Removing it restores standard `exp` validation.",
    cost: 0.0142,
    tokens: { input: 2400, output: 310, reasoning: 180 },
  },
  {
    prompt: "Add unit test for expired token",
    reasoning: "Writing a focused test case using a -10s exp claim.",
    tool: "edit_file",
    toolTitle: "src/auth/middleware.test.ts",
    toolInput: { path: "src/auth/middleware.test.ts" },
    toolOutput: "1 replacement made",
    answer: "Added `rejects expired JWT` test; `npm test` passes (12/12).",
    cost: 0.0098,
    tokens: { input: 1850, output: 240, reasoning: 120 },
  },
])

writeSession("ses_demo_02", "Optimize SQLite query", "optimize-sqlite", "gpt-5.2-codex", [
  {
    prompt: "Why is /api/sessions taking 900ms?",
    reasoning: "Checking query plan on sessions table.",
    tool: "bash",
    toolTitle: "sqlite3 EXPLAIN QUERY PLAN",
    toolInput: { command: "sqlite3 app.db 'EXPLAIN QUERY PLAN SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 50'" },
    toolOutput: "SCAN sessions\nUSE TEMP B-TREE FOR ORDER BY",
    answer: "Missing index on `sessions(updated_at DESC)`. Adding it drops query time to 2ms.",
    cost: 0.0064,
    tokens: { input: 1400, output: 190, reasoning: 95 },
  },
])

writeSession("ses_demo_03", "Fix CSS grid overflow", "fix-grid-overflow", "gemini-2.5-pro", [
  {
    prompt: "Sidebar overflows on 1280px viewports",
    reasoning: "Grid track uses `1fr` without `minmax(0, 1fr)`.",
    tool: "read_file",
    toolTitle: "src/styles/layout.css",
    toolInput: { path: "src/styles/layout.css" },
    toolOutput: "grid-template-columns: 280px 1fr;",
    answer: "Changed `1fr` to `minmax(0, 1fr)` so long code blocks wrap instead of expanding the track.",
    cost: 0.0041,
    tokens: { input: 1100, output: 140, reasoning: 60 },
  },
])

console.log(`Wrote 3 demo sessions to ${root}`)
