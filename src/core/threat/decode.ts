import { looksLikeMeaningfulDecode } from './entropy';
import { matchSignaturePatterns } from './signatures';
import { decodeHtmlEntities } from '../shared/textNormalization';
import type { DecodeHop, EncodingScheme } from './types';

export type { DecodeHop, EncodingScheme };

export interface DecodeResult {
  finalText: string;
  chain: DecodeHop[];
}

const MAX_DECODE_DEPTH = 3;
/** Bounds cost on adversarial input — independent of the depth cap. */
const MAX_TOTAL_DECODED_SIZE = 50_000;

function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function tryBase64(s: string): { output: string; encoding: 'base64' | 'base64-utf16le' } | null {
  const compact = s.trim().replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+=*$/.test(compact) || compact.length < 8 || compact.length % 4 === 1) return null;
  const padded = compact.length % 4 === 0 ? compact : compact + '='.repeat(4 - (compact.length % 4));
  // Require explicit padding or length >= 12 to avoid decoding short ordinary words as unpadded base64
  if (compact.length % 4 !== 0 && compact.length < 12) return null;

  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, c => c.charCodeAt(0));

    // UTF-16LE check: bytes.length >= 16, bytes.length % 2 === 0, >= 45% of odd indices are 0x00, >= 85% of even indices printable ASCII
    if (bytes.length >= 16 && bytes.length % 2 === 0) {
      let nullOddCount = 0;
      let printableEvenCount = 0;
      const pairs = bytes.length / 2;
      for (let i = 0; i < bytes.length; i += 2) {
        const evenByte = bytes[i];
        const oddByte = bytes[i + 1];
        if (oddByte === 0x00) nullOddCount++;
        if ((evenByte >= 0x20 && evenByte <= 0x7e) || evenByte === 0x0a || evenByte === 0x0d || evenByte === 0x09) {
          printableEvenCount++;
        }
      }
      if (nullOddCount / pairs >= 0.45 && printableEvenCount / pairs >= 0.85) {
        const decoded = new TextDecoder('utf-16le').decode(bytes);
        return { output: decoded, encoding: 'base64-utf16le' };
      }
    }

    const utf8 = utf8Decode(bytes);
    return { output: utf8, encoding: 'base64' };
  } catch {
    return null;
  }
}

function tryBase64Url(s: string): { output: string; encoding: 'base64url' } | null {
  const trimmed = s.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed) || trimmed.length < 8 || !/[_-]/.test(trimmed)) return null;
  const standard = trimmed.replace(/-/g, '+').replace(/_/g, '/');
  const res = tryBase64(standard);
  if (!res) return null;
  return { output: res.output, encoding: 'base64url' };
}

function tryHex(s: string): string | null {
  const trimmed = s.trim().replace(/\s+/g, '');
  if (!/^[0-9a-fA-F]+$/.test(trimmed) || trimmed.length % 2 !== 0 || trimmed.length < 8) return null;
  try {
    const bytes = new Uint8Array(trimmed.length / 2);
    for (let i = 0; i < trimmed.length; i += 2) bytes[i / 2] = parseInt(trimmed.slice(i, i + 2), 16);
    return utf8Decode(bytes);
  } catch {
    return null;
  }
}

function tryPercentDecode(s: string): string | null {
  if (!/%[0-9a-fA-F]{2}/.test(s)) return null;
  try {
    const out = decodeURIComponent(s);
    return out === s ? null : out;
  } catch {
    return null;
  }
}

function codePointsToStringSafe(nums: number[]): string {
  let out = '';
  for (const n of nums) {
    if (Number.isInteger(n) && n >= 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)) {
      out += String.fromCodePoint(n);
    }
  }
  return out;
}

function parseIntToken(tok: string): number {
  const t = tok.trim();
  if (/^0x[0-9a-fA-F]+$/i.test(t)) return parseInt(t, 16);
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  return NaN;
}

function tryCharCode(s: string): string | null {
  const jsMatch = s.match(/(?:String\.(?:fromCharCode|fromCodePoint)|\[char\])\s*\(([^)]+)\)/i);
  if (jsMatch) {
    const numbers = jsMatch[1].split(',').map(parseIntToken).filter(n => !isNaN(n));
    if (numbers.length >= 3) {
      const out = codePointsToStringSafe(numbers);
      if (out.length >= 3) return out;
    }
  }
  const pyBytes = s.match(/bytes\s*\(\s*\[([^\]]+)\]\s*\)/i);
  if (pyBytes) {
    const numbers = pyBytes[1].split(',').map(parseIntToken).filter(n => !isNaN(n) && n >= 0 && n <= 255);
    if (numbers.length >= 3) {
      return utf8Decode(new Uint8Array(numbers));
    }
  }
  const psChars = [...s.matchAll(/\[char\]\s*(0x[0-9a-fA-F]+|\d+)/gi)];
  if (psChars.length >= 3) {
    const out = codePointsToStringSafe(psChars.map(m => parseIntToken(m[1])));
    if (out.length >= 3) return out;
  }
  const pyChrs = [...s.matchAll(/chr\s*\(\s*(0x[0-9a-fA-F]+|\d+)\s*\)/gi)];
  if (pyChrs.length >= 3) {
    const out = codePointsToStringSafe(pyChrs.map(m => parseIntToken(m[1])));
    if (out.length >= 3) return out;
  }
  return null;
}

function tryEscapeHex(s: string): string | null {
  let out = s;
  let changed = false;
  if (/(?:\\x[0-9a-fA-F]{2}){3,}/.test(out)) {
    out = out.replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    changed = true;
  }
  if (/(?:\\u[0-9a-fA-F]{4}){3,}/.test(out)) {
    out = out.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    changed = true;
  }
  return changed && out !== s ? out : null;
}

function tryHtmlEntities(s: string): string | null {
  if (!/(?:&#(?:\d{2,5}|x[0-9a-fA-F]{2,5});|&(?:lt|gt|amp|quot|apos);)/i.test(s)) return null;
  const out = decodeHtmlEntities(s);
  return out !== s ? out : null;
}

function tryConcatLadder(s: string): string | null {
  if (/(?:['"][^'"]*['"]\s*\+\s*)+['"][^'"]*['"]/.test(s)) {
    const concatenated = s.replace(/['"]\s*\+\s*['"]/g, '');
    const stripped = concatenated.replace(/^['"]|['"]$/g, '');
    if (stripped !== s && stripped.length >= 4) {
      return stripped;
    }
  }
  return null;
}

function tryPsBacktick(s: string): string | null {
  if (s.includes('`')) {
    const unbackticked = s.replace(/`([a-zA-Z])/g, '$1');
    if (unbackticked !== s && matchSignaturePatterns(unbackticked).length > 0) {
      return unbackticked;
    }
  }
  return null;
}

function rot13(s: string): string {
  return s.replace(/[a-zA-Z]/g, c => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
}

function tryReversed(s: string): string | null {
  if (s.length < 8) return null;
  const rev = Array.from(s).reverse().join('');
  if (rev !== s && matchSignaturePatterns(rev).length > 0) {
    return rev;
  }
  return null;
}

/**
 * Recursively explores decoding layers up to MAX_DECODE_DEPTH, preferring any branch
 * whose decoded output matches a threat signature, and stopping immediately once found.
 */
export function decodeRecursive(span: string, depth = 0, chain: DecodeHop[] = [], totalSize = 0): DecodeResult {
  if (depth >= MAX_DECODE_DEPTH || totalSize > MAX_TOTAL_DECODED_SIZE) {
    return { finalText: span, chain };
  }

  const b64 = tryBase64(span);
  const b64Url = tryBase64Url(span);
  const structuralAttempts: Array<{ encoding: EncodingScheme; output: string | null }> = [
    ...(b64 ? [{ encoding: b64.encoding, output: b64.output }] : []),
    ...(b64Url ? [{ encoding: b64Url.encoding, output: b64Url.output }] : []),
    { encoding: 'hex', output: tryHex(span) },
    { encoding: 'percent', output: tryPercentDecode(span) },
    { encoding: 'charcode', output: tryCharCode(span) },
    { encoding: 'escape-hex', output: tryEscapeHex(span) },
    { encoding: 'html-entity', output: tryHtmlEntities(span) },
    { encoding: 'concat-ladder', output: tryConcatLadder(span) },
    { encoding: 'ps-backtick', output: tryPsBacktick(span) },
  ];

  let fallbackResult: DecodeResult | null = null;

  for (const attempt of structuralAttempts) {
    if (!attempt.output || attempt.output === span) continue;
    if (!looksLikeMeaningfulDecode(attempt.output)) continue;

    const newChain: DecodeHop[] = [...chain, { encoding: attempt.encoding, input: span, output: attempt.output }];
    const newTotalSize = totalSize + attempt.output.length;

    if (matchSignaturePatterns(attempt.output).length > 0) {
      return { finalText: attempt.output, chain: newChain };
    }

    const sub = decodeRecursive(attempt.output, depth + 1, newChain, newTotalSize);
    if (matchSignaturePatterns(sub.finalText).length > 0) {
      return sub;
    }

    if (!fallbackResult || sub.chain.length > fallbackResult.chain.length) {
      fallbackResult = sub;
    }
  }

  // Last-resort gated transforms (only accept if they directly reveal a threat signature)
  const rotated = rot13(span);
  if (rotated !== span && matchSignaturePatterns(rotated).length > 0) {
    return { finalText: rotated, chain: [...chain, { encoding: 'rot13', input: span, output: rotated }] };
  }
  const rev = tryReversed(span);
  if (rev) {
    return { finalText: rev, chain: [...chain, { encoding: 'reversed', input: span, output: rev }] };
  }

  if (fallbackResult) {
    const rotSub = rot13(fallbackResult.finalText);
    if (rotSub !== fallbackResult.finalText && matchSignaturePatterns(rotSub).length > 0) {
      return {
        finalText: rotSub,
        chain: [...fallbackResult.chain, { encoding: 'rot13', input: fallbackResult.finalText, output: rotSub }],
      };
    }
    const revSub = tryReversed(fallbackResult.finalText);
    if (revSub) {
      return {
        finalText: revSub,
        chain: [...fallbackResult.chain, { encoding: 'reversed', input: fallbackResult.finalText, output: revSub }],
      };
    }
    return fallbackResult;
  }

  return { finalText: span, chain };
}
