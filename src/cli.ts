import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONFIG_KEYS,
  executeConfigAction,
  loadConfig,
  resolveDataDir,
  type AgyRtkConfig,
  type RtkBinCapabilities,
} from './config';
import { PLUGIN_NAME, PLUGIN_VERSION } from './shared';
import {
  discoverMissedSavings,
  findAntigravityTranscripts,
  formatDiscoverReport,
} from './discover';
import {
  checkLoopbackProxy,
  ensureRtkCapabilities,
  evaluatePreToolUse,
  resolveRtkBinary,
  type ProxyHealthStatus,
  type ResolvedRtk,
} from './rtk';

export type CliResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type ForwardStdioMode = 'capture' | 'inherit';

const DEFAULT_DISCOVER_LIMIT = 20;

const USAGE_TEXT = [
  'Usage: agy-rtk <command> [options]',
  '',
  'Commands:',
  '  status [--json]                  Show plugin state, resolved rtk, and proxy health',
  '  doctor [--json]                  Verify rtk availability, capabilities, and config health',
  '  config get [key]                 Show plugin config or one key',
  '  config set <key> <value>         Update a plugin config setting',
  '  config reset [key]               Reset one key or all plugin settings to defaults',
  '  gain [args...]                   Forward arguments to rtk gain',
  '  check <command...>               Dry-run PreToolUse rewrite check for a command',
  '  recall <args...>                 Forward arguments to rtk recall',
  '  discover [options]               Scan Antigravity transcripts for missed rtk rewrites',
  '    --limit <n>                    Maximum entries to display (default: 20)',
  '    --transcript <path>            Explicit transcript JSONL file (repeatable)',
  '    --json                         Emit machine-readable JSON',
].join('\n') + '\n';

function isDoctorHealthy(
  resolved: ResolvedRtk | null,
  caps: RtkBinCapabilities | null,
  issues: readonly string[],
): boolean {
  return (
    resolved !== null &&
    caps !== null &&
    caps.isRtkTokenKiller &&
    (caps.hasAntigravityHook || caps.hasRewrite) &&
    issues.length === 0
  );
}

function formatProxyLine(proxy: ProxyHealthStatus): string {
  switch (proxy.kind) {
    case 'unconfigured':
      return 'unconfigured';
    case 'healthy':
      return `healthy (${proxy.url})`;
    case 'started':
      return `started (${proxy.url})`;
    case 'starting':
      return `starting (${proxy.url})`;
    case 'foreign_listener':
      return `foreign_listener (${proxy.url})`;
    case 'start_failed':
      return `start_failed (${proxy.url}: ${proxy.error})`;
  }
}

function formatCapabilitiesLine(caps: RtkBinCapabilities | null): string {
  if (caps === null) {
    return 'none';
  }
  return (
    `tokenKiller=${caps.isRtkTokenKiller}, ` +
    `antigravityHook=${caps.hasAntigravityHook}, ` +
    `rewrite=${caps.hasRewrite}, ` +
    `llmProxy=${caps.hasLlmProxy}`
  );
}

function formatStatusText(params: {
  readonly healthy: boolean;
  readonly dataDir: string;
  readonly config: AgyRtkConfig;
  readonly issues: readonly string[];
  readonly resolved: ResolvedRtk | null;
  readonly rejectedOverride: string | null;
  readonly caps: RtkBinCapabilities | null;
  readonly proxy: ProxyHealthStatus;
}): string {
  const lines: string[] = [
    `${PLUGIN_NAME} ${PLUGIN_VERSION} (${params.healthy ? 'healthy' : 'unhealthy'})`,
    `dataDir: ${params.dataDir}`,
    'config:',
  ];
  for (const key of CONFIG_KEYS) {
    lines.push(`  ${key}: ${JSON.stringify(params.config[key])}`);
  }
  if (params.issues.length === 0) {
    lines.push('  issues: none');
  } else {
    lines.push('  issues:');
    for (const issue of params.issues) {
      lines.push(`    - ${issue}`);
    }
  }
  lines.push('rtk:');
  if (params.resolved === null) {
    lines.push('  bin: not found');
  } else {
    lines.push(
      `  bin: ${params.resolved.bin} (source: ${params.resolved.source}, onPath: ${params.resolved.onPath})`,
    );
  }
  lines.push(`  version: ${params.caps?.version ?? 'unknown'}`);
  lines.push(`  capabilities: ${formatCapabilitiesLine(params.caps)}`);
  lines.push(`  rejectedOverride: ${params.rejectedOverride ?? 'none'}`);
  lines.push(`proxy: ${formatProxyLine(params.proxy)}`);
  return `${lines.join('\n')}\n`;
}

async function runStatusOrDoctor(
  command: 'status' | 'doctor',
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: string,
): Promise<CliResult> {
  let jsonOutput = false;
  for (const arg of args) {
    if (arg === '--json') {
      jsonOutput = true;
    } else {
      return { exitCode: 1, stdout: '', stderr: `Unknown option for ${command}: ${arg}\n` };
    }
  }

  const dataDir = resolveDataDir(env);
  const { config, issues } = await loadConfig(dataDir);
  const { resolved, rejectedOverride } = resolveRtkBinary(env, config, platform);
  const caps =
    resolved !== null
      ? await ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms)
      : null;
  const proxy = await checkLoopbackProxy(env, resolved, caps, { autoStart: false });
  const healthy = isDoctorHealthy(resolved, caps, issues);

  const stdout = jsonOutput
    ? `${JSON.stringify(
        {
          plugin: PLUGIN_NAME,
          version: PLUGIN_VERSION,
          healthy,
          dataDir,
          config,
          issues,
          rtk: { resolved, rejectedOverride, capabilities: caps },
          proxy,
        },
        null,
        2,
      )}\n`
    : formatStatusText({
        healthy,
        dataDir,
        config,
        issues,
        resolved,
        rejectedOverride,
        caps,
        proxy,
      });

  const exitCode = command === 'doctor' && !healthy ? 1 : 0;
  return { exitCode, stdout, stderr: '' };
}

async function runConfigCommand(args: readonly string[], env: NodeJS.ProcessEnv): Promise<CliResult> {
  const sub = args[0];
  if (sub !== 'get' && sub !== 'set' && sub !== 'reset') {
    return {
      exitCode: 1,
      stdout: '',
      stderr: 'Usage: agy-rtk config <get [key] | set <key> <value> | reset [key]>\n',
    };
  }
  const maxArgs = sub === 'set' ? 3 : 2;
  if (args.length > maxArgs) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `Unexpected argument for config ${sub}: ${args[maxArgs] ?? ''}\n`,
    };
  }
  const result = await executeConfigAction(resolveDataDir(env), sub, args[1], args[2]);
  return result.ok
    ? { exitCode: 0, stdout: `${result.text}\n`, stderr: '' }
    : { exitCode: 1, stdout: '', stderr: `${result.text}\n` };
}

type UsableRtkResult =
  | { readonly ok: true; readonly resolved: ResolvedRtk; readonly caps: RtkBinCapabilities }
  | { readonly ok: false; readonly message: string };

async function resolveUsableRtk(
  dataDir: string,
  env: NodeJS.ProcessEnv,
  config: AgyRtkConfig,
  platform: string,
): Promise<UsableRtkResult> {
  const { resolved, rejectedOverride } = resolveRtkBinary(env, config, platform);
  if (resolved === null) {
    const detail = rejectedOverride !== null ? ` (${rejectedOverride})` : '';
    return { ok: false, message: `rtk binary not found${detail}` };
  }
  const caps = await ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms);
  if (caps === null) {
    return { ok: false, message: `failed to probe rtk binary at ${resolved.bin}` };
  }
  if (!caps.isRtkTokenKiller) {
    return { ok: false, message: `${resolved.bin} is not Rust Token Killer (rtk gain --help failed)` };
  }
  return { ok: true, resolved, caps };
}

function collectStream(stream: NodeJS.ReadableStream | null): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  if (stream === null) {
    return chunks;
  }
  stream.on('data', (chunk: Buffer | string) => {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  });
  stream.on('error', () => undefined);
  return chunks;
}

function spawnForwardedSubcommand(
  bin: string,
  subcommand: 'gain' | 'recall',
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stdioMode: ForwardStdioMode,
): Promise<CliResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: CliResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(result);
    };

    const stdio =
      stdioMode === 'inherit'
        ? (['ignore', 'inherit', 'inherit'] as const)
        : (['ignore', 'pipe', 'pipe'] as const);
    try {
      const child = spawn(bin, [subcommand, ...args], {
        env,
        stdio,
        windowsHide: true,
      });
      const stdoutChunks = collectStream(child.stdout);
      const stderrChunks = collectStream(child.stderr);
      child.on('error', (err: Error) => {
        finish({
          exitCode: 1,
          stdout: '',
          stderr: `failed to run rtk ${subcommand}: ${err.message}\n`,
        });
      });
      child.on('close', (code: number | null, signal: string | null) => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8');
        const capturedStderr = Buffer.concat(stderrChunks).toString('utf8');
        const signalNotice =
          code === null && signal !== null && signal !== 'SIGPIPE' && capturedStderr === ''
            ? `rtk ${subcommand} terminated by signal ${signal}\n`
            : '';
        finish({
          exitCode: code ?? 1,
          stdout,
          stderr: capturedStderr !== '' ? capturedStderr : signalNotice,
        });
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      finish({
        exitCode: 1,
        stdout: '',
        stderr: `failed to run rtk ${subcommand}: ${msg}\n`,
      });
    }
  });
}

async function forwardRtkSubcommand(
  subcommand: 'gain' | 'recall',
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: string,
  stdioMode: ForwardStdioMode,
): Promise<CliResult> {
  if (subcommand === 'recall' && args.length === 0) {
    return { exitCode: 1, stdout: '', stderr: 'Usage: agy-rtk recall <args...>\n' };
  }
  const dataDir = resolveDataDir(env);
  const { config } = await loadConfig(dataDir);
  const rtk = await resolveUsableRtk(dataDir, env, config, platform);
  if (!rtk.ok) {
    return { exitCode: 1, stdout: '', stderr: `${rtk.message}\n` };
  }
  return spawnForwardedSubcommand(rtk.resolved.bin, subcommand, args, env, stdioMode);
}

async function runCheckCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: string,
): Promise<CliResult> {
  const command = args.join(' ').trim();
  if (command === '') {
    return { exitCode: 1, stdout: '', stderr: 'Usage: agy-rtk check <command...>\n' };
  }
  const rawPayload = JSON.stringify({
    hookEventName: 'PreToolUse',
    toolCall: {
      name: 'run_command',
      args: { CommandLine: command },
    },
  });
  const res = await evaluatePreToolUse(rawPayload, env, platform);
  if ('decision' in res && res.decision === 'deny') {
    return { exitCode: 0, stdout: `deny: ${res.reason}\n`, stderr: '' };
  }
  if ('overwrite' in res) {
    return { exitCode: 0, stdout: `rewrite: ${command} -> ${res.overwrite.CommandLine}\n`, stderr: '' };
  }
  return { exitCode: 0, stdout: `passthrough: ${command}\n`, stderr: '' };
}

type DiscoverFlags = {
  limit: number;
  readonly transcripts: string[];
  json: boolean;
};

type OptionReadResult =
  | { readonly ok: true; readonly value: string; readonly nextIndex: number }
  | { readonly ok: false; readonly error: string };

function readFlagValue(args: readonly string[], index: number, flag: string): OptionReadResult {
  const current = args[index] ?? '';
  const prefix = `${flag}=`;
  if (current.startsWith(prefix)) {
    return { ok: true, value: current.slice(prefix.length), nextIndex: index + 1 };
  }
  const nextVal = args[index + 1];
  if (nextVal === undefined) {
    return { ok: false, error: `Missing value for ${flag}` };
  }
  return { ok: true, value: nextVal, nextIndex: index + 2 };
}

function parsePositiveInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

type DiscoverArgStep =
  | { readonly ok: true; readonly nextIndex: number }
  | { readonly ok: false; readonly error: string };

function applyLimitFlag(
  args: readonly string[],
  index: number,
  state: DiscoverFlags,
): DiscoverArgStep {
  const val = readFlagValue(args, index, '--limit');
  if (!val.ok) {
    return val;
  }
  const parsed = parsePositiveInt(val.value);
  if (parsed === null) {
    return { ok: false, error: `Invalid --limit value: ${val.value}` };
  }
  state.limit = parsed;
  return { ok: true, nextIndex: val.nextIndex };
}

function applyTranscriptFlag(
  args: readonly string[],
  index: number,
  state: DiscoverFlags,
): DiscoverArgStep {
  const val = readFlagValue(args, index, '--transcript');
  if (!val.ok) {
    return val;
  }
  if (val.value.trim() === '') {
    return { ok: false, error: 'Invalid --transcript value: path cannot be empty' };
  }
  state.transcripts.push(val.value);
  return { ok: true, nextIndex: val.nextIndex };
}

function applyDiscoverArg(
  args: readonly string[],
  index: number,
  state: DiscoverFlags,
): DiscoverArgStep {
  const arg = args[index] ?? '';
  if (arg === '--json') {
    state.json = true;
    return { ok: true, nextIndex: index + 1 };
  }
  if (arg === '--limit' || arg.startsWith('--limit=')) {
    return applyLimitFlag(args, index, state);
  }
  if (arg === '--transcript' || arg.startsWith('--transcript=')) {
    return applyTranscriptFlag(args, index, state);
  }
  return { ok: false, error: `Unknown argument for discover: ${arg}` };
}

type DiscoverParseResult =
  | { readonly ok: true; readonly flags: DiscoverFlags }
  | { readonly ok: false; readonly error: string };

function parseDiscoverFlags(args: readonly string[]): DiscoverParseResult {
  const state: DiscoverFlags = {
    limit: DEFAULT_DISCOVER_LIMIT,
    transcripts: [],
    json: false,
  };
  let index = 0;
  while (index < args.length) {
    const step = applyDiscoverArg(args, index, state);
    if (!step.ok) {
      return step;
    }
    index = step.nextIndex;
  }
  return { ok: true, flags: state };
}

async function runDiscoverCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: string,
): Promise<CliResult> {
  const parsedFlags = parseDiscoverFlags(args);
  if (!parsedFlags.ok) {
    return { exitCode: 1, stdout: '', stderr: `${parsedFlags.error}\n` };
  }
  const dataDir = resolveDataDir(env);
  const { config } = await loadConfig(dataDir);
  const rtk = await resolveUsableRtk(dataDir, env, config, platform);
  if (!rtk.ok) {
    return { exitCode: 1, stdout: '', stderr: `${rtk.message}\n` };
  }
  const transcriptPaths =
    parsedFlags.flags.transcripts.length > 0
      ? parsedFlags.flags.transcripts
      : await findAntigravityTranscripts(env);

  const report = await discoverMissedSavings({
    transcriptPaths,
    resolved: rtk.resolved,
    caps: rtk.caps,
    config,
    limit: parsedFlags.flags.limit,
    env,
  });

  const stdout = parsedFlags.flags.json
    ? `${JSON.stringify(report, null, 2)}\n`
    : `${formatDiscoverReport(report)}\n`;

  return { exitCode: 0, stdout, stderr: '' };
}

type SubcommandHandler = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: string,
  stdioMode: ForwardStdioMode,
) => Promise<CliResult>;

const COMMAND_HANDLERS: ReadonlyMap<string, SubcommandHandler> = new Map<string, SubcommandHandler>([
  ['status', (args, env, platform) => runStatusOrDoctor('status', args, env, platform)],
  ['doctor', (args, env, platform) => runStatusOrDoctor('doctor', args, env, platform)],
  ['config', (args, env) => runConfigCommand(args, env)],
  ['gain', (args, env, platform, stdioMode) => forwardRtkSubcommand('gain', args, env, platform, stdioMode)],
  ['recall', (args, env, platform, stdioMode) => forwardRtkSubcommand('recall', args, env, platform, stdioMode)],
  ['check', (args, env, platform) => runCheckCommand(args, env, platform)],
  ['discover', (args, env, platform) => runDiscoverCommand(args, env, platform)],
]);

export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  stdioMode: ForwardStdioMode = 'capture',
): Promise<CliResult> {
  const command = argv[0];
  if (command === undefined || command === '-h' || command === '--help') {
    return { exitCode: 0, stdout: USAGE_TEXT, stderr: '' };
  }
  const handler = COMMAND_HANDLERS.get(command);
  if (handler === undefined) {
    return { exitCode: 1, stdout: '', stderr: `Unknown command: ${command}\n\n${USAGE_TEXT}` };
  }
  return handler(argv.slice(1), env, platform, stdioMode);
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

async function main(): Promise<void> {
  try {
    const res = await runCli(process.argv.slice(2), process.env, process.platform, 'inherit');
    if (res.stdout !== '') {
      process.stdout.write(res.stdout, 'utf8');
    }
    if (res.stderr !== '') {
      process.stderr.write(res.stderr, 'utf8');
    }
    process.exitCode = res.exitCode;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`agy-rtk error: ${msg}\n`, 'utf8');
    process.exitCode = 1;
  }
}

if (isMainModule()) {
  void main();
}
