# İyileştirme Planı — Türkçe Sesli Tahsilat Ajanı

Bu doküman, dört paralel derin kod denetiminin (konuşma motoru, Faz 2 cascade,
zamanlama/uyumluluk, üretim hazırlığı) sentezidir. Tüm bulgular kodla doğrulandı
(dosya:satır). Katmanlar iş etkisi + yasal risk + bağımlılık sırasına göre
dizilmiştir. Önerilen sıra: **0 → 1 → 2** (canlı aramadan ÖNCE), gerçek aramaya
geçince **3**, paralelde **4–5**.

İlerleme GitHub issue'larında takip edilir (her katman bir epic issue).

---

## Katman 0 — Ürünün ana çıktısı (PROMISE_TO_PAY güvenilmez) 🔴 ✅ TAMAM

Bunlar doğrudan "para hatası": panel/muhasebe yanlış kayıt görür.

- [x] **`confirm`'de kilitlenme + sahte ödeme sözü.** `confirm`'e
  `DISPUTES_DEBT`/`REFUSES`/`ASKS_CALLBACK` geçişleri + `refusePromise`/`clearPromise`
  ile vazgeçen müşteride söz temizleniyor (`stateMachine.ts`).
- [x] **Ödeme sözünde tutar/tarih zorunlu**: `hasAmountOrDate` guard'ı —
  ikisi de boşsa söz kilitlenmez, model detayı tekrar sorar.
- [x] **Geri arama tarihi**: context'te `callbackAt`, `recordCallback` ile yazılıp
  finalize'a taşınıyor.
- [x] **Para birimi invariantı**: stats artık her şeyi `*Kurus` döndürüyor
  (`statsMath.ts` — "Tüm para alanları KURUŞ" invariantı yorumda).
- [x] **Intent-drift testi** (`intentDrift.test.ts`): `intentsForState` ↔
  `LLMIntentSchema` ↔ `eventFromIntent` kenetini doğrular. **Bu test gerçek bir
  KVKK hatasını yakaladı:** `CONSENT_DECLINED` şemada eksikti → kayıt reddi state
  machine'e ulaşmıyordu; `LLMIntentSchema`'ya eklenerek düzeltildi.

## Katman 1 — KVKK / yasal (en yüksek hukuki risk) 🔴 ✅ TAMAM

- [x] **Rıza toplanıyor**: `CONSENT_DECLINED` intent + `declineConsent` action →
  `recordingConsent=false`; `persist.ts` rıza yoksa `recordingUrl`'i düşürür.
  (Son kopuk halka — şemadaki intent eksiği — Katman 0'da düzeltildi.)
- [x] **Retention/imha**: `runRetention` (recording+transcript TTL) periyodik sweep
  (`server.ts`), `eraseDebtorData` + `POST /debtors/:id/erase` right-to-erasure
  (doNotCall=true dahil). NOT: fiziksel storage objesi silme, storage entegrasyonu
  eklendiğinde `eraseDebtorData`'ya bağlanmalı (şu an recordingUrl null'lanıyor).
- [x] **Taciz koruması atomik**: `claimCallSlot` per-borçlu advisory lock altında
  "say + RUNNING'e geç" — processor ana yolunda çalışıyor (`processor.ts`).
- [x] **PII redaction**: pino `redact` (PII_REDACT — telefon/isim/invoiceRef/
  transcript text, iç içe dahil) hem api hem voice-service logger'ında; BullMQ
  payload zaten yalnızca ID taşıyor (`CallJobData`). Davranış testi: `piiRedact.test.ts`.

## Katman 2 — Güvenlik (üretime çıkmadan zorunlu) 🟠 ✅ TAMAM (1 deploy-zamanı işi hariç)

- [x] **Kontrol WS auth'u**: `controlAuthorized` (INTERNAL_API_SECRET, sabit-zamanlı)
  + `DebtorSchema.safeParse(msg.debtor)` zod doğrulaması (`voice-service/server.ts`).
- [x] **Prod fail-fast**: api `config.ts` (PANEL_PASSWORD/PANEL_AUTH_SECRET/
  INTERNAL_API_SECRET) **+ voice-service `requireProductionSecrets`** (INTERNAL_API_SECRET
  + INBOUND_WS_TOKEN) — production'da eksik sır = başlatmada hata.
- [x] **/login rate-limit** (`hitLimit` — IP başına 5dk'da 10 deneme, parola
  kontrolünden ÖNCE) + **CORS allowlist** (`PANEL_ORIGIN`).
- [~] **Gelen WS auth**: `?token=` paylaşılan sır gate'i (`INBOUND_WS_TOKEN`) +
  Vapi `x-vapi-secret` (`VAPI_SERVER_SECRET`) **var**.
  - [ ] **Tam kriptografik imza (deploy-zamanı)**: Retell `x-retell-signature` (HMAC)
    + Telnyx Ed25519 — sağlayıcının GERÇEK imza şeması + public key'i gerektirir.
    Yanlış şema canlı trafiği reddedeceğinden, token gate interim olarak korunur;
    sağlayıcı entegrasyonu canlıya alınırken eklenecek.

## Katman 3 — Gerçek-zamanlı ses doğruluğu (Faz 2'nin canı) 🟠

- [ ] **Giden ses gerçek-zaman pacing'i** (`orchestrator.ts:178`, `telnyx.ts:119`):
  20ms μ-law (160 byte) clock-driven gönderim. Barge-in doğruluğunun ön koşulu;
  WS backpressure'ı da çözer.
- [ ] **Konuşmayı serileştir** (`orchestrator.ts:73-83,143`): tur başına
  generation-id'li tek konuşma kilidi; barge-in kararını `partial`'da körü körüne
  kesmek yerine kısa pencere/backchannel-sonrası ver (şu an backchannel filtresi
  ölü kod).
- [ ] **KPI ölçüm noktası** (`telemetry.ts:29`, `orchestrator.ts:92,137`):
  son-partial → tts_first_chunk penceresini raporla (endpointing dahil müşteri
  algısı); `llm_first_token`'ı gerçek ilk token'da işaretle.
- [ ] **Deepgram reconnect** (`deepgram.ts:124-155`): backoff reconnect + buffer
  flush + başarısızlıkta orchestrator'a hata sinyali.
- [ ] **Sağlamlık**: `sendAudio` format/encoding guard (`telnyx.ts:119`); ElevenLabs
  chunk-arası idle timeout + 429 backoff (`elevenlabs.ts:104`); Telnyx `start`
  event'iyle format doğrulaması (`telnyx.ts:178`).

## Katman 4 — Dayanıklılık & idempotency 🟡 ✅ TAMAM

- [x] **finalize/followup idempotency**: koşullu `updateMany(status≠COMPLETED)`
  claim (`calls.ts`) + `@@unique([parentCallId])` → P2002 = `followup_exists`
  (`retryRunner.ts`). Entegrasyon testleri: `finalize.integration.test.ts`,
  `retryRunner.test.ts`.
- [x] **LLM hata/timeout fallback**: `turnHandler` her iki yolda (`respond` /
  `streamReply`) güvenli fallback döner (`turnHandler.resilience.test.ts`).
- [x] **Graceful shutdown**: sıralı kapat (timer → worker → app → queue/prisma,
  `server.ts`); RUNNING'de takılı aramalar için stuck-call reaper (`reaper.ts`).
- [x] **Deterministik jobId**: `${callId}:${attempt}` (`queue/index.ts`);
  `removeCampaignJobs` `waiting/delayed/paused` üzerinde çalışır.

## Katman 5 — Üretim altyapısı 🟡 ✅ TAMAM

- [x] **Deploy pipeline**: multi-stage Dockerfile'lar, `db:migrate:deploy`,
  CI'da `pnpm build`, `@voice/shared` conditional exports (`docs/deployment.md`).
- [x] **Health/readiness**: api + voice-service `/health`; api'de DB+Redis
  ping'leyen `/ready`.
- [x] **İndeksler + telefon kimliği**: `Call @@index([status,scheduledFor])`,
  `@@index([debtorId,outcome])`, `@@unique([parentCallId])`; **`Debtor.phoneE164`
  UNIQUE + `normalizePhoneE164`** (tüm giriş yolları: API create/bulk + panel CSV)
  ve **taciz limiti telefon kimliğinde** (`harassmentGuard` sayım + advisory lock
  anahtarı telefon; opt-out numaranın herhangi bir kaydından geçerli).
- [x] **Entegrasyon testleri**: Fastify `inject` ile auth guard, finalize
  transaction/idempotency, campaign state geçişleri; `scheduleCall` kapı zinciri
  ve `retryRunner` DB yan etkileri (`apps/api/src/**/__tests__/*.integration.test.ts`,
  `scheduler.test.ts`, `retryRunner.test.ts`, `harassmentGuard.phone.test.ts`).
- [x] **Gözlemlenebilirlik**: `/metrics` (Prometheus); **prod'da COST_* env'leri
  zorunlu** (`requireProductionCostRates` — unutulan 0 = yanlış maliyet raporu).
- [x] **DX**: ölü `lint` task'ı kaldırıldı; girdi doğrulama hataları artık 400
  döner (ZodError handler, `app.ts`).

### Katman 5 sonrası açık kalanlar (bilinçli erteleme)
- [ ] **Error tracking** (Sentry vb.) — prod'a çıkarken eklenecek.
- [ ] **Web'e temel test + CI coverage eşiği** — panel kritik yol testi.

---

## Notlar
- Faz 1 (platform/Retell) için Katman 3 geçerli değil (sesi platform yürütür);
  Katman 0–2 ve 4–5 her iki fazda da geçerli.
- "En yüksek etkili ilk batch" = Katman 0: sınırlı, test edilebilir, ürünün
  canını korur. Buradan başlanır.
