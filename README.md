# opencode-spy

Local trace capture and viewer for **OpenCode v2** (footer readout, no sidebar).

![opencode-spy viewer](docs/viewer.png)

## Why

I built this to inspect the AI calls, tool invocations, reasoning, and token/cost traces happening behind the scenes during OpenCode sessions.

## Architecture

```
OpenCode v2
  ├── plugins/opencode-spy/capture.ts  ──▶  ~/.local/share/opencode-spy/sessions/<id>.jsonl
  └── plugins/opencode-spy/tui.tsx     ──▶  footer readout (tokens / cost / TTFT / TPS)
                                                  ▲
viewer/serve.mjs (127.0.0.1 only) ────────────────┘
```

## Install

```bash
./install.sh
```

Copies the plugin (`index.ts`, `capture.ts`, `tui.tsx`, `spy-core.ts`, `rpc.ts`, `package.json`) into `~/.config/opencode/plugins/opencode-spy/` and installs `opencode-spy` into `~/.local/bin/`.

## Usage

1. Enable capture in `~/.config/opencode/opencode-spy.json` (see `opencode-spy.json.example`):
   ```json
   {
     "capture": true,
     "redactSecrets": true
   }
   ```
2. Run OpenCode v2 as usual; the footer readout shows live session vitals.
3. Launch the local viewer:
   ```bash
   opencode-spy
   # or: node viewer/serve.mjs --port 7799
   ```

## Privacy & Storage

- **Plaintext captures:** Sessions are written as plaintext JSONL under `~/.local/share/opencode-spy/sessions/`.
- **Local-only:** The viewer binds to `127.0.0.1` only.
- **No retention policy:** Captures are kept until you delete them.
- **Delete captures:**
  ```bash
  rm -rf ~/.local/share/opencode-spy/sessions/
  ```

## Credits

Inspired by [HarnessSpy](https://github.com/chrisnas/harness-spy) by Chris Nas.

## License

[MIT](LICENSE)
