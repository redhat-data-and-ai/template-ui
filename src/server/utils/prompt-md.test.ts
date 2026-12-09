import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type WatchListener = (eventType: string) => void;

class FakeWatcher extends EventEmitter {
  close = vi.fn();
}

// vi.mock('node:fs') is not applied to node builtins imported by server source
// files under this repo's jsdom environment, so patch the real builtin and
// propagate the change to ESM named imports with syncBuiltinESMExports().
const realFs = createRequire(import.meta.url)('node:fs') as typeof import('node:fs');
const originalWatch = realFs.watch;

const watchState = {
  listeners: [] as WatchListener[],
  watchers: [] as FakeWatcher[],
  throwOnWatch: false,
  watchedPaths: [] as string[],
};

function installFakeWatch() {
  (realFs as any).watch = (path: string, listener: WatchListener) => {
    if (watchState.throwOnWatch) throw new Error('ENOENT');
    watchState.watchedPaths.push(path);
    watchState.listeners.push(listener);
    const w = new FakeWatcher();
    watchState.watchers.push(w);
    return w;
  };
  syncBuiltinESMExports();
}

function restoreWatch() {
  (realFs as any).watch = originalWatch;
  syncBuiltinESMExports();
}

type PromptMdModule = typeof import('./prompt-md.js');

describe('prompt-md', () => {
  let dir: string;
  let promptPath: string;
  let mod: PromptMdModule;
  const originalConfigPath = process.env.UI_CONFIG_PATH;

  async function loadModule(): Promise<PromptMdModule> {
    vi.resetModules();
    return await import('./prompt-md.js');
  }

  function writePrompt(content: string) {
    writeFileSync(promptPath, content, 'utf-8');
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'prompt-md-test-'));
    promptPath = join(dir, 'PROMPT.md');
    process.env.UI_CONFIG_PATH = join(dir, 'settings.yaml');
    watchState.listeners = [];
    watchState.watchers = [];
    watchState.watchedPaths = [];
    watchState.throwOnWatch = false;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'debug').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    installFakeWatch();
    mod = await loadModule();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreWatch();
    rmSync(dir, { recursive: true, force: true });
    if (originalConfigPath === undefined) delete process.env.UI_CONFIG_PATH;
    else process.env.UI_CONFIG_PATH = originalConfigPath;
  });

  describe('loadPromptMdConfig', () => {
    it('returns no restrictions when PROMPT.md does not exist', () => {
      expect(mod.loadPromptMdConfig()).toEqual({ groups: null, accessibility: 'private' });
      expect(console.debug).toHaveBeenCalledWith(expect.stringContaining('Could not read'));
    });

    it('returns defaults when the file has no front matter', () => {
      writePrompt('# Just a prompt\n\nNo front matter here.');
      expect(mod.loadPromptMdConfig()).toEqual({ groups: null, accessibility: 'private' });
    });

    it('returns defaults when the front matter block is empty', () => {
      writePrompt('---\n\n---\nbody');
      expect(mod.loadPromptMdConfig()).toEqual({ groups: null, accessibility: 'private' });
    });

    it('returns defaults when the front matter is a scalar rather than a mapping', () => {
      writePrompt('---\njust a string\n---\nbody');
      expect(mod.loadPromptMdConfig()).toEqual({ groups: null, accessibility: 'private' });
    });

    it('returns defaults and warns when the YAML is invalid', () => {
      writePrompt('---\nname: [unclosed\n---\nbody');
      expect(mod.loadPromptMdConfig()).toEqual({ groups: null, accessibility: 'private' });
      expect(console.warn).toHaveBeenCalledWith('[PromptMd] Failed to parse YAML front matter');
    });

    it('parses name and public accessibility without groups', () => {
      writePrompt('---\nname: My Agent\naccessibility: public\n---\nbody');
      expect(mod.loadPromptMdConfig()).toEqual({ name: 'My Agent', groups: null, accessibility: 'public' });
    });

    it('treats unknown accessibility values as private and non-string names as undefined', () => {
      writePrompt('---\nname: 123\naccessibility: everyone\ngroups: []\n---\n');
      expect(mod.loadPromptMdConfig()).toEqual({ name: undefined, groups: null, accessibility: 'private' });
    });

    it('parses valid group mappings, lowercasing roles and skipping malformed entries', () => {
      writePrompt(
        [
          '---',
          'name: Agent',
          'groups:',
          '  - role: Admin',
          '    group: cn=admins',
          '  - role: user',
          '    group: cn=users',
          '  - role: missing-group',
          '  - group: missing-role',
          '  - role: 5',
          '    group: cn=numeric-role',
          '  - just-a-string',
          '  - null',
          '---',
          'body',
        ].join('\n'),
      );

      expect(mod.loadPromptMdConfig()).toEqual({
        name: 'Agent',
        accessibility: 'private',
        groups: [
          { role: 'admin', group: 'cn=admins' },
          { role: 'user', group: 'cn=users' },
        ],
      });
    });

    it('returns groups=null when every group entry is malformed', () => {
      writePrompt('---\ngroups:\n  - role: admin\n  - foo\n---\n');
      expect(mod.loadPromptMdConfig().groups).toBeNull();
    });

    it('supports CRLF line endings', () => {
      writePrompt('---\r\naccessibility: public\r\n---\r\nbody');
      expect(mod.loadPromptMdConfig().accessibility).toBe('public');
    });

    it('caches the result until resetPromptMdConfig is called', () => {
      writePrompt('---\nname: First\n---\n');
      const first = mod.loadPromptMdConfig();
      expect(first.name).toBe('First');

      writePrompt('---\nname: Second\n---\n');
      expect(mod.loadPromptMdConfig()).toBe(first);

      mod.resetPromptMdConfig();
      expect(mod.loadPromptMdConfig().name).toBe('Second');
    });

    it('reads PROMPT.md next to the default config dir when UI_CONFIG_PATH is unset', async () => {
      delete process.env.UI_CONFIG_PATH;
      const fresh = await loadModule();
      const stop = fresh.startPromptMdWatcher();
      expect(watchState.watchedPaths[0]).toMatch(/config[\\/]ui[\\/]PROMPT\.md$/);
      stop();
    });
  });

  describe('startPromptMdWatcher', () => {
    it('watches PROMPT.md in the config directory', () => {
      const stop = mod.startPromptMdWatcher();
      expect(watchState.watchedPaths).toEqual([promptPath]);
      stop();
      expect(watchState.watchers[0].close).toHaveBeenCalledTimes(1);
    });

    it('reloads the cached config (debounced) when the file changes', () => {
      vi.useFakeTimers();
      writePrompt('---\nname: Before\n---\n');
      expect(mod.loadPromptMdConfig().name).toBe('Before');

      const stop = mod.startPromptMdWatcher();
      writePrompt('---\nname: After\n---\n');

      watchState.listeners[0]('change');
      vi.advanceTimersByTime(50);
      watchState.listeners[0]('change');
      vi.advanceTimersByTime(99);
      expect(mod.loadPromptMdConfig().name).toBe('Before');

      vi.advanceTimersByTime(1);
      expect(mod.loadPromptMdConfig().name).toBe('After');
      expect(console.log).toHaveBeenCalledTimes(1);
      expect(console.log).toHaveBeenCalledWith('[PromptMd] File changed, reloading config');
      stop();
    });

    it('re-registers the watcher on rename (atomic save) and closes the old one', () => {
      vi.useFakeTimers();
      const stop = mod.startPromptMdWatcher();
      const [firstWatcher] = watchState.watchers;

      watchState.listeners[0]('rename');

      expect(watchState.watchers).toHaveLength(2);
      expect(firstWatcher.close).toHaveBeenCalledTimes(1);

      stop();
      expect(watchState.watchers[1].close).toHaveBeenCalledTimes(1);
    });

    it('closes the watcher on error, and a second error is a no-op', () => {
      const stop = mod.startPromptMdWatcher();
      const [w] = watchState.watchers;

      w.emit('error', new Error('EPERM'));
      expect(w.close).toHaveBeenCalledTimes(1);

      w.emit('error', new Error('EPERM'));
      expect(w.close).toHaveBeenCalledTimes(1);

      stop();
      expect(w.close).toHaveBeenCalledTimes(1);
    });

    it('tolerates watch() throwing when the file does not exist', () => {
      watchState.throwOnWatch = true;
      const stop = mod.startPromptMdWatcher();
      expect(watchState.watchers).toHaveLength(0);
      expect(() => stop()).not.toThrow();
    });

    it('cleanup cancels a pending reload and stops re-registering', () => {
      vi.useFakeTimers();
      writePrompt('---\nname: Before\n---\n');
      expect(mod.loadPromptMdConfig().name).toBe('Before');

      const stop = mod.startPromptMdWatcher();
      const listener = watchState.listeners[0];
      writePrompt('---\nname: After\n---\n');
      listener('change');
      stop();

      vi.advanceTimersByTime(500);
      expect(mod.loadPromptMdConfig().name).toBe('Before');

      listener('rename');
      expect(watchState.watchers).toHaveLength(1);
    });
  });
});
