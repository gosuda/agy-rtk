import { spawn } from 'node:child_process';
import * as http from 'node:http';
import * as net from 'node:net';
import type { RtkBinCapabilities } from './config';
import type { ResolvedRtk } from './rtk';
import {
  formatErrorMessage,
  getEnvValue,
  getErrorCode,
  parseJsonObject,
  remainingBudgetMs,
  sleep,
} from './shared';

export type ProxyHealthStatus =
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'healthy'; readonly url: string }
  | { readonly kind: 'started'; readonly url: string }
  | { readonly kind: 'starting'; readonly url: string }
  | { readonly kind: 'foreign_listener'; readonly url: string }
  | { readonly kind: 'start_failed'; readonly url: string; readonly error: string };

export type CheckLoopbackProxyOptions = {
  readonly autoStart?: boolean | undefined;
  readonly platform?: string | undefined;
  readonly deadlineMs?: number | undefined;
};

type LoopbackAddr = {
  readonly host: '127.0.0.1' | '::1';
  readonly port: number;
  readonly bind: string;
};

type LoopbackEndpoint = {
  readonly origin: string;
  readonly addrs: readonly LoopbackAddr[];
};

type ResolvedProxyTarget = {
  readonly origin: string;
  readonly addrs: readonly LoopbackAddr[];
  readonly spawnBind: string;
  readonly rtkOwnsTarget: boolean;
};

type HttpProbeOutcome = 'healthy' | 'foreign_listener' | 'refused' | 'error';
type ProbeOutcome = 'healthy' | 'foreign_listener' | 'unreachable';

const PROXY_HEALTH_TIMEOUT_MS = 150;
const PROXY_HEALTH_MAX_BYTES = 64 * 1024;
const PROXY_POLL_INTERVAL_MS = 50;
const PROXY_START_WAIT_MS = 700;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const IPV6_LOOPBACK_RE = /^\[::1\]:([1-9]\d{0,4})$/;
const IPV4_OR_LOCALHOST_RE = /^(127\.0\.0\.1|localhost):([1-9]\d{0,4})$/i;

function parsePortNumber(portStr: string): number | null {
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function parseAuthority(authority: string): LoopbackEndpoint | null {
  const ipv6Match = IPV6_LOOPBACK_RE.exec(authority);
  if (ipv6Match !== null) {
    const port = parsePortNumber(ipv6Match[1] ?? '');
    if (port === null) {
      return null;
    }
    const bind = `[::1]:${port}`;
    return { origin: `http://${bind}`, addrs: [{ host: '::1', port, bind }] };
  }

  const ipv4Match = IPV4_OR_LOCALHOST_RE.exec(authority);
  if (ipv4Match === null) {
    return null;
  }
  const hostLower = (ipv4Match[1] ?? '').toLowerCase();
  const port = parsePortNumber(ipv4Match[2] ?? '');
  if (port === null) {
    return null;
  }
  if (hostLower === 'localhost') {
    return {
      origin: `http://localhost:${port}`,
      addrs: [
        { host: '127.0.0.1', port, bind: `127.0.0.1:${port}` },
        { host: '::1', port, bind: `[::1]:${port}` },
      ],
    };
  }
  const bind = `127.0.0.1:${port}`;
  return { origin: `http://${bind}`, addrs: [{ host: '127.0.0.1', port, bind }] };
}

function parseLoopbackEndpoint(raw: string, allowBareHostPort: boolean): LoopbackEndpoint | null {
  const normalized = allowBareHostPort && !SCHEME_RE.test(raw) ? `http://${raw}` : raw;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || url.username !== '' || url.password !== '') {
    return null;
  }
  const rest = normalized.slice('http://'.length);
  const authority = rest.split(/[/?#]/, 1)[0] ?? '';
  return parseAuthority(authority);
}

function findMatchingBind(
  baseAddrs: readonly LoopbackAddr[],
  bindAddrs: readonly LoopbackAddr[],
): string | null {
  const bindSet = new Set(bindAddrs.map((entry) => entry.bind));
  for (const addr of baseAddrs) {
    if (bindSet.has(addr.bind)) {
      return addr.bind;
    }
  }
  return null;
}

function buildProxyTarget(
  endpoint: LoopbackEndpoint,
  spawnBind: string,
  rtkOwnsTarget: boolean,
): ResolvedProxyTarget {
  return { origin: endpoint.origin, addrs: endpoint.addrs, spawnBind, rtkOwnsTarget };
}

function resolveBaseUrlTarget(
  baseUrl: string,
  bindEndpoint: LoopbackEndpoint | null,
): ResolvedProxyTarget | null {
  const baseEndpoint = parseLoopbackEndpoint(baseUrl, false);
  const defaultBind = baseEndpoint?.addrs[0]?.bind;
  if (baseEndpoint === null || defaultBind === undefined) {
    return null;
  }
  const matchedBind =
    bindEndpoint !== null ? findMatchingBind(baseEndpoint.addrs, bindEndpoint.addrs) : null;
  return buildProxyTarget(baseEndpoint, matchedBind ?? defaultBind, matchedBind !== null);
}

function resolveBindOnlyTarget(bindEndpoint: LoopbackEndpoint | null): ResolvedProxyTarget | null {
  const bindDefault = bindEndpoint?.addrs[0]?.bind;
  if (bindEndpoint === null || bindDefault === undefined) {
    return null;
  }
  return buildProxyTarget(bindEndpoint, bindDefault, true);
}

function resolveProxyTarget(env: NodeJS.ProcessEnv, platform: string): ResolvedProxyTarget | null {
  const baseUrl = getEnvValue(env, 'ANTHROPIC_BASE_URL', platform)?.trim() ?? '';
  const proxyBind = getEnvValue(env, 'RTK_PROXY_BIND', platform)?.trim() ?? '';
  const bindEndpoint = proxyBind !== '' ? parseLoopbackEndpoint(proxyBind, true) : null;
  if (baseUrl !== '') {
    return resolveBaseUrlTarget(baseUrl, bindEndpoint);
  }
  return resolveBindOnlyTarget(bindEndpoint);
}

function isRtkProxyHealthBody(body: string): boolean {
  const parsed = parseJsonObject(body);
  return parsed !== null && parsed['service'] === 'rtk-proxy';
}

function consumeHealthResponse(
  req: http.ClientRequest,
  res: http.IncomingMessage,
  finish: (outcome: HttpProbeOutcome) => void,
): void {
  if (res.statusCode !== 200) {
    res.destroy();
    req.destroy();
    finish('foreign_listener');
    return;
  }
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  res.on('data', (chunk: Buffer | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    totalBytes += buf.byteLength;
    if (totalBytes > PROXY_HEALTH_MAX_BYTES) {
      res.destroy();
      req.destroy();
      finish('foreign_listener');
      return;
    }
    chunks.push(buf);
  });
  res.on('end', () => {
    const body = Buffer.concat(chunks, totalBytes).toString('utf8');
    finish(isRtkProxyHealthBody(body) ? 'healthy' : 'foreign_listener');
  });
  res.on('error', () => {
    finish('foreign_listener');
  });
}

function probeHttpHealth(addr: LoopbackAddr, timeoutMs: number): Promise<HttpProbeOutcome> {
  if (timeoutMs <= 0) {
    return Promise.resolve('error');
  }
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    const finish = (outcome: HttpProbeOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const req = http.request(
      {
        host: addr.host,
        port: addr.port,
        path: '/health',
        method: 'GET',
        agent: false,
        headers: { connection: 'close' },
      },
      (res) => {
        connected = true;
        consumeHealthResponse(req, res, finish);
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finish(connected ? 'foreign_listener' : 'error');
    }, timeoutMs);
    timer.unref();

    req.on('socket', (socket) => {
      socket.on('connect', () => {
        connected = true;
      });
    });
    req.on('error', (err) => {
      if (getErrorCode(err) === 'ECONNREFUSED') {
        finish('refused');
        return;
      }
      finish(connected ? 'foreign_listener' : 'error');
    });
    req.end();
  });
}

function probeTcpListening(addr: LoopbackAddr, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (listening: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(listening);
    };
    const socket = net.createConnection({ host: addr.host, port: addr.port });
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    socket.on('connect', () => finish(true));
    socket.on('error', () => finish(false));
  });
}

async function probeSingleAddr(
  addr: LoopbackAddr,
  deadlineMs: number | undefined,
): Promise<ProbeOutcome> {
  const httpBudget = remainingBudgetMs(PROXY_HEALTH_TIMEOUT_MS, deadlineMs);
  if (httpBudget <= 0) {
    return 'unreachable';
  }
  const httpResult = await probeHttpHealth(addr, httpBudget);
  if (httpResult === 'healthy' || httpResult === 'foreign_listener') {
    return httpResult;
  }
  if (httpResult === 'refused') {
    return 'unreachable';
  }
  const tcpBudget = remainingBudgetMs(PROXY_HEALTH_TIMEOUT_MS, deadlineMs);
  if (tcpBudget <= 0) {
    return 'unreachable';
  }
  return (await probeTcpListening(addr, tcpBudget)) ? 'foreign_listener' : 'unreachable';
}

async function probeEndpointHealth(
  addrs: readonly LoopbackAddr[],
  deadlineMs: number | undefined,
): Promise<ProbeOutcome> {
  const outcomes = await Promise.all(addrs.map((addr) => probeSingleAddr(addr, deadlineMs)));
  if (outcomes.includes('healthy')) {
    return 'healthy';
  }
  if (outcomes.includes('foreign_listener')) {
    return 'foreign_listener';
  }
  return 'unreachable';
}

type SpawnTracker = {
  readonly spawnError: () => string | null;
  readonly earlyExitError: () => string | null;
};

function spawnProxyProcess(
  bin: string,
  bind: string,
  env: NodeJS.ProcessEnv,
): { readonly ok: true; readonly tracker: SpawnTracker } | { readonly ok: false; readonly error: string } {
  let spawnErr: string | null = null;
  let exitErr: string | null = null;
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
    child.on('exit', (code, signal) => {
      if (signal !== null) {
        exitErr = `rtk llm-proxy start terminated by signal ${signal}`;
      } else if (code !== null && code !== 0) {
        exitErr = `rtk llm-proxy start exited with code ${code}`;
      }
    });
    child.unref();
    return {
      ok: true,
      tracker: {
        spawnError: () => spawnErr,
        earlyExitError: () => exitErr,
      },
    };
  } catch (err) {
    return { ok: false, error: formatErrorMessage(err) };
  }
}

async function spawnAndPollProxy(
  bin: string,
  target: ResolvedProxyTarget,
  env: NodeJS.ProcessEnv,
  outerDeadlineMs: number | undefined,
): Promise<ProxyHealthStatus> {
  const started = spawnProxyProcess(bin, target.spawnBind, env);
  if (!started.ok) {
    return { kind: 'start_failed', url: target.origin, error: started.error };
  }

  const localDeadline = performance.now() + PROXY_START_WAIT_MS;
  const pollDeadline =
    outerDeadlineMs !== undefined ? Math.min(localDeadline, outerDeadlineMs) : localDeadline;

  while (true) {
    const spawnErr = started.tracker.spawnError();
    if (spawnErr !== null) {
      return { kind: 'start_failed', url: target.origin, error: spawnErr };
    }
    const probe = await probeEndpointHealth(target.addrs, pollDeadline);
    if (probe === 'healthy') {
      return { kind: 'started', url: target.origin };
    }
    if (probe === 'foreign_listener') {
      return { kind: 'foreign_listener', url: target.origin };
    }
    const exitErr = started.tracker.earlyExitError();
    if (exitErr !== null) {
      return { kind: 'start_failed', url: target.origin, error: exitErr };
    }
    const remaining = pollDeadline - performance.now();
    if (remaining <= 0) {
      return { kind: 'starting', url: target.origin };
    }
    await sleep(Math.min(remaining, PROXY_POLL_INTERVAL_MS));
  }
}

export async function checkLoopbackProxy(
  env: NodeJS.ProcessEnv,
  resolved: ResolvedRtk | null,
  caps: RtkBinCapabilities | null,
  options?: CheckLoopbackProxyOptions,
): Promise<ProxyHealthStatus> {
  const platform = options?.platform ?? process.platform;
  const target = resolveProxyTarget(env, platform);
  if (target === null) {
    return { kind: 'unconfigured' };
  }
  const initial = await probeEndpointHealth(target.addrs, options?.deadlineMs);
  if (initial === 'healthy') {
    return { kind: 'healthy', url: target.origin };
  }
  if (!target.rtkOwnsTarget) {
    return { kind: 'unconfigured' };
  }
  if (initial === 'foreign_listener') {
    return { kind: 'foreign_listener', url: target.origin };
  }
  if (options?.autoStart === false || resolved === null || caps?.hasLlmProxy !== true) {
    return { kind: 'start_failed', url: target.origin, error: 'not reachable' };
  }
  return spawnAndPollProxy(resolved.bin, target, env, options?.deadlineMs);
}
