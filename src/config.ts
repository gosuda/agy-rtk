import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import {
  atomicWriteJson,
  formatErrorMessage,
  getErrorCode,
  isNulFreeAbsolutePath,
  isPlainObject,
  isValidRtkBasename,
  PLUGIN_NAME,
  resolveHomeDir,
  resolveValidatedEnvDir,
  SURFACE_DIRS,
  withFileLock,
} from './shared';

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

const MIN_HOOK_TIMEOUT_MS = 200;
const MAX_HOOK_TIMEOUT_MS = 9000;
const BIN_CACHE_VERSION = 2;
const MAX_BIN_CACHE_ENTRIES = 8;
const RTK_BIN_ERROR =
  'invalid value for rtk_bin: expected empty string or absolute path to an executable named rtk';

export function isConfigKey(key: string): key is ConfigKey {
  return CONFIG_KEY_SET.has(key);
}

function isBooleanConfigKey(key: ConfigKey): key is BooleanConfigKey {
  return BOOLEAN_KEY_SET.has(key);
}

function isAwarenessLevel(value: unknown): value is AwarenessLevel {
  return value === 'default' || value === 'high' || value === 'full';
}

function isValidRtkBin(value: unknown, platform: string = process.platform): value is string {
  if (typeof value !== 'string' || value !== value.trim()) {
    return false;
  }
  if (value === '') {
    return true;
  }
  return isNulFreeAbsolutePath(value, platform) && isValidRtkBasename(value, platform);
}

function isValidHookTimeout(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= MIN_HOOK_TIMEOUT_MS &&
    value <= MAX_HOOK_TIMEOUT_MS
  );
}

function assignConfigValue(
  target: MutableConfig,
  key: ConfigKey,
  value: unknown,
  platform: string = process.platform,
): string | undefined {
  if (isBooleanConfigKey(key)) {
    if (typeof value !== 'boolean') {
      return `invalid value for ${key}: expected boolean`;
    }
    target[key] = value;
    return undefined;
  }
  if (key === 'awareness_level') {
    if (!isAwarenessLevel(value)) {
      return 'invalid value for awareness_level: expected default, high, or full';
    }
    target.awareness_level = value;
    return undefined;
  }
  if (key === 'rtk_bin') {
    if (!isValidRtkBin(value, platform)) {
      return RTK_BIN_ERROR;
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

export function parseConfig(raw: unknown, platform: string = process.platform): ConfigParseResult {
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
    const issue = assignConfigValue(config, key, value, platform);
    if (issue !== undefined) {
      issues.push(issue);
    }
  }
  return { config, issues };
}

function readConfigMtime(dir: string): number | undefined {
  try {
    const st = statSync(path.join(dir, 'config.json'));
    return st.isFile() ? st.mtimeMs : undefined;
  } catch {
    return undefined;
  }
}

export function resolveDataDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string {
  const explicitDir = resolveValidatedEnvDir(env, 'AGY_RTK_DATA_DIR', platform);
  if (explicitDir !== undefined) {
    return explicitDir;
  }
  const pluginData = resolveValidatedEnvDir(env, 'PLUGIN_DATA', platform);
  if (pluginData !== undefined) {
    return pluginData;
  }
  const home = resolveHomeDir(env, platform);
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

export async function loadConfig(
  dataDir: string,
  platform: string = process.platform,
): Promise<ConfigParseResult> {
  const configPath = path.join(dataDir, 'config.json');
  let rawText: string;
  try {
    rawText = await readFile(configPath, 'utf8');
  } catch (err) {
    if (getErrorCode(err) === 'ENOENT') {
      return { config: { ...DEFAULT_CONFIG }, issues: [] };
    }
    return {
      config: { ...DEFAULT_CONFIG },
      issues: [`failed to read config.json: ${formatErrorMessage(err)}`],
    };
  }
  try {
    return parseConfig(JSON.parse(rawText), platform);
  } catch (err) {
    return {
      config: { ...DEFAULT_CONFIG },
      issues: [`failed to parse config.json: ${formatErrorMessage(err)}`],
    };
  }
}

type RawConfigReadResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

async function readSanitizedRawConfig(
  configPath: string,
  platform: string = process.platform,
): Promise<RawConfigReadResult> {
  let rawText: string;
  try {
    rawText = await readFile(configPath, 'utf8');
  } catch (err) {
    if (getErrorCode(err) === 'ENOENT') {
      return { ok: true, data: {} };
    }
    return { ok: false, error: `failed to read config.json: ${formatErrorMessage(err)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { ok: false, error: `failed to parse config.json: ${formatErrorMessage(err)}` };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'config root must be a JSON object' };
  }
  const clean: Record<string, unknown> = {};
  const scratch: MutableConfig = { ...DEFAULT_CONFIG };
  for (const [key, value] of Object.entries(parsed)) {
    if (isConfigKey(key) && assignConfigValue(scratch, key, value, platform) === undefined) {
      clean[key] = scratch[key];
    }
  }
  return { ok: true, data: clean };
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

function coerceRtkBinCli(rawValue: string, platform: string = process.platform): CoerceResult {
  if (rawValue === '') {
    return { ok: true, value: '' };
  }
  const trimmed = rawValue.trim();
  if (trimmed !== '' && isValidRtkBin(trimmed, platform)) {
    return { ok: true, value: trimmed };
  }
  return { ok: false, error: RTK_BIN_ERROR };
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

function coerceCliValue(
  key: ConfigKey,
  rawValue: string,
  platform: string = process.platform,
): CoerceResult {
  if (isBooleanConfigKey(key)) {
    return coerceBooleanCli(key, rawValue);
  }
  if (key === 'awareness_level') {
    const trimmed = rawValue.trim();
    if (!isAwarenessLevel(trimmed)) {
      return {
        ok: false,
        error: 'invalid value for awareness_level: expected default, high, or full',
      };
    }
    return { ok: true, value: trimmed };
  }
  if (key === 'rtk_bin') {
    return coerceRtkBinCli(rawValue, platform);
  }
  return coerceTimeoutCli(rawValue);
}

type SetValidationResult =
  | { readonly ok: true; readonly key: ConfigKey; readonly value: AgyRtkConfig[ConfigKey] }
  | { readonly ok: false; readonly error: string };

function validateSetRequest(
  key?: string,
  rawValue?: string,
  platform: string = process.platform,
): SetValidationResult {
  if (key === undefined || !isConfigKey(key)) {
    return {
      ok: false,
      error: key === undefined ? 'missing config key' : `unknown config key: ${key}`,
    };
  }
  if (rawValue === undefined) {
    return { ok: false, error: `missing value for config key: ${key}` };
  }
  const coerced = coerceCliValue(key, rawValue, platform);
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

async function executeConfigGet(
  dataDir: string,
  key?: string,
  platform: string = process.platform,
): Promise<ConfigActionResult> {
  const { config, issues } = await loadConfig(dataDir, platform);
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
  platform: string = process.platform,
): Promise<ConfigActionResult> {
  const validated = validateSetRequest(key, rawValue, platform);
  if (!validated.ok) {
    const { config } = await loadConfig(dataDir, platform);
    return { ok: false, text: validated.error, config };
  }
  const configPath = path.join(dataDir, 'config.json');
  const lockPath = path.join(dataDir, 'config.json.lock');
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
      config,
    };
  });
}

async function executeConfigReset(
  dataDir: string,
  key?: string,
  platform: string = process.platform,
): Promise<ConfigActionResult> {
  if (key !== undefined && !isConfigKey(key)) {
    const { config } = await loadConfig(dataDir, platform);
    return { ok: false, text: `unknown config key: ${key}`, config };
  }
  const configPath = path.join(dataDir, 'config.json');
  const lockPath = path.join(dataDir, 'config.json.lock');
  return withFileLock(lockPath, async () => {
    if (key === undefined) {
      await atomicWriteJson(configPath, {});
      return { ok: true, text: 'reset all config keys to defaults', config: { ...DEFAULT_CONFIG } };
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

export async function executeConfigAction(
  dataDir: string,
  action: 'get' | 'set' | 'reset',
  key?: string,
  rawValue?: string,
  platform: string = process.platform,
): Promise<ConfigActionResult> {
  switch (action) {
    case 'get':
      return executeConfigGet(dataDir, key, platform);
    case 'set':
      return executeConfigSet(dataDir, key, rawValue, platform);
    case 'reset':
      return executeConfigReset(dataDir, key, platform);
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
): {
  readonly bin: string;
  readonly version: string;
  readonly mtimeMs: number;
  readonly size: number;
} | null {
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

function parseBinCacheEntries(raw: unknown): readonly RtkBinCapabilities[] {
  if (!isPlainObject(raw) || raw['version'] !== BIN_CACHE_VERSION) {
    return [];
  }
  const list = raw['entries'];
  if (!Array.isArray(list)) {
    return [];
  }
  const parsed: RtkBinCapabilities[] = [];
  for (const item of list) {
    const caps = parseBinCapabilities(item);
    if (caps !== null) {
      parsed.push(caps);
    }
  }
  return parsed;
}

async function readBinCacheEntries(dataDir: string): Promise<readonly RtkBinCapabilities[]> {
  try {
    const rawText = await readFile(path.join(dataDir, 'bin-cache.json'), 'utf8');
    return parseBinCacheEntries(JSON.parse(rawText));
  } catch {
    return [];
  }
}

export async function readBinCache(
  dataDir: string,
  bin: string,
  statInfo: { readonly mtimeMs: number; readonly size: number },
): Promise<RtkBinCapabilities | null> {
  const entries = await readBinCacheEntries(dataDir);
  for (const caps of entries) {
    if (caps.bin === bin && caps.mtimeMs === statInfo.mtimeMs && caps.size === statInfo.size) {
      return caps;
    }
  }
  return null;
}

export async function writeBinCache(dataDir: string, caps: RtkBinCapabilities): Promise<void> {
  try {
    const existing = await readBinCacheEntries(dataDir);
    const nextEntries = [caps, ...existing.filter((entry) => entry.bin !== caps.bin)].slice(
      0,
      MAX_BIN_CACHE_ENTRIES,
    );
    await atomicWriteJson(path.join(dataDir, 'bin-cache.json'), {
      version: BIN_CACHE_VERSION,
      entries: nextEntries,
    });
  } catch {
    return;
  }
}
