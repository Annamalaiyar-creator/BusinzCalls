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
