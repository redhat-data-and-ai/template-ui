import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomIdSuffix } from './random-id';

describe('randomIdSuffix', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('returns a non-empty base-36 string that differs between calls', () => {
    const a = randomIdSuffix();
    const b = randomIdSuffix();
    expect(a).toMatch(/^[0-9a-z]+$/);
    expect(a).not.toBe(b);
  });

  it('does not need crypto.randomUUID (non-secure contexts)', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: <T extends ArrayBufferView>(arr: T) => {
        (arr as unknown as Uint32Array).set([35, 36]);
        return arr;
      },
    });
    expect(randomIdSuffix()).toBe('z10');
  });
});
