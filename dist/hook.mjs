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
var SURFACE_DIRS = ["antigravity-cli", "antigravity", "antigravity-ide"];
var HOOK_BUDGET_MS = 8500;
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
function pickNonEmptyString(obj, keys) {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim() !== "") {
      return val;
    }
  }
  return;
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
function longestBacktickRun(text) {
  let maxRun = 0;
  let curRun = 0;
  for (let i = 0;i < text.length; i += 1) {
    if (text[i] === "`") {
      curRun += 1;
      if (curRun > maxRun) {
        maxRun = curRun;
      }
    } else {
      curRun = 0;
    }
  }
  return maxRun;
}
function formatMarkdownCodeSpan(raw) {
  const cleaned = sanitizeTerminalText(raw);
  const fence = "`".repeat(longestBacktickRun(cleaned) + 1);
  const hasEdgeBacktick = cleaned.startsWith("`") || cleaned.endsWith("`");
  const hasWrappedSpace = cleaned.startsWith(" ") && cleaned.endsWith(" ") && cleaned.trim() !== "";
  return hasEdgeBacktick || hasWrappedSpace ? `${fence} ${cleaned} ${fence}` : `${fence}${cleaned}${fence}`;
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

// src/hook.ts
var MAX_STDIN_BYTES = 1048576;
var COMMAND_ARG_KEYS = ["CommandLine", "command", "cmd"];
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
function extractCommandAndArgs(toolCall) {
  for (const field of ["args", "arguments"]) {
    const candidate = toolCall[field];
    if (!isPlainObject(candidate)) {
      continue;
    }
    const commandLine = pickNonEmptyString(candidate, COMMAND_ARG_KEYS);
    if (commandLine !== undefined) {
      return { commandLine, args: candidate };
    }
  }
  return null;
}
function extractPreToolRequest(rawInput) {
  const parsed = parseJsonObject(rawInput);
  if (parsed === null) {
    return null;
  }
  const toolCall = parsed["toolCall"];
  if (!isPlainObject(toolCall) || toolCall["name"] !== "run_command") {
    return null;
  }
  const extracted = extractCommandAndArgs(toolCall);
  if (extracted === null) {
    return null;
  }
  return { commandLine: extracted.commandLine, cwd: extractCwd(parsed, extracted.args) };
}
async function evaluatePreToolUse(rawInput, env = process.env, platform = process.platform) {
  try {
    if (getEnvValue(env, "RTK_DISABLED", platform) === "1") {
      return {};
    }
    const req = extractPreToolRequest(rawInput);
    if (req === null) {
      return {};
    }
    return await evaluatePreToolCommand(req.commandLine, req.cwd, env, platform);
  } catch {
    return {};
  }
}
function userMarkdownStep(markdown) {
  return {
    systemMessage: {
      systemMessage: "",
      metadata: { user_markdown: markdown }
    }
  };
}
function diagnoseBinaryIssue(resolved, caps, rejectedOverride, config, platform) {
  const prefix = rejectedOverride !== null ? `${formatMarkdownCodeSpan(rejectedOverride)}. ` : "";
  if (resolved === null) {
    return `agy-rtk: ${prefix}no executable \`rtk\` binary found on PATH or standard install directories. ` + "Install RTK Token Killer or configure `rtk_bin`.";
  }
  const binSpan = formatMarkdownCodeSpan(resolved.bin);
  if (caps === null) {
    return `agy-rtk: ${prefix}failed to probe \`rtk\` at ${binSpan}.`;
  }
  if (!caps.isRtkTokenKiller) {
    return `agy-rtk: ${prefix}${binSpan} is not Rust Token Killer (\`rtk gain --help\` failed). ` + "Configure `rtk_bin` or place RTK Token Killer earlier on PATH.";
  }
  if (!caps.hasAntigravityHook && !caps.hasRewrite) {
    const versionSpan = formatMarkdownCodeSpan(caps.version);
    return `agy-rtk: ${prefix}${binSpan} (${versionSpan}) lacks \`hook antigravity\` and \`rewrite\`. ` + "Upgrade `rtk` to enable command rewriting.";
  }
  if (!isExecutableOnPlatform(resolved, config, platform)) {
    return `agy-rtk: ${prefix}${binSpan} is not resolved first on PATH and off-PATH shimming is disabled or unsupported on ${platform}. ` + "Place its directory first on PATH or enable `off_path_shim` on POSIX.";
  }
  if (rejectedOverride !== null) {
    return `agy-rtk: ${formatMarkdownCodeSpan(rejectedOverride)}; using ${binSpan}.`;
  }
  return null;
}
function formatProxyNotice(proxy) {
  switch (proxy.kind) {
    case "unconfigured":
    case "healthy":
      return null;
    case "started":
      return `agy-rtk: started \`rtk-proxy\` at ${formatMarkdownCodeSpan(proxy.url)}.`;
    case "starting":
      return `agy-rtk: launched \`rtk-proxy\` at ${formatMarkdownCodeSpan(proxy.url)} (still starting; check \`rtk llm-proxy status\`).`;
    case "foreign_listener":
      return `agy-rtk: ${formatMarkdownCodeSpan(proxy.url)} is occupied by a non-RTK listener; ` + "requests may fail or reach another service until the port is freed or `ANTHROPIC_BASE_URL` is updated.";
    case "start_failed":
      return `agy-rtk: \`rtk-proxy\` at ${formatMarkdownCodeSpan(proxy.url)} is unreachable (${formatMarkdownCodeSpan(proxy.error)}); run \`rtk llm-proxy start\`.`;
  }
}
async function collectSessionHealthSteps(params) {
  const steps = [];
  const binIssue = diagnoseBinaryIssue(params.resolved, params.caps, params.rejectedOverride, params.config, params.platform);
  if (binIssue !== null) {
    steps.push(userMarkdownStep(binIssue));
  }
  const proxyStatus = await checkLoopbackProxy(params.env, params.resolved, params.caps, {
    platform: params.platform,
    deadlineMs: params.deadlineMs
  });
  const proxyNotice = formatProxyNotice(proxyStatus);
  if (proxyNotice !== null) {
    steps.push(userMarkdownStep(proxyNotice));
  }
  return steps;
}
async function buildSessionStartResponse(env, platform) {
  const deadlineMs = performance.now() + HOOK_BUDGET_MS;
  const dataDir = resolveDataDir(env, platform);
  const { config } = await loadConfig(dataDir, platform);
  const wantsAwareness = config.session_awareness && config.rewrite_enabled;
  if (!config.session_health && !wantsAwareness) {
    return {};
  }
  const { resolved, rejectedOverride } = resolveRtkBinary(env, config, platform);
  const caps = resolved !== null ? await ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms, {
    env,
    deadlineMs
  }) : null;
  const steps = config.session_health ? await collectSessionHealthSteps({
    env,
    platform,
    config,
    resolved,
    rejectedOverride,
    caps,
    deadlineMs
  }) : [];
  if (wantsAwareness && canExecuteRewrite(resolved, caps, config, platform)) {
    steps.push({
      systemMessage: { systemMessage: awarenessMessage(config.awareness_level) }
    });
  }
  return steps.length === 0 ? {} : { injectSteps: steps };
}
async function handleSessionStart(_rawInput, env = process.env, platform = process.platform) {
  try {
    if (getEnvValue(env, "RTK_DISABLED", platform) === "1") {
      return {};
    }
    return await buildSessionStartResponse(env, platform);
  } catch {
    return {};
  }
}
function readStdinCapped(maxBytes = MAX_STDIN_BYTES) {
  if (process.stdin.isTTY) {
    return Promise.resolve("");
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      process.stdin.removeListener("error", onError);
    };
    const finish = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (err !== undefined) {
        reject(err);
        return;
      }
      resolve(Buffer.concat(chunks, total).toString("utf8"));
    };
    const onData = (chunk) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        process.stdin.pause();
        process.stdin.destroy();
        finish(new Error(`stdin exceeds ${maxBytes} byte limit`));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      finish();
    };
    const onError = (err) => {
      finish(err);
    };
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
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
function writeJsonAndExit(payload) {
  process.stdout.on("error", () => {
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
      output = await evaluatePreToolUse(rawInput);
    }
  } catch {
    output = {};
  }
  writeJsonAndExit(output);
}
if (isMainModule(import.meta.url)) {
  main();
}
export {
  awarenessMessage,
  evaluatePreToolUse,
  handleSessionStart
};
