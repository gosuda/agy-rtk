---
name: rtk-gain
description: Show RTK token savings, history, and compression ratios across commands. Use when the user runs /rtk-gain or asks how many tokens RTK saved.
---

# RTK Token Savings

Use this skill to inspect RTK command compression metrics and savings history.

## Resolve the CLI path

Locate `<plugin_root>` two directories above this `SKILL.md` file directory (`<plugin_root>/skills/rtk-gain/SKILL.md` -> `<plugin_root>/dist/cli.mjs`).
Run `gain` with Node:

```bash
node "<plugin_root>/dist/cli.mjs" gain [flags]
```

## Flags

Pass the flags that match the requested scope:

- `--history`: List recent rewritten commands and individual savings.
- `--daily`: Group savings by day.
- `--weekly`: Group savings by week.
- `--monthly`: Group savings by month.
- `--all`: Include full summary and time breakdowns.
- `--json`: Output machine-readable JSON.

## Interpret the metrics

Report raw output size, compressed output size, and compression ratio accurately.
Note that RTK estimates token counts from byte length using `bytes / 4`.
Savings apply to shell command stdout and stderr captured through `rtk`, not to unrelated model context.
