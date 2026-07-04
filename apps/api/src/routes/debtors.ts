import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { normalizePhoneE164 } from '@voice/shared';
import { prisma } from '../db/index.js';
import { eraseDebtorData } from '../retention/retention.js';

// Telefon her giriş yolunda normalize edilir (E.164, TR varsayılan): taciz
// limiti telefon kimliğine bağlıdır, aynı numara iki biçimle iki kayıt olamaz
// (DB'de Debtor.phoneE164 UNIQUE).
const PhoneSchema = z.string().transform((v, ctx) => {
  const normalized = normalizePhoneE164(v);
  if (!normalized) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Geçersiz telefon: "${v}"` });
    return z.NEVER;
  }
  return normalized;
});

const CreateDebtorSchema = z.object({
  fullName: z.string().min(1),
  phoneE164: PhoneSchema,
  amountDue: z.number().int().nonnegative(),
  dueDate: z.string().datetime(),
  invoiceRef: z.string().optional(),
});

export async function debtorsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/debtors', async () => {
    return prisma.debtor.findMany({ orderBy: { createdAt: 'desc' }, take: 200 });
  });

  app.post('/debtors', async (req, reply) => {
    const body = CreateDebtorSchema.parse(req.body);
    try {
      const debtor = await prisma.debtor.create({
        data: { ...body, invoiceRef: body.invoiceRef ?? null, currency: 'TRY' },
      });
      reply.code(201);
      return debtor;
    } catch (err) {
      // Aynı telefon zaten kayıtlı (unique): sessiz ikinci kayıt yerine 409 —
      // çift kayıt taciz limitini bölerdi.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        reply.code(409);
        return { error: 'phone_exists', phoneE164: body.phoneE164 };
      }
      throw err;
    }
  });

  // Toplu yükleme: panel CSV'yi client'ta parse/valide edip dizi gönderir,
  // burada tek transaction'da yazılır (tek-tek POST'tan atomik ve hızlı).
  const BulkSchema = z.object({ rows: z.array(CreateDebtorSchema).min(1).max(2000) });
  app.post('/debtors/bulk', async (req, reply) => {
    const { rows } = BulkSchema.parse(req.body);
    // skipDuplicates: telefonu zaten kayıtlı satırlar (ve batch içi mükerrerler)
    // sessizce atlanır; yanıt kaç satırın atlandığını söyler (panel gösterir).
    const result = await prisma.debtor.createMany({
      data: rows.map((r) => ({ ...r, invoiceRef: r.invoiceRef ?? null, currency: 'TRY' })),
      skipDuplicates: true,
    });
    reply.code(201);
    return { inserted: result.count, skipped: rows.length - result.count };
  });

  // KVKK right-to-erasure: borçlunun ses kaydı + transkriptini siler ve
  // doNotCall=true yapar. CallResult (outcome/maliyet) raporlama için korunur.
  app.post('/debtors/:id/erase', async (req, reply) => {
    const { id } = req.params as { id: string };
    const debtor = await prisma.debtor.findUnique({ where: { id }, select: { id: true } });
    if (!debtor) {
      reply.code(404);
      return { error: 'not_found' };
    }
    const result = await eraseDebtorData(id);
    req.log.info({ debtorId: id, ...result }, 'debtor data erased (KVKK)');
    return { ok: true, ...result };
  });
}
