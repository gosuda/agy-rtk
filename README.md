# agy-rtk

`agy-rtk` is a standalone TypeScript plugin for Google Antigravity (`agy`) that delegates command compression, diagnostics, and token-savings reporting to an installed Rust Token Killer (`rtk`) binary with zero `rules/` files and zero npm runtime dependencies.

## Prerequisites

- `agy` `1.5.22+`
- `node` `24+`
- `rtk` `1.3.0+` (or `>= 0.25.0` via `rtk rewrite` fallback)
- `bun` (for building bundles and running verification)

## Install

```bash
agy plugin install https://github.com/gosuda/agy-rtk
```

## Development

Build the ESM bundles, run the full offline verification gate, validate the plugin strictly, and install it from a local checkout:

```bash
./scripts/build.sh
./scripts/verify.sh
agy plugin validate --strict /path/to/agy-rtk
agy plugin install /path/to/agy-rtk
```

`./scripts/build.sh` compiles `src/hook.ts` and `src/cli.ts` into `dist/hook.mjs` and `dist/cli.mjs` using only `node:*` built-in imports.

## Lifecycle hooks

`hooks.json` registers two lifecycle hooks under `agy-rtk`:

- `PreToolUse` (`matcher: "run_command"`): runs `node ./dist/hook.mjs PreToolUse` to evaluate shell commands and rewrite eligible calls before execution.
- `SessionStart`: runs `node ./dist/hook.mjs SessionStart` to verify binary readiness, check loopback `rtk-proxy` health when configured, and inject `rtk` awareness when rewriting is active.

### Binary discovery and off-PATH shim

GUI launches often run with a minimal `PATH`. Binary resolution skips directories and non-executable files and picks the first executable named `rtk` in this order:

1. `RTK_BIN` environment variable, then `rtk_bin` from config (must be an absolute path to an executable `rtk`)
2. Entries in `PATH`
3. Fallback directories: `~/.cargo/bin`, `~/.local/bin`, `/home/linuxbrew/.linuxbrew/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin` (and Windows `%LOCALAPPDATA%\cargo\bin`, `%ProgramFiles%\rtk`, `%ProgramFiles(x86)%\rtk`)

Capability probing verifies `rtk gain --help` on that binary. On non-Token-Killer binaries, `PreToolUse` fails open with `{}`, and `SessionStart` emits a zero-token `user_markdown` warning advising `rtk_bin` or reordering `PATH` when `session_health` is `true`.

When `rtk` does not resolve first on `PATH` on POSIX and `off_path_shim` is `true`, `PreToolUse` prepends `export PATH='<dir>'"${PATH:+:$PATH}"; ` to the rewritten command so execution invokes the resolved binary without editing shell profiles. On Windows, or when `off_path_shim` is `false`, off-`PATH` or shadowed rewrites defer with `{}` so the raw command runs unchanged.

Probe results are cached by `{ bin, mtimeMs, size }` in `$PLUGIN_DATA/bin-cache.json`. Both `PreToolUse` and `SessionStart` fail open with `{}` on timeouts, malformed stdin, or `RTK_DISABLED=1` (skipping all probes, notices, and proxy auto-start). Pass `rtk bypass <cmd>` or `RTK_DISABLED=1 <cmd>` when you need unfiltered output.

### Honest awareness and permissions

`SessionStart` enforces `honest_awareness`:

- Actionable binary issues and loopback `rtk-proxy` notices emit zero-token `user_markdown` messages (`systemMessage: ""`) when `session_health` is `true` and `RTK_DISABLED` is not `1`. Proxy `foreign_listener` warnings and `rtk llm-proxy start` auto-start apply only when `RTK_PROXY_BIND` is set or matches a loopback `ANTHROPIC_BASE_URL`.
- Agent `systemMessage` awareness is injected only when `session_awareness` and `rewrite_enabled` are `true`, `RTK_DISABLED` is not `1`, `rtk` has rewrite support, and the binary is reachable on `PATH` or shimmed on POSIX.

Antigravity evaluates command allowlists after `PreToolUse` overwrites `CommandLine`. If you enforce allowlists, include permitted `rtk` rules such as `command(rtk *)` or `command(rtk git status)`.

## Configuration

Settings live in `$PLUGIN_DATA/config.json`. Data directory resolution follows this order:

1. `AGY_RTK_DATA_DIR` environment variable
2. `PLUGIN_DATA` environment variable
3. Most recently modified `config.json` across `~/.gemini/antigravity-cli/plugin_data/agy-rtk`, `~/.gemini/antigravity/plugin_data/agy-rtk`, and `~/.gemini/antigravity-ide/plugin_data/agy-rtk`
4. Default `~/.gemini/antigravity-cli/plugin_data/agy-rtk`

| Key | Type | Default | Effect |
| --- | --- | --- | --- |
| `rewrite_enabled` | `boolean` | `true` | Enables or disables `PreToolUse` rewriting and agent awareness injection. |
| `session_health` | `boolean` | `true` | Enables `SessionStart` binary, capability, and loopback proxy health notices. |
| `session_awareness` | `boolean` | `true` | Controls `SessionStart` injection of the `rtk` agent `systemMessage`. |
| `awareness_level` | `'default' \| 'high' \| 'full'` | `'default'` | Selects awareness detail: basic recall/bypass (`default`), batching tips (`high`), or direct `rtk` subcommands (`full`). |
| `off_path_shim` | `boolean` | `true` | Prepends a POSIX `PATH` export shim when `rtk` resolves off `PATH`; ignored on Windows. |
| `rtk_bin` | `string` | `""` | Absolute path override to an executable `rtk` binary checked after `RTK_BIN` and before `PATH`. |
| `hook_timeout_ms` | `integer (200..9000)` | `2500` | Subprocess timeout in milliseconds for `rtk` rewrite invocations (probes cap at `3000` ms). |

## Companion CLI and skills

Run `dist/cli.mjs` directly with Node or invoke the `/rtk` and `/rtk-gain` skills on demand:

```bash
node dist/cli.mjs status [--json]
node dist/cli.mjs doctor [--json]
node dist/cli.mjs config get [key]
node dist/cli.mjs config set <key> <value>
node dist/cli.mjs config reset [key]
node dist/cli.mjs check "git status"
node dist/cli.mjs gain --text
node dist/cli.mjs gain --format json
node dist/cli.mjs recall <hash>
node dist/cli.mjs discover [--limit <n>] [--transcript <path>] [--json]
```

- `/rtk` (`skills/rtk/SKILL.md`): runs `status`, `doctor` (exits `1` when rewrite execution is unavailable, an override is rejected, config has issues, or an owned proxy port has a `foreign_listener`), `config`, `check`, `discover` (`--limit` max `1000`, reports `uniqueUnrewritten`, `candidatesChecked`, `skippedTranscripts`, and `truncated`), and `recall` through `dist/cli.mjs`.
- `/rtk-gain` (`skills/rtk-gain/SKILL.md`): runs `dist/cli.mjs gain --text` (or `--format json` and period flags) without triggering the interactive `--watch` TUI when `rtk llm-proxy` is active.
