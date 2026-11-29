# UPSTREAM — tools/oxlint/anti-slop

Vendored anti-slop Oxlint plugin (generic rules only, no Effect plugin).

- Source: skill assets (`~/.agents/skills/install-anti-slop/assets/anti-slop`)
  (`index.ts` + `rules/` + `effect/` + `vendor/`). No source repository URL,
  version, or commit is recorded in the skill bundle — source identity UNKNOWN.
  Do not claim this matches any upstream HEAD; treat the skill bundle as canonical.
- Installed: `tools/oxlint/anti-slop/` (36 `.ts` files), via
  `node <skill-dir>/scripts/install.mjs` on 2026-10-24.
- Nested provenance preserved: `vendor/eslint-stylistic/LICENSE`,
  `vendor/eslint-stylistic/UPSTREAM.md`.
- Intentional deviations from skill defaults: none in the vendored code.
  Repo-side choices: `.oxlintrc.json` (not `.ts` config), `oxlint` +
  `@oxlint/plugins` pinned exactly at `1.89.0`, root `package.json`
  `"type": "module"` (required for the TS plugin specifier on Node 24).
