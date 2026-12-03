import { expect, it } from 'vitest';
import { instantReply, plainWords, wantsPerson } from './phrases';

it.each(['Hi', 'hello there', 'Good morning.', 'Can you hear me?', 'Thanks!'])(
  'answers small talk at once: %s',
  (text) => expect(instantReply(text, 'en-IN')).toBeTruthy()
);

it.each([
  'Hi, how much is delivery?',
  'Thanks but it broke',
  '',
  'hello world',
])('leaves anything with a request to the AI: %s', (text) =>
  expect(instantReply(text, 'en-US')).toBeNull()
);

it('only knows English lines', () => {
  expect(instantReply('hello', 'hi-IN')).toBeNull();
});

it('compares words, not punctuation', () => {
  expect(plainWords('Can I, cancel?')).toBe(plainWords('can i cancel'));
  expect(plainWords('नमस्ते जी')).not.toBe('');
});

it.each([
  'Can I talk to a real person?',
  'I want to speak to a human please',
  'Put me through to your manager',
])('recognises a request for a person: %s', (text) =>
  expect(wantsPerson(text, 'en-IN')).toBe(true)
);

it.each([
  'Can I talk to someone about my refund?',
  'Is there a person at the desk?',
  'How do I talk to a person?',
])('leaves other questions to the AI: %s', (text) =>
  expect(wantsPerson(text, 'en-IN')).toBe(false)
);

it.each([
  'Is my phone ready?',
  'Where is my order',
  'Has my refund been processed yet?',
  'What is the status of my booking?',
])('never lets the AI invent a status: %s', (text) =>
  expect(instantReply(text, 'en-US')).toMatch(/can't see that/)
);

it.each([
  'Is my phone covered by the warranty?',
  'How long will my repair take?',
  'Where is my order delivered from?',
])('still answers questions about the business: %s', (text) =>
  expect(instantReply(text, 'en-US')).toBeNull()
);
