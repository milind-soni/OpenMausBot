export interface SpokenGroupMessage {
  text: string;
  addressed: boolean;
}

export function routeSpokenGroupMessage(text: string, members: readonly { name: string }[]): SpokenGroupMessage;
