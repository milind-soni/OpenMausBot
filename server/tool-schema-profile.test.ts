import { describe, expect, it } from "vitest";

import { TOOL_LIST as BROWSER_TOOLS } from "./browser/tools.ts";
import { CLOUD_COMPUTER_TOOLS } from "./cloud-computer-tools.ts";
import { DATA_TOOLS } from "./data/tools.ts";
import bridgedAgents from "./drivers/agents-catalog-goldens/bridged.tools-list.json" with { type: "json" };
import fullAgents from "./drivers/agents-catalog-goldens/full.tools-list.json" with { type: "json" };
import { SHORT_DESCRIPTIONS } from "./drivers/agents-media-short-descriptions.ts";
import { VIDEO_TOOL_DEFINITIONS } from "./drivers/agents-video-tools.ts";
import { createPageSchema, wideSchema } from "./testing/oversized-tool-schema.ts";
import { fitToolListForBudget, fitToolSchema, itemsOf, schemaBytes, toolSchemaProfile, toolSchemaProfileFor, type ToolSchemaProfile } from "./tool-schema-profile.ts";

type Json = Record<string, unknown>;
const MOONSHOT = toolSchemaProfile("moonshot")!;
const isObject = (value: unknown): value is Json => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** What Moonshot's validator (walle, MFJS) rejects in a fitted schema: an untyped subschema, a `required` name with no
 * property, or a reference left behind. */
function mfjsProblems(schema: Json): string[] {
  const problems: string[] = [];
  const visit = (node: unknown, path: string, root = false) => {
    if (!isObject(node)) return;
    if (!root && !("type" in node) && !("anyOf" in node)) problems.push(`${path}: no type`);
    if ("$ref" in node || "$defs" in node) problems.push(`${path}: reference`);
    if (Array.isArray(node.required) && node.required.some((key) => !isObject(node.properties) || !Object.hasOwn(node.properties, key as string))) {
      problems.push(`${path}: required names an undeclared property`);
    }
    if (isObject(node.properties)) for (const [key, child] of Object.entries(node.properties)) visit(child, `${path}.${key}`);
    if (isObject(node.items)) visit(node.items, `${path}[]`);
    if (Array.isArray(node.anyOf)) node.anyOf.forEach((branch, index) => visit(branch, `${path}|${index}`));
  };
  visit(schema, "root", true);
  return problems;
}

/** Every property path with its declared type, through items and alternatives. */
function typedPaths(schema: unknown, path = "", out = new Map<string, string>()): Map<string, string> {
  if (!isObject(schema)) return out;
  if (path && "type" in schema) out.set(path, JSON.stringify(schema.type));
  if (isObject(schema.properties)) for (const [key, child] of Object.entries(schema.properties)) typedPaths(child, `${path}.${key}`, out);
  if (isObject(schema.items)) typedPaths(schema.items, `${path}[]`, out);
  if (Array.isArray(schema.anyOf)) schema.anyOf.forEach((branch) => typedPaths(branch, path, out));
  return out;
}

function inlined(schema: Json): Json {
  const defs = isObject(schema.$defs) ? schema.$defs : {};
  const resolve = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(resolve);
    if (!isObject(node)) return node;
    if (typeof node.$ref === "string") return resolve(defs[node.$ref.replace("#/$defs/", "")]);
    return Object.fromEntries(Object.entries(node).filter(([key]) => key !== "$defs").map(([key, value]) => [key, resolve(value)]));
  };
  return resolve(schema) as Json;
}

describe("fitting a tool schema to Moonshot's per-tool limit", () => {
  it("measures as Go's encoding/json does, so <, > and & count six bytes each", () => {
    expect(schemaBytes({ a: "x" })).toBe(9);
    expect(schemaBytes({ a: "<&>" })).toBe(9 + 2 + 15);
    expect(schemaBytes({ a: "é" })).toBe(10);
  });

  it("leaves a schema within the limit exactly as the server sent it", () => {
    const schema = { type: "object", properties: { query: { type: "string", description: "What to find." } }, required: ["query"] };
    const fit = fitToolSchema(schema, MOONSHOT);
    expect(fit).toEqual({ outcome: "kept", schema, bytes: schemaBytes(schema) });
    expect(fit.outcome === "kept" && fit.schema).toBe(schema);
  });

  it("measures a schema with its refs inlined, as Kimi Code sends it", () => {
    const schema = createPageSchema();
    expect(schemaBytes(schema)).toBeLessThan(12_000);
    expect(schemaBytes(inlined(schema))).toBeGreaterThan(20_000);
    expect(fitToolSchema(schema, MOONSHOT).outcome).not.toBe("kept");
  });

  it("fits a realistic oversized schema under the limit and keeps its meaning", () => {
    const original = createPageSchema();
    const fit = fitToolSchema(original, MOONSHOT);
    if (fit.outcome === "kept" || fit.outcome === "dropped") throw new Error(`unexpected ${fit.outcome}`);
    expect(fit.outcome).toBe("loosened");
    expect(fit.bytes).toBeLessThanOrEqual(12_000);
    expect(schemaBytes(fit.schema)).toBe(fit.bytes);
    expect(mfjsProblems(fit.schema)).toEqual([]);
    expect(fit.schema.required).toEqual(["parent", "title"]);
    expect(Object.keys(fit.schema.properties as Json)).toEqual(["parent", "title", "icon", "children"]);
    const before = typedPaths(inlined(original));
    const after = typedPaths(fit.schema);
    expect(after.size).toBeGreaterThan(20);
    for (const [path, type] of after) expect([path, before.get(path)]).toEqual([path, type]);
    expect((fit.schema.properties as Json).parent).toMatchObject({ description: expect.stringContaining("Where the page goes") });
    expect(JSON.stringify(fit.schema)).not.toMatch(/"\$schema"|"title":"paragraph"/);
  });

  it("first only drops words: every field, type and constraint stays", () => {
    const schema = {
      type: "object",
      properties: Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`item_${index}`, {
        type: "object",
        description: `Item ${index}.`,
        properties: { amount: { type: "integer", minimum: 0, maximum: 500, description: "An amount in cents. ".repeat(40) }, unit: { type: "string", enum: ["usd", "eur"] } },
        required: ["amount"],
      }])),
      required: ["item_0"],
    };
    const fit = fitToolSchema(schema, MOONSHOT);
    expect(fit.outcome).toBe("trimmed");
    if (fit.outcome !== "trimmed") return;
    const withoutNestedWords = structuredClone(schema) as Json;
    for (const item of Object.values(withoutNestedWords.properties as Json)) delete ((item as Json).properties as { amount: Json }).amount.description;
    expect(fit.schema).toEqual(withoutNestedWords);
  });

  it("keeps only the top-level fields when nothing less fits, and leaves out a tool even those overflow", () => {
    const wide = fitToolSchema(wideSchema(110), MOONSHOT);
    expect(wide.outcome).toBe("minimal");
    if (wide.outcome !== "minimal") return;
    expect(wide.bytes).toBeLessThanOrEqual(12_000);
    expect(Object.keys(wide.schema.properties as Json)).toHaveLength(110);
    expect(wide.schema).toMatchObject({ type: "object", required: ["field_000"], additionalProperties: true });
    expect((wide.schema.properties as Json).field_007).toEqual({ type: "object", additionalProperties: true, description: "Settings group 7." });
    expect(mfjsProblems(wide.schema)).toEqual([]);

    const fit = fitToolSchema(wideSchema(400), MOONSHOT);
    expect(fit.outcome).toBe("dropped");
    expect(fit.bytes).toBeGreaterThan(12_000);
  });

  it("brings a schema deeper than the depth limit back within it", () => {
    let deep: Json = { type: "string" };
    for (let level = 0; level < 40; level += 1) deep = { type: "object", properties: { next: deep } };
    const fit = fitToolSchema(deep, MOONSHOT);
    expect(fit.outcome).toBe("loosened");
    let depth = 0;
    for (let node = fit.outcome === "loosened" ? fit.schema : {}; isObject(node.properties); node = (node.properties as Json).next as Json) depth += 1;
    expect(depth).toBeLessThanOrEqual(30);
  });

  it("keeps a cyclic reference it cannot inline, measured beside its definition", () => {
    const tree = { type: "object", $defs: { node: { type: "object", properties: { name: { type: "string" }, children: { type: "array", items: { $ref: "#/$defs/node" } } } } },
      properties: { root: { $ref: "#/$defs/node" } } };
    expect(fitToolSchema(tree, MOONSHOT).outcome).toBe("kept");
  });
});

describe("which turns carry a schema profile", () => {
  it("is Kimi Code's engine, Moonshot's own endpoint, or a Moonshot model on OpenRouter", () => {
    expect(toolSchemaProfileFor({ engine: "kimiAgent" })).toBe(MOONSHOT);
    expect(toolSchemaProfileFor({ url: "https://api.moonshot.ai/v1" })).toBe(MOONSHOT);
    expect(toolSchemaProfileFor({ url: "https://api.moonshot.cn/v1", model: "kimi-k2.6" })).toBe(MOONSHOT);
    expect(toolSchemaProfileFor({ url: "https://openrouter.ai/api/v1", model: "moonshotai/kimi-k2.6" })).toBe(MOONSHOT);
  });

  it("is no other engine or endpoint, so their tool lists are unchanged", () => {
    for (const engine of ["claudeAgent", "codex", "grokBuild", "opencodeGo", "qwenAgent", "hermesAgent"]) {
      expect(toolSchemaProfileFor({ engine, model: "kimi-k2.6" })).toBeUndefined();
    }
    expect(toolSchemaProfileFor({ url: "https://api.groq.com/openai/v1", model: "moonshotai/kimi-k2-instruct-0905" })).toBeUndefined();
    expect(toolSchemaProfileFor({ url: "https://openrouter.ai/api/v1", model: "openai/gpt-5" })).toBeUndefined();
    expect(toolSchemaProfileFor({ url: "https://moonshot.ai.example.com/v1" })).toBeUndefined();
    expect(toolSchemaProfileFor({ url: "not a url" })).toBeUndefined();
    expect(toolSchemaProfile("__proto__")).toBeUndefined();
  });
});

describe("fitting a tool list to Gemini's list budget", () => {
  const GEMINI = toolSchemaProfile("gemini")!;
  const bytes = (list: unknown) => Buffer.byteLength(JSON.stringify(list));
  const names = (list: Array<{ name: string }>) => list.map((tool) => tool.name);

  it("the Antigravity and Gemini CLI engines carry the profile", () => {
    expect(toolSchemaProfileFor({ engine: "antigravityAgent" })).toBe(GEMINI);
    expect(toolSchemaProfileFor({ engine: "geminiAgent" })).toBe(GEMINI);
    expect(toolSchemaProfileFor({ engine: "claudeAgent" })).toBeUndefined();
  });

  it("a list under the budget goes out untouched", () => {
    const tools = [{ name: "small", inputSchema: { type: "object", properties: { id: { type: "string" } } } }];
    expect(fitToolListForBudget(tools, GEMINI)).toEqual(tools);
    expect(fitToolListForBudget(tools, undefined)).toEqual(tools);
    expect(fitToolListForBudget(tools, { ...GEMINI, maxListBytes: undefined })).toEqual(tools);
  });

  it("the full agents list fits with every tool's name kept", () => {
    const tools = fullAgents.tools as Array<{ name: string; description: string; inputSchema: Json }>;
    expect(bytes(tools)).toBeGreaterThan(GEMINI.maxListBytes!);
    const fitted = fitToolListForBudget(tools, GEMINI);
    expect(bytes(fitted)).toBeLessThanOrEqual(GEMINI.maxListBytes!);
    expect(names(fitted)).toEqual(names(tools));
  });

  it("leaves out a minimal schema's top-level additionalProperties: true only as the last step, one tool at a time, never a nested one", () => {
    const schema = () => ({ type: "object", additionalProperties: false, properties: {
      text: { type: "string", description: "w ".repeat(200) },
      nested: { type: "object", properties: { deep: { type: "string", description: "d ".repeat(100) } } },
    }, required: ["text"] }) as Json;
    const tools = [{ name: "one", description: "x".repeat(300), inputSchema: schema() }, { name: "two", description: "y".repeat(300), inputSchema: schema() }];
    const top = (list: Array<{ inputSchema?: unknown }>) => list.map((tool) => (tool.inputSchema as Json).additionalProperties);
    const nested = (list: Array<{ inputSchema?: unknown }>) => list.map((tool) => ((tool.inputSchema as { properties: Json }).properties.nested as Json).additionalProperties);

    // Over any budget: every top-level one is left out; the nested placeholders keep theirs.
    const smallest = fitToolListForBudget(tools, { ...GEMINI, maxListBytes: 1 });
    expect(top(smallest)).toEqual([undefined, undefined]);
    expect(nested(smallest)).toEqual([true, true]);
    expect((smallest[0]!.inputSchema as Json).required).toEqual(["text"]);
    // Room for the minimal schemas as they are: each keeps its top-level additionalProperties: true.
    const minimal = bytes(smallest) + 2 * Buffer.byteLength(',"additionalProperties":true');
    const fits = fitToolListForBudget(tools, { ...GEMINI, maxListBytes: minimal });
    expect(top(fits)).toEqual([true, true]);
    expect(bytes(fits)).toBe(minimal);
    // A byte short: the first tool's goes, and the list fits.
    const short = fitToolListForBudget(tools, { ...GEMINI, maxListBytes: minimal - 1 });
    expect(top(short)).toEqual([undefined, true]);
    expect(bytes(short)).toBeLessThanOrEqual(minimal - 1);
    // A list under the budget goes out byte for byte as it came, false included.
    const roomy = fitToolListForBudget(tools, { ...GEMINI, maxListBytes: bytes(tools) });
    expect(JSON.stringify(roomy)).toBe(JSON.stringify(tools));
    expect(top(roomy)).toEqual([false, false]);
  });

  it("shortens only a media tool's own description, and only when every schema at its smallest is still over", () => {
    const video = VIDEO_TOOL_DEFINITIONS[0]!;
    const other = { name: "other", description: "x".repeat(400), inputSchema: { type: "object", properties: { id: { type: "string" } } } as Json };
    const smallest = fitToolListForBudget([other, video], { ...GEMINI, maxListBytes: 1 });
    expect(smallest.map((tool) => tool.description)).toEqual([other.description, SHORT_DESCRIPTIONS.get("generate_video")!.short]);
    // Room for every full description once the schemas are at their smallest (each still with its top-level
    // additionalProperties, which the smallest list also left out): nothing is shortened.
    const roomy = bytes(smallest) - SHORT_DESCRIPTIONS.get("generate_video")!.short.length + video.description.length + 2 * Buffer.byteLength(',"additionalProperties":true');
    expect(fitToolListForBudget([other, video], { ...GEMINI, maxListBytes: roomy }).map((tool) => tool.description)).toEqual([other.description, video.description]);
    // Just short of that, the video tool takes its short form and the list fits; the other tool keeps its words.
    const fitted = fitToolListForBudget([other, video], { ...GEMINI, maxListBytes: roomy - 1 });
    expect(bytes(fitted)).toBeLessThanOrEqual(roomy - 1);
    expect(fitted.map((tool) => tool.description)).toEqual([other.description, SHORT_DESCRIPTIONS.get("generate_video")!.short]);
    // Another server's tool by the same name, or a list with no media tool, keeps its words even over the budget.
    const lookalike = { ...video, description: "Another server's own generate_video." };
    expect(fitToolListForBudget([other, lookalike], { ...GEMINI, maxListBytes: 1 }).map((tool) => tool.description)).toEqual([other.description, lookalike.description]);
    expect(bytes(fitToolListForBudget([other], { ...GEMINI, maxListBytes: 100 }))).toBeGreaterThan(100);
  });

  it("the log line names the tools whose schemas were trimmed", () => {
    const tools = [
      { name: "wide", inputSchema: wideSchema(200) as Json },
      { name: "page", inputSchema: createPageSchema() as Json },
    ];
    const logged: string[] = [];
    fitToolListForBudget(tools, { ...GEMINI, maxListBytes: bytes(tools) / 2 }, (line) => logged.push(line));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("; trimmed schemas: ");
    for (const tool of tools) expect(logged[0]).toContain(tool.name);
    const untouched = [{ name: "small", inputSchema: { type: "object", properties: { id: { type: "string" } } } }];
    const quiet: string[] = [];
    fitToolListForBudget(untouched, { ...GEMINI, maxListBytes: undefined }, (line) => quiet.push(line));
    expect(quiet).toHaveLength(0);
  });

  it("each tool keeps its required fields and the trimming loses the deep words first", () => {
    const required = ["id"];
    const tools = [
      { name: "wide", required: [], inputSchema: wideSchema(200) as Json },
      { name: "page", required, inputSchema: createPageSchema() as Json },
    ];
    const fitted = fitToolListForBudget(tools, { ...GEMINI, maxListBytes: bytes(tools) / 2 });
    expect(bytes(fitted)).toBeLessThanOrEqual(bytes(tools) / 2);
    const page = fitted.find((tool) => tool.name === "page")!;
    expect(page.required).toEqual(required);
    expect(Object.keys((page.inputSchema as Json).properties ?? {})).toEqual(Object.keys((tools[1].inputSchema as Json).properties ?? {}));
    expect(bytes(fitted)).toBeLessThan(bytes(tools));
  });
});

describe("fitting one tool schema to Gemini's per-tool limit", () => {
  const GEMINI = toolSchemaProfile("gemini")!;
  const keys = () => ({ type: "array", items: { type: "integer" }, allOf: Array.from({ length: 200 }, () => ({ maxItems: 16 })) });

  it("gives every array without items a string item type in a schema that already fits, and keeps declared items", () => {
    const schema = { type: "object", $defs: { tags: { type: "array" } }, properties: {
      attendees: { type: "array", description: "Email addresses" }, include: { type: ["array", "null"] },
      ids: { type: "array", items: { type: "integer" } }, tags: { $ref: "#/$defs/tags" },
      group: { type: "object", properties: { domains: { type: "array" } } },
    } };
    const original = structuredClone(schema);
    const fit = fitToolSchema(schema, GEMINI);
    expect(fit.outcome).toBe("kept");
    if (fit.outcome !== "kept") return;
    // Local refs are inlined for Gemini first, so the referenced array gets its items in place.
    expect(fit.schema).toEqual({ type: "object", properties: {
      attendees: { type: "array", description: "Email addresses", items: { type: "string" } },
      include: { type: ["array", "null"], items: { type: "string" } },
      ids: { type: "array", items: { type: "integer" } }, tags: { type: "array", items: { type: "string" } },
      group: { type: "object", properties: { domains: { type: "array", items: { type: "string" } } } },
    } });
    expect(schema).toEqual(original);
  });

  it("returns a schema whose arrays all declare items as the same object", () => {
    const schema = { type: "object", properties: { ids: { type: "array", items: { type: "integer" } }, name: { type: "string" } } };
    const fit = fitToolSchema(schema, GEMINI);
    expect(fit.outcome).toBe("kept");
    if (fit.outcome === "kept") expect(fit.schema).toEqual(schema);
  });

  it("keeps an integer array's items when a nested field is collapsed", () => {
    const schema = { type: "object", properties: { group: { type: "object", properties: { keys: keys() } } } };
    expect(schemaBytes(schema)).toBeGreaterThan(GEMINI.maxSchemaBytes);
    const fit = fitToolSchema(schema, GEMINI);
    expect(fit.outcome).toBe("loosened");
    if (fit.outcome !== "loosened") return;
    expect(fit.bytes).toBeLessThanOrEqual(GEMINI.maxSchemaBytes);
    expect((fit.schema.properties as Json).group).toEqual({ type: "object", properties: { keys: { type: "array", items: { type: "integer" } } } });
  });

  it("keeps an integer array's items and its required name when only the top-level fields remain", () => {
    const schema = { type: "object", required: ["keys"], properties: { keys: keys() } };
    expect(schemaBytes(schema)).toBeGreaterThan(GEMINI.maxSchemaBytes);
    const fit = fitToolSchema(schema, GEMINI);
    expect(fit.outcome).toBe("minimal");
    if (fit.outcome !== "minimal") return;
    expect(fit.bytes).toBeLessThanOrEqual(GEMINI.maxSchemaBytes);
    expect(fit.schema).toEqual({
      type: "object", properties: { keys: { type: "array", items: { type: "integer" } } }, required: ["keys"], additionalProperties: true,
    });
  });

  it("keeps a known item type, and a string where an array has no single item schema", () => {
    const schema = {
      type: "object",
      $defs: { node: { type: "array", items: { $ref: "#/$defs/node" } } },
      properties: { group: { type: "object", properties: {
        keys: keys(),
        nullable: { type: ["array", "null"], items: { type: "integer", minimum: 0 } },
        nested: { type: "array", items: { type: "array", items: { type: "boolean", description: "drop me" } } },
        bare: { type: "array" },
        rows: { type: "array", items: { type: "object", description: "row", properties: { a: { type: "string" } } } },
        tuple: { type: "array", prefixItems: [{ type: "string" }, { type: "integer" }] },
        flag: { type: "array", items: true },
        tree: { $ref: "#/$defs/node" },
      } } },
    };
    expect(schemaBytes(schema)).toBeGreaterThan(GEMINI.maxSchemaBytes);
    const fit = fitToolSchema(schema, GEMINI);
    expect(fit.outcome).toBe("loosened");
    if (fit.outcome !== "loosened") return;
    expect(fit.bytes).toBeLessThanOrEqual(GEMINI.maxSchemaBytes);
    expect(fit.schema).toEqual({ type: "object", properties: { group: { type: "object", properties: {
      keys: { type: "array", items: { type: "integer" } },
      nullable: { type: ["array", "null"], items: { type: "integer" } },
      nested: { type: "array", items: { type: "array", items: { type: "boolean" } } },
      bare: { type: "array", items: { type: "string" } },
      rows: { type: "array", items: { type: "object" } },
      tuple: { type: "array", items: { type: "string" } },
      flag: { type: "array", items: { type: "string" } },
      tree: { type: "array", items: { type: "array", items: { type: "string" } } },
    } } } });
  });

  it("falls back to a string item when shared anyOf refs fan out past the visit budget", () => {
    const $defs: Json = { D7: { type: "integer" } };
    for (let level = 6; level >= 0; level -= 1) {
      $defs[`D${level}`] = { anyOf: Array.from({ length: 20 }, () => ({ $ref: `#/$defs/D${level + 1}` })) };
    }
    const schema: Json = { $defs, properties: { values: { type: "array", items: { $ref: "#/$defs/D0" } } } };
    const values = (schema.properties as Json).values as Json;
    const started = performance.now();
    expect(itemsOf(values, schema)).toEqual({ type: "string" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("names items when a top-level value has no schema to copy", () => {
    const schema = { type: "object", properties: { keys: keys(), note: null } };
    expect(schemaBytes(schema)).toBeGreaterThan(GEMINI.maxSchemaBytes);
    const fit = fitToolSchema(schema, GEMINI);
    expect(fit.outcome).toBe("minimal");
    if (fit.outcome !== "minimal") return;
    expect(fit.bytes).toBeLessThanOrEqual(GEMINI.maxSchemaBytes);
    expect(fit.schema).toEqual({
      type: "object", additionalProperties: true, properties: {
        keys: { type: "array", items: { type: "integer" } },
        note: { type: ["string", "number", "integer", "boolean", "object", "array", "null"], items: { type: "string" } },
      },
    });
  });
});

describe("OpenMausBot's own tools", () => {
  const catalogs: Array<[string, ReadonlyArray<{ name: string; inputSchema: unknown }>]> = [
    ["agents (full)", fullAgents.tools], ["agents (bridged)", bridgedAgents.tools], ["browser", BROWSER_TOOLS],
    ["data", DATA_TOOLS], ["cloud computer", CLOUD_COMPUTER_TOOLS],
  ];

  it.each(catalogs)("fit every profile as written: %s", (_name, tools) => {
    const profiles: ToolSchemaProfile[] = [MOONSHOT];
    for (const profile of profiles) {
      for (const tool of tools) expect([tool.name, fitToolSchema(tool.inputSchema as Json, profile).outcome]).toEqual([tool.name, "kept"]);
    }
  });
});

describe("cleaning a tool schema for Gemini's engines", () => {
  const GEMINI = toolSchemaProfile("gemini")!;

  it("strips an x-* extension so the engine keeps the tool", () => {
    const schema = {
      type: "object",
      properties: {
        deviceType: { type: "string", enum: ["MOBILE", "DESKTOP"], "x-google-enum-descriptions": ["A phone.", "A computer."] },
      },
    };
    const fit = fitToolSchema(schema, GEMINI);
    if (fit.outcome !== "kept") throw new Error(`expected kept, got ${fit.outcome}`);
    expect(JSON.stringify(fit.schema)).not.toContain("x-google");
    expect((fit.schema.properties as Json).deviceType).toEqual({ type: "string", enum: ["MOBILE", "DESKTOP"] });
  });

  it("leaves out an enum that holds anything but strings, at any depth, and keeps every string enum", () => {
    const schema = {
      type: "object",
      properties: {
        size: { type: "integer", enum: [256, 512] },
        options: { type: "object", properties: { strict: { type: "boolean", enum: [true] }, tone: { type: "string", enum: ["warm", "plain"] } } },
      },
    };
    const fit = fitToolSchema(schema, GEMINI);
    if (fit.outcome !== "kept") throw new Error(`expected kept, got ${fit.outcome}`);
    expect(fit.schema.properties).toEqual({
      size: { type: "integer" },
      options: { type: "object", properties: { strict: { type: "boolean" }, tone: { type: "string", enum: ["warm", "plain"] } } },
    });
    expect(schema.properties.size.enum).toEqual([256, 512]);
  });

  it("inlines a local $ref and drops the definitions so the engine keeps the tool", () => {
    const schema = {
      type: "object",
      $defs: { Target: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
      properties: { target: { $ref: "#/$defs/Target", description: "Where it goes." } },
    };
    const fit = fitToolSchema(schema, GEMINI);
    if (fit.outcome !== "kept") throw new Error(`expected kept, got ${fit.outcome}`);
    expect((fit.schema.properties as Json).target).toEqual({
      type: "object", properties: { id: { type: "string" } }, required: ["id"], description: "Where it goes.",
    });
    expect(fit.schema.$defs).toBeUndefined();
  });

  it("keeps a schema that only x-* extensions push over the limit whole instead of trimming it", () => {
    const long = Array.from({ length: 50 }, (_, index) => `Choice number ${index} spelled out at greater length`);
    const schema = {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["one", "two"], "x-google-enum-descriptions": ["First mode.", "Second mode."] },
        sizes: { type: "string", enum: Array.from({ length: 50 }, (_, index) => `size-${index}`), "x-google-enum-descriptions": long },
      },
    };
    expect(schemaBytes(schema)).toBeGreaterThan(GEMINI.maxSchemaBytes);
    const fit = fitToolSchema(schema, GEMINI);
    if (fit.outcome !== "kept") throw new Error(`expected kept, got ${fit.outcome}`);
    expect(fit.bytes).toBeLessThanOrEqual(GEMINI.maxSchemaBytes);
    expect(JSON.stringify(fit.schema)).not.toContain("x-google");
  });

  it("leaves a schema without those keywords as it was", () => {
    const schema = { type: "object", properties: { id: { type: "string", description: "The id." } }, required: ["id"] };
    expect(fitToolSchema(schema, GEMINI)).toEqual({ outcome: "kept", schema, bytes: schemaBytes(schema) });
  });
});
