import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect,it } from "vitest";
import { createWorkflowStore } from "../workflows/store.ts";
import { readOutcomes, reconcile } from "../workflows/outcomes.ts";
import { recoverReplies, workflowState } from "./workflows.ts";

it("counts exact replies to linked messages separately, never guesses from other chat turns",()=>{
  const dir=mkdtempSync(join(tmpdir(),"workflows-"));
  const host=workflowState(dir,false);
  const store=createWorkflowStore(join(dir,"workflows.sqlite"));
  const scope={tenant:"personal",actor:"local",audience:{kind:"private",personKey:"local"}} as const;
  try {
    const binding=store.bind(scope,{kind:"message",threadId:"thread",botId:"bot",messageId:"original"},{owner:"local"});
    const at=Date.now();
    reconcile(store,scope,binding,{kind:"message",at});
    const reply={role:"user",kind:"text",id:"reply",at,replyToId:"original"} as const;
    host.reply("other",reply);
    host.reply("thread",{...reply,role:"bot"});
    expect(readOutcomes(store,scope,binding).results[0].downstream).toBeUndefined();
    recoverReplies(store,scope,binding,id=>id==="thread" ? [reply] : []);
    expect(readOutcomes(store,scope,binding).results[0].downstream).toBe("replied");
    host.reply("thread",reply);
    const history=readOutcomes(store,scope,binding);
    expect(history.results[0].downstream).toBe("replied");
    expect(history.summary.reviewed).toBe(0);
    expect(store.db.prepare("SELECT count(*) n FROM workflow_outcomes").get()?.n).toBe(1);
  } finally {store.close();host.close();rmSync(dir,{recursive:true,force:true});}
});
