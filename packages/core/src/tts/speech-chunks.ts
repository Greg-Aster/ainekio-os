export interface SpeechChunkPolicy {
  preferredChars: number;
  maxChars: number;
  minTailChars: number;
  openingChars?: number;
}

const DEFAULT_SPEECH_CHUNK_POLICY: SpeechChunkPolicy = {
  preferredChars: 140,
  maxChars: 220,
  minTailChars: 48,
};

export const ROBOT_SPEECH_CHUNK_POLICY: SpeechChunkPolicy = {
  openingChars: 160,
  preferredChars: 260,
  maxChars: 380,
  minTailChars: 80,
};

function splitLongUnit(unit: string, preferredChars: number): string[] {
  const words = unit.split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let current = '';

  for (const word of words) {
    if (word.length > preferredChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let offset = 0; offset < word.length; offset += preferredChars) {
        chunks.push(word.slice(offset, offset + preferredChars));
      }
      continue;
    }

    const combined = current ? `${current} ${word}` : word;
    if (current && combined.length > preferredChars) {
      chunks.push(current);
      current = word;
    } else {
      current = combined;
    }
  }

  if (current) chunks.push(current);
  return chunks;
}

function sentenceUnits(
  paragraph: string,
  policy: SpeechChunkPolicy,
  clauseSplitChars = policy.maxChars,
): string[] {
  const sentences = paragraph
    .match(/.+?(?:[.!?]+["')\]]*(?=\s|$)|$)/g)
    ?.map(sentence => sentence.trim())
    .filter(Boolean) ?? [paragraph];
  const units: string[] = [];

  for (const sentence of sentences) {
    if (sentence.length <= clauseSplitChars) {
      units.push(sentence);
      continue;
    }

    const clauses = sentence
      .split(/(?<=[,;:])\s+/)
      .map(clause => clause.trim())
      .filter(Boolean);
    for (const clause of clauses) {
      if (clause.length <= policy.maxChars) units.push(clause);
      else units.push(...splitLongUnit(clause, policy.preferredChars));
    }
  }

  return units;
}

function chunkUnits(units: string[], policy: SpeechChunkPolicy): string[] {
  const chunks: string[] = [];
  let current = '';

  for (const unit of units) {
    const combined = current ? `${current} ${unit}` : unit;
    if (
      current
      && (
        combined.length > policy.maxChars
        || (current.length >= policy.minTailChars && combined.length > policy.preferredChars)
      )
    ) {
      chunks.push(current);
      current = unit;
    } else {
      current = combined;
    }

    if (current.length >= policy.preferredChars) {
      chunks.push(current);
      current = '';
    }
  }

  if (current) chunks.push(current);
  if (
    chunks.length > 1
    && chunks.at(-1)!.length < policy.minTailChars
    && chunks.at(-2)!.length + 1 + chunks.at(-1)!.length <= policy.maxChars
  ) {
    const tail = chunks.pop()!;
    chunks[chunks.length - 1] = `${chunks.at(-1)} ${tail}`;
  }
  return chunks;
}

function chunkParagraph(paragraph: string, policy: SpeechChunkPolicy): string[] {
  return chunkUnits(sentenceUnits(paragraph, policy), policy);
}

/**
 * Split speakable text into ordered, low-latency phrases. Paragraph boundaries
 * are always respected and long unpunctuated text is bounded by word length.
 */
export function splitSpeechText(
  text: string,
  policy: SpeechChunkPolicy = DEFAULT_SPEECH_CHUNK_POLICY,
): string[] {
  if (
    policy.preferredChars < 1
    || policy.maxChars < policy.preferredChars
    || policy.minTailChars < 1
  ) {
    throw new Error('Invalid speech chunk policy');
  }

  const paragraphs = text
    .replace(/\r\n?/g, '\n')
    .split(/\n[^\S\n]*\n+/)
    .map(paragraph => paragraph.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  if (paragraphs.length === 0) return [];

  // Release an opening phrase before grouping the remaining speech. Join very
  // short openings to the next phrase so a greeting does not finish playing
  // before the next chunk can be synthesized. Keep later tail merging separate.
  const openingChars = Math.min(policy.openingChars ?? 48, policy.preferredChars);
  if (policy.openingChars !== undefined && paragraphs[0]!.length <= openingChars) {
    return [
      paragraphs[0]!,
      ...paragraphs.slice(1).flatMap(paragraph => chunkParagraph(paragraph, policy)),
    ];
  }
  const openingUnits = sentenceUnits(paragraphs[0]!, policy, openingChars);
  let opening = openingUnits[0]!;
  let consumedUnits = 1;
  const nextPhrase = openingUnits[1];
  const minOpeningChars = policy.openingChars !== undefined ? Math.min(48, policy.minTailChars) : 20;
  if (opening.length < minOpeningChars && nextPhrase && opening.length + 1 + nextPhrase.length <= policy.maxChars) {
    opening = `${opening} ${nextPhrase}`;
    consumedUnits = 2;
  }
  const remainingUnits = openingUnits.slice(consumedUnits);
  return [
    opening,
    ...(remainingUnits.length > 0 ? chunkUnits(remainingUnits, policy) : []),
    ...paragraphs.slice(1).flatMap(paragraph => chunkParagraph(paragraph, policy)),
  ];
}
