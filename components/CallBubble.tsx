"use client";

// WhatsApp call in the chat thread — expands to recording / transcript /
// AI summary (Phase 2 call-card parity) instead of a tiny status pill only.

import { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  FileAudio,
  Loader2,
  PhoneIncoming,
  PhoneMissed,
  PhoneOutgoing,
  Sparkles,
  Ticket,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { toBrowserMediaUrl } from "@/lib/media-url";
import { CreateTicketModal } from "@/components/CreateTicketModal";

export interface ChatCall {
  id: string;
  wa_call_id?: string | null;
  contact_id?: string | null;
  business_phone_number_id?: string | null;
  direction: "inbound" | "outbound";
  status: string | null;
  start_at: string;
  duration_seconds: number | null;
  recording_url?: string | null;
  transcript?: string | null;
  ai_summary?: string | null;
}

function formatDuration(secs: number): string {
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

export function CallBubble({
  call,
  contactId,
  businessPhoneNumberId,
}: {
  call: ChatCall;
  contactId?: string | null;
  businessPhoneNumberId?: string | null;
}) {
  const answered = (call.duration_seconds ?? 0) > 0;
  const inbound = call.direction === "inbound";
  const hasDetail =
    !!call.recording_url || !!call.transcript || !!call.ai_summary;
  // Always show detail panel when content exists (Periskope call-card parity).
  const [open, setOpen] = useState(hasDetail);
  const [summary, setSummary] = useState<string | null>(call.ai_summary ?? null);
  const [summarizing, setSummarizing] = useState(false);
  const [ticketOpen, setTicketOpen] = useState(false);

  useEffect(() => {
    setSummary(call.ai_summary ?? null);
    if (hasDetail) setOpen(true);
  }, [call.id, call.ai_summary, hasDetail]);

  // When expanded with transcript but no summary, fetch once.
  useEffect(() => {
    if (!open || !call.wa_call_id || !call.transcript || summary || summarizing) {
      return;
    }
    let cancelled = false;
    setSummarizing(true);
    void fetch(
      `/api/whatsapp-call/${encodeURIComponent(call.wa_call_id)}/summary`,
      { method: "POST" },
    )
      .then(async (res) => {
        const j = (await res.json()) as { summary?: string; ok?: boolean };
        if (!cancelled && res.ok && j.summary) setSummary(j.summary);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setSummarizing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, call.wa_call_id, call.transcript, summary, summarizing]);

  const Icon = !answered ? PhoneMissed : inbound ? PhoneIncoming : PhoneOutgoing;
  const label = !answered
    ? inbound
      ? "Missed call"
      : "Call not answered"
    : inbound
      ? "Incoming call"
      : "Outgoing call";
  const tone = answered
    ? "bg-primary/10 text-primary ring-primary/25"
    : "bg-rose-50 text-rose-700 ring-rose-200";

  const startDate = call.start_at ? new Date(call.start_at) : null;
  const time =
    startDate && !Number.isNaN(startDate.getTime())
      ? startDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "";

  const resolvedContactId = contactId || call.contact_id || null;
  const resolvedBpid =
    businessPhoneNumberId || call.business_phone_number_id || null;
  const ticketTitle = `${label}${time ? ` · ${time}` : ""}`;
  const ticketDesc = [
    summary ? `AI summary:\n${summary}` : null,
    call.transcript
      ? `Transcript:\n${call.transcript.slice(0, 1500)}`
      : null,
  ]
    .filter(Boolean)
    .join("\n\n");

  return (
    <div className="flex justify-center px-2">
      <div className="w-full max-w-md">
        <button
          type="button"
          onClick={() => hasDetail && setOpen((v) => !v)}
          disabled={!hasDetail}
          className={cn(
            "mx-auto flex w-fit max-w-full items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-medium ring-1 ring-inset",
            tone,
            hasDetail && "cursor-pointer hover:brightness-95",
            !hasDetail && "cursor-default",
          )}
        >
          <Icon className="h-3.5 w-3.5 shrink-0" />
          <span>{label}</span>
          {answered && call.duration_seconds ? (
            <span className="opacity-70">· {formatDuration(call.duration_seconds)}</span>
          ) : null}
          {time ? <span className="opacity-60">· {time}</span> : null}
          {call.recording_url ? (
            <FileAudio className="h-3 w-3 opacity-70" aria-label="Has recording" />
          ) : null}
          {call.transcript || summary ? (
            <Sparkles className="h-3 w-3 text-violet-600" aria-label="Has transcript/summary" />
          ) : null}
          {hasDetail ? (
            open ? (
              <ChevronUp className="h-3 w-3 opacity-70" />
            ) : (
              <ChevronDown className="h-3 w-3 opacity-70" />
            )
          ) : null}
        </button>

        {open && hasDetail ? (
          <div className="mt-2 space-y-2 rounded-xl border bg-card p-3 text-left shadow-sm">
            {call.recording_url ? (
              <div>
                <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Recording
                </div>
                <audio
                  controls
                  preload="metadata"
                  src={toBrowserMediaUrl(call.recording_url) || call.recording_url}
                  className="w-full"
                />
              </div>
            ) : null}
            {call.transcript ? (
              <div>
                <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Transcript
                </div>
                <p className="max-h-40 overflow-y-auto whitespace-pre-wrap text-[12px] leading-relaxed text-foreground/90">
                  {call.transcript}
                </p>
              </div>
            ) : null}
            <div>
              <div className="mb-1 inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                <Sparkles className="h-3 w-3 text-violet-600" />
                AI summary
              </div>
              {summary ? (
                <div className="rounded-lg border border-violet-100 bg-violet-50/50 p-2 text-[12px] leading-relaxed">
                  {summary.split("\n").map((line, i) => {
                    const t = line.trim();
                    if (!t) return null;
                    const isSection =
                      /^(Context|Pending|Unresolved|Next step)\s*:?\s*$/i.test(t);
                    if (isSection) {
                      return (
                        <div
                          key={i}
                          className="pt-1.5 text-[10px] font-semibold uppercase tracking-wide text-violet-700 first:pt-0"
                        >
                          {t.replace(/:?\s*$/, "")}
                        </div>
                      );
                    }
                    return (
                      <div key={i} className="flex gap-1.5">
                        <span className="mt-[6px] h-1 w-1 shrink-0 rounded-full bg-violet-500" />
                        <span>{t.replace(/^[-*•]\s*/, "")}</span>
                      </div>
                    );
                  })}
                </div>
              ) : summarizing ? (
                <div className="flex items-center gap-1.5 text-[11px] text-violet-700">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  Writing summary…
                </div>
              ) : (
                <p className="text-[11px] text-muted-foreground">
                  {call.transcript
                    ? "Summary unavailable yet."
                    : "Transcribe this call on the Calls page to unlock AI summary."}
                </p>
              )}
            </div>
            {resolvedContactId ? (
              <button
                type="button"
                onClick={() => setTicketOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-md border bg-background px-2.5 py-1.5 text-[11px] font-medium hover:bg-secondary/40"
              >
                <Ticket className="h-3 w-3" />
                Create ticket from call
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {ticketOpen && resolvedContactId ? (
        <CreateTicketModal
          onClose={() => setTicketOpen(false)}
          onCreated={() => setTicketOpen(false)}
          defaultContactId={resolvedContactId}
          defaultBusinessPhoneNumberId={resolvedBpid}
          defaultTitle={ticketTitle}
          defaultDescription={ticketDesc}
        />
      ) : null}
    </div>
  );
}
