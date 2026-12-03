/** Fixed lines, rendered before the call so they can play at once. */
export const GREETING = 'Hi, thanks for calling. How can I help you today?';
const HELLO = 'Hi there! What can I help you with?';
const HEARD = 'Yes, I can hear you. How can I help?';
const WELCOME = "You're welcome. Is there anything else I can help with?";
export const FILLERS = ['Okay, let me see.', 'Sure, one moment.'];

const CANT_SEE =
  "I can't see that from here, but I can ask a colleague to call you back.";
export const NO_DETAIL =
  "I don't have that detail with me. Would you like a colleague to call you back?";
export const COLLEAGUE = "Of course, I'll ask a colleague to call you back.";
export const SORRY_COLLEAGUE =
  "I'm sorry about that. I'll ask a colleague to call you back.";

export const PHRASES = [
  GREETING,
  HELLO,
  HEARD,
  WELCOME,
  ...FILLERS,
  CANT_SEE,
  COLLEAGUE,
  // As the answer is cut up for speaking.
  ...[NO_DETAIL, SORRY_COLLEAGUE].flatMap((line) => line.split(/(?<=\.)\s+/)),
];

/** The caller plainly asks for a person; small models argue instead. */
export function wantsPerson(text: string, lang: string): boolean {
  return (
    lang.startsWith('en') &&
    /^(please |can i |could i |may i |i want to |i would like to |i'd like to |i need to |let me |can you |could you )*(please )?(talk|speak|connect me|transfer me|put me through)( please)? (to|with) (a |an |some |the |your )*(real |actual |live )?(person|human|human being|agent|someone|somebody|representative|manager)( please)?$/.test(
      plainWords(text)
    )
  );
}

/** Same words regardless of case and punctuation. */
export function plainWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The reply to small talk that needs no AI; null for everything else. */
export function instantReply(text: string, lang: string): string | null {
  if (!lang.startsWith('en')) return null;
  const said = plainWords(text);
  if (/^(hi|hello|hey|good (morning|afternoon|evening))( there)?$/.test(said))
    return HELLO;
  if (/^(hello )?(can you hear me|are you there|anyone there)$/.test(said))
    return HEARD;
  if (/^(ok |okay )?(thanks|thank you)( so much| very much)?$/.test(said))
    return WELCOME;
  if (asksStatus(said)) return CANT_SEE;
  return null;
}

/** The caller's own order, repair or payment: nothing here can look it up. */
function asksStatus(said: string): boolean {
  const thing =
    '(order|package|parcel|delivery|repair|phone|laptop|device|car|refund|payment|application|booking|appointment|report|results?)';
  return (
    new RegExp(
      `^(hi |hello )?(so )?(is|are|has|have) my ${thing} (been )?(ready|done|finished|fixed|repaired|shipped|delivered|arrived|confirmed|approved|processed|received|sent)( yet| now| today)?$`
    ).test(said) ||
    new RegExp(`^(hi |hello )?where (is|are) my ${thing}$`).test(said) ||
    new RegExp(`status of my ${thing}$`).test(said)
  );
}
