import { HANDOFF_SENTINEL } from './defaults';

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';

/** Length of the longest suffix of `text` that could still grow into `marker`. */
function partialTail(text: string, marker: string): number {
  for (let n = Math.min(marker.length - 1, text.length); n > 0; n--) {
    if (marker.startsWith(text.slice(-n))) return n;
  }
  return 0;
}

/**
 * Turns raw streamed model output into text that is safe to speak. Removes
 * inline `<think>` blocks and the handoff marker even when they are split
 * across chunks, by holding back anything that might be the start of one.
 */
export function createSpeechFilter() {
  let buffer = '';
  let thinking = false;
  const state = { handoff: false, thought: false };

  function drain(final: boolean): string {
    let out = '';
    for (;;) {
      if (thinking) {
        const end = buffer.indexOf(THINK_CLOSE);
        if (end === -1) {
          const keep = final ? 0 : partialTail(buffer, THINK_CLOSE);
          buffer = keep ? buffer.slice(-keep) : '';
          return out;
        }
        buffer = buffer.slice(end + THINK_CLOSE.length);
        thinking = false;
        continue;
      }
      const think = buffer.indexOf(THINK_OPEN);
      const handoff = buffer.indexOf(HANDOFF_SENTINEL);
      if (think !== -1 && (handoff === -1 || think < handoff)) {
        out += buffer.slice(0, think);
        buffer = buffer.slice(think + THINK_OPEN.length);
        thinking = true;
        state.thought = true;
        continue;
      }
      if (handoff !== -1) {
        out += buffer.slice(0, handoff);
        buffer = buffer.slice(handoff + HANDOFF_SENTINEL.length);
        state.handoff = true;
        continue;
      }
      const keep = final
        ? 0
        : Math.max(
            partialTail(buffer, THINK_OPEN),
            partialTail(buffer, HANDOFF_SENTINEL)
          );
      out += buffer.slice(0, buffer.length - keep);
      buffer = keep ? buffer.slice(-keep) : '';
      return out;
    }
  }

  return {
    state,
    push(chunk: string): string {
      buffer += chunk;
      return drain(false);
    },
    flush(): string {
      return drain(true);
    },
  };
}
