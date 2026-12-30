// Retell agent'ını Türkçe telefon görüşmesi için ayarlar.
//   pnpm --filter @voice/voice-service retell:setup voices     → Türkçe konuşabilen sesleri listeler
//   pnpm --filter @voice/voice-service retell:setup preview    → gönderilecek ayarı gösterir, göndermez
//   pnpm --filter @voice/voice-service retell:setup apply      → agent'ı oluşturur / günceller
// .env: RETELL_API_KEY, RETELL_VOICE_ID, RETELL_PUBLIC_WS (wss://sunucu), INBOUND_WS_TOKEN,
//       RETELL_AGENT_ID (varsa güncellenir), RETELL_VOICE_MODEL (opsiyonel)
import { buildRetellAgentConfig } from '../src/freight/retellAgent.js';

const need = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`.env içinde ${k} eksik`);
  return v;
};
async function api(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`https://api.retellai.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${need('RETELL_API_KEY')}`, 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  if (!res.ok) throw new Error(`Retell ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

const cmd = process.argv[2] ?? 'preview';
if (cmd === 'voices') {
  const voices = (await api('GET', '/list-voices')) as Record<string, string>[];
  for (const v of voices) console.log([v.voice_id, v.voice_name, v.provider, v.gender, v.accent, v.preview_audio_url].filter(Boolean).join(' | '));
  console.log('\nTürkçe metni okuyan çok dilli bir ses seç; mutlaka TELEFONDAN dinleyerek karar ver.');
} else {
  const config = buildRetellAgentConfig({
    voiceId: need('RETELL_VOICE_ID'),
    wsBase: need('RETELL_PUBLIC_WS'),
    wsToken: need('INBOUND_WS_TOKEN'),
    ...(process.env.RETELL_VOICE_MODEL && { voiceModel: process.env.RETELL_VOICE_MODEL }),
  });
  if (cmd !== 'apply') {
    console.log(JSON.stringify(config, null, 2).replaceAll(need('INBOUND_WS_TOKEN'), '***'));
  } else {
    const id = process.env.RETELL_AGENT_ID;
    const agent = (await api(id ? 'PATCH' : 'POST', id ? `/update-agent/${id}` : '/create-agent', config)) as { agent_id: string };
    console.log(`Agent hazır. .env içine yaz: RETELL_AGENT_ID=${agent.agent_id}`);
  }
}
