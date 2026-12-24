import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ProviderRegistry } from "../harness/registry.ts";
import { Store } from "../store.ts";

const armed = (name) => {
  const path = join(process.env.HOME ?? "", name);
  if (!existsSync(path)) return false;
  rmSync(path);
  return true;
};

const seen = new WeakSet();
const get = ProviderRegistry.prototype.get;
ProviderRegistry.prototype.get = function (id) {
  const live = get.call(this, id);
  if (live && id === "claude" && !seen.has(live.adapter)) {
    const adapter = live.adapter;
    seen.add(adapter);
    const send = adapter.sendTurn.bind(adapter);
    adapter.sendTurn = (input) => {
      if (armed("dispatch-fault-sendturn-sync")) throw new Error("test fault: the dispatch setup throws synchronously");
      return send(input);
    };
  }
  return live;
};

const append = Store.prototype.appendMessage;
Store.prototype.appendMessage = function (...args) {
  const message = args[1];
  if (message?.kind === "activity" && message?.tool?.ok === false && armed("dispatch-fault-failure-row")) {
    throw new Error("test fault: the failure row append throws");
  }
  return append.apply(this, args);
};
