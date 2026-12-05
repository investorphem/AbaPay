import { describe, it, expect, vi } from 'vitest';
import { isExamplePhone, EXAMPLE_PHONE_MESSAGE } from '@/lib/examplePhone';

// AbaPay's example phone numbers are refused before anything is charged (src/lib/examplePhone.ts).
// On 2026-12-05 an outside agent copied the docs' 08012345678 and paid for it.

vi.mock('server-only', () => ({}));
const { checkAccountNumber } = await import('@/lib/parity');

describe('isExamplePhone', () => {
  it.each([
    '08012345678', '08021234567', '08031234567', '+2348012345678', '2348012345678', '0801 234 5678',
    '08011111111', '08022222222', '08033333333', '08000000000',
  ])('%s is an example number', (n) => expect(isExamplePhone(n)).toBe(true));

  it.each(['08035550123', '09075550123', '08145550123', '62018834590x', '', null, '0801234567'])('%s is not', (n) => expect(isExamplePhone(n)).toBe(false));
});

describe('the shared account check (MCP, chat)', () => {
  it('refuses an example number for airtime and data, saying why', () => {
    expect(checkAccountNumber('VEND_AIRTIME', '08012345678')).toEqual({ valid: false, missing: [], error: EXAMPLE_PHONE_MESSAGE });
    expect(checkAccountNumber('VEND_DATA', '08021234567', 'mtn-data')).toMatchObject({ valid: false, error: EXAMPLE_PHONE_MESSAGE });
    expect(checkAccountNumber('VEND_AIRTIME', '08035550123')).toEqual({ valid: true, missing: [] });
  });

  it('no longer suggests an example number in its own error message', () => {
    const r = checkAccountNumber('VEND_AIRTIME', '123');
    expect(r.valid).toBe(false);
    expect(r.error).not.toMatch(/08012345678/);
    expect(r.error).toMatch(/0803XXXXXXX/);
  });
});
