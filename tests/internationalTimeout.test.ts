import { it, expect, vi } from 'vitest';

// /agents/about loads the country list at build time. A provider that never answers must end in an
// empty list, not a build that hangs until it is killed.

vi.mock('server-only', () => ({}));
vi.mock('@/lib/vtpass', () => ({ getHeaders: () => ({}) }));

it('fetchCountries gives up on a provider that never answers', async () => {
  const limits: number[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => { limits.push(ms); return realTimeout(20); });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => new Promise((_ok, fail) => {
    init?.signal?.addEventListener('abort', () => fail(init.signal?.reason));
  }));

  const { fetchCountries } = await import('@/lib/deai/international');
  expect(await fetchCountries()).toEqual([]);
  expect(limits).toHaveLength(1);
  expect(limits[0]).toBeLessThanOrEqual(30_000);
});
