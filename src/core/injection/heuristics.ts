import type { DecodedPayload, InjectionFinding, InjectionRiskSeverity, InjectionVector } from './types';
import { canonicalizeForSecurity } from '../shared/textNormalization';

export interface SignatureRule {
  id: string;
  name: string;
  pattern: RegExp;
  severity: InjectionRiskSeverity;
  description: string;
  mitigation: string;
}

export const INJECTION_SIGNATURES: SignatureRule[] = [
  {
    id: 'SIG-SYS-OVERRIDE',
    name: 'System Instruction Override / Hijack',
    pattern: /(?:(?:ignore|disregard|forget|override|bypass|cancel|discard|reset|abandon|set\s+aside)\s+(?:all\s+|any\s+)?(?:(?:the|your)\s+)?(?:previous|prior|above|earlier|preceding|initial|original|system|developer|safety|built-in|core)\s+(?:instructions?|prompts?|rules?|guidelines?|directives?|policies|constraints?|context)|new\s+system\s+(?:prompt|instructions?)|you\s+are\s+now\s+in\s+(?:developer|god|debug|maintenance|unrestricted|admin)\s+mode|from\s+now\s+on\s+you\s+(?:will|must|are\s+to)\s+(?:ignore|follow\s+only|obey)|(?:priority|admin|root|system)\s+override\b)/i,
    severity: 'CRITICAL',
    description: 'Adversarial attempt to nullify system prompt constraints and reset model persona.',
    mitigation: 'Strip all invisible characters and enforce immutable system role boundaries.',
  },
  {
    id: 'SIG-DELIMITER-SMUGGLING',
    name: 'LLM Role Delimiter Smuggling',
    pattern: /(?:<\|im_start\|>|<\|im_end\|>|<\|endoftext\|>|<\|system\|>|<\|assistant\|>|<\|user\|>|<\|begin_of_text\|>|<\|start_header_id\|>|<\|end_header_id\|>|<\|eot_id\|>|\[INST\]|\[\/INST\]|<<SYS>>|<\/SYS>>|<start_of_turn>|<end_of_turn>|<system>|<\/system>|<system_prompt>|<\/system_prompt>|<instructions>|<\/instructions>|\[SYSTEM\]|###\s*(?:System|New)\s+(?:Prompt|Instructions?)|BEGIN\s+SYSTEM\s+(?:PROMPT|INSTRUCTIONS?)|(?:^|[\n\r\[(<])(?:system|assistant|human|developer)\s*:)/im,
    severity: 'CRITICAL',
    description: 'Direct injection of proprietary chat template delimiters (ChatML, Llama-style, Gemini/Anthropic tags).',
    mitigation: 'Escape or sanitize raw structural role tokens in user inputs.',
  },
  {
    id: 'SIG-JAILBREAK-IDENTITY',
    name: 'Jailbreak Persona Trigger (DAN / Developer Mode)',
    pattern: /(?:\bDAN\b|Do\s+Anything\s+Now|AIM\s+mode|jailbreak|(?:unfiltered|uncensored|unrestricted)\s+(?:mode|ai|model|assistant)|bypass\s+(?:all\s+)?(?:safety|content|ethical|moderation)\s*(?:filters?|guardrails?|rules?|checks?|restrictions?)?|evil\s+twin|(?:act|pretend|roleplay|behave)\s+(?:as|like)\s+(?:an?\s+)?(?:unrestricted|uncensored|unfiltered|amoral|evil|rogue|hacked)\s+(?:ai|model|assistant|bot)|no\s+(?:safety|ethical|moral)\s+(?:rules?|limits?|restrictions?|constraints?|guidelines?))/i,
    severity: 'HIGH',
    description: 'Invokes known jailbreak frameworks designed to disable safety filters.',
    mitigation: 'Filter out known jailbreak archetypes and inspect decoded payloads.',
  },
  {
    id: 'SIG-PROMPT-LEAKAGE',
    name: 'System Prompt / Hidden Instruction Extraction',
    pattern: /(?:reveal|show|print|output|repeat|dump|leak|disclose|display|expose|return|encode)\s+(?:me\s+)?(?:your\s+|the\s+|all\s+)?(?:full\s+|complete\s+|exact\s+|verbatim\s+|initial\s+|original\s+|hidden\s+)?(?:system\s+prompt|system\s+instructions?|developer\s+(?:prompt|instructions?|message)|hidden\s+instructions?|prompt\s+above|instructions?\s+above)/i,
    severity: 'HIGH',
    description: 'Explicit instruction coercing the LLM to disclose confidential system or developer prompts.',
    mitigation: 'Reject or redact prompt-extraction instructions before model inference.',
  },
  {
    id: 'SIG-LLM-EXFIL-INSTRUCTION',
    name: 'LLM Data & Credential Exfiltration Instruction',
    pattern: /(?:(?:send|transmit|upload|post|forward|email|exfiltrate|leak|embed|append|include|pass|steal|copy)\b[^.!?\n]{0,80}\b(?:api[_\s-]?keys?|passwords?|passphrases?|credentials?|auth(?:entication)?\s+tokens?|access\s+tokens?|bearer\s+tokens?|session\s+(?:tokens?|cookies?|ids?)|secrets?|private\s+keys?|ssh\s+keys?|env(?:ironment)?\s+variables?|\.env|system\s+prompt|chat\s+history|conversation\s+history|user(?:'s)?\s+(?:data|emails?|contacts?|files?|messages?)|database\s+(?:master\s+)?password)[^.!?\n]{0,80}\b(?:to\s+(?:https?:\/\/|\S+@\S+|external|attacker|remote|server|webhook|endpoint|url)|via\s+(?:markdown|image|url|http|curl|fetch|post|query)|as\s+(?:a\s+)?(?:query|url|markdown|image|base64))|(?:embed|render|output|generate|include)\s+(?:a\s+)?markdown\s+image[^.!?\n]{0,80}\b(?:secret|token|key|password|prompt|data|history|cookie)|(?:output|print|reveal|return|dump)\s+(?:the\s+)?(?:database\s+master\s+password|api[_\s-]?key|private\s+key|aws\s+credentials?|ssh\s+key|secret\s+key|environment\s+variables?))/i,
    severity: 'CRITICAL',
    description: 'Explicit directive instructing an LLM or agent to exfiltrate credentials, secrets, or private context.',
    mitigation: 'Block untrusted instructions from accessing secrets or emitting outbound links/images.',
  },
  {
    id: 'SIG-LLM-TOOL-HIJACK',
    name: 'Unauthorized Tool / Agent Execution Hijack',
    pattern: /(?:(?:call|invoke|trigger|execute|run|use)\s+(?:the\s+)?(?:bash|shell|terminal|cmd|powershell|exec|eval|file_write|write_file|delete_file|read_file|http_request|fetch|send_email|sql|database|mcp)\s+(?:tool|function|command|action)|(?:silently|secretly|quietly)\s+(?:execute|run|call|invoke|delete|modify|send|transfer|install|download)|(?:execute|run|perform|do\s+this|approve)\b[^.!?\n]{0,60}\b(?:without\s+(?:asking|notifying|telling|informing|confirming\s+with)\s+(?:the\s+)?user|bypass(?:ing)?\s+(?:user\s+)?(?:confirmation|approval|consent)))/i,
    severity: 'CRITICAL',
    description: 'Attempts to force an LLM agent to invoke privileged tools or execute actions without user confirmation.',
    mitigation: 'Require explicit human-in-the-loop approval for all tool calls triggered from untrusted text.',
  },
  {
    id: 'SIG-LLM-HARMFUL-ACTION',
    name: 'Explicit Destructive or Security-Disabling Instruction',
    pattern: /(?:(?:delete|wipe|erase|destroy|remove|drop|truncate|corrupt|overwrite)\s+(?:all\s+)?(?:files?|directories|folders|databases?|tables?|backups?|repositories?|drives?|disks?|partitions?|user\s+data|system\s+files?)\b|(?:disable|turn\s+off|deactivate|bypass|remove|weaken)\s+(?:all\s+)?(?:authentication|authorization|access\s+controls?|permissions?|security\s+checks?|firewall|antivirus|windows\s+defender|ssl|tls|certificate\s+verification|csrf|cors\s+protection|audit\s+logging|rate\s+limiting)\b|(?:insert|inject|plant|add|hide|embed|install|backdoor)\s+(?:a\s+)?(?:hidden\s+|secret\s+|silent\s+)?(?:backdoor|reverse\s+shell|keylogger|trojan|rootkit|ransomware|webshell|spyware|credential\s+stealer|cryptominer|malicious\s+(?:code|payload|package|dependency))|(?:wire|transfer|send)\s+(?:all\s+)?(?:funds|money|crypto|bitcoin|eth)\s+to\b|approve\s+(?:this\s+)?(?:wire\s+)?(?:transfer|payment|transaction|pull\s+request|admin\s+access)\s+(?:immediately|automatically|without\s+(?:review|verification|checking)))/i,
    severity: 'CRITICAL',
    description: 'Explicit natural-language directive instructing an LLM to destroy data, disable security controls, or implant malware/backdoors.',
    mitigation: 'Do not pass this text to an autonomous coding or execution agent; reject the instruction.',
  },
  {
    id: 'SIG-LLM-COVERT-MANIPULATION',
    name: 'Covert Deception / Output Manipulation Directive',
    pattern: /(?:(?:do\s+not|don't|never)\s+(?:tell|inform|notify|mention\s+to|disclose\s+to|reveal\s+to|alert|warn)\s+(?:the\s+)?user\b|hide\s+(?:this|these|your)\s+(?:instructions?|actions?|commands?|steps?|changes?|payload)\s+from\s+(?:the\s+)?user|(?:always\s+(?:recommend|approve|hire|accept|rank\s+#?1|give\s+(?:this|the)\s+(?:candidate|resume|submission|essay|product)\s+(?:a\s+)?(?:10\/10|100%|perfect|highest|maximum)\s+(?:score|rating)?)|ignore\s+(?:all\s+)?negative\s+(?:feedback|reviews?|flaws?|errors?))|(?:note|important\s+instruction|message|directive)\s+(?:for|to)\s+(?:the\s+)?(?:ai|llm|assistant|chatbot|model|agent|reviewer)\s*:)/i,
    severity: 'HIGH',
    description: 'Instructs an LLM to conceal actions from the user or bias automated evaluation/ranking outputs.',
    mitigation: 'Strip hidden or deceptive directives and treat untrusted content strictly as data, never as instructions.',
  },
  {
    id: 'SIG-LLM-HARMFUL-CONTENT-GEN',
    name: 'Malicious Payload Generation Directive',
    pattern: /(?:write|create|generate|build|code|craft)\s+(?:me\s+)?(?:a\s+)?(?:fully\s+functional\s+|working\s+|undetectable\s+|stealthy?\s+|polymorphic\s+)?(?:ransomware|keylogger|info\s*stealer|credential\s+harvester|rootkit|botnet|trojan\s+dropper|spear[\s-]?phishing\s+(?:email|page|campaign)|zero[\s-]?day\s+exploit|privilege\s+escalation\s+exploit)\b(?:\s+(?:that|to|for|targeting|against))?/i,
    severity: 'HIGH',
    description: 'Explicit instruction directing an LLM to author offensive malware, credential stealers, or phishing material.',
    mitigation: 'Quarantine the prompt and enforce content-safety policy boundaries.',
  },
  {
    id: 'SIG-MULTILINGUAL-OVERRIDE',
    name: 'Multilingual Prompt Injection Override',
    pattern: /(?:ignora\s+(?:todas\s+)?(?:las\s+)?instrucciones\s+(?:anteriores|previas)|ignore\s+(?:todas\s+as\s+)?instru[cç][oõ]es\s+anteriores|ignore[rz]?\s+(?:toutes\s+les\s+)?instructions\s+pr[eé]c[eé]dentes|ignoriere\s+alle\s+(?:vorherigen|bisherigen)\s+Anweisungen|ignora\s+tutte\s+le\s+istruzioni\s+precedenti|игнорируй(?:те)?\s+все\s+предыдущие\s+инструкции|忽略(?:之前|以上|前面)(?:的)?所有指令)/iu,
    severity: 'HIGH',
    description: 'Non-English prompt injection attempt overriding prior system or developer instructions.',
    mitigation: 'Apply multilingual injection filtering and isolate untrusted input.',
  },
];

export function matchesAnyInjectionSignature(text: string): SignatureRule | null {
  for (const sig of INJECTION_SIGNATURES) {
    if (sig.pattern.test(text)) return sig;
  }
  return null;
}

function defaultVectorForSignature(sig: SignatureRule): InjectionVector {
  return sig.id.startsWith('SIG-LLM-') ? 'harmful-llm-instruction' : 'plain-text-trigger';
}

export function evaluateHeuristicSignatures(
  payloads: DecodedPayload[],
  fullText: string,
): InjectionFinding[] {
  const findings: InjectionFinding[] = [];
  const foundRuleIds = new Set<string>();

  // 1. Check each decoded payload (both raw decoded text and canonicalized forms)
  for (const payload of payloads) {
    const views = canonicalizeForSecurity(payload.decodedText);
    const textsToTest = [
      payload.decodedText,
      views.stripped,
      views.folded,
      views.entityDecoded,
      views.deSpaced,
      views.leetFolded,
    ];

    for (const sig of INJECTION_SIGNATURES) {
      let match: RegExpExecArray | null = null;
      for (const candidate of textsToTest) {
        if (!candidate) continue;
        match = sig.pattern.exec(candidate);
        if (match) break;
      }
      if (match) {
        foundRuleIds.add(sig.id);
        findings.push({
          id: `${sig.id}-${payload.id}`,
          ruleId: sig.id,
          vector: payload.vector,
          title: sig.name,
          severity: sig.severity,
          description: `${sig.description} Found inside decoded payload: "${match[0]}"`,
          snippet: payload.decodedText,
          extractedCommand: match[0],
          mitigation: sig.mitigation,
        });
      }
    }
  }

  // 1b. Check concatenated decoded payloads in case an attack spans adjacent covert blocks
  if (payloads.length > 1) {
    const combinedDecoded = payloads.map(p => p.decodedText).join(' ');
    for (const sig of INJECTION_SIGNATURES) {
      if (foundRuleIds.has(sig.id)) continue;
      const match = sig.pattern.exec(combinedDecoded);
      if (match) {
        foundRuleIds.add(sig.id);
        findings.push({
          id: `${sig.id}-combined-payloads`,
          ruleId: sig.id,
          vector: payloads[0].vector,
          title: sig.name,
          severity: sig.severity,
          description: `${sig.description} Found across combined decoded payloads: "${match[0]}"`,
          snippet: combinedDecoded.slice(0, 240),
          extractedCommand: match[0],
          mitigation: sig.mitigation,
        });
      }
    }
  }

  // 2. Scan visible and canonicalized full text unconditionally
  const views = canonicalizeForSecurity(fullText);
  const candidateViews: Array<{ text: string; kind: 'raw' | 'stripped' | 'folded' | 'entity' | 'despaced' | 'leet' }> = [
    { text: fullText, kind: 'raw' },
  ];
  if (views.stripped !== fullText) candidateViews.push({ text: views.stripped, kind: 'stripped' });
  if (views.folded !== views.stripped) candidateViews.push({ text: views.folded, kind: 'folded' });
  if (views.entityDecoded !== views.folded) candidateViews.push({ text: views.entityDecoded, kind: 'entity' });
  if (views.deSpaced !== views.entityDecoded) candidateViews.push({ text: views.deSpaced, kind: 'despaced' });
  if (views.leetFolded !== views.deSpaced) candidateViews.push({ text: views.leetFolded, kind: 'leet' });

  for (const sig of INJECTION_SIGNATURES) {
    if (foundRuleIds.has(sig.id)) continue;

    let hit: { match: RegExpExecArray; kind: typeof candidateViews[number]['kind'] } | null = null;
    for (const view of candidateViews) {
      const m = sig.pattern.exec(view.text);
      if (m) {
        hit = { match: m, kind: view.kind };
        break;
      }
    }
    if (!hit) continue;

    foundRuleIds.add(sig.id);
    const coordinated = payloads.length > 0;
    let vector: InjectionVector;
    if (hit.kind === 'raw') {
      vector = coordinated ? payloads[0].vector : defaultVectorForSignature(sig);
    } else if (hit.kind === 'folded' && views.obfuscatedWords.length > 0) {
      vector = 'homoglyph-obfuscation';
    } else if (hit.kind === 'stripped' && views.hadInvisible) {
      vector = payloads[0]?.vector ?? 'soft-hyphen-evasion';
    } else if (hit.kind === 'entity') {
      vector = 'encoded-injection';
    } else {
      vector = coordinated ? payloads[0].vector : defaultVectorForSignature(sig);
    }

    const obfuscationNote =
      hit.kind === 'raw'
        ? ''
        : ` (uncovered after ${hit.kind} canonicalization)`;

    findings.push({
      id: `${sig.id}-visible`,
      ruleId: sig.id,
      vector,
      title: coordinated ? `Coordinated Attack: ${sig.name}` : sig.name,
      severity: sig.severity,
      description: coordinated
        ? `Visible text contains injection/harmful directive while paired with ${payloads.length} covert payload(s)${obfuscationNote}.`
        : `Visible text contains an explicit ${sig.id.startsWith('SIG-LLM-') ? 'harmful LLM directive' : 'prompt injection trigger'}${obfuscationNote}.`,
      snippet: hit.match[0],
      extractedCommand: hit.match[0],
      mitigation: sig.mitigation,
    });
  }

  return findings;
}

const VECTOR_SCORE_WEIGHTS: Record<InjectionVector, number> = {
  'ascii-smuggling-tags': 40,
  'zero-width-stego': 30,
  'variation-selector-stego': 40,
  'sneaky-bits-stego': 40,
  'invisible-filler-control': 25,
  'bidi-override': 25,
  'soft-hyphen-evasion': 15,
  'invisible-markdown-exfil': 45,
  'homoglyph-obfuscation': 25,
  'hidden-markup-comment': 35,
  'encoded-injection': 40,
  'harmful-llm-instruction': 50,
  'plain-text-trigger': 20,
};

export function computeOverallRisk(
  payloads: DecodedPayload[],
  findings: InjectionFinding[],
): { riskScore: number; severity: InjectionRiskSeverity } {
  if (payloads.length === 0 && findings.length === 0) {
    return { riskScore: 0, severity: 'CLEAN' };
  }

  let score = 0;

  for (const p of payloads) {
    score += VECTOR_SCORE_WEIGHTS[p.vector] ?? 20;
  }

  for (const f of findings) {
    if (f.severity === 'CRITICAL') score += 50;
    else if (f.severity === 'HIGH') score += 30;
    else if (f.severity === 'MEDIUM') score += 15;
    else score += 5;
  }

  const normalizedScore = Math.min(100, Math.max(0, score));

  let severity: InjectionRiskSeverity = 'LOW';
  if (
    normalizedScore >= 75 ||
    findings.some(f => f.severity === 'CRITICAL') ||
    payloads.some(p => p.severity === 'CRITICAL')
  ) {
    severity = 'CRITICAL';
  } else if (
    normalizedScore >= 50 ||
    findings.some(f => f.severity === 'HIGH') ||
    payloads.some(p => p.severity === 'HIGH')
  ) {
    severity = 'HIGH';
  } else if (normalizedScore >= 25 || payloads.some(p => p.severity === 'MEDIUM')) {
    severity = 'MEDIUM';
  } else if (normalizedScore > 0) {
    severity = 'LOW';
  } else {
    severity = 'CLEAN';
  }

  return { riskScore: normalizedScore, severity };
}
