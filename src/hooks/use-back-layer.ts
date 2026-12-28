import { useLayoutEffect, useRef } from "react";

import { openBackLayer, setBackLayerSteps, type BackLayer } from "@/lib/phone-back";

/** Tells a phone's back button that this is open on top, `steps` steps deep; nothing while `steps` is 0. */
export function useBackLayer(steps: number, back: () => void): void {
  const layer = useRef<BackLayer>({ steps, back });
  const open = steps > 0;
  useLayoutEffect(() => { layer.current.back = back; });
  useLayoutEffect(() => setBackLayerSteps(layer.current, steps), [steps]);
  useLayoutEffect(() => (open ? openBackLayer(layer.current) : undefined), [open]);
}
