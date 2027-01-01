import { describe, expect, it } from "vitest";

import { SCRUB_MARKS, scrubText } from "./publish-scrub.ts";

/** What the embedded platform mints: 32 random bytes in base64url, always 43 characters. */
const PLATFORM_BODY = "Ab-Cd_" + "E".repeat(37);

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
  ["platform key", "omp_" + PLATFORM_BODY],
  ["platform monitor", "ommon_" + PLATFORM_BODY],
  ["platform worker", "omw_" + PLATFORM_BODY],
  ["platform session", "oms_" + PLATFORM_BODY],
  ["bot api", "bak_AbCdEfGhIjKlMnOpQrSt"],
  ["murf", "ap2_AbCdEfGhIjKlMnOp1234"],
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

  it("leaves identifiers that start like an embedded platform key but are not one alone", () => {
    const text = "call omp_set_max_active_levels(2); and omp_get_supported_active_levels() then oms_" + "a".repeat(44) +
      " or omw_" + "b".repeat(42) + " and ommon_settings_for_the_monitoring_dashboard_page";
    expect(scrubText(text).text).toBe(text);
  });

  it("leaves names of the AP2 payments protocol, which start like a Murf AI key, alone", () => {
    const text = "Call ap2_payment_v2_mandate_handler, then ap2_checkout_2027_01_02_final or ap2_payment-mandate-handler-v2.";
    expect(scrubText(text)).toMatchObject({ text, counts: { secrets: 0 } });
  });
});
