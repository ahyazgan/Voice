// Entegrasyon testleri config.ts'i (singleton env) import eder; zod şemasının
// zorunlu alanlarını ve auth sırlarını burada doldururuz. Gerçek DB/Redis'e
// bağlanılmaz — db ve queue modülleri test dosyalarında mock'lanır.
process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5432/test';
process.env.PANEL_PASSWORD ??= 'test-parola';
process.env.PANEL_AUTH_SECRET ??= 'test-auth-secret';
process.env.INTERNAL_API_SECRET ??= 'test-internal-secret';
