import { describe, expect, it } from "vitest";

import { readNotionPage, searchNotionPages, type NotionConnectorClient } from "./notion-api.ts";
import { normalizeNotionPageId } from "./notion-types.ts";

describe("notion plugin helpers", () => {
  it("normalizes UUIDs, compact hex IDs, and Notion URLs", () => {
    expect(normalizeNotionPageId("12345678-1234-1234-1234-1234567890ab")).toBe("12345678-1234-1234-1234-1234567890ab");
    expect(normalizeNotionPageId("123456781234123412341234567890AB")).toBe("12345678-1234-1234-1234-1234567890ab");
    expect(normalizeNotionPageId("https://www.notion.so/my-workspace/Family-Notes-123456781234123412341234567890ab?v=1")).toBe(
      "12345678-1234-1234-1234-1234567890ab",
    );
    expect(normalizeNotionPageId("https://example.com/123456781234123412341234567890ab")).toBeNull();
  });

  it("shrinks page_size on response_too_large and reads nested blocks", async () => {
    const pageSizes: number[] = [];
    const client: NotionConnectorClient = {
      accounts: async () => ({
        app: "notion",
        connected: true,
        accountId: "acc-1",
        accounts: [{ id: "acc-1", label: "Family", status: "ACTIVE" }],
      }),
      call: async (tool, args) => {
        if (tool === "NOTION_SEARCH_NOTION_PAGE") {
          const size = Number(args.page_size);
          pageSizes.push(size);
          if (size > 5) {
            throw Object.assign(new Error("Too large"), { data: { code: "response_too_large" } });
          }
          return {
            results: [
              {
                object: "page",
                id: "12345678-1234-1234-1234-1234567890ab",
                icon: { type: "emoji", emoji: "🏠" },
                properties: { Name: { type: "title", title: [{ plain_text: "Family Hub" }] } },
              },
            ],
            has_more: false,
          };
        }
        if (tool === "NOTION_FETCH_ROW") {
          return {
            id: "12345678-1234-1234-1234-1234567890ab",
            url: "https://www.notion.so/Family-Hub-123456781234123412341234567890ab",
            properties: { title: { type: "title", title: [{ plain_text: "Family Hub" }] } },
          };
        }
        if (tool === "NOTION_FETCH_BLOCK_CONTENTS") {
          if (args.block_id === "b1") {
            return {
              results: [{ id: "b1-1", type: "to_do", has_children: false, to_do: { checked: true, rich_text: [{ plain_text: "Milk" }] } }],
              has_more: false,
            };
          }
          return {
            results: [
              {
                id: "b0",
                type: "paragraph",
                has_children: false,
                paragraph: {
                  rich_text: [
                    { plain_text: "bad", href: "javascript:alert(1)" },
                    { plain_text: "ok", href: "https://notion.so" },
                  ],
                },
              },
              { id: "b1", type: "toggle", has_children: true, toggle: { rich_text: [{ plain_text: "List" }] } },
            ],
            has_more: false,
          };
        }
        throw new Error(`Unexpected tool ${tool}`);
      },
    };

    const pages = await searchNotionPages({ accountId: "acc-1" }, client);
    expect(pageSizes).toEqual([10, 5]);
    expect(pages).toEqual([{ id: "12345678-1234-1234-1234-1234567890ab", title: "Family Hub", icon: "🏠" }]);

    const page = await readNotionPage({ accountId: "acc-1", pageId: "12345678-1234-1234-1234-1234567890ab" }, client);
    expect(page.title).toBe("Family Hub");
    expect(page.blocks).toEqual([
      {
        id: "b0",
        type: "paragraph",
        richText: [{ text: "bad" }, { text: "ok", href: "https://notion.so/" }],
      },
      {
        id: "b1",
        type: "toggle",
        richText: [{ text: "List" }],
        children: [{ id: "b1-1", type: "to_do", checked: true, richText: [{ text: "Milk" }] }],
      },
    ]);
  });
});
