import { lazy, memo, Suspense } from "react";
import { avatarMarks, type AvatarKind } from "@/lib/avatar-marks";
import { winkfoldAvatar, type WinkfoldBodyId } from "../../shared/winkfold-bodies";

// The library's drawings load on first use, so an app without a Winkfold body never downloads them.
const WinkfoldArt = lazy(() => import("./WinkfoldArt"));

export type WinkfoldAvatarProps = {
  body: WinkfoldBodyId;
  size?: number;
  /** As on the mascot: false holds it still, true keeps it moving, left out it moves while the pointer is on it. */
  animated?: boolean;
  label?: string;
  kind?: AvatarKind;
};

function WinkfoldAvatarComponent({ body, size = 44, animated, label, kind }: WinkfoldAvatarProps) {
  const { avatar } = winkfoldAvatar(body);
  return (
    <span
      {...avatarMarks(kind, "mascot")}
      role={label ? "img" : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
      className="inline-block shrink-0"
      style={{ width: size, height: size }}
      data-winkfold-body={avatar}
    >
      <Suspense fallback={null}>
        <WinkfoldArt avatar={avatar} size={size} motion={animated === false ? "off" : animated ? "auto" : "hover"} />
      </Suspense>
    </span>
  );
}

export const WinkfoldAvatar = memo(WinkfoldAvatarComponent);
