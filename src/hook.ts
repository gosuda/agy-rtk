import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveDataDir, type AgyRtkConfig, type AwarenessLevel, type RtkBinCapabilities } from './config';
import {
  checkLoopbackProxy,
  ensureRtkCapabilities,
  evaluatePreToolUse,
  parseJsonObject,
  pickNonEmptyString,
  resolveRtkBinary,
  type ProxyHealthStatus,
  type ResolvedRtk,
} from './rtk';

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

export const handlePreToolUse = evaluatePreToolUse;

function userMarkdownStep(markdown: string): InjectedSystemStep {
  return {
    systemMessage: {
      systemMessage: '',
      metadata: { user_markdown: markdown },
    },
  };
}

function isExecutableOnPlatform(
  resolved: ResolvedRtk,
  config: AgyRtkConfig,
  platform: string,
): boolean {
  return resolved.onPath || (platform !== 'win32' && config.off_path_shim);
}

function canExecuteRewrite(
  resolved: ResolvedRtk | null,
  caps: RtkBinCapabilities | null,
  config: AgyRtkConfig,
  platform: string,
): boolean {
  if (resolved === null || caps === null || !caps.isRtkTokenKiller) {
    return false;
  }
  return (caps.hasAntigravityHook || caps.hasRewrite) && isExecutableOnPlatform(resolved, config, platform);
}

function diagnoseBinaryIssue(
  resolved: ResolvedRtk | null,
  caps: RtkBinCapabilities | null,
  rejectedOverride: string | null,
  config: AgyRtkConfig,
  platform: string,
): string | null {
  const prefix = rejectedOverride !== null ? `${rejectedOverride}. ` : '';
  if (resolved === null) {
    return (
      `agy-rtk: ${prefix}no executable \`rtk\` binary found on PATH or standard install directories. ` +
      'Install RTK Token Killer or configure `rtk_bin`.'
    );
  }
  if (caps === null) {
    return `agy-rtk: ${prefix}failed to probe \`rtk\` at \`${resolved.bin}\`.`;
  }
  if (!caps.isRtkTokenKiller) {
    return (
      `agy-rtk: ${prefix}\`${resolved.bin}\` is not Rust Token Killer (\`rtk gain --help\` failed). ` +
      'Configure `rtk_bin` or place RTK Token Killer earlier on PATH.'
    );
  }
  if (!caps.hasAntigravityHook && !caps.hasRewrite) {
    return (
      `agy-rtk: ${prefix}\`${resolved.bin}\` (${caps.version}) lacks \`hook antigravity\` and \`rewrite\`. ` +
      'Upgrade `rtk` to enable command rewriting.'
    );
  }
  if (!isExecutableOnPlatform(resolved, config, platform)) {
    return (
      `agy-rtk: ${prefix}\`${resolved.bin}\` is not resolved first on PATH and off-PATH shimming is disabled or unsupported on ${platform}. ` +
      'Place its directory first on PATH or enable `off_path_shim` on POSIX.'
    );
  }
  return rejectedOverride !== null ? `agy-rtk: ${rejectedOverride}; using \`${resolved.bin}\`.` : null;
}

function formatProxyNotice(proxy: ProxyHealthStatus): string | null {
  switch (proxy.kind) {
    case 'unconfigured':
    case 'healthy':
      return null;
    case 'started':
      return `agy-rtk: started \`rtk-proxy\` at ${proxy.url}.`;
    case 'starting':
      return `agy-rtk: launched \`rtk-proxy\` at ${proxy.url} (still starting; check \`rtk llm-proxy status\`).`;
    case 'foreign_listener':
      return (
        `agy-rtk: ${proxy.url} is occupied by a non-RTK listener; ` +
        'requests may fail or reach another service until the port is freed or `ANTHROPIC_BASE_URL` is updated.'
      );
    case 'start_failed':
      return `agy-rtk: \`rtk-proxy\` at ${proxy.url} is unreachable (${proxy.error}); run \`rtk llm-proxy start\`.`;
  }
}

export async function handleSessionStart(
  _rawInput: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): Promise<SessionStartResponse> {
  try {
    const dataDir = resolveDataDir(env);
    const { config } = await loadConfig(dataDir);
    const wantsAwareness =
      config.session_awareness && config.rewrite_enabled && env['RTK_DISABLED'] !== '1';
    if (!config.session_health && !wantsAwareness) {
      return {};
    }

    const { resolved, rejectedOverride } = resolveRtkBinary(env, config, platform);
    const caps =
      resolved !== null
        ? await ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms)
        : null;

    const steps: InjectedSystemStep[] = [];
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
        systemMessage: { systemMessage: awarenessMessage(config.awareness_level) },
      });
    }

    return steps.length === 0 ? {} : { injectSteps: steps };
  } catch {
    return {};
  }
}

function appendCappedChunk(
  chunks: Uint8Array[],
  total: number,
  maxBytes: number,
  chunk: Buffer | string,
): number {
  const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
  const remaining = maxBytes - total;
  if (remaining <= 0) {
    return total;
  }
  const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
  chunks.push(slice);
  return total + slice.byteLength;
}

function readStdinCapped(maxBytes: number = MAX_STDIN_BYTES): Promise<string> {
  if (process.stdin.isTTY) {
    return Promise.resolve('');
  }
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    const settle = (err?: Error): void => {
      if (total < 0) {
        return;
      }
      total = -1;
      if (err !== undefined) {
        reject(err);
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    };

    process.stdin.on('data', (chunk: Buffer | string) => {
      if (total < 0) {
        return;
      }
      total = appendCappedChunk(chunks, total, maxBytes, chunk);
      if (total >= maxBytes) {
        settle();
      }
    });
    process.stdin.on('end', () => settle());
    process.stdin.on('error', (err: Error) => settle(err));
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

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined || entry === '') {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(entry));
  } catch {
    return false;
  }
}

function writeJsonAndExit(payload: unknown): void {
  process.stdout.on?.('error', () => {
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
      output = await handlePreToolUse(rawInput);
    }
  } catch {
    output = {};
  }
  writeJsonAndExit(output);
}

if (isMainModule()) {
  void main();
}
