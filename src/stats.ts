// Summary statistics. Percentiles use the nearest-rank method: p90 of n sorted values is value number ceil(0.9 n).

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)];
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export interface Dist {
  n: number;
  median: number | null;
  p90: number | null;
  min: number | null;
  max: number | null;
}

export function dist(values: number[]): Dist {
  const r = (x: number | null) => (x == null ? null : Math.round(x));
  return {
    n: values.length,
    median: r(median(values)),
    p90: r(percentile(values, 90)),
    min: r(values.length ? Math.min(...values) : null),
    max: r(values.length ? Math.max(...values) : null),
  };
}
