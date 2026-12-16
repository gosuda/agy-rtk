import { execFile, spawn, type ExecFileException, type ExecFileOptions } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import {
  loadConfig,
  readBinCache,
  resolveDataDir,
  writeBinCache,
  type AgyRtkConfig,
  type RtkBinCapabilities,
} from './config';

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

export type ShimResult =
  | { readonly ok: true; readonly command: string }
  | { readonly ok: false; readonly reason: 'off-path-unshimmed' };

export type PreToolUseResponse =
  | Readonly<Record<string, never>>
  | { readonly decision: 'deny'; readonly reason: string }
  | {
      readonly decision: 'allow';
      readonly reason: string;
      readonly overwrite: { readonly CommandLine: string };
    };

export type RunPreToolRewriteParams = {
  readonly rawPayload: string;
  readonly commandLine: string;
  readonly cwd?: string | undefined;
  readonly resolved: ResolvedRtk;
  readonly caps: RtkBinCapabilities;
  readonly config: AgyRtkConfig;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: string | undefined;
};

export type ProxyHealthStatus =
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'healthy'; readonly url: string }
  | { readonly kind: 'started'; readonly url: string }
  | { readonly kind: 'starting'; readonly url: string }
  | { readonly kind: 'foreign_listener'; readonly url: string }
  | { readonly kind: 'start_failed'; readonly url: string; readonly error: string };

const DEFAULT_MAX_BUFFER = 2 * 1024 * 1024;
const PROBE_TIMEOUT_CAP_MS = 3000;
const PROXY_HEALTH_TIMEOUT_MS = 150;
const PROXY_POLL_INTERVAL_MS = 50;
const PROXY_START_WAIT_MS = 700;
const WIN_DEFAULT_PATHEXT = '.EXE;.CMD;.BAT;.COM';
const REWRITE_ALLOW_REASON = 'Rewritten by agy-rtk for token optimization.';
const DEFAULT_DENY_REASON = 'Blocked by RTK permission rule';
const POSIX_SYSTEM_BIN_DIRS: readonly string[] = [
  '/home/linuxbrew/.linuxbrew/bin',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  '/usr/bin',
];
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '[::1]',
  '::1',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function getEnvValue(env: NodeJS.ProcessEnv, name: string, platform: string): string | undefined {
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

function getExtensions(env: NodeJS.ProcessEnv, platform: string): readonly string[] {
  if (platform !== 'win32') {
    return [''];
  }
  const raw = getEnvValue(env, 'PATHEXT', platform);
  const text = raw !== undefined && raw.trim() !== '' ? raw : WIN_DEFAULT_PATHEXT;
  const rawList = text
    .split(';')
    .map((ext) => ext.trim())
    .filter((ext) => ext !== '');
  const baseList = rawList.length > 0 ? rawList : ['.EXE', '.CMD', '.BAT', '.COM'];
  const expanded: string[] = [];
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

function getPathEntries(env: NodeJS.ProcessEnv, platform: string): readonly string[] {
  const raw = getEnvValue(env, 'PATH', platform);
  if (raw === undefined || raw.trim() === '') {
    return [];
  }
  const delim = platform === 'win32' ? ';' : ':';
  return raw
    .split(delim)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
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

function normalizeFilePathForCompare(filePath: string, platform: string): string {
  const trimmed = filePath.trim();
  if (platform === 'win32') {
    return path.win32.normalize(trimmed).toLowerCase();
  }
  return path.posix.normalize(trimmed);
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

type OverrideResolution = {
  readonly resolved: ResolvedRtk | null;
  readonly rejectedOverride: string | null;
};

function resolveOverrideCandidate(
  env: NodeJS.ProcessEnv,
  config: AgyRtkConfig,
  extensions: readonly string[],
  firstPathMatch: string | null,
  platform: string,
): OverrideResolution {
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
    const onPath = firstPathMatch !== null && isSameBinaryPath(firstPathMatch, value, platform);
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

function findFirstPathBinary(
  pathEntries: readonly string[],
  extensions: readonly string[],
  platform: string,
): string | null {
  for (const dir of pathEntries) {
    const match = findExecutableInDir(dir, extensions, platform);
    if (match !== null) {
      return match;
    }
  }
  return null;
}

function collectFallbackDirs(env: NodeJS.ProcessEnv, platform: string): readonly string[] {
  const home = env['HOME']?.trim() || env['USERPROFILE']?.trim() || homedir();
  const dirs = [path.join(home, '.cargo', 'bin'), path.join(home, '.local', 'bin')];
  if (platform !== 'win32') {
    dirs.push(...POSIX_SYSTEM_BIN_DIRS);
    return dirs;
  }
  const localApp = getEnvValue(env, 'LOCALAPPDATA', platform)?.trim() ?? '';
  if (localApp !== '') {
    dirs.push(path.join(localApp, 'cargo', 'bin'));
  }
  for (const varName of ['ProgramFiles', 'ProgramFiles(x86)']) {
    const val = getEnvValue(env, varName, platform)?.trim() ?? '';
    if (val !== '') {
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
  const pathEntries = getPathEntries(env, platform);
  const firstPathMatch = findFirstPathBinary(pathEntries, extensions, platform);

  const override = resolveOverrideCandidate(env, config, extensions, firstPathMatch, platform);
  if (override.resolved !== null) {
    return override;
  }

  if (firstPathMatch !== null) {
    return {
      resolved: { bin: firstPathMatch, source: 'PATH', onPath: true },
      rejectedOverride: override.rejectedOverride,
    };
  }

  for (const dir of collectFallbackDirs(env, platform)) {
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

function classifyExecOutcome(
  err: ExecFileException | null,
  timeoutMs: number | undefined,
  stdout: string,
  stderr: string,
): ExecSubprocessResult {
  if (err === null) {
    return { exitCode: 0, signal: null, timedOut: false, spawnError: null, stdout, stderr };
  }
  const timedOut =
    err.killed === true &&
    timeoutMs !== undefined &&
    timeoutMs > 0 &&
    err.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  if (timedOut) {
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
        child.stdin.on?.('error', () => undefined);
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

async function probeTokenKillerFlags(
  bin: string,
  timeoutMs: number,
): Promise<TokenKillerFlags | null> {
  const [agyRes, rewriteRes, proxyRes] = await Promise.all([
    execSubprocess(bin, ['hook', 'antigravity', '--help'], { timeoutMs }),
    execSubprocess(bin, ['rewrite', '--help'], { timeoutMs }),
    execSubprocess(bin, ['llm-proxy', '--help'], { timeoutMs }),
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

export async function ensureRtkCapabilities(
  dataDir: string,
  bin: string,
  timeoutMs: number,
): Promise<RtkBinCapabilities | null> {
  let mtimeMs: number;
  let size: number;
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
  const verRes = await execSubprocess(bin, ['--version'], { timeoutMs: probeTimeout });
  if (isProbeTransientFailure(verRes)) {
    return null;
  }
  const version = verRes.stdout.trim().replace(/^rtk\s+/i, '') || 'unknown';

  const gainRes = await execSubprocess(bin, ['gain', '--help'], { timeoutMs: probeTimeout });
  if (isProbeTransientFailure(gainRes)) {
    return null;
  }
  const isRtkTokenKiller = gainRes.exitCode === 0;
  const flags = isRtkTokenKiller
    ? await probeTokenKillerFlags(bin, probeTimeout)
    : { hasAntigravityHook: false, hasRewrite: false, hasLlmProxy: false };
  if (flags === null) {
    return null;
  }

  const caps: RtkBinCapabilities = {
    bin,
    mtimeMs,
    size,
    version,
    isRtkTokenKiller,
    hasAntigravityHook: flags.hasAntigravityHook,
    hasRewrite: flags.hasRewrite,
    hasLlmProxy: flags.hasLlmProxy,
  };
  await writeBinCache(dataDir, caps);
  return caps;
}

export function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function applyOffPathShim(
  rewritten: string,
  resolved: ResolvedRtk,
  config: AgyRtkConfig,
  platform: string = process.platform,
): ShimResult {
  if (resolved.onPath) {
    return { ok: true, command: rewritten };
  }
  if (platform === 'win32' || !config.off_path_shim) {
    return { ok: false, reason: 'off-path-unshimmed' };
  }
  const quotedDir = posixSingleQuote(path.dirname(resolved.bin));
  return { ok: true, command: `export PATH=${quotedDir}"\${PATH:+:\$PATH}"; ${rewritten}` };
}

export function stripBom(text: string): string {
  return text.replace(/^\uFEFF+/, '');
}

function isValidDirectory(dir?: string): dir is string {
  if (dir === undefined || dir.trim() === '') {
    return false;
  }
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function makeAllowResponse(rewritten: string, params: RunPreToolRewriteParams): PreToolUseResponse {
  const shimmed = applyOffPathShim(rewritten, params.resolved, params.config, params.platform);
  if (!shimmed.ok) {
    return {};
  }
  return {
    decision: 'allow',
    reason: REWRITE_ALLOW_REASON,
    overwrite: { CommandLine: shimmed.command },
  };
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

async function runAntigravityHook(
  params: RunPreToolRewriteParams,
  validCwd: string | undefined,
): Promise<PreToolUseResponse> {
  const res = await execSubprocess(params.resolved.bin, ['hook', 'antigravity'], {
    stdinText: params.rawPayload,
    timeoutMs: params.config.hook_timeout_ms,
    cwd: validCwd,
    env: params.env,
  });
  if (res.timedOut || res.spawnError !== null || res.exitCode !== 0) {
    return {};
  }
  const parsed = parseJsonObject(res.stdout);
  if (parsed === null) {
    return {};
  }
  if (parsed['decision'] === 'deny') {
    const rawReason = parsed['reason'];
    const reason =
      typeof rawReason === 'string' && rawReason.trim() !== ''
        ? rawReason.trim()
        : DEFAULT_DENY_REASON;
    return { decision: 'deny', reason };
  }
  const overwrite = parsed['overwrite'];
  if (!isPlainObject(overwrite) || typeof overwrite['CommandLine'] !== 'string') {
    return {};
  }
  const rewritten = overwrite['CommandLine'].trim();
  if (rewritten === '' || rewritten === params.commandLine) {
    return {};
  }
  return makeAllowResponse(rewritten, params);
}

async function runFallbackRewrite(
  params: RunPreToolRewriteParams,
  validCwd: string | undefined,
): Promise<PreToolUseResponse> {
  if (params.commandLine.trimStart().startsWith('rtk ')) {
    return {};
  }
  const res = await execSubprocess(params.resolved.bin, ['rewrite', '--', params.commandLine], {
    timeoutMs: params.config.hook_timeout_ms,
    cwd: validCwd,
    env: params.env,
  });
  if (res.timedOut || res.spawnError !== null) {
    return {};
  }
  if (res.exitCode === 2) {
    const msg = res.stdout.trim();
    return { decision: 'deny', reason: msg !== '' ? msg : DEFAULT_DENY_REASON };
  }
  if (res.exitCode !== 0 && res.exitCode !== 3) {
    return {};
  }
  const rewritten = res.stdout.trim();
  if (rewritten === '' || rewritten === params.commandLine) {
    return {};
  }
  return makeAllowResponse(rewritten, params);
}

export async function runPreToolRewrite(
  params: RunPreToolRewriteParams,
): Promise<PreToolUseResponse> {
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

function extractCwd(parsed: Record<string, unknown>, args: Record<string, unknown>): string | undefined {
  const fromArgs = pickNonEmptyString(args, ['Cwd', 'cwd']);
  if (fromArgs !== undefined) {
    return fromArgs;
  }
  const fromRoot = pickNonEmptyString(parsed, ['cwd']);
  if (fromRoot !== undefined) {
    return fromRoot;
  }
  const workspaces = parsed['workspacePaths'];
  if (Array.isArray(workspaces) && typeof workspaces[0] === 'string' && workspaces[0].trim() !== '') {
    return workspaces[0];
  }
  return undefined;
}

function extractToolArgs(toolCall: Record<string, unknown>): Record<string, unknown> | null {
  if (isPlainObject(toolCall['args'])) {
    return toolCall['args'];
  }
  return isPlainObject(toolCall['arguments']) ? toolCall['arguments'] : null;
}

type ParsedPreToolRequest = {
  readonly commandLine: string;
  readonly cwd: string | undefined;
};

function extractPreToolRequest(rawInput: string): ParsedPreToolRequest | null {
  const parsed = parseJsonObject(rawInput);
  if (parsed === null) {
    return null;
  }
  const toolCall = parsed['toolCall'];
  if (!isPlainObject(toolCall) || toolCall['name'] !== 'run_command') {
    return null;
  }
  const rawArgs = extractToolArgs(toolCall);
  if (rawArgs === null) {
    return null;
  }
  const commandLine = pickNonEmptyString(rawArgs, ['CommandLine', 'command', 'cmd']);
  if (commandLine === undefined) {
    return null;
  }
  return { commandLine, cwd: extractCwd(parsed, rawArgs) };
}

export async function evaluatePreToolUse(
  rawInput: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Promise<PreToolUseResponse> {
  try {
    if (env['RTK_DISABLED'] === '1') {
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
      platform,
    });
  } catch {
    return {};
  }
}

function addHttpSchemeIfMissing(raw: string): string {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `http://${raw}`;
}

function parseLoopbackTarget(
  env: NodeJS.ProcessEnv,
): { readonly origin: string; readonly bind: string } | null {
  const baseUrl = env['ANTHROPIC_BASE_URL']?.trim() ?? '';
  const proxyBind = env['RTK_PROXY_BIND']?.trim() ?? '';
  const raw = baseUrl !== '' ? baseUrl : proxyBind !== '' ? addHttpSchemeIfMissing(proxyBind) : '';
  if (raw === '') {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || url.port === '0') {
    return null;
  }
  const host = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    return null;
  }
  const port = url.port !== '' ? url.port : '80';
  const bindHost = host === '::1' ? '[::1]' : url.hostname;
  return { origin: url.origin, bind: `${bindHost}:${port}` };
}

function hasRtkHeader(headers: Headers): boolean {
  for (const name of ['x-rtk-proxy', 'x-service', 'server', 'x-powered-by']) {
    if ((headers.get(name) ?? '').toLowerCase().includes('rtk')) {
      return true;
    }
  }
  return false;
}

function isRtkProxyHealthResponse(res: Response, body: string): boolean {
  if (!res.ok) {
    return false;
  }
  const parsed = parseJsonObject(body);
  if (parsed !== null) {
    if (parsed['service'] === 'rtk-proxy') {
      return true;
    }
    if (typeof parsed['service'] === 'string' && parsed['service'] !== '') {
      return parsed['service'].toLowerCase().includes('rtk');
    }
    if (parsed['status'] === 'ok') {
      return (
        hasRtkHeader(res.headers) ||
        Object.values(parsed).some((v) => typeof v === 'string' && v.toLowerCase().includes('rtk'))
      );
    }
    return false;
  }
  return body.toLowerCase().includes('rtk');
}

type ProbeOutcome = 'healthy' | 'foreign_listener' | 'unreachable';

async function probeProxyHealth(origin: string): Promise<ProbeOutcome> {
  try {
    const res = await fetch(`${origin}/health`, {
      signal: AbortSignal.timeout(PROXY_HEALTH_TIMEOUT_MS),
    });
    const body = await res.text();
    return isRtkProxyHealthResponse(res, body) ? 'healthy' : 'foreign_listener';
  } catch {
    return 'unreachable';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type SpawnTracker = {
  readonly spawnError: () => string | null;
  readonly earlyExitCode: () => number | null;
};

function spawnProxyProcess(
  bin: string,
  bind: string,
  env: NodeJS.ProcessEnv,
): { readonly ok: true; readonly tracker: SpawnTracker } | { readonly ok: false; readonly error: string } {
  let spawnErr: string | null = null;
  let exitCode: number | null = null;
  try {
    const child = spawn(bin, ['llm-proxy', 'start', '--bind', bind], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    child.on('error', (err) => {
      spawnErr = formatErrorMessage(err);
    });
    child.on('exit', (code) => {
      if (code !== null && code !== 0) {
        exitCode = code;
      }
    });
    child.unref();
    return {
      ok: true,
      tracker: {
        spawnError: () => spawnErr,
        earlyExitCode: () => exitCode,
      },
    };
  } catch (err) {
    return { ok: false, error: formatErrorMessage(err) };
  }
}

async function spawnAndPollProxy(
  bin: string,
  target: { readonly origin: string; readonly bind: string },
  env: NodeJS.ProcessEnv,
): Promise<ProxyHealthStatus> {
  const started = spawnProxyProcess(bin, target.bind, env);
  if (!started.ok) {
    return { kind: 'start_failed', url: target.origin, error: started.error };
  }

  const deadline = Date.now() + PROXY_START_WAIT_MS;
  while (true) {
    const spawnErr = started.tracker.spawnError();
    if (spawnErr !== null) {
      return { kind: 'start_failed', url: target.origin, error: spawnErr };
    }
    const probe = await probeProxyHealth(target.origin);
    if (probe === 'healthy') {
      return { kind: 'started', url: target.origin };
    }
    if (probe === 'foreign_listener') {
      return { kind: 'foreign_listener', url: target.origin };
    }
    const code = started.tracker.earlyExitCode();
    if (code !== null) {
      return {
        kind: 'start_failed',
        url: target.origin,
        error: `rtk llm-proxy start exited with code ${code}`,
      };
    }
    if (Date.now() >= deadline) {
      return { kind: 'starting', url: target.origin };
    }
    await sleep(PROXY_POLL_INTERVAL_MS);
  }
}

export async function checkLoopbackProxy(
  env: NodeJS.ProcessEnv,
  resolved: ResolvedRtk | null,
  caps: RtkBinCapabilities | null,
  options?: { readonly autoStart?: boolean | undefined },
): Promise<ProxyHealthStatus> {
  const target = parseLoopbackTarget(env);
  if (target === null) {
    return { kind: 'unconfigured' };
  }
  const initial = await probeProxyHealth(target.origin);
  if (initial === 'healthy') {
    return { kind: 'healthy', url: target.origin };
  }
  if (initial === 'foreign_listener') {
    return { kind: 'foreign_listener', url: target.origin };
  }
  if (options?.autoStart === false || resolved === null || caps?.hasLlmProxy !== true) {
    return { kind: 'start_failed', url: target.origin, error: 'not reachable' };
  }
  return spawnAndPollProxy(resolved.bin, target, env);
}
