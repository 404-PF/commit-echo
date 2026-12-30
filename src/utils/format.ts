import pc from 'picocolors';
import type { Suggestion } from '../types.js';

const LABEL_MAX_CHARS = 60;

export function truncateLabel(text: string): string {
  const chars = Array.from(text);
  return chars.length > LABEL_MAX_CHARS ? chars.slice(0, LABEL_MAX_CHARS - 3).join('') + '...' : text;
}

export function buildSuggestionChoices(suggestions: Suggestion[]): { value: number; label: string }[] {
  return suggestions.map((s) => ({ value: s.index, label: truncateLabel(s.message) }));
}

export function findSelectedSuggestion(suggestions: Suggestion[], index: number): Suggestion | undefined {
  return suggestions.find((s) => s.index === index);
}

export function displaySuggestions(suggestions: Suggestion[], indent: string, bodyIndent = indent): void {
  for (const s of suggestions) {
    const full = s.body ? `${s.message}\n${bodyIndent}${pc.dim(s.body)}` : s.message;
    console.log(`${indent}${pc.cyan(`${s.index}.`)} ${full}`);
  }
}
