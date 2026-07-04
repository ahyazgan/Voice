import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Workspace paketlerini (@voice/shared) dist yerine kaynaktan çöz — testler
  // shared build edilmeden de koşabilsin (dev script'in --conditions karşılığı).
  resolve: { conditions: ['@voice/source'] },
  test: {
    // config.ts import'unda zorunlu env'leri doldurur (test dosyalarından önce koşar).
    setupFiles: ['src/__tests__/setupEnv.ts'],
  },
});
