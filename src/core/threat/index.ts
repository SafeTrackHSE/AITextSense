import { extractCandidateSpans, type ExtractedSpan } from './extract';
import { decodeRecursive, type DecodeHop } from './decode';
import { THREAT_SIGNATURES, matchSignaturePatterns, type ThreatSignature } from './signatures';
import { computeThreatRisk } from './risk';
import { reviewCapability } from './capabilityReview';
import { isHighEntropyBlob } from './entropy';
import { severityRank } from '../shared/severity';
import { synthesizeKillChain } from '../security/explainer';
import {
  decodeTagCharacters,
  decodeZeroWidthStego,
  decodeVariationSelectorStego,
  decodeSneakyBitsStego,
} from '../injection/decoders';
import { canonicalizeForSecurity, extractHiddenMarkupSegments } from '../shared/textNormalization';
import type { ThreatAnalysisResult, ThreatAnalysisOptions, ThreatFinding, EncodingScheme } from './types';

export * from './types';
export { extractCandidateSpans } from './extract';
export { decodeRecursive } from './decode';
export { THREAT_SIGNATURES } from './signatures';
export { computeThreatRisk } from './risk';
export { reviewCapability } from './capabilityReview';

const MAX_CAPABILITY_REVIEW_CALLS = 6;

const OBFUSCATION_CUE_RE = /fromCharCode|fromCodePoint|\bchr\s*\(|\\x[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|%[0-9a-fA-F]{2}|`|['"]\s*\+\s*['"]|&#(?:\d+|x[0-9a-fA-F]+);|\[char\]|bytes\s*\(\s*\[|[A-Za-z0-9+/=_-]{20,}/i;

function buildFinding(
  sig: ThreatSignature,
  span: ExtractedSpan,
  matchedText: string,
  matchOffsetInSpan: number,
  decodedFrom?: DecodeHop[],
): ThreatFinding {
  const start = decodedFrom ? span.start : span.start + matchOffsetInSpan;
  const end = decodedFrom ? span.end : start + matchedText.length;

  return {
    id: `${sig.id}-${start}-${end}${decodedFrom ? '-decoded' : ''}`,
    ruleId: sig.id,
    vector: span.vector,
    severity: sig.severity,
    span: { start, end, text: decodedFrom ? span.text : matchedText },
    decodedFrom: decodedFrom?.map(h => ({ encoding: h.encoding, input: h.input, output: h.output })),
    explanation: sig.explanation,
  };
}

function matchAllWithOffsets(sig: ThreatSignature, text: string): Array<{ matchedText: string; offset: number }> {
  const flags = sig.pattern.flags.includes('g') ? sig.pattern.flags : sig.pattern.flags + 'g';
  const re = new RegExp(sig.pattern.source, flags);
  const results: Array<{ matchedText: string; offset: number }> = [];
  for (const m of text.matchAll(re)) {
    if (m.index !== undefined && m[0].length > 0) {
      results.push({ matchedText: m[0], offset: m.index });
    }
  }
  return results;
}

function vectorToEncoding(vector: string): EncodingScheme {
  switch (vector) {
    case 'ascii-smuggling-tags': return 'unicode-tags';
    case 'zero-width-stego': return 'zero-width-stego';
    case 'variation-selector-stego': return 'variation-selector-stego';
    case 'sneaky-bits-stego': return 'sneaky-bits-stego';
    default: return 'hidden-markup';
  }
}

/**
 * Runs the full offline threat pipeline across candidate spans, recursive decoders,
 * covert Unicode channels, hidden markup, canonicalized obfuscation views, and full raw text.
 */
export async function analyzeThreat(text: string, options: ThreatAnalysisOptions = {}): Promise<ThreatAnalysisResult> {
  const start = performance.now();
  if (!text) {
    return { riskScore: 0, severity: 'CLEAN', findings: [], spansExtracted: 0, decodedSpanCount: 0, capabilityReviewed: false, durationMs: performance.now() - start };
  }

  const spans = extractCandidateSpans(text);
  const findings: ThreatFinding[] = [];
  const seen = new Set<string>();
  let decodedSpanCount = 0;
  const unmatchedSuspiciousSpans: ExtractedSpan[] = [];

  for (const span of spans) {
    let spanMatched = false;

    // 1. Direct signature match on the raw span text
    for (const sig of THREAT_SIGNATURES) {
      const hits = matchAllWithOffsets(sig, span.text);
      for (const hit of hits) {
        const absStart = span.start + hit.offset;
        const absEnd = absStart + hit.matchedText.length;
        const key = `${sig.id}::${absStart}-${absEnd}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(buildFinding(sig, span, hit.matchedText, hit.offset));
        spanMatched = true;
      }
    }

    // 2. Decode encoded blobs, unmatched spans, or spans containing obfuscation cues
    const shouldTryDecode =
      span.vector === 'encoded-blob' ||
      span.vector === 'hidden-channel' ||
      !spanMatched ||
      OBFUSCATION_CUE_RE.test(span.text);

    if (shouldTryDecode) {
      const decoded = decodeRecursive(span.text);
      let decodedMatchedSig = false;
      if (decoded.chain.length > 0) {
        decodedSpanCount++;
        const decodedMatches = matchSignaturePatterns(decoded.finalText);
        for (const sig of decodedMatches) {
          const key = `${sig.id}::decoded::${span.start}-${span.end}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push(buildFinding(sig, span, decoded.finalText, 0, decoded.chain));
          spanMatched = true;
          decodedMatchedSig = true;
        }
      }

      // 2b. If span itself is a command wrapper (e.g. `echo <base64> | base64 -d | bash`),
      // inspect embedded base64/hex tokens inside it so hidden payloads are also decoded and surfaced
      if (!decodedMatchedSig && span.vector !== 'encoded-blob') {
        const innerBlobs = span.text.match(/[A-Za-z0-9+/=_-]{16,}/g) ?? [];
        for (const blob of innerBlobs) {
          const innerDecoded = decodeRecursive(blob);
          if (innerDecoded.chain.length === 0) continue;
          const innerMatches = matchSignaturePatterns(innerDecoded.finalText);
          if (innerMatches.length > 0) {
            decodedSpanCount++;
            for (const sig of innerMatches) {
              const key = `${sig.id}::decoded::${span.start}-${span.end}`;
              if (seen.has(key)) continue;
              seen.add(key);
              findings.push(buildFinding(sig, span, innerDecoded.finalText, 0, innerDecoded.chain));
              spanMatched = true;
            }
          }
        }
      }
    }

    if (!spanMatched && (span.vector === 'bare-command-line' || span.vector === 'fenced-code-block' || isHighEntropyBlob(span.text))) {
      unmatchedSuspiciousSpans.push(span);
    }
  }

  // 3. Covert Unicode / Hidden Markup Threat Pass
  const covertPayloads = [
    ...decodeTagCharacters(text),
    ...decodeZeroWidthStego(text),
    ...decodeVariationSelectorStego(text),
    ...decodeSneakyBitsStego(text),
  ];

  for (const cp of covertPayloads) {
    if (!cp.decodedText || cp.decodedText.startsWith('[')) continue;
    const uStart = cp.utf16Start ?? cp.startIndex;
    const uEnd = cp.utf16End ?? cp.endIndex;
    const covertHop: DecodeHop = {
      encoding: vectorToEncoding(cp.vector),
      input: cp.rawSnippet.slice(0, 80),
      output: cp.decodedText,
    };

    const directMatches = matchSignaturePatterns(cp.decodedText);
    const subDecode = directMatches.length === 0 ? decodeRecursive(cp.decodedText) : null;
    const targetText = subDecode && subDecode.chain.length > 0 ? subDecode.finalText : cp.decodedText;
    const matches = directMatches.length > 0 ? directMatches : matchSignaturePatterns(targetText);

    if (matches.length > 0) {
      decodedSpanCount++;
      const fullChain: DecodeHop[] = subDecode && subDecode.chain.length > 0
        ? [covertHop, ...subDecode.chain]
        : [covertHop];

      for (const sig of matches) {
        const key = `${sig.id}::covert::${uStart}-${uEnd}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({
          id: `${sig.id}-covert-${uStart}-${uEnd}`,
          ruleId: sig.id,
          vector: 'hidden-channel',
          severity: sig.severity,
          span: { start: uStart, end: uEnd, text: cp.decodedText },
          decodedFrom: fullChain,
          explanation: sig.explanation,
        });
      }
    }
  }

  for (const seg of extractHiddenMarkupSegments(text)) {
    const subDecode = decodeRecursive(seg.innerText);
    const targetText = subDecode.chain.length > 0 ? subDecode.finalText : seg.innerText;
    const matches = matchSignaturePatterns(targetText);
    if (matches.length > 0) {
      const hop: DecodeHop = { encoding: 'hidden-markup', input: seg.rawSnippet.slice(0, 80), output: seg.innerText };
      const fullChain = subDecode.chain.length > 0 ? [hop, ...subDecode.chain] : [hop];
      for (const sig of matches) {
        const key = `${sig.id}::markup::${seg.start}-${seg.end}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push({
          id: `${sig.id}-markup-${seg.start}-${seg.end}`,
          ruleId: sig.id,
          vector: 'hidden-channel',
          severity: sig.severity,
          span: { start: seg.start, end: seg.end, text: seg.innerText },
          decodedFrom: fullChain,
          explanation: sig.explanation,
        });
      }
    }
  }

  // 4. Full-text raw fallback pass (unconditional)
  for (const sig of THREAT_SIGNATURES) {
    const hits = matchAllWithOffsets(sig, text);
    for (const hit of hits) {
      const absStart = hit.offset;
      const absEnd = absStart + hit.matchedText.length;
      const key = `${sig.id}::${absStart}-${absEnd}`;
      if (seen.has(key)) continue;

      const alreadyCovered = findings.some(
        f => f.ruleId === sig.id && !(absEnd <= f.span.start || absStart >= f.span.end),
      );
      if (alreadyCovered) continue;

      seen.add(key);
      findings.push({
        id: `${sig.id}-fulltext-${absStart}-${absEnd}`,
        ruleId: sig.id,
        vector: sig.category === 'llm-harmful-instruction' ? 'harmful-directive' : 'bare-command-line',
        severity: sig.severity,
        span: { start: absStart, end: absEnd, text: hit.matchedText },
        explanation: sig.explanation,
      });
    }
  }

  // 5. Canonicalized / Obfuscated Full-Text Pass (catches ZWS/SHY splitting, homoglyphs, fullwidth, entities, PS backticks)
  const views = canonicalizeForSecurity(text);
  const backtickFree = views.folded.replace(/`([a-zA-Z])/g, '$1');
  const normalizedCandidates: Array<{ label: string; text: string; scheme: EncodingScheme }> = [];
  if (views.stripped !== text) normalizedCandidates.push({ label: 'stripped', text: views.stripped, scheme: 'zero-width-stego' });
  if (views.folded !== views.stripped) normalizedCandidates.push({ label: 'folded', text: views.folded, scheme: 'homoglyph-fold' });
  if (views.entityDecoded !== views.folded) normalizedCandidates.push({ label: 'entity', text: views.entityDecoded, scheme: 'html-entity' });
  if (backtickFree !== views.folded) normalizedCandidates.push({ label: 'backtick', text: backtickFree, scheme: 'ps-backtick' });

  for (const cand of normalizedCandidates) {
    for (const sig of THREAT_SIGNATURES) {
      if (findings.some(f => f.ruleId === sig.id)) continue;
      const hits = matchAllWithOffsets(sig, cand.text);
      for (const hit of hits) {
        const key = `${sig.id}::norm::${hit.offset}`;
        if (seen.has(key)) continue;
        seen.add(key);
        decodedSpanCount++;
        findings.push({
          id: `${sig.id}-norm-${cand.label}-${hit.offset}`,
          ruleId: sig.id,
          vector: sig.category === 'llm-harmful-instruction' ? 'harmful-directive' : 'hidden-channel',
          severity: sig.severity,
          span: { start: hit.offset, end: hit.offset + hit.matchedText.length, text: hit.matchedText },
          decodedFrom: [{ encoding: cand.scheme, input: text.slice(0, 120), output: hit.matchedText }],
          explanation: sig.explanation,
        });
      }
    }
  }

  // 6. Optional online / instruct-local AI capability review
  let capabilityReviewed = false;
  if (options.runCapabilityReview && options.llmConfig) {
    capabilityReviewed = true;
    let budget = MAX_CAPABILITY_REVIEW_CALLS;

    const bySeverity = [...findings].sort((x, y) => severityRank(y.severity) - severityRank(x.severity));
    for (const finding of bySeverity) {
      if (budget <= 0) break;
      budget--;
      const contextStart = Math.max(0, finding.span.start - 150);
      const surrounding = text.slice(contextStart, Math.min(text.length, finding.span.end + 150));
      const target = finding.decodedFrom && finding.decodedFrom.length > 0
        ? finding.decodedFrom[finding.decodedFrom.length - 1].output
        : finding.span.text;
      const outcome = await reviewCapability(target, surrounding, options.llmConfig);
      if (outcome.inconclusive || !outcome.explanation) {
        finding.llmReviewInconclusive = outcome.reason ?? 'The model did not return a usable explanation.';
      } else {
        finding.llmExplanation = outcome.explanation;
      }
    }

    for (const span of unmatchedSuspiciousSpans) {
      if (budget <= 0) break;
      budget--;
      const contextStart = Math.max(0, span.start - 150);
      const surrounding = text.slice(contextStart, Math.min(text.length, span.end + 150));
      const outcome = await reviewCapability(span.text, surrounding, options.llmConfig);
      if (outcome.inconclusive || !outcome.explanation || !outcome.severity || outcome.severity === 'CLEAN') continue;
      findings.push({
        id: `THR-LLM-${span.start}-${span.end}`,
        ruleId: 'THR-LLM-CAPABILITY-REVIEW',
        vector: span.vector,
        severity: outcome.severity,
        span: { start: span.start, end: span.end, text: span.text },
        explanation: outcome.explanation,
      });
    }
  }

  const killChains = synthesizeKillChain(
    findings,
    options.injectionFindings ?? [],
    options.decodedPayloads ?? covertPayloads,
  );
  let { riskScore, severity } = computeThreatRisk(findings);

  if (killChains.some(c => c.severity === 'CRITICAL')) {
    riskScore = Math.max(riskScore, 90);
    severity = 'CRITICAL';
  }

  return {
    riskScore,
    severity,
    findings,
    spansExtracted: spans.length,
    decodedSpanCount,
    capabilityReviewed,
    killChains,
    durationMs: performance.now() - start,
  };
}
