import { statSync } from 'node:fs';
import * as path from 'node:path';
import {
  loadConfig,
  resolveDataDir,
  type AgyRtkConfig,
  type RtkBinCapabilities,
} from './config';
import { ensureRtkCapabilities, execSubprocess, resolveRtkBinary, type ResolvedRtk } from './rtk';
import { getEnvValue, HOOK_BUDGET_MS, isPlainObject, parseJsonObject, remainingBudgetMs } from './shared';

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
  readonly commandLine: string;
  readonly cwd?: string | undefined;
  readonly resolved: ResolvedRtk;
  readonly caps: RtkBinCapabilities;
  readonly config: AgyRtkConfig;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: string | undefined;
  readonly deadlineMs?: number | undefined;
};

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const REWRITE_ALLOW_REASON = 'Rewritten by agy-rtk for token optimization.';
const DEFAULT_DENY_REASON = 'Blocked by RTK permission rule';

export function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function isSafePosixPathDir(dir: string): boolean {
  return (
    path.posix.isAbsolute(dir) &&
    !dir.includes(':') &&
    !dir.includes('\n') &&
    !dir.includes('\r') &&
    !dir.includes('\0')
  );
}

export function isExecutableOnPlatform(
  resolved: ResolvedRtk,
  config: AgyRtkConfig,
  platform: string = process.platform,
): boolean {
  if (resolved.onPath) {
    return true;
  }
  if (platform === 'win32' || !config.off_path_shim) {
    return false;
  }
  return isSafePosixPathDir(path.posix.dirname(resolved.bin));
}

export function canExecuteRewrite(
  resolved: ResolvedRtk | null,
  caps: RtkBinCapabilities | null,
  config: AgyRtkConfig,
  platform: string = process.platform,
): boolean {
  if (resolved === null || caps === null || !caps.isRtkTokenKiller) {
    return false;
  }
  return (
    (caps.hasAntigravityHook || caps.hasRewrite) &&
    isExecutableOnPlatform(resolved, config, platform)
  );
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
  if (!isExecutableOnPlatform(resolved, config, platform)) {
    return { ok: false, reason: 'off-path-unshimmed' };
  }
  const quotedDir = posixSingleQuote(path.posix.dirname(resolved.bin));
  return { ok: true, command: `export PATH=${quotedDir}"\${PATH:+:\$PATH}"; ${rewritten}` };
}

function skipSingleQuoted(input: string, start: number): number {
  const closeIdx = input.indexOf("'", start + 1);
  return closeIdx === -1 ? input.length : closeIdx + 1;
}

function skipDoubleQuoted(input: string, start: number): number {
  let i = start + 1;
  while (i < input.length) {
    const ch = input[i];
    if (ch === '\\') {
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

function isWordBoundaryChar(ch: string): boolean {
  return (
    ch === ' ' ||
    ch === '\t' ||
    ch === '\r' ||
    ch === '\n' ||
    ch === ';' ||
    ch === '|' ||
    ch === '&'
  );
}

function readPosixWord(
  input: string,
  start: number,
): { readonly end: number; readonly hasQuotes: boolean } {
  let i = start;
  let hasQuotes = false;
  while (i < input.length) {
    const ch = input[i] ?? '';
    if (isWordBoundaryChar(ch)) {
      break;
    }
    if (ch === "'") {
      hasQuotes = true;
      i = skipSingleQuoted(input, i);
    } else if (ch === '"') {
      hasQuotes = true;
      i = skipDoubleQuoted(input, i);
    } else if (ch === '\\') {
      hasQuotes = true;
      i += i + 1 < input.length ? 2 : 1;
    } else {
      i += 1;
    }
  }
  return { end: i, hasQuotes };
}

function readControlOperator(input: string, pos: number): number {
  const ch = input[pos];
  if (ch === ';' || ch === '\n') {
    return 1;
  }
  if (ch === '&' || ch === '|') {
    return input[pos + 1] === ch ? 2 : 1;
  }
  return 0;
}

function isHorizontalSpace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r';
}

type CommandScanState = {
  readonly index: number;
  readonly atCommandStart: boolean;
  readonly sawRtkCommand: boolean;
};

type CommandScanStep = {
  readonly matched: boolean;
  readonly next: CommandScanState;
};

function advanceWordToken(command: string, state: CommandScanState): CommandScanStep {
  const word = readPosixWord(command, state.index);
  if (state.sawRtkCommand) {
    return { matched: true, next: { ...state, index: word.end } };
  }
  if (!state.atCommandStart) {
    return {
      matched: false,
      next: { index: word.end, atCommandStart: false, sawRtkCommand: false },
    };
  }
  const raw = command.slice(state.index, word.end);
  if (!word.hasQuotes && raw === 'rtk') {
    return {
      matched: false,
      next: { index: word.end, atCommandStart: false, sawRtkCommand: true },
    };
  }
  return {
    matched: false,
    next: { index: word.end, atCommandStart: ENV_ASSIGNMENT_RE.test(raw), sawRtkCommand: false },
  };
}

function stepCommandScanner(command: string, state: CommandScanState): CommandScanStep {
  const ch = command[state.index] ?? '';
  if (isHorizontalSpace(ch)) {
    return { matched: false, next: { ...state, index: state.index + 1 } };
  }
  const opLen = readControlOperator(command, state.index);
  if (opLen > 0) {
    return {
      matched: false,
      next: { index: state.index + opLen, atCommandStart: true, sawRtkCommand: false },
    };
  }
  return advanceWordToken(command, state);
}

export function isAlreadyRtkCommand(command: string): boolean {
  let state: CommandScanState = { index: 0, atCommandStart: true, sawRtkCommand: false };
  while (state.index < command.length) {
    const step = stepCommandScanner(command, state);
    if (step.matched) {
      return true;
    }
    state = step.next;
  }
  return false;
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

function extractDenyReason(parsed: Record<string, unknown>): string {
  const rawReason = parsed['reason'];
  return typeof rawReason === 'string' && rawReason.trim() !== ''
    ? rawReason.trim()
    : DEFAULT_DENY_REASON;
}

function parseAntigravityResponse(
  stdout: string,
  params: RunPreToolRewriteParams,
): PreToolUseResponse {
  const parsed = parseJsonObject(stdout);
  if (parsed === null) {
    return {};
  }
  if (parsed['decision'] === 'deny') {
    return { decision: 'deny', reason: extractDenyReason(parsed) };
  }
  const overwrite = parsed['overwrite'];
  if (!isPlainObject(overwrite) || typeof overwrite['CommandLine'] !== 'string') {
    return {};
  }
  const rewritten = overwrite['CommandLine'].trim();
  if (rewritten === '' || rewritten === params.commandLine.trim()) {
    return {};
  }
  return makeAllowResponse(rewritten, params);
}

async function runAntigravityHook(
  params: RunPreToolRewriteParams,
  validCwd: string | undefined,
  timeoutMs: number,
): Promise<PreToolUseResponse> {
  const canonicalPayload = JSON.stringify({
    hookEventName: 'PreToolUse',
    toolCall: {
      name: 'run_command',
      args: { CommandLine: params.commandLine },
    },
  });
  const res = await execSubprocess(params.resolved.bin, ['hook', 'antigravity'], {
    stdinText: canonicalPayload,
    timeoutMs,
    cwd: validCwd,
    env: params.env,
  });
  if (res.timedOut || res.spawnError !== null || res.exitCode !== 0) {
    return {};
  }
  return parseAntigravityResponse(res.stdout, params);
}

async function runFallbackRewrite(
  params: RunPreToolRewriteParams,
  validCwd: string | undefined,
  timeoutMs: number,
): Promise<PreToolUseResponse> {
  const res = await execSubprocess(params.resolved.bin, ['rewrite', '--', params.commandLine], {
    timeoutMs,
    cwd: validCwd,
    env: params.env,
  });
  if (res.timedOut || res.spawnError !== null) {
    return {};
  }
  if (res.exitCode === 2) {
    const msg = res.stdout.trim();
    return msg !== '' ? { decision: 'deny', reason: msg } : {};
  }
  if (res.exitCode !== 0 && res.exitCode !== 3) {
    return {};
  }
  const rewritten = res.stdout.trim();
  if (rewritten === '' || rewritten === params.commandLine.trim()) {
    return {};
  }
  return makeAllowResponse(rewritten, params);
}

export async function evaluatePreToolCommand(
  commandLine: string,
  cwd: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Promise<PreToolUseResponse> {
  try {
    if (getEnvValue(env, 'RTK_DISABLED', platform) === '1') {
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
      deadlineMs,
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
      deadlineMs,
    });
  } catch {
    return {};
  }
}

export async function runPreToolRewrite(
  params: RunPreToolRewriteParams,
): Promise<PreToolUseResponse> {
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
