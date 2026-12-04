import type { ElementType } from "react";
import { Bot, User } from "lucide-react";
import type { AgentConfig, UserProfile } from "@/api/types";
import { agentGradient } from "./agentGradient";

export type AvatarSize = "sm" | "md" | "lg" | "fill";

const SIZE_CLASS: Record<AvatarSize, string> = {
  sm: "w-7 h-7 text-xs rounded-lg",
  md: "w-8 h-8 text-sm rounded-lg",
  lg: "w-9 h-9 text-sm rounded-lg",
  fill: "",
};

export interface AvatarProps {
  src?: string | null;
  alt?: string;
  /** Text whose first letter is shown when there is no image. */
  initial?: string;
  /** Background for the initial, e.g. a gradient or `bg-accent`. */
  colorClass?: string;
  /** Icon rendered when there is neither an image nor an initial. */
  Fallback?: ElementType;
  size?: AvatarSize;
  className?: string;
}

/** Image, initial or icon avatar. `className` carries layout only (`shrink-0`, `absolute inset-0`). */
export function Avatar({ src, alt = "", initial, colorClass = "", Fallback, size = "sm", className }: AvatarProps) {
  const extra = className ? ` ${className}` : "";
  const box = SIZE_CLASS[size];
  if (src) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={src} alt={alt} className={`${box} object-cover${extra}`} />;
  }
  if (initial !== undefined) {
    return (
      <div className={`${box} ${colorClass} flex items-center justify-center font-bold text-white select-none${extra}`}>
        {initial.charAt(0).toUpperCase()}
      </div>
    );
  }
  return (
    <div className={`${box} bg-surface-3 flex items-center justify-center${extra}`}>
      {Fallback ? <Fallback size={13} className="text-fg-faint" /> : null}
    </div>
  );
}

export function AgentAvatar({ agent, size, alt, className }: {
  agent?: Pick<AgentConfig, "id" | "name" | "icon"> | null;
  size?: AvatarSize;
  alt?: string;
  className?: string;
}) {
  return (
    <Avatar
      src={agent?.icon}
      alt={alt ?? agent?.name ?? ""}
      initial={agent ? agent.name : undefined}
      colorClass={agent ? `bg-gradient-to-br ${agentGradient(agent.id)}` : ""}
      Fallback={Bot}
      size={size}
      className={className}
    />
  );
}

export function UserAvatar({ profile }: { profile?: Pick<UserProfile, "name" | "icon"> | null }) {
  return <Avatar src={profile?.icon} alt={profile?.name || "You"} initial={profile?.name || undefined} colorClass="bg-accent" Fallback={User} />;
}
