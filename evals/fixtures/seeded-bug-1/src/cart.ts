import { lineTotal, round2 } from "./price.ts";

export interface Item { sku: string; qty: number; unitPrice: number }

export function cartTotal(items: Item[]): number {
  return round2(items.reduce((sum, i) => sum + lineTotal(i.qty, i.unitPrice), 0));
}

export function describe(items: Item[]): string {
  return items.map((i) => `${i.qty} x ${i.sku}`).join(", ");
}
