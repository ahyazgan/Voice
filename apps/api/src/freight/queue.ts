// freight/queue.ts — nakliye aramaları için ayrı BullMQ kuyruğu.

import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config.js';

const QUEUE = 'freight-calls';
export interface FreightJob {
  freightCallId: string;
}

const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const queue = new Queue<FreightJob>(QUEUE, { connection });

export async function enqueueFreight(freightCallId: string, delayMs = 0): Promise<void> {
  await queue.add('freight', { freightCallId }, {
    // Otomatik teknik tekrar YOK: yarıda kalan aramayı kör tekrarlamak aynı kişiyi
    // iki kez aratır. Tekrar kararı finalize'daki NO_ANSWER kuralındadır.
    attempts: 1,
    delay: delayMs,
    removeOnComplete: 1000,
    removeOnFail: 5000,
  });
}

/** Kuyrukta (bekleyen, gecikmeli veya süren) işi olan arama kimlikleri. */
export async function queuedFreightIds(): Promise<Set<string>> {
  const jobs = await queue.getJobs(['waiting', 'delayed', 'active', 'prioritized', 'paused']);
  return new Set(jobs.filter(Boolean).map((j) => j.data.freightCallId));
}

export function createFreightWorker(process: (id: string) => Promise<void>): Worker<FreightJob> {
  return new Worker<FreightJob>(QUEUE, (job) => process(job.data.freightCallId), {
    connection,
    concurrency: env.WORKER_CONCURRENCY,
    limiter: { max: env.CALL_RATE_MAX, duration: env.CALL_RATE_DURATION_MS },
  });
}

export async function closeFreightQueue(): Promise<void> {
  await queue.close();
  await connection.quit();
}
