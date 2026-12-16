---
name: rtk
description: Manage agy-rtk plugin status, health checks, configuration, command rewrites, transcript discovery, and raw output recall. Use when the user runs /rtk or asks to inspect or configure RTK rewriting.
---

# RTK Companion CLI

Use this skill to run `agy-rtk` companion diagnostics and settings commands on demand.

## Resolve the CLI path

Locate `<plugin_root>` two directories above this `SKILL.md` file directory (`<plugin_root>/skills/rtk/SKILL.md` -> `<plugin_root>/dist/cli.mjs`).
Run the CLI with Node:

```bash
node "<plugin_root>/dist/cli.mjs" <subcommand> [args]
```

## Subcommands

Run the subcommand that matches the user request:

- `status`: Show plugin state, resolved `rtk` binary path, capability status, and active config.
- `doctor`: Verify `rtk` binary availability, version, hook readiness, and `tee` recovery configuration.
- `config get [key]`: Print the entire plugin config or one setting.
- `config set <key> <value>`: Update a setting in `$PLUGIN_DATA` config storage.
- `config reset`: Reset plugin settings to defaults.
- `check "<command>"`: Test whether `rtk rewrite` rewrites a shell command and show the rewritten form.
- `discover [--limit 20] [--json]`: Scan Antigravity `transcript.jsonl` files for unrewritten commands that could save tokens.
- `recall <hash>`: Recover the full unfiltered output saved by RTK `tee` for a previous command hash.

Present command results directly. If `rtk` is missing or incompatible, report the exact `doctor` or `status` output.
