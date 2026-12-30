#!/usr/bin/env node
// The npm package's command. Node.js resolves every static import before it runs a line of this file, so the program,
// which an old Node.js cannot load, is imported dynamically.
import { loadFailure } from "./dist-server/old-node.mjs";

import("./dist-server/openmausbot.js").catch((error) => {
  const failure = loadFailure(error);
  if (failure === error) throw error;
  console.error(failure.message);
  process.exitCode = 1;
});
