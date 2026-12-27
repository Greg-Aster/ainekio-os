/**
 * Canonical speech-text normalizer shared across server-side synthesis
 * (`/api/tts`, `/api/tts-stream`, `KokoroService`, `PiperService`, `KiolecService`)
 * and robot speaker delivery (`robot-speech.ts`).
 *
 * Strips non-speakable model reasoning tags (including unclosed `<think>` tails),
 * markdown/code formatting, HTML tags, and non-phonemic Unicode emoji codepoints
 * while preserving ordinary numbers, paragraph boundaries, and multi-word snake_case tokens.
 */

const EMOJI_SEQUENCE_RE =
  /(?:[\u{1F1E6}-\u{1F1FF}]{2}|\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\uFE0F|\u200D\p{Extended_Pictographic})*|[#*0-9]\uFE0F?\u20E3|[\uFE0E\uFE0F\u200D])/gu;

export function normalizeSpeechText(text: string): string {
  if (!text) return '';
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<think>[\s\S]*$/gi, ' ')
    .replace(/<\/think>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')
    .replace(/~{1,2}([^~\n]+)~{1,2}/g, '$1')
    .replace(/(^|[^\p{L}\p{N}])_{1,3}([^_\n]+?)_{1,3}(?=$|[^\p{L}\p{N}])/gu, '$1$2')
    .replace(/([\p{L}\p{N}])_+([\p{L}\p{N}])/gu, '$1 $2')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^\s*>\s+/gm, '')
    .replace(/^\s*[-+*]\s+/gm, '')
    .replace(/<\/?[^>]+>/g, ' ')
    .replace(/[*`]+/g, ' ')
    .replace(/\/{2,}/g, ' ')
    .replace(EMOJI_SEQUENCE_RE, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ +([.,!?;:])/g, '$1')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
