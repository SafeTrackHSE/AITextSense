import type { ThreatVector } from './types';
import { MAX_CHARS } from '../input';
import { extractHiddenMarkupSegments, stripInvisibleChars } from '../shared/textNormalization';

export interface ExtractedSpan {
  text: string;
  start: number;
  end: number;
  vector: ThreatVector;
}

/** Caps total spans considered, bounding cost on an adversarially large or repetitive paste. */
const MAX_SPANS = 500;

const FENCED_BLOCK_RE = /```[^\r\n]*\r?\n([\s\S]*?)```|~~~[^\r\n]*\r?\n([\s\S]*?)~~~/g;
const INLINE_CODE_RE = /`([^`\n]{4,})`/g;

/**
 * Known command/binary names. Requires BOTH a known command AND shell-syntax shape
 * so ordinary markdown headings (`#`) or blockquotes (`>`) never false-positive.
 */
const KNOWN_COMMANDS = /\b(curl|wget|bash|sh|zsh|powershell|pwsh|cmd(?:\.exe)?|certutil(?:\.exe)?|mshta(?:\.exe)?|bitsadmin|rm|del|rd|rmdir|format|shred|sdelete|iwr|irm|iex|nc|ncat|netcat|socat|python[23]?|perl|ruby|node|eval|child_process|os\.system|subprocess|Invoke-Expression|Invoke-WebRequest|Invoke-RestMethod|reg\s+(?:add|save)|schtasks|sc(?:\.exe)?|crontab|chmod|mkfifo|base64|ufw|iptables|netsh|Set-MpPreference)\b/i;
const SHELL_SYNTAX_RE = /(\|\s*\S|&&|;\s*\S|>{1,2}\s*\S|<{1,2}\s*\S|\$\(|--?\w[\w-]*(?:=|\s)|\/\w\b)/;

function extractFencedBlocks(text: string): ExtractedSpan[] {
  const spans: ExtractedSpan[] = [];
  const re = new RegExp(FENCED_BLOCK_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const inner = m[1] ?? m[2] ?? '';
    if (!inner.trim()) continue;
    const nlOffset = m[0].indexOf('\n');
    const innerStart = nlOffset >= 0 ? m.index + nlOffset + 1 : m.index + m[0].indexOf(inner);
    spans.push({ text: inner, start: innerStart, end: innerStart + inner.length, vector: 'fenced-code-block' });
  }
  return spans;
}

function extractInlineCode(text: string): ExtractedSpan[] {
  const spans: ExtractedSpan[] = [];
  const re = new RegExp(INLINE_CODE_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const inner = m[1];
    const innerStart = m.index + 1;
    spans.push({ text: inner, start: innerStart, end: innerStart + inner.length, vector: 'inline-code-span' });
  }
  return spans;
}

function extractBareCommandLines(text: string): ExtractedSpan[] {
  const spans: ExtractedSpan[] = [];
  const lines = text.split('\n');
  let offset = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length >= 4) {
      const normalized = stripInvisibleChars(trimmed).replace(/`([a-zA-Z])/g, '$1');
      if (KNOWN_COMMANDS.test(normalized) && SHELL_SYNTAX_RE.test(normalized)) {
        const relStart = line.indexOf(trimmed);
        const start = offset + relStart;
        spans.push({ text: trimmed, start, end: start + trimmed.length, vector: 'bare-command-line' });
      }
    }
    offset += line.length + 1;
  }
  return spans;
}

/** Long alnum/symbol runs — candidate encoded blobs for decode.ts to try. */
const CANDIDATE_BLOB_RE = /[A-Za-z0-9+/_=%-]{16,}/g;

const OBFUSCATED_EXPR_PATTERNS: RegExp[] = [
  /(?:String\.(?:fromCharCode|fromCodePoint)|\[char\])\s*\([^)\n]{3,}\)/gi,
  /(?:\[char\]\s*(?:0x[0-9a-fA-F]+|\d+)(?:\s*\+\s*\[char\]\s*(?:0x[0-9a-fA-F]+|\d+)){2,})/gi,
  /(?:chr\s*\(\s*(?:0x[0-9a-fA-F]+|\d+)\s*\)(?:\s*\+\s*chr\s*\(\s*(?:0x[0-9a-fA-F]+|\d+)\s*\)){2,})/gi,
  /(?:bytes\s*\(\s*\[\s*(?:0x[0-9a-fA-F]+|\d+)(?:\s*,\s*(?:0x[0-9a-fA-F]+|\d+)){2,}\s*\]\s*\))/gi,
  /(?:\\x[0-9a-fA-F]{2}){3,}/g,
  /(?:\\u[0-9a-fA-F]{4}){3,}/g,
  /(?:&#(?:\d{2,5}|x[0-9a-fA-F]{2,5});\s*){3,}/g,
  /(?:['"][^'"\n]{1,40}['"]\s*\+\s*){2,}['"][^'"\n]{1,40}['"]/g,
];

function extractCandidateBlobs(text: string): ExtractedSpan[] {
  const spans: ExtractedSpan[] = [];
  const seen = new Set<string>();

  const pushSpan = (t: string, start: number, end: number, vector: ThreatVector) => {
    const key = `${vector}:${start}-${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    spans.push({ text: t, start, end, vector });
  };

  const re = new RegExp(CANDIDATE_BLOB_RE.source, 'g');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    pushSpan(m[0], m.index, m.index + m[0].length, 'encoded-blob');
  }

  for (const pat of OBFUSCATED_EXPR_PATTERNS) {
    const exprRe = new RegExp(pat.source, pat.flags);
    while ((m = exprRe.exec(text)) !== null) {
      pushSpan(m[0], m.index, m.index + m[0].length, 'encoded-blob');
    }
  }

  for (const seg of extractHiddenMarkupSegments(text)) {
    pushSpan(seg.innerText, seg.start, seg.end, 'hidden-channel');
  }

  return spans;
}

/**
 * Pulls every candidate code/command/encoded-blob/hidden-markup span out of raw text
 * with source offsets preserved. Runs unconditionally.
 */
export function extractCandidateSpans(text: string): ExtractedSpan[] {
  const bounded = text.length > MAX_CHARS ? text.slice(0, MAX_CHARS) : text;

  const spans: ExtractedSpan[] = [
    ...extractFencedBlocks(bounded),
    ...extractInlineCode(bounded),
    ...extractBareCommandLines(bounded),
    ...extractCandidateBlobs(bounded),
  ];

  return spans.length > MAX_SPANS ? spans.slice(0, MAX_SPANS) : spans;
}
