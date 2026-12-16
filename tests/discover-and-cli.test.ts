import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { runCli } from '../src/cli';
import { DEFAULT_CONFIG, executeConfigAction } from '../src/config';
import {
  discoverMissedSavings,
  extractRunCommandsFromJsonl,
  findAntigravityTranscripts,
  formatDiscoverReport,
} from '../src/discover';
import { isAlreadyRtkCommand } from '../src/rewrite';
import { execSubprocess, resolveRtkBinary, type ResolvedRtk } from '../src/rtk';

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
const activeServers: Server[] = [];
const activeSockets: Set<{ destroy(): unknown }> = new Set();

let bundleTempDir = '';
let cliBundlePath = '';
let nodeExecutable = 'node';

async function makeTempDir(prefix = 'agy-rtk-cli-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function resolveHostNode(): string {
  const exeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const dirs = (process.env['PATH'] ?? '').split(path.delimiter).filter((d) => d !== '');
  return dirs.map((d) => path.join(d, exeName)).find((p) => existsSync(p)) ?? 'node';
}

async function buildCliBundle(outfile: string): Promise<void> {
  const res = await execSubprocess(
    process.execPath,
    ['build', '--target=node', '--format=esm', `--outfile=${outfile}`, path.join(REPO_ROOT, 'src', 'cli.ts')],
    { cwd: REPO_ROOT, timeoutMs: 10_000 },
  );
  if (res.exitCode !== 0) {
    throw new Error(`bun build failed: ${res.spawnError ?? res.stderr}`);
  }
}

beforeAll(async () => {
  nodeExecutable = resolveHostNode();
  bundleTempDir = await mkdtemp(path.join(tmpdir(), 'agy-rtk-cli-bundle-'));
  cliBundlePath = path.join(bundleTempDir, 'cli.mjs');
  await buildCliBundle(cliBundlePath);
});

afterAll(async () => {
  if (bundleTempDir !== '') {
    await rm(bundleTempDir, { recursive: true, force: true });
  }
});

afterEach(async () => {
  for (const sock of activeSockets) {
    sock.destroy();
  }
  activeSockets.clear();
  for (const srv of activeServers.splice(0)) {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

type MockCliRtkOptions = {
  readonly version?: string | undefined;
  readonly isTokenKiller?: boolean | undefined;
  readonly hasAntigravity?: boolean | undefined;
  readonly hasRewrite?: boolean | undefined;
  readonly hasLlmProxy?: boolean | undefined;
  readonly gainExitCode?: number | undefined;
  readonly recallExitCode?: number | undefined;
  readonly recallBytes?: number | undefined;
  readonly recallSignal?: string | undefined;
  readonly recallGateFile?: string | undefined;
  readonly rewriteDenyEmpty?: boolean | undefined;
  readonly probeLogPath?: string | undefined;
};

async function writeMockRtk(dir: string, options: MockCliRtkOptions = {}): Promise<string> {
  await mkdir(dir, { recursive: true });
  const binPath = path.join(dir, 'rtk');
  const cfgJson = JSON.stringify({
    version: options.version ?? 'rtk 1.3.0',
    isTokenKiller: options.isTokenKiller ?? true,
    hasAntigravity: options.hasAntigravity ?? true,
    hasRewrite: options.hasRewrite ?? true,
    hasLlmProxy: options.hasLlmProxy ?? false,
    gainExitCode: options.gainExitCode ?? 0,
    recallExitCode: options.recallExitCode ?? 0,
    recallBytes: options.recallBytes ?? 0,
    recallSignal: options.recallSignal ?? '',
    recallGateFile: options.recallGateFile ?? '',
    rewriteDenyEmpty: options.rewriteDenyEmpty ?? false,
    probeLogPath: options.probeLogPath ?? '',
  });
  const script = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const cfg = ${cfgJson};
const args = process.argv.slice(2);
if (cfg.probeLogPath) appendFileSync(cfg.probeLogPath, JSON.stringify(args) + '\\n');
if (args[0] === '--version') { console.log(cfg.version); process.exit(0); }
if (args[0] === 'gain' && args[1] === '--help') process.exit(cfg.isTokenKiller ? 0 : 1);
if (args[0] === 'hook' && args[1] === 'antigravity' && args[2] === '--help') process.exit(cfg.hasAntigravity ? 0 : 1);
if (args[0] === 'rewrite' && args[1] === '--help') process.exit(cfg.hasRewrite ? 0 : 1);
if (args[0] === 'llm-proxy' && args[1] === '--help') process.exit(cfg.hasLlmProxy ? 0 : 1);
if (args[0] === 'hook' && args[1] === 'antigravity') {
  const parsed = JSON.parse(readFileSync(0, 'utf8'));
  const cmd = parsed?.toolCall?.args?.CommandLine ?? '';
  if (cmd.includes('rm -rf /')) {
    console.log(JSON.stringify({ decision: 'deny', reason: 'Denied by mock RTK rule' }));
    process.exit(0);
  }
  if (cmd === 'git status' || cmd === 'cargo test' || cmd.startsWith('git log')) {
    console.log(JSON.stringify({
      decision: 'allow',
      reason: 'Rewritten by rtk for token optimization.',
      overwrite: { CommandLine: 'rtk ' + cmd },
    }));
    process.exit(0);
  }
  console.log(JSON.stringify({ decision: 'allow' }));
  process.exit(0);
}
if (args[0] === 'rewrite') {
  const cmd = args[args.length - 1] ?? '';
  if (cfg.rewriteDenyEmpty && cmd.includes('rm -rf /')) {
    process.exit(2);
  }
  if (cmd === 'git status' || cmd === 'cargo test' || cmd.startsWith('git log')) {
    process.stdout.write('rtk ' + cmd + '\\n');
    process.exit(0);
  }
  process.exit(1);
}
if (args[0] === 'gain') {
  process.stdout.write(JSON.stringify({ forwarded: args }) + '\\n');
  if (cfg.gainExitCode !== 0) process.stderr.write('mock gain stderr\\n');
  process.exit(cfg.gainExitCode);
}
if (args[0] === 'recall') {
  if (cfg.recallSignal) {
    process.kill(process.pid, cfg.recallSignal);
  }
  const finishRecall = () => {
    if (cfg.recallExitCode !== 0) process.stderr.write('mock recall stderr\\n');
    process.exit(cfg.recallExitCode);
  };
  if (cfg.recallGateFile) {
    process.stdout.write('CHUNK1\\n');
    const deadline = Date.now() + 3000;
    while (!existsSync(cfg.recallGateFile) && Date.now() < deadline) {
      Bun.sleepSync(15);
    }
    if (!existsSync(cfg.recallGateFile)) {
      process.stderr.write('gate timeout\\n');
      process.exit(2);
    }
    process.stdout.write('CHUNK2\\n', finishRecall);
  } else if (cfg.recallBytes > 0) {
    process.stdout.write(Buffer.alloc(cfg.recallBytes, 0x78), finishRecall);
  } else {
    process.stdout.write('recalled:' + args.slice(1).join(' ') + '\\n', finishRecall);
  }
} else if (args[0] === 'llm-proxy' && args[1] === 'start') {
  process.exit(1);
} else {
  process.exit(0);
}
`;
  await writeFile(binPath, script, 'utf8');
  await chmod(binPath, 0o755);
  return binPath;
}

function makeEnv(home: string, dataDir: string, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    HOME: home,
    AGY_RTK_DATA_DIR: dataDir,
    PATH: '',
    ...extra,
  };
}

async function runCliProcess(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  maxBuffer = 16 * 1024 * 1024,
): Promise<{ readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }> {
  const res = await execSubprocess(nodeExecutable, [cliBundlePath, ...args], {
    env,
    timeoutMs: 8_000,
    maxBuffer,
  });
  return { exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
}

async function setupCliEnv(mockOpts: MockCliRtkOptions = {}): Promise<{
  readonly home: string;
  readonly dataDir: string;
  readonly binDir: string;
  readonly env: NodeJS.ProcessEnv;
}> {
  const home = await makeTempDir();
  const dataDir = path.join(home, 'data');
  const binDir = path.join(home, 'bin');
  await writeMockRtk(binDir, mockOpts);
  return { home, dataDir, binDir, env: makeEnv(home, dataDir, { PATH: binDir }) };
}

async function writeTranscript(filePath: string, commands: readonly string[]): Promise<void> {
  const lines = commands.map((cmd) =>
    JSON.stringify({ tool_calls: [{ name: 'run_command', args: { CommandLine: cmd } }] }),
  );
  await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
}

async function listenLoopback(srv: Server): Promise<number> {
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const addr = srv.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('Unexpected server address');
  }
  return addr.port;
}

async function startHttpListener(
  handler: (url: string) => { readonly status: number; readonly body: string },
): Promise<{ readonly url: string; readonly bind: string }> {
  const srv = createServer((req, res) => {
    const reply = handler(req.url ?? '/');
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(reply.body);
  });
  srv.on('connection', (sock) => {
    activeSockets.add(sock);
    sock.on('close', () => activeSockets.delete(sock));
  });
  activeServers.push(srv);
  const port = await listenLoopback(srv);
  return { url: `http://127.0.0.1:${port}`, bind: `127.0.0.1:${port}` };
}

async function startHealthyProxyServer(): Promise<{ readonly url: string }> {
  return startHttpListener((reqUrl) =>
    reqUrl === '/health'
      ? { status: 200, body: JSON.stringify({ status: 'ok', service: 'rtk-proxy' }) }
      : { status: 404, body: 'not found' },
  );
}

async function reserveUnusedPort(): Promise<number> {
  const srv = createServer((_req, res) => res.end('closing'));
  const port = await listenLoopback(srv);
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Expected JSON object');
  }
  return Object.fromEntries(Object.entries(parsed));
}

describe('transcript discovery scanner', () => {
  test('findAntigravityTranscripts scans all three surfaces, skips missing/dir entries, and sorts results', async () => {
    const home = await makeTempDir();
    const t1 = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'sess-b', '.system_generated', 'logs', 'transcript.jsonl');
    const t2 = path.join(home, '.gemini', 'antigravity', 'brain', 'sess-a', '.system_generated', 'logs', 'transcript.jsonl');
    const fakeDir = path.join(home, '.gemini', 'antigravity-ide', 'brain', 'sess-c', '.system_generated', 'logs', 'transcript.jsonl');

    await mkdir(path.dirname(t1), { recursive: true });
    await mkdir(path.dirname(t2), { recursive: true });
    await mkdir(fakeDir, { recursive: true });
    await writeFile(t1, '{}\n', 'utf8');
    await writeFile(t2, '{}\n', 'utf8');

    const found = await findAntigravityTranscripts({ HOME: home });
    expect(found).toEqual([t1, t2]);

    const viaUserProfile = await findAntigravityTranscripts({ HOME: '   ', USERPROFILE: home });
    expect(viaUserProfile).toEqual([t1, t2]);
  });

  test('extractRunCommandsFromJsonl extracts plain, JSON-literal, toolCall, and bounded-depth commands while skipping malformed lines', () => {
    let deep: Record<string, unknown> = { name: 'run_command', args: { CommandLine: 'too-deep' } };
    for (let i = 0; i < 14; i += 1) {
      deep = { child: deep };
    }

    const lines = [
      '',
      '\uFEFF{"tool_calls":[{"name":"run_command","args":{"CommandLine":"git status"}}]}',
      '{malformed json line',
      '{"tool_calls":[{"name":"run_command","args":{"CommandLine":"\\"git log -n 5\\""}}]}',
      '{"tool_calls":[{"name":"run_command","args":{"CommandLine":"\\"echo\\" \\"hi\\""}}]}',
      '{"tool_calls":[{"name":"run_command","args":{"CommandLine":"\\"   \\""}}]}',
      '{"toolCall":{"name":"run_command","arguments":{"command":"cargo test"}}}',
      '{"toolCall":{"name":"\\u0072un_command","args":{"CommandLine":"git diff"}}}',
      '{"nested":{"call":{"name":"run_command","args":{"cmd":"rtk git diff"}}}}',
      '{"tool_calls":[{"name":"read_file","args":{"AbsolutePath":"/tmp/x"}}]}',
      JSON.stringify(deep),
    ].join('\r\n');

    expect(extractRunCommandsFromJsonl(lines)).toEqual([
      'git status',
      'git log -n 5',
      '"echo" "hi"',
      'cargo test',
      'git diff',
      'rtk git diff',
    ]);
  });

  test('isAlreadyRtkCommand detects direct rtk commands and POSIX off-PATH shims without ReDoS', () => {
    expect(isAlreadyRtkCommand('rtk git status')).toBe(true);
    expect(isAlreadyRtkCommand('  rtk cargo test')).toBe(true);
    expect(isAlreadyRtkCommand('export PATH="${PATH:+$PATH:}"\'/opt/rtk/bin\'; rtk git status')).toBe(true);
    expect(isAlreadyRtkCommand('export PATH=\'/opt/rtk/bin\'"${PATH:+:$PATH}"; rtk git status')).toBe(true);
    expect(isAlreadyRtkCommand('export PATH=\'/tmp/a\'\\\'\'b;c\'"${PATH:+:$PATH}"; rtk git status')).toBe(true);
    expect(isAlreadyRtkCommand('export PATH=/usr/local/bin;rtk ls')).toBe(true);
    expect(isAlreadyRtkCommand('git status')).toBe(false);
    expect(isAlreadyRtkCommand('rtk')).toBe(false);
    expect(isAlreadyRtkCommand('echo rtk git status')).toBe(false);
    const redos = `export PATH=${Array.from({ length: 80 }, (_, idx) => `/dir${idx}`).join(':')} && git status`;
    const started = performance.now();
    expect(isAlreadyRtkCommand(redos)).toBe(false);
    expect(performance.now() - started).toBeLessThan(50);
  });

  test('discoverMissedSavings counts skips, truncation, ANSI-safe formatting, and concurrency-8 probing', async () => {
    const dir = await makeTempDir();
    const binDir = path.join(dir, 'offpath');
    const rtkBin = await writeMockRtk(binDir);
    const tA = path.join(dir, 'a.jsonl');
    const tB = path.join(dir, 'b.jsonl');
    const missing = path.join(dir, 'missing.jsonl');

    await writeTranscript(tA, ['"git status"', 'cargo test', 'htop', 'rtk git diff']);
    await writeTranscript(tB, ['git status', 'git log -n 3', 'cargo test']);

    const resolved: ResolvedRtk = { bin: rtkBin, source: 'fallback', onPath: false };
    const caps = {
      bin: rtkBin,
      mtimeMs: 1,
      size: 1,
      version: '1.3.0',
      isRtkTokenKiller: true,
      hasAntigravityHook: true,
      hasRewrite: true,
      hasLlmProxy: false,
    };
    const report = await discoverMissedSavings({
      transcriptPaths: [tA, tB, missing],
      resolved,
      caps,
      config: DEFAULT_CONFIG,
      limit: 2,
      env: makeEnv(dir, dir),
    });

    expect(report.transcriptsScanned).toBe(2);
    expect(report.skippedTranscripts).toBe(1);
    expect(report.totalRunCommands).toBe(7);
    expect(report.alreadyRtkCount).toBe(1);
    expect(report.unrewrittenCount).toBe(6);
    expect(report.uniqueUnrewritten).toBe(4);
    expect(report.candidatesChecked).toBe(4);
    expect(report.rewritableCalls).toBe(5);
    expect(report.truncated).toBe(false);
    expect(report.entries).toEqual([
      { command: 'cargo test', rewritten: 'rtk cargo test', count: 2 },
      { command: 'git status', rewritten: 'rtk git status', count: 2 },
    ]);

    const formatted = formatDiscoverReport(report);
    expect(formatted).toContain('Transcripts scanned: 2');
    expect(formatted).toContain('Skipped transcripts: 1');
    expect(formatted).toContain('Total run_command calls: 7');
    expect(formatted).toContain('Already RTK: 1');
    expect(formatted).toContain('Unique unrewritten: 4 (checked: 4)');
    expect(formatted).toContain('Rewritable missed calls: 5');
    expect(formatted).toContain('2x  cargo test -> rtk cargo test');
    expect(formatted).toContain('2x  git status -> rtk git status');
    expect(formatted.includes('\u2014')).toBe(false);

    const ansiFormatted = formatDiscoverReport({
      ...report,
      truncated: true,
      entries: [{ command: 'git\u001b[31m status', rewritten: 'rtk git\nstatus', count: 1 }],
    });
    expect(ansiFormatted).not.toContain('\u001b');
    expect(ansiFormatted).toContain('1x  git status -> rtk git status');
    expect(ansiFormatted).toContain('Unique unrewritten: 4 (checked: 4, truncated)');
    expect(ansiFormatted).toContain('Rewritable missed calls: 5 (partial)');

    const manyCmds: string[] = [];
    for (let i = 0; i < 65; i += 1) {
      manyCmds.push(i < 5 ? 'git status' : `cmd-${i}`);
    }
    const largeTranscript = path.join(dir, 'many.jsonl');
    await writeTranscript(largeTranscript, manyCmds);
    const truncatedReport = await discoverMissedSavings({
      transcriptPaths: [largeTranscript],
      resolved,
      caps,
      config: DEFAULT_CONFIG,
      limit: 5,
      env: makeEnv(dir, dir),
    });
    expect(truncatedReport.uniqueUnrewritten).toBe(61);
    expect(truncatedReport.candidatesChecked).toBe(60);
    expect(truncatedReport.truncated).toBe(true);

    const dirEntry = path.join(dir, 'not-a-file.jsonl');
    await mkdir(dirEntry, { recursive: true });
    const oversized = path.join(dir, 'oversized.jsonl');
    await writeFile(oversized, '', 'utf8');
    await truncate(oversized, 32 * 1024 * 1024 + 1);
    const boundedReport = await discoverMissedSavings({
      transcriptPaths: [dirEntry, oversized],
      resolved,
      caps,
      config: DEFAULT_CONFIG,
      limit: 5,
      env: makeEnv(dir, dir),
    });
    expect(boundedReport.transcriptsScanned).toBe(0);
    expect(boundedReport.skippedTranscripts).toBe(2);
    expect(boundedReport.totalRunCommands).toBe(0);

    if (process.platform !== 'win32') {
      const fifoPath = path.join(dir, 'transcript.fifo');
      const mkfifoRes = await execSubprocess('mkfifo', [fifoPath], { timeoutMs: 2000 });
      expect(mkfifoRes.exitCode).toBe(0);
      const fifoReport = await discoverMissedSavings({
        transcriptPaths: [fifoPath, tA],
        resolved,
        caps,
        config: DEFAULT_CONFIG,
        limit: 5,
        env: makeEnv(dir, dir),
      });
      expect(fifoReport.skippedTranscripts).toBe(1);
      expect(fifoReport.transcriptsScanned).toBe(1);
      expect(fifoReport.totalRunCommands).toBe(4);
      expect(fifoReport.rewritableCalls).toBe(2);
    }
  });
});

describe('companion CLI e2e via node cli.mjs', () => {
  test('help and unknown command handling', async () => {
    const dir = await makeTempDir();
    const env = makeEnv(dir, dir);

    for (const args of [[], ['-h'], ['--help']]) {
      const res = await runCliProcess(args, env);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain('status');
      expect(res.stdout).toContain('doctor');
      expect(res.stdout).toContain('discover');
      expect(res.stderr).toBe('');
    }

    const unknown = await runCliProcess(['bogus-cmd'], env);
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toContain('bogus-cmd');
    expect(unknown.stderr).toContain('Usage:');
  });

  test('status and doctor report state, enforce read-only proxy check, and validate health gates', async () => {
    const home = await makeTempDir();
    const dataDir = path.join(home, 'data');
    const binDir = path.join(home, 'bin');
    const probeLog = path.join(home, 'probes.log');
    await writeMockRtk(binDir, { hasLlmProxy: true, probeLogPath: probeLog });

    const unusedPort = await reserveUnusedPort();
    const envUnhealthyProxy = makeEnv(home, dataDir, {
      PATH: binDir,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${unusedPort}`,
      RTK_PROXY_BIND: `127.0.0.1:${unusedPort}`,
    });

    const statusJsonRes = await runCliProcess(['status', '--json'], envUnhealthyProxy);
    expect(statusJsonRes.exitCode).toBe(0);
    const parsedStatus = parseJsonRecord(statusJsonRes.stdout);
    expect(parsedStatus['version']).toBe('0.1.0');
    expect(parsedStatus['dataDir']).toBe(dataDir);
    expect(parsedStatus['healthy']).toBe(true);
    const proxyObj = parseJsonRecord(JSON.stringify(parsedStatus['proxy']));
    expect(proxyObj['kind']).toBe('start_failed');

    const probeText = await readFile(probeLog, 'utf8');
    expect(probeText.includes('llm-proxy","start')).toBe(false);

    const healthySrv = await startHealthyProxyServer();
    const envHealthy = makeEnv(home, dataDir, {
      PATH: binDir,
      ANTHROPIC_BASE_URL: healthySrv.url,
    });
    const doctorTextRes = await runCliProcess(['doctor'], envHealthy);
    expect(doctorTextRes.exitCode).toBe(0);
    expect(doctorTextRes.stdout).toContain('0.1.0');
    expect(doctorTextRes.stdout).toContain(dataDir);
    expect(doctorTextRes.stdout).toContain('healthy');

    const doctorJsonRes = await runCli(['doctor', '--json'], envHealthy, 'linux');
    expect(doctorJsonRes.exitCode).toBe(0);
    expect(parseJsonRecord(doctorJsonRes.stdout)['healthy']).toBe(true);

    const foreignSrv = await startHttpListener(() => ({ status: 200, body: '<html>foreign</html>' }));
    const unownedForeignDoctor = await runCli(
      ['doctor', '--json'],
      makeEnv(home, dataDir, { PATH: binDir, ANTHROPIC_BASE_URL: foreignSrv.url }),
      'linux',
    );
    expect(unownedForeignDoctor.exitCode).toBe(0);
    expect(parseJsonRecord(unownedForeignDoctor.stdout)['healthy']).toBe(true);

    const ownedForeignDoctor = await runCli(
      ['doctor', '--json'],
      makeEnv(home, dataDir, {
        PATH: binDir,
        ANTHROPIC_BASE_URL: foreignSrv.url,
        RTK_PROXY_BIND: foreignSrv.bind,
      }),
      'linux',
    );
    expect(ownedForeignDoctor.exitCode).toBe(1);
    expect(parseJsonRecord(ownedForeignDoctor.stdout)['healthy']).toBe(false);

    const rejectedOverrideDoctor = await runCli(
      ['doctor'],
      makeEnv(home, dataDir, { PATH: binDir, RTK_BIN: 'bad\u001b[31m-override' }),
      'linux',
    );
    expect(rejectedOverrideDoctor.exitCode).toBe(1);
    expect(rejectedOverrideDoctor.stdout).not.toContain('\u001b');
    expect(rejectedOverrideDoctor.stdout).toContain('rejectedOverride: RTK_BIN=bad-override');

    const offDataDir = path.join(home, 'off-data');
    await executeConfigAction(offDataDir, 'set', 'off_path_shim', 'false');
    const offBinDir = path.join(home, '.local', 'bin');
    const offBin = await writeMockRtk(offBinDir);
    const unshimmedOffDoctor = await runCli(
      ['doctor', '--json'],
      makeEnv(home, offDataDir, { PATH: '', RTK_BIN: offBin }),
      'linux',
    );
    expect(unshimmedOffDoctor.exitCode).toBe(1);
    expect(parseJsonRecord(unshimmedOffDoctor.stdout)['healthy']).toBe(false);

    const invalidFlag = await runCliProcess(['status', '--bad-flag'], envHealthy);
    expect(invalidFlag.exitCode).toBe(1);

    const noRtkRes = await runCli(['doctor'], makeEnv(home, dataDir), 'win32');
    expect(noRtkRes.exitCode).toBe(1);

    const wrongBinDir = path.join(home, 'wrong-bin');
    await writeMockRtk(wrongBinDir, { isTokenKiller: false });
    const wrongRtkRes = await runCli(['doctor'], makeEnv(home, dataDir, { PATH: wrongBinDir }), 'linux');
    expect(wrongRtkRes.exitCode).toBe(1);

    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'config.json'), '{"unknown_key": true}\n', 'utf8');
    const badCfgStatus = await runCliProcess(['status'], envHealthy);
    expect(badCfgStatus.exitCode).toBe(0);
    expect(badCfgStatus.stdout).toContain('unknown_key');
    const badCfgDoctor = await runCliProcess(['doctor'], envHealthy);
    expect(badCfgDoctor.exitCode).toBe(1);

    const epipeOutcome = await new Promise<{ readonly code: number | null; readonly signal: string | null }>(
      (resolve, reject) => {
        const child = spawn(nodeExecutable, [cliBundlePath, '--help'], {
          env: envHealthy,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.on('error', reject);
        child.on('close', (code, signal) => resolve({ code, signal }));
        child.stdout?.destroy();
      },
    );
    expect(epipeOutcome).toEqual({ code: 0, signal: null });
  });

  test('config get, set, reset and invalid key/value rejection', async () => {
    const home = await makeTempDir();
    const dataDir = path.join(home, 'data');
    const env = makeEnv(home, dataDir);

    const getAll = await runCliProcess(['config', 'get'], env);
    expect(getAll.exitCode).toBe(0);
    expect(getAll.stdout).toContain('awareness_level = "default"');

    const setLevel = await runCliProcess(['config', 'set', 'awareness_level', 'full'], env);
    expect(setLevel.exitCode).toBe(0);
    expect(setLevel.stdout.trim()).toBe('awareness_level = "full"');

    const getKey = await runCliProcess(['config', 'get', 'awareness_level'], env);
    expect(getKey.exitCode).toBe(0);
    expect(getKey.stdout.trim()).toBe('awareness_level = "full"');

    const badSet = await runCliProcess(['config', 'set', 'awareness_level', 'extreme'], env);
    expect(badSet.exitCode).toBe(1);
    expect(badSet.stderr).toContain('awareness_level');

    const badKey = await runCliProcess(['config', 'get', 'nonexistent'], env);
    expect(badKey.exitCode).toBe(1);

    const resetOne = await runCliProcess(['config', 'reset', 'awareness_level'], env);
    expect(resetOne.exitCode).toBe(0);
    expect(resetOne.stdout.trim()).toBe('awareness_level = "default"');

    const resetAll = await runCliProcess(['config', 'reset'], env);
    expect(resetAll.exitCode).toBe(0);
    expect(resetAll.stdout).toContain('reset all config keys');

    const badAction = await runCliProcess(['config', 'bogus'], env);
    expect(badAction.exitCode).toBe(1);
    const extraArg = await runCliProcess(['config', 'get', 'awareness_level', 'extra'], env);
    expect(extraArg.exitCode).toBe(1);
  });

  test('check prints rewrite, passthrough, and deny summaries matching hook behavior', async () => {
    const { home, dataDir, env } = await setupCliEnv();

    const rewriteRes = await runCliProcess(['check', 'git status'], env);
    expect(rewriteRes.exitCode).toBe(0);
    expect(rewriteRes.stdout.trim()).toBe('rewrite: git status -> rtk git status');

    const disabledCheck = await runCliProcess(['check', 'git status'], { ...env, RTK_DISABLED: '1' });
    expect(disabledCheck.exitCode).toBe(0);
    expect(disabledCheck.stdout.trim()).toBe('passthrough: git status');

    const offPathBinDir = path.join(home, '.local', 'bin');
    await writeMockRtk(offPathBinDir);
    const offPathCheck = await runCliProcess(['check', 'git status'], makeEnv(home, dataDir));
    expect(offPathCheck.exitCode).toBe(0);
    expect(offPathCheck.stdout).toContain('rewrite: git status -> export PATH=');
    expect(offPathCheck.stdout).toContain('; rtk git status');

    const passthroughRes = await runCliProcess(['check', 'htop'], env);
    expect(passthroughRes.exitCode).toBe(0);
    expect(passthroughRes.stdout.trim()).toBe('passthrough: htop');

    const denyRes = await runCliProcess(['check', 'rm -rf /'], env);
    expect(denyRes.exitCode).toBe(0);
    expect(denyRes.stdout.trim()).toBe('deny: Denied by mock RTK rule');

    const fallbackDenyDir = path.join(home, 'fallback-deny-bin');
    await writeMockRtk(fallbackDenyDir, {
      hasAntigravity: false,
      hasRewrite: true,
      rewriteDenyEmpty: true,
    });
    const fallbackDenyRes = await runCliProcess(
      ['check', 'rm -rf /'],
      makeEnv(home, path.join(home, 'data-fallback-deny'), { PATH: fallbackDenyDir }),
    );
    expect(fallbackDenyRes.exitCode).toBe(0);
    expect(fallbackDenyRes.stdout.trim()).toBe('passthrough: rm -rf /');

    const emptyCheck = await runCliProcess(['check', '   '], env);
    expect(emptyCheck.exitCode).toBe(1);

    const missingBinCheck = await runCli(['check', 'git status'], makeEnv(home, dataDir), 'win32');
    expect(missingBinCheck.exitCode).toBe(0);
    expect(missingBinCheck.stdout.trim()).toBe('passthrough: git status');
  });

  test('gain and recall forward arguments, stdout, stderr, and exit codes', async () => {
    const { home, dataDir, env } = await setupCliEnv();

    const gainOk = await runCliProcess(['gain', '--history', '--json'], env);
    expect(gainOk.exitCode).toBe(0);
    expect(JSON.parse(gainOk.stdout)).toEqual({ forwarded: ['gain', '--history', '--json'] });

    const recallOk = await runCliProcess(['recall', 'abc123'], env);
    expect(recallOk.exitCode).toBe(0);
    expect(recallOk.stdout.trim()).toBe('recalled:abc123');

    const recallMissingArg = await runCliProcess(['recall'], env);
    expect(recallMissingArg.exitCode).toBe(1);

    const failBinDir = path.join(home, 'fail-bin');
    await writeMockRtk(failBinDir, { gainExitCode: 2, recallExitCode: 4 });
    const failEnv = makeEnv(home, dataDir, { PATH: failBinDir });

    const gainFail = await runCliProcess(['gain', '--history'], failEnv);
    expect(gainFail.exitCode).toBe(2);
    expect(gainFail.stderr).toContain('mock gain stderr');

    const recallFail = await runCliProcess(['recall', 'deadbeef'], failEnv);
    expect(recallFail.exitCode).toBe(4);
    expect(recallFail.stderr).toContain('mock recall stderr');

    const missingGain = await runCli(['gain'], makeEnv(home, dataDir), 'win32');
    expect(missingGain.exitCode).toBe(1);
    const missingRecall = await runCli(['recall', 'abc123'], makeEnv(home, dataDir), 'win32');
    expect(missingRecall.exitCode).toBe(1);

    const largeBytes = 2_500_000;
    const largeBinDir = path.join(home, 'large-recall-bin');
    await writeMockRtk(largeBinDir, { recallBytes: largeBytes });
    const largeEnv = makeEnv(home, path.join(home, 'data-large'), { PATH: largeBinDir });

    const largeCliProc = await runCliProcess(['recall', 'large-hash'], largeEnv);
    expect(largeCliProc.exitCode).toBe(0);
    expect(largeCliProc.stderr).toBe('');
    expect(largeCliProc.stdout.length).toBe(largeBytes);

    const largeCliDirect = await runCli(['recall', 'large-hash'], largeEnv, 'linux');
    expect(largeCliDirect.exitCode).toBe(0);
    expect(largeCliDirect.stderr).toBe('');
    expect(largeCliDirect.stdout.length).toBe(largeBytes);

    const sigBinDir = path.join(home, 'sig-recall-bin');
    await writeMockRtk(sigBinDir, { recallSignal: 'SIGTERM' });
    const sigEnv = makeEnv(home, path.join(home, 'data-sig'), { PATH: sigBinDir });
    const sigProc = await runCliProcess(['recall', 'sig-hash'], sigEnv);
    expect(sigProc.exitCode).toBe(1);
    expect(sigProc.stderr).toContain('terminated by signal SIGTERM');
    const sigDirect = await runCli(['recall', 'sig-hash'], sigEnv, 'linux');
    expect(sigDirect.exitCode).toBe(1);
    expect(sigDirect.stderr).toContain('terminated by signal SIGTERM');
  });

  test('recall streams output incrementally via inherited stdio before child exits', async () => {
    const home = await makeTempDir();
    const gateFile = path.join(home, 'stream-gate');
    const streamBinDir = path.join(home, 'stream-bin');
    await writeMockRtk(streamBinDir, { recallGateFile: gateFile });
    const env = makeEnv(home, path.join(home, 'data-stream'), { PATH: streamBinDir });

    const outcome = await new Promise<{
      readonly code: number | null;
      readonly stdout: string;
      readonly stderr: string;
      readonly gateOpened: boolean;
    }>((resolve, reject) => {
      const child = spawn(nodeExecutable, [cliBundlePath, 'recall', 'stream-hash'], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let gateOpened = false;
      child.stdout?.on('data', (chunk: Buffer | string) => {
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (!gateOpened && stdout.includes('CHUNK1\n')) {
          gateOpened = true;
          void writeFile(gateFile, 'ok', 'utf8');
        }
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr, gateOpened }));
    });

    expect(outcome.gateOpened).toBe(true);
    expect(outcome.code).toBe(0);
    expect(outcome.stderr).toBe('');
    expect(outcome.stdout).toBe('CHUNK1\nCHUNK2\n');
  });

  test('discover subcommand parses flags, scans transcripts, and rejects invalid arguments or unusable rtk', async () => {
    const { home, dataDir, env } = await setupCliEnv();
    const fixture = path.join(home, 'fixture.jsonl');
    await writeTranscript(fixture, ['"git status"', '"git status"', 'cargo test', 'rtk git diff']);

    const jsonRes = await runCliProcess(['discover', '--transcript', fixture, '--limit', '1', '--json'], env);
    expect(jsonRes.exitCode).toBe(0);
    expect(JSON.parse(jsonRes.stdout)).toEqual({
      transcriptsScanned: 1,
      skippedTranscripts: 0,
      totalRunCommands: 4,
      alreadyRtkCount: 1,
      unrewrittenCount: 3,
      uniqueUnrewritten: 2,
      candidatesChecked: 2,
      rewritableCalls: 3,
      truncated: false,
      entries: [{ command: 'git status', rewritten: 'rtk git status', count: 2 }],
    });

    const eqFlagRes = await runCliProcess(['discover', `--transcript=${fixture}`, '--limit=1', '--json'], env);
    expect(eqFlagRes.exitCode).toBe(0);
    expect(parseJsonRecord(eqFlagRes.stdout)['rewritableCalls']).toBe(3);

    const fixture2 = path.join(home, 'fixture2.jsonl');
    await writeTranscript(fixture2, ['git status', 'cargo test']);
    const multiRes = await runCliProcess(
      ['discover', '--transcript', fixture, '--transcript', fixture2, '--json'],
      env,
    );
    expect(multiRes.exitCode).toBe(0);
    expect(JSON.parse(multiRes.stdout)).toEqual({
      transcriptsScanned: 2,
      skippedTranscripts: 0,
      totalRunCommands: 6,
      alreadyRtkCount: 1,
      unrewrittenCount: 5,
      uniqueUnrewritten: 2,
      candidatesChecked: 2,
      rewritableCalls: 5,
      truncated: false,
      entries: [
        { command: 'git status', rewritten: 'rtk git status', count: 3 },
        { command: 'cargo test', rewritten: 'rtk cargo test', count: 2 },
      ],
    });

    const textRes = await runCliProcess(['discover', '--transcript', fixture], env);
    expect(textRes.exitCode).toBe(0);
    expect(textRes.stdout).toContain('2x  git status -> rtk git status');

    if (process.platform !== 'win32') {
      const cliFifo = path.join(home, 'cli-transcript.fifo');
      const mkRes = await execSubprocess('mkfifo', [cliFifo], { timeoutMs: 2000 });
      expect(mkRes.exitCode).toBe(0);
      const fifoCliRes = await runCliProcess(
        ['discover', '--transcript', cliFifo, '--transcript', fixture, '--json'],
        env,
      );
      expect(fifoCliRes.exitCode).toBe(0);
      const fifoParsed = parseJsonRecord(fifoCliRes.stdout);
      expect(fifoParsed['skippedTranscripts']).toBe(1);
      expect(fifoParsed['transcriptsScanned']).toBe(1);
      expect(fifoParsed['rewritableCalls']).toBe(3);
    }

    const badLimit = await runCliProcess(['discover', '--limit', '0'], env);
    expect(badLimit.exitCode).toBe(1);

    const overLimit = await runCliProcess(['discover', '--limit', '1001'], env);
    expect(overLimit.exitCode).toBe(1);

    const missingTranscriptVal = await runCliProcess(['discover', '--transcript'], env);
    expect(missingTranscriptVal.exitCode).toBe(1);

    const badFlag = await runCliProcess(['discover', '--unknown'], env);
    expect(badFlag.exitCode).toBe(1);

    const missingBinDiscover = await runCli(['discover', '--transcript', fixture], makeEnv(home, dataDir), 'win32');
    expect(missingBinDiscover.exitCode).toBe(1);
    expect(missingBinDiscover.stderr).toContain('rtk binary not found');

    const ansiOverrideDiscover = await runCli(
      ['discover', '--transcript', fixture],
      makeEnv(home, dataDir, { RTK_BIN: 'bad\u001b[31m-override' }),
      'win32',
    );
    expect(ansiOverrideDiscover.exitCode).toBe(1);
    expect(ansiOverrideDiscover.stderr).not.toContain('\u001b');
    expect(ansiOverrideDiscover.stderr).toContain('RTK_BIN=bad-override ignored');

    const wrongBinDir = path.join(home, 'wrong-bin');
    await writeMockRtk(wrongBinDir, { isTokenKiller: false });
    const wrongBinDiscover = await runCliProcess(
      ['discover', '--transcript', fixture],
      makeEnv(home, path.join(home, 'wrong-data'), { PATH: wrongBinDir }),
    );
    expect(wrongBinDiscover.exitCode).toBe(1);
    expect(wrongBinDiscover.stderr).toContain('not Rust Token Killer');

    const noRewriteDir = path.join(home, 'no-rewrite-bin');
    await writeMockRtk(noRewriteDir, { isTokenKiller: true, hasAntigravity: false, hasRewrite: false });
    const noRewriteDiscover = await runCliProcess(
      ['discover', '--transcript', fixture],
      makeEnv(home, path.join(home, 'no-rewrite-data'), { PATH: noRewriteDir }),
    );
    expect(noRewriteDiscover.exitCode).toBe(1);
    expect(noRewriteDiscover.stderr).toContain('lacks hook antigravity and rewrite');

    const autoTranscript = path.join(home, '.gemini', 'antigravity', 'brain', 's1', '.system_generated', 'logs', 'transcript.jsonl');
    await mkdir(path.dirname(autoTranscript), { recursive: true });
    await writeFile(autoTranscript, `${JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } })}\n`, 'utf8');
    const autoDiscover = await runCliProcess(['discover', '--json'], env);
    expect(autoDiscover.exitCode).toBe(0);
    expect(parseJsonRecord(autoDiscover.stdout)['rewritableCalls']).toBe(1);
  });

  test.skipIf(REAL_RTK_BIN === null)('discover subcommand runs against real installed rtk', async () => {
    if (REAL_RTK_BIN === null) {
      return;
    }
    const { home, dataDir } = await setupCliEnv();
    const fixture = path.join(home, 'real-fixture.jsonl');
    await writeTranscript(fixture, ['"git status"', '"git status"', 'cargo test', 'rtk git diff']);
    const realEnv = makeEnv(home, dataDir, { PATH: path.dirname(REAL_RTK_BIN) });
    const realDiscover = await runCliProcess(['discover', '--transcript', fixture, '--json'], realEnv);
    expect(realDiscover.exitCode).toBe(0);
    const parsed = parseJsonRecord(realDiscover.stdout);
    expect(parsed['transcriptsScanned']).toBe(1);
    expect(Number(parsed['rewritableCalls'])).toBeGreaterThanOrEqual(2);
  });
});
