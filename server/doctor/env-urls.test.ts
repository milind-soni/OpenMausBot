import { expect, it } from "vitest";

import { envUrlsCheck } from "./checks/env-urls.ts";

const env = (values: Record<string, string>) => (name: string) => values[name];

it("passes when no URL in the environment carries credentials", () => {
  expect(envUrlsCheck(env({})).check({} as never).status).toBe("ok");
  expect(envUrlsCheck(env({ HTTP_PROXY: "http://proxy.local:8080" })).check({} as never).status).toBe("ok");
});

it("names the variable whose credentials hold a broken escape, without repeating the value", () => {
  const finding = envUrlsCheck(env({ HTTP_PROXY: "http://user:pa%ss@proxy.local:8080" })).check({} as never);
  expect(finding.status).toBe("problem");
  expect(finding.summary).toContain("HTTP_PROXY");
  expect(finding.summary).not.toContain("pa%ss");
  expect(finding.instruction).toBeTruthy();
});

it("treats a percent written as an escape as fine", () => {
  expect(envUrlsCheck(env({ HTTP_PROXY: "http://user:pa%25ss@proxy.local:8080" })).check({} as never).status).toBe("ok");
});