/** Pure helpers for Whisper name-hallucination checks (no Node-only imports). */

function normName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * True when Whisper likely invented the contact's WhatsApp name from a
 * short/noisy clip instead of the real spoken words.
 */
export function isLikelyNameHallucination(
  transcript: string,
  contactNames: string[],
): boolean {
  const raw = transcript.trim().replace(/[.…]+$/g, "").trim();
  if (!raw) return true;
  const t = normName(raw);
  if (t.length < 3) return true;
  // Single short token with no spaces → often a name hallucination.
  const singleToken = !/\s/.test(raw) && raw.length <= 28;
  for (const n of contactNames) {
    const nn = normName(n);
    if (!nn || nn.length < 3) continue;
    if (t === nn) return true;
    if (singleToken && (nn.includes(t) || t.includes(nn))) return true;
    // High overlap (e.g. Herbuespice vs HerbsSpice)
    const shorter = t.length <= nn.length ? t : nn;
    const longer = t.length <= nn.length ? nn : t;
    if (shorter.length >= 5 && longer.includes(shorter)) return true;
  }
  return false;
}
