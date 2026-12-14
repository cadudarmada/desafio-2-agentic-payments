import { describe, expect, it } from 'vitest';
import { handler as apiHandler } from '../src/api-lambda.js';
import { handler as workerHandler } from '../src/worker-lambda.js';

describe('buyer lambda stubs (PR 4 placeholder)', () => {
  it('returns 501 from API stub and not_implemented from worker stub', async () => {
    const apiRes = await apiHandler();
    expect(apiRes.statusCode).toBe(501);
    expect(JSON.parse(apiRes.body)).toMatchObject({ error: 'NOT_IMPLEMENTED' });

    const workerRes = await workerHandler();
    expect(workerRes).toEqual({ status: 'not_implemented' });
  });
});
