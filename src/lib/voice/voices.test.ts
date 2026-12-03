import { expect, it } from 'vitest';
import { pickVoice, rankVoices } from './voices';

const v = (name: string, lang: string, localService = true) => ({
  name,
  lang,
  localService,
  voiceURI: name,
});
const MAC = [
  v('Rishi', 'en-IN'),
  v('Albert', 'en-US'),
  v('Grandma (English (United States))', 'en-US'),
  v('Samantha', 'en-US'),
  v('Vani', 'ta-IN'),
  v('Google US English', 'en-US', false),
];
const best = (lang: string, uri: string | null = null, all = MAC) =>
  pickVoice(all, lang, uri)?.name;

it('never picks a novelty voice just because it is listed first', () => {
  expect(best('en-US')).toBe('Samantha');
  expect(rankVoices(MAC, 'en-US').map((x) => x.name)).not.toContain('Albert');
  const grandma = MAC[2];
  expect(rankVoices(MAC, 'en-US')).not.toContain(grandma);
  expect(best('en-US', null, [grandma])).toBe(grandma.name);
  expect(best('en-US', null, [v('Albert', 'en-US')])).toBeUndefined();
});

it('matches the accent and prefers better installed voices', () => {
  expect(best('en-IN')).toBe('Rishi');
  expect(best('ta-IN')).toBe('Vani');
  expect(best('ko-KR')).toBeUndefined();
  expect(best('en-US', null, [...MAC, v('Zoe (Premium)', 'en_US')])).toBe(
    'Zoe (Premium)'
  );
});

it('honours a choice only while it fits the language', () => {
  expect(best('en-US', 'Google US English')).toBe('Google US English');
  expect(best('ta-IN', 'Google US English')).toBe('Vani');
  expect(best('en-US', 'gone')).toBe('Samantha');
});
