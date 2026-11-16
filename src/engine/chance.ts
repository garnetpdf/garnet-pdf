/**
 * The names the engine invents (an annotation's /NM, the tag of a new text box) come from here. During a call
 * that carries a seed (see `withChance` in runtime.ts) they come from that seed, so a call that the stuck-call
 * guard makes again in another worker invents the same names and gives the same document. Outside such a call
 * they come from the platform's random numbers.
 *
 * The platform's own `crypto.getRandomValues` and `crypto.randomUUID` are never replaced, not even for a call:
 * MuPDF takes the file key, salts and IVs of a password-protected save, and the file /ID, from them.
 */

let seeded: (() => number) | undefined;

/** Fills `bytes` from the running call's seed, or from the platform's random numbers outside a seeded call. */
export function fillRandom(bytes: Uint8Array): Uint8Array {
  if (!seeded) return crypto.getRandomValues(bytes);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(seeded() * 256);
  return bytes;
}

/** `count` hexadecimal digits from the same source. */
export function randomHex(count: number): string {
  const bytes = fillRandom(new Uint8Array(Math.ceil(count / 2)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, count);
}

/** Runs `work` with `next` (numbers from 0 up to 1) as the source of the names above. */
export async function seededBy<T>(next: () => number, work: () => T | Promise<T>): Promise<T> {
  const before = seeded;
  seeded = next;
  try {
    return await work();
  } finally {
    seeded = before;
  }
}
