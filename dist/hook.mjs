// src/hook.ts
import { realpathSync as realpathSync2 } from "node:fs";
import * as path4 from "node:path";
import { fileURLToPath } from "node:url";

// src/config.ts
import { statSync } from "node:fs";
import { readFile as readFile2 } from "node:fs/promises";
import * as path2 from "node:path";

// src/shared.ts
import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
var PLUGIN_NAME = "agy-rtk";
var SURFACE_DIRS = ["antigravity-cli", "antigravity", "antigravity-ide"];
function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function getErrorCode(err) {
  if (typeof err !== "object" || err === null || !("code" in err)) {
    return;
  }
  return typeof err.code === "string" ? err.code : undefined;
}
function formatErrorMessage(err) {
  return Error.isError(err) ? err.message : String(err);
}
function getEnvValue(env, name, platform = process.platform) {
  const direct = env[name];
  if (direct !== undefined || platform !== "win32") {
    return direct;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) {
      return env[key];
    }
  }
  return;
}
function isNulFreeAbsolutePath(value, platform = process.platform) {
  if (value === "" || value.includes("\x00")) {
    return false;
  }
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  return pathMod.isAbsolute(value);
}
function resolveValidatedEnvDir(env, name, platform = process.platform) {
  const raw = getEnvValue(env, name, platform);
  if (raw === undefined) {
    return;
  }
  const trimmed = raw.trim();
  return isNulFreeAbsolutePath(trimmed, platform) ? trimmed : undefined;
}
function resolveHomeDir(env, platform = process.platform) {
  const home = resolveValidatedEnvDir(env, "HOME", platform);
  if (home !== undefined) {
    return home;
  }
  const userProfile = resolveValidatedEnvDir(env, "USERPROFILE", platform);
  return userProfile ?? homedir();
}
function isValidRtkBasename(filePath, platform = process.platform) {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const base = pathMod.basename(filePath);
  if (platform === "win32") {
    const lower = base.toLowerCase();
    return lower === "rtk.exe" || lower === "rtk.com";
  }
  return base === "rtk";
}
async function unlinkIgnoringMissing(filePath) {
  try {
    await unlink(filePath);
  } catch (err) {
    if (getErrorCode(err) !== "ENOENT") {
      throw err;
    }
  }
}
async function atomicWriteJson(filePath, value) {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) {
    throw new TypeError("Value is not JSON-serializable");
  }
  await mkdir(path.dirname(filePath), { recursive: true, mode: 448 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmpPath, `${serialized}
`, { encoding: "utf8", mode: 384, flag: "wx" });
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlinkIgnoringMissing(tmpPath).catch(() => {
      return;
    });
    throw err;
  }
}

// src/config.ts
var CONFIG_KEYS = Object.freeze([
  "rewrite_enabled",
  "session_health",
  "session_awareness",
  "awareness_level",
  "off_path_shim",
  "rtk_bin",
  "hook_timeout_ms"
]);
var DEFAULT_CONFIG = Object.freeze({
  rewrite_enabled: true,
  session_health: true,
  session_awareness: true,
  awareness_level: "default",
  off_path_shim: true,
  rtk_bin: "",
  hook_timeout_ms: 2500
});
var CONFIG_KEY_SET = new Set(CONFIG_KEYS);
var BOOLEAN_KEY_SET = new Set([
  "rewrite_enabled",
  "session_health",
  "session_awareness",
  "off_path_shim"
]);
var MIN_HOOK_TIMEOUT_MS = 200;
var MAX_HOOK_TIMEOUT_MS = 9000;
var BIN_CACHE_VERSION = 2;
var MAX_BIN_CACHE_ENTRIES = 8;
var RTK_BIN_ERROR = "invalid value for rtk_bin: expected empty string or absolute path to an executable named rtk";
function isConfigKey(key) {
  return CONFIG_KEY_SET.has(key);
}
function isBooleanConfigKey(key) {
  return BOOLEAN_KEY_SET.has(key);
}
function isAwarenessLevel(value) {
  return value === "default" || value === "high" || value === "full";
}
function isValidRtkBin(value, platform = process.platform) {
  if (typeof value !== "string" || value !== value.trim()) {
    return false;
  }
  if (value === "") {
    return true;
  }
  return isNulFreeAbsolutePath(value, platform) && isValidRtkBasename(value, platform);
}
function isValidHookTimeout(value) {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_HOOK_TIMEOUT_MS && value <= MAX_HOOK_TIMEOUT_MS;
}
function assignConfigValue(target, key, value, platform = process.platform) {
  if (isBooleanConfigKey(key)) {
    if (typeof value !== "boolean") {
      return `invalid value for ${key}: expected boolean`;
    }
    target[key] = value;
    return;
  }
  if (key === "awareness_level") {
    if (!isAwarenessLevel(value)) {
      return "invalid value for awareness_level: expected default, high, or full";
    }
    target.awareness_level = value;
    return;
  }
  if (key === "rtk_bin") {
    if (!isValidRtkBin(value, platform)) {
      return RTK_BIN_ERROR;
    }
    target.rtk_bin = value;
    return;
  }
  if (!isValidHookTimeout(value)) {
    return `invalid value for hook_timeout_ms: expected integer in ${MIN_HOOK_TIMEOUT_MS}..${MAX_HOOK_TIMEOUT_MS}`;
  }
  target.hook_timeout_ms = value;
  return;
}
function parseConfig(raw, platform = process.platform) {
  if (raw === undefined) {
    return { config: { ...DEFAULT_CONFIG }, issues: [] };
  }
  if (!isPlainObject(raw)) {
    return { config: { ...DEFAULT_CONFIG }, issues: ["config root must be a JSON object"] };
  }
  const config = { ...DEFAULT_CONFIG };
  const issues = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!isConfigKey(key)) {
      issues.push(`unknown config key: ${key}`);
      continue;
    }
    const issue = assignConfigValue(config, key, value, platform);
    if (issue !== undefined) {
      issues.push(issue);
    }
  }
  return { config, issues };
}
function readConfigMtime(dir) {
  try {
    const st = statSync(path2.join(dir, "config.json"));
    return st.isFile() ? st.mtimeMs : undefined;
  } catch {
    return;
  }
}
function resolveDataDir(env = process.env, platform = process.platform) {
  const explicitDir = resolveValidatedEnvDir(env, "AGY_RTK_DATA_DIR", platform);
  if (explicitDir !== undefined) {
    return explicitDir;
  }
  const pluginData = resolveValidatedEnvDir(env, "PLUGIN_DATA", platform);
  if (pluginData !== undefined) {
    return pluginData;
  }
  const home = resolveHomeDir(env, platform);
  const candidates = SURFACE_DIRS.map((surface) => path2.join(home, ".gemini", surface, "plugin_data", PLUGIN_NAME));
  let bestDir;
  let bestMtime = Number.NEGATIVE_INFINITY;
  for (const dir of candidates) {
    const mtime = readConfigMtime(dir);
    if (mtime !== undefined && mtime > bestMtime) {
      bestMtime = mtime;
      bestDir = dir;
    }
  }
  return bestDir ?? path2.join(home, ".gemini", SURFACE_DIRS[0], "plugin_data", PLUGIN_NAME);
}
async function loadConfig(dataDir, platform = process.platform) {
  const configPath = path2.join(dataDir, "config.json");
  let rawText;
  try {
    rawText = await readFile2(configPath, "utf8");
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return { config: { ...DEFAULT_CONFIG }, issues: [] };
    }
    return {
      config: { ...DEFAULT_CONFIG },
      issues: [`failed to read config.json: ${formatErrorMessage(err)}`]
    };
  }
  try {
    return parseConfig(JSON.parse(rawText), platform);
  } catch (err) {
    return {
      config: { ...DEFAULT_CONFIG },
      issues: [`failed to parse config.json: ${formatErrorMessage(err)}`]
    };
  }
}
function parseBinFlags(raw) {
  const isRtkTokenKiller = raw["isRtkTokenKiller"];
  const hasAntigravityHook = raw["hasAntigravityHook"];
  const hasRewrite = raw["hasRewrite"];
  const hasLlmProxy = raw["hasLlmProxy"];
  if (typeof isRtkTokenKiller !== "boolean" || typeof hasAntigravityHook !== "boolean" || typeof hasRewrite !== "boolean" || typeof hasLlmProxy !== "boolean") {
    return null;
  }
  return { isRtkTokenKiller, hasAntigravityHook, hasRewrite, hasLlmProxy };
}
function parseBinMeta(raw) {
  const bin = raw["bin"];
  const version = raw["version"];
  const mtimeMs = raw["mtimeMs"];
  const size = raw["size"];
  if (typeof bin !== "string" || typeof version !== "string") {
    return null;
  }
  if (typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs)) {
    return null;
  }
  if (typeof size !== "number" || !Number.isInteger(size) || size < 0) {
    return null;
  }
  return { bin, version, mtimeMs, size };
}
function parseBinCapabilities(raw) {
  if (!isPlainObject(raw)) {
    return null;
  }
  const meta = parseBinMeta(raw);
  const flags = parseBinFlags(raw);
  if (meta === null || flags === null) {
    return null;
  }
  return { ...meta, ...flags };
}
function parseBinCacheEntries(raw) {
  if (!isPlainObject(raw) || raw["version"] !== BIN_CACHE_VERSION) {
    return [];
  }
  const list = raw["entries"];
  if (!Array.isArray(list)) {
    return [];
  }
  const parsed = [];
  for (const item of list) {
    const caps = parseBinCapabilities(item);
    if (caps !== null) {
      parsed.push(caps);
    }
  }
  return parsed;
}
async function readBinCacheEntries(dataDir) {
  try {
    const rawText = await readFile2(path2.join(dataDir, "bin-cache.json"), "utf8");
    return parseBinCacheEntries(JSON.parse(rawText));
  } catch {
    return [];
  }
}
async function readBinCache(dataDir, bin, statInfo) {
  const entries = await readBinCacheEntries(dataDir);
  for (const caps of entries) {
    if (caps.bin === bin && caps.mtimeMs === statInfo.mtimeMs && caps.size === statInfo.size) {
      return caps;
    }
  }
  return null;
}
async function writeBinCache(dataDir, caps) {
  try {
    const existing = await readBinCacheEntries(dataDir);
    const nextEntries = [caps, ...existing.filter((entry) => entry.bin !== caps.bin)].slice(0, MAX_BIN_CACHE_ENTRIES);
    await atomicWriteJson(path2.join(dataDir, "bin-cache.json"), {
      version: BIN_CACHE_VERSION,
      entries: nextEntries
    });
  } catch {
    return;
  }
}

// src/rtk.ts
import { execFile, spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync as statSync2 } from "node:fs";
import { stat } from "node:fs/promises";
import { homedir as homedir2 } from "node:os";
import * as path3 from "node:path";
var DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;
var PROBE_TIMEOUT_CAP_MS = 3000;
var PROXY_HEALTH_TIMEOUT_MS = 150;
var PROXY_POLL_INTERVAL_MS = 50;
var PROXY_START_WAIT_MS = 700;
var WIN_DEFAULT_PATHEXT = ".EXE;.CMD;.BAT;.COM";
var REWRITE_ALLOW_REASON = "Rewritten by agy-rtk for token optimization.";
var DEFAULT_DENY_REASON = "Blocked by RTK permission rule";
var POSIX_SYSTEM_BIN_DIRS = [
  "/home/linuxbrew/.linuxbrew/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin"
];
var LOOPBACK_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "[::1]",
  "::1"
]);
function isPlainObject2(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function formatErrorMessage2(err) {
  return err instanceof Error ? err.message : String(err);
}
function getEnvValue2(env, name, platform) {
  const direct = env[name];
  if (direct !== undefined || platform !== "win32") {
    return direct;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) {
      return env[key];
    }
  }
  return;
}
function getExtensions(env, platform) {
  if (platform !== "win32") {
    return [""];
  }
  const raw = getEnvValue2(env, "PATHEXT", platform);
  const text = raw !== undefined && raw.trim() !== "" ? raw : WIN_DEFAULT_PATHEXT;
  const rawList = text.split(";").map((ext) => ext.trim()).filter((ext) => ext !== "");
  const baseList = rawList.length > 0 ? rawList : [".EXE", ".CMD", ".BAT", ".COM"];
  const expanded = [];
  for (const ext of baseList) {
    if (!expanded.includes(ext)) {
      expanded.push(ext);
    }
    const lower = ext.toLowerCase();
    if (!expanded.includes(lower)) {
      expanded.push(lower);
    }
  }
  return expanded;
}
function getPathEntries(env, platform) {
  const raw = getEnvValue2(env, "PATH", platform);
  if (raw === undefined || raw.trim() === "") {
    return [];
  }
  const delim = platform === "win32" ? ";" : ":";
  return raw.split(delim).map((entry) => entry.trim()).filter((entry) => entry !== "");
}
function isExecutableFile(filePath, platform) {
  try {
    if (!statSync2(filePath).isFile()) {
      return false;
    }
    if (platform !== "win32") {
      accessSync(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}
function findExecutableInDir(dir, extensions, platform) {
  for (const ext of extensions) {
    const candidate = path3.join(dir, `rtk${ext}`);
    if (isExecutableFile(candidate, platform)) {
      return candidate;
    }
  }
  return null;
}
function normalizeFilePathForCompare(filePath, platform) {
  const trimmed = filePath.trim();
  if (platform === "win32") {
    return path3.win32.normalize(trimmed).toLowerCase();
  }
  return path3.posix.normalize(trimmed);
}
function isSameBinaryPath(a, b, platform) {
  if (normalizeFilePathForCompare(a, platform) === normalizeFilePathForCompare(b, platform)) {
    return true;
  }
  try {
    return normalizeFilePathForCompare(realpathSync(a), platform) === normalizeFilePathForCompare(realpathSync(b), platform);
  } catch {
    return false;
  }
}
function isValidOverrideCandidate(candidate, extensions, platform) {
  const pathMod = platform === "win32" ? path3.win32 : path3.posix;
  if (!pathMod.isAbsolute(candidate)) {
    return false;
  }
  const base = pathMod.basename(candidate);
  const nameMatches = platform === "win32" ? extensions.some((ext) => base.toLowerCase() === `rtk${ext.toLowerCase()}`) : base === "rtk";
  return nameMatches && isExecutableFile(candidate, platform);
}
function resolveOverrideCandidate(env, config, extensions, firstPathMatch, platform) {
  const candidates = [
    { source: "RTK_BIN", value: getEnvValue2(env, "RTK_BIN", platform)?.trim() ?? "" },
    { source: "config.rtk_bin", value: config.rtk_bin.trim() }
  ];
  const rejections = [];
  for (const { source, value } of candidates) {
    if (value === "") {
      continue;
    }
    if (!isValidOverrideCandidate(value, extensions, platform)) {
      rejections.push(`${source}=${value} ignored (must be an absolute path to an executable file named rtk)`);
      continue;
    }
    const onPath = firstPathMatch !== null && isSameBinaryPath(firstPathMatch, value, platform);
    return {
      resolved: { bin: value, source, onPath },
      rejectedOverride: rejections.length > 0 ? rejections.join("; ") : null
    };
  }
  return {
    resolved: null,
    rejectedOverride: rejections.length > 0 ? rejections.join("; ") : null
  };
}
function findFirstPathBinary(pathEntries, extensions, platform) {
  for (const dir of pathEntries) {
    const match = findExecutableInDir(dir, extensions, platform);
    if (match !== null) {
      return match;
    }
  }
  return null;
}
function collectFallbackDirs(env, platform) {
  const home = env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || homedir2();
  const dirs = [path3.join(home, ".cargo", "bin"), path3.join(home, ".local", "bin")];
  if (platform !== "win32") {
    dirs.push(...POSIX_SYSTEM_BIN_DIRS);
    return dirs;
  }
  const localApp = getEnvValue2(env, "LOCALAPPDATA", platform)?.trim() ?? "";
  if (localApp !== "") {
    dirs.push(path3.join(localApp, "cargo", "bin"));
  }
  for (const varName of ["ProgramFiles", "ProgramFiles(x86)"]) {
    const val = getEnvValue2(env, varName, platform)?.trim() ?? "";
    if (val !== "") {
      dirs.push(path3.join(val, "rtk"));
    }
  }
  return dirs;
}
function resolveRtkBinary(env, config, platform = process.platform) {
  const extensions = getExtensions(env, platform);
  const pathEntries = getPathEntries(env, platform);
  const firstPathMatch = findFirstPathBinary(pathEntries, extensions, platform);
  const override = resolveOverrideCandidate(env, config, extensions, firstPathMatch, platform);
  if (override.resolved !== null) {
    return override;
  }
  if (firstPathMatch !== null) {
    return {
      resolved: { bin: firstPathMatch, source: "PATH", onPath: true },
      rejectedOverride: override.rejectedOverride
    };
  }
  for (const dir of collectFallbackDirs(env, platform)) {
    const match = findExecutableInDir(dir, extensions, platform);
    if (match !== null) {
      return {
        resolved: { bin: match, source: "fallback", onPath: false },
        rejectedOverride: override.rejectedOverride
      };
    }
  }
  return { resolved: null, rejectedOverride: override.rejectedOverride };
}
function classifyExecOutcome(err, timeoutMs, stdout, stderr) {
  if (err === null) {
    return { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout, stderr };
  }
  const timedOut = err.killed === true && timeoutMs !== undefined && timeoutMs > 0 && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
  if (timedOut) {
    return {
      exitCode: null,
      signal: err.signal ?? null,
      timedOut: true,
      spawnError: null,
      stdout,
      stderr
    };
  }
  if (typeof err.code === "number") {
    return {
      exitCode: err.code,
      signal: err.signal ?? null,
      timedOut: false,
      spawnError: null,
      stdout,
      stderr
    };
  }
  if (err.signal) {
    return { exitCode: null, signal: err.signal, timedOut: false, spawnError: null, stdout, stderr };
  }
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    spawnError: err.message || String(err.code ?? "spawn failed"),
    stdout,
    stderr
  };
}
function execSubprocess(bin, args, options = {}) {
  return new Promise((resolve) => {
    const execOpts = {
      encoding: "utf8",
      maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
      windowsHide: true,
      ...options.cwd !== undefined ? { cwd: options.cwd } : {},
      ...options.env !== undefined ? { env: options.env } : {},
      ...options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}
    };
    try {
      const child = execFile(bin, args, execOpts, (err, stdout, stderr) => {
        resolve(classifyExecOutcome(err, options.timeoutMs, stdout, stderr));
      });
      if (child.stdin !== null) {
        child.stdin.on?.("error", () => {
          return;
        });
        if (options.stdinText !== undefined) {
          child.stdin.write(options.stdinText);
        }
        child.stdin.end?.();
      }
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: formatErrorMessage2(err),
        stdout: "",
        stderr: ""
      });
    }
  });
}
function isProbeTransientFailure(res) {
  return res.timedOut || res.spawnError !== null || res.signal !== null;
}
async function probeTokenKillerFlags(bin, timeoutMs) {
  const [agyRes, rewriteRes, proxyRes] = await Promise.all([
    execSubprocess(bin, ["hook", "antigravity", "--help"], { timeoutMs }),
    execSubprocess(bin, ["rewrite", "--help"], { timeoutMs }),
    execSubprocess(bin, ["llm-proxy", "--help"], { timeoutMs })
  ]);
  if ([agyRes, rewriteRes, proxyRes].some(isProbeTransientFailure)) {
    return null;
  }
  return {
    hasAntigravityHook: agyRes.exitCode === 0,
    hasRewrite: rewriteRes.exitCode === 0,
    hasLlmProxy: proxyRes.exitCode === 0
  };
}
async function ensureRtkCapabilities(dataDir, bin, timeoutMs) {
  let mtimeMs;
  let size;
  try {
    const st = await stat(bin);
    if (!st.isFile()) {
      return null;
    }
    mtimeMs = st.mtimeMs;
    size = st.size;
  } catch {
    return null;
  }
  const cached = await readBinCache(dataDir, bin, { mtimeMs, size });
  if (cached !== null) {
    return cached;
  }
  const probeTimeout = Math.min(timeoutMs, PROBE_TIMEOUT_CAP_MS);
  const verRes = await execSubprocess(bin, ["--version"], { timeoutMs: probeTimeout });
  if (isProbeTransientFailure(verRes)) {
    return null;
  }
  const version = verRes.stdout.trim().replace(/^rtk\s+/i, "") || "unknown";
  const gainRes = await execSubprocess(bin, ["gain", "--help"], { timeoutMs: probeTimeout });
  if (isProbeTransientFailure(gainRes)) {
    return null;
  }
  const isRtkTokenKiller = gainRes.exitCode === 0;
  const flags = isRtkTokenKiller ? await probeTokenKillerFlags(bin, probeTimeout) : { hasAntigravityHook: false, hasRewrite: false, hasLlmProxy: false };
  if (flags === null) {
    return null;
  }
  const caps = {
    bin,
    mtimeMs,
    size,
    version,
    isRtkTokenKiller,
    hasAntigravityHook: flags.hasAntigravityHook,
    hasRewrite: flags.hasRewrite,
    hasLlmProxy: flags.hasLlmProxy
  };
  await writeBinCache(dataDir, caps);
  return caps;
}
function posixSingleQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
function applyOffPathShim(rewritten, resolved, config, platform = process.platform) {
  if (resolved.onPath) {
    return { ok: true, command: rewritten };
  }
  if (platform === "win32" || !config.off_path_shim) {
    return { ok: false, reason: "off-path-unshimmed" };
  }
  const quotedDir = posixSingleQuote(path3.dirname(resolved.bin));
  return { ok: true, command: `export PATH=${quotedDir}"\${PATH:+:$PATH}"; ${rewritten}` };
}
function stripBom(text) {
  return text.replace(/^\uFEFF+/, "");
}
function isValidDirectory(dir) {
  if (dir === undefined || dir.trim() === "") {
    return false;
  }
  try {
    return statSync2(dir).isDirectory();
  } catch {
    return false;
  }
}
function makeAllowResponse(rewritten, params) {
  const shimmed = applyOffPathShim(rewritten, params.resolved, params.config, params.platform);
  if (!shimmed.ok) {
    return {};
  }
  return {
    decision: "allow",
    reason: REWRITE_ALLOW_REASON,
    overwrite: { CommandLine: shimmed.command }
  };
}
function parseJsonObject(raw) {
  const cleaned = stripBom(raw).trim();
  if (cleaned === "") {
    return null;
  }
  try {
    const parsed = JSON.parse(cleaned);
    return isPlainObject2(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
async function runAntigravityHook(params, validCwd) {
  const res = await execSubprocess(params.resolved.bin, ["hook", "antigravity"], {
    stdinText: params.rawPayload,
    timeoutMs: params.config.hook_timeout_ms,
    cwd: validCwd,
    env: params.env
  });
  if (res.timedOut || res.spawnError !== null || res.exitCode !== 0) {
    return {};
  }
  const parsed = parseJsonObject(res.stdout);
  if (parsed === null) {
    return {};
  }
  if (parsed["decision"] === "deny") {
    const rawReason = parsed["reason"];
    const reason = typeof rawReason === "string" && rawReason.trim() !== "" ? rawReason.trim() : DEFAULT_DENY_REASON;
    return { decision: "deny", reason };
  }
  const overwrite = parsed["overwrite"];
  if (!isPlainObject2(overwrite) || typeof overwrite["CommandLine"] !== "string") {
    return {};
  }
  const rewritten = overwrite["CommandLine"].trim();
  if (rewritten === "" || rewritten === params.commandLine) {
    return {};
  }
  return makeAllowResponse(rewritten, params);
}
async function runFallbackRewrite(params, validCwd) {
  if (params.commandLine.trimStart().startsWith("rtk ")) {
    return {};
  }
  const res = await execSubprocess(params.resolved.bin, ["rewrite", "--", params.commandLine], {
    timeoutMs: params.config.hook_timeout_ms,
    cwd: validCwd,
    env: params.env
  });
  if (res.timedOut || res.spawnError !== null) {
    return {};
  }
  if (res.exitCode === 2) {
    const msg = res.stdout.trim();
    return { decision: "deny", reason: msg !== "" ? msg : DEFAULT_DENY_REASON };
  }
  if (res.exitCode !== 0 && res.exitCode !== 3) {
    return {};
  }
  const rewritten = res.stdout.trim();
  if (rewritten === "" || rewritten === params.commandLine) {
    return {};
  }
  return makeAllowResponse(rewritten, params);
}
async function runPreToolRewrite(params) {
  if (!params.caps.isRtkTokenKiller) {
    return {};
  }
  const validCwd = isValidDirectory(params.cwd) ? params.cwd : undefined;
  if (params.caps.hasAntigravityHook) {
    return runAntigravityHook(params, validCwd);
  }
  if (params.caps.hasRewrite) {
    return runFallbackRewrite(params, validCwd);
  }
  return {};
}
function pickNonEmptyString(obj, keys) {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim() !== "") {
      return val;
    }
  }
  return;
}
function extractCwd(parsed, args) {
  const fromArgs = pickNonEmptyString(args, ["Cwd", "cwd"]);
  if (fromArgs !== undefined) {
    return fromArgs;
  }
  const fromRoot = pickNonEmptyString(parsed, ["cwd"]);
  if (fromRoot !== undefined) {
    return fromRoot;
  }
  const workspaces = parsed["workspacePaths"];
  if (Array.isArray(workspaces) && typeof workspaces[0] === "string" && workspaces[0].trim() !== "") {
    return workspaces[0];
  }
  return;
}
function extractToolArgs(toolCall) {
  if (isPlainObject2(toolCall["args"])) {
    return toolCall["args"];
  }
  return isPlainObject2(toolCall["arguments"]) ? toolCall["arguments"] : null;
}
function extractPreToolRequest(rawInput) {
  const parsed = parseJsonObject(rawInput);
  if (parsed === null) {
    return null;
  }
  const toolCall = parsed["toolCall"];
  if (!isPlainObject2(toolCall) || toolCall["name"] !== "run_command") {
    return null;
  }
  const rawArgs = extractToolArgs(toolCall);
  if (rawArgs === null) {
    return null;
  }
  const commandLine = pickNonEmptyString(rawArgs, ["CommandLine", "command", "cmd"]);
  if (commandLine === undefined) {
    return null;
  }
  return { commandLine, cwd: extractCwd(parsed, rawArgs) };
}
async function evaluatePreToolUse(rawInput, env = process.env, platform = process.platform) {
  try {
    if (env["RTK_DISABLED"] === "1") {
      return {};
    }
    const req = extractPreToolRequest(rawInput);
    if (req === null) {
      return {};
    }
    const dataDir = resolveDataDir(env);
    const { config } = await loadConfig(dataDir);
    if (!config.rewrite_enabled) {
      return {};
    }
    const { resolved } = resolveRtkBinary(env, config, platform);
    if (resolved === null) {
      return {};
    }
    const caps = await ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms);
    if (caps === null) {
      return {};
    }
    return await runPreToolRewrite({
      rawPayload: stripBom(rawInput),
      commandLine: req.commandLine,
      cwd: req.cwd,
      resolved,
      caps,
      config,
      env,
      platform
    });
  } catch {
    return {};
  }
}
function addHttpSchemeIfMissing(raw) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `http://${raw}`;
}
function parseLoopbackTarget(env) {
  const baseUrl = env["ANTHROPIC_BASE_URL"]?.trim() ?? "";
  const proxyBind = env["RTK_PROXY_BIND"]?.trim() ?? "";
  const raw = baseUrl !== "" ? baseUrl : proxyBind !== "" ? addHttpSchemeIfMissing(proxyBind) : "";
  if (raw === "") {
    return null;
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.port === "0") {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    return null;
  }
  const port = url.port !== "" ? url.port : "80";
  const bindHost = host === "::1" ? "[::1]" : url.hostname;
  return { origin: url.origin, bind: `${bindHost}:${port}` };
}
function hasRtkHeader(headers) {
  for (const name of ["x-rtk-proxy", "x-service", "server", "x-powered-by"]) {
    if ((headers.get(name) ?? "").toLowerCase().includes("rtk")) {
      return true;
    }
  }
  return false;
}
function isRtkProxyHealthResponse(res, body) {
  if (!res.ok) {
    return false;
  }
  const parsed = parseJsonObject(body);
  if (parsed !== null) {
    if (parsed["service"] === "rtk-proxy") {
      return true;
    }
    if (typeof parsed["service"] === "string" && parsed["service"] !== "") {
      return parsed["service"].toLowerCase().includes("rtk");
    }
    if (parsed["status"] === "ok") {
      return hasRtkHeader(res.headers) || Object.values(parsed).some((v) => typeof v === "string" && v.toLowerCase().includes("rtk"));
    }
    return false;
  }
  return body.toLowerCase().includes("rtk");
}
async function probeProxyHealth(origin) {
  try {
    const res = await fetch(`${origin}/health`, {
      signal: AbortSignal.timeout(PROXY_HEALTH_TIMEOUT_MS)
    });
    const body = await res.text();
    return isRtkProxyHealthResponse(res, body) ? "healthy" : "foreign_listener";
  } catch {
    return "unreachable";
  }
}
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
function spawnProxyProcess(bin, bind, env) {
  let spawnErr = null;
  let exitCode = null;
  try {
    const child = spawn(bin, ["llm-proxy", "start", "--bind", bind], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env
    });
    child.on("error", (err) => {
      spawnErr = formatErrorMessage2(err);
    });
    child.on("exit", (code) => {
      if (code !== null && code !== 0) {
        exitCode = code;
      }
    });
    child.unref();
    return {
      ok: true,
      tracker: {
        spawnError: () => spawnErr,
        earlyExitCode: () => exitCode
      }
    };
  } catch (err) {
    return { ok: false, error: formatErrorMessage2(err) };
  }
}
async function spawnAndPollProxy(bin, target, env) {
  const started = spawnProxyProcess(bin, target.bind, env);
  if (!started.ok) {
    return { kind: "start_failed", url: target.origin, error: started.error };
  }
  const deadline = Date.now() + PROXY_START_WAIT_MS;
  while (true) {
    const spawnErr = started.tracker.spawnError();
    if (spawnErr !== null) {
      return { kind: "start_failed", url: target.origin, error: spawnErr };
    }
    const probe = await probeProxyHealth(target.origin);
    if (probe === "healthy") {
      return { kind: "started", url: target.origin };
    }
    if (probe === "foreign_listener") {
      return { kind: "foreign_listener", url: target.origin };
    }
    const code = started.tracker.earlyExitCode();
    if (code !== null) {
      return {
        kind: "start_failed",
        url: target.origin,
        error: `rtk llm-proxy start exited with code ${code}`
      };
    }
    if (Date.now() >= deadline) {
      return { kind: "starting", url: target.origin };
    }
    await sleep(PROXY_POLL_INTERVAL_MS);
  }
}
async function checkLoopbackProxy(env, resolved, caps, options) {
  const target = parseLoopbackTarget(env);
  if (target === null) {
    return { kind: "unconfigured" };
  }
  const initial = await probeProxyHealth(target.origin);
  if (initial === "healthy") {
    return { kind: "healthy", url: target.origin };
  }
  if (initial === "foreign_listener") {
    return { kind: "foreign_listener", url: target.origin };
  }
  if (options?.autoStart === false || resolved === null || caps?.hasLlmProxy !== true) {
    return { kind: "start_failed", url: target.origin, error: "not reachable" };
  }
  return spawnAndPollProxy(resolved.bin, target, env);
}

// src/hook.ts
var MAX_STDIN_BYTES = 1048576;
var DEFAULT_AWARENESS = "RTK condenses run_command outputs while keeping signals and exit codes intact. " + "When an output is truncated, RTK prints the full-log path or `rtk recall <hash>` to recover the raw text. " + "Use `rtk bypass <cmd>` or `RTK_DISABLED=1 <cmd>` whenever you need unfiltered output.";
var HIGH_AWARENESS = `${DEFAULT_AWARENESS} Batch related read-only inspections into one command when practical, ` + "and avoid re-running commands solely for verbose logs.";
var FULL_AWARENESS = `${HIGH_AWARENESS} Direct RTK analytical commands are available: ` + "`rtk err`, `rtk test`, `rtk summary`, `rtk smart`, `rtk json`, `rtk deps`, and `rtk diff`.";
function awarenessMessage(level) {
  switch (level) {
    case "default":
      return DEFAULT_AWARENESS;
    case "high":
      return HIGH_AWARENESS;
    case "full":
      return FULL_AWARENESS;
  }
}
var handlePreToolUse = evaluatePreToolUse;
function userMarkdownStep(markdown) {
  return {
    systemMessage: {
      systemMessage: "",
      metadata: { user_markdown: markdown }
    }
  };
}
function isExecutableOnPlatform(resolved, config, platform) {
  return resolved.onPath || platform !== "win32" && config.off_path_shim;
}
function canExecuteRewrite(resolved, caps, config, platform) {
  if (resolved === null || caps === null || !caps.isRtkTokenKiller) {
    return false;
  }
  return (caps.hasAntigravityHook || caps.hasRewrite) && isExecutableOnPlatform(resolved, config, platform);
}
function diagnoseBinaryIssue(resolved, caps, rejectedOverride, config, platform) {
  const prefix = rejectedOverride !== null ? `${rejectedOverride}. ` : "";
  if (resolved === null) {
    return `agy-rtk: ${prefix}no executable \`rtk\` binary found on PATH or standard install directories. ` + "Install RTK Token Killer or configure `rtk_bin`.";
  }
  if (caps === null) {
    return `agy-rtk: ${prefix}failed to probe \`rtk\` at \`${resolved.bin}\`.`;
  }
  if (!caps.isRtkTokenKiller) {
    return `agy-rtk: ${prefix}\`${resolved.bin}\` is not Rust Token Killer (\`rtk gain --help\` failed). ` + "Configure `rtk_bin` or place RTK Token Killer earlier on PATH.";
  }
  if (!caps.hasAntigravityHook && !caps.hasRewrite) {
    return `agy-rtk: ${prefix}\`${resolved.bin}\` (${caps.version}) lacks \`hook antigravity\` and \`rewrite\`. ` + "Upgrade `rtk` to enable command rewriting.";
  }
  if (!isExecutableOnPlatform(resolved, config, platform)) {
    return `agy-rtk: ${prefix}\`${resolved.bin}\` is not resolved first on PATH and off-PATH shimming is disabled or unsupported on ${platform}. ` + "Place its directory first on PATH or enable `off_path_shim` on POSIX.";
  }
  return rejectedOverride !== null ? `agy-rtk: ${rejectedOverride}; using \`${resolved.bin}\`.` : null;
}
function formatProxyNotice(proxy) {
  switch (proxy.kind) {
    case "unconfigured":
    case "healthy":
      return null;
    case "started":
      return `agy-rtk: started \`rtk-proxy\` at ${proxy.url}.`;
    case "starting":
      return `agy-rtk: launched \`rtk-proxy\` at ${proxy.url} (still starting; check \`rtk llm-proxy status\`).`;
    case "foreign_listener":
      return `agy-rtk: ${proxy.url} is occupied by a non-RTK listener; ` + "requests may fail or reach another service until the port is freed or `ANTHROPIC_BASE_URL` is updated.";
    case "start_failed":
      return `agy-rtk: \`rtk-proxy\` at ${proxy.url} is unreachable (${proxy.error}); run \`rtk llm-proxy start\`.`;
  }
}
async function handleSessionStart(_rawInput, env = process.env, platform = process.platform) {
  try {
    const dataDir = resolveDataDir(env);
    const { config } = await loadConfig(dataDir);
    const wantsAwareness = config.session_awareness && config.rewrite_enabled && env["RTK_DISABLED"] !== "1";
    if (!config.session_health && !wantsAwareness) {
      return {};
    }
    const { resolved, rejectedOverride } = resolveRtkBinary(env, config, platform);
    const caps = resolved !== null ? await ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms) : null;
    const steps = [];
    if (config.session_health) {
      const binIssue = diagnoseBinaryIssue(resolved, caps, rejectedOverride, config, platform);
      if (binIssue !== null) {
        steps.push(userMarkdownStep(binIssue));
      }
      const proxyNotice = formatProxyNotice(await checkLoopbackProxy(env, resolved, caps));
      if (proxyNotice !== null) {
        steps.push(userMarkdownStep(proxyNotice));
      }
    }
    if (wantsAwareness && canExecuteRewrite(resolved, caps, config, platform)) {
      steps.push({
        systemMessage: { systemMessage: awarenessMessage(config.awareness_level) }
      });
    }
    return steps.length === 0 ? {} : { injectSteps: steps };
  } catch {
    return {};
  }
}
function appendCappedChunk(chunks, total, maxBytes, chunk) {
  const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
  const remaining = maxBytes - total;
  if (remaining <= 0) {
    return total;
  }
  const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
  chunks.push(slice);
  return total + slice.byteLength;
}
function readStdinCapped(maxBytes = MAX_STDIN_BYTES) {
  if (process.stdin.isTTY) {
    return Promise.resolve("");
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const settle = (err) => {
      if (total < 0) {
        return;
      }
      total = -1;
      if (err !== undefined) {
        reject(err);
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    };
    process.stdin.on("data", (chunk) => {
      if (total < 0) {
        return;
      }
      total = appendCappedChunk(chunks, total, maxBytes, chunk);
      if (total >= maxBytes) {
        settle();
      }
    });
    process.stdin.on("end", () => settle());
    process.stdin.on("error", (err) => settle(err));
  });
}
function resolveEventName(argvEvent, rawInput) {
  const trimmed = argvEvent?.trim() ?? "";
  if (trimmed !== "") {
    return trimmed;
  }
  const parsed = parseJsonObject(rawInput);
  if (parsed === null) {
    return "";
  }
  return pickNonEmptyString(parsed, ["hookEventName", "hook_event_name"]) ?? "";
}
function isMainModule() {
  const entry = process.argv[1];
  if (entry === undefined || entry === "") {
    return false;
  }
  try {
    return realpathSync2(fileURLToPath(import.meta.url)) === realpathSync2(path4.resolve(entry));
  } catch {
    return false;
  }
}
function writeJsonAndExit(payload) {
  process.stdout.on?.("error", () => {
    process.exit(0);
  });
  const line = `${JSON.stringify(payload)}
`;
  process.stdout.write(line, "utf8", () => {
    process.exit(0);
  });
}
async function main() {
  let output = {};
  try {
    const rawInput = await readStdinCapped(MAX_STDIN_BYTES);
    const event = resolveEventName(process.argv[2], rawInput);
    if (event === "SessionStart") {
      output = await handleSessionStart(rawInput);
    } else if (event === "PreToolUse") {
      output = await handlePreToolUse(rawInput);
    }
  } catch {
    output = {};
  }
  writeJsonAndExit(output);
}
if (isMainModule()) {
  main();
}
export {
  awarenessMessage,
  handlePreToolUse,
  handleSessionStart
};
