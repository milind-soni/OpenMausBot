import { describe, expect, it } from "vitest";

import { childNamed, childrenNamed, decodeXml, parseXml } from "./xml.ts";

describe("parseXml", () => {
  it("keeps local names under any prefix or default namespace, with attributes, entities and CDATA", () => {
    const root = parseXml(
      '<?xml version="1.0"?><!-- note --><D:multistatus xmlns:D="DAV:"><D:response><D:href>/a%20b/</D:href><C:comp xmlns:C="urn:ietf:params:xml:ns:caldav" name=\'VEVENT\'/><calendar-data xmlns="urn:ietf:params:xml:ns:caldav"><![CDATA[A <b> & c]]> &amp; &#x263A;</calendar-data></D:response></D:multistatus>',
    );
    const response = childNamed(childNamed(root, "multistatus"), "response");
    expect(childNamed(response, "href")?.text).toBe("/a%20b/");
    expect(childrenNamed(response, "comp").map((comp) => comp.attributes.name)).toEqual(["VEVENT"]);
    expect(childNamed(response, "calendar-data")?.text).toBe("A <b> & c & ☺");
  });

  it("throws on an element that is never closed or closed out of order", () => {
    expect(() => parseXml("<a><b></a>")).toThrow();
    expect(() => parseXml("<a><b/>")).toThrow();
  });

  it("leaves an entity a document type defines as it is", () => {
    const root = parseXml('<!DOCTYPE a [<!ENTITY x "boom">]><a>&x;</a>');
    expect(childNamed(root, "a")?.text).toContain("&x;");
    expect(decodeXml("&#x110000; &lt;")).toBe("&#x110000; <");
  });
});
