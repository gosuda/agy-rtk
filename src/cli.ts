import { spawn } from 'node:child_process';
import {
  CONFIG_KEYS,
  executeConfigAction,
  loadConfig,
  resolveDataDir,
  type AgyRtkConfig,
  type RtkBinCapabilities,
} from './config';
import {
  discoverMissedSavings,
  findAntigravityTranscripts,
  formatDiscoverReport,
  MAX_DISCOVER_LIMIT,
} from './discover';
import { checkLoopbackProxy, type ProxyHealthStatus } from './proxy';
import { canExecuteRewrite, evaluatePreToolCommand } from './rewrite';
import {
  ensureRtkCapabilities,
  resolveRtkBinary,
  type ResolvedRtk,
} from './rtk';
import {
  formatErrorMessage,
  getErrorCode,
  HOOK_BUDGET_MS,
  isMainModule,
  PLUGIN_NAME,
  PLUGIN_VERSION,
  sanitizeTerminalText,
} from './shared';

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
  `    --limit <n>                    Maximum entries to display (default: 20, max: ${MAX_DISCOVER_LIMIT})`,
  '    --transcript <path>            Explicit transcript JSONL file (repeatable)',
  '    --json                         Emit machine-readable JSON',
].join('\n') + '\n';

function isDoctorHealthy(
  resolved: ResolvedRtk | null,
  caps: RtkBinCapabilities | null,
  rejectedOverride: string | null,
  config: AgyRtkConfig,
  issues: readonly string[],
  proxy: ProxyHealthStatus,
  platform: string,
): boolean {
  return (
    canExecuteRewrite(resolved, caps, config, platform) &&
    rejectedOverride === null &&
    issues.length === 0 &&
    proxy.kind !== 'foreign_listener'
  );
}

function formatProxyLine(proxy: ProxyHealthStatus): string {
  switch (proxy.kind) {
    case 'unconfigured':
      return 'unconfigured';
    case 'healthy':
      return `healthy (${sanitizeTerminalText(proxy.url)})`;
    case 'started':
      return `started (${sanitizeTerminalText(proxy.url)})`;
    case 'starting':
      return `starting (${sanitizeTerminalText(proxy.url)})`;
    case 'foreign_listener':
      return `foreign_listener (${sanitizeTerminalText(proxy.url)})`;
    case 'start_failed':
      return `start_failed (${sanitizeTerminalText(proxy.url)}: ${sanitizeTerminalText(proxy.error)})`;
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
    `dataDir: ${sanitizeTerminalText(params.dataDir)}`,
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
      lines.push(`    - ${sanitizeTerminalText(issue)}`);
    }
  }
  lines.push('rtk:');
  if (params.resolved === null) {
    lines.push('  bin: not found');
  } else {
    lines.push(
      `  bin: ${sanitizeTerminalText(params.resolved.bin)} (source: ${params.resolved.source}, onPath: ${params.resolved.onPath})`,
    );
  }
  lines.push(`  version: ${params.caps !== null ? sanitizeTerminalText(params.caps.version) : 'unknown'}`);
  lines.push(`  capabilities: ${formatCapabilitiesLine(params.caps)}`);
  lines.push(
    `  rejectedOverride: ${params.rejectedOverride !== null ? sanitizeTerminalText(params.rejectedOverride) : 'none'}`,
  );
  lines.push(`proxy: ${formatProxyLine(params.proxy)}`);
  return `${lines.join('\n')}\n`;
}

async function runStatusOrDoctor(
  command: 'status' | 'doctor',
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: string,
): Promise<CliResult> {
  for (const arg of args) {
    if (arg !== '--json') {
      return { exitCode: 1, stdout: '', stderr: `Unknown option for ${command}: ${arg}\n` };
    }
  }
  const jsonOutput = args.length > 0;
  const deadlineMs = performance.now() + HOOK_BUDGET_MS;
  const dataDir = resolveDataDir(env, platform);
  const { config, issues } = await loadConfig(dataDir, platform);
  const { resolved, rejectedOverride } = resolveRtkBinary(env, config, platform);

  const [caps, proxy] = await Promise.all([
    resolved !== null
      ? ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms, { env, deadlineMs })
      : Promise.resolve(null),
    checkLoopbackProxy(env, resolved, null, { autoStart: false, platform, deadlineMs }),
  ]);

  const healthy = isDoctorHealthy(resolved, caps, rejectedOverride, config, issues, proxy, platform);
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

async function runConfigCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: string,
): Promise<CliResult> {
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
  const result = await executeConfigAction(resolveDataDir(env, platform), sub, args[1], args[2], platform);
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
    const detail = rejectedOverride !== null ? ` (${sanitizeTerminalText(rejectedOverride)})` : '';
    return { ok: false, message: `rtk binary not found${detail}` };
  }
  const safeBin = sanitizeTerminalText(resolved.bin);
  const caps = await ensureRtkCapabilities(dataDir, resolved.bin, config.hook_timeout_ms, { env });
  if (caps === null) {
    return { ok: false, message: `failed to probe rtk binary at ${safeBin}` };
  }
  if (!caps.isRtkTokenKiller) {
    return { ok: false, message: `${safeBin} is not Rust Token Killer (rtk gain --help failed)` };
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
      finish({
        exitCode: 1,
        stdout: '',
        stderr: `failed to run rtk ${subcommand}: ${formatErrorMessage(err)}\n`,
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
  const dataDir = resolveDataDir(env, platform);
  const { config } = await loadConfig(dataDir, platform);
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
  const res = await evaluatePreToolCommand(command, undefined, env, platform);
  if ('decision' in res && res.decision === 'deny') {
    return { exitCode: 0, stdout: `deny: ${res.reason}\n`, stderr: '' };
  }
  if ('overwrite' in res) {
    return { exitCode: 0, stdout: `rewrite: ${command} -> ${res.overwrite.CommandLine}\n`, stderr: '' };
  }
  return { exitCode: 0, stdout: `passthrough: ${command}\n`, stderr: '' };
}

type DiscoverFlags = {
  readonly limit: number;
  readonly transcripts: readonly string[];
  readonly json: boolean;
};

type DiscoverParseResult =
  | { readonly ok: true; readonly flags: DiscoverFlags }
  | { readonly ok: false; readonly error: string };

type FlagPairRead =
  | { readonly ok: true; readonly name: '--limit' | '--transcript'; readonly value: string; readonly step: number }
  | { readonly ok: false; readonly error: string };

function readDiscoverFlagPair(
  arg: string,
  nextArg: string | undefined,
): FlagPairRead | null {
  for (const name of ['--limit', '--transcript'] as const) {
    if (arg === name) {
      return nextArg === undefined
        ? { ok: false, error: `Missing value for ${name}` }
        : { ok: true, name, value: nextArg, step: 1 };
    }
    if (arg.startsWith(`${name}=`)) {
      return { ok: true, name, value: arg.slice(name.length + 1), step: 0 };
    }
  }
  return null;
}

function parseDiscoverLimit(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= MAX_DISCOVER_LIMIT ? parsed : null;
}

function parseDiscoverFlags(args: readonly string[]): DiscoverParseResult {
  let limit = DEFAULT_DISCOVER_LIMIT;
  const transcripts: string[] = [];
  let json = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (arg === '--json') {
      json = true;
      continue;
    }
    const flag = readDiscoverFlagPair(arg, args[i + 1]);
    if (flag === null) {
      return { ok: false, error: `Unknown argument for discover: ${arg}` };
    }
    if (!flag.ok) {
      return flag;
    }
    i += flag.step;
    if (flag.name === '--limit') {
      const parsed = parseDiscoverLimit(flag.value);
      if (parsed === null) {
        return {
          ok: false,
          error: `Invalid --limit value: ${flag.value} (expected integer in 1..${MAX_DISCOVER_LIMIT})`,
        };
      }
      limit = parsed;
      continue;
    }
    if (flag.value.trim() === '') {
      return { ok: false, error: 'Invalid --transcript value: path cannot be empty' };
    }
    transcripts.push(flag.value);
  }
  return { ok: true, flags: { limit, transcripts, json } };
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
  const dataDir = resolveDataDir(env, platform);
  const { config } = await loadConfig(dataDir, platform);
  const rtk = await resolveUsableRtk(dataDir, env, config, platform);
  if (!rtk.ok) {
    return { exitCode: 1, stdout: '', stderr: `${rtk.message}\n` };
  }
  if (!rtk.caps.hasAntigravityHook && !rtk.caps.hasRewrite) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `rtk (${sanitizeTerminalText(rtk.caps.version)}) at ${sanitizeTerminalText(rtk.resolved.bin)} lacks hook antigravity and rewrite; upgrade rtk to run discover\n`,
    };
  }
  const transcriptPaths =
    parsedFlags.flags.transcripts.length > 0
      ? parsedFlags.flags.transcripts
      : await findAntigravityTranscripts(env, platform);

  const report = await discoverMissedSavings({
    transcriptPaths,
    resolved: rtk.resolved,
    caps: rtk.caps,
    config,
    limit: parsedFlags.flags.limit,
    env,
    platform,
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
  ['config', (args, env, platform) => runConfigCommand(args, env, platform)],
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

async function main(): Promise<void> {
  process.stdout.on('error', (err) => {
    if (getErrorCode(err) === 'EPIPE') {
      process.exit(0);
    }
    process.exit(1);
  });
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
    process.stderr.write(`agy-rtk error: ${formatErrorMessage(err)}\n`, 'utf8');
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  void main();
}
