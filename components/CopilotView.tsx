"use client";

import { useEffect, useRef, useState } from "react";
import {
  Bot,
  Loader2,
  Send,
  Sparkles,
  Wrench,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { AssistantMarkdown } from "@/components/AssistantMarkdown";

type Msg = { role: "user" | "assistant"; content: string };
type Trace = { name: string; ok: boolean; summary: string };

const QUICK = [
  "Inbox overview for my numbers",
  "How many unreplied on AHL Messaging?",
  "How many leads came today and who was assigned?",
  "How many Warm Lead and Consultation Booked marked today?",
  "Report for last 24 hours",
  "Who is active today?",
  "Numbers health / portfolio gaps",
];

export function CopilotView() {
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastTrace, setLastTrace] = useState<Trace[]>([]);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, busy, lastTrace]);

  async function send(text: string) {
    const content = text.trim();
    if (!content || busy) return;
    setError(null);
    const next: Msg[] = [...messages, { role: "user", content }];
    setMessages(next);
    setInput("");
    setBusy(true);
    setLastTrace([]);
    try {
      const res = await fetch("/api/copilot/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next }),
      });
      const json = (await res.json()) as {
        reply?: string;
        tool_trace?: Trace[];
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setLastTrace(json.tool_trace ?? []);
      setMessages([
        ...next,
        { role: "assistant", content: json.reply ?? "(empty reply)" },
      ]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Copilot failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-secondary/20">
      <header className="shrink-0 border-b bg-card px-6 py-4">
        <div className="mx-auto flex max-w-3xl items-start gap-3">
          <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-primary/10 text-primary ring-1 ring-primary/20">
            <Sparkles className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <h1 className="text-base font-semibold tracking-tight">
              Ask AI · Copilot
            </h1>
            <p className="text-sm text-muted-foreground">
              Natural-language ops across chats, tickets, and assignment.
              Tools are toggled in Settings → AI → Copilot.
            </p>
          </div>
        </div>
      </header>

      {/* Full remaining viewport scrolls (page scroll), composer stays sticky */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl space-y-4 px-4 py-4 pb-28">
          {messages.length === 0 ? (
            <div className="rounded-2xl border bg-card p-5 shadow-sm">
              <div className="mb-3 inline-flex items-center gap-2 text-sm font-semibold">
                <Bot className="h-4 w-4 text-primary" />
                Try asking
              </div>
              <div className="flex flex-wrap gap-2">
                {QUICK.map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => void send(q)}
                    className="rounded-full border bg-background px-3 py-1.5 text-left text-xs hover:border-primary/40 hover:bg-primary/5"
                  >
                    {q}
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {messages.map((m, i) => (
                <div
                  key={`${m.role}-${i}`}
                  className={cn(
                    "max-w-[92%] rounded-2xl px-3.5 py-2.5 text-sm",
                    m.role === "user"
                      ? "ml-auto whitespace-pre-wrap bg-primary text-primary-foreground"
                      : "mr-auto border bg-card shadow-sm",
                  )}
                >
                  {m.role === "assistant" ? (
                    <AssistantMarkdown text={m.content} />
                  ) : (
                    m.content
                  )}
                </div>
              ))}
              {busy ? (
                <div className="mr-auto inline-flex items-center gap-2 rounded-2xl border bg-card px-3 py-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Thinking / running tools…
                </div>
              ) : null}
            </div>
          )}

          {lastTrace.length > 0 ? (
            <div className="rounded-xl border bg-card px-3 py-2 text-[11px]">
              <div className="mb-1 inline-flex items-center gap-1 font-semibold text-muted-foreground">
                <Wrench className="h-3 w-3" /> Tool trace
              </div>
              <ul className="space-y-0.5">
                {lastTrace.map((t, i) => (
                  <li key={`${t.name}-${i}`} className="flex flex-wrap gap-2">
                    <span
                      className={
                        t.ok ? "text-emerald-700" : "text-rose-700"
                      }
                    >
                      {t.ok ? "ok" : "err"}
                    </span>
                    <span className="font-mono">{t.name}</span>
                    <span className="text-muted-foreground">{t.summary}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {error ? (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
              {error}
            </div>
          ) : null}

          <div ref={bottomRef} />
        </div>
      </div>

      <div className="shrink-0 border-t bg-card/95 px-4 py-3 backdrop-blur">
        <form
          className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border bg-background p-2 shadow-sm"
          onSubmit={(e) => {
            e.preventDefault();
            void send(input);
          }}
        >
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void send(input);
              }
            }}
            rows={2}
            placeholder="Ask Copilot… e.g. how many unreplied on AHL Messaging"
            className="min-h-[44px] flex-1 resize-none bg-transparent px-2 py-2 text-sm outline-none"
            disabled={busy}
          />
          <button
            type="submit"
            disabled={busy || !input.trim()}
            className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-primary text-primary-foreground disabled:opacity-50"
            aria-label="Send"
          >
            {busy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
          </button>
        </form>
      </div>
    </div>
  );
}
