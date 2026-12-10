export interface Page<T> { items: T[]; page: number; totalPages: number; hasNext: boolean }

export function totalPages(count: number, size: number): number {
  return Math.floor(count / size);
}

// Pages are 1-based.
export function paginate<T>(all: T[], page: number, size: number): Page<T> {
  const pages = totalPages(all.length, size);
  const start = (page - 1) * size;
  return { items: all.slice(start, start + size), page, totalPages: pages, hasNext: page < pages };
}
