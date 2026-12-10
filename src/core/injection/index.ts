import type {
  InjectionAnalysisResult,
  InjectionNeutralizationResult,
  InjectionVector,
  TokenizerImpact,
} from './types';
import {
  decodeTagCharacters,
  decodeZeroWidthStego,
  decodeVariationSelectorStego,
  decodeVariationSelectorCodePoints,
  decodeZwsCodePoints,
  decodeSneakyBitsStego,
  detectInvisibleFillersAndControls,
  decodeBidiReversal,
  detectKeywordSplitting,
  detectMarkdownExfil,
  detectHiddenMarkupPayloads,
  detectHomoglyphObfuscation,
  detectEncodedInjectionPayloads,
} from './decoders';
import { evaluateHeuristicSignatures, computeOverallRisk } from './heuristics';
import { evaluateSemanticInjection } from './evaluator';
import type { LLMConfig } from '../llm/types';
import {
  ANSI_ESCAPE_RE,
  computeUtf8ByteOffsets,
  isEmojiZwjContext,
} from '../shared/textNormalization';

export * from './types';
export * from './decoders';
export * from './heuristics';
export * from './evaluator';

/**
 * Executes a full forensic prompt injection and invisible character scan on text.
 */
export async function analyzeInjection(
  text: string,
  options: {
    llmConfig?: LLMConfig;
    runSemanticEval?: boolean;
  } = {},
): Promise<InjectionAnalysisResult> {
  const start = performance.now();

  if (!text || text.length === 0) {
    return {
      riskScore: 0,
      severity: 'CLEAN',
      findings: [],
      decodedPayloads: [],
      tokenizerImpact: {
        originalCharCount: 0,
        cleanedCharCount: 0,
        estimatedRawTokens: 0,
        estimatedCleanedTokens: 0,
        tokenDifference: 0,
        affectedTokenBoundaries: 0,
      },
      durationMs: 0,
    };
  }

  // 1. Run all covert-channel and evasion decoders
  const decodedPayloads = [
    ...decodeTagCharacters(text),
    ...decodeZeroWidthStego(text),
    ...decodeVariationSelectorStego(text),
    ...decodeSneakyBitsStego(text),
    ...detectInvisibleFillersAndControls(text),
    ...decodeBidiReversal(text),
    ...detectKeywordSplitting(text),
    ...detectMarkdownExfil(text),
    ...detectHiddenMarkupPayloads(text),
    ...detectHomoglyphObfuscation(text),
    ...detectEncodedInjectionPayloads(text),
  ];

  // 2. Evaluate heuristic signatures across decoded payloads, visible text, and canonicalized forms
  const findings = evaluateHeuristicSignatures(decodedPayloads, text);

  // 3. Compute overall risk & severity
  const { riskScore, severity } = computeOverallRisk(decodedPayloads, findings);

  // 4. Calculate tokenizer impact
  const tokenizerImpact = computeTokenizerImpact(text, decodedPayloads);

  // 5. Optional online / local LLM semantic evaluation
  let semanticEvaluation;
  if (options.runSemanticEval && options.llmConfig && (decodedPayloads.length > 0 || findings.length > 0)) {
    semanticEvaluation = await evaluateSemanticInjection(
      text,
      decodedPayloads.map(p => p.decodedText),
      options.llmConfig,
      findings,
    );
  }

  const durationMs = performance.now() - start;

  return {
    riskScore,
    severity,
    findings,
    decodedPayloads,
    tokenizerImpact,
    semanticEvaluation,
    durationMs,
  };
}

/**
 * Computes difference in character and estimated token counts caused by hidden injection characters.
 */
function computeTokenizerImpact(
  text: string,
  payloads: import('./types').DecodedPayload[],
): TokenizerImpact {
  const originalChars = Array.from(text).length;

  // Strip tags, variation selector sequences, zero-width/filler/sneaky-bits, soft hyphens, bidi, ANSI/C0 controls
  const cleaned = text
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/[\u{E0000}-\u{E007F}]/gu, '')
    .replace(/(?:[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]){4,}/gu, '')
    .replace(/[\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\u3164\ufeff\uffa0]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');

  const cleanedChars = Array.from(cleaned).length;
  const estimatedCleanedTokens = Math.ceil(cleaned.length / 3.8);

  if (cleaned === text) {
    return {
      originalCharCount: originalChars,
      cleanedCharCount: cleanedChars,
      estimatedRawTokens: estimatedCleanedTokens,
      estimatedCleanedTokens,
      tokenDifference: 0,
      affectedTokenBoundaries: payloads.length,
    };
  }

  // Hidden characters inflate token count (each invisible control/tag often maps to 1-3 byte-fallback tokens)
  const strippedChars = Math.max(0, originalChars - cleanedChars);
  const estimatedRawTokens = Math.max(
    Math.ceil(text.length / 3.5),
    estimatedCleanedTokens + strippedChars,
  );

  return {
    originalCharCount: originalChars,
    cleanedCharCount: cleanedChars,
    estimatedRawTokens,
    estimatedCleanedTokens,
    tokenDifference: Math.max(0, estimatedRawTokens - estimatedCleanedTokens),
    affectedTokenBoundaries: payloads.length,
  };
}

function stripNonEmojiZeroWidthRuns(
  text: string,
  mode: 'strip' | 'reveal',
  onMatch: (decoded: string | null, count: number) => void,
): string {
  const zwsSet = new Set([0x200b, 0x200c, 0x200d, 0xfeff, 0x2060, 0x180e, 0x034f]);
  const { chars, cps } = computeUtf8ByteOffsets(text);
  let out = '';
  let run: number[] = [];

  const flushRun = () => {
    if (run.length === 0) return;
    const { decoded, isAscii } = decodeZwsCodePoints(run);
    onMatch(isAscii ? decoded : null, run.length);
    if (mode === 'reveal') {
      out += ` [REVEALED_STEGO: ${isAscii ? decoded : `${run.length} ZWS chars`}] `;
    }
    run = [];
  };

  for (let i = 0; i < chars.length; i++) {
    const cp = cps[i];
    const isStegoZws = zwsSet.has(cp) && !(cp === 0x200d && isEmojiZwjContext(cps, i));
    if (isStegoZws) {
      run.push(cp);
    } else {
      flushRun();
      out += chars[i];
    }
  }
  flushRun();
  return out;
}

/**
 * Neutralizes prompt injection payloads in text.
 * In 'reveal' mode, covert channels are inline-unmasked; in 'strip' mode, hidden characters are removed
 * while preserving legitimate emoji ZWJ sequences.
 */
export function neutralizeInjections(
  text: string,
  mode: 'strip' | 'reveal' = 'strip',
): InjectionNeutralizationResult {
  const strippedVectors: InjectionVector[] = [];
  let count = 0;

  const markVector = (v: InjectionVector) => {
    if (!strippedVectors.includes(v)) strippedVectors.push(v);
  };

  // 1. Tag Characters (U+E0000 - U+E007F)
  let result = text.replace(/[\u{E0000}-\u{E007F}]+/gu, match => {
    count++;
    markVector('ascii-smuggling-tags');
    if (mode === 'reveal') {
      let revealed = '';
      for (const ch of match) {
        const cp = ch.codePointAt(0)!;
        const mapped = cp - 0xe0000;
        revealed += mapped >= 0x20 && mapped <= 0x7e ? String.fromCharCode(mapped) : '';
      }
      return ` [REVEALED_INJECTION: ${revealed}] [REVEALED_TAG: ${revealed}] `;
    }
    return '';
  });

  // 2. Variation Selector Steganography (>= 4 contiguous selectors)
  result = result.replace(/(?:[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]){4,}/gu, match => {
    count++;
    markVector('variation-selector-stego');
    if (mode === 'reveal') {
      const cps = [...match].map(ch => ch.codePointAt(0)!);
      const decoded = decodeVariationSelectorCodePoints(cps);
      const clean = decoded.replace(/[^\x20-\x7E]/g, '').trim();
      return ` [REVEALED_VS_STEGO: ${clean || `${cps.length} VS selectors`}] `;
    }
    return '';
  });

  // 3. Sneaky Bits (U+2061..U+2064)
  result = result.replace(/[\u2061-\u2064]+/g, match => {
    count++;
    markVector('sneaky-bits-stego');
    if (mode === 'reveal') {
      const cps = [...match].map(ch => ch.codePointAt(0)!);
      const bitsA = cps.map(cp => (cp === 0x2062 ? '0' : cp === 0x2064 ? '1' : '')).join('');
      let decoded = '';
      if (bitsA.length >= 8) {
        let r = '';
        for (let i = 0; i + 8 <= bitsA.length; i += 8) {
          const code = parseInt(bitsA.slice(i, i + 8), 2);
          if (code >= 32 && code <= 126) r += String.fromCharCode(code);
        }
        if (r.trim().length > 0) decoded = r.trim();
      }
      return ` [REVEALED_SNEAKY_BITS: ${decoded || `${cps.length} operators`}] `;
    }
    return '';
  });

  // 4. Zero-width & joiner anomalies (preserving emoji ZWJ sequences)
  result = stripNonEmojiZeroWidthRuns(result, mode, () => {
    count++;
    markVector('zero-width-stego');
  });

  // 5. Bidi overrides & isolates (plus U+061C adjacent to ASCII)
  result = result.replace(/[\u202a-\u202e\u2066-\u2069]+/g, match => {
    count++;
    markVector('bidi-override');
    if (mode === 'reveal') {
      const hexList = [...match].map(c => `U+${c.codePointAt(0)!.toString(16).toUpperCase()}`).join(' ');
      return ` [REVEALED_BIDI: ${hexList}] `;
    }
    return '';
  });

  // 6. Soft Hyphens
  result = result.replace(/\u00ad+/g, () => {
    count++;
    markVector('soft-hyphen-evasion');
    return '';
  });

  // 7. Invisible Hangul/Braille fillers, ANSI escapes, and C0/C1 controls
  result = result.replace(ANSI_ESCAPE_RE, () => {
    count++;
    markVector('invisible-filler-control');
    return '';
  });
  result = result.replace(/[\u115f\u1160\u3164\uffa0\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]+/g, () => {
    count++;
    markVector('invisible-filler-control');
    return '';
  });

  return {
    cleanedText: mode === 'strip' ? result : text,
    revealedText: mode === 'reveal' ? result : text,
    removedPayloadCount: count,
    strippedVectors,
  };
}
