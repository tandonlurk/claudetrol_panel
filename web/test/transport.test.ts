import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultTransport } from '../src/data/transport';

afterEach(() => {
  vi.unstubAllGlobals();
});

// The server Origin-checks POST /api/logout. Under the page's no-referrer policy a non-cors POST goes out
// with `Origin: null`, and the review expects WebKit to do that for this fetch too, a 403 on iOS (F24).
describe('sign out', () => {
  it('sends the Origin the server checks', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(defaultTransport.logout()).resolves.toEqual({ status: 'ok' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('/api/logout');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin', referrerPolicy: 'same-origin' });
  });
});
