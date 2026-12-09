import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = {
  search: vi.fn().mockResolvedValue({ searchEntries: [] }),
  bind: vi.fn().mockResolvedValue(undefined),
  unbind: vi.fn().mockResolvedValue(undefined),
  ctorOpts: [] as any[],
  connected: true,
};

const fsReadFileSync = vi.fn();

vi.mock('ldapts', () => ({
  Client: class MockClient {
    get isConnected() { return mocks.connected; }
    constructor(opts?: any) { mocks.ctorOpts.push(opts); }
    bind(...args: any[]) { return mocks.bind(...args); }
    search(...args: any[]) { return mocks.search(...args); }
    unbind(...args: any[]) { return mocks.unbind(...args); }
  },
}));

const redisMock = {
  enabled: false,
  get: vi.fn().mockResolvedValue(null),
  setex: vi.fn(),
};

vi.mock('./redis.js', () => ({
  getRedisClient: vi.fn().mockImplementation(() => {
    if (!redisMock.enabled) return null;
    return { get: redisMock.get, setex: redisMock.setex };
  }),
}));

vi.mock('node:fs', () => ({
  default: { readFileSync: (...args: any[]) => fsReadFileSync(...args) },
  readFileSync: (...args: any[]) => fsReadFileSync(...args),
}));

describe('ldap-client', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    mocks.search.mockReset().mockResolvedValue({ searchEntries: [] });
    mocks.bind.mockReset().mockResolvedValue(undefined);
    mocks.unbind.mockReset().mockResolvedValue(undefined);
    mocks.ctorOpts = [];
    mocks.connected = true;
    fsReadFileSync.mockReset();
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    redisMock.enabled = false;
    redisMock.get.mockReset().mockResolvedValue(null);
    redisMock.setex.mockReset();

    process.env.LDAP_URL = 'ldaps://ldap.example.com';
    process.env.LDAP_BASE_UID = 'svc-user';
    process.env.LDAP_PASSWORD = 'secret';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function freshModule() {
    return await import('./ldap-client');
  }

  describe('ROLE_HIERARCHY & PRIVILEGED_ROLES', () => {
    it('has correct priority values', async () => {
      const { ROLE_HIERARCHY, PRIVILEGED_ROLES } = await freshModule();
      expect(ROLE_HIERARCHY.owners).toBe(4);
      expect(ROLE_HIERARCHY.admins).toBe(3);
      expect(ROLE_HIERARCHY.builders).toBe(2);
      expect(ROLE_HIERARCHY.users).toBe(1);
      expect(PRIVILEGED_ROLES.has('owners')).toBe(true);
      expect(PRIVILEGED_ROLES.has('users')).toBe(false);
    });
  });

  describe('getBindDn', () => {
    it('uses LDAP_BIND_DN override when set', async () => {
      process.env.LDAP_BIND_DN = 'uid=svc,cn=users,cn=accounts,dc=ipa,dc=example,dc=com';
      mocks.search.mockResolvedValue({
        searchEntries: [{ memberUid: ['user1'] }],
      });
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'test-group');
      expect(mocks.bind).toHaveBeenCalledWith(
        'uid=svc,cn=users,cn=accounts,dc=ipa,dc=example,dc=com',
        'secret',
      );
      delete process.env.LDAP_BIND_DN;
    });

    it('derives bind DN from LDAP_BASE_UID when LDAP_BIND_DN is not set', async () => {
      delete process.env.LDAP_BIND_DN;
      mocks.search.mockResolvedValue({
        searchEntries: [{ memberUid: ['user1'] }],
      });
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'test-group');
      expect(mocks.bind).toHaveBeenCalledWith(
        'uid=svc-user,ou=users,dc=example,dc=com',
        'secret',
      );
    });
  });

  describe('getGroupSearchBase', () => {
    it('uses LDAP_GROUP_SEARCH_BASE override when set', async () => {
      process.env.LDAP_GROUP_SEARCH_BASE = 'cn=groups,cn=accounts,dc=ipa,dc=example,dc=com';
      mocks.search.mockResolvedValue({ searchEntries: [] });
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'test-group');
      expect(mocks.search).toHaveBeenCalledWith(
        'cn=groups,cn=accounts,dc=ipa,dc=example,dc=com',
        expect.objectContaining({ filter: '(cn=test-group)' }),
      );
      delete process.env.LDAP_GROUP_SEARCH_BASE;
    });

    it('defaults to derived group search base when override not set', async () => {
      delete process.env.LDAP_GROUP_SEARCH_BASE;
      mocks.search.mockResolvedValue({ searchEntries: [] });
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'test-group');
      expect(mocks.search).toHaveBeenCalledWith(
        'ou=adhoc,ou=managedGroups,dc=example,dc=com',
        expect.anything(),
      );
    });
  });

  describe('isUserInGroup', () => {
    it('returns false when LDAP_URL is not set', async () => {
      delete process.env.LDAP_URL;
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'my-group')).toBe(false);
    });

    it('returns true when user is found in group members (DN match)', async () => {
      mocks.search.mockResolvedValue({
        searchEntries: [{ member: ['uid=user1,ou=users,dc=example,dc=com'] }],
      });

      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'test-group')).toBe(true);
    });

    it('returns true when userId matches directly (memberUid)', async () => {
      mocks.search.mockResolvedValue({
        searchEntries: [{ memberUid: ['user1'] }],
      });

      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'test-group')).toBe(true);
    });

    it('returns false when user is not in group', async () => {
      mocks.search.mockResolvedValue({
        searchEntries: [{ member: ['uid=otheruser,ou=users,dc=example,dc=com'] }],
      });

      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'test-group')).toBe(false);
    });

    it('returns false when bind fails with transient error (retries twice)', async () => {
      mocks.bind.mockRejectedValue(new Error('connection refused'));

      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'test-group')).toBe(false);
      expect(mocks.bind).toHaveBeenCalledTimes(2);
    });

    it('returns false immediately on invalidCredentials without retrying', async () => {
      mocks.bind.mockRejectedValue(new Error('invalidCredentials'));

      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'test-group')).toBe(false);
      expect(mocks.bind).toHaveBeenCalledTimes(1);
    });

    it('returns false immediately on account locked without retrying', async () => {
      mocks.bind.mockRejectedValue(new Error('unwillingToPerform'));

      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'test-group')).toBe(false);
      expect(mocks.bind).toHaveBeenCalledTimes(1);
    });

    it('cooldown blocks subsequent bind attempts after auth error', async () => {
      mocks.bind.mockRejectedValue(new Error('invalidCredentials'));

      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'test-group');
      mocks.bind.mockReset();

      await isUserInGroup('user1', 'test-group');
      expect(mocks.bind).not.toHaveBeenCalled();
    });

    it('uses Redis cache when available', async () => {
      redisMock.enabled = true;
      redisMock.get.mockResolvedValue('1');

      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'cached-group')).toBe(true);
    });

    it('handles Buffer member values', async () => {
      mocks.search.mockResolvedValue({
        searchEntries: [{ member: [Buffer.from('uid=user1,ou=users,dc=example,dc=com')] }],
      });

      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'test-group')).toBe(true);
    });

    it('returns false when no search entries found', async () => {
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'test-group')).toBe(false);
    });

    it('returns true when user matches IPA full DN (cn=users,cn=accounts)', async () => {
      process.env.LDAP_BIND_DN = 'uid=svc,cn=users,cn=accounts,dc=ipa,dc=example,dc=com';
      mocks.search.mockResolvedValue({
        searchEntries: [{ member: ['uid=user1,cn=users,cn=accounts,dc=ipa,dc=example,dc=com'] }],
      });
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'test-group')).toBe(true);
      delete process.env.LDAP_BIND_DN;
    });

    it('member matching is case-insensitive', async () => {
      mocks.search.mockResolvedValue({
        searchEntries: [{ memberUid: ['USER1'] }],
      });
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'test-group')).toBe(true);
    });
  });

  describe('resolveUserRole', () => {
    it('returns "denied" when LDAP_URL is not set', async () => {
      delete process.env.LDAP_URL;
      const { resolveUserRole } = await freshModule();
      expect(await resolveUserRole('user1', [{ role: 'owners', group: 'test' }])).toBe('denied');
    });

    it('returns highest-priority matching role', async () => {
      mocks.search.mockResolvedValue({
        searchEntries: [{ memberUid: ['user1'] }],
      });

      const { resolveUserRole } = await freshModule();
      const role = await resolveUserRole('user1', [
        { role: 'builders', group: 'builders-group' },
        { role: 'admins', group: 'admins-group' },
      ]);
      expect(role).toBe('admins');
    });

    it('returns "denied" when user matches no groups', async () => {
      const { resolveUserRole } = await freshModule();
      expect(await resolveUserRole('user1', [{ role: 'owners', group: 'g' }])).toBe('denied');
    });
  });

  describe('closeLdapClient', () => {
    it('can be called safely', async () => {
      const { closeLdapClient } = await freshModule();
      await expect(closeLdapClient()).resolves.toBeUndefined();
      // No client was ever bound, so there is nothing to unbind
      expect(mocks.unbind).not.toHaveBeenCalled();
    });
  });
  describe('bind configuration', () => {
    it('uses a legacy full-DN LDAP_BASE_UID as the bind DN as-is', async () => {
      process.env.LDAP_BASE_UID = 'uid=legacy,ou=people,dc=example,dc=com';
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'g');
      expect(mocks.bind).toHaveBeenCalledWith('uid=legacy,ou=people,dc=example,dc=com', 'secret');
    });

    it('falls back to an empty password and default connect timeout', async () => {
      delete process.env.LDAP_PASSWORD;
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'g');
      expect(mocks.bind).toHaveBeenCalledWith(expect.any(String), '');
      expect(mocks.ctorOpts[0]).toMatchObject({
        url: 'ldaps://ldap.example.com',
        connectTimeout: 10_000,
        tlsOptions: {},
        autoRebind: true,
      });
    });

    it('honours LDAP_CONNECT_TIMEOUT', async () => {
      process.env.LDAP_CONNECT_TIMEOUT = '3';
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'g');
      expect(mocks.ctorOpts[0].connectTimeout).toBe(3_000);
    });

    it('refuses to bind over cleartext ldap://', async () => {
      process.env.LDAP_URL = 'ldap://ldap.example.com';
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'g')).toBe(false);
      expect(mocks.bind).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('must use ldaps://'));
    });

    it('loads LDAP_CA_CERT into the TLS options', async () => {
      process.env.LDAP_CA_CERT = '/etc/certs/ca.pem';
      const ca = Buffer.from('CERT');
      fsReadFileSync.mockReturnValue(ca);
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'g');
      expect(fsReadFileSync).toHaveBeenCalledWith('/etc/certs/ca.pem');
      expect(mocks.ctorOpts[0].tlsOptions).toEqual({ ca });
    });

    it('aborts the bind when LDAP_CA_CERT cannot be read', async () => {
      process.env.LDAP_CA_CERT = '/missing/ca.pem';
      fsReadFileSync.mockImplementation(() => { throw new Error('ENOENT'); });
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'g')).toBe(false);
      expect(mocks.bind).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to read LDAP_CA_CERT'),
        'ENOENT',
      );
    });

    it('uses an empty base DN when LDAP_URL cannot be parsed', async () => {
      process.env.LDAP_URL = 'ldaps://[bad';
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'g');
      expect(mocks.bind).toHaveBeenCalledWith('uid=svc-user,ou=users,', 'secret');
      expect(mocks.search).toHaveBeenCalledWith('ou=adhoc,ou=managedGroups,', expect.anything());
    });

    it('treats LDAP status 49 as invalid credentials and 53 as account locked (no retry)', async () => {
      mocks.bind.mockRejectedValue(Object.assign(new Error('bind failed'), { status: 49 }));
      let mod = await freshModule();
      expect(await mod.isUserInGroup('user1', 'g')).toBe(false);
      expect(mocks.bind).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Bind failed'), 'invalid credentials', 30);

      vi.resetModules();
      mocks.bind.mockReset().mockRejectedValue(Object.assign(new Error('bind failed'), { status: 53 }));
      mod = await freshModule();
      expect(await mod.isUserInGroup('user1', 'g')).toBe(false);
      expect(mocks.bind).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Bind failed'), 'account locked', 60);
    });

    it('recovers on the second attempt after a transient bind error, even if unbind throws', async () => {
      mocks.bind.mockRejectedValueOnce({}).mockResolvedValueOnce(undefined);
      mocks.unbind.mockRejectedValue(new Error('already closed'));
      mocks.search.mockResolvedValue({ searchEntries: [{ memberUid: ['user1'] }] });
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'g')).toBe(true);
      expect(mocks.bind).toHaveBeenCalledTimes(2);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('retrying immediately'));
    });

    it('retries the bind once the cooldown has elapsed', async () => {
      vi.useFakeTimers();
      mocks.bind.mockRejectedValueOnce(new Error('invalidCredentials'));
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'g')).toBe(false);
      vi.advanceTimersByTime(30_001);
      mocks.search.mockResolvedValue({ searchEntries: [{ memberUid: ['user1'] }] });
      expect(await isUserInGroup('user1', 'g')).toBe(true);
      expect(mocks.bind).toHaveBeenCalledTimes(2);
    });
  });

  describe('connection reuse', () => {
    it('reuses a connected client across lookups', async () => {
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'g1');
      await isUserInGroup('user1', 'g2');
      expect(mocks.bind).toHaveBeenCalledTimes(1);
      expect(mocks.search).toHaveBeenCalledTimes(2);
    });

    it('rebinds when the cached client has disconnected', async () => {
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'g1');
      mocks.connected = false;
      await isUserInGroup('user1', 'g2');
      expect(mocks.bind).toHaveBeenCalledTimes(2);
    });

    it('shares one in-flight bind between concurrent lookups', async () => {
      let release!: () => void;
      mocks.bind.mockImplementation(() => new Promise<void>((r) => { release = r; }));
      const { isUserInGroup } = await freshModule();
      const a = isUserInGroup('user1', 'g1');
      const b = isUserInGroup('user1', 'g2');
      await vi.waitFor(() => expect(mocks.bind).toHaveBeenCalled());
      release();
      await Promise.all([a, b]);
      expect(mocks.bind).toHaveBeenCalledTimes(1);
      expect(mocks.search).toHaveBeenCalledTimes(2);
    });
  });

  describe('search behaviour', () => {
    it('escapes LDAP filter metacharacters in the group name', async () => {
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'a*(b)\\c');
      expect(mocks.search).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ filter: '(cn=a\\2a\\28b\\29\\5cc)' }),
      );
    });

    it('uses LDAP_MEMBER_ATTRS and LDAP_USER_ATTR for matching', async () => {
      process.env.LDAP_MEMBER_ATTRS = 'owner, manager';
      process.env.LDAP_USER_ATTR = 'cn';
      mocks.search.mockResolvedValue({ searchEntries: [{ manager: 'cn=user1,ou=x,dc=example,dc=com' }] });
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'g')).toBe(true);
      expect(mocks.search).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ attributes: ['owner', 'manager'] }),
      );
    });

    it('stringifies non-string, non-Buffer member values', async () => {
      mocks.search.mockResolvedValue({ searchEntries: [{ memberUid: [12345] }] });
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('12345', 'g')).toBe(true);
    });

    it('retries a failed search with a fresh connection', async () => {
      mocks.search
        .mockRejectedValueOnce(new Error('socket hang up'))
        .mockResolvedValueOnce({ searchEntries: [{ memberUid: ['user1'] }] });
      mocks.unbind.mockRejectedValue(new Error('gone'));
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'g')).toBe(true);
      expect(mocks.bind).toHaveBeenCalledTimes(2);
      expect(mocks.unbind).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledWith('[LDAP] Retrying with fresh connection');
    });

    it('returns false when the search fails twice', async () => {
      mocks.search.mockRejectedValue(new Error('timeout'));
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'g')).toBe(false);
      expect(mocks.search).toHaveBeenCalledTimes(2);
      expect(console.error).toHaveBeenCalledWith('[LDAP] Search failed for group g:', 'timeout');
    });
  });

  describe('caching', () => {
    it('serves repeat lookups from the in-memory cache', async () => {
      mocks.search.mockResolvedValue({ searchEntries: [{ memberUid: ['user1'] }] });
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'g')).toBe(true);
      expect(await isUserInGroup('user1', 'g')).toBe(true);
      expect(mocks.search).toHaveBeenCalledTimes(1);
    });

    it('expires in-memory cache entries after LDAP_CACHE_TTL_SECONDS', async () => {
      vi.useFakeTimers();
      process.env.LDAP_CACHE_TTL_SECONDS = '1';
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'g');
      vi.advanceTimersByTime(1_001);
      await isUserInGroup('user1', 'g');
      expect(mocks.search).toHaveBeenCalledTimes(2);
    });

    it('reads a cached "0" from Redis as not-a-member', async () => {
      redisMock.enabled = true;
      redisMock.get.mockResolvedValue('0');
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'g')).toBe(false);
      expect(mocks.search).not.toHaveBeenCalled();
    });

    it('writes results to Redis with the configured TTL', async () => {
      redisMock.enabled = true;
      process.env.LDAP_CACHE_TTL_SECONDS = '60';
      mocks.search.mockResolvedValueOnce({ searchEntries: [{ memberUid: ['user1'] }] });
      const { isUserInGroup } = await freshModule();
      await isUserInGroup('user1', 'yes');
      await isUserInGroup('user1', 'no');
      expect(redisMock.setex).toHaveBeenCalledWith('ldap:membership:user1:yes', 60, '1');
      expect(redisMock.setex).toHaveBeenCalledWith('ldap:membership:user1:no', 60, '0');
    });

    it('falls back to LDAP and memory when Redis errors', async () => {
      redisMock.enabled = true;
      redisMock.get.mockRejectedValue(new Error('redis down'));
      redisMock.setex.mockRejectedValue(new Error('redis down'));
      mocks.search.mockResolvedValue({ searchEntries: [{ memberUid: ['user1'] }] });
      const { isUserInGroup } = await freshModule();
      expect(await isUserInGroup('user1', 'g')).toBe(true);
      expect(await isUserInGroup('user1', 'g')).toBe(true);
      expect(mocks.search).toHaveBeenCalledTimes(1);
    });
  });

  describe('resolveUserRole priorities', () => {
    it('ignores unknown roles and keeps the higher role when a lower one matches later', async () => {
      mocks.search.mockResolvedValue({ searchEntries: [{ memberUid: ['user1'] }] });
      const { resolveUserRole } = await freshModule();
      const role = await resolveUserRole('user1', [
        { role: 'mystery' as any, group: 'm' },
        { role: 'owners', group: 'o' },
        { role: 'users', group: 'u' },
      ]);
      expect(role).toBe('owners');
    });

    it('returns "denied" when only unknown roles match', async () => {
      mocks.search.mockResolvedValue({ searchEntries: [{ memberUid: ['user1'] }] });
      const { resolveUserRole } = await freshModule();
      expect(await resolveUserRole('user1', [{ role: 'mystery' as any, group: 'm' }])).toBe('denied');
    });
  });

  describe('closeLdapClient with a bound client', () => {
    it('unbinds, clears the memory cache and forces a fresh bind next time', async () => {
      mocks.search.mockResolvedValue({ searchEntries: [{ memberUid: ['user1'] }] });
      const { isUserInGroup, closeLdapClient } = await freshModule();
      await isUserInGroup('user1', 'g');
      mocks.unbind.mockRejectedValueOnce(new Error('already closed'));
      await expect(closeLdapClient()).resolves.toBeUndefined();
      expect(mocks.unbind).toHaveBeenCalledTimes(1);

      await isUserInGroup('user1', 'g');
      expect(mocks.search).toHaveBeenCalledTimes(2);
      expect(mocks.bind).toHaveBeenCalledTimes(2);
    });
  });
});
