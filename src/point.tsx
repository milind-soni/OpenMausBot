import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PageBoundary } from "./components/PageBoundary";
import { PointPopup } from "./components/point/PointPopup";
import { bootstrapBrand } from "./lib/brand";
import { applyFont, readFont } from "./lib/fonts";
import { settleInterfaceMode } from "./lib/new-look";
import { loadPageLanguage } from "./lib/language-preference";
import { readSkin, wearSkin } from "./lib/skins";
import "./styles.css";

// The Point and ask input and its little chat (electron/point-panels.mjs). Only its own preload gives a page the
// bridge; anywhere else this address is the app.
const bridge = window.pointCard;
if (bridge) {
  settleInterfaceMode();
  wearSkin(readSkin());
  applyFont(readFont());
  document.documentElement.style.background = document.body.style.background = "transparent";
  void Promise.all([bootstrapBrand(), loadPageLanguage()]).then(() => {
    createRoot(document.getElementById("root")!).render(<StrictMode><PageBoundary><PointPopup bridge={bridge} /></PageBoundary></StrictMode>);
  });
} else {
  location.replace(`/${location.search}${location.hash}`);
}
