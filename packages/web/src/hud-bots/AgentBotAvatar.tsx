import type { ClientKind } from "@whiteboard/protocol";
import { lazy, Suspense } from "react";
import { HUDArtwork } from "./HUDArtwork";

const BotMark = lazy(() =>
  import("./BotMark").then(
    ({ BotMark }) => ({ default: BotMark }),
    (error) => {
      console.error("Failed to load avatar animation", error);
      return { default: HUDArtwork };
    },
  ),
);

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

export function resolveBotSource(client: ClientKind | string): string {
  const normalized = client.trim().toLowerCase();
  return normalized === "openai" ? "codex" : normalized;
}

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

  const artwork = <HUDArtwork source={source} size={size} light={light} className={className} />;
  if (reducedMotion || activity !== "working") return artwork;

  return (
    <Suspense fallback={artwork}>
      <BotMark
        source={source}
        size={size}
        state="working"
        light={light}
        staysBot={staysBot}
        awake
        hovered={hovered}
        outline={outline}
        className={className}
      />
    </Suspense>
  );
}

export default AgentBotAvatar;
