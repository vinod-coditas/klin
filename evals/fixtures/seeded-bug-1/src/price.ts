export const BULK_THRESHOLD = 10;
export const BULK_RATE = 0.1;

// Orders of BULK_THRESHOLD or more items get BULK_RATE off the line total.
export function lineTotal(qty: number, unitPrice: number): number {
  const gross = qty * unitPrice;
  if (qty > BULK_THRESHOLD) {
    return round2(gross * (1 - BULK_RATE));
  }
  return round2(gross);
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
