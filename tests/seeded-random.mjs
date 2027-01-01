// A small seeded random source for the property tests. No property library: the tool has no
// dependencies, and these tests need generated inputs and a replayable seed, not shrinking. A
// failing case prints its seed, so `PROPERTY_SEED=<seed> node --test <file>` replays it.

export const PROPERTY_SEED = Number(process.env.PROPERTY_SEED ?? 20261205);

// mulberry32: fast, 32-bit state, good enough to spread test inputs.
export function seededRandom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const int = (min, max) => min + Math.floor(next() * (max - min + 1));
  const pick = (items) => items[int(0, items.length - 1)];
  const chance = (probability) => next() < probability;
  return { next, int, pick, chance };
}
