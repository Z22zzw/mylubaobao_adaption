// 把流式回复切成适合逐段合成语音的小段：优先在句末断开，首段允许在逗号处断开。
const WORD = /[\p{L}\p{N}]/u;
const DIGIT = new RegExp('\\p{Nd}', 'u');
const SENTENCE_END = /[。！？!?]/u;
const SOFT_BREAK = /[，；]/u;
const STRONG_OR_SOFT = /[。，；]/u;
const OPENING_QUOTE = /[\p{Ps}\p{Pi}]/u;
const MIN_FIRST_SOFT_LENGTH = 8;

type Boundary = { end: number; mayJoinNumber: boolean; nextOpening: number | null };

export function createAgentSpeechSegments() {
  let buffer = '';
  let cursor = 0;
  let wordCount = 0;
  let previous = '';
  let boundary: Boundary | null = null;
  let firstSegment = true;
  let closed = false;

  return {
    push(delta: string): string[] {
      if (closed) return [];
      buffer += delta;
      const segments: string[] = [];
      while (cursor < buffer.length) {
        const code = buffer.codePointAt(cursor)!;
        if (code >= 0xd800 && code <= 0xdbff && cursor + 1 === buffer.length) break;
        const char = String.fromCodePoint(code);
        if (WORD.test(char)) {
          if (boundary) {
            if (!(boundary.mayJoinNumber && boundary.end === cursor && DIGIT.test(char))) {
              const cut = boundary.nextOpening ?? cursor;
              segments.push(buffer.slice(0, cut));
              buffer = buffer.slice(cut);
              cursor = 0;
              wordCount = 0;
              previous = '';
              boundary = null;
              firstSegment = false;
              continue;
            }
            boundary = null;
          }
          wordCount += 1;
        } else if (boundary) {
          if (boundary.nextOpening === null && OPENING_QUOTE.test(char)) boundary.nextOpening = cursor;
        } else if (wordCount && (SENTENCE_END.test(char) ||
            (firstSegment && wordCount >= MIN_FIRST_SOFT_LENGTH && SOFT_BREAK.test(char)))) {
          boundary = {
            end: cursor + char.length,
            mayJoinNumber: STRONG_OR_SOFT.test(char) && DIGIT.test(previous),
            nextOpening: null,
          };
        }
        previous = char;
        cursor += char.length;
      }
      return segments;
    },
    finish(): string[] {
      closed = true;
      const rest = buffer;
      buffer = '';
      return WORD.test(rest) ? [rest] : [];
    },
  };
}
