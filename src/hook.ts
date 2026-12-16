import {
  loadConfig,
  resolveDataDir,
  type AgyRtkConfig,
  type AwarenessLevel,
  type RtkBinCapabilities,
} from './config';
import { checkLoopbackProxy, type ProxyHealthStatus } from './proxy';
import {
  canExecuteRewrite,
  evaluatePreToolCommand,
  isExecutableOnPlatform,
  type PreToolUseResponse,
} from './rewrite';
import {
  ensureRtkCapabilities,
  resolveRtkBinary,
  type ResolvedRtk,
} from './rtk';
import {
  formatMarkdownCodeSpan,
  getEnvValue,
  HOOK_BUDGET_MS,
  isMainModule,
  isPlainObject,
  parseJsonObject,
  pickNonEmptyString,
} from './shared';

export type InjectedSystemStep = {
  readonly systemMessage: {
    readonly systemMessage: string;
    readonly metadata?: { readonly user_markdown: string };
  };
};

export type SessionStartResponse =
  | Readonly<Record<string, never>>
  | { readonly injectSteps: readonly InjectedSystemStep[] };

const MAX_STDIN_BYTES = 1_048_576;
const COMMAND_ARG_KEYS = ['CommandLine', 'command', 'cmd'] as const;

const DEFAULT_AWARENESS =
  'RTK condenses run_command outputs while keeping signals and exit codes intact. ' +
  'When an output is truncated, RTK prints the full-log path or `rtk recall <hash>` to recover the raw text. ' +
  'Use `rtk bypass <cmd>` or `RTK_DISABLED=1 <cmd>` whenever you need unfiltered output.';

const HIGH_AWARENESS =
  `${DEFAULT_AWARENESS} Batch related read-only inspections into one command when practical, ` +
  'and avoid re-running commands solely for verbose logs.';

const FULL_AWARENESS =
  `${HIGH_AWARENESS} Direct RTK analytical commands are available: ` +
  '`rtk err`, `rtk test`, `rtk summary`, `rtk smart`, `rtk json`, `rtk deps`, and `rtk diff`.';

export function awarenessMessage(level: AwarenessLevel): string {
  switch (level) {
    case 'default':
      return DEFAULT_AWARENESS;
    case 'high':
      return HIGH_AWARENESS;
    case 'full':
      return FULL_AWARENESS;
  }
}

function extractCwd(
  parsed: Record<string, unknown>,
  args: Record<string, unknown>,
): string | undefined {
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

function extractCommandAndArgs(
  toolCall: Record<string, unknown>,
): { readonly commandLine: string; readonly args: Record<string, unknown> } | null {
  for (const field of ['args', 'arguments'] as const) {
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
  const extracted = extractCommandAndArgs(toolCall);
  if (extracted === null) {
    return null;
  }
  return { commandLine: extracted.commandLine, cwd: extractCwd(parsed, extracted.args) };
}

export async function evaluatePreToolUse(
  rawInput: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Promise<PreToolUseResponse> {
  try {
    if (getEnvValue(env, 'RTK_DISABLED', platform) === '1') {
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

function userMarkdownStep(markdown: string): InjectedSystemStep {
  return {
    systemMessage: {
      systemMessage: '',
      metadata: { user_markdown: markdown },
    },
  };
}

function diagnoseBinaryIssue(
  resolved: ResolvedRtk | null,
  caps: RtkBinCapabilities | null,
  rejectedOverride: string | null,
  config: AgyRtkConfig,
  platform: string,
): string | null {
  const prefix =
    rejectedOverride !== null ? `${formatMarkdownCodeSpan(rejectedOverride)}. ` : '';
  if (resolved === null) {
    return (
      `agy-rtk: ${prefix}no executable \`rtk\` binary found on PATH or standard install directories. ` +
      'Install RTK Token Killer or configure `rtk_bin`.'
    );
  }
  const binSpan = formatMarkdownCodeSpan(resolved.bin);
  if (caps === null) {
    return `agy-rtk: ${prefix}failed to probe \`rtk\` at ${binSpan}.`;
  }
  if (!caps.isRtkTokenKiller) {
    return (
      `agy-rtk: ${prefix}${binSpan} is not Rust Token Killer (\`rtk gain --help\` failed). ` +
      'Configure `rtk_bin` or place RTK Token Killer earlier on PATH.'
    );
  }
  if (!caps.hasAntigravityHook && !caps.hasRewrite) {
    const versionSpan = formatMarkdownCodeSpan(caps.version);
    return (
      `agy-rtk: ${prefix}${binSpan} (${versionSpan}) lacks \`hook antigravity\` and \`rewrite\`. ` +
      'Upgrade `rtk` to enable command rewriting.'
    );
  }
  if (!isExecutableOnPlatform(resolved, config, platform)) {
    return (
      `agy-rtk: ${prefix}${binSpan} is not resolved first on PATH and off-PATH shimming is disabled or unsupported on ${platform}. ` +
      'Place its directory first on PATH or enable `off_path_shim` on POSIX.'
    );
  }
  if (rejectedOverride !== null) {
    return `agy-rtk: ${formatMarkdownCodeSpan(rejectedOverride)}; using ${binSpan}.`;
  }
  return null;
}

function formatProxyNotice(proxy: ProxyHealthStatus): string | null {
  switch (proxy.kind) {
    case 'unconfigured':
    case 'healthy':
      return null;
    case 'started':
      return `agy-rtk: started \`rtk-proxy\` at ${formatMarkdownCodeSpan(proxy.url)}.`;
    case 'starting':
      return `agy-rtk: launched \`rtk-proxy\` at ${formatMarkdownCodeSpan(proxy.url)} (still starting; check \`rtk llm-proxy status\`).`;
    case 'foreign_listener':
      return (
        `agy-rtk: ${formatMarkdownCodeSpan(proxy.url)} is occupied by a non-RTK listener; ` +
        'requests may fail or reach another service until the port is freed or `ANTHROPIC_BASE_URL` is updated.'
      );
    case 'start_failed':
      return `agy-rtk: \`rtk-proxy\` at ${formatMarkdownCodeSpan(proxy.url)} is unreachable (${formatMarkdownCodeSpan(proxy.error)}); run \`rtk llm-proxy start\`.`;
  }
}

async function collectSessionHealthSteps(params: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: string;
  readonly config: AgyRtkConfig;
  readonly resolved: ResolvedRtk | null;
  readonly rejectedOverride: string | null;
  readonly caps: RtkBinCapabilities | null;
  readonly deadlineMs: number;
}): Promise<InjectedSystemStep[]> {
  const steps: InjectedSystemStep[] = [];
  const binIssue = diagnoseBinaryIssue(
    params.resolved,
    params.caps,
    params.rejectedOverride,
    params.config,
    params.platform,
  );
  if (binIssue !== null) {
    steps.push(userMarkdownStep(binIssue));
  }
  const proxyStatus = await checkLoopbackProxy(params.env, params.resolved, params.caps, {
    platform: params.platform,
    deadlineMs: params.deadlineMs,
  });
  const proxyNotice = formatProxyNotice(proxyStatus);
  if (proxyNotice !== null) {
    steps.push(userMarkdownStep(proxyNotice));
  }
  return steps;
}

async function buildSessionStartResponse(
  env: NodeJS.ProcessEnv,
  platform: string,
): Promise<SessionStartResponse> {
  const deadlineMs = performance.now() + HOOK_BUDGET_MS;
  const dataDir = resolveDataDir(env, platform);
  const { config } = await loadConfig(dataDir, platform);
  const wantsAwareness = config.session_awareness && config.rewrite_enabled;
  if (!config.session_health && !wantsAwareness) {
    return {};
  }

  const { resolved, rejectedOverride } = resolveRtkBinary(env, config, platform);
  const caps =
    resolved !== null
      ? await ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms, {
          env,
          deadlineMs,
        })
      : null;

  const steps = config.session_health
    ? await collectSessionHealthSteps({
        env,
        platform,
        config,
        resolved,
        rejectedOverride,
        caps,
        deadlineMs,
      })
    : [];

  if (wantsAwareness && canExecuteRewrite(resolved, caps, config, platform)) {
    steps.push({
      systemMessage: { systemMessage: awarenessMessage(config.awareness_level) },
    });
  }

  return steps.length === 0 ? {} : { injectSteps: steps };
}

export async function handleSessionStart(
  _rawInput: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Promise<SessionStartResponse> {
  try {
    if (getEnvValue(env, 'RTK_DISABLED', platform) === '1') {
      return {};
    }
    return await buildSessionStartResponse(env, platform);
  } catch {
    return {};
  }
}

function readStdinCapped(maxBytes: number = MAX_STDIN_BYTES): Promise<string> {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onError);
    };

    const finish = (err?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (err !== undefined) {
        reject(err);
        return;
      }
      resolve(Buffer.concat(chunks, total).toString('utf8'));
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        process.stdin.pause();
        process.stdin.destroy();
        finish(new Error(`stdin exceeds ${maxBytes} byte limit`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      finish();
    };

    const onError = (err: Error): void => {
      finish(err);
    };

    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
  });
}

function resolveEventName(argvEvent: string | undefined, rawInput: string): string {
  const trimmed = argvEvent?.trim() ?? '';
  if (trimmed !== '') {
    return trimmed;
  }
  const parsed = parseJsonObject(rawInput);
  if (parsed === null) {
    return '';
  }
  return pickNonEmptyString(parsed, ['hookEventName', 'hook_event_name']) ?? '';
}

function writeJsonAndExit(payload: unknown): void {
  process.stdout.on('error', () => {
    process.exit(0);
  });
  const line = `${JSON.stringify(payload)}\n`;
  process.stdout.write(line, 'utf8', () => {
    process.exit(0);
  });
}

async function main(): Promise<void> {
  let output: unknown = {};
  try {
    const rawInput = await readStdinCapped(MAX_STDIN_BYTES);
    const event = resolveEventName(process.argv[2], rawInput);
    if (event === 'SessionStart') {
      output = await handleSessionStart(rawInput);
    } else if (event === 'PreToolUse') {
      output = await evaluatePreToolUse(rawInput);
    }
  } catch {
    output = {};
  }
  writeJsonAndExit(output);
}

if (isMainModule(import.meta.url)) {
  void main();
}
