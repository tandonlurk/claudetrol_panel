import { describe, expect, it } from 'vitest';
import { sanitizeDecor, sanitizeDecorMap, sanitizeSymbol } from '../src/lib/decor';

describe('sanitizeSymbol', () => {
  it('trims', () => expect(sanitizeSymbol('  ★ ')).toBe('★'));
  it('drops control characters', () => {
    expect(sanitizeSymbol('a\u0000b\u0007\n')).toBe('ab');
    expect(sanitizeSymbol('\u2028x')).toBe('x');
  });
  it('keeps a ZWJ emoji sequence as one grapheme', () => {
    const family = '👨‍👩‍👧‍👦';
    expect(sanitizeSymbol(family)).toBe(family);
    expect(sanitizeSymbol(family + family)).toBe(family); // 22 units: the cap drops the whole second grapheme
    const couple = '👩‍💻';
    expect(sanitizeSymbol(couple + 'ab')).toBe(couple + 'ab');
    expect(sanitizeSymbol(couple + 'abc')).toBe(couple + 'ab');
  });
  it('keeps at most three graphemes', () => {
    expect(sanitizeSymbol('abcdef')).toBe('abc');
    expect(sanitizeSymbol('🔥🚀🧪🐛')).toBe('🔥🚀🧪');
  });
  it('keeps variation selectors', () => expect(sanitizeSymbol('✳️')).toBe('✳️'));
  it('caps UTF-16 units at 16', () => {
    const a = '👨‍👩‍👧'; // 8 units
    expect(sanitizeSymbol(a + a)).toBe(a + a);
    expect(sanitizeSymbol(a + a + a)).toBe(a + a);
  });
  it('is empty for non-strings', () => {
    expect(sanitizeSymbol(5)).toBe('');
    expect(sanitizeSymbol(undefined)).toBe('');
  });
});

describe('sanitizeDecorMap', () => {
  it('keeps valid entries', () => {
    expect(sanitizeDecorMap({ '0:1.3': { symbol: '★', border: 'dashed' }, '0:1.4': { border: 'double' } })).toEqual({
      '0:1.3': { symbol: '★', border: 'dashed' },
      '0:1.4': { border: 'double' },
    });
  });
  it('rejects junk', () => {
    for (const bad of [null, undefined, 5, 'x', [], [1, 2]]) expect(sanitizeDecorMap(bad)).toEqual({});
    expect(
      sanitizeDecorMap({
        a: null,
        b: 'x',
        c: [],
        d: {},
        e: { symbol: 5, border: 'wavy' },
        f: { symbol: '   ', border: 'groove' },
        ['k'.repeat(65)]: { symbol: 'x' },
        g: { symbol: 'ok', border: 'wavy', extra: 1 },
      }),
    ).toEqual({ g: { symbol: 'ok' } });
  });
  it('does not accept __proto__', () => {
    const map = sanitizeDecorMap(JSON.parse('{"__proto__":{"symbol":"x"},"a":{"symbol":"y"}}'));
    expect(Object.keys(map)).toEqual(['a']);
    expect(({} as Record<string, unknown>).symbol).toBeUndefined();
  });
  it('caps the number of entries', () => {
    const big = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`0:1.${i}`, { symbol: 'x' }]));
    expect(Object.keys(sanitizeDecorMap(big))).toHaveLength(200);
  });
});

describe('sanitizeDecor', () => {
  it('is undefined when nothing is left', () => {
    expect(sanitizeDecor({ symbol: '', border: 'solid2' })).toBeUndefined();
    expect(sanitizeDecor({ border: 'solid' })).toEqual({ border: 'solid' });
  });
});
