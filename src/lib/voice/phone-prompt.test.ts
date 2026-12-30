import { expect, it } from 'vitest';
import { phonePrompt } from './phone-prompt';

const wednesday = new Date(2026, 10, 25, 12);

it('tells the model the facts and the day', () => {
  const prompt = phonePrompt(['Open 9 to 5.', 'Closed Sunday.'], wednesday);
  expect(prompt).toContain('Open 9 to 5.\n\nClosed Sunday.');
  expect(prompt).toMatch(/Today is Wednesday,? 25 November 2026\.$/);
});

it('says so when it knows nothing', () => {
  expect(phonePrompt([], wednesday)).toContain('None have been given');
});

it('answers in the caller language when one is known', () => {
  const prompt = phonePrompt([], wednesday, 'Hindi');
  expect(prompt).toContain('THIS CALLER IS SPEAKING HINDI');
  expect(prompt).toContain('Reply in Hindi');
  expect(prompt).toContain('keep the same mix');
});

it('leaves the language rule alone when none is known', () => {
  expect(phonePrompt([], wednesday)).not.toContain('THIS CALLER IS SPEAKING');
});

it('replies in Tanglish, English letters, for Tamil and Tanglish callers', () => {
  for (const language of ['Tanglish', 'Tamil']) {
    const prompt = phonePrompt([], wednesday, language);
    expect(prompt).toContain('Always reply in Tanglish');
    expect(prompt).toContain('English letters');
    expect(prompt).toContain('never reply in Tamil script');
  }
});
