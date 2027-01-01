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
- Arama sürerken fiyatı değiştirirsen, müşterinin eski fiyata verdiği onay yeni fiyata sayılmaz; panelde uyarı çıkar.
- İşi başka nakliyeciye verirsen öncekinin araç bilgisi kaydedilmez; yine de kabul ettiyse panel onu aramanı ister.
- Ulaşılamayan nakliyeciye aynı iş yeniden sorulabilir; fiyat veren veya "gitmem" diyen tekrar aranmaz.
- "Yarın 11'de arayın" diyeni o saatte kendisi arar (bir iş için en çok 4 arama). Saat anlaşılmazsa panelde uyarı çıkar.
- Aynı iş için aynı kişi zaten aranıyorsa veya sıradaysa düğmeye tekrar basmak ikinci arama açmaz.
- Cevapsız aramamıza 24 saat içinde geri dönen kişiyle aynı işten devam eder.
- Ulaşılamayan müşteri/nakliyeci ve sonucu gelmeyen arama yükte uyarı olarak görünür; kuyruktan düşen arama geri konur.
- Gizli numaradan arayana geri arama numarası sorulur. Not bırakan veya yetkili isteyen arayan Görüşmeler'de "Yetkili dönüşü bekliyor" olur.
- Müşteri karşı teklif verirse robot pazarlık yapmaz, panelde uyarı çıkar.

## 1. Telefonsuz dene (yazışarak)

```bash
pnpm install && cp .env.example .env      # LLM_PROVIDER=openai, OPENAI_API_KEY=...
pnpm --filter @voice/voice-service freight:chat                 # sen müşteri ol
pnpm --filter @voice/voice-service freight:chat CARRIER_OFFER   # sen nakliyeci ol
```

Bütün sistemi telefon ve yapay zekâ olmadan baştan sona denemek için `pnpm e2e` (CI'da her PR'da çalışır).
`E2E_DATABASE_URL` (adında `e2e` geçmeli) ve `E2E_REDIS_URL` ister; bu ikisinin içini SİLER.

## 2. Paneli aç

```bash
pnpm infra:up && pnpm db:generate && pnpm db:migrate && pnpm dev   # http://localhost:5173
```

## 3. Telefon hattı

Retell kendi hatlarından Türkiye'yi aramıyor; **SIP trunk destekleyen bir Türk operatörden
numara** alıp Retell'e "custom telephony" ile bağla. Operatöre sor: yurt dışı SIP sunucusuna
gelen + giden yönlendirme, eşzamanlı görüşme sayısı, otomatik arama için izin.

1. Türkçe agent'ı hazır ayarlarla kur (nakliye kelimeleri, konuşma hızı, telesekreter algılama dahil):
   ```bash
   pnpm --filter @voice/voice-service retell:setup voices    # (isteğe bağlı) hesaptaki sesler
   pnpm --filter @voice/voice-service retell:setup preview   # ayarı gör
   pnpm --filter @voice/voice-service retell:setup apply     # Retell'e gönder
   ```
   Bağlantı adresi gizli token içerir, kimseyle paylaşma.
   Ses varsayılan olarak **Leyla** (Cartesia, İstanbul Türkçesi). Değiştirmek için `.env`: `RETELL_VOICE=elif|kerem|taylan`.
2. Sesi mutlaka **telefondan** dinle: kulaklıkta güzel gelen ses hatta boğuk olabilir.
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

## 5. Konuşma kalitesi

Robotun ağzından çıkan her cümle iki denetimden geçer:

- `freight/speech.ts`: tek seferde tek soru, kısa cümle, dolgu/argo yok, aynı cümleyi tekrarlamaz.
- `shared/speechTr.ts`: plaka, telefon, para, tarih, saat, KDV ve yer adı ekleri doğru okunur
  ("Uşak'tan Muş'a", "kırk bir, a be ce, yüz yirmi üç").

Yanlış duyulabilen bilgiler `freight/validate.ts` ile kontrol edilir: geçersiz plaka ve eksik telefon
yeniden sorulur, "yüz yetmiş" denirse "170 bin TL mi?" diye netleştirilir.

Yanlış okunan bir kelime duyarsan `speech.test.ts` içine satır olarak ekle, sonra düzelt: bir daha bozulmaz.

## 6. WhatsApp yazılı teyit

Meta Business hesabında üç **utility** şablonu (dil: Türkçe) onaylat, `WHATSAPP_*` ayarlarını doldur.
Ayar yoksa robot WhatsApp'tan hiç söz etmez; varsa izni telefonda sorar.

- `teklif_teyidi`: Sayın {{1}}, {{2}} numaralı işiniz için onayınızı aldık. Güzergâh: {{3}}. Yük: {{4}}. Yükleme: {{5}}. Fiyat: {{6}}. Bir yanlışlık varsa bu mesaja yanıt verebilirsiniz.
- `is_teyidi`: Sayın {{1}}, {{2}} numaralı iş size verilmiştir. Güzergâh: {{3}}. Yük: {{4}}. Yükleme: {{5}}. Araç: {{6}}. Yükleme detaylarını yetkilimiz iletecektir.
- `arac_bilgisi`: Sayın {{1}}, {{2}} numaralı işinizin aracı belli oldu. Güzergâh: {{3}}. Plaka: {{4}}. Şoför: {{5}}, telefon {{6}}.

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
- WhatsApp'a gelen yanıtlar panele düşmez; Meta'nın gelen kutusundan okunur.
- Fiyat hafızası öneri gösterir, fiyatı kendisi belirlemez.
