import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "./i18n";
import { groupDisplayName } from "./group-name";

afterEach(() => {
  setLocale("en");
});

describe("groupDisplayName", () => {
  it("localizes the default Everyone team group and collision-adjusted defaults in non-English locales", () => {
    setLocale("pt-br");
    expect(groupDisplayName({ name: "Everyone", defaultKind: "team" })).toBe("Todos");
    expect(groupDisplayName({ name: "Everyone Group", defaultKind: "team" })).toBe("Todos");
    expect(groupDisplayName({ name: "Everyone 2", defaultKind: "team" })).toBe("Todos 2");
  });

  it("keeps a custom name when someone renamed the default team group", () => {
    setLocale("pt-br");
    expect(groupDisplayName({ name: "All Hands", defaultKind: "team" })).toBe("All Hands");
  });

  it("leaves department and regular group names untouched", () => {
    setLocale("pt-br");
    expect(groupDisplayName({ name: "Everyone", defaultKind: "department" })).toBe("Everyone");
    expect(groupDisplayName({ name: "Sales" })).toBe("Sales");
  });
});
