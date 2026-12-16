// src/cli.ts
import { spawn as spawn2 } from "node:child_process";

// src/config.ts
import { statSync } from "node:fs";
import { readFile as readFile2 } from "node:fs/promises";
import * as path2 from "node:path";

// src/shared.ts
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
var PLUGIN_NAME = "agy-rtk";
var PLUGIN_VERSION = "0.1.0";
var SURFACE_DIRS = ["antigravity-cli", "antigravity", "antigravity-ide"];
var HOOK_BUDGET_MS = 8500;
var LOCK_STALE_MS = 1e4;
var LOCK_TIMEOUT_MS = 2000;
var LOCK_BACKOFF_MIN_MS = 15;
var LOCK_BACKOFF_MAX_MS = 35;
var ANSI_ESCAPE_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
var WHITESPACE_CONTROL_RE = /[\r\n\t]+/g;
var CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/g;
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
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
function remainingBudgetMs(capMs, deadlineMs) {
  if (deadlineMs === undefined) {
    return capMs;
  }
  return Math.min(capMs, Math.floor(deadlineMs - performance.now()));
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
function stripBom(text) {
  return text.replace(/^\uFEFF+/, "");
}
function parseJsonObject(raw) {
  const cleaned = stripBom(raw).trim();
  if (cleaned === "") {
    return null;
  }
  try {
    const parsed = JSON.parse(cleaned);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
function isMainModule(metaUrl) {
  const entry = process.argv[1];
  if (entry === undefined || entry === "") {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(path.resolve(entry));
  } catch {
    return false;
  }
}
function sanitizeTerminalText(text) {
  return text.replace(ANSI_ESCAPE_RE, "").replace(WHITESPACE_CONTROL_RE, " ").replace(CONTROL_CHAR_RE, "");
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
async function lstatOrNull(filePath) {
  try {
    return await lstat(filePath);
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return null;
    }
    throw err;
  }
}
async function tryAcquireLockOnce(lockPath, ownerToken) {
  try {
    const handle = await open(lockPath, "wx", 384);
    try {
      await handle.writeFile(ownerToken, "utf8");
      await handle.close();
      return true;
    } catch (err) {
      await handle.close().catch(() => {
        return;
      });
      await unlinkIgnoringMissing(lockPath).catch(() => {
        return;
      });
      throw err;
    }
  } catch (err) {
    if (getErrorCode(err) === "EEXIST") {
      return false;
    }
    throw err;
  }
}
function isLockStaleOrSymlink(st, staleMs) {
  return st.isSymbolicLink() || Date.now() - st.mtimeMs > staleMs;
}
async function acquireEvictLock(evictPath, staleMs) {
  try {
    const handle = await open(evictPath, "wx", 384);
    await handle.close().catch(() => {
      return;
    });
    return true;
  } catch (err) {
    if (getErrorCode(err) !== "EEXIST") {
      throw err;
    }
    const evictStat = await lstatOrNull(evictPath);
    if (evictStat !== null && isLockStaleOrSymlink(evictStat, staleMs)) {
      await unlinkIgnoringMissing(evictPath);
    }
    return false;
  }
}
async function unlinkIfStillEvictable(lockPath, expected, staleMs) {
  const current = await lstatOrNull(lockPath);
  if (current === null) {
    return true;
  }
  if (current.isSymbolicLink()) {
    await unlinkIgnoringMissing(lockPath);
    return true;
  }
  const sameFile = current.ino === expected.ino && current.mtimeMs === expected.mtimeMs;
  if (sameFile && Date.now() - current.mtimeMs > staleMs) {
    await unlinkIgnoringMissing(lockPath);
    return true;
  }
  return false;
}
async function tryEvictStaleLock(lockPath, expected, staleMs) {
  const evictPath = `${lockPath}.evict`;
  if (!await acquireEvictLock(evictPath, staleMs)) {
    return false;
  }
  try {
    return await unlinkIfStillEvictable(lockPath, expected, staleMs);
  } finally {
    await unlinkIgnoringMissing(evictPath).catch(() => {
      return;
    });
  }
}
async function backoffBeforeRetry(lockPath, deadline) {
  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    throw new Error(`Timed out acquiring lock: ${lockPath}`);
  }
  const jitter = LOCK_BACKOFF_MIN_MS + Math.floor(Math.random() * (LOCK_BACKOFF_MAX_MS - LOCK_BACKOFF_MIN_MS + 1));
  await sleep(Math.min(remaining, jitter));
}
async function waitOrEvictLock(lockPath, deadline, staleMs) {
  const st = await lstatOrNull(lockPath);
  if (st === null) {
    return;
  }
  if (isLockStaleOrSymlink(st, staleMs)) {
    if (await tryEvictStaleLock(lockPath, st, staleMs)) {
      return;
    }
  } else if (!st.isFile()) {
    throw new Error(`Lock path is not a regular file: ${lockPath}`);
  }
  await backoffBeforeRetry(lockPath, deadline);
}
async function releaseOwnedLock(lockPath, ownerToken) {
  const st = await lstatOrNull(lockPath);
  if (st === null || !st.isFile()) {
    return;
  }
  try {
    const content = await readFile(lockPath, "utf8");
    if (content === ownerToken) {
      await unlinkIgnoringMissing(lockPath);
    }
  } catch (err) {
    if (getErrorCode(err) !== "ENOENT") {
      throw err;
    }
  }
}
async function withFileLock(lockPath, work, options) {
  const timeoutMs = options?.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = options?.staleMs ?? LOCK_STALE_MS;
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 448 });
  const ownerToken = `${process.pid}:${randomBytes(8).toString("hex")}
`;
  const deadline = performance.now() + timeoutMs;
  while (!await tryAcquireLockOnce(lockPath, ownerToken)) {
    if (performance.now() >= deadline) {
      throw new Error(`Timed out acquiring lock: ${lockPath}`);
    }
    await waitOrEvictLock(lockPath, deadline, staleMs);
  }
  try {
    return await work();
  } finally {
    await releaseOwnedLock(lockPath, ownerToken);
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
async function readSanitizedRawConfig(configPath, platform = process.platform) {
  let rawText;
  try {
    rawText = await readFile2(configPath, "utf8");
  } catch (err) {
    if (getErrorCode(err) === "ENOENT") {
      return { ok: true, data: {} };
    }
    return { ok: false, error: `failed to read config.json: ${formatErrorMessage(err)}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, error: `failed to parse config.json: ${formatErrorMessage(err)}` };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "config root must be a JSON object" };
  }
  const clean = {};
  const scratch = { ...DEFAULT_CONFIG };
  for (const [key, value] of Object.entries(parsed)) {
    if (isConfigKey(key) && assignConfigValue(scratch, key, value, platform) === undefined) {
      clean[key] = scratch[key];
    }
  }
  return { ok: true, data: clean };
}
function coerceBooleanCli(key, rawValue) {
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === "true") {
    return { ok: true, value: true };
  }
  if (normalized === "false") {
    return { ok: true, value: false };
  }
  return { ok: false, error: `invalid value for ${key}: expected true or false` };
}
function coerceRtkBinCli(rawValue, platform = process.platform) {
  if (rawValue === "") {
    return { ok: true, value: "" };
  }
  const trimmed = rawValue.trim();
  if (trimmed !== "" && isValidRtkBin(trimmed, platform)) {
    return { ok: true, value: trimmed };
  }
  return { ok: false, error: RTK_BIN_ERROR };
}
function coerceTimeoutCli(rawValue) {
  const trimmed = rawValue.trim();
  const rangeMsg = `invalid value for hook_timeout_ms: expected integer in ${MIN_HOOK_TIMEOUT_MS}..${MAX_HOOK_TIMEOUT_MS}`;
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: rangeMsg };
  }
  const parsed = Number(trimmed);
  if (!isValidHookTimeout(parsed)) {
    return { ok: false, error: rangeMsg };
  }
  return { ok: true, value: parsed };
}
function coerceCliValue(key, rawValue, platform = process.platform) {
  if (isBooleanConfigKey(key)) {
    return coerceBooleanCli(key, rawValue);
  }
  if (key === "awareness_level") {
    const trimmed = rawValue.trim();
    if (!isAwarenessLevel(trimmed)) {
      return {
        ok: false,
        error: "invalid value for awareness_level: expected default, high, or full"
      };
    }
    return { ok: true, value: trimmed };
  }
  if (key === "rtk_bin") {
    return coerceRtkBinCli(rawValue, platform);
  }
  return coerceTimeoutCli(rawValue);
}
function validateSetRequest(key, rawValue, platform = process.platform) {
  if (key === undefined || !isConfigKey(key)) {
    return {
      ok: false,
      error: key === undefined ? "missing config key" : `unknown config key: ${key}`
    };
  }
  if (rawValue === undefined) {
    return { ok: false, error: `missing value for config key: ${key}` };
  }
  const coerced = coerceCliValue(key, rawValue, platform);
  return coerced.ok ? { ok: true, key, value: coerced.value } : coerced;
}
function formatAllConfigText(config, issues) {
  const lines = CONFIG_KEYS.map((k) => `${k} = ${JSON.stringify(config[k])}`);
  if (issues.length > 0) {
    lines.push("issues:");
    for (const issue of issues) {
      lines.push(`- ${issue}`);
    }
  }
  return lines.join(`
`);
}
async function executeConfigGet(dataDir, key, platform = process.platform) {
  const { config, issues } = await loadConfig(dataDir, platform);
  if (key === undefined) {
    return { ok: true, text: formatAllConfigText(config, issues), config };
  }
  if (!isConfigKey(key)) {
    return { ok: false, text: `unknown config key: ${key}`, config };
  }
  return { ok: true, text: `${key} = ${JSON.stringify(config[key])}`, config };
}
async function executeConfigSet(dataDir, key, rawValue, platform = process.platform) {
  const validated = validateSetRequest(key, rawValue, platform);
  if (!validated.ok) {
    const { config } = await loadConfig(dataDir, platform);
    return { ok: false, text: validated.error, config };
  }
  const configPath = path2.join(dataDir, "config.json");
  const lockPath = path2.join(dataDir, "config.json.lock");
  return withFileLock(lockPath, async () => {
    const existing = await readSanitizedRawConfig(configPath, platform);
    if (!existing.ok) {
      return { ok: false, text: existing.error, config: { ...DEFAULT_CONFIG } };
    }
    existing.data[validated.key] = validated.value;
    await atomicWriteJson(configPath, existing.data);
    const { config } = parseConfig(existing.data, platform);
    return {
      ok: true,
      text: `${validated.key} = ${JSON.stringify(config[validated.key])}`,
      config
    };
  });
}
async function executeConfigReset(dataDir, key, platform = process.platform) {
  if (key !== undefined && !isConfigKey(key)) {
    const { config } = await loadConfig(dataDir, platform);
    return { ok: false, text: `unknown config key: ${key}`, config };
  }
  const configPath = path2.join(dataDir, "config.json");
  const lockPath = path2.join(dataDir, "config.json.lock");
  return withFileLock(lockPath, async () => {
    if (key === undefined) {
      await atomicWriteJson(configPath, {});
      return { ok: true, text: "reset all config keys to defaults", config: { ...DEFAULT_CONFIG } };
    }
    const existing = await readSanitizedRawConfig(configPath, platform);
    if (!existing.ok) {
      return { ok: false, text: existing.error, config: { ...DEFAULT_CONFIG } };
    }
    delete existing.data[key];
    await atomicWriteJson(configPath, existing.data);
    const { config } = parseConfig(existing.data, platform);
    return { ok: true, text: `${key} = ${JSON.stringify(config[key])}`, config };
  });
}
async function executeConfigAction(dataDir, action, key, rawValue, platform = process.platform) {
  switch (action) {
    case "get":
      return executeConfigGet(dataDir, key, platform);
    case "set":
      return executeConfigSet(dataDir, key, rawValue, platform);
    case "reset":
      return executeConfigReset(dataDir, key, platform);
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

// src/discover.ts
import { constants as constants2 } from "node:fs";
import { open as open2, readdir, stat as stat2 } from "node:fs/promises";
import * as path5 from "node:path";

// src/rewrite.ts
import { statSync as statSync3 } from "node:fs";
import * as path4 from "node:path";

// src/rtk.ts
import { execFile } from "node:child_process";
import { accessSync, constants, realpathSync as realpathSync2, statSync as statSync2 } from "node:fs";
import { stat } from "node:fs/promises";
import * as path3 from "node:path";
var DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;
var PROBE_TIMEOUT_CAP_MS = 3000;
var MAX_VERSION_LENGTH = 64;
var WIN_PATHEXT_TOKEN_RE = /^\.[a-z0-9]+$/i;
var WIN_ALLOWED_PATHEXT = new Set([".EXE", ".COM"]);
var WIN_DEFAULT_EXTS = [".EXE", ".COM"];
var POSIX_SYSTEM_BIN_DIRS = [
  "/home/linuxbrew/.linuxbrew/bin",
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin"
];
function parseValidPathext(raw) {
  const valid = [];
  for (const token of raw.split(";")) {
    const upper = token.trim().toUpperCase();
    if (WIN_PATHEXT_TOKEN_RE.test(upper) && WIN_ALLOWED_PATHEXT.has(upper) && !valid.includes(upper)) {
      valid.push(upper);
    }
  }
  return valid;
}
function getExtensions(env, platform) {
  if (platform !== "win32") {
    return [""];
  }
  const parsed = parseValidPathext(getEnvValue(env, "PATHEXT", platform) ?? "");
  const baseList = parsed.length > 0 ? parsed : WIN_DEFAULT_EXTS;
  if (process.platform === "win32") {
    return baseList;
  }
  const expanded = [];
  for (const ext of baseList) {
    expanded.push(ext, ext.toLowerCase());
  }
  return expanded;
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
function normalizeDirKey(dir, platform) {
  return platform === "win32" ? path3.win32.normalize(dir).toLowerCase() : path3.posix.normalize(dir);
}
function normalizeFilePathForCompare(filePath, platform) {
  return platform === "win32" ? path3.win32.normalize(filePath).toLowerCase() : path3.posix.normalize(filePath);
}
function isSameBinaryPath(a, b, platform) {
  if (normalizeFilePathForCompare(a, platform) === normalizeFilePathForCompare(b, platform)) {
    return true;
  }
  try {
    return normalizeFilePathForCompare(realpathSync2(a), platform) === normalizeFilePathForCompare(realpathSync2(b), platform);
  } catch {
    return false;
  }
}
function isValidOverrideCandidate(candidate, extensions, platform) {
  if (candidate.includes("\x00")) {
    return false;
  }
  const pathMod = platform === "win32" ? path3.win32 : path3.posix;
  if (!pathMod.isAbsolute(candidate)) {
    return false;
  }
  const base = pathMod.basename(candidate);
  const nameMatches = platform === "win32" ? extensions.some((ext) => base.toLowerCase() === `rtk${ext.toLowerCase()}`) : base === "rtk";
  return nameMatches && isExecutableFile(candidate, platform);
}
function normalizePosixPathSegment(rawSegment) {
  if (rawSegment === "" || rawSegment.includes("\x00") || !path3.posix.isAbsolute(rawSegment)) {
    return { dir: null, unsafe: true };
  }
  return { dir: rawSegment, unsafe: false };
}
function normalizeWinPathSegment(rawSegment) {
  let cleaned = rawSegment.trim();
  if (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (cleaned === "") {
    return { dir: null, unsafe: false };
  }
  if (cleaned.includes("\x00") || !path3.win32.isAbsolute(cleaned)) {
    return { dir: null, unsafe: true };
  }
  return { dir: cleaned, unsafe: false };
}
function normalizePathSegment(rawSegment, platform) {
  return platform === "win32" ? normalizeWinPathSegment(rawSegment) : normalizePosixPathSegment(rawSegment);
}
function scanPathForRtk(env, extensions, platform) {
  const scannedDirs = new Set;
  const raw = getEnvValue(env, "PATH", platform);
  if (raw === undefined || raw === "") {
    return { bin: null, safeOnPath: false, scannedDirs };
  }
  const delim = platform === "win32" ? ";" : ":";
  let hadUnsafePreceding = false;
  for (const segment of raw.split(delim)) {
    const parsed = normalizePathSegment(segment, platform);
    if (parsed.dir === null) {
      if (parsed.unsafe) {
        hadUnsafePreceding = true;
      }
      continue;
    }
    const key = normalizeDirKey(parsed.dir, platform);
    if (scannedDirs.has(key)) {
      continue;
    }
    scannedDirs.add(key);
    const match = findExecutableInDir(parsed.dir, extensions, platform);
    if (match !== null) {
      return { bin: match, safeOnPath: !hadUnsafePreceding, scannedDirs };
    }
  }
  return { bin: null, safeOnPath: false, scannedDirs };
}
function resolveOverrideCandidate(env, config, extensions, pathScan, platform) {
  const candidates = [
    { source: "RTK_BIN", value: getEnvValue(env, "RTK_BIN", platform)?.trim() ?? "" },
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
    const onPath = pathScan.safeOnPath && pathScan.bin !== null && isSameBinaryPath(pathScan.bin, value, platform);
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
function collectFallbackDirs(env, platform) {
  const home = resolveHomeDir(env, platform);
  const dirs = [path3.join(home, ".cargo", "bin"), path3.join(home, ".local", "bin")];
  if (platform !== "win32") {
    dirs.push(...POSIX_SYSTEM_BIN_DIRS);
    return dirs;
  }
  const localApp = resolveValidatedEnvDir(env, "LOCALAPPDATA", platform);
  if (localApp !== undefined) {
    dirs.push(path3.join(localApp, "cargo", "bin"));
  }
  for (const varName of ["ProgramFiles", "ProgramFiles(x86)"]) {
    const val = resolveValidatedEnvDir(env, varName, platform);
    if (val !== undefined) {
      dirs.push(path3.join(val, "rtk"));
    }
  }
  return dirs;
}
function resolveRtkBinary(env, config, platform = process.platform) {
  const extensions = getExtensions(env, platform);
  const pathScan = scanPathForRtk(env, extensions, platform);
  const override = resolveOverrideCandidate(env, config, extensions, pathScan, platform);
  if (override.resolved !== null) {
    return override;
  }
  if (pathScan.bin !== null) {
    return {
      resolved: { bin: pathScan.bin, source: "PATH", onPath: pathScan.safeOnPath },
      rejectedOverride: override.rejectedOverride
    };
  }
  const seenFallback = new Set(pathScan.scannedDirs);
  for (const dir of collectFallbackDirs(env, platform)) {
    const key = normalizeDirKey(dir, platform);
    if (seenFallback.has(key)) {
      continue;
    }
    seenFallback.add(key);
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
function isExecTimeout(err, timeoutMs) {
  return err.killed === true && timeoutMs !== undefined && timeoutMs > 0 && err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
}
function classifyExecOutcome(err, timeoutMs, stdout, stderr) {
  if (err === null) {
    return { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout, stderr };
  }
  if (isExecTimeout(err, timeoutMs)) {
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
        child.stdin.on("error", () => {
          return;
        });
        if (options.stdinText !== undefined) {
          child.stdin.write(options.stdinText);
        }
        child.stdin.end();
      }
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        spawnError: formatErrorMessage(err),
        stdout: "",
        stderr: ""
      });
    }
  });
}
function isProbeTransientFailure(res) {
  return res.timedOut || res.spawnError !== null || res.signal !== null;
}
function normalizeVersion(stdout) {
  const firstLine = stdout.split(/\r?\n/, 1)[0] ?? "";
  const cleaned = sanitizeTerminalText(firstLine).trim().replace(/^rtk\s+/i, "");
  if (cleaned === "") {
    return "unknown";
  }
  return cleaned.length > MAX_VERSION_LENGTH ? cleaned.slice(0, MAX_VERSION_LENGTH) : cleaned;
}
async function probeTokenKillerFlags(bin, timeoutMs, env) {
  const probeOpts = { timeoutMs, ...env !== undefined ? { env } : {} };
  const [agyRes, rewriteRes, proxyRes] = await Promise.all([
    execSubprocess(bin, ["hook", "antigravity", "--help"], probeOpts),
    execSubprocess(bin, ["rewrite", "--help"], probeOpts),
    execSubprocess(bin, ["llm-proxy", "--help"], probeOpts)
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
async function statBinaryFile(bin) {
  try {
    const st = await stat(bin);
    return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}
async function probeCapabilities(bin, probeCap, options) {
  const wave1Timeout = remainingBudgetMs(probeCap, options?.deadlineMs);
  if (wave1Timeout <= 0) {
    return null;
  }
  const wave1Opts = {
    timeoutMs: wave1Timeout,
    ...options?.env !== undefined ? { env: options.env } : {}
  };
  const [verRes, gainRes] = await Promise.all([
    execSubprocess(bin, ["--version"], wave1Opts),
    execSubprocess(bin, ["gain", "--help"], wave1Opts)
  ]);
  if (isProbeTransientFailure(verRes) || isProbeTransientFailure(gainRes)) {
    return null;
  }
  const isRtkTokenKiller = gainRes.exitCode === 0;
  if (!isRtkTokenKiller) {
    return {
      version: normalizeVersion(verRes.stdout),
      isRtkTokenKiller: false,
      flags: { hasAntigravityHook: false, hasRewrite: false, hasLlmProxy: false }
    };
  }
  const wave2Timeout = remainingBudgetMs(probeCap, options?.deadlineMs);
  if (wave2Timeout <= 0) {
    return null;
  }
  const flags = await probeTokenKillerFlags(bin, wave2Timeout, options?.env);
  if (flags === null) {
    return null;
  }
  return { version: normalizeVersion(verRes.stdout), isRtkTokenKiller: true, flags };
}
async function ensureRtkCapabilities(dataDir, bin, timeoutMs, options) {
  const fileStat = await statBinaryFile(bin);
  if (fileStat === null) {
    return null;
  }
  const cached = await readBinCache(dataDir, bin, fileStat);
  if (cached !== null) {
    return cached;
  }
  const probed = await probeCapabilities(bin, Math.min(timeoutMs, PROBE_TIMEOUT_CAP_MS), options);
  if (probed === null) {
    return null;
  }
  const caps = {
    bin,
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    version: probed.version,
    isRtkTokenKiller: probed.isRtkTokenKiller,
    hasAntigravityHook: probed.flags.hasAntigravityHook,
    hasRewrite: probed.flags.hasRewrite,
    hasLlmProxy: probed.flags.hasLlmProxy
  };
  await writeBinCache(dataDir, caps);
  return caps;
}

// src/rewrite.ts
var ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
var REWRITE_ALLOW_REASON = "Rewritten by agy-rtk for token optimization.";
var DEFAULT_DENY_REASON = "Blocked by RTK permission rule";
function posixSingleQuote(value) {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
function isSafePosixPathDir(dir) {
  return path4.posix.isAbsolute(dir) && !dir.includes(":") && !dir.includes(`
`) && !dir.includes("\r") && !dir.includes("\x00");
}
function isExecutableOnPlatform(resolved, config, platform = process.platform) {
  if (resolved.onPath) {
    return true;
  }
  if (platform === "win32" || !config.off_path_shim) {
    return false;
  }
  return isSafePosixPathDir(path4.posix.dirname(resolved.bin));
}
function canExecuteRewrite(resolved, caps, config, platform = process.platform) {
  if (resolved === null || caps === null || !caps.isRtkTokenKiller) {
    return false;
  }
  return (caps.hasAntigravityHook || caps.hasRewrite) && isExecutableOnPlatform(resolved, config, platform);
}
function applyOffPathShim(rewritten, resolved, config, platform = process.platform) {
  if (resolved.onPath) {
    return { ok: true, command: rewritten };
  }
  if (!isExecutableOnPlatform(resolved, config, platform)) {
    return { ok: false, reason: "off-path-unshimmed" };
  }
  const quotedDir = posixSingleQuote(path4.posix.dirname(resolved.bin));
  return { ok: true, command: `export PATH=${quotedDir}"\${PATH:+:$PATH}"; ${rewritten}` };
}
function skipSingleQuoted(input, start) {
  const closeIdx = input.indexOf("'", start + 1);
  return closeIdx === -1 ? input.length : closeIdx + 1;
}
function skipDoubleQuoted(input, start) {
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "\\") {
      i += i + 1 < input.length ? 2 : 1;
      continue;
    }
    if (ch === '"') {
      return i + 1;
    }
    i += 1;
  }
  return input.length;
}
function isWordBoundaryChar(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === `
` || ch === ";" || ch === "|" || ch === "&";
}
function readPosixWord(input, start) {
  let i = start;
  let hasQuotes = false;
  while (i < input.length) {
    const ch = input[i] ?? "";
    if (isWordBoundaryChar(ch)) {
      break;
    }
    if (ch === "'") {
      hasQuotes = true;
      i = skipSingleQuoted(input, i);
    } else if (ch === '"') {
      hasQuotes = true;
      i = skipDoubleQuoted(input, i);
    } else if (ch === "\\") {
      hasQuotes = true;
      i += i + 1 < input.length ? 2 : 1;
    } else {
      i += 1;
    }
  }
  return { end: i, hasQuotes };
}
function readControlOperator(input, pos) {
  const ch = input[pos];
  if (ch === ";" || ch === `
`) {
    return 1;
  }
  if (ch === "&" || ch === "|") {
    return input[pos + 1] === ch ? 2 : 1;
  }
  return 0;
}
function isHorizontalSpace(ch) {
  return ch === " " || ch === "\t" || ch === "\r";
}
function advanceWordToken(command, state) {
  const word = readPosixWord(command, state.index);
  if (state.sawRtkCommand) {
    return { matched: true, next: { ...state, index: word.end } };
  }
  if (!state.atCommandStart) {
    return {
      matched: false,
      next: { index: word.end, atCommandStart: false, sawRtkCommand: false }
    };
  }
  const raw = command.slice(state.index, word.end);
  if (!word.hasQuotes && raw === "rtk") {
    return {
      matched: false,
      next: { index: word.end, atCommandStart: false, sawRtkCommand: true }
    };
  }
  return {
    matched: false,
    next: { index: word.end, atCommandStart: ENV_ASSIGNMENT_RE.test(raw), sawRtkCommand: false }
  };
}
function stepCommandScanner(command, state) {
  const ch = command[state.index] ?? "";
  if (isHorizontalSpace(ch)) {
    return { matched: false, next: { ...state, index: state.index + 1 } };
  }
  const opLen = readControlOperator(command, state.index);
  if (opLen > 0) {
    return {
      matched: false,
      next: { index: state.index + opLen, atCommandStart: true, sawRtkCommand: false }
    };
  }
  return advanceWordToken(command, state);
}
function isAlreadyRtkCommand(command) {
  let state = { index: 0, atCommandStart: true, sawRtkCommand: false };
  while (state.index < command.length) {
    const step = stepCommandScanner(command, state);
    if (step.matched) {
      return true;
    }
    state = step.next;
  }
  return false;
}
function isValidDirectory(dir) {
  if (dir === undefined || dir.trim() === "") {
    return false;
  }
  try {
    return statSync3(dir).isDirectory();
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
function extractDenyReason(parsed) {
  const rawReason = parsed["reason"];
  return typeof rawReason === "string" && rawReason.trim() !== "" ? rawReason.trim() : DEFAULT_DENY_REASON;
}
function parseAntigravityResponse(stdout, params) {
  const parsed = parseJsonObject(stdout);
  if (parsed === null) {
    return {};
  }
  if (parsed["decision"] === "deny") {
    return { decision: "deny", reason: extractDenyReason(parsed) };
  }
  const overwrite = parsed["overwrite"];
  if (!isPlainObject(overwrite) || typeof overwrite["CommandLine"] !== "string") {
    return {};
  }
  const rewritten = overwrite["CommandLine"].trim();
  if (rewritten === "" || rewritten === params.commandLine.trim()) {
    return {};
  }
  return makeAllowResponse(rewritten, params);
}
async function runAntigravityHook(params, validCwd, timeoutMs) {
  const canonicalPayload = JSON.stringify({
    hookEventName: "PreToolUse",
    toolCall: {
      name: "run_command",
      args: { CommandLine: params.commandLine }
    }
  });
  const res = await execSubprocess(params.resolved.bin, ["hook", "antigravity"], {
    stdinText: canonicalPayload,
    timeoutMs,
    cwd: validCwd,
    env: params.env
  });
  if (res.timedOut || res.spawnError !== null || res.exitCode !== 0) {
    return {};
  }
  return parseAntigravityResponse(res.stdout, params);
}
async function runFallbackRewrite(params, validCwd, timeoutMs) {
  const res = await execSubprocess(params.resolved.bin, ["rewrite", "--", params.commandLine], {
    timeoutMs,
    cwd: validCwd,
    env: params.env
  });
  if (res.timedOut || res.spawnError !== null) {
    return {};
  }
  if (res.exitCode === 2) {
    const msg = res.stdout.trim();
    return msg !== "" ? { decision: "deny", reason: msg } : {};
  }
  if (res.exitCode !== 0 && res.exitCode !== 3) {
    return {};
  }
  const rewritten = res.stdout.trim();
  if (rewritten === "" || rewritten === params.commandLine.trim()) {
    return {};
  }
  return makeAllowResponse(rewritten, params);
}
async function evaluatePreToolCommand(commandLine, cwd, env = process.env, platform = process.platform) {
  try {
    if (getEnvValue(env, "RTK_DISABLED", platform) === "1") {
      return {};
    }
    const deadlineMs = performance.now() + HOOK_BUDGET_MS;
    const dataDir = resolveDataDir(env, platform);
    const { config } = await loadConfig(dataDir, platform);
    if (!config.rewrite_enabled) {
      return {};
    }
    const { resolved } = resolveRtkBinary(env, config, platform);
    if (resolved === null) {
      return {};
    }
    const caps = await ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms, {
      env,
      deadlineMs
    });
    if (caps === null) {
      return {};
    }
    return await runPreToolRewrite({
      commandLine,
      cwd,
      resolved,
      caps,
      config,
      env,
      platform,
      deadlineMs
    });
  } catch {
    return {};
  }
}
async function runPreToolRewrite(params) {
  if (!params.caps.isRtkTokenKiller) {
    return {};
  }
  const timeoutMs = remainingBudgetMs(params.config.hook_timeout_ms, params.deadlineMs);
  if (timeoutMs <= 0) {
    return {};
  }
  const validCwd = isValidDirectory(params.cwd) ? params.cwd : undefined;
  if (params.caps.hasAntigravityHook) {
    return runAntigravityHook(params, validCwd, timeoutMs);
  }
  if (params.caps.hasRewrite) {
    return runFallbackRewrite(params, validCwd, timeoutMs);
  }
  return {};
}

// src/discover.ts
var MAX_DISCOVER_LIMIT = 1000;
var COMMAND_ARG_KEYS = ["CommandLine", "command", "cmd"];
var MAX_WALK_DEPTH = 12;
var MIN_CANDIDATE_CHECKS = 60;
var CANDIDATE_PROBE_CONCURRENCY = 8;
var MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
var READ_CHUNK_BYTES = 64 * 1024;
function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
async function isExistingFile(filePath) {
  try {
    const st = await stat2(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}
async function readDirDirents(dirPath) {
  try {
    return await readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}
async function collectSurfaceTranscripts(brainDir) {
  const dirEntries = await readDirDirents(brainDir);
  const candidates = [];
  for (const entry of dirEntries) {
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      candidates.push(path5.join(brainDir, entry.name, ".system_generated", "logs", "transcript.jsonl"));
    }
  }
  const existingFlags = await Promise.all(candidates.map((candidate) => isExistingFile(candidate)));
  return candidates.filter((_candidate, idx) => existingFlags[idx] === true);
}
async function findAntigravityTranscripts(env = process.env, platform = process.platform) {
  const home = resolveHomeDir(env, platform);
  const perSurface = await Promise.all(SURFACE_DIRS.map((surface) => collectSurfaceTranscripts(path5.join(home, ".gemini", surface, "brain"))));
  return perSurface.flat().sort(compareStrings);
}
function unwrapCommandLiteral(raw) {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) {
    return raw;
  }
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "string" ? parsed : raw;
  } catch {
    return raw;
  }
}
function extractCommandFromArgs(argsObj) {
  for (const key of COMMAND_ARG_KEYS) {
    const raw = argsObj[key];
    if (typeof raw !== "string") {
      continue;
    }
    const unwrapped = unwrapCommandLiteral(raw);
    if (unwrapped.trim() !== "") {
      return unwrapped;
    }
  }
  return null;
}
function extractToolCallCommand(obj) {
  if (obj["name"] !== "run_command") {
    return null;
  }
  const argsVal = obj["args"];
  if (isPlainObject(argsVal)) {
    const fromArgs = extractCommandFromArgs(argsVal);
    if (fromArgs !== null) {
      return fromArgs;
    }
  }
  const argumentsVal = obj["arguments"];
  if (isPlainObject(argumentsVal)) {
    return extractCommandFromArgs(argumentsVal);
  }
  return null;
}
function walkPlainObjectForRunCommands(obj, depth, out) {
  const cmd = extractToolCallCommand(obj);
  if (cmd !== null) {
    out.push(cmd);
    return;
  }
  for (const key in obj) {
    if (Object.hasOwn(obj, key)) {
      walkJsonForRunCommands(obj[key], depth + 1, out);
    }
  }
}
function walkJsonForRunCommands(node, depth, out) {
  if (depth > MAX_WALK_DEPTH || node === null || typeof node !== "object") {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      walkJsonForRunCommands(item, depth + 1, out);
    }
    return;
  }
  if (isPlainObject(node)) {
    walkPlainObjectForRunCommands(node, depth, out);
  }
}
function mayContainRunCommand(line) {
  return line.includes("run_command") || line.includes("\\u");
}
function extractRunCommandsFromJsonl(content) {
  const cleaned = stripBom(content);
  const out = [];
  let pos = 0;
  while (pos < cleaned.length) {
    const nl = cleaned.indexOf(`
`, pos);
    const end = nl === -1 ? cleaned.length : nl;
    const rawSlice = cleaned.slice(pos, end);
    pos = end + 1;
    const line = rawSlice.trim();
    if (line === "" || !mayContainRunCommand(line)) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      walkJsonForRunCommands(parsed, 0, out);
    } catch {
      continue;
    }
  }
  return out;
}
async function readBoundedFileHandle(handle, expectedSize) {
  const chunks = [];
  let total = 0;
  const bufSize = Math.min(Math.max(expectedSize + 1, 1024), READ_CHUNK_BYTES);
  while (total <= MAX_TRANSCRIPT_BYTES) {
    const buf = Buffer.alloc(bufSize);
    const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null);
    if (bytesRead === 0) {
      return Buffer.concat(chunks, total).toString("utf8");
    }
    total += bytesRead;
    if (total > MAX_TRANSCRIPT_BYTES) {
      return null;
    }
    chunks.push(buf.subarray(0, bytesRead));
  }
  return null;
}
var TRANSCRIPT_OPEN_FLAGS = constants2.O_RDONLY | (constants2.O_NONBLOCK ?? 0) | (constants2.O_NOCTTY ?? 0);
async function readTranscriptText(filePath) {
  try {
    const handle = await open2(filePath, TRANSCRIPT_OPEN_FLAGS);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_TRANSCRIPT_BYTES) {
        return null;
      }
      return await readBoundedFileHandle(handle, info.size);
    } finally {
      await handle.close().catch(() => {
        return;
      });
    }
  } catch {
    return null;
  }
}
async function collectTranscriptStats(transcriptPaths) {
  let transcriptsScanned = 0;
  let skippedTranscripts = 0;
  let totalRunCommands = 0;
  let alreadyRtkCount = 0;
  let unrewrittenCount = 0;
  const freqMap = new Map;
  for (const transcriptPath of transcriptPaths) {
    const content = await readTranscriptText(transcriptPath);
    if (content === null) {
      skippedTranscripts += 1;
      continue;
    }
    transcriptsScanned += 1;
    for (const command of extractRunCommandsFromJsonl(content)) {
      totalRunCommands += 1;
      if (isAlreadyRtkCommand(command)) {
        alreadyRtkCount += 1;
      } else {
        unrewrittenCount += 1;
        freqMap.set(command, (freqMap.get(command) ?? 0) + 1);
      }
    }
  }
  return {
    transcriptsScanned,
    skippedTranscripts,
    totalRunCommands,
    alreadyRtkCount,
    unrewrittenCount,
    freqMap
  };
}
function compareCandidatePairs(a, b) {
  return a[1] !== b[1] ? b[1] - a[1] : compareStrings(a[0], b[0]);
}
async function probeCandidateRewrite(command, options) {
  const res = await runPreToolRewrite({
    commandLine: command,
    resolved: { ...options.resolved, onPath: true },
    caps: options.caps,
    config: options.config,
    ...options.env !== undefined ? { env: options.env } : {},
    ...options.platform !== undefined ? { platform: options.platform } : {}
  });
  return "overwrite" in res ? res.overwrite.CommandLine : null;
}
async function probeCandidatesInPool(candidates, options) {
  const results = new Array(candidates.length).fill(null);
  let nextIndex = 0;
  const workerCount = Math.min(CANDIDATE_PROBE_CONCURRENCY, candidates.length);
  const runWorker = async () => {
    while (true) {
      const idx = nextIndex;
      if (idx >= candidates.length) {
        return;
      }
      nextIndex += 1;
      const pair = candidates[idx];
      if (pair === undefined) {
        continue;
      }
      const [command, count] = pair;
      const rewritten = await probeCandidateRewrite(command, options);
      if (rewritten !== null) {
        results[idx] = { command, rewritten, count };
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}
async function discoverMissedSavings(options) {
  const stats = await collectTranscriptStats(options.transcriptPaths);
  const safeLimit = Math.min(Math.max(0, options.limit), MAX_DISCOVER_LIMIT);
  const maxChecks = Math.max(safeLimit * 3, MIN_CANDIDATE_CHECKS);
  const candidates = [...stats.freqMap.entries()].sort(compareCandidatePairs).slice(0, maxChecks);
  const probed = await probeCandidatesInPool(candidates, options);
  const rewritableEntries = [];
  let rewritableCalls = 0;
  for (const entry of probed) {
    if (entry === null) {
      continue;
    }
    rewritableCalls += entry.count;
    rewritableEntries.push(entry);
  }
  return {
    transcriptsScanned: stats.transcriptsScanned,
    skippedTranscripts: stats.skippedTranscripts,
    totalRunCommands: stats.totalRunCommands,
    alreadyRtkCount: stats.alreadyRtkCount,
    unrewrittenCount: stats.unrewrittenCount,
    uniqueUnrewritten: stats.freqMap.size,
    candidatesChecked: candidates.length,
    rewritableCalls,
    truncated: candidates.length < stats.freqMap.size,
    entries: rewritableEntries.slice(0, safeLimit)
  };
}
function formatDiscoverReport(report) {
  const lines = [
    `Transcripts scanned: ${report.transcriptsScanned}`,
    ...report.skippedTranscripts > 0 ? [`Skipped transcripts: ${report.skippedTranscripts}`] : [],
    `Total run_command calls: ${report.totalRunCommands}`,
    `Already RTK: ${report.alreadyRtkCount}`,
    `Unrewritten: ${report.unrewrittenCount}`,
    `Unique unrewritten: ${report.uniqueUnrewritten} (checked: ${report.candidatesChecked}${report.truncated ? ", truncated" : ""})`,
    `Rewritable missed calls: ${report.rewritableCalls}${report.truncated ? " (partial)" : ""}`
  ];
  if (report.entries.length === 0) {
    lines.push("", "No rewritable missed commands found.");
    return lines.join(`
`);
  }
  const maxWidth = report.entries.reduce((max, entry) => Math.max(max, `${entry.count}x`.length), 0);
  lines.push("", "Top missed opportunities:");
  for (const entry of report.entries) {
    const countLabel = `${entry.count}x`.padStart(maxWidth);
    const cmdText = sanitizeTerminalText(entry.command);
    const rewrittenText = sanitizeTerminalText(entry.rewritten);
    lines.push(`  ${countLabel}  ${cmdText} -> ${rewrittenText}`);
  }
  return lines.join(`
`);
}

// src/proxy.ts
import { spawn } from "node:child_process";
import * as http from "node:http";
import * as net from "node:net";
var PROXY_HEALTH_TIMEOUT_MS = 150;
var PROXY_HEALTH_MAX_BYTES = 64 * 1024;
var PROXY_POLL_INTERVAL_MS = 50;
var PROXY_START_WAIT_MS = 700;
var SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
var IPV6_LOOPBACK_RE = /^\[::1\]:([1-9]\d{0,4})$/;
var IPV4_OR_LOCALHOST_RE = /^(127\.0\.0\.1|localhost):([1-9]\d{0,4})$/i;
function parsePortNumber(portStr) {
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}
function parseAuthority(authority) {
  const ipv6Match = IPV6_LOOPBACK_RE.exec(authority);
  if (ipv6Match !== null) {
    const port = parsePortNumber(ipv6Match[1] ?? "");
    if (port === null) {
      return null;
    }
    const bind = `[::1]:${port}`;
    return { origin: `http://${bind}`, addrs: [{ host: "::1", port, bind }] };
  }
  const ipv4Match = IPV4_OR_LOCALHOST_RE.exec(authority);
  if (ipv4Match === null) {
    return null;
  }
  const hostLower = (ipv4Match[1] ?? "").toLowerCase();
  const port = parsePortNumber(ipv4Match[2] ?? "");
  if (port === null) {
    return null;
  }
  if (hostLower === "localhost") {
    return {
      origin: `http://localhost:${port}`,
      addrs: [
        { host: "127.0.0.1", port, bind: `127.0.0.1:${port}` },
        { host: "::1", port, bind: `[::1]:${port}` }
      ]
    };
  }
  const bind = `127.0.0.1:${port}`;
  return { origin: `http://${bind}`, addrs: [{ host: "127.0.0.1", port, bind }] };
}
function parseLoopbackEndpoint(raw, allowBareHostPort) {
  const normalized = allowBareHostPort && !SCHEME_RE.test(raw) ? `http://${raw}` : raw;
  let url;
  try {
    url = new URL(normalized);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || url.username !== "" || url.password !== "") {
    return null;
  }
  const rest = normalized.slice("http://".length);
  const authority = rest.split(/[/?#]/, 1)[0] ?? "";
  return parseAuthority(authority);
}
function findMatchingBind(baseAddrs, bindAddrs) {
  const bindSet = new Set(bindAddrs.map((entry) => entry.bind));
  for (const addr of baseAddrs) {
    if (bindSet.has(addr.bind)) {
      return addr.bind;
    }
  }
  return null;
}
function buildProxyTarget(endpoint, spawnBind, rtkOwnsTarget) {
  return { origin: endpoint.origin, addrs: endpoint.addrs, spawnBind, rtkOwnsTarget };
}
function resolveBaseUrlTarget(baseUrl, bindEndpoint) {
  const baseEndpoint = parseLoopbackEndpoint(baseUrl, false);
  const defaultBind = baseEndpoint?.addrs[0]?.bind;
  if (baseEndpoint === null || defaultBind === undefined) {
    return null;
  }
  const matchedBind = bindEndpoint !== null ? findMatchingBind(baseEndpoint.addrs, bindEndpoint.addrs) : null;
  return buildProxyTarget(baseEndpoint, matchedBind ?? defaultBind, matchedBind !== null);
}
function resolveBindOnlyTarget(bindEndpoint) {
  const bindDefault = bindEndpoint?.addrs[0]?.bind;
  if (bindEndpoint === null || bindDefault === undefined) {
    return null;
  }
  return buildProxyTarget(bindEndpoint, bindDefault, true);
}
function resolveProxyTarget(env, platform) {
  const baseUrl = getEnvValue(env, "ANTHROPIC_BASE_URL", platform)?.trim() ?? "";
  const proxyBind = getEnvValue(env, "RTK_PROXY_BIND", platform)?.trim() ?? "";
  const bindEndpoint = proxyBind !== "" ? parseLoopbackEndpoint(proxyBind, true) : null;
  if (baseUrl !== "") {
    return resolveBaseUrlTarget(baseUrl, bindEndpoint);
  }
  return resolveBindOnlyTarget(bindEndpoint);
}
function isRtkProxyHealthBody(body) {
  const parsed = parseJsonObject(body);
  return parsed !== null && parsed["service"] === "rtk-proxy";
}
function consumeHealthResponse(req, res, finish) {
  if (res.statusCode !== 200) {
    res.destroy();
    req.destroy();
    finish("foreign_listener");
    return;
  }
  const chunks = [];
  let totalBytes = 0;
  res.on("data", (chunk) => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes > PROXY_HEALTH_MAX_BYTES) {
      res.destroy();
      req.destroy();
      finish("foreign_listener");
      return;
    }
    chunks.push(buf);
  });
  res.on("end", () => {
    const body = Buffer.concat(chunks, totalBytes).toString("utf8");
    finish(isRtkProxyHealthBody(body) ? "healthy" : "foreign_listener");
  });
  res.on("error", () => {
    finish("foreign_listener");
  });
}
function probeHttpHealth(addr, timeoutMs) {
  if (timeoutMs <= 0) {
    return Promise.resolve("error");
  }
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    const finish = (outcome) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const req = http.request({
      host: addr.host,
      port: addr.port,
      path: "/health",
      method: "GET",
      agent: false,
      headers: { connection: "close" }
    }, (res) => {
      connected = true;
      consumeHealthResponse(req, res, finish);
    });
    const timer = setTimeout(() => {
      req.destroy();
      finish(connected ? "foreign_listener" : "error");
    }, timeoutMs);
    timer.unref();
    req.on("socket", (socket) => {
      socket.on("connect", () => {
        connected = true;
      });
    });
    req.on("error", (err) => {
      if (getErrorCode(err) === "ECONNREFUSED") {
        finish("refused");
        return;
      }
      finish(connected ? "foreign_listener" : "error");
    });
    req.end();
  });
}
function probeTcpListening(addr, timeoutMs) {
  if (timeoutMs <= 0) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (listening) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(listening);
    };
    const socket = net.createConnection({ host: addr.host, port: addr.port });
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    socket.on("connect", () => finish(true));
    socket.on("error", () => finish(false));
  });
}
async function probeSingleAddr(addr, deadlineMs) {
  const httpBudget = remainingBudgetMs(PROXY_HEALTH_TIMEOUT_MS, deadlineMs);
  if (httpBudget <= 0) {
    return "unreachable";
  }
  const httpResult = await probeHttpHealth(addr, httpBudget);
  if (httpResult === "healthy" || httpResult === "foreign_listener") {
    return httpResult;
  }
  if (httpResult === "refused") {
    return "unreachable";
  }
  const tcpBudget = remainingBudgetMs(PROXY_HEALTH_TIMEOUT_MS, deadlineMs);
  if (tcpBudget <= 0) {
    return "unreachable";
  }
  return await probeTcpListening(addr, tcpBudget) ? "foreign_listener" : "unreachable";
}
async function probeEndpointHealth(addrs, deadlineMs) {
  const outcomes = await Promise.all(addrs.map((addr) => probeSingleAddr(addr, deadlineMs)));
  if (outcomes.includes("healthy")) {
    return "healthy";
  }
  if (outcomes.includes("foreign_listener")) {
    return "foreign_listener";
  }
  return "unreachable";
}
function spawnProxyProcess(bin, bind, env) {
  let spawnErr = null;
  let exitErr = null;
  try {
    const child = spawn(bin, ["llm-proxy", "start", "--bind", bind], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env
    });
    child.on("error", (err) => {
      spawnErr = formatErrorMessage(err);
    });
    child.on("exit", (code, signal) => {
      if (signal !== null) {
        exitErr = `rtk llm-proxy start terminated by signal ${signal}`;
      } else if (code !== null && code !== 0) {
        exitErr = `rtk llm-proxy start exited with code ${code}`;
      }
    });
    child.unref();
    return {
      ok: true,
      tracker: {
        spawnError: () => spawnErr,
        earlyExitError: () => exitErr
      }
    };
  } catch (err) {
    return { ok: false, error: formatErrorMessage(err) };
  }
}
async function spawnAndPollProxy(bin, target, env, outerDeadlineMs) {
  const started = spawnProxyProcess(bin, target.spawnBind, env);
  if (!started.ok) {
    return { kind: "start_failed", url: target.origin, error: started.error };
  }
  const localDeadline = performance.now() + PROXY_START_WAIT_MS;
  const pollDeadline = outerDeadlineMs !== undefined ? Math.min(localDeadline, outerDeadlineMs) : localDeadline;
  while (true) {
    const spawnErr = started.tracker.spawnError();
    if (spawnErr !== null) {
      return { kind: "start_failed", url: target.origin, error: spawnErr };
    }
    const probe = await probeEndpointHealth(target.addrs, pollDeadline);
    if (probe === "healthy") {
      return { kind: "started", url: target.origin };
    }
    if (probe === "foreign_listener") {
      return { kind: "foreign_listener", url: target.origin };
    }
    const exitErr = started.tracker.earlyExitError();
    if (exitErr !== null) {
      return { kind: "start_failed", url: target.origin, error: exitErr };
    }
    const remaining = pollDeadline - performance.now();
    if (remaining <= 0) {
      return { kind: "starting", url: target.origin };
    }
    await sleep(Math.min(remaining, PROXY_POLL_INTERVAL_MS));
  }
}
async function checkLoopbackProxy(env, resolved, caps, options) {
  const platform = options?.platform ?? process.platform;
  const target = resolveProxyTarget(env, platform);
  if (target === null) {
    return { kind: "unconfigured" };
  }
  const initial = await probeEndpointHealth(target.addrs, options?.deadlineMs);
  if (initial === "healthy") {
    return { kind: "healthy", url: target.origin };
  }
  if (!target.rtkOwnsTarget) {
    return { kind: "unconfigured" };
  }
  if (initial === "foreign_listener") {
    return { kind: "foreign_listener", url: target.origin };
  }
  if (options?.autoStart === false || resolved === null || caps?.hasLlmProxy !== true) {
    return { kind: "start_failed", url: target.origin, error: "not reachable" };
  }
  return spawnAndPollProxy(resolved.bin, target, env, options?.deadlineMs);
}

// src/cli.ts
var DEFAULT_DISCOVER_LIMIT = 20;
var USAGE_TEXT = [
  "Usage: agy-rtk <command> [options]",
  "",
  "Commands:",
  "  status [--json]                  Show plugin state, resolved rtk, and proxy health",
  "  doctor [--json]                  Verify rtk availability, capabilities, and config health",
  "  config get [key]                 Show plugin config or one key",
  "  config set <key> <value>         Update a plugin config setting",
  "  config reset [key]               Reset one key or all plugin settings to defaults",
  "  gain [args...]                   Forward arguments to rtk gain",
  "  check <command...>               Dry-run PreToolUse rewrite check for a command",
  "  recall <args...>                 Forward arguments to rtk recall",
  "  discover [options]               Scan Antigravity transcripts for missed rtk rewrites",
  `    --limit <n>                    Maximum entries to display (default: 20, max: ${MAX_DISCOVER_LIMIT})`,
  "    --transcript <path>            Explicit transcript JSONL file (repeatable)",
  "    --json                         Emit machine-readable JSON"
].join(`
`) + `
`;
function isDoctorHealthy(resolved, caps, rejectedOverride, config, issues, proxy, platform) {
  return canExecuteRewrite(resolved, caps, config, platform) && rejectedOverride === null && issues.length === 0 && proxy.kind !== "foreign_listener";
}
function formatProxyLine(proxy) {
  switch (proxy.kind) {
    case "unconfigured":
      return "unconfigured";
    case "healthy":
      return `healthy (${sanitizeTerminalText(proxy.url)})`;
    case "started":
      return `started (${sanitizeTerminalText(proxy.url)})`;
    case "starting":
      return `starting (${sanitizeTerminalText(proxy.url)})`;
    case "foreign_listener":
      return `foreign_listener (${sanitizeTerminalText(proxy.url)})`;
    case "start_failed":
      return `start_failed (${sanitizeTerminalText(proxy.url)}: ${sanitizeTerminalText(proxy.error)})`;
  }
}
function formatCapabilitiesLine(caps) {
  if (caps === null) {
    return "none";
  }
  return `tokenKiller=${caps.isRtkTokenKiller}, ` + `antigravityHook=${caps.hasAntigravityHook}, ` + `rewrite=${caps.hasRewrite}, ` + `llmProxy=${caps.hasLlmProxy}`;
}
function formatStatusText(params) {
  const lines = [
    `${PLUGIN_NAME} ${PLUGIN_VERSION} (${params.healthy ? "healthy" : "unhealthy"})`,
    `dataDir: ${sanitizeTerminalText(params.dataDir)}`,
    "config:"
  ];
  for (const key of CONFIG_KEYS) {
    lines.push(`  ${key}: ${JSON.stringify(params.config[key])}`);
  }
  if (params.issues.length === 0) {
    lines.push("  issues: none");
  } else {
    lines.push("  issues:");
    for (const issue of params.issues) {
      lines.push(`    - ${sanitizeTerminalText(issue)}`);
    }
  }
  lines.push("rtk:");
  if (params.resolved === null) {
    lines.push("  bin: not found");
  } else {
    lines.push(`  bin: ${sanitizeTerminalText(params.resolved.bin)} (source: ${params.resolved.source}, onPath: ${params.resolved.onPath})`);
  }
  lines.push(`  version: ${params.caps !== null ? sanitizeTerminalText(params.caps.version) : "unknown"}`);
  lines.push(`  capabilities: ${formatCapabilitiesLine(params.caps)}`);
  lines.push(`  rejectedOverride: ${params.rejectedOverride !== null ? sanitizeTerminalText(params.rejectedOverride) : "none"}`);
  lines.push(`proxy: ${formatProxyLine(params.proxy)}`);
  return `${lines.join(`
`)}
`;
}
async function runStatusOrDoctor(command, args, env, platform) {
  for (const arg of args) {
    if (arg !== "--json") {
      return { exitCode: 1, stdout: "", stderr: `Unknown option for ${command}: ${arg}
` };
    }
  }
  const jsonOutput = args.length > 0;
  const deadlineMs = performance.now() + HOOK_BUDGET_MS;
  const dataDir = resolveDataDir(env, platform);
  const { config, issues } = await loadConfig(dataDir, platform);
  const { resolved, rejectedOverride } = resolveRtkBinary(env, config, platform);
  const [caps, proxy] = await Promise.all([
    resolved !== null ? ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms, { env, deadlineMs }) : Promise.resolve(null),
    checkLoopbackProxy(env, resolved, null, { autoStart: false, platform, deadlineMs })
  ]);
  const healthy = isDoctorHealthy(resolved, caps, rejectedOverride, config, issues, proxy, platform);
  const stdout = jsonOutput ? `${JSON.stringify({
    plugin: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    healthy,
    dataDir,
    config,
    issues,
    rtk: { resolved, rejectedOverride, capabilities: caps },
    proxy
  }, null, 2)}
` : formatStatusText({
    healthy,
    dataDir,
    config,
    issues,
    resolved,
    rejectedOverride,
    caps,
    proxy
  });
  const exitCode = command === "doctor" && !healthy ? 1 : 0;
  return { exitCode, stdout, stderr: "" };
}
async function runConfigCommand(args, env, platform) {
  const sub = args[0];
  if (sub !== "get" && sub !== "set" && sub !== "reset") {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Usage: agy-rtk config <get [key] | set <key> <value> | reset [key]>
`
    };
  }
  const maxArgs = sub === "set" ? 3 : 2;
  if (args.length > maxArgs) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Unexpected argument for config ${sub}: ${args[maxArgs] ?? ""}
`
    };
  }
  const result = await executeConfigAction(resolveDataDir(env, platform), sub, args[1], args[2], platform);
  return result.ok ? { exitCode: 0, stdout: `${result.text}
`, stderr: "" } : { exitCode: 1, stdout: "", stderr: `${result.text}
` };
}
async function resolveUsableRtk(dataDir, env, config, platform) {
  const { resolved, rejectedOverride } = resolveRtkBinary(env, config, platform);
  if (resolved === null) {
    const detail = rejectedOverride !== null ? ` (${sanitizeTerminalText(rejectedOverride)})` : "";
    return { ok: false, message: `rtk binary not found${detail}` };
  }
  const safeBin = sanitizeTerminalText(resolved.bin);
  const caps = await ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms, { env });
  if (caps === null) {
    return { ok: false, message: `failed to probe rtk binary at ${safeBin}` };
  }
  if (!caps.isRtkTokenKiller) {
    return { ok: false, message: `${safeBin} is not Rust Token Killer (rtk gain --help failed)` };
  }
  return { ok: true, resolved, caps };
}
function collectStream(stream) {
  const chunks = [];
  if (stream === null) {
    return chunks;
  }
  stream.on("data", (chunk) => {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  });
  stream.on("error", () => {
    return;
  });
  return chunks;
}
function spawnForwardedSubcommand(bin, subcommand, args, env, stdioMode) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };
    const stdio = stdioMode === "inherit" ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"];
    try {
      const child = spawn2(bin, [subcommand, ...args], {
        env,
        stdio,
        windowsHide: true
      });
      const stdoutChunks = collectStream(child.stdout);
      const stderrChunks = collectStream(child.stderr);
      child.on("error", (err) => {
        finish({
          exitCode: 1,
          stdout: "",
          stderr: `failed to run rtk ${subcommand}: ${err.message}
`
        });
      });
      child.on("close", (code, signal) => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const capturedStderr = Buffer.concat(stderrChunks).toString("utf8");
        const signalNotice = code === null && signal !== null && signal !== "SIGPIPE" && capturedStderr === "" ? `rtk ${subcommand} terminated by signal ${signal}
` : "";
        finish({
          exitCode: code ?? 1,
          stdout,
          stderr: capturedStderr !== "" ? capturedStderr : signalNotice
        });
      });
    } catch (err) {
      finish({
        exitCode: 1,
        stdout: "",
        stderr: `failed to run rtk ${subcommand}: ${formatErrorMessage(err)}
`
      });
    }
  });
}
async function forwardRtkSubcommand(subcommand, args, env, platform, stdioMode) {
  if (subcommand === "recall" && args.length === 0) {
    return { exitCode: 1, stdout: "", stderr: `Usage: agy-rtk recall <args...>
` };
  }
  const dataDir = resolveDataDir(env, platform);
  const { config } = await loadConfig(dataDir, platform);
  const rtk = await resolveUsableRtk(dataDir, env, config, platform);
  if (!rtk.ok) {
    return { exitCode: 1, stdout: "", stderr: `${rtk.message}
` };
  }
  return spawnForwardedSubcommand(rtk.resolved.bin, subcommand, args, env, stdioMode);
}
async function runCheckCommand(args, env, platform) {
  const command = args.join(" ").trim();
  if (command === "") {
    return { exitCode: 1, stdout: "", stderr: `Usage: agy-rtk check <command...>
` };
  }
  const res = await evaluatePreToolCommand(command, undefined, env, platform);
  if ("decision" in res && res.decision === "deny") {
    return { exitCode: 0, stdout: `deny: ${res.reason}
`, stderr: "" };
  }
  if ("overwrite" in res) {
    return { exitCode: 0, stdout: `rewrite: ${command} -> ${res.overwrite.CommandLine}
`, stderr: "" };
  }
  return { exitCode: 0, stdout: `passthrough: ${command}
`, stderr: "" };
}
function readDiscoverFlagPair(arg, nextArg) {
  for (const name of ["--limit", "--transcript"]) {
    if (arg === name) {
      return nextArg === undefined ? { ok: false, error: `Missing value for ${name}` } : { ok: true, name, value: nextArg, step: 1 };
    }
    if (arg.startsWith(`${name}=`)) {
      return { ok: true, name, value: arg.slice(name.length + 1), step: 0 };
    }
  }
  return null;
}
function parseDiscoverLimit(raw) {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_DISCOVER_LIMIT ? parsed : null;
}
function parseDiscoverFlags(args) {
  let limit = DEFAULT_DISCOVER_LIMIT;
  const transcripts = [];
  let json = false;
  for (let i = 0;i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--json") {
      json = true;
      continue;
    }
    const flag = readDiscoverFlagPair(arg, args[i + 1]);
    if (flag === null) {
      return { ok: false, error: `Unknown argument for discover: ${arg}` };
    }
    if (!flag.ok) {
      return flag;
    }
    i += flag.step;
    if (flag.name === "--limit") {
      const parsed = parseDiscoverLimit(flag.value);
      if (parsed === null) {
        return {
          ok: false,
          error: `Invalid --limit value: ${flag.value} (expected integer in 1..${MAX_DISCOVER_LIMIT})`
        };
      }
      limit = parsed;
      continue;
    }
    if (flag.value.trim() === "") {
      return { ok: false, error: "Invalid --transcript value: path cannot be empty" };
    }
    transcripts.push(flag.value);
  }
  return { ok: true, flags: { limit, transcripts, json } };
}
async function runDiscoverCommand(args, env, platform) {
  const parsedFlags = parseDiscoverFlags(args);
  if (!parsedFlags.ok) {
    return { exitCode: 1, stdout: "", stderr: `${parsedFlags.error}
` };
  }
  const dataDir = resolveDataDir(env, platform);
  const { config } = await loadConfig(dataDir, platform);
  const rtk = await resolveUsableRtk(dataDir, env, config, platform);
  if (!rtk.ok) {
    return { exitCode: 1, stdout: "", stderr: `${rtk.message}
` };
  }
  if (!rtk.caps.hasAntigravityHook && !rtk.caps.hasRewrite) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `rtk (${sanitizeTerminalText(rtk.caps.version)}) at ${sanitizeTerminalText(rtk.resolved.bin)} lacks hook antigravity and rewrite; upgrade rtk to run discover
`
    };
  }
  const transcriptPaths = parsedFlags.flags.transcripts.length > 0 ? parsedFlags.flags.transcripts : await findAntigravityTranscripts(env, platform);
  const report = await discoverMissedSavings({
    transcriptPaths,
    resolved: rtk.resolved,
    caps: rtk.caps,
    config,
    limit: parsedFlags.flags.limit,
    env,
    platform
  });
  const stdout = parsedFlags.flags.json ? `${JSON.stringify(report, null, 2)}
` : `${formatDiscoverReport(report)}
`;
  return { exitCode: 0, stdout, stderr: "" };
}
var COMMAND_HANDLERS = new Map([
  ["status", (args, env, platform) => runStatusOrDoctor("status", args, env, platform)],
  ["doctor", (args, env, platform) => runStatusOrDoctor("doctor", args, env, platform)],
  ["config", (args, env, platform) => runConfigCommand(args, env, platform)],
  ["gain", (args, env, platform, stdioMode) => forwardRtkSubcommand("gain", args, env, platform, stdioMode)],
  ["recall", (args, env, platform, stdioMode) => forwardRtkSubcommand("recall", args, env, platform, stdioMode)],
  ["check", (args, env, platform) => runCheckCommand(args, env, platform)],
  ["discover", (args, env, platform) => runDiscoverCommand(args, env, platform)]
]);
async function runCli(argv, env = process.env, platform = process.platform, stdioMode = "capture") {
  const command = argv[0];
  if (command === undefined || command === "-h" || command === "--help") {
    return { exitCode: 0, stdout: USAGE_TEXT, stderr: "" };
  }
  const handler = COMMAND_HANDLERS.get(command);
  if (handler === undefined) {
    return { exitCode: 1, stdout: "", stderr: `Unknown command: ${command}

${USAGE_TEXT}` };
  }
  return handler(argv.slice(1), env, platform, stdioMode);
}
async function main() {
  process.stdout.on("error", (err) => {
    if (getErrorCode(err) === "EPIPE") {
      process.exit(0);
    }
    process.exit(1);
  });
  try {
    const res = await runCli(process.argv.slice(2), process.env, process.platform, "inherit");
    if (res.stdout !== "") {
      process.stdout.write(res.stdout, "utf8");
    }
    if (res.stderr !== "") {
      process.stderr.write(res.stderr, "utf8");
    }
    process.exitCode = res.exitCode;
  } catch (err) {
    process.stderr.write(`agy-rtk error: ${formatErrorMessage(err)}
`, "utf8");
    process.exitCode = 1;
  }
}
if (isMainModule(import.meta.url)) {
  main();
}
export {
  runCli
};
