// =============================================================================
// freight/engine.ts — NAKLİYE KONUŞMA MOTORU
// =============================================================================
// Yapay zekâ konuşur; KARARI kod verir:
//   1. Zorunlu bilgiler dolmadan arama "tamamlandı" olamaz.
//   2. Bilgiler geri okunup onaylanmadan kaydedilmiş sayılmaz (yanlış duyulan
//      fiyat = para kaybı). Fiyat/tonaj sonradan değişirse yeniden okunur.
//   3. Yetkisiz fiyat cümlesi söylenmez (priceGuard).
//   4. Sessizlik ve yapay zekâ hatası aramayı sonsuza sürüklemez.
// =============================================================================

import type {
  FreightCallContext,
  FreightFieldKey,
  FreightFields,
  FreightOutcome,
  TranscriptTurn,
} from '@voice/shared';
import { env } from '../config.js';
import { logger } from '../telemetry.js';
import { SILENCE_TEXT } from '../providers/platform/retell.js';
import type { FreightLLMReply, IFreightLLM } from './llm.js';
import { bareThousands, moneyMentions, pricesAllowed } from './priceGuard.js';
import { buildFreightPrompt } from './prompt.js';
import { QUESTIONS, SCENARIOS } from './scenarios.js';
import { polishSay } from './speech.js';
import { checkFields } from './validate.js';

export interface FreightTurnDecision {
  reply: string;
  shouldHangup: boolean;
  transferTo?: string;
  usage?: { tokensIn: number; tokensOut: number };
}

const MAX_TURNS = 40;
const MAX_SILENCE = 3;
const MAX_LLM_ERRORS = 3;
/** Küçük ifade farkları ("yarın" / "yarın sabah") özeti sonsuza dek tekrarlatmasın. */
const MAX_READBACKS = 4;
/** Numarasını vermek istemeyen arayan, talebini yine de bırakabilmeli. */
const MAX_PHONE_ASKS = 2;
const plain = (s: string): string => s.toLocaleLowerCase('tr-TR').replace(/[^\p{L}\d]+/gu, ' ').trim();
/** Değişirse özet yeniden okunur. */
const CRITICAL: readonly FreightFieldKey[] = [
  'priceTRY', 'priceUnit', 'vatIncluded', 'tonnageTon', 'accepted', 'plate', 'driverPhone',
];

export class FreightTurnHandler {
  private readonly history: TranscriptTurn[] = [];
  private collected: FreightFields;
  private ended: FreightOutcome | null = null;
  /** Karşı tarafa EN SON okunan özet. Özet metni değiştiyse yeniden okunur. */
  private lastReadback: string | null = null;
  private readbacks = 0;
  /** Cevap duyulmadan atılırsa dönülecek durum. */
  private undo: (() => void) | null = null;
  private askedCallbackTime = false;
  private customerSpoke = false;
  private silence = 0;
  private llmErrors = 0;
  private phoneAsks = 0;
  private turns = 0;
  private readonly rejected = new Map<FreightFieldKey, number>();
  private declinedRecording = false;

  constructor(
    private readonly ctx: FreightCallContext,
    private readonly llm: IFreightLLM,
  ) {
    this.collected = initialFields(ctx);
    if (ctx.scenario === 'CUSTOMER_QUOTE' && !ctx.approvedPriceTRY) {
      throw new Error('CUSTOMER_QUOTE onaylı fiyat olmadan başlatılamaz');
    }
  }

  get opening(): string {
    return SCENARIOS[this.ctx.scenario].opening(this.ctx);
  }
  get fields(): FreightFields {
    return this.collected;
  }
  get recordingDeclined(): boolean {
    return this.declinedRecording;
  }
  get transcript(): readonly TranscriptTurn[] {
    return this.history;
  }
  /** Arama nasıl bitti? Hat kapandıysa yarım kalan bilgi INCOMPLETE olarak saklanır. */
  get outcome(): FreightOutcome {
    return this.ended ?? (this.customerSpoke ? 'INCOMPLETE' : 'NO_ANSWER');
  }

  recordOpening(): void {
    this.push('agent', this.opening);
  }

  missing(): FreightFieldKey[] {
    return SCENARIOS[this.ctx.scenario]
      .required(this.collected, this.ctx)
      .filter((k) => this.collected[k] === undefined && !(k === 'callbackPhone' && this.phoneAsks >= MAX_PHONE_ASKS));
  }

  /**
   * Son cevap söylenmedi (karşı taraf konuşmaya devam etti) → o turun KARARLARINI geri al.
   * Alınan bilgiler kalır. "Beni aramayın" hiçbir zaman geri alınmaz.
   */
  replyDropped(): boolean {
    if (!this.undo || this.ended === 'OPT_OUT') return false;
    this.undo();
    this.undo = null;
    return true;
  }

  async handle(userText: string): Promise<FreightTurnDecision> {
    if (this.ended) return this.say('İyi günler.', true);
    const { lastReadback, readbacks, askedCallbackTime, silence } = this;
    this.undo = () => {
      Object.assign(this, { lastReadback, readbacks, askedCallbackTime, silence, ended: null });
      this.history.pop(); // her tur tam olarak bir robot cümlesiyle biter
    };
    const def = SCENARIOS[this.ctx.scenario];

    if (!userText.trim() || userText === SILENCE_TEXT) {
      this.silence++;
      if (this.silence >= MAX_SILENCE) {
        this.ended = this.outcome;
        return this.say('Sesinizi alamıyorum, sonra tekrar arayalım. İyi günler.', true);
      }
      return this.say('Sesim size ulaşıyor mu?');
    }
    this.silence = 0;
    this.customerSpoke = true;
    this.push('customer', userText);
    if (++this.turns > MAX_TURNS) return this.finish('HUMAN_NEEDED');

    let out: FreightLLMReply;
    try {
      out = await this.llm.respond({
        ctx: this.ctx,
        systemPrompt: buildFreightPrompt(this.ctx, this.collected, this.missing(), this.lastReadback !== null),
        history: this.history,
      });
      this.llmErrors = 0;
    } catch (err) {
      logger.error({ err, callId: this.ctx.callId }, 'freight llm failed');
      if (++this.llmErrors >= MAX_LLM_ERRORS) return this.finish('HUMAN_NEEDED');
      return this.say('Kusura bakmayın, tam duyamadım. Tekrar eder misiniz?');
    }

    const usage = out.usage ? { usage: out.usage } : {};
    return { ...this.decide(out, userText, def), ...usage };
  }

  private decide(
    out: FreightLLMReply,
    userText: string,
    def: (typeof SCENARIOS)[keyof typeof SCENARIOS],
  ): FreightTurnDecision {
    const before = this.collected;
    // Yanlış duyulmuş plaka/telefon/fiyat kaydedilmez, nazikçe yeniden sorulur.
    const fresh = { ...out.fields };
    // "195 mi? Tamam" karşı teklif değildir: bizim fiyatımızı tekrar etmiştir.
    if (fresh.counterOfferTRY === this.ctx.approvedPriceTRY) delete fresh.counterOfferTRY;
    const check = checkFields({ ...before, ...fresh }, fresh, this.rejected);
    this.collected = check.fields;
    const changed = CRITICAL.some((k) => before[k] !== undefined && before[k] !== this.collected[k]);
    if (changed) this.lastReadback = null;

    // Şemada olsa da bu senaryoya ait olmayan sinyali yok say.
    const signal = def.signals.includes(out.signal) ? out.signal : 'CONTINUE';
    switch (signal) {
      case 'OPT_OUT':
        return this.finish('OPT_OUT');
      case 'WRONG_PERSON':
        return this.finish('WRONG_PERSON');
      case 'HUMAN':
        return this.finish('HUMAN_NEEDED');
      case 'NOT_INTERESTED':
        // Karşı teklif veren müşteri "reddetti" değildir; yetkili karar versin.
        return this.finish(this.collected.counterOfferTRY ? 'HUMAN_NEEDED' : 'NOT_INTERESTED');
      case 'CALLBACK':
        if (!this.collected.callbackAt && !this.askedCallbackTime) {
          this.askedCallbackTime = true;
          return this.say('Tabii, sizi ne zaman arayalım?');
        }
        return this.finish('CALLBACK');
      case 'RECORDING_DECLINED':
        this.declinedRecording = true;
        break;
      default:
        break;
    }
    if (this.collected.counterOfferTRY && this.ctx.scenario === 'CUSTOMER_QUOTE') {
      return this.finish('HUMAN_NEEDED');
    }
    if (this.collected.accepted === false) return this.finish('NOT_INTERESTED');

    if (check.question) return this.say(check.question);

    const missing = this.missing();
    // Formdan her bilgi dolu geldiyse bile İLK cümlede yük okunmaz: önce neden
    // aradığını söyle ve doğru kişiyle konuştuğunu anla.
    const tooEarly = this.ctx.scenario === 'CUSTOMER_INTAKE' && this.turns === 1;
    if (missing.length === 0 && !tooEarly) {
      const summary = def.readback(this.collected, this.ctx);
      const reworded = plain(summary) !== plain(this.lastReadback ?? '') && this.readbacks < MAX_READBACKS;
      if (this.lastReadback === null || reworded) {
        this.lastReadback = summary;
        this.readbacks++;
        return this.say(summary);
      }
      if (signal === 'COMPLETE') {
        return this.finish(this.collected.trackingStatus === 'PROBLEM' ? 'HUMAN_NEEDED' : 'COMPLETED');
      }
    } else if (signal === 'COMPLETE' && missing.length > 0) {
      // Erken bitirme denemesi: eksik bilgiyi sor.
      if (missing[0] === 'callbackPhone') this.phoneAsks++;
      return this.say(QUESTIONS[missing[0]!] ?? 'Bir bilgi daha rica edeceğim.');
    }

    const allowed = [
      this.collected.priceTRY,
      this.collected.counterOfferTRY,
      this.ctx.scenario === 'CUSTOMER_QUOTE' ? this.ctx.approvedPriceTRY : null,
      ...moneyMentions(userText),
      // Nakliyeci "yüz yetmiş" dediyse robot "170 bin TL mi?" diye sorabilmeli.
      ...(this.ctx.scenario === 'CARRIER_OFFER'
        ? this.history.filter((t) => t.speaker === 'customer').flatMap((t) => [...moneyMentions(t.text), ...bareThousands(t.text)])
        : []),
    ];
    const polished = polishSay(out.say, this.lastAgentLine());
    if (!polished || !pricesAllowed(polished, allowed)) {
      if (polished) logger.warn({ callId: this.ctx.callId }, 'freight: yetkisiz fiyat cümlesi engellendi');
      const next = missing[0] ? QUESTIONS[missing[0]] : undefined;
      return this.say(
        `${polished ? 'Fiyat konusunda ben rakam veremiyorum, yetkilimiz size net bilgi verecek. ' : ''}${next ?? 'Başka eklemek istediğiniz bir şey var mı?'}`,
      );
    }
    return this.say(polished);
  }

  private lastAgentLine(): string | undefined {
    return this.history.filter((t) => t.speaker === 'agent').at(-1)?.text;
  }

  private finish(outcome: FreightOutcome): FreightTurnDecision {
    this.ended = outcome;
    const human = env.FREIGHT_HUMAN_PHONE;
    if (outcome === 'HUMAN_NEEDED' && human) {
      return { ...this.say('Sizi hemen yetkilimize bağlıyorum, hatta kalın lütfen.', true), transferTo: human };
    }
    const closings: Record<FreightOutcome, string> = {
      COMPLETED: SCENARIOS[this.ctx.scenario].closing,
      NOT_INTERESTED: 'Anladım, vakit ayırdığınız için teşekkür ederim. İyi günler.',
      CALLBACK: 'Not aldım, sizi tekrar arayacağız. İyi günler.',
      WRONG_PERSON: 'Rahatsız ettiğim için kusura bakmayın. İyi günler.',
      HUMAN_NEEDED: 'Konuyu yetkilimize iletiyorum, en kısa sürede sizi arayacak. İyi günler.',
      OPT_OUT: 'Anladım, sizi listemizden çıkarıyorum, bir daha aramayacağız. İyi günler.',
      INCOMPLETE: 'İyi günler.',
      NO_ANSWER: 'İyi günler.',
    };
    return this.say(closings[outcome], true);
  }

  private say(reply: string, shouldHangup = false): FreightTurnDecision {
    this.push('agent', reply);
    return { reply, shouldHangup };
  }

  private push(speaker: TranscriptTurn['speaker'], text: string): void {
    this.history.push({ speaker, text, at: new Date().toISOString() });
  }
}

/** Web formundan gelen yük bilgisi intake'te hazır başlar; sadece eksikler sorulur. */
function initialFields(ctx: FreightCallContext): FreightFields {
  // Kayıtlı arayana adını tekrar sorma.
  if (ctx.scenario === 'INBOUND' && ctx.contactName) return { contactName: ctx.contactName };
  if (ctx.scenario !== 'CUSTOMER_INTAKE') return {};
  const l = ctx.load;
  return {
    ...(ctx.contactName && { contactName: ctx.contactName }),
    ...(l?.pickup && { pickup: l.pickup }),
    ...(l?.dropoff && { dropoff: l.dropoff }),
    ...(l?.cargoType && { cargoType: l.cargoType }),
    ...(l?.vehicleType && { vehicleType: l.vehicleType }),
    ...(l?.tonnageTon && { tonnageTon: l.tonnageTon }),
    ...(l?.loadDate && { loadDate: l.loadDate }),
  };
}
