export declare const SERVER_LOOK_MS: number;
export declare function serverAnswers(origin: string, fetchImpl: typeof fetch, timeoutMs?: number): Promise<boolean>;
export declare function savedServerLook(
  origin: string,
  deps: { fetch: typeof fetch; ownEnvironmentId(): Promise<string | null>; timeoutMs?: number },
): Promise<"in" | "own" | "sign-in" | "gone">;
export declare function reopenSavedServerAtLaunch(
  entry: { id: string; origin: string },
  deps: { saved(): Array<{ id: string }>; fetch: typeof fetch; ownEnvironmentId(): Promise<string | null>; opened(entry: object): unknown; declined?(): unknown; timeoutMs?: number },
): Promise<boolean | "own" | "sign-in">;
export declare function serverOpens(
  entry: { id: string; name: string; origin: string },
  deps: { fetch: typeof fetch; dialog: { showMessageBox(options: object): Promise<{ response: number }> }; forget: (id: string) => unknown; timeoutMs?: number; t?: (key: string, params?: Record<string, string | number>) => string },
): Promise<boolean>;
