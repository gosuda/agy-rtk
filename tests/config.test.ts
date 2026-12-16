import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import {
  CONFIG_KEYS,
  DEFAULT_CONFIG,
  executeConfigAction,
  isConfigKey,
  loadConfig,
  parseConfig,
  readBinCache,
  resolveDataDir,
  writeBinCache,
  type AgyRtkConfig,
  type AwarenessLevel,
  type ConfigActionResult,
  type ConfigKey,
  type ConfigParseResult,
  type RtkBinCapabilities,
} from '../src/config';
import { atomicWriteJson, PLUGIN_NAME, PLUGIN_VERSION, withFileLock } from '../src/shared';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agy-rtk-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('config contract & validation', () => {
  test('exports expected defaults, keys, and strict key guard', () => {
    expect(PLUGIN_NAME).toBe('agy-rtk');
    expect(PLUGIN_VERSION).toBe('0.1.0');
    const expectedKeys: readonly ConfigKey[] = [
      'rewrite_enabled',
      'session_health',
      'session_awareness',
      'awareness_level',
      'off_path_shim',
      'rtk_bin',
      'hook_timeout_ms',
    ];
    expect(CONFIG_KEYS).toEqual(expectedKeys);

    const defaults: AgyRtkConfig = DEFAULT_CONFIG;
    expect(defaults).toEqual({
      rewrite_enabled: true,
      session_health: true,
      session_awareness: true,
      awareness_level: 'default',
      off_path_shim: true,
      rtk_bin: '',
      hook_timeout_ms: 2500,
    });

    for (const key of expectedKeys) {
      expect(isConfigKey(key)).toBe(true);
    }
    expect(isConfigKey('unknown')).toBe(false);
    expect(isConfigKey('')).toBe(false);
    expect(isConfigKey('__proto__')).toBe(false);
    expect(isConfigKey('constructor')).toBe(false);
    expect(isConfigKey('toString')).toBe(false);
  });

  test('loadConfig returns defaults with zero issues when config.json is missing', async () => {
    const dir = await makeTempDir();
    const res: ConfigParseResult = await loadConfig(dir);
    expect(res.config).toEqual(DEFAULT_CONFIG);
    expect(res.issues).toEqual([]);
  });

  test('parseConfig handles undefined, non-objects, unknown keys, rtk_bin basename/whitespace, and boundary values', () => {
    expect(parseConfig(undefined)).toEqual({
      config: DEFAULT_CONFIG,
      issues: [],
    });

    for (const badRoot of [null, [], 'str', 42, false, new Date()]) {
      const rootRes = parseConfig(badRoot);
      expect(rootRes.config).toEqual(DEFAULT_CONFIG);
      expect(rootRes.issues).toEqual(['config root must be a JSON object']);
    }

    const protoObj: unknown = JSON.parse(
      '{"__proto__": true, "extra_flag": 1, "rewrite_enabled": false}',
    );
    const unknownRes = parseConfig(protoObj);
    expect(unknownRes.config).toEqual({
      ...DEFAULT_CONFIG,
      rewrite_enabled: false,
    });
    expect(unknownRes.issues).toHaveLength(2);
    expect(unknownRes.issues.some((i) => i.includes('__proto__'))).toBe(true);
    expect(unknownRes.issues.some((i) => i.includes('extra_flag'))).toBe(true);

    const invalidFields = parseConfig({
      rewrite_enabled: 'true',
      session_health: 1,
      session_awareness: null,
      off_path_shim: 'no',
      awareness_level: 'extreme',
      rtk_bin: 'relative/rtk',
      hook_timeout_ms: 199,
    });
    expect(invalidFields.config).toEqual(DEFAULT_CONFIG);
    expect(invalidFields.issues).toHaveLength(7);

    expect(parseConfig({ hook_timeout_ms: 9001 }).issues).toHaveLength(1);
    expect(parseConfig({ hook_timeout_ms: 9001 }).config.hook_timeout_ms).toBe(2500);
    expect(parseConfig({ hook_timeout_ms: 12.5 }).issues).toHaveLength(1);
    expect(parseConfig({ hook_timeout_ms: Number.NaN }).issues).toHaveLength(1);

    for (const badBin of ['   ', '/bin/ls', '/usr/bin/rtk ', ' /usr/bin/rtk', '/usr/bin/rtk\0']) {
      const res = parseConfig({ rtk_bin: badBin }, 'linux');
      expect(res.issues).toHaveLength(1);
      expect(res.config.rtk_bin).toBe('');
    }

    expect(parseConfig({ rtk_bin: 'C:\\tools\\rtk.exe' }, 'win32').issues).toEqual([]);
    expect(parseConfig({ rtk_bin: 'C:\\tools\\rtk.cmd' }, 'win32').issues).toHaveLength(1);
    expect(parseConfig({ rtk_bin: 'C:\\tools\\ls.exe' }, 'win32').issues).toHaveLength(1);

    const minMaxOk = parseConfig(
      {
        hook_timeout_ms: 200,
        awareness_level: 'full',
        rtk_bin: '/usr/local/bin/rtk',
      },
      'linux',
    );
    expect(minMaxOk.issues).toEqual([]);
    expect(minMaxOk.config.hook_timeout_ms).toBe(200);
    expect(minMaxOk.config.awareness_level).toBe('full');
    expect(minMaxOk.config.rtk_bin).toBe('/usr/local/bin/rtk');

    const upperBoundOk = parseConfig({ hook_timeout_ms: 9000, rtk_bin: '' }, 'linux');
    expect(upperBoundOk.issues).toEqual([]);
    expect(upperBoundOk.config.hook_timeout_ms).toBe(9000);
  });

  test('loadConfig fails open on corrupt JSON or non-object JSON without throwing', async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, 'config.json');

    await writeFile(cfgPath, '{not valid json', 'utf8');
    const corruptRes = await loadConfig(dir);
    expect(corruptRes.config).toEqual(DEFAULT_CONFIG);
    expect(corruptRes.issues.length).toBeGreaterThan(0);

    await writeFile(cfgPath, '[1, 2, 3]', 'utf8');
    const arrayRes = await loadConfig(dir);
    expect(arrayRes.config).toEqual(DEFAULT_CONFIG);
    expect(arrayRes.issues).toEqual(['config root must be a JSON object']);

    const dirCfgDir = await makeTempDir();
    await mkdir(path.join(dirCfgDir, 'config.json'), { recursive: true });
    const dirReadRes = await loadConfig(dirCfgDir);
    expect(dirReadRes.config).toEqual(DEFAULT_CONFIG);
    expect(dirReadRes.issues.length).toBeGreaterThan(0);
  });
});

describe('executeConfigAction CRUD & validation', () => {
  test('set, get, and reset round-trip all 7 keys and format output', async () => {
    const dir = await makeTempDir();

    const highLevel: AwarenessLevel = 'high';
    const setUpdates: ReadonlyArray<readonly [ConfigKey, string, AgyRtkConfig[ConfigKey]]> = [
      ['rewrite_enabled', 'FALSE', false],
      ['session_health', 'false', false],
      ['session_awareness', ' true ', true],
      ['awareness_level', 'high', highLevel],
      ['off_path_shim', 'False', false],
      ['rtk_bin', '/opt/bin/rtk', '/opt/bin/rtk'],
      ['hook_timeout_ms', '4200', 4200],
    ];

    for (const [key, raw, expected] of setUpdates) {
      const setRes: ConfigActionResult = await executeConfigAction(dir, 'set', key, raw, 'linux');
      expect(setRes.ok).toBe(true);
      expect(setRes.config[key]).toBe(expected);

      const getRes = await executeConfigAction(dir, 'get', key, undefined, 'linux');
      expect(getRes.ok).toBe(true);
      expect(getRes.text).toBe(`${key} = ${JSON.stringify(expected)}`);
    }

    const getAll = await executeConfigAction(dir, 'get', undefined, undefined, 'linux');
    expect(getAll.ok).toBe(true);
    const lines = getAll.text.split('\n');
    expect(lines.slice(0, CONFIG_KEYS.length)).toEqual([
      'rewrite_enabled = false',
      'session_health = false',
      'session_awareness = true',
      'awareness_level = "high"',
      'off_path_shim = false',
      'rtk_bin = "/opt/bin/rtk"',
      'hook_timeout_ms = 4200',
    ]);

    const clearBin = await executeConfigAction(dir, 'set', 'rtk_bin', '', 'linux');
    expect(clearBin.ok).toBe(true);
    expect(clearBin.config.rtk_bin).toBe('');

    const trimmedBin = await executeConfigAction(dir, 'set', 'rtk_bin', ' /usr/bin/rtk ', 'linux');
    expect(trimmedBin.ok).toBe(true);
    expect(trimmedBin.config.rtk_bin).toBe('/usr/bin/rtk');

    const minTimeout = await executeConfigAction(dir, 'set', 'hook_timeout_ms', ' 200 ', 'linux');
    expect(minTimeout.ok).toBe(true);
    expect(minTimeout.config.hook_timeout_ms).toBe(200);

    const maxTimeout = await executeConfigAction(dir, 'set', 'hook_timeout_ms', '9000', 'linux');
    expect(maxTimeout.ok).toBe(true);
    expect(maxTimeout.config.hook_timeout_ms).toBe(9000);

    const resetOne = await executeConfigAction(dir, 'reset', 'hook_timeout_ms', undefined, 'linux');
    expect(resetOne.ok).toBe(true);
    expect(resetOne.config.hook_timeout_ms).toBe(2500);
    expect(resetOne.config.rewrite_enabled).toBe(false);

    const resetAll = await executeConfigAction(dir, 'reset', undefined, undefined, 'linux');
    expect(resetAll.ok).toBe(true);
    expect(resetAll.config).toEqual(DEFAULT_CONFIG);

    const afterReset = await loadConfig(dir, 'linux');
    expect(afterReset.config).toEqual(DEFAULT_CONFIG);
    expect(afterReset.issues).toEqual([]);
  });

  test('rejects invalid keys, non-rtk basenames, NUL bytes, and bad values without mutating config.json', async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, 'config.json');

    await executeConfigAction(dir, 'set', 'hook_timeout_ms', '3000', 'linux');
    const beforeBytes = await readFile(cfgPath, 'utf8');

    const badCases: ReadonlyArray<
      readonly ['get' | 'set' | 'reset', string | undefined, string | undefined]
    > = [
      ['get', 'unknown_key', undefined],
      ['set', 'unknown_key', 'true'],
      ['set', undefined, 'true'],
      ['set', 'rewrite_enabled', undefined],
      ['set', 'rewrite_enabled', 'yes'],
      ['set', 'session_health', '1'],
      ['set', 'awareness_level', 'ultra'],
      ['set', 'rtk_bin', 'relative/path'],
      ['set', 'rtk_bin', '   '],
      ['set', 'rtk_bin', '/bin/ls'],
      ['set', 'rtk_bin', '/usr/bin/rtk\0'],
      ['set', 'hook_timeout_ms', '199'],
      ['set', 'hook_timeout_ms', '9001'],
      ['set', 'hook_timeout_ms', '12.5'],
      ['set', 'hook_timeout_ms', '-200'],
      ['set', 'hook_timeout_ms', '1e3'],
      ['reset', 'unknown_key', undefined],
    ];

    for (const [action, key, value] of badCases) {
      const res = await executeConfigAction(dir, action, key, value, 'linux');
      expect(res.ok).toBe(false);
    }

    const afterBytes = await readFile(cfgPath, 'utf8');
    expect(afterBytes).toBe(beforeBytes);
  });

  test('config set and single-key reset fail closed on corrupt or non-object config.json while bare reset recovers', async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, 'config.json');

    const corruptContent = '{"rewrite_enabled": false, trailing-typo';
    await writeFile(cfgPath, corruptContent, 'utf8');

    const setCorrupt = await executeConfigAction(dir, 'set', 'awareness_level', 'full', 'linux');
    expect(setCorrupt.ok).toBe(false);
    expect(setCorrupt.text).toContain('failed to parse config.json');
    expect(await readFile(cfgPath, 'utf8')).toBe(corruptContent);

    const resetKeyCorrupt = await executeConfigAction(dir, 'reset', 'awareness_level', undefined, 'linux');
    expect(resetKeyCorrupt.ok).toBe(false);
    expect(resetKeyCorrupt.text).toContain('failed to parse config.json');
    expect(await readFile(cfgPath, 'utf8')).toBe(corruptContent);

    const bareResetCorrupt = await executeConfigAction(dir, 'reset', undefined, undefined, 'linux');
    expect(bareResetCorrupt.ok).toBe(true);
    expect(JSON.parse(await readFile(cfgPath, 'utf8'))).toEqual({});

    const arrayContent = '[1, 2, 3]';
    await writeFile(cfgPath, arrayContent, 'utf8');
    const setArray = await executeConfigAction(dir, 'set', 'rewrite_enabled', 'false', 'linux');
    expect(setArray.ok).toBe(false);
    expect(setArray.text).toBe('config root must be a JSON object');
    expect(await readFile(cfgPath, 'utf8')).toBe(arrayContent);

    const resetKeyArray = await executeConfigAction(dir, 'reset', 'rewrite_enabled', undefined, 'linux');
    expect(resetKeyArray.ok).toBe(false);
    expect(resetKeyArray.text).toBe('config root must be a JSON object');
    expect(await readFile(cfgPath, 'utf8')).toBe(arrayContent);

    const bareResetArray = await executeConfigAction(dir, 'reset', undefined, undefined, 'linux');
    expect(bareResetArray.ok).toBe(true);

    const dirAsConfig = await makeTempDir();
    await mkdir(path.join(dirAsConfig, 'config.json'), { recursive: true });
    const setDir = await executeConfigAction(dirAsConfig, 'set', 'rewrite_enabled', 'false', 'linux');
    expect(setDir.ok).toBe(false);
    expect(setDir.text).toContain('failed to read config.json');
  });

  test('get all includes reported issues and set strips corrupt/unknown keys from valid JSON object', async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, 'config.json');
    await writeFile(
      cfgPath,
      JSON.stringify({
        rewrite_enabled: false,
        bogus_key: 'abc',
        hook_timeout_ms: 99999,
      }),
      'utf8',
    );

    const getRes = await executeConfigAction(dir, 'get', undefined, undefined, 'linux');
    expect(getRes.ok).toBe(true);
    expect(getRes.text).toContain('bogus_key');
    expect(getRes.text).toContain('hook_timeout_ms');

    const setRes = await executeConfigAction(dir, 'set', 'awareness_level', 'full', 'linux');
    expect(setRes.ok).toBe(true);
    expect(setRes.config.rewrite_enabled).toBe(false);
    expect(setRes.config.awareness_level).toBe('full');
    expect(setRes.config.hook_timeout_ms).toBe(2500);

    const reloaded = await loadConfig(dir, 'linux');
    expect(reloaded.issues).toEqual([]);
    expect(reloaded.config.rewrite_enabled).toBe(false);
    expect(reloaded.config.awareness_level).toBe('full');
  });
});

describe('concurrency, locking, and atomic writes', () => {
  test('concurrent Promise.all set across 4 distinct keys preserves all 4 updates', async () => {
    const dir = await makeTempDir();

    const results = await Promise.all([
      executeConfigAction(dir, 'set', 'rewrite_enabled', 'false', 'linux'),
      executeConfigAction(dir, 'set', 'session_health', 'false', 'linux'),
      executeConfigAction(dir, 'set', 'awareness_level', 'full', 'linux'),
      executeConfigAction(dir, 'set', 'hook_timeout_ms', '5000', 'linux'),
    ]);

    for (const r of results) {
      expect(r.ok).toBe(true);
    }

    const finalState = await loadConfig(dir, 'linux');
    expect(finalState.issues).toEqual([]);
    expect(finalState.config).toEqual({
      ...DEFAULT_CONFIG,
      rewrite_enabled: false,
      session_health: false,
      awareness_level: 'full',
      hook_timeout_ms: 5000,
    });

    const entries = await readdir(dir);
    expect(entries).toEqual(['config.json']);
  });

  test('withFileLock evicts stale lock and dangling symlink without spinning and cleans up on error', async () => {
    const dir = await makeTempDir();
    const lockPath = path.join(dir, 'config.json.lock');
    await writeFile(lockPath, '999999:stale\n', 'utf8');
    const staleDate = new Date(Date.now() - 15_000);
    await utimes(lockPath, staleDate, staleDate);

    const outcome = await withFileLock(lockPath, async () => {
      const lockStat = await stat(lockPath);
      expect(lockStat.isFile()).toBe(true);
      return 'acquired';
    });
    expect(outcome).toBe('acquired');
    await expect(lstat(lockPath)).rejects.toThrow('ENOENT');

    await symlink(path.join(dir, 'missing-target'), lockPath);
    const startMs = performance.now();
    const symlinkOutcome = await withFileLock(lockPath, async () => 'acquired-after-dangling', {
      timeoutMs: 500,
    });
    expect(symlinkOutcome).toBe('acquired-after-dangling');
    expect(performance.now() - startMs).toBeLessThan(500);
    await expect(lstat(lockPath)).rejects.toThrow('ENOENT');

    await expect(
      withFileLock(lockPath, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    await expect(lstat(lockPath)).rejects.toThrow('ENOENT');
  });

  test('withFileLock preserves replacement owner lock on release and rejects non-regular lock directory', async () => {
    const dir = await makeTempDir();
    const lockPath = path.join(dir, 'owner.lock');

    await withFileLock(lockPath, async () => {
      await writeFile(lockPath, 'other-owner:token\n', 'utf8');
    });
    expect(await readFile(lockPath, 'utf8')).toBe('other-owner:token\n');

    const dirLockPath = path.join(dir, 'dir.lock');
    await mkdir(dirLockPath, { recursive: true });
    await expect(
      withFileLock(dirLockPath, async () => 'never', { timeoutMs: 200 }),
    ).rejects.toThrow('Lock path is not a regular file');
  });

  test('withFileLock throws deterministic timeout error when active lock is held past deadline', async () => {
    const dir = await makeTempDir();
    const lockPath = path.join(dir, 'active.lock');
    await writeFile(lockPath, '12345:live\n', 'utf8');

    const started = performance.now();
    await expect(
      withFileLock(lockPath, async () => 'unreachable', { timeoutMs: 120 }),
    ).rejects.toThrow(`Timed out acquiring lock: ${lockPath}`);
    expect(performance.now() - started).toBeLessThan(1000);
    const stillExists = await stat(lockPath);
    expect(stillExists.isFile()).toBe(true);
  });

  test('withFileLock enforces mutual exclusion across contending workers and concurrent stale eviction', async () => {
    const dir = await makeTempDir();
    const lockPath = path.join(dir, 'mutex.lock');
    await writeFile(lockPath, '999:stale\n', 'utf8');
    const staleDate = new Date(Date.now() - 15_000);
    await utimes(lockPath, staleDate, staleDate);

    let active = 0;
    let maxActive = 0;
    const order: number[] = [];

    await Promise.all([
      withFileLock(lockPath, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(1);
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
        active -= 1;
      }),
      withFileLock(lockPath, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(2);
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
        active -= 1;
      }),
      withFileLock(lockPath, async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(3);
        await new Promise<void>((resolve) => setTimeout(resolve, 40));
        active -= 1;
      }),
    ]);

    expect(maxActive).toBe(1);
    expect(order).toHaveLength(3);
    await expect(lstat(lockPath)).rejects.toThrow('ENOENT');
    expect(await readdir(dir)).toEqual([]);
  });

  test('atomicWriteJson sets private permissions, formats JSON, rejects undefined, and cleans temp file on failure', async () => {
    const dir = await makeTempDir();
    const nestedDir = path.join(dir, 'deep', 'dir');
    const okPath = path.join(nestedDir, 'data.json');
    await atomicWriteJson(okPath, { hello: 'world' });
    expect(await readFile(okPath, 'utf8')).toBe('{\n  "hello": "world"\n}\n');
    expect(await readdir(nestedDir)).toEqual(['data.json']);

    if (process.platform !== 'win32') {
      const dirMode = (await stat(nestedDir)).mode & 0o777;
      const fileMode = (await stat(okPath)).mode & 0o777;
      expect(dirMode & 0o077).toBe(0);
      expect(fileMode & 0o077).toBe(0);
    }

    await expect(atomicWriteJson(path.join(dir, 'undef.json'), undefined)).rejects.toThrow(
      'Value is not JSON-serializable',
    );

    const targetDir = path.join(dir, 'nested', 'target-dir');
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, 'keep.txt'), 'keep', 'utf8');

    await expect(atomicWriteJson(targetDir, { a: 1 })).rejects.toThrow(/EISDIR|EPERM|EEXIST|ENOTEMPTY/);

    const parentEntries = await readdir(path.dirname(targetDir));
    expect(parentEntries).toEqual(['target-dir']);
  });
});

describe('resolveDataDir precedence and env path validation', () => {
  test('prefers valid absolute AGY_RTK_DATA_DIR over PLUGIN_DATA and ignores relative or NUL env dirs', async () => {
    const home = await makeTempDir('agy-rtk-home-');
    const surfaceCli = path.join(home, '.gemini', 'antigravity-cli', 'plugin_data', PLUGIN_NAME);
    await mkdir(surfaceCli, { recursive: true });
    await writeFile(path.join(surfaceCli, 'config.json'), '{}', 'utf8');

    expect(
      resolveDataDir(
        {
          HOME: home,
          PLUGIN_DATA: '/tmp/from-plugin-data',
          AGY_RTK_DATA_DIR: '/tmp/from-explicit',
        },
        'linux',
      ),
    ).toBe('/tmp/from-explicit');

    expect(
      resolveDataDir(
        {
          HOME: home,
          AGY_RTK_DATA_DIR: 'relative/dir',
          PLUGIN_DATA: '/tmp/from-plugin-data',
        },
        'linux',
      ),
    ).toBe('/tmp/from-plugin-data');

    expect(
      resolveDataDir(
        {
          HOME: home,
          AGY_RTK_DATA_DIR: '/tmp/bad\0dir',
          PLUGIN_DATA: 'relative/plugin-data',
        },
        'linux',
      ),
    ).toBe(surfaceCli);

    expect(
      resolveDataDir(
        {
          HOME: '.',
          USERPROFILE: home,
        },
        'linux',
      ),
    ).toBe(surfaceCli);

    expect(path.isAbsolute(resolveDataDir({ HOME: home }, 'linux'))).toBe(true);
    expect(path.isAbsolute(resolveDataDir({}, 'linux'))).toBe(true);
  });

  test('picks surface config.json with largest mtimeMs and falls back to antigravity-cli', async () => {
    const home = await makeTempDir('agy-rtk-surfaces-');
    const cliDir = path.join(home, '.gemini', 'antigravity-cli', 'plugin_data', PLUGIN_NAME);
    const agyDir = path.join(home, '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME);
    const ideDir = path.join(home, '.gemini', 'antigravity-ide', 'plugin_data', PLUGIN_NAME);

    expect(resolveDataDir({ HOME: '  ', USERPROFILE: home }, 'linux')).toBe(cliDir);

    await mkdir(path.join(ideDir, 'config.json'), { recursive: true });
    expect(resolveDataDir({ HOME: home }, 'linux')).toBe(cliDir);

    await mkdir(cliDir, { recursive: true });
    await mkdir(agyDir, { recursive: true });
    const cliCfg = path.join(cliDir, 'config.json');
    const agyCfg = path.join(agyDir, 'config.json');
    await writeFile(cliCfg, '{}', 'utf8');
    await writeFile(agyCfg, '{}', 'utf8');

    await utimes(cliCfg, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
    await utimes(agyCfg, new Date(1_700_000_500_000), new Date(1_700_000_500_000));
    expect(resolveDataDir({ HOME: home }, 'linux')).toBe(agyDir);

    await rm(path.join(ideDir, 'config.json'), { recursive: true, force: true });
    const ideCfg = path.join(ideDir, 'config.json');
    await writeFile(ideCfg, '{}', 'utf8');
    await utimes(ideCfg, new Date(1_700_001_000_000), new Date(1_700_001_000_000));
    expect(resolveDataDir({ HOME: home }, 'linux')).toBe(ideDir);
  });
});

describe('stat-keyed multi-entry binary capability cache', () => {
  const sampleCaps: RtkBinCapabilities = {
    bin: '/usr/local/bin/rtk',
    mtimeMs: 1_700_000_123_456.5,
    size: 8_388_608,
    version: '0.29.0',
    isRtkTokenKiller: true,
    hasAntigravityHook: true,
    hasRewrite: true,
    hasLlmProxy: false,
  };

  test('hits on matching stat, keeps multiple binaries without thrashing, and caps entry count', async () => {
    const dir = await makeTempDir();
    const statMatch = { mtimeMs: sampleCaps.mtimeMs, size: sampleCaps.size };

    expect(await readBinCache(dir, sampleCaps.bin, statMatch)).toBeNull();
    await writeBinCache(dir, sampleCaps);

    const altCaps: RtkBinCapabilities = {
      ...sampleCaps,
      bin: '/opt/alt/rtk',
      version: '1.3.0',
      hasLlmProxy: true,
    };
    await writeBinCache(dir, altCaps);

    expect(await readBinCache(dir, sampleCaps.bin, statMatch)).toEqual(sampleCaps);
    expect(await readBinCache(dir, altCaps.bin, statMatch)).toEqual(altCaps);
    expect(await readBinCache(dir, '/other/rtk', statMatch)).toBeNull();
    expect(
      await readBinCache(dir, sampleCaps.bin, {
        mtimeMs: sampleCaps.mtimeMs + 1,
        size: sampleCaps.size,
      }),
    ).toBeNull();
    expect(
      await readBinCache(dir, sampleCaps.bin, {
        mtimeMs: sampleCaps.mtimeMs,
        size: sampleCaps.size + 1,
      }),
    ).toBeNull();

    for (let i = 0; i < 10; i += 1) {
      await writeBinCache(dir, { ...sampleCaps, bin: `/bin/rtk-${i}` });
    }
    expect(await readBinCache(dir, '/bin/rtk-9', statMatch)).not.toBeNull();
    expect(await readBinCache(dir, '/bin/rtk-0', statMatch)).toBeNull();

    const cachePath = path.join(dir, 'bin-cache.json');
    await writeFile(cachePath, '{corrupt', 'utf8');
    expect(await readBinCache(dir, sampleCaps.bin, statMatch)).toBeNull();

    await writeFile(
      cachePath,
      JSON.stringify({ version: 2, entries: [{ ...sampleCaps, hasRewrite: 'yes' }] }),
      'utf8',
    );
    expect(await readBinCache(dir, sampleCaps.bin, statMatch)).toBeNull();

    await writeFile(
      cachePath,
      JSON.stringify({ version: 2, entries: [{ ...sampleCaps, size: -1 }] }),
      'utf8',
    );
    expect(await readBinCache(dir, sampleCaps.bin, { mtimeMs: -1, size: -1 })).toBeNull();
  });

  test('writeBinCache fails open and does not throw on unwritable path', async () => {
    const dir = await makeTempDir();
    const blockingFile = path.join(dir, 'not-a-directory');
    await writeFile(blockingFile, 'occupied', 'utf8');

    await expect(
      writeBinCache(path.join(blockingFile, 'sub'), sampleCaps),
    ).resolves.toBeUndefined();

    if (process.getuid?.() !== 0) {
      const roDir = path.join(dir, 'readonly');
      await mkdir(roDir, { recursive: true });
      await chmod(roDir, 0o555);
      try {
        await expect(writeBinCache(roDir, sampleCaps)).resolves.toBeUndefined();
      } finally {
        await chmod(roDir, 0o755);
      }
    }

    const dirAsCache = path.join(dir, 'dir-as-cache');
    await mkdir(path.join(dirAsCache, 'bin-cache.json'), { recursive: true });
    await writeFile(path.join(dirAsCache, 'bin-cache.json', 'keep'), 'x', 'utf8');
    await expect(writeBinCache(dirAsCache, sampleCaps)).resolves.toBeUndefined();
  });

  test('readBinCache strips extraneous properties from persisted JSON', async () => {
    const dir = await makeTempDir();
    await writeFile(
      path.join(dir, 'bin-cache.json'),
      JSON.stringify({ version: 2, entries: [{ ...sampleCaps, extraUnexpected: 'noise' }] }),
      'utf8',
    );
    const hit = await readBinCache(dir, sampleCaps.bin, {
      mtimeMs: sampleCaps.mtimeMs,
      size: sampleCaps.size,
    });
    expect(hit).toEqual(sampleCaps);
    expect(hit !== null && 'extraUnexpected' in hit).toBe(false);
  });
});
