declare module "bun:test" {
  export interface Matchers<T> {
    readonly not: Matchers<T>;
    readonly resolves: Matchers<Awaited<T>>;
    readonly rejects: Matchers<unknown>;
    toBe(expected: T): void;
    toEqual(expected: unknown): void;
    toStrictEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toMatch(expected: string | RegExp): void;
    toThrow(expected?: string | RegExp): void;
    toBeTruthy(): void;
    toBeFalsy(): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toBeDefined(): void;
    toBeGreaterThan(expected: number): void;
    toBeGreaterThanOrEqual(expected: number): void;
    toBeLessThan(expected: number): void;
    toBeLessThanOrEqual(expected: number): void;
    toHaveLength(expected: number): void;
    toHaveProperty(keyPath: string, value?: unknown): void;
    toMatchObject(expected: Record<string, unknown>): void;
  }

  export interface TestFn {
    (name: string, fn: () => void | Promise<void>, timeout?: number): void;
    skip(name: string, fn: () => void | Promise<void>, timeout?: number): void;
    skipIf(
      condition: boolean,
    ): (name: string, fn: () => void | Promise<void>, timeout?: number) => void;
  }

  export function describe(name: string, fn: () => void | Promise<void>): void;
  export const test: TestFn;
  export const it: TestFn;
  export function beforeAll(fn: () => void | Promise<void>): void;
  export function beforeEach(fn: () => void | Promise<void>): void;
  export function afterEach(fn: () => void | Promise<void>): void;
  export function afterAll(fn: () => void | Promise<void>): void;
  export function expect<T>(actual: T): Matchers<T>;
}
