import { Rpc } from "@opencode/plugin/rpc"

// Single RPC schema shared by server (register) and TUI (client.rpc).
// JSON Schema on purpose: zero dependencies, loads in both sandboxes.
export const SpyRpc = Rpc.define({
  id: "opencode-spy",
  methods: {
    sessionTotal: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          tokens: { type: "number" },
          cost: { type: "number" },
          steps: { type: "number" },
          ttftMs: { type: ["number", "null"] },
        },
        required: ["tokens", "cost", "steps", "ttftMs"],
        additionalProperties: false,
      },
    },
    ensureViewer: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: { url: { type: "string" }, state: { type: "string" } },
        required: ["url", "state"],
        additionalProperties: false,
      },
    },
  },
})
