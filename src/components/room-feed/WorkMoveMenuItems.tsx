import { CircleCheck, CircleX, RotateCcw, Undo2 } from "lucide-react";
import type { BoardItem, BoardPersonMove } from "../../../shared/board";
import { workMoves } from "@/lib/room-work";

const ITEM = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[14px] leading-[18px] text-ink hover:bg-menu-hover disabled:opacity-40";

function MoveIcon({ move }: { move: BoardPersonMove }) {
  switch (move) {
    case "reopen": return <RotateCcw size={16} aria-hidden="true" />;
    case "done": return <CircleCheck size={16} aria-hidden="true" />;
    case "release": return <Undo2 size={16} aria-hidden="true" />;
    case "cancel": return <CircleX size={16} aria-hidden="true" />;
  }
}

export function WorkMoveMenuItems({ item, onMove, done }: {
  item: Pick<BoardItem, "state"> | null | undefined;
  onMove: (move: BoardPersonMove) => void;
  done: () => void;
}) {
  const options = workMoves(item);
  if (options.length === 0) return null;
  return <>
    {options.map((option) => (
      <button key={option.move} type="button" data-work-move={option.move} className={ITEM}
        onClick={() => { done(); onMove(option.move); }}>
        <MoveIcon move={option.move} />{option.label}
      </button>
    ))}
  </>;
}
