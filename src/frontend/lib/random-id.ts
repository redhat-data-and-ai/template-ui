/**
 * Random base-36 suffix for client-side ids (e.g. message ids).
 *
 * Uses `crypto.getRandomValues`, which, unlike `crypto.randomUUID`, is also
 * available in non-secure contexts (UI served over plain HTTP).
 */
export function randomIdSuffix(): string {
  return Array.from(crypto.getRandomValues(new Uint32Array(2)), (n) => n.toString(36)).join('');
}
