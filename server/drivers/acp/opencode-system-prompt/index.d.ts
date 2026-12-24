export interface OpenCodeSystemPromptContext {
  options?: { directory?: string };
  session: {
    hook(
      name: string,
      callback: (event: { sessionID?: string; system?: unknown[] }) => void,
    ): Promise<{ dispose(): Promise<void> }>;
  };
}

declare const plugin: {
  id: string;
  setup(ctx: OpenCodeSystemPromptContext): Promise<void>;
};

export default plugin;
