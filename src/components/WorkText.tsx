import { openExternalLink } from "@/lib/app-links";

/** What someone handed in or asked for, with its links to press. */
export function WorkText({ text }: { text: string }) {
  return <p className="whitespace-pre-wrap text-[14px] leading-5 [overflow-wrap:anywhere]" dir="auto">
    {text.split(/(https:\/\/[^\s<>"]+)/g).map((part, i) => i % 2 === 0 ? part :
      <button key={i} type="button" className="text-start underline underline-offset-2 [overflow-wrap:anywhere]" onClick={() => void openExternalLink(part)}>{part}</button>)}
  </p>;
}
