import { describe, expect, it } from 'vitest';
import { createSpeechFilter } from './speech-filter';

function run(text: string, size: number) {
  const f = createSpeechFilter();
  let out = '';
  for (let i = 0; i < text.length; i += size)
    out += f.push(text.slice(i, i + size));
  out += f.flush();
  return { out, ...f.state };
}

describe('createSpeechFilter', () => {
  it.each([1, 2, 3, 7, 100])('hides markers at chunk size %i', (size) => {
    expect(run('<think>secret. [[HANDOFF]]</think>Hello.', size)).toEqual({
      out: 'Hello.',
      handoff: false,
      thought: true,
    });
    expect(run('Sorry. [[HANDOFF]]', size)).toEqual({
      out: 'Sorry. ',
      handoff: true,
      thought: false,
    });
    expect(run('a < b [[x]] done', size).out).toBe('a < b [[x]] done');
  });

  it('never speaks an unfinished thought', () => {
    expect(run('<think>still going', 4).out).toBe('');
  });
});
