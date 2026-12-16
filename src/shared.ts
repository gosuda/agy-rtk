import { randomBytes } from 'node:crypto';
import { realpathSync, type Stats } from 'node:fs';
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_NAME = 'agy-rtk';
export const PLUGIN_VERSION = '0.1.0';
export const SURFACE_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'] as const;
export const HOOK_BUDGET_MS = 8500;

export type FileLockOptions = {
  readonly timeoutMs?: number | undefined;
  readonly staleMs?: number | undefined;
};

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 2_000;
const LOCK_BACKOFF_MIN_MS = 15;
const LOCK_BACKOFF_MAX_MS = 35;

const ANSI_ESCAPE_RE =
  /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const WHITESPACE_CONTROL_RE = /[\r\n\t]+/g;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/g;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function getErrorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) {
    return undefined;
  }
  return typeof err.code === 'string' ? err.code : undefined;
}

export function formatErrorMessage(err: unknown): string {
  return Error.isError(err) ? err.message : String(err);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function remainingBudgetMs(capMs: number, deadlineMs: number | undefined): number {
  if (deadlineMs === undefined) {
    return capMs;
  }
  return Math.min(capMs, Math.floor(deadlineMs - performance.now()));
}

export function getEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: string = process.platform,
): string | undefined {
  const direct = env[name];
  if (direct !== undefined || platform !== 'win32') {
    return direct;
  }
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) {
      return env[key];
    }
  }
  return undefined;
}

export function isNulFreeAbsolutePath(value: string, platform: string = process.platform): boolean {
  if (value === '' || value.includes('\0')) {
    return false;
  }
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  return pathMod.isAbsolute(value);
}

export function resolveValidatedEnvDir(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: string = process.platform,
): string | undefined {
  const raw = getEnvValue(env, name, platform);
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return isNulFreeAbsolutePath(trimmed, platform) ? trimmed : undefined;
}

export function resolveHomeDir(
  env: NodeJS.ProcessEnv,
  platform: string = process.platform,
): string {
  const home = resolveValidatedEnvDir(env, 'HOME', platform);
  if (home !== undefined) {
    return home;
  }
  const userProfile = resolveValidatedEnvDir(env, 'USERPROFILE', platform);
  return userProfile ?? homedir();
}

export function isValidRtkBasename(
  filePath: string,
  platform: string = process.platform,
): boolean {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const base = pathMod.basename(filePath);
  if (platform === 'win32') {
    const lower = base.toLowerCase();
    return lower === 'rtk.exe' || lower === 'rtk.com';
  }
  return base === 'rtk';
}

export function stripBom(text: string): string {
  return text.replace(/^\uFEFF+/, '');
}

export function parseJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = stripBom(raw).trim();
  if (cleaned === '') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(cleaned);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function pickNonEmptyString(
  obj: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim() !== '') {
      return val;
    }
  }
  return undefined;
}

export function isMainModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry === '') {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(metaUrl)) === realpathSync(path.resolve(entry));
  } catch {
    return false;
  }
}

export function sanitizeTerminalText(text: string): string {
  return text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(WHITESPACE_CONTROL_RE, ' ')
    .replace(CONTROL_CHAR_RE, '');
}

function longestBacktickRun(text: string): number {
  let maxRun = 0;
  let curRun = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') {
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

export function formatMarkdownCodeSpan(raw: string): string {
  const cleaned = sanitizeTerminalText(raw);
  const fence = '`'.repeat(longestBacktickRun(cleaned) + 1);
  const hasEdgeBacktick = cleaned.startsWith('`') || cleaned.endsWith('`');
  const hasWrappedSpace = cleaned.startsWith(' ') && cleaned.endsWith(' ') && cleaned.trim() !== '';
  return hasEdgeBacktick || hasWrappedSpace ? `${fence} ${cleaned} ${fence}` : `${fence}${cleaned}${fence}`;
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

async function lstatOrNull(filePath: string): Promise<Stats | null> {
  try {
    return await lstat(filePath);
  } catch (err) {
    if (getErrorCode(err) === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function tryAcquireLockOnce(lockPath: string, ownerToken: string): Promise<boolean> {
  try {
    const handle = await open(lockPath, 'wx', 0o600);
    try {
      await handle.writeFile(ownerToken, 'utf8');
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

function isLockStaleOrSymlink(st: Stats, staleMs: number): boolean {
  return st.isSymbolicLink() || Date.now() - st.mtimeMs > staleMs;
}

async function acquireEvictLock(evictPath: string, staleMs: number): Promise<boolean> {
  try {
    const handle = await open(evictPath, 'wx', 0o600);
    await handle.close().catch(() => undefined);
    return true;
  } catch (err) {
    if (getErrorCode(err) !== 'EEXIST') {
      throw err;
    }
    const evictStat = await lstatOrNull(evictPath);
    if (evictStat !== null && isLockStaleOrSymlink(evictStat, staleMs)) {
      await unlinkIgnoringMissing(evictPath);
    }
    return false;
  }
}

async function unlinkIfStillEvictable(
  lockPath: string,
  expected: Stats,
  staleMs: number,
): Promise<boolean> {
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

async function tryEvictStaleLock(
  lockPath: string,
  expected: Stats,
  staleMs: number,
): Promise<boolean> {
  const evictPath = `${lockPath}.evict`;
  if (!(await acquireEvictLock(evictPath, staleMs))) {
    return false;
  }
  try {
    return await unlinkIfStillEvictable(lockPath, expected, staleMs);
  } finally {
    await unlinkIgnoringMissing(evictPath).catch(() => undefined);
  }
}

async function backoffBeforeRetry(lockPath: string, deadline: number): Promise<void> {
  const remaining = deadline - performance.now();
  if (remaining <= 0) {
    throw new Error(`Timed out acquiring lock: ${lockPath}`);
  }
  const jitter =
    LOCK_BACKOFF_MIN_MS +
    Math.floor(Math.random() * (LOCK_BACKOFF_MAX_MS - LOCK_BACKOFF_MIN_MS + 1));
  await sleep(Math.min(remaining, jitter));
}

async function waitOrEvictLock(
  lockPath: string,
  deadline: number,
  staleMs: number,
): Promise<void> {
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

async function releaseOwnedLock(lockPath: string, ownerToken: string): Promise<void> {
  const st = await lstatOrNull(lockPath);
  if (st === null || !st.isFile()) {
    return;
  }
  try {
    const content = await readFile(lockPath, 'utf8');
    if (content === ownerToken) {
      await unlinkIgnoringMissing(lockPath);
    }
  } catch (err) {
    if (getErrorCode(err) !== 'ENOENT') {
      throw err;
    }
  }
}

export async function withFileLock<T>(
  lockPath: string,
  work: () => Promise<T>,
  options?: FileLockOptions,
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = options?.staleMs ?? LOCK_STALE_MS;
  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const ownerToken = `${process.pid}:${randomBytes(8).toString('hex')}\n`;
  const deadline = performance.now() + timeoutMs;
  while (!(await tryAcquireLockOnce(lockPath, ownerToken))) {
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

export async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  const serialized = JSON.stringify(value, null, 2);
  if (serialized === undefined) {
    throw new TypeError('Value is not JSON-serializable');
  }
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmpPath, `${serialized}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlinkIgnoringMissing(tmpPath).catch(() => undefined);
    throw err;
  }
}
