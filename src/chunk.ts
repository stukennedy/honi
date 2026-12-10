export interface ChunkOptions {
  /** A chunk is closed once adding the next paragraph would pass this. Defaults to 1200 characters. */
  targetChars?: number;
  /** No chunk is longer than this. Defaults to 2000 characters. */
  maxChars?: number;
}

export interface TextChunk {
  seq: number;
  /** The nearest Markdown heading above the chunk, if any. */
  label: string;
  text: string;
}

const HEADING = /^#{1,6}\s+(.+?)\s*#*\s*$/;

function splitLong(paragraph: string, maxChars: number): string[] {
  if (paragraph.length <= maxChars) return [paragraph];
  const sentences = paragraph.match(/[^.!?\n]+(?:[.!?]+|\n|$)\s*/g) ?? [paragraph];
  const pieces: string[] = [];
  let current = '';
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) pieces.push(current.trim());
      current = '';
      for (let i = 0; i < sentence.length; i += maxChars) pieces.push(sentence.slice(i, i + maxChars).trim());
      continue;
    }
    if (current.length + sentence.length > maxChars) {
      pieces.push(current.trim());
      current = '';
    }
    current += sentence;
  }
  if (current.trim()) pieces.push(current.trim());
  return pieces.filter(Boolean);
}

/**
 * Split text into retrieval chunks on paragraph boundaries, never inside a
 * sentence unless the sentence alone passes `maxChars`. Each chunk carries
 * the heading it sits under, so a hit can be cited by section.
 */
export function chunkText(text: string, options: ChunkOptions = {}): TextChunk[] {
  const max = Math.max(1, options.maxChars ?? Math.max(2000, options.targetChars ?? 0));
  const target = Math.min(options.targetChars ?? 1200, max);
  const chunks: TextChunk[] = [];
  let label = '';
  let current: string[] = [];
  let currentLabel = '';
  let size = 0;

  const flush = () => {
    const body = current.join('\n\n').trim();
    if (body) chunks.push({ seq: chunks.length, label: currentLabel, text: body });
    current = [];
    size = 0;
  };

  for (const block of text.replace(/\r\n?/g, '\n').split(/\n\s*\n/)) {
    const paragraph = block.trim();
    if (!paragraph) continue;
    const heading = paragraph.split('\n', 1)[0].match(HEADING);
    let body = paragraph;
    if (heading) {
      flush();
      label = heading[1];
      body = paragraph.slice(paragraph.indexOf('\n') + 1 || paragraph.length).trim();
    }
    for (const piece of body ? splitLong(body, max) : []) {
      if (size > 0 && (size + piece.length + 2 > target || currentLabel !== label)) flush();
      if (size === 0) currentLabel = label;
      current.push(piece);
      size += piece.length + 2;
    }
  }
  flush();
  return chunks;
}
