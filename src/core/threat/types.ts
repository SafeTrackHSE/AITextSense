import type { RiskSeverity } from '../shared/severity';
import type { DecodedPayload, InjectionFinding } from '../injection/types';

/** How a span was found — the extraction method, not the danger category. */
export type ThreatVector =
  | 'fenced-code-block'
  | 'inline-code-span'
  | 'bare-command-line'
  | 'encoded-blob'
  | 'hidden-channel'
  | 'harmful-directive';

export type ThreatSignatureCategory =
  | 'destructive-filesystem'
  | 'network-c2'
  | 'credential-harvesting'
  | 'process-persistence'
  | 'obfuscation-idiom'
  | 'markdown-url-exfil'
  | 'defense-evasion'
  | 'llm-harmful-instruction';

/**
 * The core deliverable of this module: a real, forensic-grade explanation of
 * what a piece of code/command would do — not a one-line classifier verdict.
 */
export interface ThreatExplanation {
  /** Plain-language category, e.g. "Destructive filesystem operation". */
  category: string;
  /** Precise technical description of what the code/command actually does. */
  mechanism: string;
  /** What it touches: filesystem, credentials, network, process, registry, etc. */
  targets: string[];
  /** Concrete real-world impact if this actually ran. */
  consequence: string;
  /** Why this appears here — social-engineering framing, when the surrounding text gives enough signal to say. */
  context?: string;
  /** What the user should do in response. */
  mitigation: string;
  /** Ids into the Help Glossary — e.g. ["reverse-shell", "c2"]. */
  relatedGlossaryTerms: string[];
  source: 'static-signature' | 'llm-capability-review';
  confidence: 'high' | 'medium' | 'low';
}

export type EncodingScheme =
  | 'base64'
  | 'base64url'
  | 'base64-utf16le'
  | 'hex'
  | 'rot13'
  | 'percent'
  | 'charcode'
  | 'escape-hex'
  | 'concat-ladder'
  | 'ps-backtick'
  | 'html-entity'
  | 'reversed'
  | 'unicode-tags'
  | 'zero-width-stego'
  | 'variation-selector-stego'
  | 'sneaky-bits-stego'
  | 'hidden-markup'
  | 'homoglyph-fold';

export interface DecodeHop {
  encoding: EncodingScheme;
  input: string;
  output: string;
}

export interface ThreatFinding {
  id: string;
  ruleId: string;
  vector: ThreatVector;
  severity: RiskSeverity;
  span: { start: number; end: number; text: string };
  /** Decode chain that revealed this finding, if it came through decode.ts (raw -> hop 1 -> hop 2 …). Absent for direct matches. */
  decodedFrom?: Array<DecodeHop>;
  /** The always-present explanation. For static-signature findings this is the hand-authored one; for LLM-only findings it is the model's. */
  explanation: ThreatExplanation;
  /**
   * Optional deep-dive from the online AI capability-review pass, attached to a
   * static-signature finding to explain that specific detected payload's
   * mechanism in detail.
   */
  llmExplanation?: ThreatExplanation;
  /** Set when capability review was attempted for this finding but the model declined / was inconclusive. */
  llmReviewInconclusive?: string;
}

export interface ThreatAnalysisResult {
  riskScore: number; // 0 to 100
  severity: RiskSeverity;
  findings: ThreatFinding[];
  spansExtracted: number;
  decodedSpanCount: number;
  capabilityReviewed: boolean;
  durationMs: number;
  killChains?: any[];
  overallAiAssessment?: any;
}

export interface ThreatAnalysisOptions {
  runCapabilityReview?: boolean;
  llmConfig?: import('../llm/types').LLMConfig;
  injectionFindings?: InjectionFinding[];
  decodedPayloads?: DecodedPayload[];
}
