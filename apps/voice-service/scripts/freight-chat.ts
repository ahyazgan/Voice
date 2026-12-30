// Telefon hattı OLMADAN robotla yazışarak deneme.
//   pnpm --filter @voice/voice-service freight:chat            (gelen arama)
//   pnpm --filter @voice/voice-service freight:chat CARRIER_OFFER
// .env içinde LLM_PROVIDER=openai ve OPENAI_API_KEY gerekir.
import { createInterface } from 'node:readline/promises';
import { FreightScenarioSchema } from '@voice/shared';
import { FreightTurnHandler } from '../src/freight/engine.js';
import { loadFreightLLM } from '../src/freight/llm.js';

const scenario = FreightScenarioSchema.parse(process.argv[2] ?? 'INBOUND');
const llm = loadFreightLLM();
if (llm.name === 'mock') {
  console.error('Önce .env dosyasında LLM_PROVIDER=openai ve OPENAI_API_KEY ayarla.');
  process.exit(1);
}
const inbound = scenario === 'INBOUND';
const h = new FreightTurnHandler(
  {
    callId: 'deneme', scenario, contactName: inbound ? null : 'Mehmet Kaya',
    load: inbound ? null : {
      id: 'x', refNo: 'YK-DENEME', cargoType: 'motorin', vehicleType: 'tanker', tonnageTon: 25,
      pickup: 'Körfez, Kocaeli', dropoff: 'Ankara', loadDate: 'yarın sabah',
    },
    approvedPriceTRY: 195000, approvedPriceUnit: 'TOTAL', approvedVatIncluded: false,
  },
  llm,
);
const rl = createInterface({ input: process.stdin, output: process.stdout });
console.log(`\nROBOT: ${h.opening}\n`);
h.recordOpening();
for (;;) {
  const d = await h.handle(await rl.question('SEN: '));
  console.log(`\nROBOT: ${d.reply}\n`);
  if (d.shouldHangup) break;
}
rl.close();
console.log('Sonuç:', h.outcome, '\nAlınan bilgiler:', h.fields);
