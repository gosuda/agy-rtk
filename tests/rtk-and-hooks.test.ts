import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  DEFAULT_CONFIG,
  executeConfigAction,
  type AgyRtkConfig,
  type AwarenessLevel,
  type RtkBinCapabilities,
} from '../src/config';
import {
  awarenessMessage,
  evaluatePreToolUse,
  handleSessionStart,
  type InjectedSystemStep,
} from '../src/hook';
import { checkLoopbackProxy } from '../src/proxy';
import {
  applyOffPathShim,
  canExecuteRewrite,
  isAlreadyRtkCommand,
  isExecutableOnPlatform,
  posixSingleQuote,
  runPreToolRewrite,
} from '../src/rewrite';
import {
  ensureRtkCapabilities,
  execSubprocess,
  resolveRtkBinary,
  type ResolvedRtk,
} from '../src/rtk';
import { stripBom } from '../src/shared';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function findRealTokenKillerRtk(): string | null {
  const { resolved } = resolveRtkBinary(process.env, DEFAULT_CONFIG);
  if (resolved === null) {
    return null;
  }
  try {
    execFileSync(resolved.bin, ['gain', '--help'], { encoding: 'utf8', timeout: 2000 });
    return resolved.bin;
  } catch {
    return null;
  }
}

const REAL_RTK_BIN = findRealTokenKillerRtk();

const tempDirs: string[] = [];
const activeHttpServers: HttpServer[] = [];
const activeTcpServers: TcpServer[] = [];
const activeSockets: Set<{ destroy(): unknown }> = new Set();
const spawnedPids: number[] = [];

let bundleTempDir = '';
let hookBundlePath = '';
let nodeExecutable = 'node';

async function makeTempDir(prefix = 'agy-rtk-hook-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function resolveHostNode(): string {
  const pathVal = process.env['PATH'] ?? '';
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of pathVal.split(path.delimiter)) {
    if (dir === '') {
      continue;
    }
    const candidate = path.join(dir, exeName);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return 'node';
}

function buildBundleTo(outfile: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['build', '--target=node', '--format=esm', `--outfile=${outfile}`, path.join(REPO_ROOT, 'src', 'hook.ts')],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
      (err, _stdout, stderr) => {
        if (err !== null) {
          reject(new Error(`bun build failed: ${err.message}\n${stderr}`));
          return;
        }
        resolve();
      },
    );
  });
}

beforeAll(async () => {
  nodeExecutable = resolveHostNode();
  bundleTempDir = await mkdtemp(path.join(tmpdir(), 'agy-rtk-bundle-'));
  hookBundlePath = path.join(bundleTempDir, 'hook.mjs');
  await buildBundleTo(hookBundlePath);
});

afterAll(async () => {
  if (bundleTempDir !== '') {
    await rm(bundleTempDir, { recursive: true, force: true });
  }
});

afterEach(async () => {
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop();
    if (pid !== undefined) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        continue;
      }
    }
  }
  while (activeSockets.size > 0) {
    for (const sock of activeSockets) {
      sock.destroy();
    }
    activeSockets.clear();
  }
  while (activeHttpServers.length > 0) {
    const srv = activeHttpServers.pop();
    if (srv !== undefined) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
  }
  while (activeTcpServers.length > 0) {
    const srv = activeTcpServers.pop();
    if (srv !== undefined) {
      srv.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

type RewriteMode = 'allow0' | 'ask3' | 'deny2_msg' | 'deny2_empty' | 'defer1' | 'identity' | 'compound';
type MockHangProbe = 'version' | 'gain' | 'antigravity-help' | 'rewrite-help' | 'llm-proxy-help';

type MockRtkMode = {
  readonly version?: string | undefined;
  readonly isTokenKiller?: boolean | undefined;
  readonly hasAntigravity?: boolean | undefined;
  readonly hasRewrite?: boolean | undefined;
  readonly hasLlmProxy?: boolean | undefined;
  readonly antigravityDecision?:
    | 'rewrite'
    | 'identity'
    | 'deny'
    | 'deny_no_reason'
    | 'defer'
    | 'corrupt'
    | 'nonzero'
    | 'hang'
    | undefined;
  readonly rewriteMode?: RewriteMode | undefined;
  readonly probeLogPath?: string | undefined;
  readonly metaLogPath?: string | undefined;
  readonly proxyPidFile?: string | undefined;
  readonly proxyStartMode?: 'ok' | 'hang' | 'fail' | 'signal' | undefined;
  readonly hangProbe?: MockHangProbe | undefined;
  readonly killProbe?: MockHangProbe | undefined;
  readonly unlinkOnProbe?: 'version' | 'gain' | undefined;
};

async function writeMockRtk(dir: string, mode: MockRtkMode = {}, fileName = 'rtk'): Promise<string> {
  await mkdir(dir, { recursive: true });
  const binPath = path.join(dir, fileName);
  const cfgJson = JSON.stringify({
    version: mode.version ?? 'rtk 1.3.0',
    isTokenKiller: mode.isTokenKiller ?? true,
    hasAntigravity: mode.hasAntigravity ?? true,
    hasRewrite: mode.hasRewrite ?? true,
    hasLlmProxy: mode.hasLlmProxy ?? false,
    antigravityDecision: mode.antigravityDecision ?? 'rewrite',
    rewriteMode: mode.rewriteMode ?? 'allow0',
    probeLogPath: mode.probeLogPath ?? '',
    metaLogPath: mode.metaLogPath ?? '',
    proxyPidFile: mode.proxyPidFile ?? '',
    proxyStartMode: mode.proxyStartMode ?? 'ok',
    hangProbe: mode.hangProbe ?? '',
    killProbe: mode.killProbe ?? '',
    unlinkOnProbe: mode.unlinkOnProbe ?? '',
    selfPath: binPath,
  });
  const script = `#!${process.execPath}
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
const cfg = ${cfgJson};
const args = process.argv.slice(2);
async function hangForever() {
  setTimeout(() => process.exit(0), 10_000);
  await new Promise(() => {});
}
if (cfg.probeLogPath) {
  appendFileSync(cfg.probeLogPath, JSON.stringify(args) + '\\n');
}
if (cfg.metaLogPath) {
  appendFileSync(
    cfg.metaLogPath,
    JSON.stringify({ args, cwd: process.cwd(), marker: process.env.TEST_PROBE_MARKER ?? '' }) + '\\n',
  );
}
if (args[0] === '--version') {
  if (cfg.hangProbe === 'version') await hangForever();
  if (cfg.killProbe === 'version') process.kill(process.pid, 'SIGKILL');
  if (cfg.unlinkOnProbe === 'version') unlinkSync(cfg.selfPath);
  console.log(cfg.version);
  process.exit(0);
}
if (args[0] === 'gain' && args[1] === '--help') {
  if (cfg.hangProbe === 'gain') await hangForever();
  if (cfg.killProbe === 'gain') process.kill(process.pid, 'SIGKILL');
  if (cfg.unlinkOnProbe === 'gain') unlinkSync(cfg.selfPath);
  process.exit(cfg.isTokenKiller ? 0 : 1);
}
if (args[0] === 'hook' && args[1] === 'antigravity' && args[2] === '--help') {
  if (cfg.hangProbe === 'antigravity-help') await hangForever();
  if (cfg.killProbe === 'antigravity-help') process.kill(process.pid, 'SIGKILL');
  process.exit(cfg.hasAntigravity ? 0 : 1);
}
if (args[0] === 'rewrite' && args[1] === '--help') {
  if (cfg.hangProbe === 'rewrite-help') await hangForever();
  if (cfg.killProbe === 'rewrite-help') process.kill(process.pid, 'SIGKILL');
  process.exit(cfg.hasRewrite ? 0 : 1);
}
if (args[0] === 'llm-proxy' && args[1] === '--help') {
  if (cfg.hangProbe === 'llm-proxy-help') await hangForever();
  if (cfg.killProbe === 'llm-proxy-help') process.kill(process.pid, 'SIGKILL');
  process.exit(cfg.hasLlmProxy ? 0 : 1);
}
if (args[0] === 'hook' && args[1] === 'antigravity') {
  if (cfg.antigravityDecision === 'hang') {
    await hangForever();
  }
  if (cfg.antigravityDecision === 'nonzero') process.exit(1);
  if (cfg.antigravityDecision === 'corrupt') {
    process.stdout.write('{broken json\\n');
    process.exit(0);
  }
  if (cfg.antigravityDecision === 'deny') {
    console.log(JSON.stringify({ decision: 'deny', reason: 'Denied by mock RTK rule' }));
    process.exit(0);
  }
  if (cfg.antigravityDecision === 'deny_no_reason') {
    console.log(JSON.stringify({ decision: 'deny' }));
    process.exit(0);
  }
  const raw = readFileSync(0, 'utf8');
  let cmd = '';
  try {
    const parsed = JSON.parse(raw);
    const toolArgs = parsed?.toolCall?.args;
    cmd = toolArgs?.CommandLine ?? toolArgs?.command ?? toolArgs?.cmd ?? '';
  } catch {}
  if (cfg.antigravityDecision === 'identity') {
    console.log(JSON.stringify({
      decision: 'allow',
      reason: 'Rewritten by rtk for token optimization.',
      overwrite: { CommandLine: cmd.trim() },
    }));
    process.exit(0);
  }
  if (cfg.antigravityDecision === 'defer' || !cmd || cmd.trimStart().startsWith('rtk ')) {
    console.log(JSON.stringify({ decision: 'allow' }));
    process.exit(0);
  }
  console.log(JSON.stringify({
    decision: 'allow',
    reason: 'Rewritten by rtk for token optimization.',
    overwrite: { CommandLine: 'rtk ' + cmd.trim() },
  }));
  process.exit(0);
}
if (args[0] === 'rewrite') {
  const cmd = args[args.length - 1] ?? '';
  if (cfg.rewriteMode === 'deny2_msg') {
    process.stdout.write('Blocked by rtk rewrite policy\\n');
    process.exit(2);
  }
  if (cfg.rewriteMode === 'deny2_empty') process.exit(2);
  if (cfg.rewriteMode === 'defer1') process.exit(1);
  if (cfg.rewriteMode === 'identity') {
    process.stdout.write(cmd.trim() + '\\n');
    process.exit(0);
  }
  if (cfg.rewriteMode === 'compound') {
    process.stdout.write(cmd.replace('cargo test', 'rtk cargo test') + '\\n');
    process.exit(0);
  }
  if (cfg.rewriteMode === 'ask3') {
    process.stdout.write('rtk ' + cmd.trim() + '\\n');
    process.exit(3);
  }
  process.stdout.write('rtk ' + cmd.trim() + '\\n');
  process.exit(0);
}
if (args[0] === 'llm-proxy' && args[1] === 'start') {
  if (cfg.proxyPidFile) {
    writeFileSync(cfg.proxyPidFile, String(process.pid), 'utf8');
  }
  if (cfg.proxyStartMode === 'fail') process.exit(1);
  if (cfg.proxyStartMode === 'signal') process.kill(process.pid, 'SIGTERM');
  if (cfg.proxyStartMode === 'hang') process.exit(0);
  const bindIdx = args.indexOf('--bind');
  const bindVal = bindIdx >= 0 ? (args[bindIdx + 1] ?? '') : '';
  const colonIdx = bindVal.lastIndexOf(':');
  const host = colonIdx > 0 ? bindVal.slice(0, colonIdx).replace(/^\\[|\\]$/g, '') : '127.0.0.1';
  const port = colonIdx > 0 ? Number(bindVal.slice(colonIdx + 1)) : 0;
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', service: 'rtk-proxy' }));
  });
  server.listen(port, host);
  setTimeout(() => process.exit(0), 5000);
  await new Promise(() => {});
}
if (args[0] === 'git' && args[1] === 'status') {
  console.log('mock-rtk-ran:' + args.join(' '));
  process.exit(0);
}
process.exit(0);
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

function makeEnv(
  home: string,
  dataDir: string,
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  const base: Record<string, string | undefined> = {
    HOME: home,
    AGY_RTK_DATA_DIR: dataDir,
    PATH: '',
  };
  for (const [k, v] of Object.entries(extra)) {
    base[k] = v;
  }
  return base;
}

async function runHookProcess(
  args: readonly string[],
  stdinText: string,
  env: NodeJS.ProcessEnv,
  cwd?: string,
  bundleFile = hookBundlePath,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  const res = await execSubprocess(nodeExecutable, [bundleFile, ...args], {
    stdinText,
    env,
    cwd,
    timeoutMs: 8_000,
  });
  return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
}

async function startHttpServer(
  handler: (url: string) => {
    readonly status: number;
    readonly body: string;
    readonly headers?: Record<string, string>;
  },
  host = '127.0.0.1',
): Promise<{ readonly url: string; readonly port: number; readonly bind: string }> {
  const srv = createHttpServer((req, res) => {
    const reply = handler(req.url ?? '/');
    res.writeHead(reply.status, reply.headers);
    res.end(reply.body);
  });
  srv.on('connection', (sock) => {
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
  });
  activeHttpServers.push(srv);
  await new Promise<void>((resolve) => {
    srv.listen(0, host, () => resolve());
  });
  const addr = srv.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('Unexpected server address');
  }
  const hostText = host === '::1' ? '[::1]' : host;
  return {
    url: `http://${hostText}:${addr.port}`,
    port: addr.port,
    bind: `${hostText}:${addr.port}`,
  };
}

async function reserveUnusedLoopbackPort(): Promise<number> {
  const srv = createHttpServer((_req, res) => {
    res.end('closing');
  });
  await new Promise<void>((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = srv.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('Unexpected server address');
  }
  const port = addr.port;
  await new Promise<void>((resolve) => {
    srv.close(() => resolve());
  });
  return port;
}

function preToolPayload(commandLine: string, toolName = 'run_command', cwd?: string): string {
  return JSON.stringify({
    hookEventName: 'PreToolUse',
    toolCall: {
      name: toolName,
      args: {
        CommandLine: commandLine,
        ...(cwd !== undefined ? { Cwd: cwd } : {}),
      },
    },
  });
}

function asPlainObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected plain object');
  }
  const obj: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    obj[k] = v;
  }
  return obj;
}

function readInjectSteps(obj: Record<string, unknown>): readonly InjectedSystemStep[] {
  const raw = obj['injectSteps'];
  if (!Array.isArray(raw)) {
    return [];
  }
  const steps: InjectedSystemStep[] = [];
  for (const item of raw) {
    const stepObj = asPlainObject(item);
    const msgObj = asPlainObject(stepObj['systemMessage']);
    const msg = msgObj['systemMessage'];
    if (typeof msg !== 'string') {
      throw new Error('Expected string systemMessage');
    }
    const meta = msgObj['metadata'];
    if (meta === undefined) {
      steps.push({ systemMessage: { systemMessage: msg } });
      continue;
    }
    const metaObj = asPlainObject(meta);
    const md = metaObj['user_markdown'];
    if (typeof md !== 'string') {
      throw new Error('Expected string user_markdown');
    }
    steps.push({ systemMessage: { systemMessage: msg, metadata: { user_markdown: md } } });
  }
  return steps;
}

function parseSingleLineJson(stdout: string): Record<string, unknown> {
  const trimmed = stdout.trim();
  expect(trimmed).not.toBe('');
  expect(trimmed.includes('\n')).toBe(false);
  const parsed: unknown = JSON.parse(trimmed);
  return asPlainObject(parsed);
}

describe('GUI-safe rtk binary resolution', () => {
  test('skips directory named rtk and non-executable files on PATH', async () => {
    const dir = await makeTempDir();
    const dirNamedRtk = path.join(dir, 'bin1', 'rtk');
    await mkdir(dirNamedRtk, { recursive: true });

    const nonExecDir = path.join(dir, 'bin2');
    await mkdir(nonExecDir, { recursive: true });
    const nonExecBin = path.join(nonExecDir, 'rtk');
    await writeFile(nonExecBin, '#!/bin/sh\necho no\n', 'utf8');
    await chmod(nonExecBin, 0o644);

    const execDir = path.join(dir, 'bin3');
    const execBin = await writeMockRtk(execDir);

    const res = resolveRtkBinary(
      makeEnv(dir, dir, { PATH: `${path.join(dir, 'bin1')}:${nonExecDir}:${execDir}` }),
      DEFAULT_CONFIG,
      'linux',
    );
    expect(res.rejectedOverride).toBeNull();
    expect(res.resolved).toEqual({ bin: execBin, source: 'PATH', onPath: true });
  });

  test('enforces precedence RTK_BIN > config.rtk_bin > PATH > fallback and rejects invalid overrides', async () => {
    const home = await makeTempDir();
    const pathDir = path.join(home, 'path-bin');
    const envBinDir = path.join(home, 'env-bin');
    const cfgBinDir = path.join(home, 'cfg-bin');
    const cargoDir = path.join(home, '.cargo', 'bin');

    const pathBin = await writeMockRtk(pathDir);
    const envBin = await writeMockRtk(envBinDir);
    const cfgBin = await writeMockRtk(cfgBinDir);
    const cargoBin = await writeMockRtk(cargoDir);

    const cfgWithBin: AgyRtkConfig = { ...DEFAULT_CONFIG, rtk_bin: cfgBin };

    const envBeatsPath = resolveRtkBinary(
      makeEnv(home, home, { PATH: pathDir, RTK_BIN: envBin }),
      cfgWithBin,
      'linux',
    );
    expect(envBeatsPath.resolved).toEqual({ bin: envBin, source: 'RTK_BIN', onPath: false });
    expect(envBeatsPath.rejectedOverride).toBeNull();

    const shadowedEnv = resolveRtkBinary(
      makeEnv(home, home, { PATH: `${pathDir}:${envBinDir}`, RTK_BIN: envBin }),
      cfgWithBin,
      'linux',
    );
    expect(shadowedEnv.resolved).toEqual({ bin: envBin, source: 'RTK_BIN', onPath: false });

    const onPathEnv = resolveRtkBinary(
      makeEnv(home, home, { PATH: `${envBinDir}/:${pathDir}`, RTK_BIN: envBin }),
      cfgWithBin,
      'linux',
    );
    expect(onPathEnv.resolved).toEqual({ bin: envBin, source: 'RTK_BIN', onPath: true });

    const cfgBeatsPath = resolveRtkBinary(
      makeEnv(home, home, { PATH: pathDir }),
      cfgWithBin,
      'linux',
    );
    expect(cfgBeatsPath.resolved).toEqual({ bin: cfgBin, source: 'config.rtk_bin', onPath: false });

    const winPath = resolveRtkBinary(
      makeEnv(home, home, { PATH: pathDir }),
      DEFAULT_CONFIG,
      'linux',
    );
    expect(winPath.resolved).toEqual({ bin: pathBin, source: 'PATH', onPath: true });

    const winFallback = resolveRtkBinary(makeEnv(home, home, { PATH: '' }), DEFAULT_CONFIG, 'linux');
    expect(winFallback.resolved).toEqual({ bin: cargoBin, source: 'fallback', onPath: false });

    const invalidEnvFallsToCfg = resolveRtkBinary(
      makeEnv(home, home, { PATH: pathDir, RTK_BIN: 'relative/rtk' }),
      cfgWithBin,
      'linux',
    );
    expect(invalidEnvFallsToCfg.rejectedOverride).toContain('RTK_BIN=relative/rtk ignored');
    expect(invalidEnvFallsToCfg.resolved).toEqual({ bin: cfgBin, source: 'config.rtk_bin', onPath: false });

    const invalidEnvFallsToPath = resolveRtkBinary(
      makeEnv(home, home, { PATH: pathDir, RTK_BIN: 'relative/rtk' }),
      DEFAULT_CONFIG,
      'linux',
    );
    expect(invalidEnvFallsToPath.rejectedOverride).toContain('RTK_BIN=relative/rtk ignored');
    expect(invalidEnvFallsToPath.resolved).toEqual({ bin: pathBin, source: 'PATH', onPath: true });

    const wrongBasename = resolveRtkBinary(
      makeEnv(home, home, { PATH: '' }),
      { ...DEFAULT_CONFIG, rtk_bin: path.join(home, 'not-rtk') },
      'linux',
    );
    expect(wrongBasename.rejectedOverride).toContain('config.rtk_bin=');
    expect(wrongBasename.resolved).toEqual({ bin: cargoBin, source: 'fallback', onPath: false });

    const symDir = path.join(home, 'sym-bin');
    await mkdir(symDir, { recursive: true });
    await symlink(envBin, path.join(symDir, 'rtk'));
    const symlinkMatch = resolveRtkBinary(
      makeEnv(home, home, { PATH: `${symDir}:${pathDir}`, RTK_BIN: envBin }),
      DEFAULT_CONFIG,
      'linux',
    );
    expect(symlinkMatch.resolved).toEqual({ bin: envBin, source: 'RTK_BIN', onPath: true });
    const symlinkShadowed = resolveRtkBinary(
      makeEnv(home, home, { PATH: `${pathDir}:${symDir}`, RTK_BIN: envBin }),
      DEFAULT_CONFIG,
      'linux',
    );
    expect(symlinkShadowed.resolved).toEqual({ bin: envBin, source: 'RTK_BIN', onPath: false });
  });

  test('guards against empty/relative POSIX PATH entries, relative HOME, and PATHEXT traversal or script extensions', async () => {
    const home = await makeTempDir();
    const realDir = path.join(home, 'realbin');
    const realBin = await writeMockRtk(realDir);

    const leadingEmpty = resolveRtkBinary(
      makeEnv(home, home, { PATH: `:${realDir}:/usr/bin` }),
      DEFAULT_CONFIG,
      'linux',
    );
    expect(leadingEmpty.resolved).toEqual({ bin: realBin, source: 'PATH', onPath: false });

    const leadingDot = resolveRtkBinary(
      makeEnv(home, home, { PATH: `.:${realDir}:/usr/bin` }),
      DEFAULT_CONFIG,
      'linux',
    );
    expect(leadingDot.resolved).toEqual({ bin: realBin, source: 'PATH', onPath: false });

    const overrideWithLeadingEmpty = resolveRtkBinary(
      makeEnv(home, home, { PATH: `:${realDir}`, RTK_BIN: realBin }),
      DEFAULT_CONFIG,
      'linux',
    );
    expect(overrideWithLeadingEmpty.resolved).toEqual({ bin: realBin, source: 'RTK_BIN', onPath: false });

    const trailingDot = resolveRtkBinary(
      makeEnv(home, home, { PATH: `${realDir}:.` }),
      DEFAULT_CONFIG,
      'linux',
    );
    expect(trailingDot.resolved).toEqual({ bin: realBin, source: 'PATH', onPath: true });

    const relativeHome = resolveRtkBinary(
      { HOME: '.', USERPROFILE: '', PATH: '' },
      DEFAULT_CONFIG,
      'win32',
    );
    expect(relativeHome.resolved).toBeNull();

    const winDir = path.join(home, 'win-bin');
    await writeMockRtk(winDir, {}, 'rtk.cmd');
    await writeMockRtk(winDir, {}, 'rtk.bat');
    await writeMockRtk(home, {}, 'evil.exe');
    const cmdOnly = resolveRtkBinary(
      { HOME: home, Path: winDir, PATHEXT: '/../../evil.exe;.CMD;.BAT' },
      DEFAULT_CONFIG,
      'win32',
    );
    expect(cmdOnly.resolved).toBeNull();

    const rtkCom = await writeMockRtk(winDir, {}, 'rtk.com');
    const comRes = resolveRtkBinary(
      { HOME: home, Path: winDir, PATHEXT: '/../../evil.exe;.CMD;.COM' },
      DEFAULT_CONFIG,
      'win32',
    );
    expect(comRes.resolved).toEqual({ bin: rtkCom, source: 'PATH', onPath: true });
  });

  test('supports win32 PATH, PATHEXT, and %LOCALAPPDATA% fallback rules', async () => {
    const home = await makeTempDir();
    const localApp = path.join(home, 'LocalAppData');
    const cargoWinDir = path.join(localApp, 'cargo', 'bin');
    const rtkExe = await writeMockRtk(cargoWinDir, {}, 'rtk.exe');
    const altWinDir = path.join(home, 'alt-win-bin');
    const altRtkExe = await writeMockRtk(altWinDir, {}, 'rtk.exe');

    const winFallback = resolveRtkBinary(
      { HOME: home, LOCALAPPDATA: localApp, Path: '', PATHEXT: '.EXE;.CMD' },
      DEFAULT_CONFIG,
      'win32',
    );
    expect(winFallback.resolved).toEqual({ bin: rtkExe, source: 'fallback', onPath: false });

    const onPathWin = resolveRtkBinary(
      { HOME: home, Path: `${cargoWinDir}/`, PATHEXT: '.EXE' },
      DEFAULT_CONFIG,
      'win32',
    );
    expect(onPathWin.resolved).toEqual({ bin: rtkExe, source: 'PATH', onPath: true });

    const overrideOnPathWin = resolveRtkBinary(
      { HOME: home, Path: `${cargoWinDir}/`, RTK_BIN: rtkExe, PATHEXT: '.EXE' },
      DEFAULT_CONFIG,
      'win32',
    );
    expect(overrideOnPathWin.resolved).toEqual({ bin: rtkExe, source: 'RTK_BIN', onPath: true });

    const lowerEnvOverrideWin = resolveRtkBinary(
      { HOME: home, Path: `${cargoWinDir}/`, rtk_bin: altRtkExe, PATHEXT: '.EXE' },
      DEFAULT_CONFIG,
      'win32',
    );
    expect(lowerEnvOverrideWin.resolved).toEqual({ bin: altRtkExe, source: 'RTK_BIN', onPath: false });

    const missingWin = resolveRtkBinary({ HOME: home, Path: '' }, DEFAULT_CONFIG, 'win32');
    expect(missingWin).toEqual({ resolved: null, rejectedOverride: null });
  });
});

describe('POSIX off-PATH shim, quoting, and isAlreadyRtkCommand', () => {
  test('posixSingleQuote round-trips shell metacharacters faithfully through /bin/sh', async () => {
    const corpus = [
      '/opt/rtk/bin',
      "/tmp/a'b $HOME/bin",
      '/tmp/$(echo pwned)/`uname`/"quoted";*?[a]',
      '/tmp/multi\nline\tdir\\slash',
    ];
    for (const sample of corpus) {
      const quoted = posixSingleQuote(sample);
      const res = await execSubprocess('/bin/sh', ['-c', `printf '%s' ${quoted}`], {
        env: { HOME: '/nonexistent', PATH: '/usr/bin:/bin' },
        timeoutMs: 3000,
      });
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toBe(sample);
    }
  });

  test('applyOffPathShim and isExecutableOnPlatform reject colon/newline/NUL/relative dirs', () => {
    const onPath: ResolvedRtk = { bin: '/usr/bin/rtk', source: 'PATH', onPath: true };
    const offPath: ResolvedRtk = { bin: "/opt/my 'bin/rtk", source: 'fallback', onPath: false };

    expect(applyOffPathShim('rtk git status', onPath, DEFAULT_CONFIG, 'linux')).toEqual({
      ok: true,
      command: 'rtk git status',
    });

    const shimmed = applyOffPathShim('rtk git status', offPath, DEFAULT_CONFIG, 'linux');
    expect(shimmed.ok).toBe(true);
    if (shimmed.ok) {
      expect(shimmed.command).toContain(posixSingleQuote("/opt/my 'bin"));
      expect(shimmed.command.endsWith('; rtk git status')).toBe(true);
    }

    expect(
      applyOffPathShim('rtk git status', offPath, { ...DEFAULT_CONFIG, off_path_shim: false }, 'linux'),
    ).toEqual({ ok: false, reason: 'off-path-unshimmed' });

    expect(applyOffPathShim('rtk git status', offPath, DEFAULT_CONFIG, 'win32')).toEqual({
      ok: false,
      reason: 'off-path-unshimmed',
    });

    for (const unsafeBin of ['/tmp/dir:/rtk', '/tmp/a\nb/rtk', '/tmp/a\rb/rtk', 'relative/rtk']) {
      const unsafeResolved: ResolvedRtk = { bin: unsafeBin, source: 'RTK_BIN', onPath: false };
      expect(isExecutableOnPlatform(unsafeResolved, DEFAULT_CONFIG, 'linux')).toBe(false);
      expect(applyOffPathShim('rtk git status', unsafeResolved, DEFAULT_CONFIG, 'linux')).toEqual({
        ok: false,
        reason: 'off-path-unshimmed',
      });
    }
  });

  test('isAlreadyRtkCommand is O(n) without ReDoS and handles shims, compound ops, env prefixes, tabs, and POSIX single quotes', () => {
    const trueCases = [
      'rtk git status',
      '  rtk cargo test',
      'rtk\tgit status',
      'export PATH="${PATH:+$PATH:}"\'/opt/rtk/bin\'; rtk git status',
      'export PATH=\'/opt/rtk/bin\'"${PATH:+:$PATH}"; rtk git status',
      'export PATH=\'/tmp/a\'\\\'\'b;c\'"${PATH:+:$PATH}"; rtk git status',
      'export PATH=/usr/local/bin;rtk ls',
      'cd /tmp && rtk git status',
      'FOO=1 BAR="x y" rtk git status',
      'false || rtk cargo test',
      'cat file | rtk summary',
      "echo 'a\\' ; rtk git status",
    ];
    for (const cmd of trueCases) {
      expect(isAlreadyRtkCommand(cmd)).toBe(true);
    }

    const falseCases = [
      'git status',
      'rtk',
      'rtk   ',
      'rtk; git status',
      'echo rtk git status',
      'echo "&& rtk git status"',
      "echo '&& rtk git status'",
      'echo foo\\; rtk git status',
      'export PATH=/usr/local/bin:/usr/bin:/bin && git status',
    ];
    for (const cmd of falseCases) {
      expect(isAlreadyRtkCommand(cmd)).toBe(false);
    }

    const redosInput = `export PATH=${Array.from({ length: 80 }, (_, idx) => `/dir${idx}`).join(':')} && git status`;
    const started = performance.now();
    expect(isAlreadyRtkCommand(redosInput)).toBe(false);
    expect(performance.now() - started).toBeLessThan(50);
  });

  test('stripBom removes one or more leading BOM codepoints', () => {
    expect(stripBom('\uFEFF\uFEFF{"a":1}')).toBe('{"a":1}');
    expect(stripBom('plain')).toBe('plain');
  });
});

describe('capability probing, env forwarding, and stat cache', () => {
  test('probes capabilities concurrently, forwards caller env, sanitizes version, and caches across alternating binaries', async () => {
    const dir = await makeTempDir();
    const dataDir = path.join(dir, 'data');
    const probeLog1 = path.join(dir, 'probes1.log');
    const metaLog1 = path.join(dir, 'meta1.log');
    const bin1 = await writeMockRtk(path.join(dir, 'bin1'), {
      version: `rtk 1.3.0\u001b[31m-extra\nsecond-line-${'x'.repeat(80)}`,
      isTokenKiller: true,
      hasAntigravity: true,
      hasRewrite: true,
      hasLlmProxy: true,
      probeLogPath: probeLog1,
      metaLogPath: metaLog1,
    });
    const probeLog2 = path.join(dir, 'probes2.log');
    const bin2 = await writeMockRtk(path.join(dir, 'bin2'), {
      version: 'rtk 1.2.0',
      isTokenKiller: true,
      hasAntigravity: false,
      hasRewrite: true,
      hasLlmProxy: false,
      probeLogPath: probeLog2,
    });

    const first = await ensureRtkCapabilities(dataDir, bin1, 2500, {
      env: { ...process.env, TEST_PROBE_MARKER: 'isolated-marker' },
    });
    expect(first).not.toBeNull();
    expect(first?.version).toBe('1.3.0-extra');
    expect(first?.isRtkTokenKiller).toBe(true);
    expect(first?.hasAntigravityHook).toBe(true);
    expect(first?.hasRewrite).toBe(true);
    expect(first?.hasLlmProxy).toBe(true);

    const metaLines = (await readFile(metaLog1, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => asPlainObject(JSON.parse(line)));
    expect(metaLines).toHaveLength(5);
    expect(metaLines.every((entry) => entry['marker'] === 'isolated-marker')).toBe(true);

    const secondBin = await ensureRtkCapabilities(dataDir, bin2, 2500);
    expect(secondBin?.version).toBe('1.2.0');
    expect((await readFile(probeLog2, 'utf8')).trim().split('\n')).toHaveLength(5);

    const hitBin1 = await ensureRtkCapabilities(dataDir, bin1, 2500);
    expect(hitBin1).toEqual(first);
    expect((await readFile(probeLog1, 'utf8')).trim().split('\n')).toHaveLength(5);

    const hitBin2 = await ensureRtkCapabilities(dataDir, bin2, 2500);
    expect(hitBin2).toEqual(secondBin);
    expect((await readFile(probeLog2, 'utf8')).trim().split('\n')).toHaveLength(5);

    const st = await stat(bin1);
    const newer = new Date(st.mtimeMs + 5000);
    await utimes(bin1, newer, newer);
    const third = await ensureRtkCapabilities(dataDir, bin1, 2500);
    expect(third?.isRtkTokenKiller).toBe(true);
    expect((await readFile(probeLog1, 'utf8')).trim().split('\n')).toHaveLength(10);
  });

  test('marks wrong-package rtk as isRtkTokenKiller=false and returns null on missing bin', async () => {
    const dir = await makeTempDir();
    const bin = await writeMockRtk(path.join(dir, 'bin'), { isTokenKiller: false });
    const caps = await ensureRtkCapabilities(path.join(dir, 'data'), bin, 2500);
    expect(caps?.isRtkTokenKiller).toBe(false);
    expect(caps?.hasAntigravityHook).toBe(false);
    expect(caps?.hasRewrite).toBe(false);
    expect(caps?.hasLlmProxy).toBe(false);

    expect(
      await ensureRtkCapabilities(path.join(dir, 'data'), path.join(dir, 'missing'), 2500),
    ).toBeNull();
  });

  test('returns null without writing bin-cache.json when any sub-probe times out', async () => {
    const dir = await makeTempDir();
    const cases: ReadonlyArray<{ readonly hangProbe: MockHangProbe; readonly expectedArgv: string }> = [
      { hangProbe: 'version', expectedArgv: '["--version"]' },
      { hangProbe: 'gain', expectedArgv: '["gain","--help"]' },
      { hangProbe: 'antigravity-help', expectedArgv: '["hook","antigravity","--help"]' },
      { hangProbe: 'rewrite-help', expectedArgv: '["rewrite","--help"]' },
      { hangProbe: 'llm-proxy-help', expectedArgv: '["llm-proxy","--help"]' },
    ];
    for (const entry of cases) {
      const dataDir = path.join(dir, `data-${entry.hangProbe}`);
      const probeLog = path.join(dir, `probes-${entry.hangProbe}.log`);
      const bin = await writeMockRtk(path.join(dir, `bin-${entry.hangProbe}`), {
        hangProbe: entry.hangProbe,
        hasAntigravity: true,
        hasRewrite: true,
        hasLlmProxy: true,
        probeLogPath: probeLog,
      });
      const caps = await ensureRtkCapabilities(dataDir, bin, 350);
      expect(caps).toBeNull();
      expect(existsSync(path.join(dataDir, 'bin-cache.json'))).toBe(false);
      const logged = (await readFile(probeLog, 'utf8')).trim().split('\n');
      expect(logged).toContain(entry.expectedArgv);
    }
  });

  test('returns null without writing bin-cache.json when a sub-probe fails to spawn or is killed by signal', async () => {
    const dir = await makeTempDir();
    for (const unlinkOnProbe of ['version', 'gain'] as const) {
      const dataDir = path.join(dir, `data-spawn-${unlinkOnProbe}`);
      const bin = await writeMockRtk(path.join(dir, `bin-spawn-${unlinkOnProbe}`), {
        unlinkOnProbe,
        hasAntigravity: true,
        hasRewrite: true,
        hasLlmProxy: true,
      });
      expect(await ensureRtkCapabilities(dataDir, bin, 2500)).toBeNull();
      expect(existsSync(path.join(dataDir, 'bin-cache.json'))).toBe(false);
    }

    for (const killProbe of ['version', 'gain', 'rewrite-help'] as const) {
      const dataDir = path.join(dir, `data-kill-${killProbe}`);
      const bin = await writeMockRtk(path.join(dir, `bin-kill-${killProbe}`), {
        killProbe,
        hasAntigravity: true,
        hasRewrite: true,
        hasLlmProxy: true,
      });
      expect(await ensureRtkCapabilities(dataDir, bin, 2500)).toBeNull();
      expect(existsSync(path.join(dataDir, 'bin-cache.json'))).toBe(false);
    }
  });
});

describe('e2e node hook.mjs PreToolUse', () => {
  test('rewrites on-PATH, off-PATH shimmed (executed via sh -c), normalizes toolCall.arguments/cwd, and caches probes', async () => {
    const dir = await makeTempDir();
    const home = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    const probeLog = path.join(dir, 'probes.log');
    const metaLog = path.join(dir, 'meta.log');
    const workDir = path.join(dir, 'workspace-cwd');
    await mkdir(workDir, { recursive: true });
    const onPathDir = path.join(dir, 'on-path');
    await writeMockRtk(onPathDir, { probeLogPath: probeLog, metaLogPath: metaLog });

    const payload = preToolPayload('git status', 'run_command', workDir);
    const call1 = await runHookProcess(['PreToolUse'], payload, makeEnv(home, dataDir, { PATH: onPathDir }));
    expect(call1.exitCode).toBe(0);
    expect(parseSingleLineJson(call1.stdout)).toEqual({
      decision: 'allow',
      reason: 'Rewritten by agy-rtk for token optimization.',
      overwrite: { CommandLine: 'rtk git status' },
    });

    const linesAfterCall1 = (await readFile(probeLog, 'utf8')).trim().split('\n');
    expect(linesAfterCall1.filter((l) => l.includes('--help') || l.includes('--version')).length).toBe(5);

    const metaEntries = (await readFile(metaLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => asPlainObject(JSON.parse(line)));
    const hookEntry = metaEntries[metaEntries.length - 1];
    expect(hookEntry?.['cwd']).toBe(workDir);

    const call2 = await runHookProcess(['PreToolUse'], payload, makeEnv(home, dataDir, { PATH: onPathDir }));
    expect(call2.exitCode).toBe(0);
    expect(parseSingleLineJson(call2.stdout)).toEqual({
      decision: 'allow',
      reason: 'Rewritten by agy-rtk for token optimization.',
      overwrite: { CommandLine: 'rtk git status' },
    });
    const linesAfterCall2 = (await readFile(probeLog, 'utf8')).trim().split('\n');
    expect(linesAfterCall2.length).toBe(linesAfterCall1.length + 1);
    expect(linesAfterCall2[linesAfterCall2.length - 1]).toBe('["hook","antigravity"]');

    const argumentsPayloads = [
      JSON.stringify({
        hook_event_name: 'PreToolUse',
        workspacePaths: [workDir],
        toolCall: { name: 'run_command', arguments: { command: 'git status' } },
      }),
      JSON.stringify({
        hookEventName: 'PreToolUse',
        cwd: workDir,
        toolCall: { name: 'run_command', args: {}, arguments: { cmd: 'git status' } },
      }),
    ];
    for (const altPayload of argumentsPayloads) {
      const altRes = await runHookProcess([], altPayload, makeEnv(home, dataDir, { PATH: onPathDir }));
      expect(altRes.exitCode).toBe(0);
      expect(parseSingleLineJson(altRes.stdout)).toEqual({
        decision: 'allow',
        reason: 'Rewritten by agy-rtk for token optimization.',
        overwrite: { CommandLine: 'rtk git status' },
      });
    }

    const offPathDir = path.join(dir, "off path 'dir");
    const offPathBin = await writeMockRtk(offPathDir);
    const offDataDir = path.join(dir, 'data-off');
    const offEnv = makeEnv(home, offDataDir, { PATH: '/usr/bin:/bin', RTK_BIN: offPathBin });
    const offCall = await runHookProcess(['PreToolUse'], payload, offEnv);
    expect(offCall.exitCode).toBe(0);
    const offJson = parseSingleLineJson(offCall.stdout);
    expect(offJson['decision']).toBe('allow');
    const shimmedCmd = asPlainObject(offJson['overwrite'])['CommandLine'];
    if (typeof shimmedCmd !== 'string') {
      throw new Error('Expected CommandLine string');
    }
    expect(shimmedCmd).toContain(posixSingleQuote(offPathDir));
    expect(shimmedCmd.endsWith('; rtk git status')).toBe(true);

    const shellExec = await execSubprocess('/bin/sh', ['-c', shimmedCmd], {
      env: { PATH: '/usr/bin:/bin' },
      timeoutMs: 3000,
    });
    expect(shellExec.exitCode).toBe(0);
    expect(shellExec.stdout.trim()).toBe('mock-rtk-ran:git status');

    await executeConfigAction(offDataDir, 'set', 'off_path_shim', 'false');
    const unshimmedCall = await runHookProcess(['PreToolUse'], payload, offEnv);
    expect(unshimmedCall.exitCode).toBe(0);
    expect(parseSingleLineJson(unshimmedCall.stdout)).toEqual({});

    const wrongPathDir = path.join(dir, 'wrong-on-path');
    await mkdir(wrongPathDir, { recursive: true });
    await writeFile(path.join(wrongPathDir, 'rtk'), '#!/bin/sh\necho wrong-rtk-ran >&2\nexit 99\n', 'utf8');
    await chmod(path.join(wrongPathDir, 'rtk'), 0o755);

    const overrideDir = path.join(dir, 'valid-override');
    const overrideProbeLog = path.join(dir, 'override-probes.log');
    const overrideBin = await writeMockRtk(overrideDir, { probeLogPath: overrideProbeLog });
    const overrideDataDir = path.join(dir, 'data-override-collision');
    const collisionPath = `${wrongPathDir}:${overrideDir}:/usr/bin:/bin`;
    const overrideEnv = makeEnv(home, overrideDataDir, { PATH: collisionPath, RTK_BIN: overrideBin });
    const overrideCall = await runHookProcess(['PreToolUse'], payload, overrideEnv);
    expect(overrideCall.exitCode).toBe(0);
    const overrideCmd = asPlainObject(parseSingleLineJson(overrideCall.stdout)['overwrite'])['CommandLine'];
    if (typeof overrideCmd !== 'string') {
      throw new Error('Expected CommandLine string');
    }
    const overrideCall2 = await runHookProcess(['PreToolUse'], payload, overrideEnv);
    expect(overrideCall2.exitCode).toBe(0);
    const overrideLogs = (await readFile(overrideProbeLog, 'utf8')).trim().split('\n');
    expect(overrideLogs.filter((l) => l.includes('--help') || l.includes('--version'))).toHaveLength(5);
    const overrideShell = await execSubprocess('/bin/sh', ['-c', overrideCmd], {
      env: { PATH: collisionPath },
      timeoutMs: 3000,
    });
    expect(overrideShell.exitCode).toBe(0);
    expect(overrideShell.stdout.trim()).toBe('mock-rtk-ran:git status');

    const cfgCollisionData = path.join(dir, 'data-cfg-collision');
    await executeConfigAction(cfgCollisionData, 'set', 'rtk_bin', overrideBin);
    const cfgCollisionEnv = makeEnv(home, cfgCollisionData, { PATH: `${wrongPathDir}:/usr/bin:/bin` });
    const cfgCollisionCall = await runHookProcess(['PreToolUse'], payload, cfgCollisionEnv);
    expect(cfgCollisionCall.exitCode).toBe(0);
    const cfgCollisionCmd = asPlainObject(parseSingleLineJson(cfgCollisionCall.stdout)['overwrite'])['CommandLine'];
    if (typeof cfgCollisionCmd !== 'string') {
      throw new Error('Expected CommandLine string');
    }
    const cfgCollisionShell = await execSubprocess('/bin/sh', ['-c', cfgCollisionCmd], {
      env: { PATH: `${wrongPathDir}:/usr/bin:/bin` },
      timeoutMs: 3000,
    });
    expect(cfgCollisionShell.exitCode).toBe(0);
    expect(cfgCollisionShell.stdout.trim()).toBe('mock-rtk-ran:git status');
  });

  test('propagates deny, aligns fallback exit 2 contract, rewrites compound rtk commands, and ignores whitespace-only rewrites', async () => {
    const dir = await makeTempDir();
    const home = path.join(dir, 'home');

    const denyDir = path.join(dir, 'deny-bin');
    await writeMockRtk(denyDir, { antigravityDecision: 'deny' });
    const denyRes = await runHookProcess(
      ['PreToolUse'],
      preToolPayload('rm -rf /'),
      makeEnv(home, path.join(dir, 'd1'), { PATH: denyDir }),
    );
    expect(denyRes.exitCode).toBe(0);
    expect(parseSingleLineJson(denyRes.stdout)).toEqual({
      decision: 'deny',
      reason: 'Denied by mock RTK rule',
    });

    const denyNoReasonDir = path.join(dir, 'deny-noreason-bin');
    await writeMockRtk(denyNoReasonDir, { antigravityDecision: 'deny_no_reason' });
    const denyNoReasonRes = await runHookProcess(
      ['PreToolUse'],
      preToolPayload('rm -rf /'),
      makeEnv(home, path.join(dir, 'd1-nr'), { PATH: denyNoReasonDir }),
    );
    expect(parseSingleLineJson(denyNoReasonRes.stdout)).toEqual({
      decision: 'deny',
      reason: 'Blocked by RTK permission rule',
    });

    const identityHookDir = path.join(dir, 'id-hook');
    await writeMockRtk(identityHookDir, { antigravityDecision: 'identity' });
    const paddedHookRes = await evaluatePreToolUse(
      preToolPayload('  rtk git status  '),
      makeEnv(home, path.join(dir, 'd-id-hook'), { PATH: identityHookDir }),
      'linux',
    );
    expect(paddedHookRes).toEqual({});

    const fallbackCases: ReadonlyArray<readonly [RewriteMode, string, Record<string, unknown>]> = [
      [
        'allow0',
        'git status',
        {
          decision: 'allow',
          reason: 'Rewritten by agy-rtk for token optimization.',
          overwrite: { CommandLine: 'rtk git status' },
        },
      ],
      [
        'ask3',
        'git status',
        {
          decision: 'allow',
          reason: 'Rewritten by agy-rtk for token optimization.',
          overwrite: { CommandLine: 'rtk git status' },
        },
      ],
      ['deny2_msg', 'git status', { decision: 'deny', reason: 'Blocked by rtk rewrite policy' }],
      ['deny2_empty', 'git status', {}],
      ['defer1', 'git status', {}],
      ['identity', '  rtk git status  ', {}],
      [
        'compound',
        'rtk git status && cargo test',
        {
          decision: 'allow',
          reason: 'Rewritten by agy-rtk for token optimization.',
          overwrite: { CommandLine: 'rtk git status && rtk cargo test' },
        },
      ],
    ];

    for (let i = 0; i < fallbackCases.length; i += 1) {
      const entry = fallbackCases[i];
      if (entry === undefined) {
        continue;
      }
      const [rwMode, cmd, expected] = entry;
      const binDir = path.join(dir, `fb-${i}`);
      await writeMockRtk(binDir, { hasAntigravity: false, hasRewrite: true, rewriteMode: rwMode });
      const res = await runHookProcess(
        ['PreToolUse'],
        preToolPayload(cmd),
        makeEnv(home, path.join(dir, `fb-data-${i}`), { PATH: binDir }),
      );
      expect(res.exitCode).toBe(0);
      expect(parseSingleLineJson(res.stdout)).toEqual(expected);
    }
  });

  test('fails open on BOM, corrupt/empty/oversized valid-prefix stdin, non-command tool, disabled, wrong/hung rtk, and EPIPE', async () => {
    const dir = await makeTempDir();
    const home = path.join(dir, 'home');
    const binDir = path.join(dir, 'ok-bin');
    await writeMockRtk(binDir);
    const dataDir = path.join(dir, 'data');
    const env = makeEnv(home, dataDir, { PATH: binDir });

    const bomRes = await runHookProcess(['PreToolUse'], `\uFEFF\uFEFF${preToolPayload('git status')}`, env);
    expect(bomRes.exitCode).toBe(0);
    expect(parseSingleLineJson(bomRes.stdout)).toEqual({
      decision: 'allow',
      reason: 'Rewritten by agy-rtk for token optimization.',
      overwrite: { CommandLine: 'rtk git status' },
    });

    const relRes = await execSubprocess(nodeExecutable, [`./${path.basename(hookBundlePath)}`], {
      cwd: path.dirname(hookBundlePath),
      stdinText: preToolPayload('git status'),
      env,
      timeoutMs: 5000,
    });
    expect(relRes.exitCode).toBe(0);
    expect(parseSingleLineJson(relRes.stdout)['decision']).toBe('allow');

    const oversizedValidJson = JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: { name: 'run_command', args: { CommandLine: 'git status' } },
      pad: 'x'.repeat(1_050_000),
    });
    for (const badInput of ['{corrupt json', '', '   ', preToolPayload('git status', 'view_file'), oversizedValidJson]) {
      const res = await runHookProcess(['PreToolUse'], badInput, env);
      expect(res.exitCode).toBe(0);
      expect(parseSingleLineJson(res.stdout)).toEqual({});
    }

    const disabledEnv = makeEnv(home, dataDir, { PATH: binDir, RTK_DISABLED: '1' });
    expect(
      parseSingleLineJson((await runHookProcess(['PreToolUse'], preToolPayload('git status'), disabledEnv)).stdout),
    ).toEqual({});

    const disabledCfgDir = path.join(dir, 'data-disabled');
    await executeConfigAction(disabledCfgDir, 'set', 'rewrite_enabled', 'false');
    expect(
      parseSingleLineJson(
        (await runHookProcess(['PreToolUse'], preToolPayload('git status'), makeEnv(home, disabledCfgDir, { PATH: binDir }))).stdout,
      ),
    ).toEqual({});

    for (const mode of [
      { isTokenKiller: false },
      { antigravityDecision: 'corrupt' as const },
      { antigravityDecision: 'nonzero' as const },
    ]) {
      const subDir = await makeTempDir();
      await writeMockRtk(path.join(subDir, 'bin'), mode);
      expect(
        parseSingleLineJson(
          (await runHookProcess(['PreToolUse'], preToolPayload('git status'), makeEnv(home, path.join(subDir, 'd'), { PATH: path.join(subDir, 'bin') }))).stdout,
        ),
      ).toEqual({});
    }

    const badCwdRes = await runHookProcess(
      ['PreToolUse'],
      preToolPayload('git status', 'run_command', path.join(dir, 'no-such-dir')),
      env,
    );
    expect(badCwdRes.exitCode).toBe(0);
    expect(parseSingleLineJson(badCwdRes.stdout)['decision']).toBe('allow');

    const hungBinDir = path.join(dir, 'hung-bin');
    const hungLog = path.join(dir, 'hung.log');
    const hungBin = await writeMockRtk(hungBinDir, { antigravityDecision: 'hang', probeLogPath: hungLog });
    const hungDataDir = path.join(dir, 'd-hung');
    await executeConfigAction(hungDataDir, 'set', 'hook_timeout_ms', '250');
    expect(await ensureRtkCapabilities(hungDataDir, hungBin, 2500)).not.toBeNull();
    const hungRes = await runHookProcess(
      ['PreToolUse'],
      preToolPayload('git status'),
      makeEnv(home, hungDataDir, { PATH: hungBinDir }),
    );
    expect(hungRes.exitCode).toBe(0);
    expect(parseSingleLineJson(hungRes.stdout)).toEqual({});
    const hungLogged = (await readFile(hungLog, 'utf8')).trim().split('\n');
    expect(hungLogged).toContain('["hook","antigravity"]');

    const epipeOutcome = await new Promise<{ readonly code: number | null; readonly signal: string | null }>(
      (resolve, reject) => {
        const child = spawn(nodeExecutable, [hookBundlePath, 'PreToolUse'], {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal }));
        child.stdout?.destroy();
        child.stdin?.write(preToolPayload('git status'), 'utf8', () => {
          child.stdin?.end();
        });
      },
    );
    expect(epipeOutcome).toEqual({ code: 0, signal: null });

    const noCapRes = await runPreToolRewrite({
      commandLine: 'git status',
      resolved: { bin: path.join(binDir, 'rtk'), source: 'PATH', onPath: true },
      caps: {
        bin: path.join(binDir, 'rtk'),
        mtimeMs: 1,
        size: 1,
        version: '1.3.0',
        isRtkTokenKiller: true,
        hasAntigravityHook: false,
        hasRewrite: false,
        hasLlmProxy: false,
      },
      config: DEFAULT_CONFIG,
    });
    expect(noCapRes).toEqual({});
  });

  test.skipIf(REAL_RTK_BIN === null)('rewrites git status and toolCall.arguments via real installed rtk', async () => {
    if (REAL_RTK_BIN === null) {
      return;
    }
    const dir = await makeTempDir();
    const home = path.join(dir, 'home');
    const dataDir = path.join(dir, 'data');
    const realDir = path.dirname(REAL_RTK_BIN);

    const onPathRes = await runHookProcess(
      ['PreToolUse'],
      preToolPayload('git status', 'run_command', REPO_ROOT),
      makeEnv(home, dataDir, { PATH: `${realDir}:/usr/bin:/bin` }),
    );
    expect(onPathRes.exitCode).toBe(0);
    expect(parseSingleLineJson(onPathRes.stdout)).toEqual({
      decision: 'allow',
      reason: 'Rewritten by agy-rtk for token optimization.',
      overwrite: { CommandLine: 'rtk git status' },
    });

    const argsAliasPayload = JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: { name: 'run_command', arguments: { CommandLine: 'git status' } },
    });
    const aliasRes = await runHookProcess(
      ['PreToolUse'],
      argsAliasPayload,
      makeEnv(home, dataDir, { PATH: `${realDir}:/usr/bin:/bin` }),
    );
    expect(parseSingleLineJson(aliasRes.stdout)).toEqual({
      decision: 'allow',
      reason: 'Rewritten by agy-rtk for token optimization.',
      overwrite: { CommandLine: 'rtk git status' },
    });

    const offPathData = path.join(dir, 'data-off');
    const offPathRes = await runHookProcess(
      ['PreToolUse'],
      preToolPayload('git status', 'run_command', REPO_ROOT),
      makeEnv(home, offPathData, { PATH: '/usr/bin:/bin', RTK_BIN: REAL_RTK_BIN }),
    );
    const shimmed = asPlainObject(parseSingleLineJson(offPathRes.stdout)['overwrite'])['CommandLine'];
    if (typeof shimmed !== 'string') {
      throw new Error('Expected CommandLine string');
    }
    expect(shimmed).toContain(posixSingleQuote(realDir));
    expect(shimmed.endsWith('; rtk git status')).toBe(true);
    const execReal = await execSubprocess('/bin/sh', ['-c', shimmed], {
      cwd: REPO_ROOT,
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      timeoutMs: 5000,
    });
    expect(execReal.exitCode).toBe(0);
  });
});

describe('awarenessMessage, SessionStart, and loopback rtk-proxy health', () => {
  test('awarenessMessage levels extend cleanly with zero em-dashes or banned words', () => {
    const levels: readonly AwarenessLevel[] = ['default', 'high', 'full'];
    const [defMsg, highMsg, fullMsg] = levels.map((lvl) => awarenessMessage(lvl));
    if (defMsg === undefined || highMsg === undefined || fullMsg === undefined) {
      throw new Error('Expected 3 awareness messages');
    }

    expect(defMsg).toContain('run_command');
    expect(defMsg).toContain('rtk recall <hash>');
    expect(defMsg).toContain('rtk bypass <cmd>');
    expect(defMsg).toContain('RTK_DISABLED=1 <cmd>');
    expect(highMsg.startsWith(defMsg)).toBe(true);
    expect(highMsg.toLowerCase()).toContain('batch');
    expect(fullMsg.startsWith(highMsg)).toBe(true);
    for (const sub of ['rtk err', 'rtk test', 'rtk summary', 'rtk smart', 'rtk json', 'rtk deps', 'rtk diff']) {
      expect(fullMsg).toContain(sub);
    }
    for (const msg of [defMsg, highMsg, fullMsg]) {
      expect(msg).not.toContain('\u2014');
      expect(msg.toLowerCase()).not.toMatch(/\b(delve|leverage|seamless|underscore)\b/);
    }
  });

  test('SessionStart emits awareness across levels and RTK_DISABLED=1 short-circuits with zero probes, cache, notices, or proxy spawn', async () => {
    const dir = await makeTempDir();
    const home = path.join(dir, 'home');
    const binDir = path.join(dir, 'bin');
    const probeLog = path.join(dir, 'disabled-probes.log');
    const proxyPidFile = path.join(dir, 'disabled-proxy.pid');
    await writeMockRtk(binDir, { hasLlmProxy: true, probeLogPath: probeLog, proxyPidFile });

    const freePort = await reserveUnusedLoopbackPort();
    const disDataDir = path.join(dir, 'data-rtk-dis');
    const disEnvOut = await runHookProcess(
      [],
      JSON.stringify({ hook_event_name: 'SessionStart' }),
      makeEnv(home, disDataDir, {
        PATH: binDir,
        RTK_DISABLED: '1',
        RTK_PROXY_BIND: `127.0.0.1:${freePort}`,
      }),
    );
    expect(disEnvOut.exitCode).toBe(0);
    expect(parseSingleLineJson(disEnvOut.stdout)).toEqual({});
    expect(existsSync(probeLog)).toBe(false);
    expect(existsSync(path.join(disDataDir, 'bin-cache.json'))).toBe(false);
    expect(existsSync(proxyPidFile)).toBe(false);

    for (const level of ['default', 'high', 'full'] as const) {
      const dataDir = path.join(dir, `data-${level}`);
      await executeConfigAction(dataDir, 'set', 'awareness_level', level);
      const res = await runHookProcess(['SessionStart'], '{}', makeEnv(home, dataDir, { PATH: binDir }));
      expect(res.exitCode).toBe(0);
      const steps = readInjectSteps(parseSingleLineJson(res.stdout));
      expect(steps).toHaveLength(1);
      expect(steps[0]?.systemMessage.systemMessage).toBe(awarenessMessage(level));
      expect(steps[0]?.systemMessage.metadata).toBeUndefined();
    }

    const disAwareData = path.join(dir, 'data-no-aware');
    await executeConfigAction(disAwareData, 'set', 'session_awareness', 'false');
    const disAwareOut = await runHookProcess(['SessionStart'], '{}', makeEnv(home, disAwareData, { PATH: binDir }));
    expect(parseSingleLineJson(disAwareOut.stdout)).toEqual({});
  });

  test('enforces honest_awareness with exact diagnostics and sanitizes untrusted strings in user_markdown', async () => {
    const dir = await makeTempDir();
    const home = path.join(dir, 'home');

    const missingRes = await handleSessionStart(
      '{}',
      makeEnv(home, path.join(dir, 'd-missing'), { PATH: '', RTK_BIN: 'bad\u001b[31m`[x](y)`' }),
      'win32',
    );
    expect('injectSteps' in missingRes).toBe(true);
    if ('injectSteps' in missingRes) {
      expect(missingRes.injectSteps).toHaveLength(1);
      const md = missingRes.injectSteps[0]?.systemMessage.metadata?.user_markdown ?? '';
      expect(missingRes.injectSteps[0]?.systemMessage.systemMessage).toBe('');
      expect(md).toContain('no executable `rtk` binary found');
      expect(md).not.toContain('\u001b');
      expect(md).toContain('``RTK_BIN=bad`[x](y)` ignored');
    }

    const wrongDir = path.join(dir, 'wrong-bin');
    await writeMockRtk(wrongDir, { isTokenKiller: false });
    const wrongSteps = readInjectSteps(
      parseSingleLineJson(
        (await runHookProcess(['SessionStart'], '{}', makeEnv(home, path.join(dir, 'd-wrong'), { PATH: wrongDir }))).stdout,
      ),
    );
    expect(wrongSteps).toHaveLength(1);
    expect(wrongSteps[0]?.systemMessage.systemMessage).toBe('');
    expect(wrongSteps[0]?.systemMessage.metadata?.user_markdown).toContain('is not Rust Token Killer');

    const noCapDir = path.join(dir, 'nocap-bin');
    await writeMockRtk(noCapDir, { isTokenKiller: true, hasAntigravity: false, hasRewrite: false });
    const noCapSteps = readInjectSteps(
      parseSingleLineJson(
        (await runHookProcess(['SessionStart'], '{}', makeEnv(home, path.join(dir, 'd-nocap'), { PATH: noCapDir }))).stdout,
      ),
    );
    expect(noCapSteps).toHaveLength(1);
    expect(noCapSteps[0]?.systemMessage.systemMessage).toBe('');
    expect(noCapSteps[0]?.systemMessage.metadata?.user_markdown).toContain('lacks `hook antigravity` and `rewrite`');

    const offDir = path.join(dir, 'off-bin');
    const offBin = await writeMockRtk(offDir);
    const offDataDir = path.join(dir, 'd-off');
    await executeConfigAction(offDataDir, 'set', 'off_path_shim', 'false');
    const offSteps = readInjectSteps(
      parseSingleLineJson(
        (await runHookProcess(['SessionStart'], '{}', makeEnv(home, offDataDir, { PATH: '', RTK_BIN: offBin }))).stdout,
      ),
    );
    expect(offSteps).toHaveLength(1);
    expect(offSteps[0]?.systemMessage.systemMessage).toBe('');
    expect(offSteps[0]?.systemMessage.metadata?.user_markdown).toContain('off-PATH shimming is disabled or unsupported');
    expect(canExecuteRewrite({ bin: offBin, source: 'RTK_BIN', onPath: false }, null, DEFAULT_CONFIG, 'linux')).toBe(false);

    const probeFailDir = path.join(dir, 'probe-fail-bin');
    await writeMockRtk(probeFailDir, { killProbe: 'version' });
    const probeFailSteps = readInjectSteps(
      parseSingleLineJson(
        (await runHookProcess(['SessionStart'], '{}', makeEnv(home, path.join(dir, 'd-pfail'), { PATH: probeFailDir }))).stdout,
      ),
    );
    expect(probeFailSteps).toHaveLength(1);
    expect(probeFailSteps[0]?.systemMessage.metadata?.user_markdown).toContain('failed to probe `rtk`');
  });

  test('checkLoopbackProxy enforces strict service identity, direct HTTP/TCP probes, ownership gating, and auto-start modes', async () => {
    const dir = await makeTempDir();
    const home = path.join(dir, 'home');
    const binDir = path.join(dir, 'bin');
    const proxyPidFile = path.join(dir, 'proxy.pid');
    const rtkBin = await writeMockRtk(binDir, { hasLlmProxy: true, proxyPidFile });
    const resolved: ResolvedRtk = { bin: rtkBin, source: 'PATH', onPath: true };
    const caps: RtkBinCapabilities = {
      bin: rtkBin,
      mtimeMs: 1,
      size: 1,
      version: '1.3.0',
      isRtkTokenKiller: true,
      hasAntigravityHook: true,
      hasRewrite: true,
      hasLlmProxy: true,
    };

    for (const uncfgEnv of [
      {},
      { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
      { ANTHROPIC_BASE_URL: 'http://127.0.0.1' },
      { ANTHROPIC_BASE_URL: 'http://127.0.0.1:0' },
      { RTK_PROXY_BIND: '127.0.0.1:0' },
    ]) {
      expect(await checkLoopbackProxy(uncfgEnv, resolved, caps)).toEqual({ kind: 'unconfigured' });
    }

    const healthySrv = await startHttpServer(() => ({
      status: 200,
      body: JSON.stringify({ status: 'ok', service: 'rtk-proxy' }),
      headers: { 'content-type': 'application/json' },
    }));
    expect(
      await checkLoopbackProxy(
        {
          ANTHROPIC_BASE_URL: healthySrv.url,
          HTTP_PROXY: 'http://127.0.0.1:1',
          NODE_USE_ENV_PROXY: '1',
        },
        resolved,
        caps,
      ),
    ).toEqual({ kind: 'healthy', url: healthySrv.url });

    expect(await checkLoopbackProxy({ RTK_PROXY_BIND: healthySrv.bind }, resolved, caps)).toEqual({
      kind: 'healthy',
      url: healthySrv.url,
    });

    const heartkeeperSrv = await startHttpServer(() => ({
      status: 200,
      body: '<html>Heartkeeper</html>',
      headers: { 'content-type': 'text/html' },
    }));
    expect(await checkLoopbackProxy({ ANTHROPIC_BASE_URL: heartkeeperSrv.url }, resolved, caps)).toEqual({
      kind: 'unconfigured',
    });
    expect(
      await checkLoopbackProxy(
        { ANTHROPIC_BASE_URL: heartkeeperSrv.url, RTK_PROXY_BIND: heartkeeperSrv.bind },
        resolved,
        caps,
      ),
    ).toEqual({ kind: 'foreign_listener', url: heartkeeperSrv.url });

    let redirectHit = false;
    const redirectTarget = await startHttpServer(() => {
      redirectHit = true;
      return { status: 200, body: JSON.stringify({ service: 'rtk-proxy' }) };
    });
    const redirectSrv = await startHttpServer(() => ({
      status: 302,
      body: '',
      headers: { location: `${redirectTarget.url}/health` },
    }));
    expect(await checkLoopbackProxy({ RTK_PROXY_BIND: redirectSrv.bind }, resolved, caps)).toEqual({
      kind: 'foreign_listener',
      url: redirectSrv.url,
    });
    expect(redirectHit).toBe(false);

    const largeSrv = await startHttpServer(() => ({
      status: 200,
      body: 'x'.repeat(128 * 1024),
    }));
    expect(await checkLoopbackProxy({ RTK_PROXY_BIND: largeSrv.bind }, resolved, caps)).toEqual({
      kind: 'foreign_listener',
      url: largeSrv.url,
    });

    const slowTcp = createTcpServer((sock) => {
      activeSockets.add(sock);
      sock.on('close', () => activeSockets.delete(sock));
    });
    activeTcpServers.push(slowTcp);
    await new Promise<void>((resolve) => slowTcp.listen(0, '127.0.0.1', () => resolve()));
    const slowAddr = slowTcp.address();
    if (slowAddr === null || typeof slowAddr === 'string') {
      throw new Error('Unexpected TCP address');
    }
    expect(
      await checkLoopbackProxy(
        { RTK_PROXY_BIND: `127.0.0.1:${slowAddr.port}` },
        resolved,
        caps,
      ),
    ).toEqual({ kind: 'foreign_listener', url: `http://127.0.0.1:${slowAddr.port}` });

    const nonHttpTcp = createTcpServer((sock) => {
      activeSockets.add(sock);
      sock.on('close', () => activeSockets.delete(sock));
      sock.write('RAW-TCP-BANNER\r\n');
      sock.end();
    });
    activeTcpServers.push(nonHttpTcp);
    await new Promise<void>((resolve) => nonHttpTcp.listen(0, '127.0.0.1', () => resolve()));
    const nonHttpAddr = nonHttpTcp.address();
    if (nonHttpAddr === null || typeof nonHttpAddr === 'string') {
      throw new Error('Unexpected TCP address');
    }
    expect(
      await checkLoopbackProxy(
        { RTK_PROXY_BIND: `127.0.0.1:${nonHttpAddr.port}` },
        resolved,
        caps,
      ),
    ).toEqual({ kind: 'foreign_listener', url: `http://127.0.0.1:${nonHttpAddr.port}` });

    let ipv6Srv: { readonly url: string; readonly port: number; readonly bind: string } | null = null;
    try {
      ipv6Srv = await startHttpServer(
        () => ({ status: 200, body: JSON.stringify({ service: 'rtk-proxy' }) }),
        '::1',
      );
    } catch {
      ipv6Srv = null;
    }
    if (ipv6Srv !== null) {
      expect(
        await checkLoopbackProxy({ ANTHROPIC_BASE_URL: `http://localhost:${ipv6Srv.port}` }, resolved, caps),
      ).toEqual({ kind: 'healthy', url: `http://localhost:${ipv6Srv.port}` });
    }

    const ssForeign = await runHookProcess(
      ['SessionStart'],
      '{}',
      makeEnv(home, path.join(dir, 'd-foreign'), {
        PATH: binDir,
        ANTHROPIC_BASE_URL: heartkeeperSrv.url,
        RTK_PROXY_BIND: heartkeeperSrv.bind,
      }),
    );
    const foreignSteps = readInjectSteps(parseSingleLineJson(ssForeign.stdout));
    const userSteps = foreignSteps.filter((s) => s.systemMessage.systemMessage === '');
    expect(userSteps).toHaveLength(1);
    expect(userSteps[0]?.systemMessage.metadata?.user_markdown).toContain(
      `\`${heartkeeperSrv.url}\` is occupied by a non-RTK listener`,
    );

    const freePort = await reserveUnusedLoopbackPort();
    const startUrl = `http://127.0.0.1:${freePort}`;
    const startBind = `127.0.0.1:${freePort}`;
    expect(await checkLoopbackProxy({ ANTHROPIC_BASE_URL: startUrl }, resolved, caps)).toEqual({
      kind: 'unconfigured',
    });
    expect(
      await checkLoopbackProxy({ RTK_PROXY_BIND: startBind }, resolved, caps, { autoStart: false }),
    ).toEqual({ kind: 'start_failed', url: startUrl, error: 'not reachable' });

    const startedOut = await runHookProcess(
      ['SessionStart'],
      '{}',
      makeEnv(home, path.join(dir, 'd-autostart'), {
        PATH: binDir,
        ANTHROPIC_BASE_URL: startUrl,
        RTK_PROXY_BIND: startBind,
      }),
    );
    expect(existsSync(proxyPidFile)).toBe(true);
    const pidNum = Number((await readFile(proxyPidFile, 'utf8')).trim());
    expect(Number.isInteger(pidNum) && pidNum > 0).toBe(true);
    spawnedPids.push(pidNum);
    expect(startedOut.exitCode).toBe(0);
    const startedSteps = readInjectSteps(parseSingleLineJson(startedOut.stdout));
    const startedNotice = startedSteps.find((s) => s.systemMessage.systemMessage === '');
    expect(startedNotice?.systemMessage.metadata?.user_markdown).toContain(
      `started \`rtk-proxy\` at \`${startUrl}\``,
    );

    const failPort = await reserveUnusedLoopbackPort();
    const failDir = path.join(dir, 'proxy-fail');
    const failBin = await writeMockRtk(failDir, { hasLlmProxy: true, proxyStartMode: 'fail' });
    const failStatus = await checkLoopbackProxy(
      { RTK_PROXY_BIND: `127.0.0.1:${failPort}` },
      { bin: failBin, source: 'PATH', onPath: true },
      { ...caps, bin: failBin },
    );
    expect(failStatus).toEqual({
      kind: 'start_failed',
      url: `http://127.0.0.1:${failPort}`,
      error: 'rtk llm-proxy start exited with code 1',
    });

    const sigPort = await reserveUnusedLoopbackPort();
    const sigDir = path.join(dir, 'proxy-sig');
    const sigBin = await writeMockRtk(sigDir, { hasLlmProxy: true, proxyStartMode: 'signal' });
    const sigStart = performance.now();
    const sigStatus = await checkLoopbackProxy(
      { RTK_PROXY_BIND: `127.0.0.1:${sigPort}` },
      { bin: sigBin, source: 'PATH', onPath: true },
      { ...caps, bin: sigBin },
    );
    expect(sigStatus).toEqual({
      kind: 'start_failed',
      url: `http://127.0.0.1:${sigPort}`,
      error: 'rtk llm-proxy start terminated by signal SIGTERM',
    });
    expect(performance.now() - sigStart).toBeLessThan(650);

    const hangPort = await reserveUnusedLoopbackPort();
    const hangDir = path.join(dir, 'proxy-hang');
    const hangBin = await writeMockRtk(hangDir, { hasLlmProxy: true, proxyStartMode: 'hang' });
    const ssStarting = await runHookProcess(
      ['SessionStart'],
      '{}',
      makeEnv(home, path.join(dir, 'd-starting'), {
        PATH: hangDir,
        RTK_PROXY_BIND: `127.0.0.1:${hangPort}`,
      }),
    );
    const startingSteps = readInjectSteps(parseSingleLineJson(ssStarting.stdout));
    const startingNotice = startingSteps.find((s) => s.systemMessage.systemMessage === '');
    expect(startingNotice?.systemMessage.metadata?.user_markdown).toContain(
      `launched \`rtk-proxy\` at \`http://127.0.0.1:${hangPort}\` (still starting`,
    );
    expect(hangBin).toContain('proxy-hang');
  });
});
