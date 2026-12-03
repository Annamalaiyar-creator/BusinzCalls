import { expect, it } from 'vitest';
import { naturalVoiceId, naturalVoiceURI } from './natural-voices';

it('resolves only known voices, and only for English', () => {
  const heart = naturalVoiceURI('af_heart');
  expect(naturalVoiceId(heart, 'en-IN')).toBe('af_heart');
  expect(naturalVoiceId(heart, 'ta-IN')).toBeNull();
  expect(naturalVoiceId(naturalVoiceURI('nope'), 'en-US')).toBeNull();
  expect(naturalVoiceId('Samantha', 'en-US')).toBeNull();
  expect(naturalVoiceId(null, 'en-US')).toBeNull();
});
