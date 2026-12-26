import type { ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of } from 'rxjs';
import { describe, expect, it } from 'vitest';
import { EmptyReplyInterceptor } from '../src/common/empty-reply.interceptor.js';

// a request that succeeds with nothing to say must be a 204: an empty 200 or 201 breaks clients reading JSON
const run = async (data: unknown, statusCode: number, headersSent = false) => {
  const res = {
    statusCode,
    headersSent,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
  };
  const ctx = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ExecutionContext;
  const out = await lastValueFrom(
    new EmptyReplyInterceptor().intercept(ctx, { handle: () => of(data) }),
  );
  return { out, status: res.statusCode };
};

describe('an action with nothing to return', () => {
  it('answers 204 instead of an empty 200 or 201', async () => {
    expect((await run(undefined, 201)).status).toBe(204);
    expect((await run(undefined, 200)).status).toBe(204);
    expect((await run(null, 200)).status).toBe(204);
  });

  it('leaves a reply with data, another status, or one already sent alone', async () => {
    expect(await run({ id: 'x' }, 201)).toEqual({ out: { id: 'x' }, status: 201 });
    expect((await run('OK', 200)).status).toBe(200);
    expect((await run(undefined, 202)).status).toBe(202);
    expect((await run(undefined, 200, true)).status).toBe(200);
  });
});
