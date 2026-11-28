import { createRoot } from "react-dom/client";
import "../../sdk/theme.css";
import "./settings.css";
import { PhotoSettings } from "./PhotoSettings.tsx";

createRoot(document.getElementById("root")!).render(<PhotoSettings />);
