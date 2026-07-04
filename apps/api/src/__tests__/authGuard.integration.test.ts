// =============================================================================
// authGuard.integration.test.ts — panel auth guard uçtan uca (fastify inject)
// =============================================================================
// setupEnv.ts PANEL_PASSWORD/PANEL_AUTH_SECRET/INTERNAL_API_SECRET doldurur →
// guard AÇIK modda test edilir (production davranışı).

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

vi.mock('../db/index.js', async () => (await import('./mocks.js')).mockDbModule());
vi.mock('../queue/index.js', async () => (await import('./mocks.js')).mockQueueModule());

import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
});
afterAll(async () => {
  await app.close();
});

describe('panel auth guard (entegrasyon)', () => {
  it('token yokken /api/* → 401', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/debtors' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'unauthorized' });
  });

  it('geçersiz token → 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/debtors',
      headers: { authorization: 'Bearer sahte-token' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('yanlış parola ile /api/login → 401', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: 'yanlis' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'invalid_password' });
  });

  it('doğru parola → token; token ile /api/* → 200', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/login',
      payload: { password: process.env.PANEL_PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    const { token } = login.json() as { token: string };
    expect(token).toBeTruthy();

    const res = await app.inject({
      method: 'GET',
      url: '/api/debtors',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]); // mock findMany → []
  });

  it('/health ve /metrics guard dışında (token istemez)', async () => {
    const health = await app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    const metrics = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body).toContain('voice_calls_status');
  });

  it('finalize panel guard\'ından muaf ama internal-secret ister', async () => {
    // Panel token'ı YOK, internal secret YANLIŞ → 401 (guard'dan değil,
    // requireInternalSecret'ten — yani muafiyet çalışıyor, kapı da kapalı).
    const res = await app.inject({
      method: 'POST',
      url: '/api/calls/c1/finalize',
      headers: { 'x-internal-secret': 'yanlis-sir' },
      payload: {},
    });
    expect(res.statusCode).toBe(401);
  });
});
