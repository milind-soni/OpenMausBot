// Duty-cycled: a spinner repaints every vsync, so these dots hold opacity steps and the timer writes its own text node
// once a second instead of committing through React.
import { useEffect, useRef } from "react";
import { cn } from "@/lib/cn";
import { formatElapsed } from "@/lib/working-time";

export function WorkingDots({ size = 4, className }: { size?: number; className?: string }) {
  return (
    <span className={cn("flex items-center gap-1", className)} aria-hidden="true">
      {[0, 200, 400].map((delay) => (
        <span
          key={delay}
          className="animate-status-pulse rounded-full bg-current"
          style={{ width: size, height: size, animationDelay: `${delay}ms` }}
        />
      ))}
    </span>
  );
}

export function WorkingTimer({ since, className }: { since: number; className?: string }) {
  const node = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const update = () => {
      if (node.current) node.current.textContent = formatElapsed(Date.now() - since);
    };
    const tick = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      update();
    };
    update();
    const timer = setInterval(tick, 1000);
    const onVisibility = () => { if (document.visibilityState === "visible") update(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [since]);
  return <span ref={node} className={cn("tabular-nums", className)} />;
}
