import { constants } from 'node:fs';
import { open, readdir, stat, type Dirent } from 'node:fs/promises';
import * as path from 'node:path';
import type { AgyRtkConfig, RtkBinCapabilities } from './config';
import { isAlreadyRtkCommand, runPreToolRewrite } from './rewrite';
import type { ResolvedRtk } from './rtk';
import {
  isPlainObject,
  resolveHomeDir,
  sanitizeTerminalText,
  stripBom,
  SURFACE_DIRS,
} from './shared';

export type MissedCommandEntry = {
  readonly command: string;
  readonly rewritten: string;
  readonly count: number;
};

export type DiscoverReport = {
  readonly transcriptsScanned: number;
  readonly skippedTranscripts: number;
  readonly totalRunCommands: number;
  readonly alreadyRtkCount: number;
  readonly unrewrittenCount: number;
  readonly uniqueUnrewritten: number;
  readonly candidatesChecked: number;
  readonly rewritableCalls: number;
  readonly truncated: boolean;
  readonly entries: readonly MissedCommandEntry[];
};

export type DiscoverOptions = {
  readonly transcriptPaths: readonly string[];
  readonly resolved: ResolvedRtk;
  readonly caps: RtkBinCapabilities;
  readonly config: AgyRtkConfig;
  readonly limit: number;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: string | undefined;
};

export const MAX_DISCOVER_LIMIT = 1000;

const COMMAND_ARG_KEYS = ['CommandLine', 'command', 'cmd'] as const;
const MAX_WALK_DEPTH = 12;
const MIN_CANDIDATE_CHECKS = 60;
const CANDIDATE_PROBE_CONCURRENCY = 8;
const MAX_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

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
  platform: string = process.platform,
): Promise<readonly string[]> {
  const home = resolveHomeDir(env, platform);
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

function walkPlainObjectForRunCommands(
  obj: Record<string, unknown>,
  depth: number,
  out: string[],
): void {
  const cmd = extractToolCallCommand(obj);
  if (cmd !== null) {
    out.push(cmd);
    return;
  }
  for (const key in obj) {
    if (Object.hasOwn(obj, key)) {
      walkJsonForRunCommands(obj[key], depth + 1, out);
    }
  }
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
  if (isPlainObject(node)) {
    walkPlainObjectForRunCommands(node, depth, out);
  }
}

function mayContainRunCommand(line: string): boolean {
  return line.includes('run_command') || line.includes('\\u');
}

export function extractRunCommandsFromJsonl(content: string): readonly string[] {
  const cleaned = stripBom(content);
  const out: string[] = [];
  let pos = 0;
  while (pos < cleaned.length) {
    const nl = cleaned.indexOf('\n', pos);
    const end = nl === -1 ? cleaned.length : nl;
    const rawSlice = cleaned.slice(pos, end);
    pos = end + 1;
    const line = rawSlice.trim();
    if (line === '' || !mayContainRunCommand(line)) {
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

async function readBoundedFileHandle(
  handle: Awaited<ReturnType<typeof open>>,
  expectedSize: number,
): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const bufSize = Math.min(Math.max(expectedSize + 1, 1024), READ_CHUNK_BYTES);
  while (total <= MAX_TRANSCRIPT_BYTES) {
    const buf = Buffer.alloc(bufSize);
    const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null);
    if (bytesRead === 0) {
      return Buffer.concat(chunks, total).toString('utf8');
    }
    total += bytesRead;
    if (total > MAX_TRANSCRIPT_BYTES) {
      return null;
    }
    chunks.push(buf.subarray(0, bytesRead));
  }
  return null;
}

const TRANSCRIPT_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0);

async function readTranscriptText(filePath: string): Promise<string | null> {
  try {
    const handle = await open(filePath, TRANSCRIPT_OPEN_FLAGS);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_TRANSCRIPT_BYTES) {
        return null;
      }
      return await readBoundedFileHandle(handle, info.size);
    } finally {
      await handle.close().catch(() => undefined);
    }
  } catch {
    return null;
  }
}

type TranscriptStats = {
  readonly transcriptsScanned: number;
  readonly skippedTranscripts: number;
  readonly totalRunCommands: number;
  readonly alreadyRtkCount: number;
  readonly unrewrittenCount: number;
  readonly freqMap: ReadonlyMap<string, number>;
};

async function collectTranscriptStats(transcriptPaths: readonly string[]): Promise<TranscriptStats> {
  let transcriptsScanned = 0;
  let skippedTranscripts = 0;
  let totalRunCommands = 0;
  let alreadyRtkCount = 0;
  let unrewrittenCount = 0;
  const freqMap = new Map<string, number>();

  for (const transcriptPath of transcriptPaths) {
    const content = await readTranscriptText(transcriptPath);
    if (content === null) {
      skippedTranscripts += 1;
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

  return {
    transcriptsScanned,
    skippedTranscripts,
    totalRunCommands,
    alreadyRtkCount,
    unrewrittenCount,
    freqMap,
  };
}

function compareCandidatePairs(a: readonly [string, number], b: readonly [string, number]): number {
  return a[1] !== b[1] ? b[1] - a[1] : compareStrings(a[0], b[0]);
}

async function probeCandidateRewrite(command: string, options: DiscoverOptions): Promise<string | null> {
  const res = await runPreToolRewrite({
    commandLine: command,
    resolved: { ...options.resolved, onPath: true },
    caps: options.caps,
    config: options.config,
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
  });
  return 'overwrite' in res ? res.overwrite.CommandLine : null;
}

async function probeCandidatesInPool(
  candidates: readonly (readonly [string, number])[],
  options: DiscoverOptions,
): Promise<readonly (MissedCommandEntry | null)[]> {
  const results: (MissedCommandEntry | null)[] = new Array<MissedCommandEntry | null>(
    candidates.length,
  ).fill(null);
  let nextIndex = 0;
  const workerCount = Math.min(CANDIDATE_PROBE_CONCURRENCY, candidates.length);

  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex;
      if (idx >= candidates.length) {
        return;
      }
      nextIndex += 1;
      const pair = candidates[idx];
      if (pair === undefined) {
        continue;
      }
      const [command, count] = pair;
      const rewritten = await probeCandidateRewrite(command, options);
      if (rewritten !== null) {
        results[idx] = { command, rewritten, count };
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function discoverMissedSavings(options: DiscoverOptions): Promise<DiscoverReport> {
  const stats = await collectTranscriptStats(options.transcriptPaths);
  const safeLimit = Math.min(Math.max(0, options.limit), MAX_DISCOVER_LIMIT);
  const maxChecks = Math.max(safeLimit * 3, MIN_CANDIDATE_CHECKS);
  const candidates = [...stats.freqMap.entries()].sort(compareCandidatePairs).slice(0, maxChecks);

  const probed = await probeCandidatesInPool(candidates, options);
  const rewritableEntries: MissedCommandEntry[] = [];
  let rewritableCalls = 0;

  for (const entry of probed) {
    if (entry === null) {
      continue;
    }
    rewritableCalls += entry.count;
    rewritableEntries.push(entry);
  }

  return {
    transcriptsScanned: stats.transcriptsScanned,
    skippedTranscripts: stats.skippedTranscripts,
    totalRunCommands: stats.totalRunCommands,
    alreadyRtkCount: stats.alreadyRtkCount,
    unrewrittenCount: stats.unrewrittenCount,
    uniqueUnrewritten: stats.freqMap.size,
    candidatesChecked: candidates.length,
    rewritableCalls,
    truncated: candidates.length < stats.freqMap.size,
    entries: rewritableEntries.slice(0, safeLimit),
  };
}

export function formatDiscoverReport(report: DiscoverReport): string {
  const lines: string[] = [
    `Transcripts scanned: ${report.transcriptsScanned}`,
    ...(report.skippedTranscripts > 0
      ? [`Skipped transcripts: ${report.skippedTranscripts}`]
      : []),
    `Total run_command calls: ${report.totalRunCommands}`,
    `Already RTK: ${report.alreadyRtkCount}`,
    `Unrewritten: ${report.unrewrittenCount}`,
    `Unique unrewritten: ${report.uniqueUnrewritten} (checked: ${report.candidatesChecked}${report.truncated ? ', truncated' : ''})`,
    `Rewritable missed calls: ${report.rewritableCalls}${report.truncated ? ' (partial)' : ''}`,
  ];
  if (report.entries.length === 0) {
    lines.push('', 'No rewritable missed commands found.');
    return lines.join('\n');
  }
  const maxWidth = report.entries.reduce((max, entry) => Math.max(max, `${entry.count}x`.length), 0);
  lines.push('', 'Top missed opportunities:');
  for (const entry of report.entries) {
    const countLabel = `${entry.count}x`.padStart(maxWidth);
    const cmdText = sanitizeTerminalText(entry.command);
    const rewrittenText = sanitizeTerminalText(entry.rewritten);
    lines.push(`  ${countLabel}  ${cmdText} -> ${rewrittenText}`);
  }
  return lines.join('\n');
}
