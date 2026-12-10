export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function percentOff(amount: number, pct: number): number {
  return round2(amount * (pct / 100));
}
