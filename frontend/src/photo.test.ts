import { describe, expect, it } from 'vitest';
import { addPages, movePage } from './photo';

const page = (id: string) => ({ id });

describe('page list', () => {
  it('adds pages up to the limit and reports the rest', () => {
    expect(addPages([page('a')], [page('b'), page('c')], 2)).toEqual({ pages: [page('a'), page('b')], skipped: 1 });
    expect(addPages([page('a'), page('b')], [page('c')], 2)).toEqual({ pages: [page('a'), page('b')], skipped: 1 });
  });

  it('moves a page one place and stops at the ends', () => {
    const pages = [page('a'), page('b'), page('c')];
    expect(movePage(pages, 'b', -1).map((p) => p.id)).toEqual(['b', 'a', 'c']);
    expect(movePage(pages, 'b', 1).map((p) => p.id)).toEqual(['a', 'c', 'b']);
    expect(movePage(pages, 'a', -1)).toBe(pages);
    expect(movePage(pages, 'c', 1)).toBe(pages);
    expect(movePage(pages, 'x', 1)).toBe(pages);
  });
});
