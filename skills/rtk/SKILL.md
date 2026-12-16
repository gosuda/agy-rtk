---
name: rtk
description: Inspect agy-rtk plugin status, run health diagnostics, read or update plugin settings, test command rewrites, scan transcripts for missed savings, and recall unfiltered output. Use when the user runs /rtk or asks to inspect or configure RTK rewriting. Not for token-savings reports or compression history: use rtk-gain.
---

# RTK Companion CLI

Run `agy-rtk` diagnostics, settings changes, rewrite checks, transcript scans, and raw output recall on demand.

## Resolve the CLI path

Resolve `<plugin_root>` two directories above this `SKILL.md` file (`<plugin_root>/skills/rtk/SKILL.md` -> `<plugin_root>/dist/cli.mjs`) and run commands with Node:

```bash
node "<plugin_root>/dist/cli.mjs" <subcommand> [args]
```

## Subcommands and guardrails

Choose the subcommand matching the request:

- Read-only diagnostics: `status [--json]` prints plugin state, active config, resolved `rtk` path, capabilities, and loopback proxy health; `doctor [--json]` runs the same checks and exits `1` when rewrite execution is unavailable (including unshimmed off-`PATH`), an override is rejected, config fails validation, or an owned loopback proxy port has a foreign listener.
- Dry-run check: `check "<command>"` evaluates the `PreToolUse` rewrite pipeline on a synthetic `run_command` call and prints `rewrite`, `passthrough`, or `deny`.
- Transcript scan: `discover [--limit <n>] [--transcript <path>] [--json]` scans Antigravity `transcript.jsonl` files for unrewritten commands that RTK can compress (`--limit` defaults to `20`, max `1000`; reports `uniqueUnrewritten`, `candidatesChecked`, `skippedTranscripts`, and `truncated`); `--transcript` may repeat. Exits `1` if `rtk` lacks rewrite support.
- Output recovery: `recall <hash>` forwards to `rtk recall <hash>` to recover unfiltered command output saved by RTK.
- Settings: `config get [key]` reads active settings; run `config set <key> <value>` or `config reset [key]` only when the user explicitly requests a setting change.

## Failure and finish criteria

If Node exits nonzero, report the exact `stderr` or `doctor` output instead of guessing or modifying config files unasked. Finish once the requested command output or confirmed setting update is presented directly.
