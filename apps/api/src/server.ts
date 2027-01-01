import { env } from './config.js';
import { buildApp } from './app.js';
import { createCallWorker, closeQueue } from './queue/index.js';
import { processCallJob } from './worker/processor.js';
import { reapStuckCalls } from './worker/reaper.js';
import { createFreightWorker, closeFreightQueue } from './freight/queue.js';
import { processFreightCall, purgeFreightTranscripts, reapFreightCalls, recoverLostCalls } from './freight/service.js';
import { prisma } from './db/index.js';
import { runRetention } from './retention/retention.js';

const app = await buildApp();

// BullMQ worker: kuyruktaki aramaları voice-service'e WS ile tetikler.
const worker = createCallWorker(async (data) => {
  app.log.info({ callId: data.callId, attempt: data.attempt }, 'processing call');
  await processCallJob(data);
}, env.WORKER_CONCURRENCY);

worker.on('failed', (job, err) => {
  app.log.warn({ jobId: job?.id, err: err.message }, 'call job failed');
});

const freightWorker = createFreightWorker(processFreightCall);
freightWorker.on('failed', (job, err) => {
  app.log.warn({ jobId: job?.id, err: err.message }, 'freight call job failed');
});

// KVKK retention tarayıcısı: saklama süresi dolan kayıt/transkripti periyodik
// siler. Idempotent → çok-örnekte güvenli. Başlangıçta bir kez + aralıkla.
const sweepRetention = (): void => {
  void runRetention({
    recordingDays: env.RECORDING_RETENTION_DAYS,
    transcriptDays: env.TRANSCRIPT_RETENTION_DAYS,
  })
    .then((r) => app.log.info(r, 'retention sweep done'))
    .catch((err) => app.log.warn({ err }, 'retention sweep failed'));
  void purgeFreightTranscripts(env.TRANSCRIPT_RETENTION_DAYS).catch((err) =>
    app.log.warn({ err }, 'freight retention sweep failed'),
  );
};
sweepRetention();
const retentionTimer = setInterval(sweepRetention, env.RETENTION_SWEEP_INTERVAL_MS);
retentionTimer.unref();

// Stuck-call reaper: RUNNING'de takılı (finalize gelmemiş) aramaları kurtarır.
const sweepStuckCalls = (): void => {
  void reapStuckCalls(env.CALL_TIMEOUT_MS)
    .then((n) => {
      if (n > 0) app.log.warn({ reaped: n }, 'stuck calls reaped to FAILED');
    })
    .catch((err) => app.log.warn({ err }, 'stuck-call reaper failed'));
  void reapFreightCalls(env.CALL_TIMEOUT_MS).catch((err) => app.log.warn({ err }, 'freight reaper failed'));
  void recoverLostCalls()
    .then((n) => {
      if (n > 0) app.log.warn({ recovered: n }, 'kuyruktan düşmüş nakliye aramaları geri alındı');
    })
    .catch((err) => app.log.warn({ err }, 'freight recovery failed'));
};
sweepStuckCalls();
const reaperTimer = setInterval(sweepStuckCalls, env.REAPER_INTERVAL_MS);
reaperTimer.unref();

await app.listen({ port: env.API_PORT, host: '0.0.0.0' });
app.log.info({ workerConcurrency: env.WORKER_CONCURRENCY, voiceWsUrl: env.VOICE_WS_URL }, 'api ready');

// Graceful shutdown — SIRALI: önce timer'lar, sonra worker (uçtaki job bitsin),
// sonra HTTP, en son kuyruk + Redis + Prisma bağlantıları. Sıra önemli: worker
// bitmeden app.close() finalize endpoint'ini kapatırsa uçtaki arama sonucu kaybolur.
const shutdown = async (signal: NodeJS.Signals) => {
  app.log.info({ signal }, 'shutting down');
  clearInterval(retentionTimer);
  clearInterval(reaperTimer);
  await Promise.all([worker.close(), freightWorker.close()]); // yeni job alma, aktif olanı bitir
  await app.close(); // HTTP'yi kapat (worker bittikten SONRA)
  await Promise.allSettled([closeQueue(), closeFreightQueue(), prisma.$disconnect()]);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
