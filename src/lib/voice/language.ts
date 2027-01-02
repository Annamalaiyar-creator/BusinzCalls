/** Selected in Voice test to let each caller's own language decide. */
export const AUTO_LANGUAGE = 'auto';

interface Language {
  /** Name Whisper reports in `language`, lowercase English. */
  whisper: string;
  /** BCP-47 tag, used for voices and the speech recognizer. */
  tag: string;
  /** How the language is named in the reply prompt. */
  name: string;
}

/**
 * Languages a caller can speak and be answered in. Anything Whisper reports
 * outside this list keeps the previous language rather than guessing.
 */
const LANGUAGES: readonly Language[] = [
  { whisper: 'english', tag: 'en-US', name: 'English' },
  { whisper: 'tamil', tag: 'ta-IN', name: 'Tamil' },
  { whisper: 'tanglish', tag: 'ta-IN', name: 'Tanglish' },
  { whisper: 'hindi', tag: 'hi-IN', name: 'Hindi' },
  { whisper: 'telugu', tag: 'te-IN', name: 'Telugu' },
  { whisper: 'malayalam', tag: 'ml-IN', name: 'Malayalam' },
  { whisper: 'kannada', tag: 'kn-IN', name: 'Kannada' },
  { whisper: 'marathi', tag: 'mr-IN', name: 'Marathi' },
  { whisper: 'bengali', tag: 'bn-IN', name: 'Bengali' },
  { whisper: 'gujarati', tag: 'gu-IN', name: 'Gujarati' },
  { whisper: 'punjabi', tag: 'pa-IN', name: 'Punjabi' },
  { whisper: 'urdu', tag: 'ur-PK', name: 'Urdu' },
  { whisper: 'spanish', tag: 'es-ES', name: 'Spanish' },
  { whisper: 'portuguese', tag: 'pt-BR', name: 'Portuguese' },
  { whisper: 'french', tag: 'fr-FR', name: 'French' },
  { whisper: 'german', tag: 'de-DE', name: 'German' },
  { whisper: 'italian', tag: 'it-IT', name: 'Italian' },
  { whisper: 'dutch', tag: 'nl-NL', name: 'Dutch' },
  { whisper: 'russian', tag: 'ru-RU', name: 'Russian' },
  { whisper: 'turkish', tag: 'tr-TR', name: 'Turkish' },
  { whisper: 'arabic', tag: 'ar-SA', name: 'Arabic' },
  { whisper: 'indonesian', tag: 'id-ID', name: 'Indonesian' },
  { whisper: 'vietnamese', tag: 'vi-VN', name: 'Vietnamese' },
  { whisper: 'thai', tag: 'th-TH', name: 'Thai' },
  { whisper: 'japanese', tag: 'ja-JP', name: 'Japanese' },
  { whisper: 'korean', tag: 'ko-KR', name: 'Korean' },
  { whisper: 'chinese', tag: 'zh-CN', name: 'Chinese' },
];

/** The language Whisper reported, or null when it isn't one we support. */
export function languageFromWhisper(name: string | null | undefined): {
  tag: string;
  name: string;
} | null {
  const key = (name ?? '').trim().toLowerCase();
  const found = LANGUAGES.find((l) => l.whisper === key);
  return found ? { tag: found.tag, name: found.name } : null;
}

/** The language for a BCP-47 tag we support, or null. */
export function languageForTag(
  tag: string
): { tag: string; name: string } | null {
  const found = LANGUAGES.find((l) => l.tag === tag);
  return found ? { tag: found.tag, name: found.name } : null;
}

export function isEnglishTag(tag: string): boolean {
  return tag.toLowerCase().startsWith('en');
}

/** The code the speech service takes for a supported tag, or null. */
export function speechCode(tag: string): string | null {
  const found = languageForTag(tag);
  if (!found) return null;
  return found.tag.startsWith('zh') ? 'zh-CN' : found.tag.split('-')[0];
}

/** Tamil written in English letters, as people type and speak it. */
const TAMIL_LATIN = new Set(
  `enna ennanga epdi eppdi eppadi irukinga irukeenga iruku irukku iruka irukka
   illa illai illainga illaama venum vendum venama venda konjam konjo romba
   nandri sollunga sollu solunga solluren solren panna pannalam pannunga panunga
   panniten pannuvom panren panra enga eppo epa yaar yaaru ippo ipo appo apo
   da di sari seri vanakkam unga ungal ungaluku ungaloda enakku enaku naan nee
   neenga paakalam paaru paakren kedaikuma evlo evalo evvalavu aama aamaa aam
   illaiya kandippa mudiyum mudiyathu mudiyala theriyum theriyadhu theriyala
   therla thevai vaanga vanga vaa ille kekkuthu kekkudha kekkala kekkuma kelunga
   pesalam pesunga aagum aachu ponga po naalaiku nalaiku innaiku inaiku ippove
   nalla nallaruku paravailla puriyudhu puriyala purinjaa kudunga kudu anuppunga
   anupu varum varala varren ethu yen yennapa`.split(/\s+/)
);

/** Hindi written in English letters. */
const HINDI_LATIN = new Set(
  `kya kyun kaise hai hain nahi nahin aap aapka mujhe mera mere kab kaha
   kitna chahiye theek accha bhai ji hoga karna bolo batao kyunki`.split(/\s+/)
);

/**
 * The language the caller really spoke, from the words Whisper wrote. Whisper
 * often reports Tamil in English letters as Hindi or English, so the words
 * decide when they clearly say so. Returns a Whisper-style name, or
 * "tanglish" for Tamil in English letters.
 */
export function classifyCallerSpeech(
  text: string,
  whisperLanguage: string | null | undefined
): string | null {
  const reported = (whisperLanguage ?? '').trim().toLowerCase() || null;
  if (/[\u0B80-\u0BFF]/.test(text)) return 'tamil';
  if (/[\u0900-\u097F]/.test(text)) return 'hindi';

  const words = text
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  const tamil = words.filter((w) => TAMIL_LATIN.has(w)).length;
  const hindi = words.filter((w) => HINDI_LATIN.has(w)).length;

  if (tamil >= 2 && tamil > hindi) return 'tanglish';
  if (tamil === 1 && hindi === 0 && words.length <= 5) return 'tanglish';
  if (hindi >= 2 && hindi > tamil) return 'hindi';
  // On short noisy phone clips, Whisper sometimes guesses unrelated languages
  // (e.g. Spanish/Indonesian/Malay). Only pass through supported Indian/English tags.
  if (
    reported &&
    !['english', 'tamil', 'tanglish', 'hindi', 'telugu', 'malayalam', 'kannada'].includes(
      reported
    ) &&
    words.length <= 6
  ) {
    return 'english';
  }
  return reported;
}

/** Tamil in English letters, named for the reply. */
export const TANGLISH = 'tanglish';
