import { afterEach, describe, expect, it } from "vitest";
import { setLocale } from "./i18n";
import { groupDisplayBulletin, groupDisplayName } from "./group-name";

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

describe("groupDisplayBulletin", () => {
  const departmentEnglish =
    "Default team group for the Server department. Start a new thread for each project, request, or discussion.";

  it("localizes the default department group bulletin in Italian", () => {
    setLocale("it");
    expect(
      groupDisplayBulletin({
        bulletin: departmentEnglish,
        section: "Server",
        defaultKind: "department",
      }),
    ).toBe(
      "Chat di gruppo predefinita del reparto Server. Avvia una nuova conversazione per ogni progetto, richiesta o discussione.",
    );
  });

  it("keeps a customized bulletin untouched", () => {
    setLocale("it");
    const custom = "Our own launch instructions.";
    expect(groupDisplayBulletin({ bulletin: custom, section: "Server", defaultKind: "department" })).toBe(custom);
  });
});
