import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadBundledSkills, selectBundledSkills } from "./skill-library.ts";

describe("social-posts skill guide", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const guide = skills.find((skill) => skill.manifest.id === "social-posts")?.instructions ?? "";
  const ids = (text: string) => selectBundledSkills(text, [], skills).map((skill) => skill.manifest.id);

  it("mounts when a bot is asked for a social post, and stays out of other uses of the word post", () => {
    for (const text of ["Plan next week's posts for LinkedIn and X", "Draft three posts about our launch and add them to Postiz", "Write a LinkedIn post about hiring", "make me an Instagram carousel",
      "tweet this for me", "Plan next week's social posts from memory/social.md", "write a post about our launch", "a caption for an instagram reel", "write a post for x"]) {
      expect(ids(text), text).toContain("social-posts");
    }
    for (const text of ["post the invoice to accounting", "send a POST request to the API", "go to the post office", "write a blog post-mortem", "fix the box post", "the fence post is broken", "freely choose a reel of film", "write a post-mortem"]) {
      expect(ids(text), text).not.toContain("social-posts");
    }
  });

  it("offers a reusable template for Zyka reels without matching unrelated video work", () => {
    expect(ids("Set up Prompt Writer + Zyka.ai video generator + Facebook and Instagram auto posting")).toContain("social-posts");
    expect(ids("Create a Zyka reel")).toContain("social-posts");
    expect(ids("Compare video generators")).not.toContain("social-posts");
    expect(guide).toContain("zyka-reels.md");
    const recipe = readFileSync(join(process.cwd(), "skills/social-posts/zyka-reels.md"), "utf8");
    expect(recipe).toContain("ZYKA_API_KEY");
    expect(recipe).toMatch(/calculateVideoCredits\(request\)[\s\S]*credits <= 0 \|\| credits > maxCredits[\s\S]*createVideo\(request, \{ waitForCompletion: false \}\)/);
    expect(recipe).toMatch(/await saveId\(pending\.id\)[\s\S]*pollUntilComplete\(pending\.id, "video"\)[\s\S]*video\.outputUrl/);
    expect(recipe).toContain("videoId: pending.id");
    expect(recipe).toContain("client.getVideo(savedId)");
    expect(recipe).toContain("FACEBOOK_PUBLISH_PAGE_REEL");
    expect(recipe).toContain("INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH");
  });

  it("keeps the guide short, in plain words, and pointing at its template", () => {
    expect(guide.split("\n").length).toBeLessThanOrEqual(95);
    expect(guide).not.toMatch(/\b(engines?|servers?)\b/i);
    expect(guide).toContain("posts.html");
    expect(guide).toContain("show_html");
    expect(guide).toContain("integrationSchema");
  });
});
