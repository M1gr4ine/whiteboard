import type { ClientKind } from "@whiteboard/protocol";
import { lazy, Suspense, useContext, type ComponentProps, type ComponentType, type ReactNode } from "react";
import { WorkspaceStyleContext } from "../components/workspaceStyle";
import { HUDArtwork } from "./HUDArtwork";

type PortraitProps = ComponentProps<typeof import("./DialoguePortrait").default> & { fallback: ReactNode };
const DialoguePortrait = lazy<ComponentType<PortraitProps>>(() => import("./DialoguePortrait").catch((error) => {
  console.error("Failed to load member portrait", error);
  return { default: ({ fallback }: PortraitProps) => fallback };
}));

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
  memberName?: string;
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
  memberName,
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
  const workspaceStyle = useContext(WorkspaceStyleContext);

  const artwork = <HUDArtwork source={source} size={size} light={light} className={className} />;
  if (workspaceStyle === "dialogue" && memberName) {
    return (
      <Suspense fallback={artwork}>
        <DialoguePortrait
          fallback={artwork}
          name={memberName}
          size={size}
          light={light}
          animate={activity === "working" && !reducedMotion}
        />
      </Suspense>
    );
  }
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
