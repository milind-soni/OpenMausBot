import { useEffect, useState, type CSSProperties } from "react";
import { Minus, Square, Copy, X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { LINUX_CSD_HEADER_HEIGHT, resolveWindowControlsLayout } from "./DesktopCapabilities";

// SAFETY: Electron's -webkit-app-region is not in React's CSSProperties type; the renderer accepts it as an inline
// style.
const NO_DRAG = { WebkitAppRegion: "no-drag" } as CSSProperties;

const SAFE_SVG_DATA_URI_RE = /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/;

const FALLBACK_LINUX_ICONS: WindowControlsIcons = Object.freeze({
  minimize: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNiIgaGVpZ2h0PSIxNiIgdmlld0JveD0iMCAwIDE2IDE2Ij48cGF0aCBmaWxsPSIjMmUzNDM2IiBkPSJNNCAxMGg4djJINHoiLz48L3N2Zz4=",
  maximize: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNiIgaGVpZ2h0PSIxNiIgdmlld0JveD0iMCAwIDE2IDE2Ij48cGF0aCBmaWxsPSIjMmUzNDM2IiBkPSJNNCA0djhoOFY0em0yIDJoNHY0SDZ6Ii8+PC9zdmc+",
  restore: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNiIgaGVpZ2h0PSIxNiIgdmlld0JveD0iMCAwIDE2IDE2Ij48cGF0aCBmaWxsPSIjMmUzNDM2IiBkPSJNNSAzdjJIM3Y4aDh2LTJoMlYzem0yIDJoNHY0SDd6bS0yIDJ2NGg0Vjd6Ii8+PC9zdmc+",
  close: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxNiIgaGVpZ2h0PSIxNiIgdmlld0JveD0iMCAwIDE2IDE2Ij48cGF0aCBmaWxsPSIjMmUzNDM2IiBkPSJNNCA0aDEuMDMxYy4yNTQuMDEyLjUxMi4xMjkuNjg4LjMxM0w4IDYuNTk0bDIuMzEzLTIuMjgxYy4yNjUtLjIzMS40NDUtLjMwNS42ODctLjMxM2gxdjFjMCAuMjg1LS4wMzUuNTUxLS4yNS43NUw5LjQ2OSA4LjAzMWwyLjI1IDIuMjVjLjE4Ny4xODguMjgxLjQ1My4yODEuNzE5djFoLTFjLS4yNjYgMC0uNTMxLS4wOTQtLjcxOS0uMjgxTDggOS40MzhsLTIuMjgxIDIuMjgxQzUuNTMxIDExLjkwNiA1LjI2NiAxMiA1IDEySDR2LTFjMC0uMjY2LjA5NC0uNTMxLjI4MS0uNzE5bDIuMjgxLTIuMjVMNC4yODEgNS43NUM0LjA3IDUuNTU1IDMuOTc3IDUuMjgxIDQgNXoiLz48L3N2Zz4=",
});

const LINUX_CSD_STYLES = Object.freeze({
  adwaita: Object.freeze({
    styleName: "linux-csd",
    groupClass: "linux-csd-group",
    buttonClass: "linux-csd-btn",
    discClass: "linux-csd-btn-disc",
    iconClass: "linux-csd-btn-icon",
    height: LINUX_CSD_HEADER_HEIGHT,
  }),
});

function resolveLinuxIcon(icons: Partial<WindowControlsIcons> | null | undefined, key: keyof WindowControlsIcons): string {
  const candidate = icons?.[key];
  return typeof candidate === "string" && SAFE_SVG_DATA_URI_RE.test(candidate) ? candidate : FALLBACK_LINUX_ICONS[key];
}

function maskStyle(uri: string): CSSProperties {
  const value = `url("${uri}")`;
  return {
    maskImage: value,
    WebkitMaskImage: value,
  };
}

/** Drawn by the renderer on Windows (where the WCO overlay API cannot style hover) and Linux CSD (libadwaita circular
 * buttons using real system symbolic SVGs and GNOME's live button-layout, integrated directly into the 60px headerbar). */
export function WindowCaptionButtons({
  visible,
  variant = "win-caption",
  layout,
  icons,
}: {
  visible: boolean;
  variant?: "win-caption" | "linux-csd";
  layout?: Partial<WindowControlsLayout> | null;
  icons?: Partial<WindowControlsIcons> | null;
}) {
  const [maximized, setMaximized] = useState(false);
  const [focused, setFocused] = useState(true);

  useEffect(() => {
    const controls = window.ogb?.windowControls;
    if (!controls) return;
    let alive = true;
    void controls.state().then((state) => {
      if (!alive || !state) return;
      setMaximized(Boolean(state.maximized));
      if (typeof state.focused === "boolean") setFocused(state.focused);
    }).catch(() => {});
    const unsubMax = controls.onMaximizedChanged?.((value) => setMaximized(Boolean(value)));
    const unsubFocus = controls.onFocusedChanged?.((value) => setFocused(Boolean(value)));
    const onWinFocus = () => setFocused(true);
    const onWinBlur = () => setFocused(false);
    if (!unsubFocus) {
      window.addEventListener("focus", onWinFocus);
      window.addEventListener("blur", onWinBlur);
    }
    return () => {
      alive = false;
      unsubMax?.();
      unsubFocus?.();
      if (!unsubFocus) {
        window.removeEventListener("focus", onWinFocus);
        window.removeEventListener("blur", onWinBlur);
      }
    };
  }, []);

  if (!visible) return null;
  const controls = window.ogb?.windowControls;

  if (variant === "linux-csd") {
    const resolved = resolveWindowControlsLayout("linux-csd", layout);
    const themeStyle = LINUX_CSD_STYLES.adwaita;
    const renderButton = (kind: WindowControlButton) => {
      const iconKey: keyof WindowControlsIcons = kind === "maximize" ? (maximized ? "restore" : "maximize") : kind;
      const label = kind === "minimize"
        ? t("window.minimize")
        : kind === "maximize"
          ? (maximized ? t("window.restore") : t("window.maximize"))
          : t("window.close");
      const onClick = kind === "minimize"
        ? () => void controls?.minimize()
        : kind === "maximize"
          ? () => void controls?.toggleMaximize()
          : () => void controls?.close();
      const iconUri = resolveLinuxIcon(icons, iconKey);
      return (
        <button
          key={kind}
          type="button"
          data-window-control={kind}
          aria-label={label}
          title={label}
          className={themeStyle.buttonClass}
          onClick={onClick}
        >
          <span aria-hidden="true" className={themeStyle.discClass}>
            <span
              aria-hidden="true"
              data-window-control-icon={iconKey}
              className={themeStyle.iconClass}
              style={maskStyle(iconUri)}
            />
          </span>
        </button>
      );
    };

    const sides: Array<{ side: "left" | "right"; buttons: readonly WindowControlButton[] }> = [
      { side: "left", buttons: resolved.left },
      { side: "right", buttons: resolved.right },
    ];

    return (
      <>
        {sides.map(({ side, buttons }) => (
          buttons.length > 0 ? (
            <div
              key={side}
              data-window-caption-group={side}
              data-window-caption-style={themeStyle.styleName}
              data-window-backdrop={focused ? undefined : ""}
              style={{
                ...NO_DRAG,
                height: themeStyle.height,
                ...(side === "left" ? { left: "var(--rail-beside, 0px)" } : { right: 0 }),
              }}
              // z-40: above docked panels (z-20/z-40, earlier in the DOM); centre-screen modals (z-50) still paint over.
              className={cn(themeStyle.groupClass, "absolute top-0 z-40 flex items-center")}
            >
              {buttons.map(renderButton)}
            </div>
          ) : null
        ))}
      </>
    );
  }

  const captionButton = cn(
    "flex h-10 w-11 items-center justify-center text-ink-secondary",
    "hover:bg-raised hover:text-ink active:bg-raised/60",
  );

  return (
    <div
      aria-hidden
      style={NO_DRAG}
      // z-40: above docked panels (z-20/z-40, earlier in the DOM); centre-screen modals (z-50) still paint over.
      className="absolute right-0 top-0 z-40 flex items-stretch"
    >
      <button
        type="button"
        aria-label={t("window.minimize")}
        title={t("window.minimize")}
        className={captionButton}
        onClick={() => void controls?.minimize()}
      >
        <Minus size={14} />
      </button>
      <button
        type="button"
        aria-label={maximized ? t("window.restore") : t("window.maximize")}
        title={maximized ? t("window.restore") : t("window.maximize")}
        className={captionButton}
        onClick={() => void controls?.toggleMaximize()}
      >
        {maximized ? <Copy size={11} /> : <Square size={11} />}
      </button>
      <button
        type="button"
        aria-label={t("window.close")}
        title={t("window.close")}
        className={cn(captionButton, "hover:bg-danger/25 hover:text-danger")}
        onClick={() => void controls?.close()}
      >
        <X size={15} />
      </button>
    </div>
  );
}
