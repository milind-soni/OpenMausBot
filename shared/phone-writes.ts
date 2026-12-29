// Everything a paired phone may change on its computer, for the server and the companion. The list itself is in electron/,
// because the installed desktop app carries nothing from shared/ in its own archive.
export {
  CLIENT_BOT_FIELDS,
  isPhoneKeyPatch,
  isPhoneProviderUrl,
  isPhoneSettingsPatch,
  isPlainPhoneSettings,
  phoneBotPatchViolation,
  phoneConfigGoesToHarness,
  phoneWriteLists,
} from "../electron/phone-writes.mjs";
