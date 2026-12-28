import { useEffect, useState } from "react";
import { serverOnThisComputer } from "./websocket-events";

/** Whether the browser says this device has a network, or needs none because this page's server runs on it. */
export function useOnline(): boolean {
  const [online, setOnline] = useState(() => serverOnThisComputer() || typeof navigator === "undefined" || navigator.onLine !== false);
  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(serverOnThisComputer());
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  return online;
}
