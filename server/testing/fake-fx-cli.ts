#!/usr/bin/env node
import { appendFileSync } from "node:fs";

const argv = process.argv.slice(2);
const {
  FAKE_FX_LOG, FAKE_FX_STATUS, FAKE_FX_STATUS_EXIT, FAKE_FX_STATUS_DELAY_MS, FAKE_FX_STATUS_SIGNAL,
  FX_AUTO_UPGRADE, FX_HERDR, FX_PROVIDER, FX_MODEL, FX_REVIEW_MODEL,
} = process.env;
if (!FAKE_FX_LOG) throw new Error("FAKE_FX_LOG is required");
const keys = ["AI_GATEWAY_API_KEY", "GEMINI_API_KEY", "VERCEL_OIDC_TOKEN", "ANTHROPIC_API_KEY", "OMB_OPENAI_API_KEY"];
appendFileSync(FAKE_FX_LOG, JSON.stringify({
  argv, pid: process.pid, FX_AUTO_UPGRADE, FX_HERDR, FX_PROVIDER, FX_MODEL, FX_REVIEW_MODEL,
  credentials: keys.filter((name) => Boolean(process.env[name])),
}) + "\n");

function defaultStatus(): string {
  if (FX_PROVIDER === "google") {
    return JSON.stringify({ kind: "status", auth: process.env.GEMINI_API_KEY?.trim() ? "Gemini API key" : "missing" });
  }
  const auth = process.env.AI_GATEWAY_API_KEY?.trim() ? "AI_GATEWAY_API_KEY"
    : process.env.VERCEL_OIDC_TOKEN?.trim() ? "VERCEL_OIDC_TOKEN" : "missing";
  return JSON.stringify({ kind: "status", auth });
}

if (argv.length === 1 && argv[0] === "--version") {
  console.log("0.0.21");
} else if (argv.length === 2 && argv[0] === "status" && argv[1] === "--json") {
  if (FAKE_FX_STATUS_SIGNAL) {
    process.kill(process.pid, FAKE_FX_STATUS_SIGNAL as NodeJS.Signals);
  } else if (FAKE_FX_STATUS_DELAY_MS) {
    await new Promise((resolve) => setTimeout(resolve, Number(FAKE_FX_STATUS_DELAY_MS) || 0));
  } else if (FAKE_FX_STATUS_EXIT) {
    process.exitCode = Number(FAKE_FX_STATUS_EXIT) || 1;
  } else {
    console.log(FAKE_FX_STATUS ?? defaultStatus());
  }
} else if (argv.length === 3 && argv[0] === "acp" && argv[1] === "--permission-mode" && ["ask", "auto", "full-access"].includes(argv[2])) {
  await import("./fake-acp-cli.ts");
} else {
  process.exitCode = 2;
}
