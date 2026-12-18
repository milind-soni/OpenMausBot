import { describe, expect, it } from "vitest";

import { SCRUB_MARKS, scrubText } from "./publish-scrub.ts";

/** One unmistakable sample of every credential shape the app knows. A template holding one is never published,
 * even scrubbed (shared/publish-scrub.ts), so each shape must be seen and counted here. */
const SHAPES: ReadonlyArray<[name: string, sample: string]> = [
  ["openai/anthropic", "sk-ant-api03-AbCdEfGhIjKlMnOpQrSt"],
  ["stripe", "sk_live_AbCdEfGhIjKlMnOpQrSt"],
  ["github classic", "ghp_AbCdEfGhIjKlMnOpQrStUvWx"],
  ["github fine-grained", "github_pat_AbCdEfGhIjKlMnOpQrStUvWx"],
  ["gitlab personal", "glpat-AbCdEfGhIjKlMnOpQrSt"],
  ["gitlab runner", "glrtr-AbCdEfGhIjKlMnOpQrSt"],
  ["gitlab routable", "glpat-AbCdEfGhIjKlMnOpQrSt.01.0y8"],
  ["slack", "xoxb-AbCdEfGhIj-AbCdEfGhIj"],
  ["slack app", "xapp-1-AbCdEfGhIjKlMnOpQrSt"],
  ["aws", "AKIAABCDEFGHIJKLMNOP"],
  ["google", "AIzaAbCdEfGhIjKlMnOpQrStUvWxYz0123456"],
  ["xai", "xai-AbCdEfGhIjKlMnOpQrSt"],
  ["groq", "gsk_" + "A".repeat(40)],
  ["hugging face", "hf_" + "A".repeat(30)],
  ["npm", "npm_" + "A".repeat(20)],
  ["webhook", "whsec_AbCdEfGhIjKlMnOpQrSt"],
  ["mausbot", "omd_" + "A".repeat(43)],
  ["platform key", "omp_AbCdEfGhIjKlMnOpQrSt"],
  ["platform monitor", "ommon_AbCdEfGhIjKlMnOpQrSt"],
  ["platform worker", "omw_AbCdEfGhIjKlMnOpQrSt"],
  ["platform session", "oms_AbCdEfGhIjKlMnOpQrSt"],
  ["bot api", "bak_AbCdEfGhIjKlMnOpQrSt"],
  ["cerebras", "csk-" + "A".repeat(32)],
  ["meta model api", "LLM|123456|AbCdEfGhIjKlMnOp"],
  ["pypi", "pypi-AgE" + "A".repeat(82)],
  ["notion", "ntn_" + "A".repeat(46)],
  ["perplexity", "pplx-" + "A".repeat(48)],
  ["sendgrid", "SG." + "A".repeat(22) + "." + "B".repeat(43)],
];

describe("the publish scrubber's secret shapes", () => {
  it.each(SHAPES)("masks a %s key", (_name, sample) => {
    const { text, counts } = scrubText(`Use ${sample} here.`);
    expect(text).not.toContain(sample);
    expect(text).toContain(SCRUB_MARKS.secret);
    expect(counts.secrets).toBe(1);
  });

  it("is idempotent once a shape is masked", () => {
    const once = scrubText(`key: ${SHAPES[0]![1]}`).text;
    expect(scrubText(once).text).toBe(once);
  });

  it("leaves an ordinary word that merely starts like a key alone", () => {
    const text = "Glpat and csk are words in a sentence about tokens.";
    expect(scrubText(text).text).toBe(text);
  });
});
