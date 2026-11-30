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

/** Reject greetings / CTWA openers / questions that must never become contacts.name. */
export function isPlausiblePersonName(raw: string | null | undefined): boolean {
  const t = (raw ?? "").trim().replace(/\s+/g, " ");
  if (!t || t.length < 2 || t.length > 60) return false;
  if (/\d/.test(t)) return false;
  if (/^https?:\/\//i.test(t)) return false;
  if (/\b(utm_|fbclid|gclid|ctwa)/i.test(t)) return false;
  if (/[?=&#]/.test(t) && t.includes("=")) return false;
  // Questions / bot copy leaked as "names"
  if (/[?]/.test(t)) return false;
  if (
    /\b(where are you|tell me more|located|what (is|are)|how much|kitna|charge|price)\b/i.test(
      t,
    )
  ) {
    return false;
  }
  // Greetings / fillers (incl. Ha, Hii, Heyy, Hiii…)
  if (
    /^(hi+|hii+|hey+|hello+|helo+|hlo+|ha+|haan|han|yes|yeah|yep|ok|okay|okk|k|thanks|thank you|namaste|good (morning|afternoon|evening)|gm|gn)\.?$/i.test(
      t,
    )
  ) {
    return false;
  }
  // Must look like a short person name (1–4 words, letters)
  if (!/^[A-Za-z\u0900-\u097F][A-Za-z\u0900-\u097F\s.'-]{0,50}$/.test(t)) {
    return false;
  }
  if (t.split(/\s+/).length > 4) return false;
  const letters = (t.match(/[A-Za-z\u0900-\u097F]/g) ?? []).join("");
  return letters.length >= 2;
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
    if (isPlausiblePersonName(name) && city.length >= 2) {
      return { name: titleCaseName(name), city: titleCaseName(city) };
    }
  }

  const comma = t.match(
    /^([A-Za-z\u0900-\u097F][A-Za-z\u0900-\u097F\s.'-]{1,40})\s*[,|/]\s*([A-Za-z\u0900-\u097F][A-Za-z\u0900-\u097F\s.'-]{1,40})$/,
  );
  if (comma && isPlausiblePersonName(comma[1]!)) {
    return {
      name: titleCaseName(comma[1]!),
      city: titleCaseName(comma[2]!),
    };
  }

  // Bare short name (1–3 words, no digits) — never greetings
  if (
    /^[A-Za-z\u0900-\u097F][A-Za-z\u0900-\u097F\s.'-]{1,40}$/.test(t) &&
    t.split(/\s+/).length <= 3 &&
    isPlausiblePersonName(t)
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
- NEVER treat greetings or fillers as a name: Hi, Hii, Ha, Hey, Hello, Yes, Ok, Thanks, Tell me more, etc. → name=null.
- city = city/area/region only (e.g. Mumbai, Andhra Pradesh). Title Case. Not a full sentence.
- If the message is only a city while we asked for name, name=null and put city in city.
- If the message is only a name while we asked for city, city=null.
- product_hint = extensions/topper/wig/eyelash interest if clearly stated, else null.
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
      if (parsed.name && isPlausiblePersonName(String(parsed.name))) {
        name = titleCaseName(String(parsed.name));
      } else if (parsed.name) {
        name = null;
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

  if (name && !isPlausiblePersonName(name)) name = null;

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
