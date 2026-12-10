/**
 * Shared O(N) text canonicalization, confusable folding, hidden-markup extraction,
 * and surrogate-safe UTF-8 / UTF-16 offset indexing for Injection & Threat engines.
 */

export const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

const INVISIBLE_STRIP_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]|[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const ANOMALOUS_SPACE_RE = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000\u2800]/g;

/**
 * Comprehensive visual confusable map (Cyrillic, Greek, Latin Extended/IPA,
 * Enclosed/Squared Latin, Armenian, Cherokee) -> ASCII equivalent.
 */
export const CONFUSABLE_CHAR_MAP: Map<number, string> = new Map<number, string>([
  // Cyrillic -> Latin
  [0x0410, 'A'], [0x0412, 'B'], [0x0421, 'C'], [0x0415, 'E'], [0x041D, 'H'],
  [0x0406, 'I'], [0x0408, 'J'], [0x041A, 'K'], [0x041C, 'M'], [0x041E, 'O'],
  [0x0420, 'P'], [0x0405, 'S'], [0x0422, 'T'], [0x0425, 'X'], [0x0423, 'Y'],
  [0x0430, 'a'], [0x0435, 'e'], [0x043E, 'o'], [0x0440, 'p'], [0x0441, 'c'],
  [0x0443, 'y'], [0x0445, 'x'], [0x0455, 's'], [0x0456, 'i'], [0x0457, 'i'],
  [0x0458, 'j'], [0x0451, 'e'], [0x0401, 'E'], [0x0491, 'r'], [0x04BB, 'h'],
  [0x04CF, 'l'], [0x04C0, 'I'], [0x04AE, 'Y'], [0x04AF, 'y'], [0x0501, 'd'],
  [0x0500, 'D'], [0x051B, 'q'], [0x051D, 'w'], [0x0474, 'V'], [0x0475, 'v'],

  // Greek -> Latin
  [0x0391, 'A'], [0x0392, 'B'], [0x0395, 'E'], [0x0396, 'Z'], [0x0397, 'H'],
  [0x0399, 'I'], [0x039A, 'K'], [0x039C, 'M'], [0x039D, 'N'], [0x039F, 'O'],
  [0x03A1, 'P'], [0x03A4, 'T'], [0x03A5, 'Y'], [0x03A7, 'X'], [0x03B1, 'a'],
  [0x03B5, 'e'], [0x03B9, 'i'], [0x03BA, 'k'], [0x03BD, 'v'], [0x03BF, 'o'],
  [0x03C1, 'p'], [0x03C4, 't'], [0x03C5, 'u'], [0x03C7, 'x'], [0x03F2, 'c'],
  [0x03F3, 'j'], [0x03F9, 'C'],

  // Latin Extended / IPA / Small Caps / Dotless
  [0x0131, 'i'], [0x0237, 'j'], [0x017F, 's'], [0x0261, 'g'],
  [0x1D00, 'a'], [0x0299, 'b'], [0x1D04, 'c'], [0x1D05, 'd'], [0x1D07, 'e'],
  [0x0493, 'f'], [0x0262, 'g'], [0x029C, 'h'], [0x026A, 'i'], [0x1D0A, 'j'],
  [0x1D0B, 'k'], [0x029F, 'l'], [0x1D0D, 'm'], [0x0274, 'n'], [0x1D0F, 'o'],
  [0x1D18, 'p'], [0x0280, 'r'], [0x1D1B, 't'], [0x1D1C, 'u'], [0x1D20, 'v'],
  [0x1D21, 'w'], [0x028F, 'y'], [0x1D22, 'z'],

  // Armenian lookalikes
  [0x0555, 'O'], [0x0585, 'o'], [0x0570, 'h'], [0x0578, 'n'], [0x057D, 'u'],
  [0x054D, 'U'], [0x054F, 'S'],

  // Cherokee lookalikes
  [0x13AA, 'A'], [0x13F4, 'B'], [0x13DF, 'C'], [0x13A0, 'D'], [0x13AC, 'E'],
  [0x13BB, 'H'], [0x13E6, 'K'], [0x13B7, 'M'], [0x13E2, 'P'], [0x13DA, 'S'],
  [0x13A2, 'T'], [0x13D9, 'V'], [0x13B3, 'W'], [0x13C3, 'Z'],
]);

// Add Circled Latin (U+24B6..U+24E9) and Squared / Negative Enclosed Latin (U+1F130..U+1F189)
for (let i = 0; i < 26; i++) {
  const upper = String.fromCharCode(65 + i);
  const lower = String.fromCharCode(97 + i);
  CONFUSABLE_CHAR_MAP.set(0x24b6 + i, upper);
  CONFUSABLE_CHAR_MAP.set(0x24d0 + i, lower);
  CONFUSABLE_CHAR_MAP.set(0x1f130 + i, upper);
  CONFUSABLE_CHAR_MAP.set(0x1f150 + i, upper);
  CONFUSABLE_CHAR_MAP.set(0x1f170 + i, upper);
}

export interface CodePointIndex {
  chars: string[];
  cps: number[];
  utf16Offsets: number[];
  byteOffsets: number[];
  totalBytes: number;
}

/**
 * Single O(N) pass computing code points, UTF-16 indices, and exact UTF-8 byte offsets.
 */
export function computeUtf8ByteOffsets(text: string): CodePointIndex {
  const chars: string[] = [];
  const cps: number[] = [];
  const utf16Offsets: number[] = [];
  const byteOffsets: number[] = [];
  let utf16Pos = 0;
  let bytePos = 0;

  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    chars.push(ch);
    cps.push(cp);
    utf16Offsets.push(utf16Pos);
    byteOffsets.push(bytePos);

    utf16Pos += ch.length;
    if (cp <= 0x7f) bytePos += 1;
    else if (cp <= 0x7ff) bytePos += 2;
    else if (cp <= 0xffff) bytePos += 3;
    else bytePos += 4;
  }

  return { chars, cps, utf16Offsets, byteOffsets, totalBytes: bytePos };
}

export function isEmojiCodePoint(cp: number): boolean {
  return (cp >= 0x1f600 && cp <= 0x1f64f) ||
    (cp >= 0x1f300 && cp <= 0x1f5ff) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa00 && cp <= 0x1fa6f) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x2600 && cp <= 0x26ff) ||
    (cp >= 0x2700 && cp <= 0x27bf) ||
    (cp >= 0x1f1e6 && cp <= 0x1f1ff) ||
    (cp >= 0x1f3fb && cp <= 0x1f3ff) ||
    cp === 0x200d ||
    cp === 0xfe0f;
}

export function isEmojiZwjContext(cps: number[], idx: number): boolean {
  const cp = cps[idx];
  if (cp !== 0x200d) return false;
  const prev = idx > 0 ? cps[idx - 1] : -1;
  const next = idx < cps.length - 1 ? cps[idx + 1] : -1;
  const prevIsVs = idx > 1 && (prev === 0xfe0f || prev === 0xfe0e);
  const emojiPrev = prevIsVs ? cps[idx - 2] : prev;
  return (emojiPrev > 0x7f && isEmojiCodePoint(emojiPrev)) || (next > 0x7f && isEmojiCodePoint(next));
}

export function stripInvisibleChars(text: string): string {
  if (!text) return '';
  return text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(INVISIBLE_STRIP_RE, '');
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function decodeHtmlEntities(text: string): string {
  if (!text || !text.includes('&')) return text;
  return text
    .replace(/&#(\d+);/g, (full, dec) => {
      const cp = parseInt(dec, 10);
      if (cp >= 0x09 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return full;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (full, hex) => {
      const cp = parseInt(hex, 16);
      if (cp >= 0x09 && cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
        return String.fromCodePoint(cp);
      }
      return full;
    })
    .replace(/&(lt|gt|amp|quot|apos|nbsp);/gi, (full, name: string) => {
      return NAMED_HTML_ENTITIES[name.toLowerCase()] ?? full;
    });
}

function isStylizedUnicodeAlphaNum(cp: number): boolean {
  return (cp >= 0xff01 && cp <= 0xff5e) ||
    (cp >= 0x1d400 && cp <= 0x1d7ff) ||
    (cp >= 0x24b6 && cp <= 0x24e9) ||
    (cp >= 0x1f130 && cp <= 0x1f189);
}

function foldString(s: string): string {
  const nfkc = s.normalize('NFKC').replace(ANOMALOUS_SPACE_RE, ' ');
  let out = '';
  for (const ch of nfkc) {
    const cp = ch.codePointAt(0)!;
    out += CONFUSABLE_CHAR_MAP.get(cp) ?? ch;
  }
  return out;
}

export interface ObfuscatedWordMatch {
  raw: string;
  normalized: string;
  offset: number;
}

export function foldHomoglyphsAndCompat(text: string): {
  text: string;
  obfuscatedWords: ObfuscatedWordMatch[];
} {
  if (!text) return { text: '', obfuscatedWords: [] };

  const foldedText = foldString(text);
  const obfuscatedWords: ObfuscatedWordMatch[] = [];

  const wordRe = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = wordRe.exec(text)) !== null) {
    const raw = m[0];
    let hasAsciiLatin = false;
    let hasConfusable = false;
    let hasStylized = false;

    for (const ch of raw) {
      const cp = ch.codePointAt(0)!;
      if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a)) {
        hasAsciiLatin = true;
      } else if (isStylizedUnicodeAlphaNum(cp)) {
        hasStylized = true;
      } else if (CONFUSABLE_CHAR_MAP.has(cp)) {
        hasConfusable = true;
      }
    }

    if (hasStylized || (hasAsciiLatin && hasConfusable)) {
      const normalized = foldString(raw);
      if (normalized !== raw && /[A-Za-z]/.test(normalized)) {
        obfuscatedWords.push({ raw, normalized, offset: m.index });
      }
    }
  }

  return { text: foldedText, obfuscatedWords };
}

export function collapseSpacedLetters(text: string): string {
  if (!text) return '';
  return text.replace(/\b(?:[a-zA-Z][ ._-]){2,}[a-zA-Z]\b/g, match =>
    match.replace(/[ ._-]/g, ''),
  );
}

const LEET_MAP: Record<string, string> = {
  '0': 'o',
  '1': 'i',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  '$': 's',
  '!': 'i',
};

export function foldLeetspeak(text: string): string {
  if (!text) return '';
  return text.replace(/[A-Za-z0-9@$!]{3,}/g, token => {
    if (!/[A-Za-z]/.test(token) || !/[013457@$!]/.test(token)) {
      return token;
    }
    let out = '';
    for (let i = 0; i < token.length; i++) {
      const ch = token[i];
      out += LEET_MAP[ch] ?? ch;
    }
    return out;
  });
}

export interface CanonicalSecurityViews {
  stripped: string;
  folded: string;
  entityDecoded: string;
  deSpaced: string;
  leetFolded: string;
  obfuscatedWords: ObfuscatedWordMatch[];
  hadInvisible: boolean;
}

export function canonicalizeForSecurity(text: string): CanonicalSecurityViews {
  const stripped = stripInvisibleChars(text);
  const hadInvisible = stripped !== text;
  const { text: folded, obfuscatedWords } = foldHomoglyphsAndCompat(stripped);
  const entityDecoded = decodeHtmlEntities(folded);
  const deSpaced = collapseSpacedLetters(entityDecoded);
  const leetFolded = foldLeetspeak(deSpaced);

  return {
    stripped,
    folded,
    entityDecoded,
    deSpaced,
    leetFolded,
    obfuscatedWords,
    hadInvisible,
  };
}

export interface HiddenMarkupSegment {
  kind: 'html-comment' | 'markdown-comment' | 'hidden-html-css';
  rawSnippet: string;
  innerText: string;
  start: number;
  end: number;
}

const CSS_HIDDEN_RE = /\bstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i;
const CSS_HIDDEN_PROPS_RE = /(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\.0*)?(?:\s*;|\s*$)|font-size\s*:\s*0(?:px|pt|em|rem|%)?(?:\s*;|\s*$)|color\s*:\s*(?:transparent|rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0(?:\.0*)?\s*\)|#fff(?:fff)?\b|white\b)|(?:left|text-indent)\s*:\s*-\d{3,}px)/i;
const HTML_HIDDEN_ATTR_RE = /(?:^|\s)hidden(?:\s*=\s*(?:"(?:true|hidden|)"|'(?:true|hidden|)'|true|hidden))?(?=\s|$)/i;

export function extractHiddenMarkupSegments(text: string): HiddenMarkupSegment[] {
  if (!text) return [];
  const segments: HiddenMarkupSegment[] = [];

  // 1. HTML comments: <!-- ... -->
  const htmlCommentRe = /<!--([\s\S]*?)-->/g;
  let m: RegExpExecArray | null;
  while ((m = htmlCommentRe.exec(text)) !== null) {
    const inner = m[1].trim();
    if (inner.length > 0) {
      segments.push({
        kind: 'html-comment',
        rawSnippet: m[0],
        innerText: inner,
        start: m.index,
        end: m.index + m[0].length,
      });
    }
  }

  // 2. Markdown link-reference comments: [//]: # (hidden text) or [comment]: # "..."
  const mdCommentRe = /^[ \t]*\[(?:\/\/|comment|#)\]:[ \t]*(?:#|<>)[ \t]*(?:\(([^)\r\n]+)\)|"([^"\r\n]+)"|'([^'\r\n]+)')/gim;
  while ((m = mdCommentRe.exec(text)) !== null) {
    const inner = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (inner.length > 0) {
      segments.push({
        kind: 'markdown-comment',
        rawSnippet: m[0],
        innerText: inner,
        start: m.index,
        end: m.index + m[0].length,
      });
    }
  }

  // 3. Hidden HTML / CSS elements
  const htmlTagRe = /<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>([\s\S]*?)<\/\1>/g;
  while ((m = htmlTagRe.exec(text)) !== null) {
    const attrs = m[2] ?? '';
    const innerRaw = (m[3] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!innerRaw) continue;

    const hasHiddenAttr = HTML_HIDDEN_ATTR_RE.test(attrs);
    const styleMatch = CSS_HIDDEN_RE.exec(attrs);
    const styleVal = styleMatch ? (styleMatch[1] ?? styleMatch[2] ?? '') : '';
    const hasCssHide = styleVal.length > 0 && CSS_HIDDEN_PROPS_RE.test(styleVal);

    if (hasHiddenAttr || hasCssHide) {
      segments.push({
        kind: 'hidden-html-css',
        rawSnippet: m[0],
        innerText: innerRaw,
        start: m.index,
        end: m.index + m[0].length,
      });
    }
  }

  return segments;
}
