import { randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';

export const PLUGIN_NAME = 'agy-rtk';

export type AwarenessLevel = 'default' | 'high' | 'full';

export type AgyRtkConfig = {
  readonly rewrite_enabled: boolean;
  readonly session_health: boolean;
  readonly session_awareness: boolean;
  readonly awareness_level: AwarenessLevel;
  readonly off_path_shim: boolean;
  readonly rtk_bin: string;
  readonly hook_timeout_ms: number;
};

export type ConfigKey = keyof AgyRtkConfig;

type BooleanConfigKey = 'rewrite_enabled' | 'session_health' | 'session_awareness' | 'off_path_shim';
type MutableConfig = { -readonly [K in keyof AgyRtkConfig]: AgyRtkConfig[K] };

export const CONFIG_KEYS: readonly ConfigKey[] = Object.freeze([
  'rewrite_enabled',
  'session_health',
  'session_awareness',
  'awareness_level',
  'off_path_shim',
  'rtk_bin',
  'hook_timeout_ms',
]);

export const DEFAULT_CONFIG: AgyRtkConfig = Object.freeze({
  rewrite_enabled: true,
  session_health: true,
  session_awareness: true,
  awareness_level: 'default',
  off_path_shim: true,
  rtk_bin: '',
  hook_timeout_ms: 2500,
});

export type ConfigParseResult = {
  readonly config: AgyRtkConfig;
  readonly issues: readonly string[];
};

export type ConfigActionResult = {
  readonly ok: boolean;
  readonly text: string;
  readonly config: AgyRtkConfig;
};

export type RtkBinCapabilities = {
  readonly bin: string;
  readonly mtimeMs: number;
  readonly size: number;
  readonly version: string;
  readonly isRtkTokenKiller: boolean;
  readonly hasAntigravityHook: boolean;
  readonly hasRewrite: boolean;
  readonly hasLlmProxy: boolean;
};

const CONFIG_KEY_SET: ReadonlySet<string> = new Set<string>(CONFIG_KEYS);
const BOOLEAN_KEY_SET: ReadonlySet<ConfigKey> = new Set<ConfigKey>([
  'rewrite_enabled', 'session_health', 'session_awareness', 'off_path_shim',
]);

const SURFACE_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'] as const;

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 2_000;
const LOCK_BACKOFF_MIN_MS = 15;
const LOCK_BACKOFF_MAX_MS = 35;
const MIN_HOOK_TIMEOUT_MS = 200;
const MAX_HOOK_TIMEOUT_MS = 9000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return undefined;
  }
  return typeof err.code === 'string' ? err.code : undefined;
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function unlinkIgnoringMissing(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch (err) {
    if (getErrorCode(err) !== 'ENOENT') {
      throw err;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isConfigKey(key: string): key is ConfigKey {
  return CONFIG_KEY_SET.has(key);
}

function isBooleanConfigKey(key: ConfigKey): key is BooleanConfigKey {
  return BOOLEAN_KEY_SET.has(key);
}

function isAwarenessLevel(value: unknown): value is AwarenessLevel {
  return value === 'default' || value === 'high' || value === 'full';
}

function isValidRtkBin(value: unknown): value is string {
  if (typeof value !== 'string' || value.includes('\0')) {
    return false;
  }
  return value === '' || (value.trim().length > 0 && path.isAbsolute(value));
}

function isValidHookTimeout(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_HOOK_TIMEOUT_MS && value <= MAX_HOOK_TIMEOUT_MS;
}

function assignConfigValue(target: MutableConfig, key: ConfigKey, value: unknown): string | undefined {
  if (isBooleanConfigKey(key)) {
    if (typeof value !== 'boolean') {
      return `invalid value for ${key}: expected boolean`;
    }
    target[key] = value;
    return undefined;
  }
  if (key === 'awareness_level') {
    if (!isAwarenessLevel(value)) {
      return `invalid value for awareness_level: expected default, high, or full`;
    }
    target.awareness_level = value;
    return undefined;
  }
  if (key === 'rtk_bin') {
    if (!isValidRtkBin(value)) {
      return `invalid value for rtk_bin: expected empty string or absolute path`;
    }
    target.rtk_bin = value;
    return undefined;
  }
  if (!isValidHookTimeout(value)) {
    return `invalid value for hook_timeout_ms: expected integer in ${MIN_HOOK_TIMEOUT_MS}..${MAX_HOOK_TIMEOUT_MS}`;
  }
  target.hook_timeout_ms = value;
  return undefined;
}

export function parseConfig(raw: unknown): ConfigParseResult {
  if (raw === undefined) {
    return { config: { ...DEFAULT_CONFIG }, issues: [] };
  }
  if (!isPlainObject(raw)) {
    return { config: { ...DEFAULT_CONFIG }, issues: ['config root must be a JSON object'] };
  }
  const config: MutableConfig = { ...DEFAULT_CONFIG };
  const issues: string[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!isConfigKey(key)) {
      issues.push(`unknown config key: ${key}`);
      continue;
    }
    const issue = assignConfigValue(config, key, value);
    if (issue !== undefined) {
      issues.push(issue);
    }
  }
  return { config, issues };
}

function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  const home = env['HOME']?.trim();
  if (home) {
    return home;
  }
  const userProfile = env['USERPROFILE']?.trim();
  return userProfile || homedir();
}

function readConfigMtime(dir: string): number | undefined {
  try {
    const st = statSync(path.join(dir, 'config.json'));
    return st.isFile() ? st.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicitDir = env['AGY_RTK_DATA_DIR']?.trim();
  if (explicitDir) {
    return explicitDir;
  }
  const pluginData = env['PLUGIN_DATA']?.trim();
  if (pluginData) {
    return pluginData;
  }
  const home = resolveHomeDir(env);
  const candidates = SURFACE_DIRS.map((surface) =>
    path.join(home, '.gemini', surface, 'plugin_data', PLUGIN_NAME),
  );
  let bestDir: string | undefined;
  let bestMtime = Number.NEGATIVE_INFINITY;
  for (const dir of candidates) {
    const mtime = readConfigMtime(dir);
    if (mtime !== undefined && mtime > bestMtime) {
      bestMtime = mtime;
      bestDir = dir;
    }
  }
  return bestDir ?? path.join(home, '.gemini', SURFACE_DIRS[0], 'plugin_data', PLUGIN_NAME);
}

async function tryAcquireLockOnce(lockPath: string): Promise<boolean> {
  try {
    const handle = await open(lockPath, 'wx', 0o600);
    try {
      await handle.writeFile(`${process.pid}\n`, 'utf8');
      await handle.close();
      return true;
    } catch (err) {
      await handle.close().catch(() => undefined);
      await unlinkIgnoringMissing(lockPath).catch(() => undefined);
      throw err;
    }
  } catch (err) {
    if (getErrorCode(err) === 'EEXIST') {
      return false;
    }
    throw err;
  }
}

async function waitOrEvictLock(lockPath: string, deadline: number): Promise<void> {
  try {
    const st = await stat(lockPath);
    if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      await unlinkIgnoringMissing(lockPath);
      return;
    }
  } catch (err) {
    if (getErrorCode(err) === 'ENOENT') {
      return;
    }
    throw err;
  }

  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new Error(`Timed out acquiring lock: ${lockPath}`);
  }
  const jitter =
    LOCK_BACKOFF_MIN_MS +
    Math.floor(Math.random() * (LOCK_BACKOFF_MAX_MS - LOCK_BACKOFF_MIN_MS + 1));
  await sleep(Math.min(remaining, jitter));
}

export async function withFileLock<T>(lockPath: string, work: () => Promise<T>): Promise<T> {
  await mkdir(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (!(await tryAcquireLockOnce(lockPath))) {
    await waitOrEvictLock(lockPath, deadline);
  }
  try {
    return await work();
  } finally {
    await unlinkIgnoringMissing(lockPath);
  }
}

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) {
    throw new TypeError('Value is not JSON-serializable');
  }
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmpPath, `${serialized}\n`, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlinkIgnoringMissing(tmpPath).catch(() => undefined);
    throw err;
  }
}

export async function loadConfig(dataDir: string): Promise<ConfigParseResult> {
  const configPath = path.join(dataDir, 'config.json');
  let rawText: string;
  try {
    rawText = await readFile(configPath, 'utf8');
  } catch (err) {
    if (getErrorCode(err) === 'ENOENT') {
      return { config: { ...DEFAULT_CONFIG }, issues: [] };
    }
    return { config: { ...DEFAULT_CONFIG }, issues: [`failed to read config.json: ${formatErrorMessage(err)}`] };
  }
  try {
    return parseConfig(JSON.parse(rawText));
  } catch (err) {
    return { config: { ...DEFAULT_CONFIG }, issues: [`failed to parse config.json: ${formatErrorMessage(err)}`] };
  }
}

async function readSanitizedRawConfig(configPath: string): Promise<Record<string, unknown>> {
  let rawText: string;
  try {
    rawText = await readFile(configPath, 'utf8');
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {};
  }
  if (!isPlainObject(parsed)) {
    return {};
  }
  const clean: Record<string, unknown> = {};
  const scratch: MutableConfig = { ...DEFAULT_CONFIG };
  for (const [key, value] of Object.entries(parsed)) {
    if (isConfigKey(key) && assignConfigValue(scratch, key, value) === undefined) {
      clean[key] = scratch[key];
    }
  }
  return clean;
}

type CoerceResult =
  | { readonly ok: true; readonly value: AgyRtkConfig[ConfigKey] }
  | { readonly ok: false; readonly error: string };

function coerceBooleanCli(key: BooleanConfigKey, rawValue: string): CoerceResult {
  const normalized = rawValue.trim().toLowerCase();
  if (normalized === 'true') {
    return { ok: true, value: true };
  }
  if (normalized === 'false') {
    return { ok: true, value: false };
  }
  return { ok: false, error: `invalid value for ${key}: expected true or false` };
}

function coerceRtkBinCli(rawValue: string): CoerceResult {
  if (rawValue === '') {
    return { ok: true, value: '' };
  }
  const trimmed = rawValue.trim();
  if (trimmed.length > 0 && path.isAbsolute(trimmed) && !trimmed.includes('\0')) {
    return { ok: true, value: trimmed };
  }
  return { ok: false, error: 'invalid value for rtk_bin: expected empty string or absolute path' };
}

function coerceTimeoutCli(rawValue: string): CoerceResult {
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

function coerceCliValue(key: ConfigKey, rawValue: string): CoerceResult {
  if (isBooleanConfigKey(key)) {
    return coerceBooleanCli(key, rawValue);
  }
  if (key === 'awareness_level') {
    const trimmed = rawValue.trim();
    if (!isAwarenessLevel(trimmed)) {
      return { ok: false, error: 'invalid value for awareness_level: expected default, high, or full' };
    }
    return { ok: true, value: trimmed };
  }
  if (key === 'rtk_bin') {
    return coerceRtkBinCli(rawValue);
  }
  return coerceTimeoutCli(rawValue);
}

type SetValidationResult =
  | { readonly ok: true; readonly key: ConfigKey; readonly value: AgyRtkConfig[ConfigKey] }
  | { readonly ok: false; readonly error: string };

function validateSetRequest(key?: string, rawValue?: string): SetValidationResult {
  if (key === undefined || !isConfigKey(key)) {
    return {
      ok: false,
      error: key === undefined ? 'missing config key' : `unknown config key: ${key}`,
    };
  }
  if (rawValue === undefined) {
    return { ok: false, error: `missing value for config key: ${key}` };
  }
  const coerced = coerceCliValue(key, rawValue);
  return coerced.ok ? { ok: true, key, value: coerced.value } : coerced;
}

function formatAllConfigText(config: AgyRtkConfig, issues: readonly string[]): string {
  const lines = CONFIG_KEYS.map((k) => `${k} = ${JSON.stringify(config[k])}`);
  if (issues.length > 0) {
    lines.push('issues:');
    for (const issue of issues) {
      lines.push(`- ${issue}`);
    }
  }
  return lines.join('\n');
}

async function executeConfigGet(dataDir: string, key?: string): Promise<ConfigActionResult> {
  const { config, issues } = await loadConfig(dataDir);
  if (key === undefined) {
    return { ok: true, text: formatAllConfigText(config, issues), config };
  }
  if (!isConfigKey(key)) {
    return { ok: false, text: `unknown config key: ${key}`, config };
  }
  return { ok: true, text: `${key} = ${JSON.stringify(config[key])}`, config };
}

async function executeConfigSet(
  dataDir: string,
  key?: string,
  rawValue?: string,
): Promise<ConfigActionResult> {
  const validated = validateSetRequest(key, rawValue);
  if (!validated.ok) {
    const { config } = await loadConfig(dataDir);
    return { ok: false, text: validated.error, config };
  }
  const configPath = path.join(dataDir, 'config.json');
  const lockPath = path.join(dataDir, 'config.json.lock');
  return withFileLock(lockPath, async () => {
    const next = await readSanitizedRawConfig(configPath);
    next[validated.key] = validated.value;
    await atomicWriteJson(configPath, next);
    const { config } = parseConfig(next);
    return { ok: true, text: `${validated.key} = ${JSON.stringify(config[validated.key])}`, config };
  });
}

async function executeConfigReset(dataDir: string, key?: string): Promise<ConfigActionResult> {
  if (key !== undefined && !isConfigKey(key)) {
    const { config } = await loadConfig(dataDir);
    return { ok: false, text: `unknown config key: ${key}`, config };
  }
  const configPath = path.join(dataDir, 'config.json');
  const lockPath = path.join(dataDir, 'config.json.lock');
  return withFileLock(lockPath, async () => {
    if (key === undefined) {
      await atomicWriteJson(configPath, {});
      return { ok: true, text: 'reset all config keys to defaults', config: { ...DEFAULT_CONFIG } };
    }
    const next = await readSanitizedRawConfig(configPath);
    delete next[key];
    await atomicWriteJson(configPath, next);
    const { config } = parseConfig(next);
    return { ok: true, text: `${key} = ${JSON.stringify(config[key])}`, config };
  });
}

export async function executeConfigAction(
  dataDir: string,
  action: 'get' | 'set' | 'reset',
  key?: string,
  rawValue?: string,
): Promise<ConfigActionResult> {
  switch (action) {
    case 'get': return executeConfigGet(dataDir, key);
    case 'set': return executeConfigSet(dataDir, key, rawValue);
    case 'reset': return executeConfigReset(dataDir, key);
  }
}

type BinFlags = {
  readonly isRtkTokenKiller: boolean;
  readonly hasAntigravityHook: boolean;
  readonly hasRewrite: boolean;
  readonly hasLlmProxy: boolean;
};

function parseBinFlags(raw: Record<string, unknown>): BinFlags | null {
  const isRtkTokenKiller = raw['isRtkTokenKiller'];
  const hasAntigravityHook = raw['hasAntigravityHook'];
  const hasRewrite = raw['hasRewrite'];
  const hasLlmProxy = raw['hasLlmProxy'];
  if (
    typeof isRtkTokenKiller !== 'boolean' ||
    typeof hasAntigravityHook !== 'boolean' ||
    typeof hasRewrite !== 'boolean' ||
    typeof hasLlmProxy !== 'boolean'
  ) {
    return null;
  }
  return { isRtkTokenKiller, hasAntigravityHook, hasRewrite, hasLlmProxy };
}

function parseBinMeta(
  raw: Record<string, unknown>,
): { readonly bin: string; readonly version: string; readonly mtimeMs: number; readonly size: number } | null {
  const bin = raw['bin'];
  const version = raw['version'];
  const mtimeMs = raw['mtimeMs'];
  const size = raw['size'];
  if (typeof bin !== 'string' || typeof version !== 'string') {
    return null;
  }
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) {
    return null;
  }
  if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
    return null;
  }
  return { bin, version, mtimeMs, size };
}

function parseBinCapabilities(raw: unknown): RtkBinCapabilities | null {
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

export async function readBinCache(
  dataDir: string,
  bin: string,
  statInfo: { readonly mtimeMs: number; readonly size: number },
): Promise<RtkBinCapabilities | null> {
  try {
    const rawText = await readFile(path.join(dataDir, 'bin-cache.json'), 'utf8');
    const parsed: unknown = JSON.parse(rawText);
    const caps = parseBinCapabilities(parsed);
    if (caps === null) {
      return null;
    }
    const matches =
      caps.bin === bin && caps.mtimeMs === statInfo.mtimeMs && caps.size === statInfo.size;
    return matches ? caps : null;
  } catch {
    return null;
  }
}

export async function writeBinCache(dataDir: string, caps: RtkBinCapabilities): Promise<void> {
  try {
    await atomicWriteJson(path.join(dataDir, 'bin-cache.json'), caps);
  } catch {
    // Best-effort cache write: hooks remain fail-open on read-only storage.
  }
}
