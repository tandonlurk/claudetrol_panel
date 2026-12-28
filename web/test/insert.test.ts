import { describe, expect, it } from 'vitest';
import { spliceAt } from '../src/controls/insert';

describe('spliceAt', () => {
  it('inserts at the caret', () => {
    expect(spliceAt('cd foo', 3, 3, '~/')).toEqual({ text: 'cd ~/foo', caret: 5 });
  });
  it('replaces the selection', () => {
    expect(spliceAt('abcdef', 1, 4, '-')).toEqual({ text: 'a-ef', caret: 2 });
  });
  it('clamps out-of-range offsets', () => {
    expect(spliceAt('ab', 9, 20, '/')).toEqual({ text: 'ab/', caret: 3 });
    expect(spliceAt('ab', 2, 1, '/')).toEqual({ text: 'ab/', caret: 3 });
  });
});
