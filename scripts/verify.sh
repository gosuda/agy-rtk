#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"

bun_cache=${BUN_INSTALL_CACHE_DIR:-${BUN_INSTALL:-$HOME/.bun}/install/cache}
scratch=$(mktemp -d)
cleanup() {
  rm -rf "$scratch"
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
for tool in bun node agy; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "missing required tool on PATH: $tool" >&2
    exit 1
  }
done
printf 'bun: %s\nnode: %s\nagy: %s\n' "$(bun --version)" "$(node --version)" "$(agy --version)"

shopt -s nullglob
ts_lib=$(
  pick_first_file "$bun_cache"/typescript@6.*/lib/typescript.js \
    || pick_first_file "$bun_cache"/typescript@5.*/lib/typescript.js \
    || true
)
shopt -u nullglob

echo "[2/8] Verify ESM bundles match src"
./scripts/build.sh "$scratch/dist"
if [[ -L dist || ! -d dist ]]; then
  echo "missing or symlinked committed dist directory (run ./scripts/build.sh)" >&2
  exit 1
fi
shopt -s nullglob dotglob
for existing in dist/*; do
  base=$(basename "$existing")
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
  if ! cmp -s "$bundle" "$fresh"; then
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
    const staticRe = /(?:^|\n)\s*import\s+(?:[^;"'\'']*?\bfrom\s+)?["'\'']([^"'\'']+)["'\'']/g;
    for (const m of text.matchAll(staticRe)) {
      specs.push(m[1]);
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
if ! HOME="$scratch" agy plugin validate --strict --json "$root" >"$scratch/validate.json"; then
  cat "$scratch/validate.json" >&2 || true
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

echo "[4/8] No-rules and drift check"
for forbidden in rules AGENTS.md GEMINI.md CLAUDE.md mcp.json .mcp.json mcp_config.json agents; do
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
const hooksDoc = JSON.parse(fs.readFileSync("hooks.json", "utf8"));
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
    if (clean.startsWith("./") || clean.startsWith("../")) {
      const target = path.resolve(clean);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        console.error(`hooks.json command path missing on disk: ${clean}`);
        process.exit(1);
      }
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
if [[ "$tsc_bin" == *.js ]]; then
  node "$tsc_bin" -p tsconfig.json --noEmit
elif [[ "$(basename "$(dirname "$tsc_bin")")" == "lib" ]]; then
  "$tsc_bin" -p tsconfig.json --noEmit
elif [[ -f "$(dirname "$tsc_bin")/../lib/tsc.js" ]] && head -c 2 "$tsc_bin" | grep -q '^#!'; then
  node "$(dirname "$tsc_bin")/../lib/tsc.js" -p tsconfig.json --noEmit
else
  "$tsc_bin" -p tsconfig.json --noEmit
fi

echo "[6/8] Behavioral and e2e test suite"
HOME="$scratch" AGY_RTK_DATA_DIR="$scratch/data" bun test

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
    cat "$scratch/sloplint.json" >&2 || true
    exit 1
  fi
  node -e '
const fs = require("node:fs");
const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if (!Array.isArray(report.findings) || report.findings.length > 0) {
  console.error("sloplint findings:", JSON.stringify(report.findings, null, 2));
  process.exit(1);
}
' "$scratch/sloplint.json"
fi

echo "verify ok"
