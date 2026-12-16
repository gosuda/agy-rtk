---
name: rtk-gain
description: Run RTK token-savings reports, command history, time breakdowns, parse failures, and recall efficiency metrics via agy-rtk. Use when the user runs /rtk-gain or asks how many tokens RTK saved. Not for plugin health checks, config edits, rewrite testing, or transcript discovery: use rtk.
---

# RTK Token Savings

Query RTK command compression metrics and savings history through the `agy-rtk` companion CLI.

## Resolve the CLI path

Resolve `<plugin_root>` two directories above this `SKILL.md` file (`<plugin_root>/skills/rtk-gain/SKILL.md` -> `<plugin_root>/dist/cli.mjs`) and invoke `gain` with Node:

```bash
node "<plugin_root>/dist/cli.mjs" gain --text
```

Always pass `--text` for static plain-text output or `--format json` for JSON output. Bare `rtk gain` auto-launches the interactive `--watch` TUI whenever `rtk llm-proxy` is active; never pass `--watch`.

## Supported scope flags

Append the flags that match the user request:

- `--text`: Force static text summary (default safe view).
- `--history`: Show recent rewritten commands and savings.
- `--daily`, `--weekly`, `--monthly`, `--all`: Group savings by period or print all breakdowns.
- `--project`: Filter metrics to the current working directory.
- `--format json`: Emit machine-readable JSON (or `--format csv` / `--format text`).
- `--failures`: List commands that fell back to raw execution.
- `--recalls`: Show recall efficiency per filter.

Never pass `--reset` unless the user explicitly asks to clear stored savings statistics; when confirmed, pass `--reset --yes` because companion CLI invocations run with non-interactive `stdin`.

## Interpret metrics and finish

Report raw byte or token totals, compressed totals, and savings percentages from the command output; note that RTK estimates token counts from byte length (`bytes / 4`) on commands executed through `rtk`, not unrelated model context. If `gain` exits nonzero, report the exact `stderr` message and suggest running `/rtk doctor`. Finish once the metrics or exact failure output are presented.
