import { accessSync, constants, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { StyleProfile, ChatMessage, TruncationInfo, Config, Suggestion } from '../types.js';
import { getErrorMessage, hasErrorCode } from '../utils/errors.js';

function buildStyleGuidance(profile: StyleProfile): string {
  if (profile.totalCommits === 0) {
    return 'No previous commit history available. Use a clear, concise style.';
  }

  const parts: string[] = [];

  parts.push(`- Keep the first line around ${profile.avgLength} characters.`);

  if (profile.imperativeRate >= 0.5) {
    parts.push('- Use imperative mood (e.g., "Add feature", not "Added feature").');
  }

  if (profile.sentenceCaseRate >= 0.5) {
    parts.push('- Start with a capital letter.');
  }

  if (profile.commonPrefixes.length > 0) {
    const topPrefix = profile.commonPrefixes[0];
    const rate = Math.round((profile.prefixRates[topPrefix] ?? 0) * 100);
    if (rate >= 30) {
      parts.push(`- The project commonly uses "${topPrefix}:" prefix. Match this convention.`);
    }
    if (profile.commonPrefixes.length > 1) {
      const prefixes = profile.commonPrefixes.slice(0, 3).join(', ');
      parts.push(`- Commonly used prefixes in this project: ${prefixes}.`);
    }
  }

  if (profile.usesScopeRate > 0.3) {
    parts.push('- Include a scope in parentheses when relevant (e.g., "feat(api): ...").');
  }

  if (profile.usesBodyRate > 0.3) {
    parts.push('- Include a body paragraph explaining motivation and context when the change is non-trivial.');
  } else if (profile.usesBodyRate < 0.1) {
    parts.push('- Keep commits to a single line. No body paragraph needed.');
  }

  return parts.join('\n');
}

export function buildSystemPrompt(profile: StyleProfile): string {
  return `You are an expert Git commit message assistant. Your purpose is to generate clear, concise, and informative commit messages that follow the conventions of the project.

Generate exactly 3 commit message options. Each option should:
1. Be a single line (50-72 characters preferred)
2. Use conventional commits format when appropriate
3. Clearly describe WHAT and WHY (not how)
4. Be distinct from each other in tone or focus

Style guidance from previous commits:
${buildStyleGuidance(profile)}

Format your response as a numbered list (1., 2., 3.) with each commit message on a separate line. Optionally, add a short body paragraph below a message if the change warrants explanation, separated by a blank line.`;
}

export function buildUserPrompt(diff: string): string {
  return `Generate 3 commit message suggestions for the following diff:\n\`\`\`diff\n${diff}\n\`\`\`\n\nReturn exactly 3 options as a numbered list.`;
}

/**
 * Variables available for substitution in custom prompt templates.
 */
export interface TemplateVars {
  diff: string;
  profile: string;
  branch: string;
  message: string;
}

/**
 * Substitute {{variables}} in a template string with the provided values.
 * Unknown variables are left as-is.
 */
export function substituteTemplateVars(template: string, vars: TemplateVars): string {
  return template.replace(
    /\{\{(diff|profile|branch|message)\}\}/g,
    (_match, key: keyof TemplateVars) => vars[key] ?? '',
  );
}

const SEPARATOR = '---';

/**
 * Strip stray `---` separator markers from a template part.
 * Used to keep separator markers out of the LLM input when a template side is
 * empty or repeats the marker. Returns an empty string when only markers remain.
 *
 * By default also strips a leading `---` marker. Pass `preserveLeading` for the
 * middle-separator branch, where a leading marker may be legitimate user
 * content (e.g. a diff header) rather than a stray separator.
 */
function stripSeparatorMarkers(part: string, preserveLeading = false): string {
  let result = part.trim();
  while (
    result === SEPARATOR ||
    (!preserveLeading && result.startsWith(`${SEPARATOR}\n`)) ||
    result.endsWith(`\n${SEPARATOR}`)
  ) {
    if (result === SEPARATOR) {
      result = '';
    } else if (!preserveLeading && result.startsWith(`${SEPARATOR}\n`)) {
      result = result.slice(SEPARATOR.length + 1).trim();
    } else {
      result = result.slice(0, -(SEPARATOR.length + 1)).trim();
    }
  }
  return result;
}

/**
 * Split raw template file content into system and user templates.
 * Pure: performs no I/O.
 */
function parseTemplateContent(raw: string): { systemTemplate?: string; userTemplate?: string } {
  const content = raw.replace(/\r\n?/g, '\n').trim();

  // A bare or leading marker marks an empty system side. Consume it before
  // searching for the real separator so a leading marker cannot leak into
  // the system prompt.
  if (content === SEPARATOR) {
    return { systemTemplate: undefined, userTemplate: undefined };
  }

  let body = content;
  let hadLeadingSeparator = false;
  if (body.startsWith(`${SEPARATOR}\n`)) {
    body = body.slice(SEPARATOR.length + 1);
    hadLeadingSeparator = true;
  }

  // Middle separator: "system\n---\nuser"
  const separatorIndex = body.indexOf(`\n${SEPARATOR}\n`);
  if (separatorIndex !== -1) {
    return {
      systemTemplate: body.slice(0, separatorIndex).trim() || undefined,
      // A leading marker after a real separator is legitimate user content;
      // only strip bare or trailing markers here.
      userTemplate: stripSeparatorMarkers(body.slice(separatorIndex + SEPARATOR.length + 2), true) || undefined,
    };
  }

  // Trailing separator: "system\n---"
  if (body.endsWith(`\n${SEPARATOR}`)) {
    return {
      systemTemplate: body.slice(0, -(SEPARATOR.length + 1)).trim() || undefined,
      userTemplate: undefined,
    };
  }

  // A leading separator with no other separator: the rest is the user prompt.
  if (hadLeadingSeparator) {
    return { systemTemplate: undefined, userTemplate: stripSeparatorMarkers(body) || undefined };
  }

  // No separator: the whole file is the system prompt.
  return { systemTemplate: content };
}

/**
 * Load a template file from disk. The file may contain a `---` separator
 * dividing the system prompt (above) from the user prompt (below). If there
 * is no separator the entire file content is treated as the system prompt.
 */
export async function loadTemplateFile(
  templatePath: string,
): Promise<{ systemTemplate?: string; userTemplate?: string }> {
  let raw: string;
  try {
    raw = await readFile(templatePath, 'utf-8');
  } catch (err) {
    const msg = getErrorMessage(err);
    throw new Error(`Failed to read template file "${templatePath}": ${msg}`);
  }
  return parseTemplateContent(raw);
}

export type TemplatePathStatus = 'missing' | 'not-file' | 'unreadable' | 'ok';

/**
 * Inspect a template path on disk. Readability is only checked when
 * `checkReadable` is true; stat failures other than ENOENT report `unreadable`.
 */
export function inspectTemplatePath(templatePath: string, checkReadable = true): TemplatePathStatus {
  let stats;
  try {
    stats = statSync(templatePath);
  } catch (error) {
    return hasErrorCode(error, 'ENOENT') ? 'missing' : 'unreadable';
  }
  if (!stats.isFile()) return 'not-file';
  if (checkReadable) {
    try {
      accessSync(templatePath, constants.R_OK);
    } catch {
      return 'unreadable';
    }
  }
  return 'ok';
}

/**
 * Resolve the system prompt to use.
 *
 * Priority: loaded template (file-based) > systemPromptTemplate (inline) > built-in.
 * When a template file is configured (loadedTemplate provided or templatePath
 * set), inline templates are ignored entirely: an empty file side falls
 * straight through to the built-in prompt.
 */
type LoadedTemplate = { systemTemplate?: string; userTemplate?: string };

async function resolvePromptSide(
  side: keyof LoadedTemplate,
  inlineTemplate: string | undefined,
  builtIn: () => string,
  vars: TemplateVars,
  config?: Config,
  loadedTemplate?: LoadedTemplate,
): Promise<string> {
  const file = loadedTemplate ?? (config?.templatePath ? await loadTemplateFile(config.templatePath) : undefined);
  if (file !== undefined) {
    const fileTemplate = file[side];
    // Empty file side falls through to built-in
    return fileTemplate ? substituteTemplateVars(fileTemplate, vars) : builtIn();
  }
  return inlineTemplate ? substituteTemplateVars(inlineTemplate, vars) : builtIn();
}

/**
 * Resolve the system prompt to use.
 *
 * Priority: loaded template (file-based) > systemPromptTemplate (inline) > built-in.
 * When a template file is configured (loadedTemplate provided or templatePath
 * set), inline templates are ignored entirely: an empty file side falls
 * straight through to the built-in prompt.
 */
export async function resolveSystemPrompt(
  profile: StyleProfile,
  vars: TemplateVars,
  config?: Config,
  loadedTemplate?: LoadedTemplate,
): Promise<string> {
  return resolvePromptSide(
    'systemTemplate',
    config?.systemPromptTemplate,
    () => buildSystemPrompt(profile),
    vars,
    config,
    loadedTemplate,
  );
}

/**
 * Resolve the user prompt to use.
 *
 * Priority: loaded template (file-based) > userPromptTemplate (inline) > built-in.
 * When a template file is configured (loadedTemplate provided or templatePath
 * set), inline templates are ignored entirely: an empty file side falls
 * straight through to the built-in prompt.
 */
export async function resolveUserPrompt(
  vars: TemplateVars,
  config?: Config,
  loadedTemplate?: LoadedTemplate,
): Promise<string> {
  return resolvePromptSide(
    'userTemplate',
    config?.userPromptTemplate,
    () => buildUserPrompt(vars.diff),
    vars,
    config,
    loadedTemplate,
  );
}

export async function resolvePrompts(
  profile: StyleProfile,
  vars: TemplateVars,
  config?: Config,
): Promise<[string, string]> {
  const loadedTemplate = config?.templatePath ? await loadTemplateFile(config.templatePath) : undefined;
  return Promise.all([
    resolveSystemPrompt(profile, vars, config, loadedTemplate),
    resolveUserPrompt(vars, config, loadedTemplate),
  ]);
}

/**
 * Return a description of available template variables for documentation.
 */
export function getAvailableTemplateVars(): string {
  return [
    '{{diff}}     - The git diff text',
    '{{profile}}  - The learned style profile summary',
    '{{branch}}   - Current git branch name',
    '{{message}}  - Previous commit message context',
  ].join('\n');
}

function truncationMarker(filesTruncated: number): string {
  if (filesTruncated === 0) return '\n[...truncated]';
  const fileWord = filesTruncated === 1 ? 'file' : 'files';
  return `\n[...truncated ${filesTruncated} ${fileWord}...]`;
}

function keepLeadingLines(
  section: string,
  budget: number,
  markerReserve: number,
): { text: string | null; consumed: number } {
  const partialLines: string[] = [];
  let consumed = 0;

  for (const line of section.split('\n')) {
    const lineCost = line.length + 1; // +1 for trailing newline
    if (lineCost > budget - consumed - markerReserve) break;
    partialLines.push(line);
    consumed += lineCost;
  }

  return {
    text: partialLines.length > 0 ? partialLines.join('\n') : null,
    consumed,
  };
}

function assembleTruncatedDiff(
  kept: string[],
  marker: string,
  maxSize: number,
  originalSize: number,
  filesAffected: number,
): { diff: string; info: TruncationInfo } {
  const content = kept.join('\n');
  const separator = content.length > 0 ? '\n' : '';
  const contentBudget = Math.max(0, maxSize - separator.length - marker.length);
  const result = `${content.slice(0, contentBudget)}${separator}${marker}`.slice(0, maxSize);

  return {
    diff: result,
    info: {
      wasTruncated: true,
      originalSize,
      truncatedSize: result.length,
      filesTruncated: filesAffected,
    },
  };
}

/**
 * Truncate a diff string to fit within `maxSize` characters.
 *
 * Preserves full file sections (diff --git headers + hunks) until the limit is
 * reached. For the first file that overflows, keeps its leading lines (headers,
 * hunk headers and hunk content) as far as the budget allows. All subsequent
 * files are dropped and a `[...truncated N file(s)...]` marker is appended.
 * `N` counts only fully dropped files; a partially kept file is not counted.
 * `info.filesTruncated` counts every affected file, including a partially kept one.
 */
export function truncateDiff(diff: string, maxSize: number): { diff: string; info: TruncationInfo } {
  if (diff.length <= maxSize) {
    return {
      diff,
      info: { wasTruncated: false, originalSize: diff.length, truncatedSize: diff.length, filesTruncated: 0 },
    };
  }

  // Split into per-file sections on "diff --git" boundaries
  const sections = diff.split(/\n(?=diff --git)/).filter((s) => s.trim().length > 0);
  const totalFiles = sections.length;

  const kept: string[] = [];
  let remaining = maxSize;
  let fullyKept = 0;
  let partialFile: string | null = null;
  let truncatedAt = false;

  for (const section of sections) {
    if (truncatedAt) break; // already past the limit

    const separatorLength = kept.length > 0 ? 1 : 0;
    remaining = Math.max(0, remaining - separatorLength);

    const filesTruncatedIfKept = totalFiles - (fullyKept + 1);
    const markerLengthIfKept = truncationMarker(filesTruncatedIfKept).length;
    const separatorBeforeMarker = 1;

    if (section.length + markerLengthIfKept + separatorBeforeMarker <= remaining) {
      kept.push(section);
      remaining -= section.length;
      fullyKept++;
    } else {
      const markerReserve = 1 + truncationMarker(totalFiles - fullyKept).length;
      const partial = keepLeadingLines(section, remaining, markerReserve);
      remaining -= partial.consumed;
      truncatedAt = true;
      if (partial.text !== null) {
        partialFile = partial.text;
        kept.push(partialFile);
      }
    }
  }

  const filesAffected = totalFiles - fullyKept;
  const droppedFiles = filesAffected - (partialFile ? 1 : 0);
  return assembleTruncatedDiff(kept, truncationMarker(droppedFiles), maxSize, diff.length, filesAffected);
}

function toParsedSuggestion(current: { message: string; bodyLines: string[] }): {
  message: string;
  body?: string;
} {
  return {
    message: current.message,
    body: current.bodyLines.length > 0 ? current.bodyLines.join('\n').trim() : undefined,
  };
}

const ESC = 0x1b;
const BEL = 0x07;
const BACKSLASH = 0x5c;
const C1_ST = 0x9c;
const C1_OSC = 0x9d;
const C1_CSI = 0x9b;

function inRange(code: number, lo: number, hi: number): boolean {
  return code >= lo && code <= hi;
}

function isControlCode(code: number): boolean {
  return code <= 0x08 || inRange(code, 0x0b, 0x1f) || inRange(code, 0x7f, 0x9f);
}

// Where an unterminated sequence stopped scanning; `at` is an index into the scanned text.
// `intermediate` is set when a CSI stopped while still reading intermediate bytes.
type Open = { at: number; intermediate: boolean };
type ScanResult = number | Open | null;

// Returns the index just past a complete sequence starting at `start`, an Open resume point if the
// sequence is unterminated at end of input, or null if `start` does not begin an escape sequence.
function scanAnsiSequence(text: string, start: number, resume?: Open): ScanResult {
  const from = resume && resume.at > start ? resume : undefined;
  const code = text.charCodeAt(start);
  if (code === C1_CSI) return scanCsi(text, from?.at ?? start + 1, from?.intermediate);
  if (code === C1_OSC) return scanString(text, from?.at ?? start + 1);
  if (code !== ESC) return null;
  const introducer = text[start + 1];
  if (introducer === undefined) return { at: start, intermediate: false };
  if (introducer === '[') return scanCsi(text, from?.at ?? start + 2, from?.intermediate);
  if (']PX^_'.includes(introducer)) return scanString(text, from?.at ?? start + 2);
  let j = from?.at ?? start + 1;
  while (j < text.length && inRange(text.charCodeAt(j), 0x20, 0x2f)) j++;
  if (j === text.length) return { at: j, intermediate: false };
  return inRange(text.charCodeAt(j), 0x30, 0x7e) ? j + 1 : null;
}

function scanCsi(text: string, j: number, intermediate = false): ScanResult {
  if (!intermediate) {
    while (j < text.length && inRange(text.charCodeAt(j), 0x30, 0x3f)) j++;
    if (j === text.length) return { at: j, intermediate: false };
  }
  while (j < text.length && inRange(text.charCodeAt(j), 0x20, 0x2f)) j++;
  if (j === text.length) return { at: j, intermediate: true };
  return inRange(text.charCodeAt(j), 0x40, 0x7e) ? j + 1 : null;
}

function scanString(text: string, j: number): ScanResult {
  while (j < text.length) {
    const code = text.charCodeAt(j);
    if (code === BEL || code === C1_ST) return j + 1;
    if (code === ESC) {
      if (j + 1 >= text.length) return { at: j, intermediate: false };
      return text.charCodeAt(j + 1) === BACKSLASH ? j + 2 : j;
    }
    j++;
  }
  return { at: text.length, intermediate: false };
}

export function sanitizeModelOutput(text: string): string {
  let result = '';
  let i = 0;
  while (i < text.length) {
    const end = scanAnsiSequence(text, i);
    if (end !== null && typeof end === 'object') break;
    if (typeof end === 'number') {
      i = end;
      continue;
    }
    if (!isControlCode(text.charCodeAt(i))) result += text[i];
    i++;
  }
  return result;
}

export function createModelOutputSanitizer(): { push(text: string): string; flush(): string } {
  // Holds only the unsettled tail: input from the start of an unterminated escape sequence onward.
  let pending = '';
  // Scan position within `pending` for that unterminated sequence, so each chunk is scanned once.
  let resume: Open | undefined;
  return {
    push(text: string): string {
      pending += text;
      let out = '';
      let i = 0;
      let suspended: Open | undefined;
      while (i < pending.length) {
        const end = scanAnsiSequence(pending, i, i === 0 ? resume : undefined);
        if (end !== null && typeof end === 'object') {
          suspended = { at: end.at - i, intermediate: end.intermediate };
          break;
        }
        if (typeof end === 'number') {
          i = end;
          continue;
        }
        if (!isControlCode(pending.charCodeAt(i))) out += pending[i];
        i++;
      }
      pending = pending.slice(i);
      resume = suspended;
      return out;
    },
    flush(): string {
      // A trailing unterminated escape sequence is dropped, as sanitizeModelOutput does.
      pending = '';
      resume = undefined;
      return '';
    },
  };
}

export function parseSuggestions(rawContent: string, count: number = 3): { message: string; body?: string }[] {
  const content = sanitizeModelOutput(rawContent);
  const suggestions: { message: string; body?: string }[] = [];
  const lines = content.split('\n');
  let current: { message: string; bodyLines: string[] } | null = null;
  let listStyle: 'numbered' | 'bullet' | null = null;
  let bulletIndent: string | null = null;

  for (const line of lines) {
    // Keep numberedMatch and top-level bulletMatch as suggestions while using listStyle/bulletIndent to leave nested bullets in the current body.
    const numberedMatch = line.match(/^\d+[.)]\s+(.*\S.*)/);
    const bulletMatch = line.match(/^(\s*)[-*]\s+(.*\S.*)/);
    const isTopLevelBullet =
      bulletMatch &&
      (bulletMatch[1] === '' ||
        (listStyle !== 'numbered' && (bulletIndent == null || bulletMatch[1] === bulletIndent)));
    const listItemText = numberedMatch?.[1] ?? (isTopLevelBullet ? bulletMatch?.[2] : undefined);

    if (listItemText) {
      if (current) {
        suggestions.push(toParsedSuggestion(current));
      }
      current = { message: listItemText.trim(), bodyLines: [] };
      listStyle = numberedMatch ? 'numbered' : 'bullet';
      if (bulletMatch && bulletIndent == null) {
        bulletIndent = bulletMatch[1]!;
      }
    } else if (current) {
      const trimmed = line.trim();
      if (trimmed) {
        const bodyLine = listStyle === 'numbered' && bulletMatch ? bulletMatch[2]!.trim() : trimmed;
        current.bodyLines.push(bodyLine);
      }
    }
  }

  if (current) {
    suggestions.push(toParsedSuggestion(current));
  }

  return suggestions.slice(0, count);
}

export const NO_SUGGESTIONS_ERROR =
  'Could not parse any suggestions from LLM response. The model may need a different prompt format.';

export function toSuggestions(content: string): Suggestion[] {
  return parseSuggestions(content).map((p, i) => ({
    index: i + 1,
    message: p.message,
    body: p.body,
  }));
}
