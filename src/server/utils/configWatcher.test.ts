import { createRequire, syncBuiltinESMExports } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const settingsMock = vi.hoisted(() => ({
  resetSettings: vi.fn(),
  getSettings: vi.fn(),
}));

vi.mock('./settings.js', () => settingsMock);

// vi.mock('node:fs') is not applied to node builtins imported by server source
// files under this repo's jsdom environment, so patch the real builtin and
// propagate the change to ESM named imports with syncBuiltinESMExports().
const realFs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
const originalWatchFile = realFs.watchFile;
const originalUnwatchFile = realFs.unwatchFile;

type StatsLike = { mtimeMs: number };
type Listener = (curr: StatsLike, prev: StatsLike) => void;

const fsState = {
  watchFile: vi.fn<(path: string, opts: { interval: number }, listener: Listener) => void>(),
  unwatchFile: vi.fn<(path: string) => void>(),
};

function listenerFor(callIndex = 0): Listener {
  return fsState.watchFile.mock.calls[callIndex][2];
}

type ConfigWatcherModule = typeof import('./configWatcher.js');

describe('watchConfig', () => {
  let mod: ConfigWatcherModule;

  beforeEach(async () => {
    vi.useFakeTimers();
    fsState.watchFile.mockReset();
    fsState.unwatchFile.mockReset();
    settingsMock.resetSettings.mockReset();
    settingsMock.getSettings.mockReset();
    (realFs as any).watchFile = fsState.watchFile;
    (realFs as any).unwatchFile = fsState.unwatchFile;
    syncBuiltinESMExports();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.resetModules();
    mod = await import('./configWatcher.js');
  });

  afterEach(() => {
    (realFs as any).watchFile = originalWatchFile;
    (realFs as any).unwatchFile = originalUnwatchFile;
    syncBuiltinESMExports();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('starts polling the config file every 5s', () => {
    mod.watchConfig('/cfg/settings.yaml', vi.fn());
    expect(fsState.watchFile).toHaveBeenCalledTimes(1);
    expect(fsState.watchFile.mock.calls[0][0]).toBe('/cfg/settings.yaml');
    expect(fsState.watchFile.mock.calls[0][1]).toEqual({ interval: 5000 });
    expect(fsState.unwatchFile).not.toHaveBeenCalled();
  });

  it('ignores poll ticks where mtime did not change', () => {
    const onReload = vi.fn();
    mod.watchConfig('/cfg/settings.yaml', onReload);
    listenerFor()({ mtimeMs: 1 }, { mtimeMs: 1 });
    vi.advanceTimersByTime(1000);
    expect(settingsMock.resetSettings).not.toHaveBeenCalled();
    expect(onReload).not.toHaveBeenCalled();
  });

  it('reloads settings after a 100ms debounce and passes them to onReload', () => {
    const newSettings = { agent: { endpoint: 'http://new' } };
    settingsMock.getSettings.mockReturnValue(newSettings);
    const onReload = vi.fn();
    mod.watchConfig('/cfg/settings.yaml', onReload);

    listenerFor()({ mtimeMs: 2 }, { mtimeMs: 1 });
    vi.advanceTimersByTime(99);
    expect(onReload).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(settingsMock.resetSettings).toHaveBeenCalledTimes(1);
    expect(settingsMock.getSettings).toHaveBeenCalledTimes(1);
    expect(settingsMock.resetSettings.mock.invocationCallOrder[0]).toBeLessThan(
      settingsMock.getSettings.mock.invocationCallOrder[0],
    );
    expect(onReload).toHaveBeenCalledWith(newSettings);
  });

  it('coalesces rapid successive changes into a single reload', () => {
    settingsMock.getSettings.mockReturnValue({});
    const onReload = vi.fn();
    mod.watchConfig('/cfg/settings.yaml', onReload);

    const listener = listenerFor();
    listener({ mtimeMs: 2 }, { mtimeMs: 1 });
    vi.advanceTimersByTime(50);
    listener({ mtimeMs: 3 }, { mtimeMs: 2 });
    vi.advanceTimersByTime(50);
    expect(onReload).not.toHaveBeenCalled();

    vi.advanceTimersByTime(50);
    expect(onReload).toHaveBeenCalledTimes(1);
    expect(settingsMock.resetSettings).toHaveBeenCalledTimes(1);
  });

  it('keeps previous settings and does not call onReload when reload throws', () => {
    settingsMock.getSettings.mockImplementation(() => {
      throw new Error('invalid yaml');
    });
    const onReload = vi.fn();
    mod.watchConfig('/cfg/settings.yaml', onReload);

    listenerFor()({ mtimeMs: 2 }, { mtimeMs: 1 });
    vi.advanceTimersByTime(100);

    expect(onReload).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      '[ConfigWatcher] Failed to reload settings:',
      expect.objectContaining({ message: 'invalid yaml' }),
    );
    expect(console.error).toHaveBeenCalledWith('[ConfigWatcher] Keeping previous settings');
  });

  it('stops watching the previous path when called again', () => {
    mod.watchConfig('/cfg/a.yaml', vi.fn());
    mod.watchConfig('/cfg/b.yaml', vi.fn());
    expect(fsState.unwatchFile).toHaveBeenCalledWith('/cfg/a.yaml');
    expect(fsState.watchFile).toHaveBeenCalledTimes(2);
    expect(fsState.watchFile.mock.calls[1][0]).toBe('/cfg/b.yaml');
  });

  it('cleanup unwatches the file and cancels a pending reload', () => {
    const onReload = vi.fn();
    const stop = mod.watchConfig('/cfg/settings.yaml', onReload);

    listenerFor()({ mtimeMs: 2 }, { mtimeMs: 1 });
    stop();
    vi.advanceTimersByTime(500);

    expect(fsState.unwatchFile).toHaveBeenCalledWith('/cfg/settings.yaml');
    expect(onReload).not.toHaveBeenCalled();
    expect(settingsMock.resetSettings).not.toHaveBeenCalled();
  });

  it('cleanup is idempotent', () => {
    const stop = mod.watchConfig('/cfg/settings.yaml', vi.fn());
    stop();
    stop();
    expect(fsState.unwatchFile).toHaveBeenCalledTimes(1);
  });
});
