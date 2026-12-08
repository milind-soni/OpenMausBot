export declare const NEW_BOT_THERE_WAIT_MS: number;
export declare const NEW_BOT_CHANNEL: "places-together:new-bot";
export declare function makesThere(entry: unknown, cloudOrigin: string | null | undefined): boolean;
export interface NewBotThere {
  ask(entry: { id: string; origin: string }): Promise<true>;
  arrived(): void;
  navigated(url: string, own: string): void;
  pending(): string | null;
}
export declare function createNewBotThere(options: { open: (id: string) => unknown; shown: () => string | null; send: (channel: string) => void; waking?: (url: string) => boolean; later?: typeof setTimeout; cancel?: typeof clearTimeout }): NewBotThere;
export declare function installNewBotThere(options: { ipcMain: unknown; guard: (channel: string, handler: (...args: any[]) => unknown) => unknown; saved: () => unknown[]; cloudOrigin: () => string | null; there: NewBotThere; t: (key: string) => string; inPlace?: (entry: { id: string }) => Promise<{ place: string } | null> }): void;
