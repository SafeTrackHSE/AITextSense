/**
 * Shannon entropy + printable-character-ratio scoring (code-point safe).
 */

/** Bits of entropy per Unicode code point. English prose is typically ~3.5–4.3; base64/random data trends 5–6. */
export function shannonEntropy(s: string): number {
  if (!s) return 0;
  const freq = new Map<string, number>();
  let len = 0;
  for (const ch of s) {
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
    len++;
  }
  if (len === 0) return 0;
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

/** Fraction of Unicode code points that are printable ASCII, common whitespace, or Unicode letters. */
export function printableRatio(s: string): number {
  if (!s) return 0;
  let printable = 0;
  let len = 0;
  for (const ch of s) {
    len++;
    const cp = ch.codePointAt(0)!;
    if ((cp >= 0x20 && cp <= 0x7e) || cp === 0x09 || cp === 0x0a || cp === 0x0d) printable++;
    else if (/\p{L}/u.test(ch)) printable++;
  }
  return len > 0 ? printable / len : 0;
}

/**
 * Whether a decode attempt's output is worth accepting as a real finding rather
 * than noise. Deliberately conservative — false "we decoded something" claims
 * are worse for trust than missing a borderline one.
 */
export function looksLikeMeaningfulDecode(s: string, minLength = 4): boolean {
  if (s.length < minLength) return false;
  if (printableRatio(s) < 0.85) return false;
  if (s.includes('\uFFFD')) return false;
  return true;
}

/** Rough obfuscation-idiom check: high entropy + within a size range typical of encoded payloads. */
export function isHighEntropyBlob(s: string, threshold = 4.5): boolean {
  return s.length >= 16 && s.length <= 20_000 && shannonEntropy(s) >= threshold;
}
