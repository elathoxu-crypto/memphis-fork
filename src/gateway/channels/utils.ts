/**
 * Shared utilities for gateway channels (Discord, Telegram, etc.)
 */

export function splitText(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  for (let i = 0; i < text.length; ) {
    let end = Math.min(i + maxLen, text.length);
    // Keep surrogate pairs together across chunk boundaries.
    if (end - i > 1 && (text.codePointAt(end - 1) ?? 0) > 0xffff) {
      end--;
    }
    chunks.push(text.slice(i, end));
    i = end;
  }
  return chunks;
}
