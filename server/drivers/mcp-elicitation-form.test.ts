import { describe, expect, it } from "vitest";
import { formatQuestionAnswers, QUESTION_DISMISS_MESSAGE } from "../../shared/ask-question.ts";
import {
  decodeMultiSelectAnswer,
  disambiguateMultiSelectChoices,
  elicitationContent,
  elicitationForm,
  MAX_ELICITATION_OPTION_LENGTH,
  MAX_ELICITATION_OPTIONS,
  MAX_ELICITATION_TOTAL_OPTION_CHARS,
} from "./mcp-elicitation-form.ts";

describe("mcp-elicitation-form", () => {
  it("shows enumNames but sends the original approval value", () => {
    const approval = { type: "string", title: "Read thread?", enum: ["ALLOW_ONCE", "DENY_ONCE"] };
    const form = (enumNames: string[]) => elicitationForm({
      type: "object", properties: { approval_choice: { ...approval, enumNames } }, required: ["approval_choice"],
    })!;
    const fields = form(["Allow once", "Deny once"]);
    const ask = fields[0]!.ask;
    expect(ask.question).toBe("Read thread?");
    expect(ask.options).toEqual([{ label: "Allow once" }, { label: "Deny once" }]);
    expect(elicitationContent(fields, formatQuestionAnswers([ask], [["Deny once"]]))).toEqual({ approval_choice: "DENY_ONCE" });
    for (const names of [["Allow"], ["Allow", " Allow "], ["Allow", " "]]) {
      expect(form(names)[0]!.ask.options.map((option) => option.label)).toEqual(approval.enum);
    }
  });

  it("parses titled oneOf and anyOf single-select string fields and round-trips const values", () => {
    const fields = elicitationForm({
      type: "object",
      properties: {
        env: {
          type: "string",
          title: "Environment",
          description: "Target cluster",
          oneOf: [
            { const: "1", title: "Staging", description: "Pre-prod" },
            { const: "2", title: "Production", description: "Live users" },
          ],
        },
        region: {
          type: "string",
          description: "Deployment region",
          anyOf: [
            { const: "us-east", title: "US East" },
            { const: "eu-west", title: "EU West" },
          ],
        },
      },
      required: ["env"],
    });

    expect(fields).not.toBeNull();
    expect(fields!.map((field) => field.ask)).toEqual([
      {
        question: "env: Target cluster",
        header: "Environment",
        options: [
          { label: "Staging", description: "Pre-prod" },
          { label: "Production", description: "Live users" },
        ],
        custom: false,
      },
      {
        question: "region: Deployment region",
        optional: true,
        options: [
          { label: "US East" },
          { label: "EU West" },
        ],
        custom: false,
      },
    ]);

    const reply = formatQuestionAnswers(fields!.map((f) => f.ask), [["Production"], ["EU West"]]);
    expect(elicitationContent(fields!, reply)).toEqual({ env: "2", region: "eu-west" });

    // Optional field omitted still succeeds; unknown free text is declined.
    const onlyRequired = formatQuestionAnswers(fields!.map((f) => f.ask), [["Staging"], []]);
    expect(elicitationContent(fields!, onlyRequired)).toEqual({ env: "1" });
    const freeText = formatQuestionAnswers(fields!.map((f) => f.ask), [["Canary"], []]);
    expect(elicitationContent(fields!, freeText)).toBeNull();
  });

  it("disambiguates colliding or blank titles in titled oneOf options and declines duplicate const values", () => {
    const fields = elicitationForm({
      type: "object",
      properties: {
        choice: {
          type: "string",
          oneOf: [
            { const: "a", title: "Same" },
            { const: "b", title: "Same" },
            { const: "c", title: "  " },
          ],
        },
      },
      required: ["choice"],
    });
    expect(fields).not.toBeNull();
    expect(fields![0]!.ask.options.map((option) => option.label)).toEqual(['"a"', '"b"', "c"]);
    expect(elicitationContent(fields!, '"b"')).toEqual({ choice: "b" });
    expect(elicitationContent(fields!, "c")).toEqual({ choice: "c" });

    // Duplicate const values cannot be disambiguated.
    expect(elicitationForm({
      type: "object",
      properties: {
        dup: {
          type: "string",
          oneOf: [
            { const: "1", title: "First" },
            { const: "1", title: "Second" },
          ],
        },
      },
    })).toBeNull();
  });

  it("parses array multi-select with items.anyOf (omitted items.type) and generic items.enum", () => {
    const fields = elicitationForm({
      type: "object",
      properties: {
        checks: {
          type: "array",
          title: "Checks",
          description: "Which checks to run?",
          minItems: 1,
          maxItems: 2,
          items: {
            anyOf: [
              { const: "1", title: "Type checking", description: "tsc" },
              { const: "2", title: "Linting" },
              { const: "3", title: "Tests, unit" },
            ],
          },
        },
        tags: {
          type: "array",
          description: "Release tags",
          items: {
            type: "string",
            enum: ["alpha", "beta", "rc"],
          },
        },
      },
      required: ["checks"],
    });

    expect(fields).not.toBeNull();
    expect(fields![0]!.ask).toEqual({
      question: "checks: Which checks to run?",
      header: "Checks",
      multiSelect: true,
      options: [
        { label: "Type checking", description: "tsc" },
        { label: "Linting" },
        { label: "Tests, unit" },
      ],
      custom: false,
    });
    expect(fields![1]!.ask).toEqual({
      question: "tags: Release tags",
      optional: true,
      multiSelect: true,
      options: [{ label: "alpha" }, { label: "beta" }, { label: "rc" }],
      custom: false,
    });

    const ok = formatQuestionAnswers(
      fields!.map((f) => f.ask),
      [["Type checking", "Tests, unit"], ["alpha", "rc"]],
    );
    expect(elicitationContent(fields!, ok)).toEqual({
      checks: ["1", "3"],
      tags: ["alpha", "rc"],
    });

    // Exceeding maxItems (2) is declined.
    const tooMany = formatQuestionAnswers(
      fields!.map((f) => f.ask),
      [["Type checking", "Linting", "Tests, unit"], []],
    );
    expect(elicitationContent(fields!, tooMany)).toBeNull();

    // Free text on fixed multi-select is declined.
    const freeText = formatQuestionAnswers(
      fields!.map((f) => f.ask),
      [["Type checking", "custom check"], []],
    );
    expect(elicitationContent(fields!, freeText)).toBeNull();

    // Dismissing declines.
    expect(elicitationContent(fields!, QUESTION_DISMISS_MESSAGE)).toBeNull();
  });

  it("declines invalid minItems and maxItems bounds", () => {
    const baseItems = { anyOf: [{ const: "1", title: "One" }, { const: "2", title: "Two" }] };
    for (const bounds of [
      { maxItems: 0 },
      { minItems: 3, maxItems: 3 },
      { minItems: 2, maxItems: 1 },
      { minItems: -1 },
      { maxItems: 1.5 },
    ]) {
      expect(elicitationForm({
        type: "object",
        properties: { pick: { type: "array", ...bounds, items: baseItems } },
      })).toBeNull();
    }
  });

  it("preserves secret-field, unsafe-key, and nested-schema protections", () => {
    expect(elicitationForm({
      type: "object",
      properties: { api_key: { type: "string", oneOf: [{ const: "a", title: "A" }] } },
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: { safe: { type: "string", writeOnly: true, oneOf: [{ const: "a", title: "A" }] } },
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: Object.fromEntries([["__proto__", { type: "string" }]]),
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: { arr: { type: "array", items: { type: "object", properties: { a: { type: "string" } } } } },
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: { both: { type: "string", enum: ["a"], oneOf: [{ const: "a", title: "A" }] } },
    })).toBeNull();
  });

  it("disambiguates comma-colliding multi-select labels and decodes adversarial overlapping labels in bounded time", () => {
    for (const items of [
      { type: "string", enum: ["a", "b", "a, b"] },
      { anyOf: [{ const: "a", title: "a" }, { const: "b", title: "b" }, { const: "a, b", title: "a, b" }] },
    ]) {
      const fields = elicitationForm({
        type: "object",
        properties: { pick: { type: "array", items } },
        required: ["pick"],
      });
      expect(fields).not.toBeNull();
      const labels = fields![0]!.ask.options.map((option) => option.label);
      expect(labels).toEqual(["a", "b", '"a, b"']);

      expect(elicitationContent(fields!, formatQuestionAnswers([fields![0]!.ask], [["a", "b"]]))).toEqual({
        pick: ["a", "b"],
      });
      expect(elicitationContent(fields!, formatQuestionAnswers([fields![0]!.ask], [['"a, b"']]))).toEqual({
        pick: ["a, b"],
      });
      expect(elicitationContent(fields!, formatQuestionAnswers([fields![0]!.ask], [["a", '"a, b"']]))).toEqual({
        pick: ["a", "a, b"],
      });
    }

    // Fallback quotes all labels when selective quoting still collides with another option prefix.
    const tricky = elicitationForm({
      type: "object",
      properties: { pick: { type: "array", items: { type: "string", enum: ['"a', "a", "a, b"] } } },
    });
    expect(tricky).not.toBeNull();
    const trickyLabels = tricky![0]!.ask.options.map((option) => option.label);
    expect(elicitationContent(tricky!, formatQuestionAnswers([tricky![0]!.ask], [[trickyLabels[0]!, trickyLabels[2]!]]))).toEqual({
      pick: ['"a', "a, b"],
    });

    // 15 adversarial labels ("a", "a, a", ..., "a" x 15) both round-trip via form and stay bounded when decoded raw.
    const adversarial = Array.from({ length: 15 }, (_, index) => Array(index + 1).fill("a").join(", "));
    const advFields = elicitationForm({
      type: "object",
      properties: { pick: { type: "array", items: { type: "string", enum: adversarial } } },
    });
    expect(advFields).not.toBeNull();
    const advLabels = advFields![0]!.ask.options.map((option) => option.label);
    const t0 = performance.now();
    const advReply = formatQuestionAnswers([advFields![0]!.ask], [advLabels]);
    expect(elicitationContent(advFields!, advReply)).toEqual({ pick: adversarial });
    expect(performance.now() - t0).toBeLessThan(100);

    const t1 = performance.now();
    const rawAmbiguous = decodeMultiSelectAnswer("a, a, a, a, a", adversarial);
    expect(rawAmbiguous).toEqual({ labels: [], other: "a, a, a, a, a" });
    const rawAll = decodeMultiSelectAnswer(adversarial.join(", "), adversarial);
    expect(rawAll).toEqual({ labels: [], other: adversarial.join(", ") });
    expect(performance.now() - t1).toBeLessThan(100);

    // Conservative ambiguity handling on overlapping raw labels.
    expect(decodeMultiSelectAnswer("A, B", ["A", "B", "A, B"])).toEqual({ labels: [], other: "A, B" });
    expect(decodeMultiSelectAnswer("A, B", ["A", "A, B"])).toEqual({ labels: ["A, B"] });
    expect(decodeMultiSelectAnswer("C, D", ["A", "B", "A, B", "C"])).toEqual({ labels: ["C"], other: "D" });
  });

  it("rejects ReDoS patterns while accepting common schema patterns", () => {
    const unsafe = [
      `${"a?".repeat(66)}${"a".repeat(66)}`,
      `${"a?".repeat(10)}${"a".repeat(10)}`,
      `${"a{0,2}".repeat(10)}${"a".repeat(20)}`,
      "^(a+)+$",
      ".*a.*",
      "\\\\*\\\\*",
      "[]|(a+)+]",
      "[^](a+)+]",
      "^a+a+a+$",
      "^\\d+\\.?\\d+\\.?\\d+$",
      "^[a-z.]+\\.[a-z.]+\\.[a-z.]+$",
      "^a{1,2000}$",
      "^a\\1$",
      "a+?a+?$",
      "a+a+$",
      "^a+a+$",
      "a+b?a+$",
      "a+a*$",
      "\\w+\\d+$",
      ".*a+$",
      "[^@\\s]+\\.[^@\\s]+$",
      "^a?a?a?a?a?.*b$",
      "^\\cA+\\x01+\\x01+$",
      "^\\001+\\x01+\\x01+$",
      "^\\u0001+\\x01+\\x01+$",
      "^\\0+\\0+\\0+$",
      "^\\08$",
      "^[\\cA]+$",
      "^[\\001]+$",
      "^[\\p{L}]+$",
      "^\\p{L}+$",
      "^\\P{L}+$",
      "^\\k<a>$",
      "^\\u{41}$",
      "^[\\u{41}]$",
      "^\\x1$",
      "^[\\x1]$",
      "^\\u12$",
      "^\\a$",
      "^[\\B]$",
      "^[\\a]$",
    ];
    for (const pattern of unsafe) {
      expect(
        elicitationForm({ type: "object", properties: { value: { type: "string", pattern } } }),
        `expected unsafe pattern to be rejected: ${pattern}`,
      ).toBeNull();
    }

    const safe: Array<[string, string, string]> = [
      ["^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", "550e8400-e29b-41d4-a716-446655440000", "not-a-uuid"],
      ["^\\d{4}-\\d{2}-\\d{2}$", "2026-04-12", "2026-4-1"],
      ["^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z?$", "2026-04-12T10:00:00Z", "bad"],
      ["^v?\\d+\\.\\d+\\.\\d+$", "v1.2.3", "1.2"],
      ["^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", "dev@example.com", "invalid"],
      ["^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$", "user.name+1@sub.example.com", "bad@x"],
      ["^https?://[a-zA-Z0-9.-]+$", "https://example.com", "ftp://example.com"],
      ["^https?://[^/\\s]+/.*$", "https://example.com/a/b", "http://bad"],
      ["^[a-zA-Z_][a-zA-Z0-9_-]*$", "valid_id-1", "1invalid"],
      ["^[a-z][a-z0-9-]{1,62}$", "my-slug-1", "BadSlug"],
      ["^\\+?\\d{1,3}-?\\d{3,4}-?\\d{4}$", "+1-555-1234", "abc"],
      ["^[a-z0-9?+_-]+$", "a?b+c", "a b"],
      ["^\\x41\\u0042\\t\\n[\\x20-\\x7e]+$", "AB\t\nok", "AB\tok"],
      ["^\\bword\\b$", "word", "words"],
      ["^[^\\t]+\\t[^\\t]+\\t[^\\t]+$", "a\tb\tc", "a\tb"],
      ["^\\0[a-z]+$", "\0abc", "abc"],
    ];
    for (const [pattern, good, bad] of safe) {
      const fields = elicitationForm({
        type: "object",
        properties: { value: { type: "string", pattern } },
        required: ["value"],
      });
      expect(fields, `expected safe pattern to be accepted: ${pattern}`).not.toBeNull();
      expect(elicitationContent(fields!, good)).toEqual({ value: good });
      expect(elicitationContent(fields!, bad)).toBeNull();
    }

    // Accepted multi-segment patterns evaluate in linear time even on long near-matches.
    const emailFields = elicitationForm({
      type: "object",
      properties: { value: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$" } },
      required: ["value"],
    });
    expect(emailFields).not.toBeNull();
    const nearMatch = `a@${".".repeat(5_000)} x`;
    const t0 = performance.now();
    expect(elicitationContent(emailFields!, nearMatch)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it("validates titled-choice subschemas and rejects unsupported keywords or violated constraints", () => {
    expect(elicitationForm({
      type: "object",
      properties: {
        choice: {
          type: "string",
          oneOf: [{ const: "abcd", title: "Long", maxLength: 1 }],
        },
      },
    })).toBeNull();

    expect(elicitationForm({
      type: "object",
      properties: {
        choice: {
          type: "string",
          oneOf: [{ const: "a", title: "A", not: { const: "a" } }],
        },
      },
    })).toBeNull();

    expect(elicitationForm({
      type: "object",
      properties: {
        choice: {
          type: "string",
          oneOf: [{ const: "a", title: "A", type: "number" }],
        },
      },
    })).toBeNull();

    const valid = elicitationForm({
      type: "object",
      properties: {
        choice: {
          type: "string",
          oneOf: [{ const: "a", title: "Short", maxLength: 1, pattern: "^[a-z]$" }],
        },
      },
      required: ["choice"],
    });
    expect(valid).not.toBeNull();
    expect(elicitationContent(valid!, "Short")).toEqual({ choice: "a" });
  });

  it("validates array items constraints and rejects unsupported items keywords", () => {
    expect(elicitationForm({
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string", enum: ["a", "abcd"], maxLength: 1 } },
      },
    })).toBeNull();

    expect(elicitationForm({
      type: "object",
      properties: {
        tags: { type: "array", items: { type: "string", enum: ["a"], format: "uuid" } },
      },
    })).toBeNull();

    expect(elicitationForm({
      type: "object",
      properties: {
        tags: {
          type: "array",
          items: {
            maxLength: 1,
            anyOf: [{ const: "a", title: "A" }, { const: "abcd", title: "Long" }],
          },
        },
      },
    })).toBeNull();

    expect(elicitationForm({
      type: "object",
      properties: {
        tags: {
          type: "array",
          items: { type: "string", enum: ["a", "b"] },
          contains: { const: "a" },
        },
      },
    })).toBeNull();

    expect(elicitationForm({
      type: "object",
      properties: {
        tags: {
          type: "array",
          items: { type: "string", enum: ["a", "b"] },
          prefixItems: [{ const: "a" }],
        },
      },
    })).toBeNull();

    expect(elicitationForm({
      type: "object",
      properties: {
        tags: {
          type: "array",
          items: { type: "string", enum: ["a", "b"] },
          uniqueItems: "yes",
        },
      },
    })).toBeNull();

    const valid = elicitationForm({
      type: "object",
      properties: {
        tags: {
          type: "array",
          uniqueItems: true,
          writeOnly: false,
          items: { type: "string", enum: ["a", "b"], maxLength: 1, pattern: "^[a-z]$" },
        },
      },
      required: ["tags"],
    });
    expect(valid).not.toBeNull();
    expect(elicitationContent(valid!, "a, b")).toEqual({ tags: ["a", "b"] });

    expect(elicitationForm({
      type: "object",
      properties: {
        tags: {
          type: "array",
          writeOnly: true,
          items: { type: "string", enum: ["a", "b"] },
        },
      },
    })).toBeNull();
  });

  it("supports submitting an empty selection for a required minItems: 0 array alongside another answered field", () => {
    const fields = elicitationForm({
      type: "object",
      properties: {
        repo: { type: "string" },
        tags: { type: "array", minItems: 0, items: { type: "string", enum: ["alpha", "beta"] } },
      },
      required: ["repo", "tags"],
    });
    expect(fields).not.toBeNull();
    expect(fields![0]!.ask.optional).toBeUndefined();
    expect(fields![1]!.ask.optional).toBe(true);

    const emptyTags = formatQuestionAnswers(fields!.map((f) => f.ask), [["owner/repo"], []]);
    expect(elicitationContent(fields!, emptyTags)).toEqual({ repo: "owner/repo", tags: [] });

    const pickedTags = formatQuestionAnswers(fields!.map((f) => f.ask), [["owner/repo"], ["beta"]]);
    expect(elicitationContent(fields!, pickedTags)).toEqual({ repo: "owner/repo", tags: ["beta"] });

    // Unrelated text with no matching field answers never accepts [].
    expect(elicitationContent(fields!, "unstructured garbage")).toBeNull();
    expect(elicitationContent(fields!, QUESTION_DISMISS_MESSAGE)).toBeNull();
  });

  it("rejects malformed non-array required and non-object root schemas", () => {
    for (const badRequired of ["name", null, 123, { name: true }, [123]]) {
      expect(elicitationForm({
        type: "object",
        properties: { name: { type: "string" } },
        required: badRequired,
      })).toBeNull();
    }
    expect(elicitationForm({
      type: "array",
      properties: { name: { type: "string" } },
    })).toBeNull();
  });

  it("caps oversized option lists and disambiguates large multi-select choice sets in linear time", () => {
    const oversized = Array.from({ length: MAX_ELICITATION_OPTIONS + 1 }, (_, index) => `opt-${index}`);
    expect(elicitationForm({
      type: "object",
      properties: { pick: { type: "string", enum: oversized } },
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: { pick: { type: "array", items: { type: "string", enum: oversized } } },
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: {
        pick: { type: "string", oneOf: oversized.map((value) => ({ const: value, title: value })) },
      },
    })).toBeNull();

    const maxValid = oversized.slice(0, MAX_ELICITATION_OPTIONS);
    expect(elicitationForm({
      type: "object",
      properties: { pick: { type: "array", items: { type: "string", enum: maxValid } } },
    })).not.toBeNull();

    const bulk = Array.from({ length: 32_000 }, (_, index) => ({
      label: `opt${String(index).padStart(4, "0")}`,
      value: String(index),
    }));
    const t0 = performance.now();
    const res = disambiguateMultiSelectChoices(bulk);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(res.options).toHaveLength(32_000);
    expect(res.choiceValues.get("opt0000")).toBe("0");
    expect(res.choiceValues.get("opt31999")).toBe("31999");

    const bulkColliding = [
      ...bulk.slice(0, 4_000),
      { label: "opt0000, opt0001", value: "combined" },
    ];
    const t1 = performance.now();
    const collided = disambiguateMultiSelectChoices(bulkColliding);
    expect(performance.now() - t1).toBeLessThan(200);
    expect(collided.options.at(-1)?.label).toBe('"opt0000, opt0001"');
    expect(collided.choiceValues.get('"opt0000, opt0001"')).toBe("combined");

    // Comma-heavy long labels stay linear in disambiguateMultiSelectChoices and are capped at schema parse time.
    const commaHeavy = Array.from({ length: 32 }, (_, index) => ({
      label: `${"a, ".repeat(4_000)}${index}`,
      value: String(index),
    }));
    const t2 = performance.now();
    const heavyRes = disambiguateMultiSelectChoices(commaHeavy);
    expect(performance.now() - t2).toBeLessThan(150);
    expect(heavyRes.options).toHaveLength(32);

    expect(elicitationForm({
      type: "object",
      properties: { pick: { type: "array", items: { type: "string", enum: commaHeavy.map((entry) => entry.label) } } },
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: { pick: { type: "string", enum: ["x".repeat(MAX_ELICITATION_OPTION_LENGTH + 1)] } },
    })).toBeNull();
    expect(elicitationForm({
      type: "object",
      properties: {
        pick: {
          type: "string",
          oneOf: [{ const: "ok", title: "x".repeat(MAX_ELICITATION_OPTION_LENGTH + 1) }],
        },
      },
    })).toBeNull();

    const perOption = 3_000;
    const countOverTotal = Math.floor(MAX_ELICITATION_TOTAL_OPTION_CHARS / perOption) + 1;
    const totalHeavy = Array.from({ length: countOverTotal }, (_, index) => `${String(index).padStart(4, "0")}${"x".repeat(perOption - 4)}`);
    expect(elicitationForm({
      type: "object",
      properties: { pick: { type: "array", items: { type: "string", enum: totalHeavy } } },
    })).toBeNull();
  });
});
