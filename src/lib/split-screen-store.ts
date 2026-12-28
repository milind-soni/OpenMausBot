import { create } from "zustand";

export interface SplitScreenThread {
  botId: string;
  threadId: string;
}

interface SplitScreenState {
  left: SplitScreenThread | null;
  right: SplitScreenThread | null;
  setLeft: (thread: SplitScreenThread | null) => void;
  setRight: (thread: SplitScreenThread | null) => void;
  setBoth: (left: SplitScreenThread | null, right: SplitScreenThread | null) => void;
  clear: () => void;
  isActive: () => boolean;
}

export const useSplitScreenStore = create<SplitScreenState>((set, get) => ({
  left: null,
  right: null,
  setLeft: (thread) => set({ left: thread }),
  setRight: (thread) => set({ right: thread }),
  setBoth: (left, right) => set({ left, right }),
  clear: () => set({ left: null, right: null }),
  isActive: () => get().left !== null && get().right !== null,
}));
