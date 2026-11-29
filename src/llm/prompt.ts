import { readFile } from 'node:fs/promises';
import type { StyleProfile, ChatMessage, TruncationInfo, Config, Suggestion } from '../types.js';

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
  while (result === '---' || (!preserveLeading && result.startsWith('---\n')) || result.endsWith('\n---')) {
    if (result === '---') {
      result = '';
    } else if (!preserveLeading && result.startsWith('---\n')) {
      result = result.slice(4).trim();
    } else {
      result = result.slice(0, -4).trim();
    }
  }
  return result;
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
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read template file "${templatePath}": ${msg}`);
  }

  const content = raw.replace(/\r\n?/g, '\n').trim();

  // A bare or leading "---" marks an empty system side. Consume it before
  // searching for the real separator so a leading marker cannot leak into
  // the system prompt.
  if (content === '---') {
    return { systemTemplate: undefined, userTemplate: undefined };
  }

  let body = content;
  let hadLeadingSeparator = false;
  if (body.startsWith('---\n')) {
    body = body.slice(4); // drop the leading "---\n"
    hadLeadingSeparator = true;
  }

  // Middle separator: "system\n---\nuser"
  const separatorIndex = body.indexOf('\n---\n');
  if (separatorIndex !== -1) {
    return {
      systemTemplate: body.slice(0, separatorIndex).trim() || undefined,
      // A leading "---" after a real separator is legitimate user content;
      // only strip bare or trailing markers here.
      userTemplate: stripSeparatorMarkers(body.slice(separatorIndex + 5), true) || undefined,
    };
  }

  // Trailing separator: "system\n---"
  if (body.endsWith('\n---')) {
    return {
      systemTemplate: body.slice(0, -4).trim() || undefined,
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
  loadedTemplate?: { systemTemplate?: string; userTemplate?: string },
): Promise<string> {
  if (loadedTemplate !== undefined) {
    if (loadedTemplate.systemTemplate) {
      return substituteTemplateVars(loadedTemplate.systemTemplate, vars);
    }
    // File had only a user prompt (or was empty) — fall through to built-in
    return buildSystemPrompt(profile);
  }
  if (config?.templatePath) {
    const { systemTemplate } = await loadTemplateFile(config.templatePath);
    if (systemTemplate) {
      return substituteTemplateVars(systemTemplate, vars);
    }
    // File had only a user prompt (or was empty) — fall through to built-in
    return buildSystemPrompt(profile);
  }
  if (config?.systemPromptTemplate) {
    return substituteTemplateVars(config.systemPromptTemplate, vars);
  }
  return buildSystemPrompt(profile);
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
  loadedTemplate?: { systemTemplate?: string; userTemplate?: string },
): Promise<string> {
  if (loadedTemplate !== undefined) {
    if (loadedTemplate.userTemplate) {
      return substituteTemplateVars(loadedTemplate.userTemplate, vars);
    }
    // File had only a system prompt (or was empty) — fall through to built-in
    return buildUserPrompt(vars.diff);
  }
  if (config?.templatePath) {
    const { userTemplate } = await loadTemplateFile(config.templatePath);
    if (userTemplate) {
      return substituteTemplateVars(userTemplate, vars);
    }
    // File had only a system prompt (or was empty) — fall through to built-in
    return buildUserPrompt(vars.diff);
  }
  if (config?.userPromptTemplate) {
    return substituteTemplateVars(config.userPromptTemplate, vars);
  }
  return buildUserPrompt(vars.diff);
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

/**
 * Truncate a diff string to fit within `maxSize` characters.
 *
 * Preserves full file sections (diff --git headers + hunks) until the limit is
 * reached. For the first file that overflows, keeps its header lines (diff --git,
 * index, ---, +++) and first @@ hunk header if space allows. All subsequent
 * files are dropped and a `[...truncated N file(s)...]` marker is appended.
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

  for (const section of sections) {
    if (partialFile) break; // already past the limit

    const separatorLength = kept.length > 0 ? 1 : 0;
    remaining = Math.max(0, remaining - separatorLength);

    const filesTruncatedIfKept = totalFiles - (fullyKept + 1);
    const fileWordIfKept = filesTruncatedIfKept === 1 ? 'file' : 'files';
    const markerLengthIfKept = `\n[...truncated ${filesTruncatedIfKept} ${fileWordIfKept}...]`.length;
    const separatorBeforeMarker = 1;

    if (section.length + markerLengthIfKept + separatorBeforeMarker <= remaining) {
      kept.push(section);
      remaining -= section.length;
      fullyKept++;
    } else {
      // Partial: keep header lines of this file
      const lines = section.split('\n');
      const headerLines: string[] = [];

      for (const line of lines) {
        const isMeta =
          line.startsWith('diff --git') ||
          line.startsWith('index ') ||
          line.startsWith('--- ') ||
          line.startsWith('+++ ');

        const lineCost = line.length + 1; // +1 for trailing newline

        if (isMeta && lineCost <= remaining - 20) {
          headerLines.push(line);
          remaining -= lineCost;
        } else if (line.startsWith('@@') && lineCost <= remaining - 20) {
          headerLines.push(line);
          remaining -= lineCost;
          break; // stop after @@ hunk header
        } else {
          break;
        }
      }

      if (headerLines.length > 0) {
        partialFile = headerLines.join('\n');
        kept.push(partialFile);
      }
    }
  }

  const filesTruncated = totalFiles - fullyKept;
  const fileWord = filesTruncated === 1 ? 'file' : 'files';
  const marker = `\n[...truncated ${filesTruncated} ${fileWord}...]`;
  const content = kept.join('\n');
  const separator = content.length > 0 ? '\n' : '';
  const contentBudget = Math.max(0, maxSize - separator.length - marker.length);
  const result = `${content.slice(0, contentBudget)}${separator}${marker}`.slice(0, maxSize);

  return {
    diff: result,
    info: { wasTruncated: true, originalSize: diff.length, truncatedSize: result.length, filesTruncated },
  };
}

export function parseSuggestions(content: string, count: number = 3): { message: string; body?: string }[] {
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
        suggestions.push({
          message: current.message,
          body: current.bodyLines.length > 0 ? current.bodyLines.join('\n').trim() : undefined,
        });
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
    suggestions.push({
      message: current.message,
      body: current.bodyLines.length > 0 ? current.bodyLines.join('\n').trim() : undefined,
    });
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
