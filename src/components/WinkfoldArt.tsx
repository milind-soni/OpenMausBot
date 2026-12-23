import { Avatar, type AvatarMotion } from "@winkfold/avatars";

/** One Winkfold drawing; the span around it names it, so the drawing itself stays out of the accessibility tree and the tab order. */
export default function WinkfoldArt({ avatar, size, motion }: { avatar: string; size: number; motion: AvatarMotion }) {
  return <Avatar avatar={avatar} size={size} motion={motion} interactive={false} title={false} aria-hidden className="block" />;
}
