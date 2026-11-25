/**
 * Tables no tool reaches (`UNREACHABLE_TABLES`): refused for read and write,
 * under a "*" grant and when named, before any request to the instance. The
 * same tables are credential tables, and the dispatcher refuses a table whose
 * extension chain or view sources include one.
 */
import { afterEach, describe, expect, it } from "vitest";

import { CREDENTIAL_TABLE_PATTERNS, isCredentialTable } from "../src/credential-tables.js";
import {
  TablePolicyError,
  UNREACHABLE_TABLES,
  authorizeTableAccess,
  authorizeTableAccessPlan,
  createTableAccessPolicy,
  isUnreachableTable,
  tablePolicyDenialMessage,
  type TableAccessPolicyInput,
} from "../src/table-policy.js";
import { resolveToolTableAccess } from "../src/tool-table-access.js";
import { scopeTableBehind } from "../src/hidden-values.js";
import { preparePayload } from "../src/tools/platform-view-payload.js";
import { loadFieldTypesInPlan } from "../src/hidden-values.js";
import { fake, payloadOf, world } from "./fixtures/update-set-views.js";
import {
  OTHER_SYS_ID,
  SYS_ID,
  connectPolicyHarness,
  textOf,
  type PolicyHarness,
} from "./fixtures/policy-harness.js";

const TABLES = [
  "sys_user_session",
  "v_user_session",
  "sys_saved_user_session",
  "sys_user_token",
  "oauth_session_attribute",
] as const;

const ALL_TOOLS = [
  "sn_query",
  "sn_get",
  "sn_aggregate",
  "sn_schema",
  "sn_batch",
  "sn_create",
  "sn_update",
  "sn_delete",
  "sn_history",
  "sn_attach",
] as const;

function target(table: string, tools: readonly string[], related: readonly string[] = [table]) {
  return {
    table,
    kind: related.length > 1 ? ("view" as const) : ("canonical" as const),
    tools: [...tools],
    closureComplete: true as const,
    relatedTables: [...related],
  };
}

function denial(callback: () => unknown): TablePolicyError {
  try {
    callback();
  } catch (error) {
    if (error instanceof TablePolicyError) return error;
    throw error;
  }
  throw new Error("expected a table denial");
}

describe("the unreachable table list", () => {
  it("is exactly these five tables, frozen", () => {
    expect([...UNREACHABLE_TABLES]).toEqual([...TABLES]);
    expect(Object.isFrozen(UNREACHABLE_TABLES)).toBe(true);
    for (const table of TABLES) expect(isUnreachableTable(table)).toBe(true);
    for (const table of ["incident", "sys_user", "sys_user_session_x", "sys_user_grmember"]) {
      expect(isUnreachableTable(table), table).toBe(false);
    }
  });

  it("is also on the credential-table list, by exact name and nothing wider", () => {
    for (const table of TABLES) {
      expect(CREDENTIAL_TABLE_PATTERNS, table).toContain(table);
      expect(isCredentialTable(table), table).toBe(true);
      expect(isCredentialTable(` ${table.toUpperCase()} `), table).toBe(true);
    }
    // The entries are exact names, not prefixes.
    for (const table of TABLES) {
      expect(isCredentialTable(`${table}_extra`), table).toBe(false);
    }
    for (const table of ["sys_user", "sys_user_group", "incident", "sys_user_preference"]) {
      expect(isCredentialTable(table), table).toBe(false);
    }
  });
});

describe("authorizeTableAccess", () => {
  describe.each(TABLES)("%s", (table) => {
    it('is refused for read and write under "*"', () => {
      const policy = createTableAccessPolicy({ readTables: ["*"], writeTables: ["*"], targets: [] });
      for (const operation of ["read", "write"] as const) {
        const error = denial(() => authorizeTableAccess(policy, { operation, table }, "sn_query"));
        expect(error.detail).toMatchObject({ reason: "unsupported_table", operation, table, tool: "sn_query" });
      }
    });

    it("is refused when the profile names it, with a target that allows the tool", () => {
      const policy = createTableAccessPolicy({
        readTables: ["*", table],
        writeTables: [table],
        targets: [target(table, ["sn_query", "sn_update"])],
      });
      for (const operation of ["read", "write"] as const) {
        const tool = operation === "read" ? "sn_query" : "sn_update";
        expect(denial(() => authorizeTableAccess(policy, { operation, table }, tool)).detail?.reason).toBe(
          "unsupported_table"
        );
      }
    });

    it("is refused when named with no targets at all, and with no wildcard", () => {
      const policy = createTableAccessPolicy({ readTables: [table] , targets: [target(table, ["sn_get"])] });
      expect(denial(() => authorizeTableAccess(policy, { operation: "read", table }, "sn_get")).detail?.reason).toBe(
        "unsupported_table"
      );
      const wildcardNamed = createTableAccessPolicy({ readTables: ["*", table] });
      expect(
        denial(() => authorizeTableAccess(wildcardNamed, { operation: "read", table }, "sn_get")).detail?.reason
      ).toBe("unsupported_table");
    });

    it("is refused whatever the case or padding of the requested name", () => {
      const policy = createTableAccessPolicy({ readTables: ["*"], targets: [] });
      for (const spelled of [table.toUpperCase(), ` ${table} `]) {
        expect(
          denial(() => authorizeTableAccess(policy, { operation: "read", table: spelled }, "sn_query")).detail?.table
        ).toBe(table);
      }
    });

    it("is refused for every tool", () => {
      const policy = createTableAccessPolicy({ readTables: ["*"], writeTables: ["*"], targets: [] });
      for (const tool of ALL_TOOLS) {
        const operation = ["sn_create", "sn_update", "sn_delete"].includes(tool) ? "write" : "read";
        expect(denial(() => authorizeTableAccess(policy, { operation, table }, tool)).detail?.reason, tool).toBe(
          "unsupported_table"
        );
      }
    });

    it("has the fixed neutral text, which says no grant allows it and names no profile contents", () => {
      const policy = createTableAccessPolicy({
        readTables: ["*", "u_hidden_grant"],
        targets: [target("u_hidden_grant", ["sn_query"])],
      });
      const message = tablePolicyDenialMessage(
        denial(() => authorizeTableAccess(policy, { operation: "read", table }, "sn_query"))
      );
      expect(message).toBe(
        `Table access was denied by policy: sn_query does not support table "${table}", so no grant allows it.`
      );
    });
  });

  it("is refused when a target's related tables include one, for read and write", () => {
    const policy = createTableAccessPolicy({
      readTables: ["u_report_view", "incident", "sys_user_session"],
      writeTables: ["u_report_view", "sys_user_session"],
      targets: [
        target("u_report_view", ["sn_query", "sn_update"], ["u_report_view", "sys_user_session"]),
        target("incident", ["sn_query"]),
        target("sys_user_session", ["sn_query"]),
      ],
    });
    expect(denial(() => authorizeTableAccess(policy, { operation: "read", table: "u_report_view" }, "sn_query")).detail)
      .toMatchObject({ reason: "unsupported_table", table: "u_report_view" });
    expect(denial(() => authorizeTableAccess(policy, { operation: "write", table: "u_report_view" }, "sn_update")).detail)
      .toMatchObject({ reason: "unsupported_table", operation: "write" });
    // The refusal does not depend on whether the tool is one the target allows.
    expect(denial(() => authorizeTableAccess(policy, { operation: "read", table: "u_report_view" }, "sn_get")).detail?.reason)
      .toBe("unsupported_table");
    expect(authorizeTableAccess(policy, { operation: "read", table: "incident" }, "sn_query")).toBe("incident");
  });

  it("refuses the whole plan when one request is for one of them, before any other check", () => {
    const policy = createTableAccessPolicy({ readTables: ["*"], targets: [] });
    expect(() =>
      authorizeTableAccessPlan(
        policy,
        [
          { operation: "read", table: "incident" },
          { operation: "read", table: "sys_user_token" },
        ],
        "sn_batch"
      )
    ).toThrow(TablePolicyError);
  });

  it("leaves ordinary tables, named-only tables and wildcard grants as they were", () => {
    const policy = createTableAccessPolicy({ readTables: ["*", "sys_audit"], writeTables: ["*"], targets: [] });
    for (const table of ["incident", "sys_user", "sys_user_group", "syslog_transaction", "x_acme_widget", "sys_audit"]) {
      expect(authorizeTableAccess(policy, { operation: "read", table }, "sn_query"), table).toBe(table);
    }
    expect(authorizeTableAccess(policy, { operation: "write", table: "incident" }, "sn_update")).toBe("incident");
    const named = createTableAccessPolicy({ readTables: ["sys_audit"], targets: [target("sys_audit", ["sn_query"])] });
    expect(authorizeTableAccess(named, { operation: "read", table: "sys_audit" }, "sn_query")).toBe("sys_audit");
    expect(denial(() => authorizeTableAccess(named, { operation: "read", table: "incident" }, "sn_query")).detail?.reason)
      .toBe("not_granted");
  });
});

describe("profile load", () => {
  it.each(TABLES)("still succeeds when a profile names %s, and refuses only its use", (table) => {
    const input: TableAccessPolicyInput = {
      readTables: [table],
      writeTables: [table],
      targets: [target(table, ["sn_query"])],
    };
    const policy = createTableAccessPolicy(input);
    expect(policy.readTables).toEqual([table]);
    expect(policy.writeTables).toEqual([table]);
    expect(() => authorizeTableAccess(policy, { operation: "read", table }, "sn_query")).toThrow(TablePolicyError);
  });

  it("loads a view target that lists one among its related tables", () => {
    const policy = createTableAccessPolicy({
      readTables: ["u_report_view", "sys_user_session"],
      targets: [
        target("u_report_view", ["sn_query"], ["u_report_view", "sys_user_session"]),
        target("sys_user_session", ["sn_query"]),
      ],
    });
    expect(policy.targets).toHaveLength(2);
  });
});

describe("tool resolution", () => {
  const wildcard = createTableAccessPolicy({ readTables: ["*"], writeTables: ["*"], targets: [] });
  const reads: readonly (readonly [string, Record<string, unknown>])[] = [
    ["sn_query", {}],
    ["sn_get", { sys_id: SYS_ID }],
    ["sn_aggregate", { type: "COUNT" }],
    ["sn_schema", {}],
    ["sn_attach", { action: "list", sys_id: SYS_ID }],
  ];

  it.each(TABLES)("plans no request for %s on any read tool", (table) => {
    for (const [tool, args] of reads) {
      const resolution = resolveToolTableAccess(tool, { table, ...args }, wildcard);
      expect(() => authorizeTableAccessPlan(wildcard, resolution.requests, tool), `${tool} ${table}`).toThrow(
        TablePolicyError
      );
    }
  });
});

describe("a payload that writes one of them", () => {
  it.each(TABLES)("is refused as a credential table: %s", async (table) => {
    const model = world();
    const { ops } = fake(model);
    const outcome = await preparePayload(
      payloadOf(table, { name: "x" }),
      [table],
      (written) => loadFieldTypesInPlan(ops, written),
      100_000,
      Number.POSITIVE_INFINITY
    );
    expect(outcome.status).toBe("refused");
  });
});

describe("scopeTableBehind", () => {
  const scope = {
    tables: new Map(),
    unresolved: "deny" as const,
    hierarchies: new Map([
      ["u_child", ["u_child", "sys_user_session"]],
      ["incident", ["incident", "task"]],
    ]),
    views: new Map([
      ["u_view", [{ prefix: "s", hierarchy: ["sys_user_token"] }]],
      ["u_clean_view", [{ prefix: "t", hierarchy: ["task"] }]],
    ]),
  };

  it("finds a chain or a view source with one of them, and only those", () => {
    expect(scopeTableBehind(scope, ["incident", "u_child"], isUnreachableTable)).toBe("u_child");
    expect(scopeTableBehind(scope, ["u_view"], isUnreachableTable)).toBe("u_view");
    expect(scopeTableBehind(scope, ["incident", "u_clean_view", "unknown"], isUnreachableTable)).toBeUndefined();
  });
});

describe("through the dispatcher", () => {
  const open: PolicyHarness[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((entry) => entry.close()));
  });
  async function connect(options: Parameters<typeof connectPolicyHarness>[0]) {
    const harness = await connectPolicyHarness(options);
    open.push(harness);
    return harness;
  }

  const WRITE_ARGS = { sys_id: SYS_ID, fields: { description: "x" } };
  const callsFor = (table: string): ReadonlyArray<readonly [string, Record<string, unknown>]> => [
    ["sn_query", { table }],
    ["sn_get", { table, sys_id: SYS_ID }],
    ["sn_aggregate", { table, type: "COUNT" }],
    ["sn_schema", { table }],
    [
      "sn_batch",
      {
        table,
        action: "update",
        structured_query: { filter: { type: "equality", field: "sys_id", operator: "eq", value: SYS_ID } },
        fields: { description: "x" },
        confirm: false,
      },
    ],
    ["sn_create", { table, fields: { description: "x" } }],
    ["sn_update", { table, ...WRITE_ARGS }],
    ["sn_delete", { table, sys_id: SYS_ID, confirm: false }],
    ["sn_history", { table, sys_id: SYS_ID }],
    ["sn_attach", { table, action: "list", sys_id: SYS_ID }],
    ["sn_attach", { table, action: "upload", sys_id: SYS_ID, file_name: "a.txt", content_base64: "YQ==" }],
    ["sn_attach", { table, action: "download", sys_id: SYS_ID, attachment_sys_id: OTHER_SYS_ID }],
  ];

  describe.each(TABLES)("%s", (table) => {
    it('is refused by every tool under "*", with no client built and no request made', async () => {
      const harness = await connect({ tableAccess: { readTables: ["*"], writeTables: ["*"], targets: [] } });
      for (const [tool, args] of callsFor(table)) {
        const result = await harness.call(tool, args);
        const label = `${tool} ${String(args.action ?? "")}`;
        expect(result.isError, label).toBe(true);
        // Whatever the tool, no table read or write was planned: the refusal
        // is the table policy's or the attachment download's.
        expect(textOf(result), label).toContain("denied by policy");
        expect(textOf(result), label).toContain(`"${table}"`);
        expect(textOf(result), label).toContain("no grant allows it");
        expect(harness.getClient, label).not.toHaveBeenCalled();
      }
      expect(harness.requests).toEqual([]);
      expect(harness.records.every((entry) => entry.outcome === "policy_rejected")).toBe(true);
    });

    it("is refused when the profile names it", async () => {
      const harness = await connect({
        tableAccess: {
          readTables: ["*", table],
          writeTables: ["*", table],
          targets: [target(table, ["sn_query", "sn_get", "sn_aggregate", "sn_schema", "sn_batch", "sn_update", "sn_create"])],
        },
      });
      for (const [tool, args] of callsFor(table)) {
        if (tool === "sn_attach" || tool === "sn_delete" || tool === "sn_history") continue;
        const result = await harness.call(tool, args);
        expect(result.isError, tool).toBe(true);
        expect(textOf(result), tool).toContain("no grant allows it");
      }
      expect(harness.requests).toEqual([]);
    });
  });

  it("keeps ordinary tables reachable", async () => {
    const harness = await connect({ tableAccess: { readTables: ["*"], writeTables: ["*"], targets: [] } });
    const result = await harness.call("sn_query", { table: "incident" });
    expect(result.isError).toBeUndefined();
    expect(harness.getClient).toHaveBeenCalled();
    const syslog = await harness.call("sn_query", { table: "syslog_transaction", fields: "url,response_time" });
    expect(syslog.isError).toBeUndefined();
    const write = await harness.call("sn_update", { table: "incident", sys_id: SYS_ID, fields: { short_description: "x" } });
    expect(write.isError).toBeUndefined();
  });

  describe("a table that extends one, or a view that joins one", () => {
    const lookup = {
      dictionary: [{ name: "sys_user", element: "user_password", internal_type: "password" }],
      parents: { u_child_of_session: ["sys_user_session"], u_child_of_token: ["u_mid", "sys_user_token"] },
      absent: ["u_session_view"],
      views: { u_session_view: [{ table: "sys_user_session", prefix: "s" }] },
    };
    const READS: ReadonlyArray<readonly [string, (table: string) => Record<string, unknown>]> = [
      ["sn_query", (table) => ({ table })],
      ["sn_get", (table) => ({ table, sys_id: SYS_ID })],
      ["sn_aggregate", (table) => ({ table, type: "COUNT" })],
    ];

    it.each(["u_child_of_session", "u_child_of_token", "u_session_view"])(
      "%s is refused once its chain or sources are resolved, before the table is read",
      async (table) => {
        const harness = await connect({
          tableAccess: { readTables: ["*"], targets: [] },
          fieldTypeLoader: "real",
          lookup,
        });
        for (const [tool, args] of READS) {
          const result = await harness.call(tool, args(table));
          expect(result.isError, `${tool} ${table}`).toBe(true);
          expect(textOf(result), `${tool} ${table}`).toContain(`does not support table "${table}", so no grant allows it`);
        }
        // Only metadata lookups were made; the table itself was never read.
        for (const request of harness.requests) {
          expect(request.path, request.path).toMatch(/\/(sys_dictionary|sys_db_object|sys_db_view_table)$/u);
        }
        expect(harness.records.every((entry) => entry.outcome === "policy_rejected")).toBe(true);
      }
    );

    it("does not refuse a table whose chain is clean", async () => {
      const harness = await connect({
        tableAccess: { readTables: ["*"], targets: [] },
        fieldTypeLoader: "real",
        lookup: { ...lookup, parents: { ...lookup.parents, u_clean_child: ["task"] } },
      });
      const result = await harness.call("sn_query", { table: "u_clean_child" });
      expect(result.isError).toBeUndefined();
    });
  });
});
