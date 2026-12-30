import {expect,it,vi} from "vitest";
import {mayPublish} from "./output.ts";

it("holds guarded deltas and rechecks both kinds of final output",()=>{
  const allow=vi.fn((thread:string,streaming=false)=>thread==="job" && !streaming);
  expect(mayPublish({threadId:"job",type:"content.delta"},allow)).toBe(false);
  expect(allow).toHaveBeenCalledWith("job",true);
  expect(mayPublish({threadId:"job",type:"item.completed",itemType:"assistant_text"},allow)).toBe(true);
  allow.mockReturnValue(false);
  expect(mayPublish({threadId:"job",type:"item.completed",itemType:"assistant_image"},allow)).toBe(false);
  expect(mayPublish({threadId:"job",type:"turn.completed"},allow)).toBe(true);
  expect(allow).toHaveBeenCalledTimes(3);
});
