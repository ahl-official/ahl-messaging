/**
 * Phase 2 Flagged settings (Periskope-parity).
 * Stored in app_settings — no schema migration required.
 *
 *   • Custom AI flagging prompt
 *   • Unflag mode (all on reply vs replied-to only)
 *   • Keep flagged after AI auto-reply
 *   • Internal contacts skip list
 *   • Flag-on-keywords recipe
 */

import { getAppSetting, setAppSetting } from "@/lib/app-settings";

export const AI_FLAGGING_PROMPT_KEY = "ai_flagging_prompt";
export const UNFLAG_MODE_KEY = "unflag_mode";
export const KEEP_FLAGGED_AFTER_AI_KEY = "keep_flagged_after_ai_reply";
export const INTERNAL_CONTACTS_KEY = "internal_flagging_contacts";
export const FLAG_ON_KEYWORDS_KEY = "flag_on_keywords";

export type UnflagMode = "all_on_reply" | "replied_only";

export interface FlagOnKeywordsConfig {
  enabled: boolean;
  keywords: string[];
}

export interface FlaggingSettings {
  prompt: string;
  default_prompt: string;
  /** True when a non-empty prompt is stored (LLM path active). */
  prompt_override: boolean;
  unflag_mode: UnflagMode;
  keep_flagged_after_ai_reply: boolean;
  internal_contacts: string[];
  flag_on_keywords: FlagOnKeywordsConfig;
}

/** Shown in Settings → AI → Flagging. Empty DB value = use heuristics
 *  (no LLM). Saving any non-empty prompt switches inbound AI flagging
 *  to an LLM yes/no check with this text as the operator rules. */
export const DEFAULT_AI_FLAGGING_PROMPT = `Flag inbound WhatsApp messages that need a human follow-up.

DO flag when the customer:
- Asks a direct question or needs confirmation
- Mentions urgency (asap, urgent, important, today, now)
- Raises a complaint, refund, cancel, reschedule, or booking issue
- Shares a problem the bot cannot safely close alone

DO NOT flag:
- Pure greetings ("hi", "hello", "how are you")
- Short acknowledgements ("ok", "thanks", "👍")
- Messages from known internal / staff numbers (handled separately)`;

export function normalizePhoneDigits(raw: string): string {
  return String(raw ?? "").replace(/\D/g, "");
}

export function phonesMatch(a: string, b: string): boolean {
  const da = normalizePhoneDigits(a);
  const db = normalizePhoneDigits(b);
  if (!da || !db || da.length < 6 || db.length < 6) return false;
  return (
    da === db ||
    da.slice(-10) === db.slice(-10) ||
    da.endsWith(db) ||
    db.endsWith(da.slice(-10))
  );
}

export async function getUnflagMode(): Promise<UnflagMode> {
  const raw = (await getAppSetting(UNFLAG_MODE_KEY))?.trim();
  return raw === "replied_only" ? "replied_only" : "all_on_reply";
}

export async function getKeepFlaggedAfterAiReply(): Promise<boolean> {
  const raw = (await getAppSetting(KEEP_FLAGGED_AFTER_AI_KEY))?.trim();
  return raw === "true";
}

export async function getAiFlaggingPromptStored(): Promise<string> {
  return (await getAppSetting(AI_FLAGGING_PROMPT_KEY))?.trim() ?? "";
}

/** Prompt used for LLM flagging. Empty stored → null (heuristics only). */
export async function getAiFlaggingPromptForLlm(): Promise<string | null> {
  const stored = await getAiFlaggingPromptStored();
  return stored.length > 0 ? stored : null;
}

export async function getInternalFlaggingContacts(): Promise<string[]> {
  const raw = (await getAppSetting(INTERNAL_CONTACTS_KEY))?.trim();
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr
      .map((x) => normalizePhoneDigits(String(x ?? "")))
      .filter((s) => s.length >= 6);
  } catch {
    return [];
  }
}

export function isInternalFlaggingContact(
  waId: string | null | undefined,
  list: string[],
): boolean {
  if (!waId || list.length === 0) return false;
  return list.some((listed) => phonesMatch(waId, listed));
}

export async function getFlagOnKeywordsConfig(): Promise<FlagOnKeywordsConfig> {
  const raw = (await getAppSetting(FLAG_ON_KEYWORDS_KEY))?.trim();
  if (!raw) return { enabled: false, keywords: [] };
  try {
    const parsed = JSON.parse(raw) as Partial<FlagOnKeywordsConfig>;
    const keywords = Array.isArray(parsed.keywords)
      ? parsed.keywords
          .map((k) => String(k ?? "").trim().toLowerCase())
          .filter((k) => k.length > 0)
          .slice(0, 100)
      : [];
    return { enabled: !!parsed.enabled && keywords.length > 0, keywords };
  } catch {
    return { enabled: false, keywords: [] };
  }
}

export function messageMatchesFlagKeywords(
  content: string | null | undefined,
  keywords: string[],
): string | null {
  if (!content || keywords.length === 0) return null;
  const lower = content.toLowerCase();
  for (const kw of keywords) {
    if (kw && lower.includes(kw)) return kw;
  }
  return null;
}

export async function getFlaggingSettings(): Promise<FlaggingSettings> {
  const [promptStored, unflag_mode, keep, internal_contacts, flag_on_keywords] =
    await Promise.all([
      getAiFlaggingPromptStored(),
      getUnflagMode(),
      getKeepFlaggedAfterAiReply(),
      getInternalFlaggingContacts(),
      getFlagOnKeywordsConfig(),
    ]);
  return {
    prompt:
      promptStored.length > 0 ? promptStored : DEFAULT_AI_FLAGGING_PROMPT,
    default_prompt: DEFAULT_AI_FLAGGING_PROMPT,
    prompt_override: promptStored.length > 0,
    unflag_mode,
    keep_flagged_after_ai_reply: keep,
    internal_contacts,
    flag_on_keywords,
  };
}

export async function saveFlaggingSettings(input: {
  prompt?: string;
  unflag_mode?: UnflagMode;
  keep_flagged_after_ai_reply?: boolean;
  internal_contacts?: string[];
  flag_on_keywords?: FlagOnKeywordsConfig;
}): Promise<void> {
  if (typeof input.prompt === "string") {
    // Empty string clears override → heuristics resume.
    await setAppSetting(AI_FLAGGING_PROMPT_KEY, input.prompt.trim());
  }
  if (input.unflag_mode === "all_on_reply" || input.unflag_mode === "replied_only") {
    await setAppSetting(UNFLAG_MODE_KEY, input.unflag_mode);
  }
  if (typeof input.keep_flagged_after_ai_reply === "boolean") {
    await setAppSetting(
      KEEP_FLAGGED_AFTER_AI_KEY,
      input.keep_flagged_after_ai_reply ? "true" : "false",
    );
  }
  if (Array.isArray(input.internal_contacts)) {
    const cleaned = [
      ...new Set(
        input.internal_contacts
          .map((x) => normalizePhoneDigits(String(x ?? "")))
          .filter((s) => s.length >= 6),
      ),
    ].slice(0, 200);
    await setAppSetting(INTERNAL_CONTACTS_KEY, JSON.stringify(cleaned));
  }
  if (input.flag_on_keywords) {
    const keywords = Array.isArray(input.flag_on_keywords.keywords)
      ? input.flag_on_keywords.keywords
          .map((k) => String(k ?? "").trim())
          .filter((k) => k.length > 0)
          .slice(0, 100)
      : [];
    await setAppSetting(
      FLAG_ON_KEYWORDS_KEY,
      JSON.stringify({
        enabled: !!input.flag_on_keywords.enabled && keywords.length > 0,
        keywords,
      }),
    );
  }
}
