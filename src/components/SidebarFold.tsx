import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { reducedMotion } from "./MenuMotion";

export function SidebarFold({ open, children, className = "flex flex-col gap-1" }: { open: boolean; children: ReactNode; className?: string }) {
  const [present, setPresent] = useState(open);
  const previous = useRef(open);
  const box = useRef<HTMLDivElement>(null);
  const motion = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    if (previous.current === open) return;
    previous.current = open;
    const element = box.current;
    if (!element?.animate || (!motion.current && !element.offsetHeight) || reducedMotion()) {
      motion.current?.cancel();
      motion.current = null;
      setPresent(open);
      return;
    }
    setPresent(true);
    if (motion.current) {
      motion.current.reverse();
    } else {
      const frames = [{ gridTemplateRows: "0fr", opacity: 0, overflow: "clip" }, { gridTemplateRows: "1fr", opacity: 1, overflow: "clip" }];
      motion.current = element.animate(open ? frames : frames.reverse(), { duration: 190, fill: "both", easing: "cubic-bezier(0.2, 0.8, 0.3, 1)" });
    }
    const animation = motion.current;
    animation.onfinish = () => {
      if (motion.current !== animation) return;
      if (open) animation.cancel();
      motion.current = null;
      setPresent(open);
    };
  }, [open]);
  useLayoutEffect(() => () => motion.current?.cancel(), []);

  if (!open && !present) return null;
  return <div ref={box} data-sidebar-fold="" inert={!open} className="grid min-w-0">
    <div className={`min-h-0 min-w-0 ${className}`}>{children}</div>
  </div>;
}
