type Voice = Pick<
  SpeechSynthesisVoice,
  'name' | 'lang' | 'localService' | 'voiceURI'
>;

/** macOS joke voices, and its robotic ones that also do "Grandma". */
const NOVELTY =
  /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Deranged|Fred|Good News|Hysterical|Jester|Junior|Kathy|Organ|Ralph|Superstar|Trinoids|Whisper|Wobble|Zarvox)\b/i;
const ROBOTIC =
  /^(Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley|eSpeak)\b/i;
const PROFESSIONAL =
  /^(Ava|Zoe|Evan|Allison|Samantha|Rishi|Aman|Tara|Daniel|Serena|Karen|Moira|Tessa|Lekha|Vani|Yuna|Mónica|Luciana)\b/i;

const tag = (lang: string) => lang.replace('_', '-').toLowerCase();

function quality(name: string) {
  if (/premium/i.test(name)) return 40;
  if (/enhanced|natural|neural/i.test(name)) return 30;
  if (ROBOTIC.test(name)) return 0;
  return PROFESSIONAL.test(name) ? 20 : 10;
}

/**
 * Voices fit for a business call, best first. On-device voices come before
 * online ones, which are slower and send the text to the browser's maker.
 */
export function rankVoices<V extends Voice>(
  all: readonly V[],
  lang: string
): V[] {
  const want = tag(lang);
  const base = want.split('-')[0];
  const score = (v: V) =>
    (v.localService ? 1000 : 0) +
    quality(v.name) +
    (tag(v.lang) === want ? 15 : 0);
  const usable = all
    .filter((v) => tag(v.lang).split('-')[0] === base && !NOVELTY.test(v.name))
    .sort((a, b) => score(b) - score(a));
  const natural = usable.filter((v) => !ROBOTIC.test(v.name));
  // The robotic ones are better than silence, and nothing else.
  return natural.length > 0 ? natural : usable;
}

/** The chosen voice if it still exists and speaks `lang`, else the best. */
export function pickVoice<V extends Voice>(
  all: readonly V[],
  lang: string,
  voiceURI: string | null
): V | undefined {
  const ranked = rankVoices(all, lang);
  return ranked.find((v) => v.voiceURI === voiceURI) ?? ranked[0];
}
