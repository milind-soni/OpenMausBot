import { fileURLToPath } from "node:url";

export default {
  root: fileURLToPath(new URL("../..", import.meta.url)),
  test: {
    environment: "node",
    execArgv: ["--no-experimental-webstorage"],
    include: ["company/ritmo/**/*.test.ts"],
    setupFiles: ["server/testing/setup.ts", "src/testing/all-locales.ts"],
  },
};
