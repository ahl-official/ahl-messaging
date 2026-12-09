/**
 * Copilot / Agent Mode settings — which tools the NL control plane may use.
 * Stored in app_settings (no migration). Server-only.
 */

import { getAppSetting, setAppSetting } from "@/lib/app-settings";
import {
  DEFAULT_COPILOT_SYSTEM_PROMPT,
  DEFAULT_COPILOT_TOOLS,
  type CopilotToolsConfig,
} from "@/lib/copilot/settings-shared";

export * from "@/lib/copilot/settings-shared";

export const COPILOT_TOOLS_KEY = "copilot_agent_tools";
export const COPILOT_SYSTEM_PROMPT_KEY = "copilot_system_prompt";

export async function getCopilotToolsConfig(): Promise<CopilotToolsConfig> {
  const raw = (await getAppSetting(COPILOT_TOOLS_KEY))?.trim();
  if (!raw) return { ...DEFAULT_COPILOT_TOOLS };
  try {
    const parsed = JSON.parse(raw) as Partial<CopilotToolsConfig>;
    return { ...DEFAULT_COPILOT_TOOLS, ...parsed };
  } catch {
    return { ...DEFAULT_COPILOT_TOOLS };
  }
}

export async function setCopilotToolsConfig(
  next: Partial<CopilotToolsConfig>,
): Promise<CopilotToolsConfig> {
  const current = await getCopilotToolsConfig();
  const merged = { ...current, ...next };
  await setAppSetting(COPILOT_TOOLS_KEY, JSON.stringify(merged));
  return merged;
}

export async function getCopilotSystemPrompt(): Promise<string> {
  return (
    (await getAppSetting(COPILOT_SYSTEM_PROMPT_KEY))?.trim() ||
    DEFAULT_COPILOT_SYSTEM_PROMPT
  );
}

export async function setCopilotSystemPrompt(prompt: string): Promise<void> {
  await setAppSetting(COPILOT_SYSTEM_PROMPT_KEY, prompt.trim());
}
