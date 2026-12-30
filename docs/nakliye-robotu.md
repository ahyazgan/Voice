# Nakliye robotu

Telefonla yük talebi alan, nakliyecilerden fiyat toplayan, onayladığın fiyatı müşteriye
ileten, araç bilgisi alan ve yükü takip eden sesli asistan. Tahsilat robotuyla aynı
altyapıyı kullanır, tabloları ve ekranları ayrıdır.

## Akış

| Adım | Kim başlatır | Robot ne yapar | Sonuç |
|---|---|---|---|
| Talep | Müşteri arar / site formu | Yükü, yeri, tonajı, tarihi alır, geri okur | Yük: Yeni talep |
| Fiyat toplama | Panelde nakliyeci seçersin | Hepsini arar, fiyat + KDV + ton başı/toplam sorar | Teklif listesi |
| Teklif | **Panelde fiyatı onaylarsın** | Müşteriyi arar, yalnızca bu fiyatı söyler | Müşteri onayladı |
| İşi verme | Panelde nakliyeciyi seçersin | Plaka, şoför, telefon alır | Araç belli |
| Takip | Panelde düğmeye basarsın | Konum ve varış saatini sorar | Yolda / Teslim |

Robotu arayan nakliyeciler de araç tipi ve bölgesiyle listene eklenir.

## Kodla zorlanan kurallar

- Onaylamadığın hiçbir fiyatı söyleyemez; rakam uydurursa cümle engellenir (`priceGuard.ts`).
- Nakliyeciye müşterinin adı/fiyatı, müşteriye nakliyecinin fiyatı gitmez: robot bilmez.
- Bilgileri geri okuyup onay almadan kaydı "teyitli" saymaz.
- "Beni aramayın" diyen bir daha aranmaz. İYS reddi işaretli nakliyeciye iş teklif edilmez.
- Aramalar `CALL_WINDOW_*` saatleri içinde yapılır, günlük kişi başı sınır vardır.
- Müşteri karşı teklif verirse robot pazarlık yapmaz, panelde uyarı çıkar.

## 1. Telefonsuz dene (yazışarak)

```bash
pnpm install && cp .env.example .env      # LLM_PROVIDER=openai, OPENAI_API_KEY=...
pnpm --filter @voice/voice-service freight:chat                 # sen müşteri ol
pnpm --filter @voice/voice-service freight:chat CARRIER_OFFER   # sen nakliyeci ol
```

## 2. Paneli aç

```bash
pnpm infra:up && pnpm db:generate && pnpm db:migrate && pnpm dev   # http://localhost:5173
```

## 3. Telefon hattı

Retell kendi hatlarından Türkiye'yi aramıyor; **SIP trunk destekleyen bir Türk operatörden
numara** alıp Retell'e "custom telephony" ile bağla. Operatöre sor: yurt dışı SIP sunucusuna
gelen + giden yönlendirme, eşzamanlı görüşme sayısı, otomatik arama için izin.

1. Retell'de agent aç: tip **Custom LLM**, dil **Turkish**, Türkçe bir ses.
   `llm_websocket_url` = `wss://<sunucu>/llm-websocket/<INBOUND_WS_TOKEN>` — Retell sonuna
   `/{call_id}` ekler. Token'ı uzun ve rastgele seç, bu adresi kimseyle paylaşma.
2. Agent ayarında sesli mesaj (voicemail) algılamayı aç: telesekretere konuşmasın.
3. Numaranın hem outbound hem inbound agent'ı olarak bunu seç; izinli ülkelere TR ekle.
4. `.env`: `ORCHESTRATION_PROVIDER=retell`, `RETELL_*`, `FREIGHT_INBOUND_ENABLED=true`.
5. Önce kendi telefonunu nakliyeci olarak ekleyip dene.

## 4. Site formunu bağla

Sitenin **sunucu tarafından** (tarayıcıdan değil):

```bash
curl -X POST https://<api>/api/freight/leads -H "x-lead-secret: $FREIGHT_LEAD_SECRET" \
  -H 'content-type: application/json' \
  -d '{"name":"Ali Demir","phoneE164":"05330000009","cargoType":"motorin","tonnageTon":25,"pickup":"Körfez","dropoff":"Ankara"}'
```

## Canlıya almadan önce

- **Ses kaydı:** Bu proje nakliye aramalarında ses dosyası saklamaz, konuşma dökümü saklar
  (`TRANSCRIPT_RETENTION_DAYS`). Retell kendi tarafında kayıt tutabilir; agent'ın veri saklama
  ayarını kontrol et. Kaydı reddedenin dökümü bizde silinir, Retell'deki silinmez.
- **İYS:** Nakliyeci numaralarını İYS'ye kaydet, ret verenleri panelde işaretle. Otomatik
  İYS sorgusu henüz yok. İYS ve KVKK metinlerini hukukçuna onaylat.
- Yapay zekâ kalitesi gerçek görüşmede ölçülmedi: ilk hafta konuşma dökümlerini oku.

## Bilinen sınırlar

- Vapi yalnızca giden aramada çalışır; gelen arama ve yetkiliye aktarma Retell'dedir.
- `VOICE_MODE=cascade` nakliyeyi desteklemez.
- Kişiye SMS/WhatsApp yazılı teyit gönderimi yok.
