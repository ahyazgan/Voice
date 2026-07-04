// =============================================================================
// debtors.integration.test.ts — telefon normalizasyonu + unique davranışı
// =============================================================================
// Telefon = borçlu kimliği: her giriş yolunda E.164'e normalize edilir, aynı
// numara ikinci kez kayıt olamaz (taciz limiti bölünemez).

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

vi.mock('../../db/index.js', async () => (await import('../../__tests__/mocks.js')).mockDbModule());
vi.mock('../../queue/index.js', async () => (await import('../../__tests__/mocks.js')).mockQueueModule());

import type { FastifyInstance } from 'fastify';
import { Prisma } from '@prisma/client';
import { buildApp } from '../../app.js';
import { prisma } from '../../db/index.js';
import { issueToken } from '../../auth/token.js';
import type { PrismaMock } from '../../__tests__/mocks.js';

const db = prisma as unknown as PrismaMock;

let app: FastifyInstance;
let auth: Record<string, string>;

const row = (phone: string) => ({
  fullName: 'Test Borçlu',
  phoneE164: phone,
  amountDue: 50000,
  dueDate: '2026-07-01T00:00:00.000Z',
});

beforeAll(async () => {
  app = await buildApp();
  auth = { authorization: `Bearer ${issueToken('operator', process.env.PANEL_AUTH_SECRET!, 1)}` };
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /api/debtors (entegrasyon)', () => {
  it('yerel biçim telefonu E.164\'e normalize ederek yazar', async () => {
    db.debtor.create.mockImplementation(async ({ data }: { data: unknown }) => data);

    const res = await app.inject({
      method: 'POST',
      url: '/api/debtors',
      headers: auth,
      payload: row('0555 111 22 33'),
    });

    expect(res.statusCode).toBe(201);
    expect(db.debtor.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ phoneE164: '+905551112233' }) }),
    );
  });

  it('normalize edilemeyen telefon → 400 (validation)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/debtors',
      headers: auth,
      payload: row('telefon-değil'),
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'validation' });
    expect(db.debtor.create).not.toHaveBeenCalled();
  });

  it('telefonu zaten kayıtlı → 409 phone_exists (unique ihlali)', async () => {
    db.debtor.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.18.0',
      }),
    );

    const res = await app.inject({
      method: 'POST',
      url: '/api/debtors',
      headers: auth,
      payload: row('+905551112233'),
    });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'phone_exists', phoneE164: '+905551112233' });
  });
});

describe('POST /api/debtors/bulk (entegrasyon)', () => {
  it('satırları normalize eder, mükerrer telefonları atlar ve sayıları raporlar', async () => {
    db.debtor.createMany.mockResolvedValue({ count: 2 });

    const res = await app.inject({
      method: 'POST',
      url: '/api/debtors/bulk',
      headers: auth,
      payload: {
        rows: [
          row('05551112233'),
          row('+90 555 111 22 34'),
          row('0555 111 22 33'), // ilk satırla aynı numara (farklı biçim)
        ],
      },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ inserted: 2, skipped: 1 });

    const arg = db.debtor.createMany.mock.calls[0]![0] as {
      data: { phoneE164: string }[];
      skipDuplicates: boolean;
    };
    expect(arg.skipDuplicates).toBe(true);
    expect(arg.data.map((d) => d.phoneE164)).toEqual([
      '+905551112233',
      '+905551112234',
      '+905551112233',
    ]);
  });
});
