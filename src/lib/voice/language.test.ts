import { describe, expect, it } from 'vitest';
import {
  AUTO_LANGUAGE,
  classifyCallerSpeech,
  isEnglishTag,
  languageForTag,
  languageFromWhisper,
  speechCode,
} from './language';

describe('languageFromWhisper', () => {
  it('maps the names Whisper reports to a language tag and name', () => {
    expect(languageFromWhisper('tamil')).toEqual({
      tag: 'ta-IN',
      name: 'Tamil',
    });
    expect(languageFromWhisper('Hindi')).toEqual({
      tag: 'hi-IN',
      name: 'Hindi',
    });
    expect(languageFromWhisper(' english ')).toEqual({
      tag: 'en-US',
      name: 'English',
    });
  });

  it('returns null for languages we do not support, or none', () => {
    expect(languageFromWhisper('klingon')).toBeNull();
    expect(languageFromWhisper('')).toBeNull();
    expect(languageFromWhisper(null)).toBeNull();
  });
});

describe('speechCode', () => {
  it('gives the code the server speech service takes', () => {
    expect(speechCode('ta-IN')).toBe('ta');
    expect(speechCode('pt-BR')).toBe('pt');
    expect(speechCode('zh-CN')).toBe('zh-CN');
  });

  it('is null for tags we do not support', () => {
    expect(speechCode('xx-XX')).toBeNull();
    expect(speechCode(AUTO_LANGUAGE)).toBeNull();
  });
});

describe('languageForTag', () => {
  it('names a supported tag and rejects others', () => {
    expect(languageForTag('te-IN')?.name).toBe('Telugu');
    expect(languageForTag('te')).toBeNull();
  });
});

describe('isEnglishTag', () => {
  it('recognises every English variant', () => {
    expect(isEnglishTag('en-US')).toBe(true);
    expect(isEnglishTag('en-IN')).toBe(true);
    expect(isEnglishTag('ta-IN')).toBe(false);
  });
});

describe('classifyCallerSpeech', () => {
  it('keeps Tamil script as Tamil', () => {
    expect(classifyCallerSpeech('வணக்கம், எவ்வளவு?', 'english')).toBe('tamil');
  });

  it('reads Tamil in English letters as Tanglish, even when Whisper says Hindi', () => {
    expect(
      classifyCallerSpeech('enna da epdi irukinga romba nandri', 'hindi')
    ).toBe('tanglish');
    expect(classifyCallerSpeech('venum konjam illa', 'english')).toBe(
      'tanglish'
    );
  });

  it('keeps real Hindi as Hindi', () => {
    expect(classifyCallerSpeech('kya aap ka naam kya hai', 'hindi')).toBe(
      'hindi'
    );
  });

  it('keeps English as English when there are no Tamil or Hindi words', () => {
    expect(classifyCallerSpeech('how much is the price', 'english')).toBe(
      'english'
    );
  });
});
