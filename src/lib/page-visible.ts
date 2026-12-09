import { useEffect, useState } from "react";

const readVisible = () => typeof document === "undefined" || document.visibilityState === "visible";

export function usePageVisible(): boolean {
  const [visible, setVisible] = useState(readVisible);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onChange = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
  return visible;
}
