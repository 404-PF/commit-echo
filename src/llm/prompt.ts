import { accessSync, constants, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import type { StyleProfile, TruncationInfo, Config, Suggestion } from '../types.js';
import { getErrorMessage, hasErrorCode } from '../utils/errors.js';
import { sanitizeModelOutput } from '../utils/sanitize.js';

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

/** Remove a leading `---\n` marker and trim the remainder. */
function stripLeadingMarker(text: string): string {
  return text.slice(SEPARATOR.length + 1).trim();
}

/** Remove a trailing `\n---` marker and trim the remainder. */
function stripTrailingMarker(text: string): string {
  return text.slice(0, -(SEPARATOR.length + 1)).trim();
}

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
      result = stripLeadingMarker(result);
    } else {
      result = stripTrailingMarker(result);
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
      systemTemplate: stripTrailingMarker(body) || undefined,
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

type LoadedTemplate = { systemTemplate?: string; userTemplate?: string };

/**
 * Priority: loaded template (file-based) > inline template > built-in.
 * When a template file is loaded, inline templates are ignored: an empty file side falls through to the built-in prompt.
 * Only awaits when a file must be read, so unconfigured prompts resolve synchronously.
 */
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

const SHORT_TRUNCATION_MARKER = '[...]';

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
  const candidates = [marker, marker.trimStart(), SHORT_TRUNCATION_MARKER];
  let result = SHORT_TRUNCATION_MARKER.slice(0, maxSize);
  for (const candidate of candidates) {
    const tail = `${separator}${candidate}`;
    if (tail.length <= maxSize) {
      result = `${content.slice(0, maxSize - tail.length)}${tail}`;
      break;
    }
  }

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

type ListStyle = 'numbered' | 'bullet';

const NUMBERED_ITEM = /^(?:\*\*|__)?\d+[.)](?:\*\*|__)?\s+(.*\S.*)/;
const NUMBERED_LINE = /^(?:\*\*|__)?\d+[.)](?:\*\*|__)?\s+\S/;

function unwrapMarkdownSubject(text: string): string {
  const wrapped = text.match(/^(?:\*\*((?:(?!\*\*).)*)\*\*|__((?:(?!__).)*)__|`([^`]*)`)$/);
  return wrapped ? (wrapped[1] ?? wrapped[2] ?? wrapped[3] ?? text).trim() : text;
}

interface ListLineState {
  listStyle: ListStyle | null;
  bulletIndent: string | null;
  lastNumberedIndex: number;
  numberedCount: number;
}

function classifyListLine(
  line: string,
  index: number,
  state: ListLineState,
): { text: string; style: ListStyle; bulletIndent?: string } | undefined {
  // Keep numberedMatch and top-level bulletMatch as suggestions while using listStyle/bulletIndent to leave nested bullets in the current body.
  const numberedMatch = line.match(NUMBERED_ITEM);
  const bulletMatch = line.match(/^(\s*)[-*]\s+(.*\S.*)/);
  // Bullets followed by a later numbered item are part of a numbered suggestion's body. Trailing bullets only become suggestions when the numbered list has a single item; otherwise they are notes after a numbered list.
  const bulletsArePromotable =
    state.listStyle !== 'numbered' || (index > state.lastNumberedIndex && state.numberedCount <= 1);
  const isTopLevelBullet =
    bulletMatch &&
    (bulletMatch[1] === ''
      ? bulletsArePromotable
      : state.listStyle !== 'numbered' && (state.bulletIndent == null || bulletMatch[1] === state.bulletIndent));
  const listItemText = numberedMatch?.[1] ?? (isTopLevelBullet ? bulletMatch?.[2] : undefined);

  if (!listItemText) {
    return undefined;
  }
  return {
    text: listItemText,
    style: numberedMatch ? 'numbered' : 'bullet',
    bulletIndent: bulletMatch?.[1],
  };
}

export function parseSuggestions(rawContent: string, count: number = 3): { message: string; body?: string }[] {
  const content = sanitizeModelOutput(rawContent);
  const suggestions: { message: string; body?: string }[] = [];
  const lines = content.split('\n');
  let current: { message: string; bodyLines: string[] } | null = null;
  const state: ListLineState = {
    listStyle: null,
    bulletIndent: null,
    lastNumberedIndex: lines.reduce((last, l, i) => (NUMBERED_ITEM.test(l) ? i : last), -1),
    numberedCount: lines.filter((l) => NUMBERED_LINE.test(l)).length,
  };

  for (const [index, line] of lines.entries()) {
    const item = classifyListLine(line, index, state);

    if (item) {
      if (current) {
        suggestions.push(toParsedSuggestion(current));
      }
      const message = unwrapMarkdownSubject(item.text.trim());
      current = message ? { message, bodyLines: [] } : null;
      state.listStyle = item.style;
      if (item.bulletIndent != null && state.bulletIndent == null) {
        state.bulletIndent = item.bulletIndent;
      }
    } else if (current) {
      const trimmed = line.trim();
      if (trimmed) {
        const bulletMatch = line.match(/^(\s*)[-*]\s+(.*\S.*)/);
        const bodyLine = state.listStyle === 'numbered' && bulletMatch ? bulletMatch[2]!.trim() : trimmed;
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
