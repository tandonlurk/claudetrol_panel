import { describe, expect, it } from 'vitest';
import { nextTick, secondsLeft } from '../src/controls/util';

// The halted card's "Try again in Ns" (F23, F24): one re-render per second, none once it reaches 0.
describe('the retry countdown', () => {
  const until = 10_000;

  it('shows whole seconds rounded up, and 0 once the wait is over', () => {
    expect(secondsLeft(until, 7_300)).toBe(3);
    expect(secondsLeft(until, 8_000)).toBe(2);
    expect(secondsLeft(until, 9_999)).toBe(1);
    expect(secondsLeft(until, 10_000)).toBe(0);
    expect(secondsLeft(until, 12_000)).toBe(0);
    expect(secondsLeft(undefined, 0)).toBe(0);
  });

  it('re-renders exactly when the number changes', () => {
    for (let now = 6_000; now < until; now += 37) {
      const at = nextTick(until, now)!;
      expect(secondsLeft(until, at - 1)).toBe(secondsLeft(until, now));
      expect(secondsLeft(until, at)).toBe(secondsLeft(until, now) - 1);
    }
  });

  it('asks for the same time on every render within a second', () => {
    expect(nextTick(until, 7_300)).toBe(8_000);
    expect(nextTick(until, 7_999)).toBe(8_000);
    expect(nextTick(until, 8_000)).toBe(9_000);
  });

  it('stops once the wait is over', () => {
    expect(nextTick(until, until)).toBeUndefined();
    expect(nextTick(until, until + 5)).toBeUndefined();
    expect(nextTick(undefined, 0)).toBeUndefined();
  });
});
