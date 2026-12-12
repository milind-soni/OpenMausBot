/** Point and ask's switch on Settings, as this Mac's app reports it (electron/point-main.mjs). */
export interface PointAndAskState {
  /** False hides the setting: not a Mac, this desktop is a remote client, or this computer's bots moved to My Cloud. */
  available: boolean;
  enabled: boolean;
  /** macOS lets this app use Accessibility, which the hold needs. */
  accessibility: boolean;
}

/** `window.ogb.pointAndAsk` on this Mac app's own page. */
export interface PointAndAskBridge {
  state(): Promise<PointAndAskState>;
  set(enabled: boolean): Promise<PointAndAskState>;
}

/** What the input is told when it opens: the app and the thing pointed at, its rect in global display points. */
export interface PointCardView {
  app: { name: string; bundleId?: string; pid?: number } | null;
  /** What the input names the thing by; empty when it has no name. */
  label: string;
  role: string | null;
  rect: { x: number; y: number; width: number; height: number };
  /** `pointer`: accessibility found nothing to name, so the rect is a box around the pointer. */
  source: "accessibility" | "pointer";
  windowTitle: string | null;
  /** Which side of the rect the input opened on. */
  side: "right" | "left" | "below" | "above" | "over";
}

/** `window.pointCard`, the input page's own bridge (electron/point-preload.cjs). */
export interface PointCardBridge {
  onShow(callback: (view: PointCardView) => void): () => void;
  close(): void;
}
