/**
 * Test-worker coverage of a parent link or name the instance leaves out of a
 * `sys_db_object` row (a field-level rule omits the key) and of a parent whose
 * row the account cannot read (the link is there, every name past it is
 * empty). Each shape is checked through the three readers of the shared
 * helper: the row reader, the instance-wide loader (the dispatcher's) and the
 * plan-bounded loader. Each time the chain is incomplete, the table is
 * unresolved (its fields have no known type) and the cause is the one named:
 * `parent_unreadable` where the parent could not be read, `malformed` where
 * the row itself is inconsistent or not text.
 * Synthetic data only.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/client.js", async (original) => ({
  ...(await original<typeof import("../src/client.js")>()),
  pauseUnlessServiceNowRequestCancelled: async () => {},
}));

import type { ServiceNowOperations } from "../src/client.js";
import {
  classifyField,
  fieldTypesProblemText,
  fieldTypesRefusal,
  hiddenTypedFields,
  loadFieldTypes,
  loadFieldTypesInPlan,
  tableChainFields,
  tableChainFromRow,
  type FieldTypesTableProblem,
} from "../src/hidden-values.js";
import { createCachedServiceNowOperations } from "../src/metadata-cache.js";
import { fakeTableSysId, fieldTypeAnswer, sysDbObjectRow, type FieldTypeFixture } from "./fixtures/field-types.js";

type Row = Record<string, unknown>;
type Gap = "parent_unreadable" | "malformed";

const LINK = fakeTableSysId("u_parent");
const FIELDS_12 = tableChainFields(12).join(",");

/** A row of u_child as the 12-level read sees it, with `parents` above it. */
const row12 = (parents: string[], hidden: string[] = []): Row => ({ ...sysDbObjectRow("u_child", parents, FIELDS_12, hidden) });
/** The plan loader's one-hop row: name, the stored reference, the parent's name. */
const row1 = (parents: string[], hidden: string[] = []): Row => ({ ...sysDbObjectRow("u_child", parents, "name,super_class,super_class.name", hidden) });

interface Shape {
  readonly label: string;
  /** Rewrites u_child's row, as read with `fields` (12 levels or one hop). */
  readonly apply: (row: Row, hops: 1 | 12) => Row;
  /** Parents of u_child in the fixture. */
  readonly parents: string[];
  readonly hidden?: string[];
  readonly gap: Gap;
  /** The tables the chain reaches before it stops, in the 12-level read. */
  readonly reaches: string[];
}

const without = (row: Row, ...keys: string[]): Row => {
  const copy = { ...row };
  for (const key of keys) delete copy[key];
  return copy;
};

const SHAPES: Shape[] = [
  { label: "the link left out (name present)", parents: ["u_parent"], gap: "parent_unreadable", reaches: ["u_child"], apply: (row) => without(row, "super_class") },
  { label: "the link and the name both left out", parents: ["u_parent"], gap: "parent_unreadable", reaches: ["u_child"], apply: (row) => without(row, "super_class", "super_class.name") },
  { label: "a non-empty link with its name left out", parents: ["u_parent"], gap: "parent_unreadable", reaches: ["u_child"], apply: (row) => without(row, "super_class.name") },
  {
    label: "an empty link with its name left out",
    parents: ["u_parent"],
    gap: "malformed",
    reaches: ["u_child"],
    apply: (row) => ({ ...without(row, "super_class.name"), super_class: "" }),
  },
  {
    label: "a link that is there but is not text (a number)",
    parents: ["u_parent"],
    gap: "malformed",
    reaches: ["u_child"],
    apply: (row) => ({ ...row, super_class: 7 }),
  },
  {
    label: "a link that is there but is null",
    parents: ["u_parent"],
    gap: "malformed",
    reaches: ["u_child"],
    apply: (row) => ({ ...row, super_class: null }),
  },
  {
    label: "a link that is an object with no text value",
    parents: ["u_parent"],
    gap: "malformed",
    reaches: ["u_child"],
    apply: (row) => ({ ...row, super_class: { display_value: "x" } }),
  },
  {
    label: "a name that is there but is not text",
    parents: ["u_parent"],
    gap: "malformed",
    reaches: ["u_child"],
    apply: (row) => ({ ...row, "super_class.name": { value: 3 } }),
  },
  {
    label: "the row of a parent the account cannot read (link set, every name past it empty)",
    parents: ["u_hidden"],
    hidden: ["u_hidden"],
    gap: "parent_unreadable",
    reaches: ["u_child"],
    apply: (row) => row,
  },
  {
    label: "a hidden parent two levels up: the chain stops at the last one that could be read",
    parents: ["u_parent", "u_hidden"],
    hidden: ["u_hidden"],
    gap: "parent_unreadable",
    reaches: ["u_child", "u_parent"],
    apply: (row) => row,
  },
];

/** The dispatcher's reads (instance-wide loader), the sys_db_object row of u_child rewritten. */
function dispatcherOps(shape: Shape): ServiceNowOperations {
  const fixture: FieldTypeFixture = {
    dictionary: [{ name: "u_parent", element: "u_secret", internal_type: "password2" }],
    parents: { u_child: shape.parents },
    absent: [],
    views: {},
    ...(shape.hidden === undefined ? {} : { hiddenRows: shape.hidden }),
  };
  const answer = (path: string, params: Record<string, string> = {}) => {
    const typed = fieldTypeAnswer(path, params, fixture) ?? { data: { result: [] }, status: 200, headers: new Headers() };
    if (path.endsWith("/sys_db_object")) {
      const rows = (typed.data as { result: Row[] }).result.map((candidate) => (candidate.name === "u_child" ? shape.apply({ ...candidate }, 12) : candidate));
      return { ...typed, data: { result: rows } };
    }
    return typed;
  };
  return {
    getWithMeta: async (path: string, params?: Record<string, string>) => answer(path, params),
    get: async (path: string, params?: Record<string, string>) => answer(path, params).data,
    post: async () => null,
    patch: async () => null,
    delete: async () => ({ status: 204 }),
    postBinary: async () => null,
    getRaw: async () => {
      throw new Error("unused");
    },
  } as unknown as ServiceNowOperations;
}

/** The plan loader's reads: one hop of the stored reference and its name per request. */
function planOps(shape: Shape): ServiceNowOperations {
  const tables: Record<string, string | null> = { sys_db_object: null, u_child: shape.parents[0] ?? null };
  for (const [index, parent] of shape.parents.entries()) tables[parent] = shape.parents[index + 1] ?? null;
  const answer = (path: string, params: Record<string, string> = {}) => {
    if (path.endsWith("/sys_dictionary")) {
      return { data: { result: [{ name: "u_parent", element: "u_secret", internal_type: "password2" }] }, status: 200, headers: new Headers() };
    }
    const names = /^nameIN([^^]*)/u.exec(params.sysparm_query ?? "")![1]!.split(",");
    const result = names
      .filter((name) => name in tables && !(shape.hidden ?? []).includes(name))
      .map((name) => {
        const chain: string[] = [];
        for (let parent = tables[name]; parent !== null && parent !== undefined; parent = tables[parent]) chain.push(parent);
        const row = row1(chain, shape.hidden);
        row.name = name;
        return name === "u_child" ? shape.apply(row, 1) : row;
      });
    return { data: { result }, status: 200, headers: new Headers() };
  };
  return {
    getWithMeta: async (path: string, params?: Record<string, string>) => answer(path, params),
    get: async (path: string, params?: Record<string, string>) => answer(path, params).data,
  } as unknown as ServiceNowOperations;
}

describe("every shape of a parent the instance did not show, through the three readers", () => {
  for (const shape of SHAPES) {
    describe(shape.label, () => {
      it("the row reader: incomplete, the gap named, the chain cut where it could not be read", () => {
        const chain = tableChainFromRow(shape.apply(row12(shape.parents, shape.hidden), 12), "u_child", 12);
        expect(chain.complete).toBe(false);
        expect(chain.gap).toBe(shape.gap);
        expect(chain.tables).toEqual(shape.reaches);
      });

      it("the instance-wide loader (the dispatcher's): unresolved, with the gap, and no value shown", async () => {
        const types = await loadFieldTypes(dispatcherOps(shape), ["u_child"]);
        expect(types.state).toBe("available");
        expect(types.tables.has("u_child")).toBe(false);
        expect(hiddenTypedFields(types, "u_child")).toBeUndefined();
        expect(classifyField(types, "u_child", "u_secret")).toBe("unknown_type");
        expect(classifyField(types, "u_child", "u_name")).toBe("unknown_type");
        const problem = types.problems?.get("u_child") as FieldTypesTableProblem;
        expect(problem).toMatchObject({ kind: "chain", gap: shape.gap });
        expect(fieldTypesRefusal(types, ["u_child"]).message).toContain(
          fieldTypesProblemText({ surface: "dispatcher", optIn: true, table: "u_child", problem })
        );
      });

      it("the plan loader: incomplete, the same gap, the table unresolved", async () => {
        const loaded = await loadFieldTypesInPlan(planOps(shape), ["u_child"]);
        expect(loaded.chains.get("u_child")).toEqual({ tables: shape.reaches, complete: false, gap: shape.gap });
        expect(hiddenTypedFields(loaded.types, "u_child")).toBeUndefined();
        expect(classifyField(loaded.types, "u_child", "u_secret")).toBe("unknown_type");
      });
    });
  }
});

describe("the memo is as it was for every shape: the gap is kept with its cause, and no read is repeated", () => {
  for (const shape of SHAPES) {
    it(`${shape.label}: the second call reads nothing and says the same`, async () => {
      const inner = dispatcherOps(shape);
      let chainReads = 0;
      const counting = {
        ...inner,
        getWithMeta: async (path: string, params?: Record<string, string>) => {
          if (path.endsWith("/sys_db_object")) chainReads += 1;
          return (inner as unknown as { getWithMeta: (p: string, q?: Record<string, string>) => Promise<unknown> }).getWithMeta(path, params);
        },
      } as unknown as ServiceNowOperations;
      const cached = createCachedServiceNowOperations(counting as never, `left-out-${Math.random()}`, { ttlMs: 60_000, smallReadBytes: 0 });
      const first = await loadFieldTypes(cached, ["u_child"]);
      const second = await loadFieldTypes(cached, ["u_child"]);
      expect(chainReads).toBe(1);
      for (const types of [first, second]) {
        expect(types.tables.has("u_child")).toBe(false);
        expect(types.problems?.get("u_child")).toMatchObject({ kind: "chain", gap: shape.gap });
      }
    });
  }
});

describe("the wording of the two causes, on every surface that names a chain gap", () => {
  const input = (gap: Gap, surface: "dispatcher" | "history" | "payload") =>
    fieldTypesProblemText({ surface, optIn: true, table: "u_child", problem: { kind: "chain", at: "u_child", gap } } as never);

  it("says a parent could not be read for parent_unreadable, and a row that does not name a valid parent for malformed", () => {
    for (const surface of ["dispatcher", "history", "payload"] as const) {
      expect(input("parent_unreadable", surface), surface).toContain("could not be read (the instance did not return its name to the integration user)");
      expect(input("malformed", surface), surface).toContain("does not name a valid parent");
      expect(input("parent_unreadable", surface), surface).not.toContain("does not name a valid parent");
    }
  });

  it("offers the grant for the unreadable parent, and the opt-out alone for the malformed row", () => {
    const grant = "Grant the integration user read access to sys_db_object, or set";
    expect(input("parent_unreadable", "dispatcher")).toContain(grant);
    expect(input("malformed", "dispatcher")).not.toContain(grant);
    expect(input("malformed", "dispatcher")).toContain('Set "fieldTypes": { "dictionary": "not_required" }');
  });
});

describe("the last hop of the 12-level read", () => {
  // Eleven parents: u_child + 11 = 12 tables, so the reference after the 12th is the last field read.
  const parents = Array.from({ length: 11 }, (_, index) => `u_level_${index + 1}`);
  const lastLink = `${"super_class.".repeat(11)}super_class`;

  it("is complete when the last reference is empty, and names a parent that could not be read when it was left out", () => {
    const full = row12(parents);
    expect(full[lastLink]).toBe("");
    expect(tableChainFromRow(full, "u_child", 12)).toMatchObject({ complete: true });
    const left = without(full, lastLink);
    expect(tableChainFromRow(left, "u_child", 12)).toMatchObject({ complete: false, gap: "parent_unreadable", tables: ["u_child", ...parents] });
  });

  it("is a chain longer than the read when the last reference is set, and malformed when it is not text", () => {
    expect(tableChainFromRow({ ...row12(parents), [lastLink]: LINK }, "u_child", 12)).toMatchObject({ complete: false, gap: "too_long" });
    for (const value of [12, null, { value: 3 }]) {
      expect(tableChainFromRow({ ...row12(parents), [lastLink]: value }, "u_child", 12), JSON.stringify(value)).toMatchObject({ complete: false, gap: "malformed" });
    }
  });

  it("reads the same through the instance-wide loader, and keeps the table unresolved", async () => {
    const fixture: FieldTypeFixture = { dictionary: [{ name: "u_level_1", element: "u_secret", internal_type: "password2" }], parents: { u_child: parents }, absent: [], views: {} };
    const ops = {
      getWithMeta: async (path: string, params: Record<string, string> = {}) => {
        const typed = fieldTypeAnswer(path, params, fixture)!;
        if (path.endsWith("/sys_db_object")) {
          const rows = (typed.data as { result: Row[] }).result.map((candidate) => (candidate.name === "u_child" ? without(candidate, lastLink) : candidate));
          return { ...typed, data: { result: rows } };
        }
        return typed;
      },
    } as unknown as ServiceNowOperations;
    const types = await loadFieldTypes(ops, ["u_child"]);
    expect(types.tables.has("u_child")).toBe(false);
    expect(types.problems?.get("u_child")).toEqual({ kind: "chain", at: "u_level_11", gap: "parent_unreadable" });
  });
});

describe("the row-level shape of a hidden parent, every deeper level empty", () => {
  it("is a parent that could not be read, however many levels the read asked for", () => {
    for (const levels of [2, 5, 12]) {
      const fields = tableChainFields(levels).join(",");
      const row = { ...sysDbObjectRow("u_child", ["u_hidden"], fields, ["u_hidden"]) };
      expect(row.super_class).not.toBe("");
      expect(row["super_class.name"]).toBe("");
      for (const key of Object.keys(row)) if (key.startsWith("super_class.") && key !== "super_class.name") expect(row[key], key).toBe("");
      expect(tableChainFromRow(row, "u_child", levels), String(levels)).toEqual({ tables: ["u_child"], complete: false, gap: "parent_unreadable" });
    }
  });
});
