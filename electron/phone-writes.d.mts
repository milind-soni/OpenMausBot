type Check = (value: unknown) => boolean;

export declare const PHONE_CONFIG: Readonly<Record<string, { readonly set: string; readonly secret?: true; readonly encrypted?: readonly string[]; readonly fields?: Readonly<Record<string, Check>>; readonly value?: Check }>>;
export declare const PHONE_KEYS: Readonly<Record<string, {
  readonly credential: string;
  readonly with?: Readonly<Record<string, "string" | "boolean">>;
  readonly only?: "desktop" | "harness";
}>>;
export declare const CLIENT_BOT_FIELDS: readonly string[];
export declare const PHONE_BOT_FIELDS: Readonly<Record<string, Check>>;

export declare function isPhoneProviderUrl(url: unknown): boolean;
export declare function phoneKeyCredential(body: unknown): { name: string; value: string; options: Record<string, unknown> | undefined } | null;
export declare function isPhoneKeyPatch(body: unknown): boolean;
export declare function isPhoneSettingsPatch(body: unknown): boolean;
export declare function isPlainPhoneSettings(body: unknown): boolean;
export declare function phoneConfigGoesToHarness(body: Record<string, unknown>): boolean;
export declare function phoneBotPatchViolation(body: unknown): string | null;
export declare function phoneWriteLists(desktopSave: boolean): { configPaths: string[]; keyKinds: string[]; botFields: string[] };
