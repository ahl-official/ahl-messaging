import { createServiceRoleClient } from "@/lib/supabase/server";
import {
  chatCompletionWithTools,
  type ToolChatMessage,
} from "@/lib/openai";
import {
  getCopilotSystemPrompt,
  getCopilotToolsConfig,
} from "@/lib/copilot/settings";
import { executeCopilotTool, toolSchemasForEnabled } from "@/lib/copilot/tools";
import {
  buildCopilotScope,
  scopeSummaryForPrompt,
} from "@/lib/copilot/scope";
import type { TeamMember } from "@/lib/team-types";

export type CopilotChatMessage = { role: "user" | "assistant"; content: string };

export type CopilotRunResult = {
  reply: string;
  tool_trace: Array<{
    name: string;
    ok: boolean;
    summary: string;
  }>;
  model: string;
};

const MAX_ROUNDS = 4;

export async function runCopilot(opts: {
  messages: CopilotChatMessage[];
  actor: {
    member: TeamMember;
    memberId: string;
    authUserId: string;
    email: string | null;
  };
}): Promise<CopilotRunResult> {
  const enabled = await getCopilotToolsConfig();
  const tools = toolSchemasForEnabled(enabled);
  const baseSystem = await getCopilotSystemPrompt();

  const admin = createServiceRoleClient();
  const scope = await buildCopilotScope({
    member: opts.actor.member,
    authUserId: opts.actor.authUserId,
    email: opts.actor.email,
    admin,
  });

  const system = `${baseSystem}

## Live access context
${scopeSummaryForPrompt(scope)}
`;

  const history: ToolChatMessage[] = [
    { role: "system", content: system },
    ...opts.messages.map((m) => ({
      role: m.role,
      content: m.content,
    })),
  ];

  const toolTrace: CopilotRunResult["tool_trace"] = [];
  let model = "gpt-4o-mini";
  let finalReply = "";

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const resp = await chatCompletionWithTools({
      messages: history,
      tools: tools.length
        ? tools
        : [
            {
              type: "function",
              function: {
                name: "noop",
                description: "No tools enabled",
                parameters: { type: "object", properties: {} },
              },
            },
          ],
      model: "gpt-4o-mini",
      temperature: 0.2,
      maxTokens: 1200,
      timeoutMs: 45_000,
      toolChoice: tools.length ? "auto" : "none",
    });
    model = resp.model;

    if (!resp.toolCalls.length) {
      finalReply =
        resp.content?.trim() ||
        "I couldn't produce a reply. Try rephrasing your question.";
      break;
    }

    history.push({
      role: "assistant",
      content: resp.content,
      tool_calls: resp.toolCalls.map((t) => ({
        id: t.id,
        type: "function" as const,
        function: { name: t.name, arguments: t.arguments },
      })),
    });

    for (const call of resp.toolCalls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.arguments || "{}") as Record<string, unknown>;
      } catch {
        args = {};
      }
      const result = await executeCopilotTool({
        admin,
        name: call.name,
        args,
        enabled,
        actor: {
          memberId: opts.actor.memberId,
          authUserId: opts.actor.authUserId,
          email: opts.actor.email,
        },
        scope,
      });
      toolTrace.push({
        name: call.name,
        ok: result.ok,
        summary: result.summary,
      });
      history.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify({
          ok: result.ok,
          summary: result.summary,
          data: result.data ?? null,
        }),
      });
    }
  }

  if (!finalReply) {
    const wrap = await chatCompletionWithTools({
      messages: [
        ...history,
        {
          role: "user",
          content:
            "Using the tool results above, give a concise final answer for the operator. No more tools. If a people list was returned (list_everyone / active_today / online_now / members), bullet EVERY name — never summarize as a count only.",
        },
      ],
      tools: [],
      model: "gpt-4o-mini",
      toolChoice: "none",
      temperature: 0.2,
      maxTokens: 1600,
    });
    model = wrap.model;
    finalReply =
      wrap.content?.trim() ||
      toolTrace.map((t) => `${t.name}: ${t.summary}`).join("\n") ||
      "Done.";
  }

  const peopleTrace = toolTrace.find(
    (t) =>
      t.ok &&
      (t.name === "list_active_agents" || t.name === "get_team") &&
      /Names:/i.test(t.summary),
  );
  if (
    peopleTrace &&
    finalReply &&
    !/- /.test(finalReply) &&
    !/^\s*\*/m.test(finalReply) &&
    peopleTrace.summary.length > finalReply.length
  ) {
    finalReply = peopleTrace.summary;
  }

  return { reply: finalReply, tool_trace: toolTrace, model };
}
