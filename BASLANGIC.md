# Windows'ta çalıştırma

Docker gerekmez. Komutları bu klasörde, PowerShell'de çalıştır.

## 1. Yazışarak dene (yalnızca OpenAI anahtarı gerekir)

`.env` dosyasında:

```
LLM_PROVIDER=openai
OPENAI_API_KEY=...
FREIGHT_COMPANY_NAME=Yazgan Lojistik
```

```powershell
pnpm --filter @voice/voice-service freight:chat                 # sen müşteri ol
pnpm --filter @voice/voice-service freight:chat CARRIER_OFFER   # sen nakliyeci ol
```

## 2. Paneli aç

PostgreSQL ve Redis gerekir. Redis'in Windows karşılığı Memurai'dir:

```powershell
winget install Memurai.MemuraiDeveloper
```

PostgreSQL'de bir kez (şifreyi `.env` içindeki `DATABASE_URL` ile aynı yap):

```sql
CREATE ROLE voice LOGIN CREATEDB PASSWORD 'voice';
CREATE DATABASE collections_voice OWNER voice;
```

Sonra:

```powershell
pnpm db:migrate:deploy
pnpm dev                     # http://localhost:5173
```

Bu haliyle telefon açmaz; `ORCHESTRATION_PROVIDER=mock`. Gerçek arama için
`docs/nakliye-robotu.md`, 3. bölüm.

`.env` şifre ve anahtar içerir: GitHub'a gitmez, kimseyle paylaşma.
