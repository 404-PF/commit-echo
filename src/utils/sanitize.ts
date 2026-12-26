const ESC = 0x1b;
const BEL = 0x07;
const LF = 0x0a;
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
    if (code === LF) return j;
    if (code === ESC) {
      if (j + 1 >= text.length) return { at: j, intermediate: false };
      return text.charCodeAt(j + 1) === BACKSLASH ? j + 2 : j;
    }
    j++;
  }
  return { at: text.length, intermediate: false };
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

export function sanitizeModelOutput(text: string): string {
  const sanitizer = createModelOutputSanitizer();
  return sanitizer.push(text) + sanitizer.flush();
}
