import { readdir, readFile, stat, type Dirent } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { AgyRtkConfig, RtkBinCapabilities } from './config';
import { runPreToolRewrite, stripBom, type ResolvedRtk } from './rtk';

export type MissedCommandEntry = {
  readonly command: string;
  readonly rewritten: string;
  readonly count: number;
};

export type DiscoverReport = {
  readonly transcriptsScanned: number;
  readonly totalRunCommands: number;
  readonly alreadyRtkCount: number;
  readonly unrewrittenCount: number;
  readonly rewritableCalls: number;
  readonly entries: readonly MissedCommandEntry[];
};

export type DiscoverOptions = {
  readonly transcriptPaths: readonly string[];
  readonly resolved: ResolvedRtk;
  readonly caps: RtkBinCapabilities;
  readonly config: AgyRtkConfig;
  readonly limit: number;
  readonly env?: NodeJS.ProcessEnv | undefined;
};

const SURFACE_DIRS = ['antigravity-cli', 'antigravity', 'antigravity-ide'] as const;
const COMMAND_ARG_KEYS = ['CommandLine', 'command', 'cmd'] as const;
const MAX_WALK_DEPTH = 12;
const MIN_CANDIDATE_CHECKS = 60;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    return st.isFile();
  } catch {
    return false;
  }
}

async function readDirDirents(dirPath: string): Promise<readonly Dirent[]> {
  try {
    return await readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function collectSurfaceTranscripts(brainDir: string): Promise<readonly string[]> {
  const dirEntries = await readDirDirents(brainDir);
  const candidates: string[] = [];
  for (const entry of dirEntries) {
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      candidates.push(path.join(brainDir, entry.name, '.system_generated', 'logs', 'transcript.jsonl'));
    }
  }
  const existingFlags = await Promise.all(candidates.map((candidate) => isExistingFile(candidate)));
  return candidates.filter((_candidate, idx) => existingFlags[idx] === true);
}

export async function findAntigravityTranscripts(
  env: NodeJS.ProcessEnv = process.env,
): Promise<readonly string[]> {
  const home = env['HOME']?.trim() || env['USERPROFILE']?.trim() || homedir();
  const perSurface = await Promise.all(
    SURFACE_DIRS.map((surface) =>
      collectSurfaceTranscripts(path.join(home, '.gemini', surface, 'brain')),
    ),
  );
  return perSurface.flat().sort(compareStrings);
}

function unwrapCommandLiteral(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"') || raw.length < 2) {
    return raw;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'string' ? parsed : raw;
  } catch {
    return raw;
  }
}

function extractCommandFromArgs(argsObj: Record<string, unknown>): string | null {
  for (const key of COMMAND_ARG_KEYS) {
    const raw = argsObj[key];
    if (typeof raw !== 'string') {
      continue;
    }
    const unwrapped = unwrapCommandLiteral(raw);
    if (unwrapped.trim() !== '') {
      return unwrapped;
    }
  }
  return null;
}

function extractToolCallCommand(obj: Record<string, unknown>): string | null {
  if (obj['name'] !== 'run_command') {
    return null;
  }
  const argsVal = obj['args'];
  if (isPlainObject(argsVal)) {
    const fromArgs = extractCommandFromArgs(argsVal);
    if (fromArgs !== null) {
      return fromArgs;
    }
  }
  const argumentsVal = obj['arguments'];
  if (isPlainObject(argumentsVal)) {
    return extractCommandFromArgs(argumentsVal);
  }
  return null;
}

function walkJsonForRunCommands(node: unknown, depth: number, out: string[]): void {
  if (depth > MAX_WALK_DEPTH || node === null || typeof node !== 'object') {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      walkJsonForRunCommands(item, depth + 1, out);
    }
    return;
  }
  if (!isPlainObject(node)) {
    return;
  }
  const cmd = extractToolCallCommand(node);
  if (cmd !== null) {
    out.push(cmd);
    return;
  }
  for (const value of Object.values(node)) {
    walkJsonForRunCommands(value, depth + 1, out);
  }
}

export function extractRunCommandsFromJsonl(content: string): readonly string[] {
  const cleaned = stripBom(content);
  const out: string[] = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      walkJsonForRunCommands(parsed, 0, out);
    } catch {
      continue;
    }
  }
  return out;
}

const POSIX_PATH_SHIM_RE =
  /^export\s+PATH=(?:'(?:[^']|'\\'')*'|"(?:[^"\\]|\\.)*"|[^;'"\s]+)+;\s*rtk\s+/;

export function isAlreadyRtkCommand(command: string): boolean {
  const trimmed = command.trim();
  return trimmed.startsWith('rtk ') || POSIX_PATH_SHIM_RE.test(trimmed);
}

const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;

async function readTranscriptText(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > MAX_TRANSCRIPT_BYTES) {
      return null;
    }
    return await readFile(filePath, 'utf8');
  } catch {
    return null;
  }
}

type TranscriptStats = {
  readonly transcriptsScanned: number;
  readonly totalRunCommands: number;
  readonly alreadyRtkCount: number;
  readonly unrewrittenCount: number;
  readonly freqMap: ReadonlyMap<string, number>;
};

async function collectTranscriptStats(transcriptPaths: readonly string[]): Promise<TranscriptStats> {
  let transcriptsScanned = 0;
  let totalRunCommands = 0;
  let alreadyRtkCount = 0;
  let unrewrittenCount = 0;
  const freqMap = new Map<string, number>();

  for (const transcriptPath of transcriptPaths) {
    const content = await readTranscriptText(transcriptPath);
    if (content === null) {
      continue;
    }
    transcriptsScanned += 1;
    for (const command of extractRunCommandsFromJsonl(content)) {
      totalRunCommands += 1;
      if (isAlreadyRtkCommand(command)) {
        alreadyRtkCount += 1;
      } else {
        unrewrittenCount += 1;
        freqMap.set(command, (freqMap.get(command) ?? 0) + 1);
      }
    }
  }

  return { transcriptsScanned, totalRunCommands, alreadyRtkCount, unrewrittenCount, freqMap };
}

function compareCandidatePairs(a: readonly [string, number], b: readonly [string, number]): number {
  return a[1] !== b[1] ? b[1] - a[1] : compareStrings(a[0], b[0]);
}

function compareMissedEntries(a: MissedCommandEntry, b: MissedCommandEntry): number {
  return a.count !== b.count ? b.count - a.count : compareStrings(a.command, b.command);
}

async function probeCandidateRewrite(command: string, options: DiscoverOptions): Promise<string | null> {
  const rawPayload = JSON.stringify({
    hookEventName: 'PreToolUse',
    toolCall: {
      name: 'run_command',
      args: { CommandLine: command },
    },
  });
  const res = await runPreToolRewrite({
    rawPayload,
    commandLine: command,
    resolved: { ...options.resolved, onPath: true },
    caps: options.caps,
    config: options.config,
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  return 'overwrite' in res ? res.overwrite.CommandLine : null;
}

export async function discoverMissedSavings(options: DiscoverOptions): Promise<DiscoverReport> {
  const stats = await collectTranscriptStats(options.transcriptPaths);
  const safeLimit = Math.max(0, options.limit);
  const maxChecks = Math.max(safeLimit * 3, MIN_CANDIDATE_CHECKS);
  const candidates = [...stats.freqMap.entries()].sort(compareCandidatePairs).slice(0, maxChecks);

  const rewritableEntries: MissedCommandEntry[] = [];
  let rewritableCalls = 0;

  for (const [command, count] of candidates) {
    const rewritten = await probeCandidateRewrite(command, options);
    if (rewritten === null) {
      continue;
    }
    rewritableCalls += count;
    rewritableEntries.push({ command, rewritten, count });
  }

  rewritableEntries.sort(compareMissedEntries);

  return {
    transcriptsScanned: stats.transcriptsScanned,
    totalRunCommands: stats.totalRunCommands,
    alreadyRtkCount: stats.alreadyRtkCount,
    unrewrittenCount: stats.unrewrittenCount,
    rewritableCalls,
    entries: rewritableEntries.slice(0, safeLimit),
  };
}

export function formatDiscoverReport(report: DiscoverReport): string {
  const lines: string[] = [
    `Transcripts scanned: ${report.transcriptsScanned}`,
    `Total run_command calls: ${report.totalRunCommands}`,
    `Already RTK: ${report.alreadyRtkCount}`,
    `Unrewritten: ${report.unrewrittenCount}`,
    `Rewritable missed calls: ${report.rewritableCalls}`,
  ];
  if (report.entries.length === 0) {
    lines.push('', 'No rewritable missed commands found.');
    return lines.join('\n');
  }
  const maxWidth = report.entries.reduce((max, entry) => Math.max(max, `${entry.count}x`.length), 0);
  lines.push('', 'Top missed opportunities:');
  for (const entry of report.entries) {
    const countLabel = `${entry.count}x`.padStart(maxWidth);
    lines.push(`  ${countLabel}  ${entry.command} -> ${entry.rewritten}`);
  }
  return lines.join('\n');
}
