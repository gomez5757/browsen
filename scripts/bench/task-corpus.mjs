import { isDeepStrictEqual } from 'node:util';

export const pageCounts = [1, 2, 4, 10];
const scenarios = ['compare', 'fields', 'table', 'spa', 'diff', 'missing-base'];

function task(kind, pages, variant = 0) {
  const id = [kind, pages, variant].join('-');
  const items = Array.from({ length: pages }, (_, index) => {
    const n = variant * 10 + index + 1;
    const title = 'Product ' + n;
    const price = 100 + n;
    const stock = n % 3;
    const expected = {
      simple: { title },
      compare: { title, price },
      fields: { title, price, stock },
      table: { rows: [['price', price], ['stock', stock]] },
      spa: { title, stock },
      diff: { title, price },
      'missing-base': { title, price },
    }[kind];
    return { key: id + '-' + n, n, expected };
  });
  return { id, kind, pages, items };
}

export const corpus = [
  ...Array.from({ length: 6 }, (_, i) => task('simple', 1, i)),
  ...pageCounts.flatMap(pages => scenarios.map(kind => task(kind, pages))),
];

export function fieldsEqual(left, right) {
  return isDeepStrictEqual(left, right);
}

export function matchesExpected(task, results) {
  return fieldsEqual(Object.fromEntries(task.items.map(({ key, expected }) => [key, expected])), results);
}
