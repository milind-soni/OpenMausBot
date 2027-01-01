import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { ConnectorStatus } from "@/lib/connector-status";
import { checkAccountRows, RoutineCheckAccountsField } from "./RoutineCheckAccounts";

const services: Record<string, ConnectorStatus> = {
  gmail: { connected: true, accounts: [{ id: "ca_a", alias: "Sales", status: "ACTIVE" }, { id: "ca_b", name: "ada@example.com", status: "ACTIVE" }, { id: "ca_c", alias: "Old", status: "EXPIRED" }] },
  googlecalendar: { connected: true, accounts: [{ id: "cal_a", status: "ACTIVE" }] },
  outlook: { connected: true, accounts: [{ id: "out_a", status: "ACTIVE" }, { id: "out_b", status: "ACTIVE" }] },
};

describe("choosing the account a routine's checks read", () => {
  it("offers a row only for an app the checks read where the bot may use more than one active account", () => {
    expect(checkAccountRows(["calendar", "mail", "runs"], services, undefined, {})).toEqual([
      { app: "gmail", label: "routines.accounts.mail", options: [{ id: "ca_a", label: "Sales" }, { id: "ca_b", label: "ada@example.com (ca_b)" }] },
      { app: "outlook", label: "routines.accounts.outlook", options: [{ id: "out_a", label: "out_a" }, { id: "out_b", label: "out_b" }] },
    ]);
    expect(checkAccountRows(["calendar", "runs"], services, undefined, {})).toEqual([]);
    // The bot's own account limit leaves one Gmail account: nothing to choose.
    expect(checkAccountRows(["mail"], services, { apps: { gmail: "read", outlook: "read" }, accounts: { gmail: ["ca_b"] } }, {}).map((row) => row.app)).toEqual(["outlook"]);
  });

  it("keeps a chosen account listed, marked, once it can no longer be read, so it can be set back to Automatic", () => {
    const rows = checkAccountRows(["calendar"], services, undefined, { googlecalendar: "cal_gone" });
    expect(rows).toEqual([{ app: "googlecalendar", label: "routines.accounts.calendar", options: [{ id: "cal_a", label: "cal_a" }, { id: "cal_gone", label: "cal_gone (not available)" }] }]);
    expect(checkAccountRows(["mail"], services, undefined, { gmail: "ca_c" })[0]!.options.at(-1)).toEqual({ id: "ca_c", label: "Old (not available)" });
  });

  it("tells two sign-ins of one address apart", () => {
    const gmail = { connected: true, accounts: ["ca_1", "ca_2"].map((id) => ({ id, name: "ada@example.com", status: "ACTIVE" })) };
    const both = [{ id: "ca_1", label: "ada@example.com (ca_1)" }, { id: "ca_2", label: "ada@example.com (ca_2)" }];
    expect(checkAccountRows(["mail"], { gmail }, undefined, {})[0]!.options).toEqual(both);
    gmail.accounts.push({ id: "ca_3", name: "ada@example.com", status: "EXPIRED" });
    expect(checkAccountRows(["mail"], { gmail }, undefined, { gmail: "ca_3" })[0]!.options).toEqual([...both, { id: "ca_3", label: "ada@example.com (ca_3) (not available)" }]);
  });

  it("shows nothing before the connected apps are known", () => {
    expect(renderToStaticMarkup(createElement(RoutineCheckAccountsField, { checks: ["mail"], scopes: undefined, value: {}, onChange: vi.fn() }))).toBe("");
  });
});
