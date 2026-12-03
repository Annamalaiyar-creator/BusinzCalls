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
