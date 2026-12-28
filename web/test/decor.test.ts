import { describe, expect, it } from 'vitest';
import { adoptDecor, decorFor, sanitizeDecor, sanitizeDecorMap, sanitizeSymbol } from '../src/lib/decor';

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
  it('drops bidi controls (F38)', () => {
    expect(sanitizeSymbol('\u202Ea\u200Eb\u2066\u061C')).toBe('ab');
    expect(sanitizeSymbol('\u202E\u2069')).toBe('');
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
        ['k'.repeat(101)]: { symbol: 'x' },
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

describe('decor follows the pane, not just the target (F35)', () => {
  const stored = () => sanitizeDecorMap({ '0:1.3': { symbol: '★', pane: '%5' } });

  it('shows on the pane it was given to', () => {
    expect(decorFor(stored(), { id: '%5', target: '0:1.3' })).toEqual({ symbol: '★', pane: '%5' });
  });

  it('does not show on another pane that takes the target', () => {
    expect(decorFor(stored(), { id: '%6', target: '0:1.3' })).toBeUndefined();
  });

  it('does not show on the same pane at a new target, and comes back with it', () => {
    expect(decorFor(stored(), { id: '%5', target: '0:1.2' })).toBeUndefined();
    expect(decorFor(stored(), { id: '%5', target: '0:1.3' })?.symbol).toBe('★');
  });

  it('ignores targets that name Object properties', () => {
    expect(decorFor({}, { id: '%1', target: 'constructor' })).toBeUndefined();
    expect(adoptDecor({}, [{ id: '%1', target: 'constructor' }])).toEqual({});
  });

  it('keeps only a well-formed pane id, and only beside something to show', () => {
    expect(sanitizeDecor({ symbol: 'x', pane: '%12' })).toEqual({ symbol: 'x', pane: '%12' });
    for (const pane of [5, '12', '%x', '%1; ', null]) expect(sanitizeDecor({ symbol: 'x', pane })).toEqual({ symbol: 'x' });
    expect(sanitizeDecor({ pane: '%12' })).toBeUndefined();
  });

  it('binds an entry stored without a pane id to the pane at its target, once', () => {
    const old = sanitizeDecorMap({ '0:1.3': { symbol: '★' }, '9:0.0': { border: 'dashed' } });
    expect(decorFor(old, { id: '%5', target: '0:1.3' })).toBeUndefined();
    const bound = adoptDecor(old, [{ id: '%5', target: '0:1.3' }]);
    expect(bound).toEqual({ '0:1.3': { symbol: '★', pane: '%5' }, '9:0.0': { border: 'dashed' } });
    expect(old['0:1.3']).toEqual({ symbol: '★' });
    // Another pane takes the target later: nothing is rebound.
    expect(adoptDecor(bound, [{ id: '%6', target: '0:1.3' }])).toBe(bound);
    // The entry whose target had no pane waits for one.
    expect(adoptDecor(bound, [{ id: '%7', target: '9:0.0' }])['9:0.0']).toEqual({ border: 'dashed', pane: '%7' });
  });

  it('returns the same map when there is nothing to bind', () => {
    const map = stored();
    expect(adoptDecor(map, [])).toBe(map);
    expect(adoptDecor(map, [{ id: '%9', target: '0:1.3' }])).toBe(map);
  });
});

describe('pane icons', () => {
  it('keeps an agent logo or a sticker name and drops anything else', () => {
    expect(sanitizeDecor({ icon: 'agent:codex' })).toEqual({ icon: 'agent:codex' });
    expect(sanitizeDecor({ icon: 'sticker:cat dance.gif' })).toEqual({ icon: 'sticker:cat dance.gif' });
    expect(sanitizeDecor({ icon: 'agent:evil' })).toBeUndefined();
    expect(sanitizeDecor({ icon: 'sticker:../x.png' })).toBeUndefined();
    expect(sanitizeDecor({ icon: 'sticker:a\nb.png' })).toBeUndefined();
    expect(sanitizeDecor({ icon: 'https://x.test/a.png' })).toBeUndefined();
  });
});
