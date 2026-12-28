import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useDesktopCapabilities } from "@/components/DesktopCapabilities";
import { withOpenSettings } from "@/components/OpenSystemSettings";
import { useStoreSelector } from "@/state/store-select";
import { useOnCall } from "./call";
import { t } from "./i18n";
import { listensHere, recordsClips, speechBridge, speechCapabilities } from "./speech";

/** The newest local-model mic session this page has finished with: lines numbered up to it are late. */
let retiredSession = 0;

export function useComposerDictation({ draftId, text, onText }: {
  draftId: string;
  text: string;
  onText: (text: string) => void;
}) {
  const { capabilities } = useDesktopCapabilities();
  const config = useStoreSelector((state) => state.config);
  const onCall = useOnCall();
  // A Take turns call shown beside the composer owns the speech helper while it runs.
  const ready = listensHere(speechCapabilities(capabilities, config), config) && onCall === null;
  const configNow = useRef(config);
  configNow.current = config;
  const [recording, setRecording] = useState(false);
  const [speechError, setSpeechError] = useState<ReactNode>(null);
  const draft = useRef({ id: draftId, text });
  draft.current = { id: draftId, text };
  const session = useRef({ draftId: "", base: "" });
  const cancel = useRef<(() => void) | null>(null);
  const finish = useRef<(() => void) | null>(null);
  const stop = useCallback(() => {
    cancel.current?.();
    setRecording(false);
  }, []);

  useEffect(() => {
    if (!recording) return;
    // Chosen once per recording, so a voice change mid-recording cannot stop or insert through another bridge.
    const bridge = speechBridge(configNow.current);
    if (!bridge || session.current.draftId !== draftId) {
      setRecording(false);
      return;
    }
    setSpeechError(null);
    const base = session.current.base;
    let lastText = base;
    let active = true;
    const cancelSession = () => {
      if (!active) return;
      active = false;
      void bridge.speechStop();
      setRecording(false);
    };
    cancel.current = cancelSession;
    finish.current = recordsClips(bridge) ? () => void bridge.speechFinish?.() : null;
    // A local speech model hears the recording once it ends, so the mic's stop finishes it rather than dropping it.
    if (!finish.current) void globalThis.window?.ogb?.pointAndAsk?.voice?.("state").then((voice) => {
      if (active && voice?.available && voice.inUse && cancel.current === cancelSession) finish.current = () => void bridge.speechFinish?.();
    }, () => {});
    // The desktop numbers a local model's session; a line from another session is an older one's, heard late.
    let micSession: number | null = null;
    const ours = (line: object) => !("session" in line) || typeof line.session !== "number"
      || (micSession === null ? line.session > retiredSession : line.session === micSession);
    const offTranscript = bridge.onSpeechTranscript((line) => {
      if (!active || draft.current.id !== draftId || !ours(line)) return;
      if (draft.current.text !== lastText) {
        cancelSession();
        return;
      }
      if (typeof line.text !== "string" || !line.text.trim()) return;
      lastText = base ? `${base}${/\s$/.test(base) ? "" : " "}${line.text}` : line.text;
      draft.current.text = lastText;
      onText(lastText);
    });
    const offEnd = bridge.onSpeechEnd((info) => {
      const { code, reason, message } = info;
      if (!active || draft.current.id !== draftId || !ours(info)) return;
      active = false;
      setRecording(false);
      if (code === 2) {
        setSpeechError(t(reason === "missing-local-model" ? "native.voice.missing" : "composer.dictation.macOnly"));
      } else if (code === 1) {
        // A refused permission comes with a way to the pane that grants it.
        setSpeechError(message ?? (reason === "speech-not-authorized" ? withOpenSettings(t("composer.dictation.permission"), "speech")
          : t(reason === "dictation-disabled" ? "composer.dictation.disabled"
            : reason === "speech-language-missing" ? "composer.dictation.languageMissing" : "composer.dictation.failed")));
      }
    });
    void Promise.resolve(bridge.speechStart()).then((started: unknown) => { if (typeof started === "number") micSession = started; }, () => {
      if (!active) return;
      cancelSession();
      setSpeechError(t("composer.dictation.failed"));
    });
    return () => {
      if (micSession !== null) retiredSession = Math.max(retiredSession, micSession);
      if (cancel.current === cancelSession) cancel.current = null;
      finish.current = null;
      offTranscript();
      offEnd();
      if (active) {
        active = false;
        void bridge.speechStop();
      }
    };
  }, [recording, draftId, onText]);

  const toggle = () => {
    if (!ready || !speechBridge(config)) {
      setSpeechError(t("composer.dictation.unavailable"));
    } else if (recording) {
      if (finish.current) finish.current();
      else stop();
    } else {
      session.current = { draftId, base: text };
      setRecording(true);
    }
  };
  return { recording, ready, speechError, dismissSpeechError: () => setSpeechError(null), toggle, stop };
}
