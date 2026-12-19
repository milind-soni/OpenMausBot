export declare const ZOOM_STEPS: readonly number[];
export declare function isZoomStep(value: unknown): value is number;
export declare function zoomStep(factor: number, direction: 1 | -1): number;
export declare function zoomPercent(factor: number): number;
/** The zoom of the app's whole window, as the View menu changes it. */
export interface AppZoomState {
  factor: number;
  /** The factor as a whole percentage, 100 at actual size. */
  percent: number;
}
interface ZoomWindow {
  isDestroyed(): boolean;
  webContents: {
    isDestroyed(): boolean;
    getZoomFactor(): number;
    setZoomFactor(factor: number): void;
    on(event: "did-navigate", listener: () => void): unknown;
  };
}
export interface AppZoom {
  state(): AppZoomState;
  /** `focused`: the window the key or menu item acts on; another window than the app window zooms by itself. */
  zoomIn(focused?: ZoomWindow | null): AppZoomState;
  zoomOut(focused?: ZoomWindow | null): AppZoomState;
  reset(focused?: ZoomWindow | null): AppZoomState;
  attach(win: ZoomWindow): void;
}
export declare function createAppZoom(options: {
  prefs(): Pick<import("./desktop-prefs.mjs").DesktopPrefs, "zoom" | "setZoom"> | null;
  target(): ZoomWindow | null;
}): AppZoom;
