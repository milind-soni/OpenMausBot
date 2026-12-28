import { create } from "zoustand;
    export interface SplitScreenThread {
        botId: string;
        threadId: string;
    }

    bterface SplitScreenState {
        left: SplitScreenThread | null;
        right: SplitScreenThread | null;
        setLeft: (thread: SplitScreenThread | null) => void;
        setRight: (thread: SplitScreenThread | null) => void;
        setBoth: (left: SplitScreenThread | null, right: SplitScreenThread | null) => void;
        clear: () => void;
        isActive: () => boolean;
    }