import { describe, expect, it } from 'vitest';
import {
  csvCell,
  summarize,
  takeSentences,
  verdict,
  PAUSE_MS,
  SHORT_PAUSE_MS,
  endPauseMs,
  hasFinished,
  takeClause,
  stoppedSpeakingAt,
} from './voice-test';

describe('takeSentences', () => {
  it('returns complete sentences and keeps the rest', () => {
    expect(takeSentences('Hi there! How are you? I am')).toEqual({
      sentences: ['Hi there!', 'How are you?'],
      rest: 'I am',
    });
  });
  it('does not split decimals, domains or titles', () => {
    expect(
      takeSentences('It is 3.5 at example.com for Dr. Lee').sentences
    ).toEqual([]);
  });
  it('handles CJK and Devanagari stops', () => {
    expect(takeSentences('你好。नमस्ते। x').sentences).toEqual([
      '你好。',
      'नमस्ते।',
    ]);
  });
});

describe('summarize', () => {
  it('ignores unanswered turns', () => {
    expect(summarize([null])).toBeNull();
    expect(summarize([3000, 1000, null, 2000])).toEqual({
      count: 3,
      medianMs: 2000,
      worstMs: 3000,
      withinMax: 2 / 3,
    });
    expect(summarize([1000, 2000])?.medianMs).toBe(1500);
  });
});

it('grades response time', () => {
  expect([1000, 2000, 2001].map(verdict)).toEqual(['good', 'ok', 'slow']);
});

it('quotes CSV and neutralises formulas', () => {
  expect(csvCell('=1+1')).toBe('"\'=1+1"');
  expect(csvCell('a "b"')).toBe('"a ""b"""');
  expect(csvCell(5)).toBe('5');
  expect(csvCell(null)).toBe('""');
});

it('waits longer when the sentence sounds unfinished', () => {
  expect(endPauseMs('can I cancel', 'en-IN')).toBe(SHORT_PAUSE_MS);
  expect(endPauseMs('I want to', 'en-US')).toBe(PAUSE_MS);
  expect(endPauseMs('नमस्ते', 'hi-IN')).toBe(PAUSE_MS);
});

it('never makes the wait look shorter than it was', () => {
  expect(stoppedSpeakingAt(5000, 4600)).toBe(4600);
  expect(stoppedSpeakingAt(5000, 5300)).toBe(5000);
  expect(stoppedSpeakingAt(5000, 1000)).toBe(5000);
  expect(stoppedSpeakingAt(5000, 0)).toBe(5000);
});

it('splits off an opening clause only at a real pause', () => {
  expect(takeClause("That's concerning, I can help")).toEqual({
    clause: "That's concerning,",
    rest: 'I can help',
  });
  expect(takeClause('Sorry to hear that - can you').clause).toBe(
    'Sorry to hear that -'
  );
  expect(takeClause('I can help if you like')).toEqual({
    clause: 'I can help',
    rest: 'if you like',
  });
  expect(takeClause('A well-known issue here').clause).toBe('');
  for (const text of ['It costs about 1,000 rupees', 'Hi, there', 'We can do,'])
    expect(takeClause(text)).toEqual({ clause: '', rest: text });
  expect(takeClause('It is done today. Well, good').clause).toBe('');
});

it('ends the turn on real silence, not on late-arriving words', () => {
  // Quiet for 700 ms by the microphone, words settled.
  expect(hasFinished(5000, 4650, 4250, 700)).toBe(true);
  // Words only just arrived, so more may follow.
  expect(hasFinished(5000, 4900, 4200, 700)).toBe(false);
  // Still making sound.
  expect(hasFinished(5000, 4400, 4950, 700)).toBe(false);
  // A noisy room can't hold it back forever.
  expect(hasFinished(5000, 3800, 4990, 700)).toBe(true);
  // The microphone missed them: go by the words.
  expect(hasFinished(5000, 4400, 0, 700)).toBe(false);
  expect(hasFinished(5000, 4300, 1000, 700)).toBe(true);
});
