import pc from 'picocolors';
import type { Suggestion } from '../types.js';

const LABEL_MAX_CHARS = 60;

export function truncateLabel(text: string): string {
  return text.length > LABEL_MAX_CHARS ? text.slice(0, LABEL_MAX_CHARS - 3) + '...' : text;
}

export function displaySuggestions(suggestions: Suggestion[], indent: string, bodyIndent = indent): void {
  for (const s of suggestions) {
    const full = s.body ? `${s.message}\n${bodyIndent}${pc.dim(s.body)}` : s.message;
    console.log(`${indent}${pc.cyan(`${s.index}.`)} ${full}`);
  }
}
