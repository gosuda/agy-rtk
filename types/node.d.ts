declare namespace NodeJS {
  interface Dict<T> {
    [key: string]: T | undefined;
  }

  interface ProcessEnv extends Dict<string> {}

  interface Timeout {
    ref(): this;
    unref(): this;
  }

  interface ReadableStream {
    readonly isTTY?: boolean | undefined;
    on(event: "data", listener: (chunk: Buffer | string) => void): this;
    on(event: "end", listener: () => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    on(event: string, listener: (...args: readonly unknown[]) => void): this;
    removeListener(event: "data", listener: (chunk: Buffer | string) => void): this;
    removeListener(event: "end", listener: () => void): this;
    removeListener(event: "error", listener: (err: Error) => void): this;
    removeListener(event: string, listener: (...args: readonly unknown[]) => void): this;
    pause(): this;
    destroy(): this;
  }

  interface WritableStream {
    readonly isTTY?: boolean | undefined;
    write(chunk: string | Uint8Array, encoding?: string, cb?: () => void): boolean;
    end(cb?: () => void): void;
    on(event: "error", listener: (err: Error) => void): this;
  }

  interface Process {
    readonly argv: string[];
    readonly env: ProcessEnv;
    readonly pid: number;
    readonly execPath: string;
    readonly platform: string;
    exitCode: number | string | undefined;
    cwd(): string;
    exit(code?: number): never;
    kill(pid: number, signal?: string | number): boolean;
    getuid?(): number;
    readonly stdin: ReadableStream;
    readonly stdout: WritableStream;
    readonly stderr: WritableStream;
  }
}

interface ImportMeta {
  readonly url: string;
}

declare const process: NodeJS.Process;

interface Performance {
  now(): number;
}

declare const performance: Performance;

declare function setTimeout(callback: () => void, ms?: number): NodeJS.Timeout;
declare function clearTimeout(id: NodeJS.Timeout | undefined): void;

interface Buffer extends Uint8Array {
  toString(encoding?: string, start?: number, end?: number): string;
  equals(otherBuffer: Uint8Array): boolean;
}

interface BufferConstructor {
  from(value: string, encoding?: string): Buffer;
  from(value: ArrayLike<number> | ArrayBufferLike): Buffer;
  concat(list: readonly Uint8Array[], totalLength?: number): Buffer;
  byteLength(value: string | Uint8Array, encoding?: string): number;
  isBuffer(obj: unknown): obj is Buffer;
  alloc(size: number): Buffer;
}

declare const Buffer: BufferConstructor;

interface URLSearchParams {
  get(name: string): string | null;
  has(name: string): boolean;
  set(name: string, value: string): void;
  toString(): string;
}

declare class URL {
  constructor(input: string, base?: string | URL);
  href: string;
  origin: string;
  protocol: string;
  host: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  readonly searchParams: URLSearchParams;
  hash: string;
  toString(): string;
}

interface Headers {
  get(name: string): string | null;
  has(name: string): boolean;
  set(name: string, value: string): void;
}

interface AbortSignal {
  readonly aborted: boolean;
  readonly reason: unknown;
  addEventListener?(type: string, listener: () => void): void;
}

interface AbortSignalConstructor {
  timeout(milliseconds: number): AbortSignal;
}

declare const AbortSignal: AbortSignalConstructor;

interface RequestInit {
  method?: string | undefined;
  headers?: Record<string, string> | Headers | undefined;
  body?: string | Uint8Array | undefined;
  signal?: AbortSignal | undefined;
}

interface Response {
  readonly ok: boolean;
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  text(): Promise<string>;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

declare function fetch(input: string | URL, init?: RequestInit): Promise<Response>;

declare module "node:fs" {
  export interface Stats {
    readonly dev: number;
    readonly mode: number;
    readonly nlink: number;
    readonly uid: number;
    readonly gid: number;
    readonly rdev: number;
    readonly blksize: number;
    readonly ino: number;
    readonly size: number;
    readonly blocks: number;
    readonly atimeMs: number;
    readonly mtimeMs: number;
    readonly ctimeMs: number;
    readonly birthtimeMs: number;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }

  export const constants: {
    readonly F_OK: number;
    readonly R_OK: number;
    readonly W_OK: number;
    readonly X_OK: number;
  };

  export function existsSync(path: string): boolean;
  export function statSync(path: string): Stats;
  export function accessSync(path: string, mode?: number): void;
  export function realpathSync(path: string): string;
}

declare module "node:fs/promises" {
  import type { Stats } from "node:fs";
  export type { Stats };

  export interface Dirent {
    readonly name: string;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  }

  export interface FileHandle {
    readonly fd: number;
    read(
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
    ): Promise<{ readonly bytesRead: number; readonly buffer: Uint8Array }>;
    writeFile(
      data: string | Uint8Array,
      options?: { encoding?: string | undefined } | string,
    ): Promise<void>;
    stat(): Promise<Stats>;
    close(): Promise<void>;
  }

  export function readFile(path: string, encoding: string): Promise<string>;
  export function readFile(
    path: string,
    options: { encoding: string; flag?: string | undefined },
  ): Promise<string>;
  export function readFile(
    path: string,
    options?: { encoding?: undefined; flag?: string | undefined },
  ): Promise<Buffer>;

  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options?: { encoding?: string | undefined; mode?: number | undefined; flag?: string | undefined } | string,
  ): Promise<void>;

  export function open(path: string, flags: string | number, mode?: number): Promise<FileHandle>;
  export function rename(oldPath: string, newPath: string): Promise<void>;
  export function unlink(path: string): Promise<void>;
  export function rm(
    path: string,
    options?: { force?: boolean | undefined; recursive?: boolean | undefined },
  ): Promise<void>;
  export function mkdir(
    path: string,
    options?: { recursive?: boolean | undefined; mode?: number | undefined } | number,
  ): Promise<string | undefined>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function readdir(
    path: string,
    options: { withFileTypes: true; encoding?: string | undefined },
  ): Promise<Dirent[]>;
  export function readdir(
    path: string,
    options?: { withFileTypes?: false | undefined; encoding?: string | undefined },
  ): Promise<string[]>;
  export function stat(path: string): Promise<Stats>;
  export function lstat(path: string): Promise<Stats>;
  export function truncate(path: string, len?: number): Promise<void>;
  export function chmod(path: string, mode: number): Promise<void>;
  export function symlink(target: string, path: string, type?: string): Promise<void>;
  export function utimes(
    path: string,
    atime: Date | number | string,
    mtime: Date | number | string,
  ): Promise<void>;
}

declare module "node:path" {
  export interface PlatformPath {
    readonly delimiter: string;
    readonly sep: string;
    resolve(...paths: readonly string[]): string;
    join(...paths: readonly string[]): string;
    dirname(path: string): string;
    basename(path: string, suffix?: string): string;
    normalize(path: string): string;
    isAbsolute(path: string): boolean;
  }
  export const posix: PlatformPath;
  export const win32: PlatformPath;
  export const delimiter: string;
  export const sep: string;
  export function resolve(...paths: readonly string[]): string;
  export function join(...paths: readonly string[]): string;
  export function dirname(path: string): string;
  export function basename(path: string, suffix?: string): string;
  export function normalize(path: string): string;
  export function isAbsolute(path: string): boolean;
}

declare module "node:url" {
  export function fileURLToPath(url: string | URL): string;
}

declare module "node:os" {
  export function homedir(): string;
  export function tmpdir(): string;
}

declare module "node:crypto" {
  export function randomBytes(size: number): Buffer;
}

declare module "node:child_process" {
  export interface ExecFileException extends Error {
    code?: number | string | undefined;
    killed?: boolean | undefined;
    signal?: string | undefined;
    cmd?: string | undefined;
    stdout?: string | Buffer | undefined;
    stderr?: string | Buffer | undefined;
  }

  export interface ExecFileOptions {
    cwd?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    encoding?: string | undefined;
    timeout?: number | undefined;
    maxBuffer?: number | undefined;
    signal?: AbortSignal | undefined;
    windowsHide?: boolean | undefined;
  }

  export interface SpawnOptions {
    cwd?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    stdio?: "pipe" | "inherit" | "ignore" | readonly ("pipe" | "inherit" | "ignore")[] | undefined;
    detached?: boolean | undefined;
    shell?: boolean | string | undefined;
    timeout?: number | undefined;
    signal?: AbortSignal | undefined;
    windowsHide?: boolean | undefined;
  }

  export interface ChildProcess {
    readonly pid?: number | undefined;
    readonly stdin: NodeJS.WritableStream | null;
    readonly stdout: NodeJS.ReadableStream | null;
    readonly stderr: NodeJS.ReadableStream | null;
    readonly exitCode: number | null;
    readonly killed: boolean;
    kill(signal?: string | number): boolean;
    unref(): void;
    on(event: "close", listener: (code: number | null, signal: string | null) => void): this;
    on(event: "exit", listener: (code: number | null, signal: string | null) => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    on(event: string, listener: (...args: readonly unknown[]) => void): this;
  }

  export function execFile(
    file: string,
    args: readonly string[] | undefined,
    options: ExecFileOptions | undefined,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
  ): ChildProcess;
  export function execFile(
    file: string,
    args: readonly string[] | undefined,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
  ): ChildProcess;
  export function execFile(
    file: string,
    callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
  ): ChildProcess;

  export function spawn(
    command: string,
    args?: readonly string[],
    options?: SpawnOptions,
  ): ChildProcess;
}

declare module "node:net" {
  export interface AddressInfo {
    readonly address: string;
    readonly family: string;
    readonly port: number;
  }

  export interface Socket {
    on(event: "connect", listener: () => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    on(event: "close", listener: (hadError: boolean) => void): this;
    on(event: "data", listener: (chunk: Buffer) => void): this;
    write(data: string | Uint8Array): boolean;
    end(): this;
    destroy(): this;
  }

  export interface Server {
    listen(port?: number, host?: string, listeningListener?: () => void): this;
    close(callback?: (err?: Error) => void): this;
    address(): AddressInfo | string | null;
  }

  export function createConnection(options: {
    readonly host: string;
    readonly port: number;
  }): Socket;

  export function createServer(connectionListener?: (socket: Socket) => void): Server;
}

declare module "node:http" {
  import type { Socket } from "node:net";

  export interface IncomingMessage extends NodeJS.ReadableStream {
    readonly method?: string | undefined;
    readonly url?: string | undefined;
    readonly statusCode?: number | undefined;
    readonly headers: Record<string, string | string[] | undefined>;
  }

  export interface ClientRequest {
    on(event: "response", listener: (res: IncomingMessage) => void): this;
    on(event: "socket", listener: (socket: Socket) => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    end(): this;
    destroy(error?: Error): this;
  }

  export interface RequestOptions {
    readonly host?: string | undefined;
    readonly port?: number | undefined;
    readonly path?: string | undefined;
    readonly method?: string | undefined;
    readonly agent?: boolean | undefined;
    readonly headers?: Record<string, string> | undefined;
  }

  export interface ServerResponse extends NodeJS.WritableStream {
    statusCode: number;
    statusMessage: string;
    setHeader(name: string, value: string | number | readonly string[]): this;
    writeHead(
      statusCode: number,
      headers?: Record<string, string | number | readonly string[]>,
    ): this;
    end(cb?: () => void): this;
    end(chunk: string | Uint8Array, cb?: () => void): this;
    end(chunk?: string | Uint8Array, encoding?: string, cb?: () => void): this;
  }

  export interface AddressInfo {
    readonly address: string;
    readonly family: string;
    readonly port: number;
  }

  export interface Server {
    listen(port?: number, host?: string, listeningListener?: () => void): this;
    close(callback?: (err?: Error) => void): this;
    address(): AddressInfo | string | null;
  }

  export function createServer(
    requestListener?: (req: IncomingMessage, res: ServerResponse) => void,
  ): Server;

  export function request(
    options: RequestOptions,
    callback?: (res: IncomingMessage) => void,
  ): ClientRequest;
}
