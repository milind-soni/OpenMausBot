import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadBundledSkills, selectBundledSkills } from "./skill-library.ts";

describe("job-applications skill guide", () => {
  const skills = loadBundledSkills(join(process.cwd(), "skills"));
  const guide = (skills.find((skill) => skill.manifest.id === "job-applications")?.instructions ?? "").replace(/\s+/g, " ");
  const ids = (text: string) => selectBundledSkills(text, [], skills).map((skill) => skill.manifest.id);

  it("mounts for a job search or an application, and stays out of other jobs", () => {
    for (const text of ["Help me with my job search", "write a cover letter for Ramp", "Apply to this role for me", "https://jobs.lever.co/palantir/6ed7", "https://jobs.ashbyhq.com/ramp",
      "https://job-boards.greenhouse.io/gitlab/jobs/1", "find me jobs in Berlin"]) {
      expect(ids(text), text).toContain("job-applications");
    }
    for (const text of ["the nightly backup job failed", "apply this patch", "good job", "write a job description for our new hire", "build a greenhouse in the garden"]) {
      expect(ids(text), text).not.toContain("job-applications");
    }
  });

  it("mounts for every request the guide suggests", () => {
    const doc = readFileSync(join(process.cwd(), "docs/job-hunting.md"), "utf8");
    const requests = [...doc.matchAll(/^> (.+)$/gm), ...doc.matchAll(/automation: \*([^*]+)\*/g)].map((match) => match[1]!);
    expect(requests).toHaveLength(3);
    for (const text of requests) expect(ids(text), text).toContain("job-applications");
  });

  it("asks before each submission, tells the truth, and leaves a CAPTCHA to the person", () => {
    expect(guide).toContain("A yes covers one application");
    expect(guide).toContain("In an automation nobody is there to say yes");
    expect(guide).toContain("Never invent experience");
    expect(guide).toMatch(/CAPTCHA.*hand it to the person.*Don't try to get around it/);
    expect(guide).toContain("Press Submit once");
  });
});
