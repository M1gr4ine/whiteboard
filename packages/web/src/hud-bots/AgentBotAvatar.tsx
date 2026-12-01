import type { ClientKind } from "@whiteboard/protocol";
import { BotMark } from "./BotMark";
import { HUDArtwork } from "./HUDArtwork";
import type { MarkState } from "./bots/clawd";

export type AgentBotActivity = "idle" | "working" | "waiting" | "done";

export interface AgentBotAvatarProps {
  client: ClientKind | string;
  size?: number;
  activity?: AgentBotActivity;
  light?: boolean;
  staysBot?: boolean;
  reducedMotion?: boolean;
  hovered?: boolean;
  outline?: number;
  className?: string;
}

const CLIENT_SOURCE_MAP: Readonly<Record<string, string>> = {
  codex: "codex",
  openai: "openai",
  claude: "claude",
  antigravity: "antigravity",
  deepseek: "deepseek",
  opencode: "opencode",
  pi: "pi",
};

const ACTIVITY_MARK_STATE: Readonly<Record<AgentBotActivity, MarkState>> = {
  idle: "idle",
  working: "working",
  waiting: "asking",
  done: "done",
};

export function resolveBotSource(client: ClientKind | string): string {
  const normalized = client.trim().toLowerCase();
  return CLIENT_SOURCE_MAP[normalized] ?? normalized;
}

export function activityToMarkState(
  activity: AgentBotActivity = "idle",
): MarkState {
  return ACTIVITY_MARK_STATE[activity] ?? "idle";
}

/**
 * Living animated Agent HUD bot avatar for Whiteboard Group Chat & HUD Mode.
 * Defaults `staysBot = true` so characters display eyes/breathing/motion continuously,
 * and falls back cleanly to static crisp `HUDArtwork` when `reducedMotion` is enabled.
 */
export function AgentBotAvatar({
  client,
  size = 28,
  activity = "idle",
  light = false,
  staysBot = true,
  reducedMotion = false,
  hovered,
  outline = 0,
  className,
}: AgentBotAvatarProps) {
  const source = resolveBotSource(client);

  if (reducedMotion) {
    return (
      <HUDArtwork
        source={source}
        size={size}
        light={light}
        className={className}
      />
    );
  }

  const markState = activityToMarkState(activity);
  const awake = activity === "working" || activity === "waiting";

  return (
    <BotMark
      source={source}
      size={size}
      state={markState}
      light={light}
      staysBot={staysBot}
      awake={awake}
      hovered={hovered}
      outline={outline}
      className={className}
    />
  );
}

export default AgentBotAvatar;
