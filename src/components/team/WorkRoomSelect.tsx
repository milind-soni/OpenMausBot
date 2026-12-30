import {t} from "@/lib/i18n";
import {Select} from "../Select";

interface Props{
  id?:string; className?:string; disabled?:boolean; value:string;
  choices:{id:string;title:string;allowed?:boolean}[]; onPick:(id:string)=>void;
}
export function WorkRoomSelect({id,className,disabled,value,choices,onPick}:Props){
  return <Select id={id} size="lg" className={className} aria-label={t("inbox.work.group")} required={!!id}
    disabled={disabled} value={value} onChange={event=>{if(event.target.value)onPick(event.target.value)}}>
    {!value && <option value="">{t("home.choose")}</option>}
    {choices.map(room=><option key={room.id} disabled={room.allowed===false} value={room.id}>{room.title}</option>)}
  </Select>;
}
