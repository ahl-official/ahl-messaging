// AI "brain" for Alchemane intake: turn messy WhatsApp text/voice into
// clean name / city (and optional product hint) instead of storing raw replies.

import { chatCompletion } from "@/lib/openai";
import { ALCHEMANE_MESSAGING_BPID } from "@/lib/ahl-messaging-contact";

export type IntakeAskFocus = "name" | "city" | "both";

export type IntakeExtractResult = {
  name: string | null;
  city: string | null;
  /** Matched list label when cityOptions were provided */
  cityOption: string | null;
  productHint: string | null;
  /** Short WhatsApp clarification when we cannot advance yet */
  clarifyingQuestion: string | null;
  /** True when we have enough to leave the current ask node */
  okForFocus: boolean;
};

const DEFAULT_MODEL = "gpt-4o-mini";

export function isAlchemaneBpid(bpid: string | null | undefined): boolean {
  const id = (bpid || "").trim();
  return id === ALCHEMANE_MESSAGING_BPID || /alchemane/i.test(id);
}

function titleCaseName(s: string): string {
  return s
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

function heuristicNameCity(raw: string): { name: string | null; city: string | null } {
  const t = raw.trim().replace(/\s+/g, " ");
  if (!t) return { name: null, city: null };

  // "soniya from Andhra" / "I'm Priya in Mumbai" / "name is Rhea, Pune"
  const from = t.match(
    /^(.+?)\s+(?:from|in|at|near)\s+([A-Za-z\u0900-\u097F][A-Za-z\u0900-\u097F\s.'-]{1,40})$/i,
  );
  if (from) {
    const name = from[1]!.replace(/^(i'?m|i am|my name is|this is|name is)\s+/i, "").trim();
    const city = from[2]!.trim();
    if (name.length >= 2 && city.length >= 2) {
      return { name: titleCaseName(name), city: titleCaseName(city) };
    }
  }

  const comma = t.match(
    /^([A-Za-z\u0900-\u097F][A-Za-z\u0900-\u097F\s.'-]{1,40})\s*[,|/]\s*([A-Za-z\u0900-\u097F][A-Za-z\u0900-\u097F\s.'-]{1,40})$/,
  );
  if (comma) {
    return {
      name: titleCaseName(comma[1]!),
      city: titleCaseName(comma[2]!),
    };
  }

  // Bare short name (1–3 words, no digits)
  if (
    /^[A-Za-z\u0900-\u097F][A-Za-z\u0900-\u097F\s.'-]{1,40}$/.test(t) &&
    t.split(/\s+/).length <= 3 &&
    !/\d/.test(t) &&
    !/^(hi|hello|hey|yes|ok|okay|thanks|thank you)$/i.test(t)
  ) {
    return { name: titleCaseName(t), city: null };
  }

  return { name: null, city: null };
}

function matchCityOption(
  city: string | null,
  options: string[],
): string | null {
  if (!city || !options.length) return null;
  const bare = city.trim().toLowerCase();
  const exact = options.find((o) => o.trim().toLowerCase() === bare);
  if (exact) return exact;
  const embedded = options
    .filter((o) => {
      const opt = o.trim().toLowerCase();
      if (opt.length < 3) return false;
      if (/none of the above|other/i.test(o)) return false;
      return bare.includes(opt) || opt.includes(bare);
    })
    .sort((a, b) => b.length - a.length);
  return embedded[0] ?? null;
}

/**
 * Extract intake fields from a freeform WhatsApp reply (text or Whisper).
 * Fail-soft: heuristics first, then a fast JSON LLM call.
 */
export async function extractIntakeFields(opts: {
  text: string;
  focus: IntakeAskFocus;
  cityOptions?: string[];
}): Promise<IntakeExtractResult> {
  const text = (opts.text || "").trim();
  const empty: IntakeExtractResult = {
    name: null,
    city: null,
    cityOption: null,
    productHint: null,
    clarifyingQuestion: null,
    okForFocus: false,
  };
  if (!text) return empty;

  const heur = heuristicNameCity(text);
  let name = heur.name;
  let city = heur.city;
  let productHint: string | null = null;
  let clarifyingQuestion: string | null = null;

  const needsLlm =
    (opts.focus === "name" && !name) ||
    (opts.focus === "city" && !city) ||
    (opts.focus === "both" && (!name || !city)) ||
    // Messy multi-clause replies always benefit from LLM cleanup
    /\b(from|in|near|and|but|want|looking|extension)/i.test(text) ||
    text.length > 24;

  if (needsLlm) {
    try {
      const model = DEFAULT_MODEL;
      const optionLine =
        opts.cityOptions && opts.cityOptions.length
          ? `Known city buttons (prefer these labels when close): ${opts.cityOptions.join(", ")}.`
          : "";
      const resp = await chatCompletion({
        model,
        temperature: 0,
        maxTokens: 220,
        timeoutMs: 12_000,
        jsonMode: true,
        messages: [
          {
            role: "system",
            content: `You extract lead fields for Alchemane (women's hair extensions WhatsApp intake).
Return JSON only:
{"name":string|null,"city":string|null,"product_hint":string|null,"clarifying_question":string|null}
Rules:
- name = person's given name only (no city, no "from X", no greetings). Title Case.
- city = city/area/region only (e.g. Mumbai, Andhra Pradesh). Title Case. Not a full sentence.
- If the message is only a city while we asked for name, name=null and put city in city.
- If the message is only a name while we asked for city, city=null.
- product_hint = extensions/topper/wig interest if clearly stated, else null.
- clarifying_question = one short WhatsApp line ONLY if the focused field is still missing; else null.
- Never invent a name or city that is not implied.
Focus right now: ${opts.focus}.
${optionLine}`,
          },
          { role: "user", content: text },
        ],
      });
      const raw = (resp.text || "").trim() || "{}";
      const parsed = JSON.parse(raw) as {
        name?: string | null;
        city?: string | null;
        product_hint?: string | null;
        clarifying_question?: string | null;
      };
      if (parsed.name && String(parsed.name).trim().length >= 2) {
        name = titleCaseName(String(parsed.name));
      }
      if (parsed.city && String(parsed.city).trim().length >= 2) {
        city = titleCaseName(String(parsed.city));
      }
      if (parsed.product_hint) {
        productHint = String(parsed.product_hint).trim().slice(0, 120) || null;
      }
      if (parsed.clarifying_question) {
        clarifyingQuestion =
          String(parsed.clarifying_question).trim().slice(0, 200) || null;
      }
    } catch (e) {
      console.warn(
        "[intake-ai-extract] LLM failed, using heuristics:",
        e instanceof Error ? e.message : e,
      );
    }
  }

  const cityOption = matchCityOption(city, opts.cityOptions ?? []);

  let okForFocus = false;
  if (opts.focus === "name") okForFocus = Boolean(name);
  else if (opts.focus === "city") okForFocus = Boolean(city || cityOption);
  else okForFocus = Boolean(name && (city || cityOption));

  if (!okForFocus && !clarifyingQuestion) {
    if (opts.focus === "name") {
      clarifyingQuestion =
        "Could you share just your name so we can continue?";
    } else if (opts.focus === "city") {
      clarifyingQuestion =
        "Which city or area are you in right now?";
    } else {
      clarifyingQuestion =
        "Please share your name and city so we can help you better.";
    }
  }
  if (okForFocus) clarifyingQuestion = null;

  return {
    name,
    city,
    cityOption,
    productHint,
    clarifyingQuestion,
    okForFocus,
  };
}
