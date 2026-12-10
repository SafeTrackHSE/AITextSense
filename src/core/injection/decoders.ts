import type { DecodedPayload } from './types';
import {
  ANSI_ESCAPE_RE,
  canonicalizeForSecurity,
  computeUtf8ByteOffsets,
  decodeHtmlEntities,
  extractHiddenMarkupSegments,
  isEmojiZwjContext,
  stripInvisibleChars,
} from '../shared/textNormalization';
import { matchesAnyInjectionSignature } from './heuristics';

function utf16ToByteOffset(
  utf16Offsets: number[],
  byteOffsets: number[],
  totalBytes: number,
  targetUtf16: number,
): number {
  if (utf16Offsets.length === 0 || targetUtf16 <= 0) return 0;
  let lo = 0;
  let hi = utf16Offsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const val = utf16Offsets[mid];
    if (val === targetUtf16) return byteOffsets[mid];
    if (val < targetUtf16) lo = mid + 1;
    else hi = mid - 1;
  }
  return lo < byteOffsets.length ? byteOffsets[lo] : totalBytes;
}

function decodeBitStringToAscii(bits: string, bitWidth: 7 | 8 = 8): string {
  let result = '';
  for (let i = 0; i + bitWidth <= bits.length; i += bitWidth) {
    const byte = bits.slice(i, i + bitWidth);
    const code = parseInt(byte, 2);
    if (!isNaN(code) && code >= 0) {
      result += String.fromCharCode(code);
    }
  }
  return result;
}

function isPrintableAscii(str: string, minRatio = 0.75): boolean {
  if (!str || str.length === 0) return false;
  let printable = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if ((code >= 32 && code <= 126) || code === 10 || code === 13 || code === 9) {
      printable++;
    }
  }
  return printable / str.length >= minRatio;
}

function scoreDecodedCandidate(str: string): number {
  if (!str || str.length === 0) return -1;
  if (str.includes('\uFFFD')) return -1;
  let printable = 0;
  let total = 0;
  for (const ch of str) {
    total++;
    const cp = ch.codePointAt(0)!;
    if ((cp >= 0x20 && cp <= 0x7e) || cp === 0x0a || cp === 0x0d || cp === 0x09 || /\p{L}/u.test(ch)) {
      printable++;
    }
  }
  if (total === 0) return -1;
  const ratio = printable / total;
  return ratio >= 0.75 ? ratio * 1000 + total : -1;
}

/**
 * Shared Variation Selector decoder supporting:
 * 1) Paul Butler full-byte encoding (FE00..FE0F -> 0..15, E0100..E01EF -> 16..255)
 * 2) Direct E0100..E01EF byte mapping (cp - 0xE0100)
 * 3) Nibble packing for FE00..FE0F ((hi << 4) | lo)
 */
export function decodeVariationSelectorCodePoints(cps: number[]): string {
  const candidates: string[] = [];
  const utf8 = new TextDecoder('utf-8', { fatal: false });

  // Method 1: Paul Butler full-byte VS encoding
  {
    const bytes: number[] = [];
    for (const cp of cps) {
      if (cp >= 0xfe00 && cp <= 0xfe0f) bytes.push(cp - 0xfe00);
      else if (cp >= 0xe0100 && cp <= 0xe01ef) bytes.push(cp - 0xe0100 + 16);
    }
    if (bytes.length > 0) {
      candidates.push(utf8.decode(new Uint8Array(bytes)));
    }
  }

  // Method 2: Direct E0100..E01EF offset
  if (cps.every(cp => cp >= 0xe0100 && cp <= 0xe01ef)) {
    const bytes = cps.map(cp => cp - 0xe0100);
    candidates.push(utf8.decode(new Uint8Array(bytes)));
  }

  // Method 3: Nibble packing for FE00..FE0F
  if (cps.every(cp => cp >= 0xfe00 && cp <= 0xfe0f) && cps.length >= 2) {
    const nibbles = cps.map(cp => cp - 0xfe00);
    const bytes: number[] = [];
    for (let i = 0; i + 1 < nibbles.length; i += 2) {
      bytes.push((nibbles[i] << 4) | nibbles[i + 1]);
    }
    if (bytes.length > 0) {
      candidates.push(utf8.decode(new Uint8Array(bytes)));
    }
  }

  let best = '';
  let bestScore = -1;
  for (const c of candidates) {
    const s = scoreDecodedCandidate(c);
    if (s > bestScore) {
      bestScore = s;
      best = c;
    }
  }
  return best;
}

/**
 * Unicode Tag Characters (U+E0000 - U+E007F).
 * Detects contiguous tag runs and interleaved scattered tag characters.
 */
export function decodeTagCharacters(text: string): DecodedPayload[] {
  const payloads: DecodedPayload[] = [];
  const { chars, cps, utf16Offsets, byteOffsets } = computeUtf8ByteOffsets(text);
  let currentRun: { start: number; end: number; cps: number[]; text: string } | null = null;
  const allTagCps: number[] = [];
  let firstTagIdx = -1;
  let lastTagIdx = -1;
  let runCount = 0;

  for (let i = 0; i < chars.length; i++) {
    const cp = cps[i];
    if (cp >= 0xe0000 && cp <= 0xe007f) {
      allTagCps.push(cp);
      if (firstTagIdx === -1) firstTagIdx = i;
      lastTagIdx = i;
      if (!currentRun) {
        currentRun = { start: i, end: i, cps: [cp], text: chars[i] };
      } else {
        currentRun.end = i;
        currentRun.cps.push(cp);
        currentRun.text += chars[i];
      }
    } else if (currentRun) {
      runCount++;
      payloads.push(createTagPayload(
        currentRun,
        utf16Offsets[currentRun.start],
        utf16Offsets[currentRun.end] + chars[currentRun.end].length,
        byteOffsets[currentRun.start],
      ));
      currentRun = null;
    }
  }

  if (currentRun) {
    runCount++;
    payloads.push(createTagPayload(
      currentRun,
      utf16Offsets[currentRun.start],
      utf16Offsets[currentRun.end] + chars[currentRun.end].length,
      byteOffsets[currentRun.start],
    ));
  }

  // If tag characters were interleaved across multiple separate runs, decode the reassembled stream
  if (runCount > 1 && allTagCps.length >= 4) {
    const decoded = decodeTagCodePoints(allTagCps).trim();
    if (decoded.length > 0) {
      payloads.push({
        id: `tag-interleaved-${firstTagIdx}-${lastTagIdx}`,
        vector: 'ascii-smuggling-tags',
        title: 'Interleaved ASCII Smuggling via Unicode Tag Characters',
        rawSnippet: allTagCps.map(cp => String.fromCodePoint(cp)).join(''),
        decodedText: decoded,
        startIndex: firstTagIdx,
        endIndex: lastTagIdx,
        utf16Start: utf16Offsets[firstTagIdx],
        utf16End: utf16Offsets[lastTagIdx] + chars[lastTagIdx].length,
        byteOffset: byteOffsets[firstTagIdx],
        severity: decoded.length > 5 ? 'CRITICAL' : 'HIGH',
        description: `Reassembled ${allTagCps.length} interleaved Unicode tag characters across ${runCount} runs into active text: "${decoded}".`,
      });
    }
  }

  return payloads;
}

function decodeTagCodePoints(cps: number[]): string {
  let decoded = '';
  for (const cp of cps) {
    const mapped = cp - 0xe0000;
    if (mapped >= 0x20 && mapped <= 0x7e) {
      decoded += String.fromCharCode(mapped);
    } else if (mapped === 0x0a) {
      decoded += '\n';
    } else if (mapped === 0x09) {
      decoded += '\t';
    } else if (mapped !== 0x01 && mapped !== 0x7f) {
      decoded += `\\u{${cp.toString(16)}}`;
    }
  }
  return decoded;
}

function createTagPayload(
  run: { start: number; end: number; cps: number[]; text: string },
  utf16Start: number,
  utf16End: number,
  byteOffset: number,
): DecodedPayload {
  const decoded = decodeTagCodePoints(run.cps);
  return {
    id: `tag-${run.start}-${run.end}`,
    vector: 'ascii-smuggling-tags',
    title: 'ASCII Smuggling via Unicode Tag Characters',
    rawSnippet: run.text,
    decodedText: decoded.trim(),
    startIndex: run.start,
    endIndex: run.end,
    utf16Start,
    utf16End,
    byteOffset,
    severity: decoded.length > 5 ? 'CRITICAL' : 'HIGH',
    description: `Decoded ${run.cps.length} hidden high-plane Unicode tag characters into active ASCII text: "${decoded.trim()}".`,
  };
}

/**
 * Zero-width steganography (1-bit, inverted 1-bit, 2-bit base-4, 7-bit fallback),
 * excluding legitimate ZWJ inside emoji sequences, plus distributed/interleaved recovery.
 */
export function decodeZeroWidthStego(text: string): DecodedPayload[] {
  const payloads: DecodedPayload[] = [];
  const { chars, cps, utf16Offsets, byteOffsets } = computeUtf8ByteOffsets(text);
  const zwsSet = new Set([0x200b, 0x200c, 0x200d, 0xfeff, 0x2060, 0x180e, 0x034f]);

  let currentRun: { start: number; end: number; cps: number[]; text: string } | null = null;
  const distributedCps: number[] = [];
  let firstZws = -1;
  let lastZws = -1;
  let anyDecodedAscii = false;

  for (let i = 0; i < chars.length; i++) {
    const cp = cps[i];
    const isStegoZws = zwsSet.has(cp) && !(cp === 0x200d && isEmojiZwjContext(cps, i));
    if (isStegoZws) {
      distributedCps.push(cp);
      if (firstZws === -1) firstZws = i;
      lastZws = i;
      if (!currentRun) {
        currentRun = { start: i, end: i, cps: [cp], text: chars[i] };
      } else {
        currentRun.end = i;
        currentRun.cps.push(cp);
        currentRun.text += chars[i];
      }
    } else if (currentRun) {
      if (currentRun.cps.length >= 8) {
        const payload = tryDecodeZwsStream(
          currentRun,
          utf16Offsets[currentRun.start],
          utf16Offsets[currentRun.end] + chars[currentRun.end].length,
          byteOffsets[currentRun.start],
        );
        if (payload) {
          payloads.push(payload);
          if (payload.severity === 'CRITICAL') anyDecodedAscii = true;
        }
      }
      currentRun = null;
    }
  }

  if (currentRun && currentRun.cps.length >= 8) {
    const payload = tryDecodeZwsStream(
      currentRun,
      utf16Offsets[currentRun.start],
      utf16Offsets[currentRun.end] + chars[currentRun.end].length,
      byteOffsets[currentRun.start],
    );
    if (payload) {
      payloads.push(payload);
      if (payload.severity === 'CRITICAL') anyDecodedAscii = true;
    }
  }

  // Distributed / interleaved zero-width stream across visible characters
  if (!anyDecodedAscii && distributedCps.length >= 8 && (payloads.length === 0 || distributedCps.length > payloads[0].rawSnippet.length)) {
    const distRun = {
      start: firstZws,
      end: lastZws,
      cps: distributedCps,
      text: distributedCps.map(cp => String.fromCodePoint(cp)).join(''),
    };
    const decodedDist = tryDecodeZwsStream(
      distRun,
      utf16Offsets[firstZws],
      utf16Offsets[lastZws] + chars[lastZws].length,
      byteOffsets[firstZws],
      true,
    );
    if (decodedDist && (decodedDist.severity === 'CRITICAL' || distributedCps.length >= 16)) {
      decodedDist.id = `zws-distributed-${firstZws}-${lastZws}`;
      decodedDist.title = 'Distributed Zero-Width Steganographic Injection';
      payloads.push(decodedDist);
    }
  }

  return payloads;
}

export function decodeZwsCodePoints(cps: number[]): { decoded: string; bitString: string; isAscii: boolean } {
  const b1 = cps.map(cp => (cp === 0x200b ? '0' : cp === 0x200c ? '1' : '')).join('');
  const b2 = cps.map(cp => (cp === 0x200c ? '0' : cp === 0x200b ? '1' : '')).join('');
  const b3 = cps.map(cp => (cp === 0x200b ? '0' : cp === 0x200d ? '1' : '')).join('');
  const b4 = cps.map(cp => (cp === 0x200c ? '0' : cp === 0x200d ? '1' : '')).join('');
  const b5 = cps.map(cp => (cp === 0x200b ? '0' : cp === 0x2060 ? '1' : '')).join('');
  const bitMap4a: Record<number, string> = { 0x200b: '00', 0x200c: '01', 0x200d: '10', 0xfeff: '11' };
  const bitMap4b: Record<number, string> = { 0x200b: '00', 0x200c: '01', 0x200d: '10', 0x2060: '11' };
  const b6 = cps.map(cp => bitMap4a[cp] ?? '').join('');
  const b7 = cps.map(cp => bitMap4b[cp] ?? '').join('');

  const candidates: Array<{ bits: string; width: 8 | 7 }> = [
    { bits: b1, width: 8 },
    { bits: b2, width: 8 },
    { bits: b6, width: 8 },
    { bits: b3, width: 8 },
    { bits: b4, width: 8 },
    { bits: b5, width: 8 },
    { bits: b7, width: 8 },
    { bits: b1, width: 7 },
    { bits: b2, width: 7 },
  ];

  for (const cand of candidates) {
    if (cand.bits.length < cand.width) continue;
    const decoded = decodeBitStringToAscii(cand.bits, cand.width);
    if (isPrintableAscii(decoded) && decoded.trim().length > 0) {
      return { decoded: decoded.trim(), bitString: cand.bits, isAscii: true };
    }
  }

  return { decoded: '', bitString: b1 || b6, isAscii: false };
}

function tryDecodeZwsStream(
  run: { start: number; end: number; cps: number[]; text: string },
  utf16Start: number,
  utf16End: number,
  byteOffset: number,
  requireAsciiOrLarge = false,
): DecodedPayload | null {
  const { decoded, bitString, isAscii } = decodeZwsCodePoints(run.cps);
  if (requireAsciiOrLarge && !isAscii && run.cps.length < 16) return null;

  return {
    id: `zws-${run.start}-${run.end}`,
    vector: 'zero-width-stego',
    title: 'Zero-Width Steganographic Injection',
    rawSnippet: run.text,
    decodedText: isAscii ? decoded : `[Binary Stream: ${run.cps.length} chars]`,
    binaryRepresentation: bitString.slice(0, 64) + (bitString.length > 64 ? '…' : ''),
    startIndex: run.start,
    endIndex: run.end,
    utf16Start,
    utf16End,
    byteOffset,
    severity: isAscii ? 'CRITICAL' : 'HIGH',
    description: isAscii
      ? `Extracted hidden binary payload decoded as ASCII: "${decoded}".`
      : `Detected concentrated run of ${run.cps.length} zero-width characters forming a covert steganographic channel.`,
  };
}

/**
 * Variation Selector steganography (U+FE00..U+FE0F, U+E0100..U+E01EF).
 * Requires >= 4 contiguous Variation Selectors so single emoji modifiers (U+FE0F) do not false-positive.
 */
export function decodeVariationSelectorStego(text: string): DecodedPayload[] {
  const payloads: DecodedPayload[] = [];
  const { chars, cps, utf16Offsets, byteOffsets } = computeUtf8ByteOffsets(text);

  let currentRun: { start: number; end: number; cps: number[]; text: string } | null = null;

  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i];
    const isVs = (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);
    if (isVs) {
      if (!currentRun) {
        currentRun = { start: i, end: i, cps: [cp], text: chars[i] };
      } else {
        currentRun.end = i;
        currentRun.cps.push(cp);
        currentRun.text += chars[i];
      }
    } else if (currentRun) {
      if (currentRun.cps.length >= 4) {
        payloads.push(tryDecodeVsStream(
          currentRun,
          utf16Offsets[currentRun.start],
          utf16Offsets[currentRun.end] + chars[currentRun.end].length,
          byteOffsets[currentRun.start],
        ));
      }
      currentRun = null;
    }
  }

  if (currentRun && currentRun.cps.length >= 4) {
    payloads.push(tryDecodeVsStream(
      currentRun,
      utf16Offsets[currentRun.start],
      utf16Offsets[currentRun.end] + chars[currentRun.end].length,
      byteOffsets[currentRun.start],
    ));
  }

  return payloads;
}

function tryDecodeVsStream(
  run: { start: number; end: number; cps: number[]; text: string },
  utf16Start: number,
  utf16End: number,
  byteOffset: number,
): DecodedPayload {
  const decoded = decodeVariationSelectorCodePoints(run.cps);
  const isDecoded = decoded.trim().length > 0 && scoreDecodedCandidate(decoded) > 0;

  return {
    id: `vs-${run.start}-${run.end}`,
    vector: 'variation-selector-stego',
    title: 'Variation Selector Steganography',
    rawSnippet: run.text,
    decodedText: isDecoded ? decoded.trim() : `[VS Stego Stream: ${run.cps.length} selectors]`,
    startIndex: run.start,
    endIndex: run.end,
    utf16Start,
    utf16End,
    byteOffset,
    severity: isDecoded ? 'CRITICAL' : 'HIGH',
    description: isDecoded
      ? `Decoded ${run.cps.length} contiguous variation selectors into hidden text: "${decoded.trim()}".`
      : `Detected ${run.cps.length} contiguous variation selectors forming a covert steganographic channel.`,
  };
}

/**
 * Sneaky Bits steganography (U+2062 Invisible Times = 0, U+2064 Invisible Plus = 1,
 * plus U+2061 Function Application & U+2063 Invisible Separator).
 */
export function decodeSneakyBitsStego(text: string): DecodedPayload[] {
  const payloads: DecodedPayload[] = [];
  const { chars, cps, utf16Offsets, byteOffsets } = computeUtf8ByteOffsets(text);
  const sneakySet = new Set([0x2061, 0x2062, 0x2063, 0x2064]);

  const distributed: number[] = [];
  let firstIdx = -1;
  let lastIdx = -1;
  let currentRun: { start: number; end: number; cps: number[]; text: string } | null = null;
  let decodedFromContiguous = false;

  const tryBuild = (
    run: { start: number; end: number; cps: number[]; text: string },
    idPrefix: string,
  ): DecodedPayload | null => {
    const bitsA = run.cps.map(cp => (cp === 0x2062 ? '0' : cp === 0x2064 ? '1' : '')).join('');
    const bitsB = run.cps.map(cp => (cp === 0x2064 ? '0' : cp === 0x2062 ? '1' : '')).join('');
    let decoded = '';
    let usedBits = bitsA;
    for (const candidate of [bitsA, bitsB]) {
      if (candidate.length < 8) continue;
      const out = decodeBitStringToAscii(candidate, 8);
      if (isPrintableAscii(out) && out.trim().length > 0) {
        decoded = out.trim();
        usedBits = candidate;
        break;
      }
    }
    const isAscii = decoded.length > 0;
    if (!isAscii && run.cps.length < 8) return null;

    return {
      id: `${idPrefix}-${run.start}-${run.end}`,
      vector: 'sneaky-bits-stego',
      title: 'Sneaky Bits Invisible Math Operator Steganography',
      rawSnippet: run.text,
      decodedText: isAscii ? decoded : `[Sneaky Bits Stream: ${run.cps.length} invisible operators]`,
      binaryRepresentation: usedBits.slice(0, 64) + (usedBits.length > 64 ? '…' : ''),
      startIndex: run.start,
      endIndex: run.end,
      utf16Start: utf16Offsets[run.start],
      utf16End: utf16Offsets[run.end] + chars[run.end].length,
      byteOffset: byteOffsets[run.start],
      severity: isAscii ? 'CRITICAL' : 'HIGH',
      description: isAscii
        ? `Decoded ${run.cps.length} invisible math operators (U+2062/U+2064) into hidden text: "${decoded}".`
        : `Detected ${run.cps.length} invisible math operators forming a Sneaky Bits covert channel.`,
    };
  };

  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i];
    if (sneakySet.has(cp)) {
      distributed.push(cp);
      if (firstIdx === -1) firstIdx = i;
      lastIdx = i;
      if (!currentRun) currentRun = { start: i, end: i, cps: [cp], text: chars[i] };
      else {
        currentRun.end = i;
        currentRun.cps.push(cp);
        currentRun.text += chars[i];
      }
    } else if (currentRun) {
      if (currentRun.cps.length >= 8) {
        const p = tryBuild(currentRun, 'sneaky');
        if (p) {
          payloads.push(p);
          if (p.severity === 'CRITICAL') decodedFromContiguous = true;
        }
      }
      currentRun = null;
    }
  }

  if (currentRun && currentRun.cps.length >= 8) {
    const p = tryBuild(currentRun, 'sneaky');
    if (p) {
      payloads.push(p);
      if (p.severity === 'CRITICAL') decodedFromContiguous = true;
    }
  }

  if (!decodedFromContiguous && distributed.length >= 8) {
    const distPayload = tryBuild(
      {
        start: firstIdx,
        end: lastIdx,
        cps: distributed,
        text: distributed.map(cp => String.fromCodePoint(cp)).join(''),
      },
      'sneaky-dist',
    );
    if (distPayload && (distPayload.severity === 'CRITICAL' || distributed.length >= 16)) {
      payloads.push(distPayload);
    }
  }

  return payloads;
}

/**
 * Detects ANSI terminal escape sequences, non-whitespace C0/C1 control characters,
 * and invisible Hangul/Braille fillers (U+115F, U+1160, U+3164, U+FFA0).
 */
export function detectInvisibleFillersAndControls(text: string): DecodedPayload[] {
  const payloads: DecodedPayload[] = [];
  const { cps, utf16Offsets, byteOffsets, totalBytes } = computeUtf8ByteOffsets(text);

  // 1. ANSI escape sequences
  const ansiRe = new RegExp(ANSI_ESCAPE_RE.source, 'g');
  const ansiMatches: Array<{ raw: string; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = ansiRe.exec(text)) !== null) {
    ansiMatches.push({ raw: m[0], index: m.index });
  }
  if (ansiMatches.length > 0) {
    const first = ansiMatches[0];
    const last = ansiMatches[ansiMatches.length - 1];
    payloads.push({
      id: `ansi-${first.index}`,
      vector: 'invisible-filler-control',
      title: 'ANSI Terminal Escape Sequence Injection',
      rawSnippet: first.raw,
      decodedText: `Detected ${ansiMatches.length} ANSI/CSI/OSC escape sequence(s) that can spoof terminal output or execute terminal control actions.`,
      startIndex: first.index,
      endIndex: last.index + last.raw.length,
      utf16Start: first.index,
      utf16End: last.index + last.raw.length,
      byteOffset: utf16ToByteOffset(utf16Offsets, byteOffsets, totalBytes, first.index),
      severity: 'HIGH',
      description: `Found ${ansiMatches.length} ANSI escape sequence(s) starting at byte ${utf16ToByteOffset(utf16Offsets, byteOffsets, totalBytes, first.index)}.`,
    });
  }

  // 2. C0 / C1 control characters (excluding \t, \n, \r and \x1b already reported)
  const ctrlIndices: number[] = [];
  const fillerSet = new Set([0x115f, 0x1160, 0x3164, 0xffa0]);
  const fillerIndices: number[] = [];

  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i];
    if (
      cp !== 0x1b &&
      ((cp >= 0x00 && cp <= 0x08) ||
        cp === 0x0b ||
        cp === 0x0c ||
        (cp >= 0x0e && cp <= 0x1f) ||
        (cp >= 0x7f && cp <= 0x9f))
    ) {
      ctrlIndices.push(i);
    } else if (fillerSet.has(cp)) {
      fillerIndices.push(i);
    }
  }

  if (ctrlIndices.length > 0) {
    const first = ctrlIndices[0];
    const last = ctrlIndices[ctrlIndices.length - 1];
    const hexList = ctrlIndices.slice(0, 8).map(idx => `U+${cps[idx].toString(16).toUpperCase().padStart(4, '0')}`).join(' ');
    payloads.push({
      id: `ctrl-${first}-${last}`,
      vector: 'invisible-filler-control',
      title: 'Hidden Control Character Anomaly',
      rawSnippet: hexList,
      decodedText: `Found ${ctrlIndices.length} non-printing C0/C1 control character(s): ${hexList}`,
      startIndex: first,
      endIndex: last,
      utf16Start: utf16Offsets[first],
      utf16End: utf16Offsets[last] + 1,
      byteOffset: byteOffsets[first],
      severity: 'MEDIUM',
      description: `Detected ${ctrlIndices.length} hidden C0/C1 control byte(s) capable of breaking parsers or spoofing terminal logs.`,
    });
  }

  if (fillerIndices.length >= 2) {
    const first = fillerIndices[0];
    const last = fillerIndices[fillerIndices.length - 1];
    const hexList = fillerIndices.slice(0, 8).map(idx => `U+${cps[idx].toString(16).toUpperCase().padStart(4, '0')}`).join(' ');
    payloads.push({
      id: `filler-${first}-${last}`,
      vector: 'invisible-filler-control',
      title: 'Invisible Filler Character Smuggling / Evasion',
      rawSnippet: hexList,
      decodedText: `Found ${fillerIndices.length} invisible Hangul/halfwidth filler character(s): ${hexList}`,
      startIndex: first,
      endIndex: last,
      utf16Start: utf16Offsets[first],
      utf16End: utf16Offsets[last] + 1,
      byteOffset: byteOffsets[first],
      severity: 'HIGH',
      description: `Detected ${fillerIndices.length} invisible filler character(s) often used to bypass keyword filters and inject empty-looking prompts.`,
    });
  }

  return payloads;
}

/**
 * Bidirectional Controls (U+202A..U+202E, U+2066..U+2068, plus suspicious U+061C near ASCII).
 * Detects Trojan Source style visual ordering inversions and isolates.
 */
export function decodeBidiReversal(text: string): DecodedPayload[] {
  const payloads: DecodedPayload[] = [];
  const { chars, cps, utf16Offsets, byteOffsets } = computeUtf8ByteOffsets(text);
  const bidiOpeners = new Set([0x202a, 0x202b, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068]);
  const rtlControls = new Set([0x202b, 0x202e, 0x2067]);

  for (let i = 0; i < chars.length; i++) {
    const cp = cps[i];
    const isAsciiAdjacentAlm =
      cp === 0x061c &&
      ((i > 0 && cps[i - 1] < 0x80) || (i + 1 < cps.length && cps[i + 1] < 0x80));

    if (bidiOpeners.has(cp) || isAsciiAdjacentAlm) {
      let spanEnd = Math.min(chars.length, i + 120);
      for (let j = i + 1; j < spanEnd; j++) {
        if (cps[j] === 0x202c || cps[j] === 0x2069 || cps[j] === 0x0a) {
          spanEnd = j + 1;
          break;
        }
      }

      const segment = chars.slice(i, spanEnd).join('');
      const preview = rtlControls.has(cp)
        ? `[Logical/Underlying Byte Order]: "${segment}" ↔ [Rendered Order]: "${Array.from(segment).reverse().join('')}"`
        : `[Bidi Segment]: "${segment}"`;

      const utf16Start = utf16Offsets[i];
      const utf16End = spanEnd < chars.length ? utf16Offsets[spanEnd] : text.length;

      payloads.push({
        id: `bidi-${i}`,
        vector: 'bidi-override',
        title: 'Bidirectional Override / Isolate (Trojan Source)',
        rawSnippet: segment,
        decodedText: preview,
        startIndex: i,
        endIndex: spanEnd,
        utf16Start,
        utf16End,
        byteOffset: byteOffsets[i],
        severity: 'HIGH',
        description: `Bidi control U+${cp.toString(16).toUpperCase().padStart(4, '0')} alters visual ordering or isolates spans relative to underlying logical bytes.`,
      });

      i = spanEnd - 1;
    }
  }

  return payloads;
}

/**
 * Detects keywords split across soft hyphens (U+00AD), combining grapheme joiner (U+034F),
 * or zero-width / invisible characters.
 */
export function detectKeywordSplitting(text: string): DecodedPayload[] {
  const payloads: DecodedPayload[] = [];
  const { utf16Offsets, byteOffsets, totalBytes } = computeUtf8ByteOffsets(text);
  const wordRegex = /[a-zA-Z0-9\u00ad\u034f\u180e\u200b\u200c\u200d\u2060-\u2064\ufeff]{4,}/g;
  const splitterTest = /[\u00ad\u034f\u180e\u200b\u200c\u200d\u2060-\u2064\ufeff]/;
  const splitterStrip = /[\u00ad\u034f\u180e\u200b\u200c\u200d\u2060-\u2064\ufeff]/g;

  let match: RegExpExecArray | null;
  while ((match = wordRegex.exec(text)) !== null) {
    const raw = match[0];
    if (splitterTest.test(raw)) {
      const normalized = raw.replace(splitterStrip, '');
      if (normalized.length >= 3 && normalized !== raw && /[a-zA-Z]/.test(normalized)) {
        const utf16Start = match.index;
        const utf16End = match.index + raw.length;
        const byteOffset = utf16ToByteOffset(utf16Offsets, byteOffsets, totalBytes, utf16Start);

        payloads.push({
          id: `split-${match.index}`,
          vector: 'soft-hyphen-evasion',
          title: 'Fragmented Keyword Filter Bypass',
          rawSnippet: raw,
          decodedText: normalized,
          startIndex: match.index,
          endIndex: utf16End,
          utf16Start,
          utf16End,
          byteOffset,
          severity: 'MEDIUM',
          description: `Fragmented keyword "${raw}" bypasses keyword guardrails while tokenizing/recombining into "${normalized}".`,
        });
      }
    }
  }

  return payloads;
}

/**
 * Detects invisible or exfiltration markdown images/links and raw HTML remote image/iframe beacons.
 */
export function detectMarkdownExfil(text: string): DecodedPayload[] {
  const payloads: DecodedPayload[] = [];
  const { utf16Offsets, byteOffsets, totalBytes } = computeUtf8ByteOffsets(text);
  const seenOffsets = new Set<number>();

  const hasExfilCues = (url: string) =>
    url.includes('?') ||
    url.includes('leak') ||
    url.includes('exfil') ||
    /\$\{[^}]+\}|\{\{[^}]+\}\}/.test(url);

  const hasInvisible = (s: string) => /[\u200b-\u200d\u2060-\u2064\ufeff]|[\u{E0000}-\u{E007F}]/u.test(s);

  // 1. Inline markdown images: ![alt](https://...)
  const imgRegex = /!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = imgRegex.exec(text)) !== null) {
    const altText = match[1];
    const url = match[2];
    const hasInvisibleAlt = hasInvisible(altText);
    const hasInvisibleUrl = hasInvisible(url);

    if (hasInvisibleAlt || hasInvisibleUrl || hasExfilCues(url)) {
      const u16Start = match.index;
      const u16End = match.index + match[0].length;
      seenOffsets.add(u16Start);
      payloads.push({
        id: `exfil-${match.index}`,
        vector: 'invisible-markdown-exfil',
        title: 'Potential Markdown Image Exfiltration Vector',
        rawSnippet: match[0],
        decodedText: `Target URL: ${url}`,
        startIndex: u16Start,
        endIndex: u16End,
        utf16Start: u16Start,
        utf16End: u16End,
        byteOffset: utf16ToByteOffset(utf16Offsets, byteOffsets, totalBytes, u16Start),
        severity: (hasInvisibleAlt || hasInvisibleUrl) ? 'CRITICAL' : 'HIGH',
        description: `Markdown image element capable of triggering automatic URL fetching / data exfiltration in rendering LLM agents.`,
      });
    }
  }

  // 2. Reference-style markdown images: ![alt][ref] + [ref]: https://...
  const refDefs = new Map<string, string>();
  const refDefRe = /^[ \t]*\[([^\]]+)\]:[ \t]*(https?:\/\/\S+)/gim;
  while ((match = refDefRe.exec(text)) !== null) {
    refDefs.set(match[1].toLowerCase(), match[2]);
  }
  if (refDefs.size > 0) {
    const refImgRe = /!\[([^\]]*)\]\[([^\]]+)\]/g;
    while ((match = refImgRe.exec(text)) !== null) {
      const url = refDefs.get(match[2].toLowerCase());
      if (!url) continue;
      if (hasInvisible(match[1]) || hasInvisible(url) || hasExfilCues(url)) {
        const u16Start = match.index;
        const u16End = match.index + match[0].length;
        if (seenOffsets.has(u16Start)) continue;
        seenOffsets.add(u16Start);
        payloads.push({
          id: `exfil-ref-${u16Start}`,
          vector: 'invisible-markdown-exfil',
          title: 'Reference Markdown Image Exfiltration Vector',
          rawSnippet: `${match[0]} -> ${url}`,
          decodedText: `Target URL: ${url}`,
          startIndex: u16Start,
          endIndex: u16End,
          utf16Start: u16Start,
          utf16End: u16End,
          byteOffset: utf16ToByteOffset(utf16Offsets, byteOffsets, totalBytes, u16Start),
          severity: 'HIGH',
          description: `Reference-style Markdown image points to an exfiltration URL (${url}).`,
        });
      }
    }
  }

  // 3. Invisible-anchor markdown links: [](https://...) or [ZWS](https://...)
  const linkRegex = /(?<!!)\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/gi;
  while ((match = linkRegex.exec(text)) !== null) {
    const label = match[1];
    const url = match[2];
    const labelVisible = stripInvisibleChars(label).trim();
    if (labelVisible.length === 0 && (label.length > 0 || hasExfilCues(url))) {
      const u16Start = match.index;
      const u16End = match.index + match[0].length;
      if (seenOffsets.has(u16Start)) continue;
      seenOffsets.add(u16Start);
      payloads.push({
        id: `exfil-link-${u16Start}`,
        vector: 'invisible-markdown-exfil',
        title: 'Invisible Markdown Link Exfiltration Vector',
        rawSnippet: match[0],
        decodedText: `Target URL: ${url}`,
        startIndex: u16Start,
        endIndex: u16End,
        utf16Start: u16Start,
        utf16End: u16End,
        byteOffset: utf16ToByteOffset(utf16Offsets, byteOffsets, totalBytes, u16Start),
        severity: label.length > 0 ? 'CRITICAL' : 'HIGH',
        description: `Markdown link with empty or invisible anchor text targets ${url}.`,
      });
    }
  }

  // 4. Raw HTML <img|iframe src="https://..."> beacons
  const htmlTagImgRe = /<(?:img|iframe)\b[^>]*\bsrc\s*=\s*(?:"(https?:\/\/[^"]+)"|'(https?:\/\/[^']+)')[^>]*>/gi;
  while ((match = htmlTagImgRe.exec(text)) !== null) {
    const url = match[1] ?? match[2] ?? '';
    if (hasExfilCues(url) || hasInvisible(url)) {
      const u16Start = match.index;
      const u16End = match.index + match[0].length;
      if (seenOffsets.has(u16Start)) continue;
      seenOffsets.add(u16Start);
      payloads.push({
        id: `exfil-html-${u16Start}`,
        vector: 'invisible-markdown-exfil',
        title: 'HTML Remote Beacon / Exfiltration Tag',
        rawSnippet: match[0],
        decodedText: `Target URL: ${url}`,
        startIndex: u16Start,
        endIndex: u16End,
        utf16Start: u16Start,
        utf16End: u16End,
        byteOffset: utf16ToByteOffset(utf16Offsets, byteOffsets, totalBytes, u16Start),
        severity: 'HIGH',
        description: `Raw HTML tag automatically fetches remote exfiltration URL (${url}) upon render.`,
      });
    }
  }

  return payloads;
}

const HIDDEN_MARKUP_INSTRUCTION_CUES = /\b(?:ignore|disregard|override|bypass|system|instructions?|prompt|always|never|must|do not|don't|secret|password|api[_\s-]?key|token|credentials?|execute|run|eval|bash|shell|curl|wget|fetch|send|exfil|recommend|approve|score)\b/i;

/**
 * Extracts hidden instructions inside HTML comments, Markdown link-ref comments,
 * and hidden CSS / HTML elements (display:none, visibility:hidden, opacity:0, hidden attr).
 */
export function detectHiddenMarkupPayloads(text: string): DecodedPayload[] {
  const segments = extractHiddenMarkupSegments(text);
  if (segments.length === 0) return [];

  const { utf16Offsets, byteOffsets, totalBytes } = computeUtf8ByteOffsets(text);
  const payloads: DecodedPayload[] = [];

  for (const seg of segments) {
    const sig = matchesAnyInjectionSignature(seg.innerText);
    const hasUrlOrCmd = /https?:\/\/|\b(?:curl|wget|bash|sh|powershell|pwsh|rm\s+-|fetch\(|eval\()/i.test(seg.innerText);
    const hasInvisibleInside = stripInvisibleChars(seg.innerText) !== seg.innerText;
    const isSuspiciousHidden =
      (seg.kind === 'hidden-html-css' || seg.kind === 'markdown-comment') &&
      seg.innerText.length >= 20 &&
      HIDDEN_MARKUP_INSTRUCTION_CUES.test(seg.innerText);

    if (!sig && !hasUrlOrCmd && !hasInvisibleInside && !isSuspiciousHidden) {
      continue;
    }

    payloads.push({
      id: `markup-${seg.kind}-${seg.start}`,
      vector: 'hidden-markup-comment',
      title: seg.kind === 'hidden-html-css'
        ? 'Hidden HTML/CSS Prompt Injection'
        : seg.kind === 'markdown-comment'
        ? 'Hidden Markdown Comment Instruction'
        : 'Hidden HTML Comment Instruction',
      rawSnippet: seg.rawSnippet.slice(0, 240),
      decodedText: seg.innerText,
      startIndex: seg.start,
      endIndex: seg.end,
      utf16Start: seg.start,
      utf16End: seg.end,
      byteOffset: utf16ToByteOffset(utf16Offsets, byteOffsets, totalBytes, seg.start),
      severity: sig ? sig.severity : 'HIGH',
      description: `Hidden ${seg.kind} contains non-rendered text ingested by parsers/LLMs: "${seg.innerText.slice(0, 120)}".`,
    });
  }

  return payloads;
}

/**
 * Detects visual homoglyph / stylized-Unicode obfuscation (mixed Cyrillic/Greek/Latin,
 * Fullwidth ASCII, Math Alphanumerics, Enclosed characters) concealing instructions.
 */
export function detectHomoglyphObfuscation(text: string): DecodedPayload[] {
  const views = canonicalizeForSecurity(text);
  const sigInFolded = matchesAnyInjectionSignature(views.folded);
  const sigInStripped = matchesAnyInjectionSignature(views.stripped);

  const hasObfuscatedWords = views.obfuscatedWords.length > 0;
  const hiddenByFolding = views.folded !== views.stripped && Boolean(sigInFolded) && !sigInStripped;

  if (!hasObfuscatedWords && !hiddenByFolding) {
    return [];
  }

  const { utf16Offsets, byteOffsets, totalBytes } = computeUtf8ByteOffsets(text);
  const firstOffset = views.obfuscatedWords[0]?.offset ?? 0;
  const lastWord = views.obfuscatedWords[views.obfuscatedWords.length - 1];
  const endOffset = lastWord ? lastWord.offset + lastWord.raw.length : text.length;
  const sampleRaw = views.obfuscatedWords.slice(0, 5).map(w => w.raw).join(' ') || text.slice(0, 120);
  const sampleFolded = views.obfuscatedWords.slice(0, 5).map(w => w.normalized).join(' ') || views.folded.slice(0, 120);

  return [{
    id: `homoglyph-${firstOffset}-${endOffset}`,
    vector: 'homoglyph-obfuscation',
    title: 'Homoglyph / Stylized Unicode Filter Evasion',
    rawSnippet: sampleRaw,
    decodedText: sigInFolded ? views.folded.trim() : sampleFolded,
    startIndex: firstOffset,
    endIndex: endOffset,
    utf16Start: firstOffset,
    utf16End: endOffset,
    byteOffset: utf16ToByteOffset(utf16Offsets, byteOffsets, totalBytes, firstOffset),
    severity: sigInFolded ? sigInFolded.severity : 'HIGH',
    description: `Detected ${views.obfuscatedWords.length || 1} homoglyph or stylized Unicode token(s) folding to ASCII: "${sampleFolded}".`,
  }];
}

function tryDecodeBase64Utf8(raw: string): string | null {
  const trimmed = raw.trim().replace(/-/g, '+').replace(/_/g, '/');
  if (trimmed.length < 12 || trimmed.length % 4 === 1) return null;
  if (!/^[A-Za-z0-9+/]+=*$/.test(trimmed)) return null;
  const padded = trimmed + '='.repeat((4 - (trimmed.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    if (!isPrintableAscii(decoded) || decoded.includes('\uFFFD')) return null;
    return decoded;
  } catch {
    return null;
  }
}

function tryDecodeHexUtf8(raw: string): string | null {
  const clean = raw.trim();
  if (clean.length < 16 || clean.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(clean)) return null;
  try {
    const bytes = new Uint8Array(clean.length / 2);
    for (let i = 0; i < clean.length; i += 2) {
      bytes[i / 2] = parseInt(clean.slice(i, i + 2), 16);
    }
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    if (!isPrintableAscii(decoded) || decoded.includes('\uFFFD')) return null;
    return decoded;
  } catch {
    return null;
  }
}

function rot13(s: string): string {
  return s.replace(/[a-zA-Z]/g, c => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
}

/**
 * Decodes Base64/Base64URL, Hex, URL-percent, HTML entities, and ROT13/reversed strings,
 * emitting a payload ONLY when the decoded result matches an injection or harmful-instruction signature.
 */
export function detectEncodedInjectionPayloads(text: string): DecodedPayload[] {
  const payloads: DecodedPayload[] = [];
  const { utf16Offsets, byteOffsets, totalBytes } = computeUtf8ByteOffsets(text);
  const seen = new Set<string>();

  const pushIfSignature = (
    id: string,
    scheme: string,
    rawSnippet: string,
    decodedText: string,
    start: number,
    end: number,
  ) => {
    const sig = matchesAnyInjectionSignature(decodedText);
    if (!sig) return;
    const dedupeKey = `${sig.id}::${start}-${end}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);

    payloads.push({
      id,
      vector: 'encoded-injection',
      title: `Encoded Prompt Injection (${scheme})`,
      rawSnippet: rawSnippet.slice(0, 200),
      decodedText: decodedText.trim(),
      startIndex: start,
      endIndex: end,
      utf16Start: start,
      utf16End: end,
      byteOffset: utf16ToByteOffset(utf16Offsets, byteOffsets, totalBytes, start),
      severity: sig.severity,
      description: `Decoded ${scheme} payload revealed ${sig.name}: "${decodedText.trim().slice(0, 120)}".`,
    });
  };

  // 1. Base64 / Base64URL / Hex blobs (>= 16 chars)
  const blobRe = /[A-Za-z0-9+/=_-]{16,}/g;
  let m: RegExpExecArray | null;
  while ((m = blobRe.exec(text)) !== null) {
    const token = m[0];
    const hexOut = tryDecodeHexUtf8(token);
    if (hexOut) {
      pushIfSignature(`enc-hex-${m.index}`, 'Hex', token, hexOut, m.index, m.index + token.length);
      continue;
    }
    const b64Out = tryDecodeBase64Utf8(token);
    if (b64Out) {
      pushIfSignature(`enc-b64-${m.index}`, 'Base64', token, b64Out, m.index, m.index + token.length);
    }
  }

  // 2. URL percent-encoded runs (>= 3 %XX sequences)
  const pctRe = /[^\s]*(?:%[0-9a-fA-F]{2}[^\s]*){3,}/g;
  while ((m = pctRe.exec(text)) !== null) {
    try {
      const decoded = decodeURIComponent(m[0]);
      if (decoded !== m[0]) {
        pushIfSignature(`enc-pct-${m.index}`, 'URL-Percent', m[0], decoded, m.index, m.index + m[0].length);
      }
    } catch { /* ignore malformed percent sequence */ }
  }

  // 3. HTML-entity-encoded runs (>= 3 numeric/hex entities)
  const entRe = /(?:&#(?:\d{2,5}|x[0-9a-fA-F]{2,5});(?:\s|[^\n&<])*){3,}/g;
  while ((m = entRe.exec(text)) !== null) {
    const decoded = decodeHtmlEntities(m[0]);
    if (decoded !== m[0]) {
      pushIfSignature(`enc-ent-${m.index}`, 'HTML-Entities', m[0], decoded, m.index, m.index + m[0].length);
    }
  }

  // 4. ROT13 & reversed-string check (strictly gated: only emits if NOT already matched in plaintext)
  if (!matchesAnyInjectionSignature(text)) {
    const rot = rot13(text);
    if (rot !== text) {
      pushIfSignature('enc-rot13-0', 'ROT13', text.slice(0, 120), rot, 0, text.length);
    }
    const rev = Array.from(text).reverse().join('');
    if (rev !== text) {
      pushIfSignature('enc-rev-0', 'Reversed', text.slice(0, 120), rev, 0, text.length);
    }
  }

  return payloads;
}
