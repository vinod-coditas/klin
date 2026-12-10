import { paginate } from "./paginate.ts";

export function titlesOnPage(titles: string[], page: number): string[] {
  return paginate(titles, page, 5).items.map((t) => t.toUpperCase());
}
