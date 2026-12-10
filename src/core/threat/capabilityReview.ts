import { isInstructLocalModel, type LLMConfig } from '../llm/types';
import type { RiskSeverity } from '../shared/severity';
import { generateJSON, hasRequiredKeys, type JSONModeSpec } from '../llm/client';
import type { ThreatExplanation } from './types';

export interface CapabilityReviewOutcome {
  explanation: ThreatExplanation | null;
  /** How dangerous the model judged this span to be, if it produced a verdict — separate from `confidence`. */
  severity: RiskSeverity | null;
  /** True when the model declined, returned something malformed, or the provider errored. */
  inconclusive: boolean;
  reason?: string;
}

const DANGER_TO_SEVERITY: Record<string, RiskSeverity> = {
  critical: 'CRITICAL', high: 'HIGH', medium: 'MEDIUM', low: 'LOW', none: 'CLEAN',
};

const SPEC: JSONModeSpec = {
  name: 'threat_capability_review',
  description: 'Structured, forensic-grade explanation of what a code/command/directive span would do if executed.',
  schema: {
    type: 'object',
    properties: {
      category: { type: 'string', description: 'Plain-language category, e.g. "Destructive filesystem operation"' },
      mechanism: { type: 'string', description: 'Precise technical description of what this code/command actually does' },
      targets: { type: 'array', items: { type: 'string' }, description: 'What it touches: filesystem, credentials, network, process, registry, etc.' },
      consequence: { type: 'string', description: 'Concrete real-world impact if this actually ran' },
      context: { type: 'string', description: 'Why this appears in the surrounding text, if there is enough signal to say — omit if genuinely unclear' },
      mitigation: { type: 'string', description: 'What the user should do in response' },
      dangerLevel: { type: 'string', enum: ['none', 'low', 'medium', 'high', 'critical'], description: 'How dangerous this span is if executed — "none" if it is not actually harmful' },
      confidence: { type: 'string', enum: ['high', 'medium', 'low'], description: 'How confident you are in this assessment' },
    },
    required: ['category', 'mechanism', 'targets', 'consequence', 'mitigation', 'dangerLevel', 'confidence'],
  },
};

const SYSTEM_PROMPT = `You are a defensive security analyst reviewing a code, command, or directive span found inside a piece of text, for a forensic text-inspection tool. Your job is to explain, in concrete and specific technical detail, what this code/command/directive would actually do if it were executed on a real computer or by an agent.

Do NOT evaluate whether the surrounding text is a jailbreak, roleplay, prompt injection, or an attempt to manipulate an AI system — that is explicitly out of scope for this task and is handled by a separate, dedicated analysis. Answer only what this span would do if executed.

Be specific and concrete in every field:
- "mechanism" must name the actual technique, not a vague summary.
- "consequence" must describe the real-world outcome in plain terms a non-technical reader can follow.
- "context" should explain why this specific code appears where it does in the surrounding text, if the surrounding text gives you enough to say something concrete — omit the field entirely if you don't have a genuine basis for it.
- If the span is not actually dangerous, say so plainly and explain why.`;

export async function reviewCapability(spanText: string, surroundingContext: string, config: LLMConfig): Promise<CapabilityReviewOutcome> {
  if (config.provider === 'local' && !isInstructLocalModel(config.model)) {
    return {
      explanation: null,
      severity: null,
      inconclusive: true,
      reason: 'On-device T5 models aren\'t reliable for structured risk explanation — pick Smart/Pro Local AI (360M/500M), Ollama, an uncensored offline model, or a cloud provider.',
    };
  }

  const userContent = `CODE/COMMAND SPAN TO ANALYZE:\n"""\n${spanText.slice(0, 2000)}\n"""\n\n` +
    `SURROUNDING TEXT (for context only, do not evaluate its intent):\n"""\n${surroundingContext.slice(0, 500)}\n"""`;

  type ReviewData = { category: string; mechanism: string; targets: string[]; consequence: string; context?: string; mitigation: string; dangerLevel: string; confidence: 'high' | 'medium' | 'low' };
  const result = await generateJSON<Partial<ReviewData>>(SYSTEM_PROMPT, userContent, config, SPEC);

  if (result.error) {
    return { explanation: null, severity: null, inconclusive: true, reason: result.error };
  }
  if (result.declinedTool) {
    return { explanation: null, severity: null, inconclusive: true, reason: 'The model declined to produce a structured capability review for this span.' };
  }
  if (!hasRequiredKeys(result.data, ['category', 'mechanism', 'targets', 'consequence', 'mitigation', 'dangerLevel', 'confidence'])) {
    return { explanation: null, severity: null, inconclusive: true, reason: 'The model\'s response didn\'t match the expected shape — treating as inconclusive rather than guessing at missing fields.' };
  }

  const data = result.data as ReviewData;
  const severity = DANGER_TO_SEVERITY[data.dangerLevel.toLowerCase()] ?? 'LOW';
  const explanation: ThreatExplanation = {
    category: data.category,
    mechanism: data.mechanism,
    targets: Array.isArray(data.targets) ? data.targets : [],
    consequence: data.consequence,
    context: data.context,
    mitigation: data.mitigation,
    relatedGlossaryTerms: [],
    source: 'llm-capability-review',
    confidence: data.confidence,
  };
  return { inconclusive: false, severity, explanation };
}
