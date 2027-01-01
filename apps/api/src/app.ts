// =============================================================================
// app.ts — Fastify uygulama fabrikası
// =============================================================================
// Route + plugin + auth guard kurulumunun tek noktası. server.ts bunu alıp
// worker/timer/listen ekler; entegrasyon testleri ise listen etmeden
// `app.inject()` ile uçtan uca (auth → zod → route → DB katmanı) çalıştırır.

import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import sensible from '@fastify/sensible';
import { ZodError } from 'zod';
import { env } from './config.js';
import { debtorsRoutes } from './routes/debtors.js';
import { campaignsRoutes } from './routes/campaigns.js';
import { callsRoutes } from './routes/calls.js';
import { statsRoutes } from './routes/stats.js';
import { authRoutes } from './routes/auth.js';
import { metricsRoutes } from './routes/metrics.js';
import { pingRedis } from './queue/index.js';
import { prisma } from './db/index.js';
import { verifyToken } from './auth/token.js';
import { bearer } from './routes/auth.js';
import { freightRoutes } from './freight/routes.js';
import { PII_REDACT } from '@voice/shared';

export async function buildApp(): Promise<FastifyInstance> {
  // KVKK: ham PII (telefon/isim/transkript) yanlışlıkla loglanırsa redact [PII] yapar.
  const app = Fastify({ logger: { level: env.LOG_LEVEL, redact: PII_REDACT } });

  // CORS: PANEL_ORIGIN ayarlıysa allowlist (virgülle ayrılmış); yoksa dev'de tüm origin.
  const corsOrigin = env.PANEL_ORIGIN
    ? env.PANEL_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
    : true;
  await app.register(cors, { origin: corsOrigin });
  await app.register(sensible);

  // Route'lar girdiyi zod `.parse` ile doğrular; ZodError istemci hatasıdır
  // (400), sunucu hatası (500) değil. Diğer hatalarda fastify statusCode'u korunur.
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) {
      reply.code(400);
      return reply.send({
        error: 'validation',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }
    // Prisma "kayıt bulunamadı" (P2025): istemci hatası, 500 değil.
    if ((err as { code?: string }).code === 'P2025') {
      reply.code(404);
      return reply.send({ error: 'not_found' });
    }
    req.log.error({ err }, 'unhandled route error');
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    reply.code(status);
    return reply.send({ error: status < 500 ? err.message : 'internal_error' });
  });

  // Liveness: süreç ayakta mı.
  app.get('/health', async () => ({ ok: true }));

  // Readiness: bağımlılıklar (Postgres + Redis) erişilebilir mi. LB/k8s probe'u.
  app.get('/ready', async (_req, reply) => {
    try {
      await Promise.all([prisma.$queryRaw`SELECT 1`, pingRedis()]);
      return { ok: true };
    } catch (err) {
      app.log.warn({ err }, 'readiness check failed');
      reply.code(503);
      return { ok: false };
    }
  });

  // Panel auth guard: PANEL_AUTH_SECRET ayarlıysa /api/* okuma/yazma uçları
  // geçerli bearer token ister. Muaf: /api/login (token almak için), ve
  // /api/calls/:id/finalize (servis-içi INTERNAL_API_SECRET ile korunur — voice
  // -service insan token'ı taşımaz). Secret yoksa guard kapalı (yerel dev).
  app.addHook('preHandler', async (req, reply) => {
    if (!env.PANEL_AUTH_SECRET) return;
    const url = req.url.split('?')[0] ?? '';
    if (!url.startsWith('/api/')) return; // /health vb.
    if (url === '/api/login') return;
    if (url.endsWith('/finalize') && req.method === 'POST') return; // internal-secret korur
    if (url === '/api/freight/inbound') return; // internal-secret korur
    if (url === '/api/freight/leads') return; // x-lead-secret korur
    const token = bearer(req.headers.authorization);
    if (!token || !verifyToken(token, env.PANEL_AUTH_SECRET)) {
      reply.code(401);
      return reply.send({ error: 'unauthorized' });
    }
  });

  await app.register(debtorsRoutes, { prefix: '/api' });
  await app.register(campaignsRoutes, { prefix: '/api' });
  await app.register(callsRoutes, { prefix: '/api' });
  await app.register(statsRoutes, { prefix: '/api' });
  await app.register(freightRoutes, { prefix: '/api' });
  await app.register(authRoutes, { prefix: '/api' });
  // /metrics — /api dışında; preHandler auth guard'ından muaf (Prometheus scrape).
  await app.register(metricsRoutes);

  return app;
}
