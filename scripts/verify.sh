#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd -- "$root"

bun_cache=${BUN_INSTALL_CACHE_DIR:-${BUN_INSTALL:-$HOME/.bun}/install/cache}
scratch=$(mktemp -d)
cleanup() {
  rm -rf -- "$scratch"
}
trap cleanup EXIT

pick_first_file() {
  local candidate
  for candidate in "$@"; do
    if [[ -f "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

pick_first_executable() {
  local candidate
  for candidate in "$@"; do
    if [[ -x "$candidate" && -f "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

echo "[1/8] Preflight tool check"
for tool in bun node; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "missing required tool on PATH: $tool" >&2
    exit 1
  }
done
node_major=$(node -p 'Number(process.versions.node.split(".")[0])')
if ((node_major < 24)); then
  echo "node >= 24 required (found $(node --version))" >&2
  exit 1
fi
if [[ ! -f .bun-version ]]; then
  echo "missing .bun-version" >&2
  exit 1
fi
expected_bun=$(tr -d '[:space:]' < .bun-version)
if [[ -z "$expected_bun" ]]; then
  echo "empty .bun-version" >&2
  exit 1
fi
actual_bun=$(bun --version)
if [[ "$actual_bun" != "$expected_bun" ]]; then
  echo "warning: bun version $actual_bun differs from .bun-version ($expected_bun)" >&2
fi
agy_ver="missing"
if command -v agy >/dev/null 2>&1; then
  agy_ver=$(agy --version)
elif [[ "${ALLOW_MISSING_AGY:-0}" == "1" ]]; then
  echo "warning: agy not found on PATH (ALLOW_MISSING_AGY=1)" >&2
  agy_ver="skipped (ALLOW_MISSING_AGY=1)"
else
  echo "missing required tool on PATH: agy" >&2
  exit 1
fi
printf 'bun: %s\nnode: %s\nagy: %s\n' "$actual_bun" "$(node --version)" "$agy_ver"

ts_lib=""
if [[ -n "${TS_LIB:-}" ]]; then
  if [[ ! -f "$TS_LIB" ]]; then
    echo "TS_LIB file not found: $TS_LIB" >&2
    exit 1
  fi
  ts_lib="$TS_LIB"
else
  shopt -s nullglob
  ts_lib=$(
    pick_first_file "$bun_cache"/typescript@6.*/lib/typescript.js \
      || pick_first_file "$bun_cache"/typescript@5.*/lib/typescript.js \
      || true
  )
  shopt -u nullglob
fi

echo "[2/8] Verify ESM bundles match src"
./scripts/build.sh "$scratch/dist"
if [[ -L dist || ! -d dist ]]; then
  echo "missing or symlinked committed dist directory (run ./scripts/build.sh)" >&2
  exit 1
fi
shopt -s nullglob dotglob
for existing in dist/*; do
  base=$(basename -- "$existing")
  if [[ "$base" != "hook.mjs" && "$base" != "cli.mjs" ]]; then
    echo "unexpected artifact in dist/: $existing (run ./scripts/build.sh)" >&2
    exit 1
  fi
done
shopt -u nullglob dotglob
for entry in hook cli; do
  bundle="dist/${entry}.mjs"
  fresh="$scratch/dist/${entry}.mjs"
  if [[ -L "$bundle" || ! -f "$bundle" || ! -s "$bundle" ]]; then
    echo "missing, symlinked, or empty committed bundle: $bundle (run ./scripts/build.sh)" >&2
    exit 1
  fi
  if [[ ! -f "$fresh" || ! -s "$fresh" ]]; then
    echo "missing or empty fresh bundle: $fresh" >&2
    exit 1
  fi
  if ! cmp -s -- "$bundle" "$fresh"; then
    echo "stale bundle: $bundle does not match src (run ./scripts/build.sh)" >&2
    exit 1
  fi
done
node -e '
const fs = require("node:fs");
const tsLib = process.argv[1];
const ts = tsLib ? require(tsLib) : null;
for (const file of ["dist/hook.mjs", "dist/cli.mjs"]) {
  const text = fs.readFileSync(file, "utf8");
  const specs = [];
  if (ts) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    const visit = (node) => {
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
        if (ts.isStringLiteral(node.moduleSpecifier)) {
          specs.push(node.moduleSpecifier.text);
        } else {
          console.error(`non-literal module specifier in ${file}`);
          process.exit(1);
        }
      } else if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (expr.kind === ts.SyntaxKind.ImportKeyword) {
          const arg = node.arguments[0];
          if (!arg || !ts.isStringLiteral(arg)) {
            console.error(`non-literal dynamic import in ${file}`);
            process.exit(1);
          }
          specs.push(arg.text);
        } else if (ts.isIdentifier(expr) && (expr.text === "require" || expr.text === "__require")) {
          console.error(`forbidden CJS ${expr.text}() call in ESM bundle ${file}`);
          process.exit(1);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  } else {
    if (/\b(?:__)?require\s*\(/.test(text)) {
      console.error(`forbidden CJS require() call in ESM bundle ${file}`);
      process.exit(1);
    }
    const staticRe = /(?:^|[\n;])\s*import\s+(?:[^;"'\'']*?\bfrom\s+)?["'\'']([^"'\'']+)["'\'']/g;
    for (const m of text.matchAll(staticRe)) {
      specs.push(m[1]);
    }
    const reexportRe = /(?:^|[\n;])\s*export\s+(?:\*|\{[^}]*\})\s+from\s+["'\'']([^"'\'']+)["'\'']/g;
    for (const m of text.matchAll(reexportRe)) {
      specs.push(m[1]);
    }
    const dynImportRe = /\bimport\s*\(([^)]*)\)/g;
    for (const m of text.matchAll(dynImportRe)) {
      const lit = /^\s*["'\'']([^"'\'']+)["'\'']\s*$/.exec(m[1]);
      if (!lit) {
        console.error(`non-literal dynamic import in ${file}`);
        process.exit(1);
      }
      specs.push(lit[1]);
    }
  }
  if (specs.length === 0) {
    console.error(`no ESM imports found in ${file}`);
    process.exit(1);
  }
  for (const spec of specs) {
    if (!spec.startsWith("node:")) {
      console.error(`non-node import specifier in ${file}: ${spec}`);
      process.exit(1);
    }
  }
}
' "$ts_lib"

echo "[3/8] Strict Antigravity plugin validation"
if command -v agy >/dev/null 2>&1; then
  if ! HOME="$scratch" agy plugin validate --strict --json "$root" >"$scratch/validate.json"; then
    cat -- "$scratch/validate.json" >&2 || true
    exit 1
  fi
  node -e '
const fs = require("node:fs");
const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const checks = [
  report.name === "agy-rtk",
  report.components?.hooks === 1,
  report.components?.skills === 2,
  report.components?.rules === 0,
  report.components?.mcpServers === 0,
  report.components?.agents === 0,
  Array.isArray(report.findings) && report.findings.length === 0,
];
if (checks.some((ok) => !ok)) {
  console.error("unexpected agy plugin validate report:", JSON.stringify(report, null, 2));
  process.exit(1);
}
' "$scratch/validate.json"
else
  echo "warning: skipping agy plugin validate (ALLOW_MISSING_AGY=1)" >&2
fi

echo "[4/8] No-rules and drift check"
for forbidden in rules AGENTS.md GEMINI.md CLAUDE.md mcp.json .mcp.json mcp_config.json agents tasks; do
  if [[ -e "$root/$forbidden" || -L "$root/$forbidden" ]]; then
    echo "forbidden plugin artifact present: $forbidden" >&2
    exit 1
  fi
done
if [[ ! -s "$root/assets/logo.svg" ]]; then
  echo "missing or empty assets/logo.svg" >&2
  exit 1
fi
node -e '
const fs = require("node:fs");
const path = require("node:path");
const rootReal = fs.realpathSync(".");
const assertInsideRoot = (relPath, label) => {
  if (typeof relPath !== "string" || relPath === "" || relPath.startsWith("/") || relPath.includes("..")) {
    console.error(`unsafe ${label} path: ${String(relPath)}`);
    process.exit(1);
  }
  const resolved = path.resolve(relPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    console.error(`${label} path missing or not a file: ${relPath}`);
    process.exit(1);
  }
  const real = fs.realpathSync(resolved);
  if (!real.startsWith(rootReal + path.sep)) {
    console.error(`${label} path escapes repo root: ${relPath} -> ${real}`);
    process.exit(1);
  }
  return resolved;
};

const sharedSrc = fs.readFileSync("src/shared.ts", "utf8");
const pluginNameMatch = /export\s+const\s+PLUGIN_NAME\s*=\s*["'\'']([^"'\'']+)["'\'']/.exec(sharedSrc);
const pluginVersionMatch = /export\s+const\s+PLUGIN_VERSION\s*=\s*["'\'']([^"'\'']+)["'\'']/.exec(sharedSrc);
if (!pluginNameMatch || !pluginVersionMatch) {
  console.error("failed to parse PLUGIN_NAME or PLUGIN_VERSION from src/shared.ts");
  process.exit(1);
}
const pluginDoc = JSON.parse(fs.readFileSync("plugin.json", "utf8"));
if (pluginDoc.name !== pluginNameMatch[1] || pluginDoc.version !== pluginVersionMatch[1]) {
  console.error(`plugin.json drift: expected ${pluginNameMatch[1]}@${pluginVersionMatch[1]}, got ${pluginDoc.name}@${pluginDoc.version}`);
  process.exit(1);
}
const logoPath = assertInsideRoot(pluginDoc.logo, "plugin.json.logo");
if (fs.statSync(logoPath).size === 0) {
  console.error("plugin.json.logo is empty");
  process.exit(1);
}
if (!Array.isArray(pluginDoc.suggestedPrompts) || pluginDoc.suggestedPrompts.length === 0) {
  console.error("plugin.json.suggestedPrompts must be a non-empty array");
  process.exit(1);
}
for (const prompt of pluginDoc.suggestedPrompts) {
  const m = typeof prompt === "string" ? /^\/([a-zA-Z0-9_-]+)(?:\s|$)/.exec(prompt.trim()) : null;
  if (!m) {
    console.error(`invalid suggestedPrompt entry: ${String(prompt)}`);
    process.exit(1);
  }
  assertInsideRoot(path.join("skills", m[1], "SKILL.md"), `suggestedPrompt ${prompt}`);
}

const hooksDoc = JSON.parse(fs.readFileSync("hooks.json", "utf8"));
const hookRoots = Object.keys(hooksDoc);
if (hookRoots.length !== 1 || hookRoots[0] !== pluginDoc.name) {
  console.error(`hooks.json root keys mismatch: expected [${pluginDoc.name}], got ${JSON.stringify(hookRoots)}`);
  process.exit(1);
}
const commands = [];
const collect = (node) => {
  if (Array.isArray(node)) {
    for (const item of node) collect(item);
    return;
  }
  if (node && typeof node === "object") {
    if (typeof node.command === "string") commands.push(node.command);
    for (const val of Object.values(node)) collect(val);
  }
};
collect(hooksDoc);
if (commands.length < 2) {
  console.error("expected SessionStart and PreToolUse commands in hooks.json");
  process.exit(1);
}
let checkedPaths = 0;
for (const cmd of commands) {
  for (const tok of cmd.split(/\s+/)) {
    const clean = tok.replace(/^["'\'']|["'\'']$/g, "");
    if (clean.includes("..")) {
      console.error(`disallowed parent traversal in hooks.json command: ${clean}`);
      process.exit(1);
    }
    if (clean.startsWith("./")) {
      assertInsideRoot(clean, "hooks.json command");
      checkedPaths += 1;
    }
  }
}
if (checkedPaths < 2) {
  console.error("no relative hook entrypoints verified in hooks.json");
  process.exit(1);
}

const configSrc = fs.readFileSync("src/config.ts", "utf8");
const keyMatch = /export\s+const\s+CONFIG_KEYS[^=]*=\s*Object\.freeze\(\s*\[([\s\S]*?)\]\s*\)/.exec(configSrc);
if (!keyMatch) {
  console.error("failed to locate CONFIG_KEYS in src/config.ts");
  process.exit(1);
}
const keys = [...keyMatch[1].matchAll(/["'\'']([a-zA-Z0-9_]+)["'\'']/g)].map((m) => m[1]);
if (keys.length === 0) {
  console.error("parsed empty CONFIG_KEYS from src/config.ts");
  process.exit(1);
}
const readme = fs.readFileSync("README.md", "utf8");
for (const key of keys) {
  if (!new RegExp(`\\b${key}\\b`).test(readme)) {
    console.error(`config key missing from README.md: ${key}`);
    process.exit(1);
  }
}

const cliSrc = fs.readFileSync("src/cli.ts", "utf8");
const handlersMatch = /const\s+COMMAND_HANDLERS[^=]*=\s*new\s+Map[^\(]*\(\s*\[([\s\S]*?)\]\s*\)/.exec(cliSrc);
if (!handlersMatch) {
  console.error("failed to locate COMMAND_HANDLERS in src/cli.ts");
  process.exit(1);
}
const subcommands = [...handlersMatch[1].matchAll(/\[\s*["'\'']([a-zA-Z0-9_-]+)["'\'']\s*,/g)].map((m) => m[1]);
if (subcommands.length === 0) {
  console.error("parsed empty COMMAND_HANDLERS from src/cli.ts");
  process.exit(1);
}
const rtkSkill = fs.readFileSync("skills/rtk/SKILL.md", "utf8");
const rtkGainSkill = fs.readFileSync("skills/rtk-gain/SKILL.md", "utf8");
for (const sub of subcommands) {
  if (!new RegExp(`\\b${sub}\\b`).test(readme)) {
    console.error(`CLI subcommand missing from README.md: ${sub}`);
    process.exit(1);
  }
  const targetSkill = sub === "gain" ? rtkGainSkill : rtkSkill;
  const targetName = sub === "gain" ? "skills/rtk-gain/SKILL.md" : "skills/rtk/SKILL.md";
  if (!new RegExp(`\\b${sub}\\b`).test(targetSkill)) {
    console.error(`CLI subcommand missing from ${targetName}: ${sub}`);
    process.exit(1);
  }
}

for (const doc of ["README.md", "skills/rtk/SKILL.md", "skills/rtk-gain/SKILL.md"]) {
  const text = fs.readFileSync(doc, "utf8");
  if (text.includes("\u2014")) {
    console.error(`disallowed em-dash in ${doc}`);
    process.exit(1);
  }
}
'

echo "[5/8] Strict TypeScript typecheck"
shopt -s nullglob
tsc_bin=""
if [[ -n "${TSC_BIN:-}" ]]; then
  tsc_bin="$TSC_BIN"
elif command -v tsc >/dev/null 2>&1; then
  tsc_bin=$(command -v tsc)
else
  tsc_bin=$(
    pick_first_executable "$bun_cache"/@typescript/typescript-*/lib/tsc \
      || pick_first_executable "$bun_cache"/typescript@6.*/bin/tsc \
      || pick_first_executable "$bun_cache"/typescript@5.*/bin/tsc \
      || true
  )
fi
shopt -u nullglob
if [[ -z "$tsc_bin" || ! -f "$tsc_bin" ]]; then
  echo "TypeScript compiler not found" >&2
  exit 1
fi
tsc_real=$(readlink -f -- "$tsc_bin")
if [[ "$tsc_real" == *.js ]]; then
  node "$tsc_real" -p tsconfig.json --noEmit
elif [[ "$(basename -- "$(dirname -- "$tsc_real")")" == "lib" ]]; then
  "$tsc_real" -p tsconfig.json --noEmit
elif [[ -f "$(dirname -- "$tsc_real")/../lib/tsc.js" ]] && head -c 2 "$tsc_real" | grep -q '^#!'; then
  node "$(dirname -- "$tsc_real")/../lib/tsc.js" -p tsconfig.json --noEmit
else
  "$tsc_real" -p tsconfig.json --noEmit
fi

echo "[6/8] Behavioral and e2e test suite"
env \
  -u RTK_DISABLED \
  -u RTK_BIN \
  -u ANTHROPIC_BASE_URL \
  -u RTK_PROXY_BIND \
  -u PLUGIN_DATA \
  -u HTTP_PROXY \
  -u HTTPS_PROXY \
  -u ALL_PROXY \
  -u NODE_USE_ENV_PROXY \
  HOME="$scratch" \
  AGY_RTK_DATA_DIR="$scratch/data" \
  bun test

echo "[7/8] Refused-construct scan (any, !, as unknown as)"
if [[ -n "$ts_lib" ]]; then
  node -e '
const fs = require("node:fs");
const path = require("node:path");
const ts = require(process.argv[1]);
const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(full, out);
    else if (full.endsWith(".ts")) out.push(full);
  }
  return out;
};
const unwrapParens = (node) => {
  let cur = node;
  while (cur && ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
};
const violations = [];
for (const dir of ["src", "tests", "types"]) {
  for (const file of walk(dir)) {
    const text = fs.readFileSync(file, "utf8");
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${file}:${pos.line + 1}:${pos.character + 1}: AnyKeyword`);
      } else if (node.kind === ts.SyntaxKind.NonNullExpression) {
        const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
        violations.push(`${file}:${pos.line + 1}:${pos.character + 1}: NonNullExpression`);
      } else if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
        const inner = unwrapParens(node.expression);
        if (
          (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) &&
          inner.type.kind === ts.SyntaxKind.UnknownKeyword
        ) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          violations.push(`${file}:${pos.line + 1}:${pos.character + 1}: DoubleCast(as unknown as)`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}
if (violations.length > 0) {
  console.error(violations.join("\n"));
  process.exit(1);
}
' "$ts_lib"
else
  command -v rg >/dev/null 2>&1 || {
    echo "neither typescript.js nor rg is available for refused-construct scan" >&2
    exit 1
  }
  scan_dirs=()
  for dir in src tests types; do
    if [[ -d "$dir" ]]; then
      scan_dirs+=("$dir")
    fi
  done
  if ((${#scan_dirs[@]} == 0)); then
    echo "no scan directories found among src, tests, types" >&2
    exit 1
  fi
  rg_status=0
  rg -n -g '*.ts' ':\s*any\b|\bas\s+any\b|<any>|as\s+unknown\s+as|[A-Za-z0-9_$)\]]!([^=]|$)' "${scan_dirs[@]}" || rg_status=$?
  if ((rg_status == 0)); then
    echo "refused TypeScript constructs found" >&2
    exit 1
  fi
  if ((rg_status >= 2)); then
    echo "rg refused-construct scan failed with exit code $rg_status" >&2
    exit "$rg_status"
  fi
fi

echo "[8/8] Sloplint check"
if command -v sloplint >/dev/null 2>&1; then
  if ! sloplint check --format json src tests >"$scratch/sloplint.json"; then
    cat -- "$scratch/sloplint.json" >&2 || true
    exit 1
  fi
  node -e '
const fs = require("node:fs");
const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!Array.isArray(report.findings) || report.findings.length > 0) {
  console.error("sloplint findings:", JSON.stringify(report.findings, null, 2));
  process.exit(1);
}
const files = report.summary?.files;
const skipped = report.summary?.skipped;
if (typeof files !== "number" || files <= 0 || skipped !== 0) {
  console.error("unexpected sloplint summary:", JSON.stringify(report.summary));
  process.exit(1);
}
' "$scratch/sloplint.json"
elif [[ "${ALLOW_MISSING_SLOPLINT:-0}" == "1" ]]; then
  echo "warning: skipping sloplint check (ALLOW_MISSING_SLOPLINT=1)" >&2
else
  echo "missing required tool on PATH: sloplint (set ALLOW_MISSING_SLOPLINT=1 to skip)" >&2
  exit 1
fi

echo "verify ok"
