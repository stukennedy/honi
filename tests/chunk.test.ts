import { describe, expect, it } from 'bun:test';
import { chunkText } from '../src/chunk.js';

describe('maxChars is a hard limit', () => {
  it('holds when only maxChars is set, below the default target', () => {
    const chunks = chunkText('x'.repeat(900), { maxChars: 300 });
    expect(chunks.map((c) => c.text.length)).toEqual([300, 300, 300]);
  });

  it('holds when targetChars is set above it', () => {
    const text = Array.from({ length: 10 }, (_, i) => `Paragraph ${i} is here.`).join('\n\n');
    expect(chunkText(text, { targetChars: 500, maxChars: 60 }).every((c) => c.text.length <= 60)).toBe(true);
  });

  it('still grows the default maximum to fit a larger target', () => {
    const text = Array.from({ length: 100 }, (_, i) => `Paragraph ${i} about opening hours.`).join('\n\n');
    expect(chunkText(text, { targetChars: 3000 }).length).toBe(2);
  });
});
