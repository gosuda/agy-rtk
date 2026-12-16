import { execFile, type ExecFileException, type ExecFileOptions } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import * as path from 'node:path';
import {
  readBinCache,
  writeBinCache,
  type AgyRtkConfig,
  type RtkBinCapabilities,
} from './config';
import {
  formatErrorMessage,
  getEnvValue,
  remainingBudgetMs,
  resolveHomeDir,
  resolveValidatedEnvDir,
  sanitizeTerminalText,
} from './shared';

export type RtkResolutionSource = 'PATH' | 'RTK_BIN' | 'config.rtk_bin' | 'fallback';

export type ResolvedRtk = {
  readonly bin: string;
  readonly source: RtkResolutionSource;
  readonly onPath: boolean;
};

export type RtkResolveResult = {
  readonly resolved: ResolvedRtk | null;
  readonly rejectedOverride: string | null;
};

export type ExecSubprocessOptions = {
  readonly stdinText?: string | undefined;
  readonly cwd?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxBuffer?: number | undefined;
};

export type ExecSubprocessResult = {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly spawnError: string | null;
  readonly stdout: string;
  readonly stderr: string;
};

export type EnsureCapabilitiesOptions = {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly deadlineMs?: number | undefined;
};

const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;
const PROBE_TIMEOUT_CAP_MS = 3000;
const MAX_VERSION_LENGTH = 64;
const WIN_PATHEXT_TOKEN_RE = /^\.[a-z0-9]+$/i;
const WIN_ALLOWED_PATHEXT: ReadonlySet<string> = new Set(['.EXE', '.COM']);
const WIN_DEFAULT_EXTS: readonly string[] = ['.EXE', '.COM'];
const POSIX_SYSTEM_BIN_DIRS: readonly string[] = [
  '/home/linuxbrew/.linuxbrew/bin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
];

function parseValidPathext(raw: string): string[] {
  const valid: string[] = [];
  for (const token of raw.split(';')) {
    const upper = token.trim().toUpperCase();
    if (WIN_PATHEXT_TOKEN_RE.test(upper) && WIN_ALLOWED_PATHEXT.has(upper) && !valid.includes(upper)) {
      valid.push(upper);
    }
  }
  return valid;
}

function getExtensions(env: NodeJS.ProcessEnv, platform: string): readonly string[] {
  if (platform !== 'win32') {
    return [''];
  }
  const parsed = parseValidPathext(getEnvValue(env, 'PATHEXT', platform) ?? '');
  const baseList = parsed.length > 0 ? parsed : WIN_DEFAULT_EXTS;
  if (process.platform === 'win32') {
    return baseList;
  }
  const expanded: string[] = [];
  for (const ext of baseList) {
    expanded.push(ext, ext.toLowerCase());
  }
  return expanded;
}

function isExecutableFile(filePath: string, platform: string): boolean {
  try {
    if (!statSync(filePath).isFile()) {
      return false;
    }
    if (platform !== 'win32') {
      accessSync(filePath, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findExecutableInDir(
  dir: string,
  extensions: readonly string[],
  platform: string,
): string | null {
  for (const ext of extensions) {
    const candidate = path.join(dir, `rtk${ext}`);
    if (isExecutableFile(candidate, platform)) {
      return candidate;
    }
  }
  return null;
}

function normalizeDirKey(dir: string, platform: string): string {
  return platform === 'win32' ? path.win32.normalize(dir).toLowerCase() : path.posix.normalize(dir);
}

function normalizeFilePathForCompare(filePath: string, platform: string): string {
  return platform === 'win32'
    ? path.win32.normalize(filePath).toLowerCase()
    : path.posix.normalize(filePath);
}

function isSameBinaryPath(a: string, b: string, platform: string): boolean {
  if (normalizeFilePathForCompare(a, platform) === normalizeFilePathForCompare(b, platform)) {
    return true;
  }
  try {
    return (
      normalizeFilePathForCompare(realpathSync(a), platform) ===
      normalizeFilePathForCompare(realpathSync(b), platform)
    );
  } catch {
    return false;
  }
}

function isValidOverrideCandidate(
  candidate: string,
  extensions: readonly string[],
  platform: string,
): boolean {
  if (candidate.includes('\0')) {
    return false;
  }
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  if (!pathMod.isAbsolute(candidate)) {
    return false;
  }
  const base = pathMod.basename(candidate);
  const nameMatches =
    platform === 'win32'
      ? extensions.some((ext) => base.toLowerCase() === `rtk${ext.toLowerCase()}`)
      : base === 'rtk';
  return nameMatches && isExecutableFile(candidate, platform);
}

type PathScanResult = {
  readonly bin: string | null;
  readonly safeOnPath: boolean;
  readonly scannedDirs: ReadonlySet<string>;
};

type NormalizedSegment = {
  readonly dir: string | null;
  readonly unsafe: boolean;
};

function normalizePosixPathSegment(rawSegment: string): NormalizedSegment {
  if (rawSegment === '' || rawSegment.includes('\0') || !path.posix.isAbsolute(rawSegment)) {
    return { dir: null, unsafe: true };
  }
  return { dir: rawSegment, unsafe: false };
}

function normalizeWinPathSegment(rawSegment: string): NormalizedSegment {
  let cleaned = rawSegment.trim();
  if (cleaned.length >= 2 && cleaned.startsWith('"') && cleaned.endsWith('"')) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (cleaned === '') {
    return { dir: null, unsafe: false };
  }
  if (cleaned.includes('\0') || !path.win32.isAbsolute(cleaned)) {
    return { dir: null, unsafe: true };
  }
  return { dir: cleaned, unsafe: false };
}

function normalizePathSegment(rawSegment: string, platform: string): NormalizedSegment {
  return platform === 'win32'
    ? normalizeWinPathSegment(rawSegment)
    : normalizePosixPathSegment(rawSegment);
}

function scanPathForRtk(
  env: NodeJS.ProcessEnv,
  extensions: readonly string[],
  platform: string,
): PathScanResult {
  const scannedDirs = new Set<string>();
  const raw = getEnvValue(env, 'PATH', platform);
  if (raw === undefined || raw === '') {
    return { bin: null, safeOnPath: false, scannedDirs };
  }
  const delim = platform === 'win32' ? ';' : ':';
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

function resolveOverrideCandidate(
  env: NodeJS.ProcessEnv,
  config: AgyRtkConfig,
  extensions: readonly string[],
  pathScan: PathScanResult,
  platform: string,
): RtkResolveResult {
  const candidates: ReadonlyArray<{
    readonly source: 'RTK_BIN' | 'config.rtk_bin';
    readonly value: string;
  }> = [
    { source: 'RTK_BIN', value: getEnvValue(env, 'RTK_BIN', platform)?.trim() ?? '' },
    { source: 'config.rtk_bin', value: config.rtk_bin.trim() },
  ];
  const rejections: string[] = [];
  for (const { source, value } of candidates) {
    if (value === '') {
      continue;
    }
    if (!isValidOverrideCandidate(value, extensions, platform)) {
      rejections.push(
        `${source}=${value} ignored (must be an absolute path to an executable file named rtk)`,
      );
      continue;
    }
    const onPath =
      pathScan.safeOnPath &&
      pathScan.bin !== null &&
      isSameBinaryPath(pathScan.bin, value, platform);
    return {
      resolved: { bin: value, source, onPath },
      rejectedOverride: rejections.length > 0 ? rejections.join('; ') : null,
    };
  }
  return {
    resolved: null,
    rejectedOverride: rejections.length > 0 ? rejections.join('; ') : null,
  };
}

function collectFallbackDirs(env: NodeJS.ProcessEnv, platform: string): readonly string[] {
  const home = resolveHomeDir(env, platform);
  const dirs = [path.join(home, '.cargo', 'bin'), path.join(home, '.local', 'bin')];
  if (platform !== 'win32') {
    dirs.push(...POSIX_SYSTEM_BIN_DIRS);
    return dirs;
  }
  const localApp = resolveValidatedEnvDir(env, 'LOCALAPPDATA', platform);
  if (localApp !== undefined) {
    dirs.push(path.join(localApp, 'cargo', 'bin'));
  }
  for (const varName of ['ProgramFiles', 'ProgramFiles(x86)']) {
    const val = resolveValidatedEnvDir(env, varName, platform);
    if (val !== undefined) {
      dirs.push(path.join(val, 'rtk'));
    }
  }
  return dirs;
}

export function resolveRtkBinary(
  env: NodeJS.ProcessEnv,
  config: AgyRtkConfig,
  platform: string = process.platform,
): RtkResolveResult {
  const extensions = getExtensions(env, platform);
  const pathScan = scanPathForRtk(env, extensions, platform);

  const override = resolveOverrideCandidate(env, config, extensions, pathScan, platform);
  if (override.resolved !== null) {
    return override;
  }

  if (pathScan.bin !== null) {
    return {
      resolved: { bin: pathScan.bin, source: 'PATH', onPath: pathScan.safeOnPath },
      rejectedOverride: override.rejectedOverride,
    };
  }

  const seenFallback = new Set<string>(pathScan.scannedDirs);
  for (const dir of collectFallbackDirs(env, platform)) {
    const key = normalizeDirKey(dir, platform);
    if (seenFallback.has(key)) {
      continue;
    }
    seenFallback.add(key);
    const match = findExecutableInDir(dir, extensions, platform);
    if (match !== null) {
      return {
        resolved: { bin: match, source: 'fallback', onPath: false },
        rejectedOverride: override.rejectedOverride,
      };
    }
  }

  return { resolved: null, rejectedOverride: override.rejectedOverride };
}

function isExecTimeout(err: ExecFileException, timeoutMs: number | undefined): boolean {
  return (
    err.killed === true &&
    timeoutMs !== undefined &&
    timeoutMs > 0 &&
    err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
  );
}

function classifyExecOutcome(
  err: ExecFileException | null,
  timeoutMs: number | undefined,
  stdout: string,
  stderr: string,
): ExecSubprocessResult {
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
      stderr,
    };
  }
  if (typeof err.code === 'number') {
    return {
      exitCode: err.code,
      signal: err.signal ?? null,
      timedOut: false,
      spawnError: null,
      stdout,
      stderr,
    };
  }
  if (err.signal) {
    return { exitCode: null, signal: err.signal, timedOut: false, spawnError: null, stdout, stderr };
  }
  return {
    exitCode: null,
    signal: null,
    timedOut: false,
    spawnError: err.message || String(err.code ?? 'spawn failed'),
    stdout,
    stderr,
  };
}

export function execSubprocess(
  bin: string,
  args: readonly string[],
  options: ExecSubprocessOptions = {},
): Promise<ExecSubprocessResult> {
  return new Promise((resolve) => {
    const execOpts: ExecFileOptions = {
      encoding: 'utf8',
      maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
      windowsHide: true,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
    };
    try {
      const child = execFile(bin, args, execOpts, (err, stdout, stderr) => {
        resolve(classifyExecOutcome(err, options.timeoutMs, stdout, stderr));
      });
      if (child.stdin !== null) {
        child.stdin.on('error', () => undefined);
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
        stdout: '',
        stderr: '',
      });
    }
  });
}

type TokenKillerFlags = {
  readonly hasAntigravityHook: boolean;
  readonly hasRewrite: boolean;
  readonly hasLlmProxy: boolean;
};

function isProbeTransientFailure(res: ExecSubprocessResult): boolean {
  return res.timedOut || res.spawnError !== null || res.signal !== null;
}

function normalizeVersion(stdout: string): string {
  const firstLine = stdout.split(/\r?\n/, 1)[0] ?? '';
  const cleaned = sanitizeTerminalText(firstLine).trim().replace(/^rtk\s+/i, '');
  if (cleaned === '') {
    return 'unknown';
  }
  return cleaned.length > MAX_VERSION_LENGTH ? cleaned.slice(0, MAX_VERSION_LENGTH) : cleaned;
}

async function probeTokenKillerFlags(
  bin: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv | undefined,
): Promise<TokenKillerFlags | null> {
  const probeOpts: ExecSubprocessOptions = { timeoutMs, ...(env !== undefined ? { env } : {}) };
  const [agyRes, rewriteRes, proxyRes] = await Promise.all([
    execSubprocess(bin, ['hook', 'antigravity', '--help'], probeOpts),
    execSubprocess(bin, ['rewrite', '--help'], probeOpts),
    execSubprocess(bin, ['llm-proxy', '--help'], probeOpts),
  ]);
  if ([agyRes, rewriteRes, proxyRes].some(isProbeTransientFailure)) {
    return null;
  }
  return {
    hasAntigravityHook: agyRes.exitCode === 0,
    hasRewrite: rewriteRes.exitCode === 0,
    hasLlmProxy: proxyRes.exitCode === 0,
  };
}

async function statBinaryFile(
  bin: string,
): Promise<{ readonly mtimeMs: number; readonly size: number } | null> {
  try {
    const st = await stat(bin);
    return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
  } catch {
    return null;
  }
}

async function probeCapabilities(
  bin: string,
  probeCap: number,
  options?: EnsureCapabilitiesOptions,
): Promise<{ readonly version: string; readonly isRtkTokenKiller: boolean; readonly flags: TokenKillerFlags } | null> {
  const wave1Timeout = remainingBudgetMs(probeCap, options?.deadlineMs);
  if (wave1Timeout <= 0) {
    return null;
  }
  const wave1Opts: ExecSubprocessOptions = {
    timeoutMs: wave1Timeout,
    ...(options?.env !== undefined ? { env: options.env } : {}),
  };
  const [verRes, gainRes] = await Promise.all([
    execSubprocess(bin, ['--version'], wave1Opts),
    execSubprocess(bin, ['gain', '--help'], wave1Opts),
  ]);
  if (isProbeTransientFailure(verRes) || isProbeTransientFailure(gainRes)) {
    return null;
  }
  const isRtkTokenKiller = gainRes.exitCode === 0;
  if (!isRtkTokenKiller) {
    return {
      version: normalizeVersion(verRes.stdout),
      isRtkTokenKiller: false,
      flags: { hasAntigravityHook: false, hasRewrite: false, hasLlmProxy: false },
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

export async function ensureRtkCapabilities(
  dataDir: string,
  bin: string,
  timeoutMs: number,
  options?: EnsureCapabilitiesOptions,
): Promise<RtkBinCapabilities | null> {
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
  const caps: RtkBinCapabilities = {
    bin,
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    version: probed.version,
    isRtkTokenKiller: probed.isRtkTokenKiller,
    hasAntigravityHook: probed.flags.hasAntigravityHook,
    hasRewrite: probed.flags.hasRewrite,
    hasLlmProxy: probed.flags.hasLlmProxy,
  };
  await writeBinCache(dataDir, caps);
  return caps;
}
