import pc from 'picocolors';
import type { Suggestion } from '../types.js';

export function truncateLabel(text: string, max = 60): string {
  return text.length > max ? text.slice(0, max - 3) + '...' : text;
}

export function displaySuggestions(suggestions: Suggestion[], indent: string, bodyIndent = indent): void {
  for (const s of suggestions) {
    const full = s.body ? `${s.message}\n${bodyIndent}${pc.dim(s.body)}` : s.message;
    console.log(`${indent}${pc.cyan(`${s.index}.`)} ${full}`);
  }
}
