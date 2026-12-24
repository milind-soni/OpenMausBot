import { useEffect } from "react";
import { effectiveLanguage, useLanguageChoice, usePageLanguage } from "@/lib/language-preference";
import { wearLook } from "@/lib/theme/runtime";
import { AccountsSheet, useAccountsSheet } from "./AccountMenu";
import { DesktopCapabilitiesProvider } from "./DesktopCapabilities";
import { PlacesRail } from "./PlacesRail";

/** The window's own rail of places (main's chrome-rail.mjs): this app's page in a narrow view at the window's left edge,
 * beside whichever place's page the window shows, in the look of that page and the language of the app. Its sheets
 * cover the window while open (main widens the view for them). */
export function ChromeRail() {
  usePageLanguage(effectiveLanguage(useLanguageChoice(), undefined));
  // The rail wears the look of the page beside it, theme and all, whichever server that page comes from: never this
  // computer's own theme, which would show beside a Cloud that wears another.
  useEffect(() => window.ogb?.rail?.onLook?.(wearLook), []);
  const accounts = useAccountsSheet();
  return <DesktopCapabilitiesProvider><div data-chrome-rail className="h-full"><PlacesRail chrome /></div>{accounts.open && <AccountsSheet key={accounts.asked} adding={accounts.adding} note={accounts.note} onClose={accounts.close} />}</DesktopCapabilitiesProvider>;
}
