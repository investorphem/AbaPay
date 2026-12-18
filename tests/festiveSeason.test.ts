import { describe, it, expect } from 'vitest';
import { isSnowSeason } from '@/lib/festiveSeason';

const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12);

describe('isSnowSeason — 15 Dec to 6 Jan every year', () => {
  it('snows from 15 December through 6 January, across New Year', () => {
    for (const d of [at(2026, 12, 15), at(2026, 12, 25), at(2026, 12, 31), at(2027, 1, 1), at(2027, 1, 6)]) {
      expect(isSnowSeason(d)).toBe(true);
    }
  });

  it('does not snow the day before or the day after', () => {
    expect(isSnowSeason(at(2026, 12, 14))).toBe(false);
    expect(isSnowSeason(at(2027, 1, 7))).toBe(false);
  });

  it('does not snow the rest of the year', () => {
    for (const m of [2, 3, 6, 9, 11]) expect(isSnowSeason(at(2027, m, 15))).toBe(false);
  });

  it('repeats every year without changes', () => {
    expect(isSnowSeason(at(2030, 12, 20))).toBe(true);
    expect(isSnowSeason(at(2031, 1, 3))).toBe(true);
  });

  it('handles a window inside one year', () => {
    const start = { month: 3, day: 1 };
    const end = { month: 3, day: 10 };
    expect(isSnowSeason(at(2027, 3, 5), start, end)).toBe(true);
    expect(isSnowSeason(at(2027, 3, 11), start, end)).toBe(false);
  });
});
