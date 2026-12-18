import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, ApiError, get } from './api';

describe('admin api client resilience', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('translates browser TypeError network failures into a friendly ApiError', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(act('POST', '/admin/partner-hub/alerts', { title: 'Hi' })).rejects.toMatchObject({
      status: 0,
      code: 'NETWORK_ERROR',
      message: 'Could not reach the server. Check your connection or try again in a moment.',
    });
  });

  it('retries a transient 502 once on GET requests and succeeds', async () => {
    const spy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    const data = await get<{ ok: boolean }>('/admin/overview');
    expect(data).toEqual({ ok: true });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('throws ApiError with backend detail on 4xx JSON responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ code: 'FORBIDDEN', detail: 'Super admin only' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    );
    await expect(get('/admin/staff-performance')).rejects.toBeInstanceOf(ApiError);
  });
});
