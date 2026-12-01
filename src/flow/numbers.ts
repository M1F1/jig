// Pure statistics the reports share: means, quantiles and 95% intervals.

const Z = 1.959964; // 95%

export type Interval = [low: number, high: number];

export const total = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export const mean = (xs: number[]) => (xs.length ? total(xs) / xs.length : undefined);

/** Pure: the q-quantile (0..1), interpolated between the two nearest values; undefined without values. */
export function quantile(xs: number[], q: number): number | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const at = (s.length - 1) * q;
  const low = Math.floor(at);
  const high = Math.ceil(at);
  return s[low] + (s[high] - s[low]) * (at - low);
}

export const median = (xs: number[]) => quantile(xs, 0.5);

/** Pure: the 95% Wilson score interval of a pass rate; [0, 1] without runs. */
export function wilson(passes: number, n: number): Interval {
  if (n === 0) return [0, 1];
  const p = passes / n;
  const d = 1 + (Z * Z) / n;
  const center = (p + (Z * Z) / (2 * n)) / d;
  const half = (Z / d) * Math.sqrt((p * (1 - p)) / n + (Z * Z) / (4 * n * n));
  // clamped to the observed rate too: rounding must not push 0 or 1 outside
  return [Math.max(0, Math.min(p, center - half)), Math.min(1, Math.max(p, center + half))];
}

/** Pure: a seeded generator of numbers in [0, 1) (mulberry32). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0; // the generator's state, local to this closure
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    const t = Math.imul(a ^ (a >>> 15), a | 1);
    const u = t ^ (t + Math.imul(t ^ (t >>> 7), t | 61));
    return ((u ^ (u >>> 14)) >>> 0) / 4294967296;
  };
}

export const RESAMPLES = 2000;

/** Pure: the 95% percentile bootstrap interval of the mean; the same values and seed give the same interval. */
export function bootstrap(xs: number[], seed: number, resamples = RESAMPLES): Interval | undefined {
  const m = mean(xs);
  if (m === undefined) return undefined;
  const random = seeded(seed);
  const means = Array.from({ length: resamples }, () => total(xs.map(() => xs[Math.floor(random() * xs.length)])) / xs.length);
  // widened to the observed mean: rounding, or a very skewed sample, must not leave it outside
  return [Math.min(m, quantile(means, 0.025)!), Math.max(m, quantile(means, 0.975)!)];
}

export const overlap = (a: Interval, b: Interval) => a[0] <= b[1] && b[0] <= a[1];

/** Pure: `{key: value}`, or nothing when the value is unknown. */
export const optional = <K extends string>(key: K, v: number | undefined) => (v === undefined ? {} : ({ [key]: v } as Record<K, number>));
