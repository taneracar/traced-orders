// Deterministic fault injection for the fake downstream services. A seeded
// RNG means a load run with the same seed produces the same failures, which
// is what makes the end-to-end assertions possible.

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface FaultConfig {
  /** Base latency range in ms. */
  baseMs?: [number, number];
  /** Probability of an extra slow delay. */
  slowRate?: number;
  slowMs?: number;
  /** Probability of answering 503. */
  errorRate?: number;
  seed?: number;
}

export interface Fault {
  delayMs: number;
  fail: boolean;
}

export function createFaults(cfg: FaultConfig = {}) {
  const rand = mulberry32(cfg.seed ?? 1);
  let config = { ...cfg };
  return {
    next(): Fault {
      const [lo, hi] = config.baseMs ?? [0, 0];
      const base = lo + rand() * (hi - lo);
      const slow = rand() < (config.slowRate ?? 0) ? (config.slowMs ?? 0) : 0;
      const fail = rand() < (config.errorRate ?? 0);
      return { delayMs: Math.round(base + slow), fail };
    },
    /** Change rates at runtime (the dev dashboard's "break payments" button). */
    set(update: Partial<FaultConfig>) {
      config = { ...config, ...update };
    },
    get config(): FaultConfig {
      return { ...config };
    },
  };
}

export type Faults = ReturnType<typeof createFaults>;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A fixed sequence of faults (then healthy), for tests that need exact behaviour. */
export function scriptedFaults(sequence: Partial<Fault>[]): Faults {
  const queue = [...sequence];
  return {
    next: () => ({ delayMs: 0, fail: false, ...queue.shift() }),
    set: () => {},
    get config(): FaultConfig {
      return {};
    },
  };
}
