/**
 * More coverage for the credential text columns and the write-named tables:
 * name variants (case, padding, prefixes, shards), database views and dot-walks
 * over the closed columns, what naming one table does and does not open, the
 * dry run of a bulk change, the limits of the extension-chain rule, and the
 * earlier unreachable-table and attachment rules staying in force.
 */
import { afterEach, describe, expect, it } from "vitest";

import { runWithFieldPolicyConfiguration, resolveReadableFields } from "../src/field-policy.js";
import { createEncodedQueryAccessPolicy } from "../src/encoded-query-policy.js";
import { createAtfExecutionPolicy } from "../src/atf-policy.js";
import { buildPolicyCard, renderPolicyCard } from "../src/policy-card.js";
import { createTableAccessPolicy, isWriteNamedOnlyTable, writeNamedOnlyTools } from "../src/table-policy.js";
import {
  SYS_ID,
  connectPolicyHarness,
  fullTextOf,
  textOf,
  type PolicyHarness,
  type PolicyHarnessOptions,
} from "./fixtures/policy-harness.js";

const MARKER = "COVERAGE-MARKER-71c2";
const WILD_WRITE = { readTables: ["*"], writeTables: ["*"], targets: [] };
const META = /\/(sys_dictionary|sys_db_object|sys_db_view_table)$/u;

const open: PolicyHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((entry) => entry.close()));
});
async function connect(options: PolicyHarnessOptions): Promise<PolicyHarness> {
  const harness = await connectPolicyHarness(options);
  open.push(harness);
  return harness;
}
const tableRequests = (harness: PolicyHarness) => harness.requests.filter((request) => !META.test(request.path));

// ── credential text columns ────────────────────────────────────────

describe("credential text columns: name variants through the dispatcher", () => {
  const HEADERS = "sys_rest_message_headers";
  const rows = [{ sys_id: SYS_ID, name: "n", value: MARKER }];

  async function refused(harness: PolicyHarness, tool: string, args: Record<string, unknown>) {
    const before = tableRequests(harness).length;
    const result = await harness.call(tool, args);
    const label = `${tool} ${JSON.stringify(args)}`;
    expect(result.isError, label).toBe(true);
    expect(harness.records.at(-1), label).toMatchObject({ outcome: "policy_rejected" });
    expect(tableRequests(harness).length, label).toBe(before);
    expect(fullTextOf(result), label).not.toContain(MARKER);
  }

  it.each(["VALUE", "Value", " value ", "\tvalue"])("a read of the field spelled %j is refused with no request", async (spelling) => {
    const harness = await connect({ tableAccess: WILD_WRITE, rows });
    await refused(harness, "sn_query", { table: HEADERS, fields: `sys_id,${spelling}` });
    await refused(harness, "sn_get", { table: HEADERS, sys_id: SYS_ID, fields: spelling });
    await refused(harness, "sn_aggregate", { table: HEADERS, type: "COUNT", group_by: spelling });
    await refused(harness, "sn_update", { table: HEADERS, sys_id: SYS_ID, fields: { [spelling]: "x" } });
    await refused(harness, "sn_create", { table: HEADERS, fields: { [spelling]: "x" } });
  });

  it.each(["SYS_REST_MESSAGE_HEADERS", "  Sys_Rest_Message_Headers  "])("the table spelled %j is the same table", async (spelling) => {
    const harness = await connect({ tableAccess: WILD_WRITE, rows });
    await refused(harness, "sn_query", { table: spelling, fields: "sys_id,value" });
    await refused(harness, "sn_update", { table: spelling, sys_id: SYS_ID, fields: { value: "x" } });
    const defaults = await harness.call("sn_query", { table: spelling, fields: "all" });
    expect(defaults.isError, fullTextOf(defaults)).toBeFalsy();
    expect(fullTextOf(defaults)).not.toContain(MARKER);
  });

  it("a filter on the field inside a nested group, or a set, null or range condition, is refused", async () => {
    const harness = await connect({ tableAccess: WILD_WRITE, rows });
    const nested = (condition: Record<string, unknown>) => ({
      filter: {
        type: "group",
        operator: "or",
        conditions: [
          { type: "equality", field: "name", operator: "eq", value: "x" },
          { type: "group", operator: "and", conditions: [condition] },
        ],
      },
    });
    for (const condition of [
      { type: "equality", field: "value", operator: "eq", value: "x" },
      { type: "text", field: "value", operator: "contains", value: "x" },
      { type: "null", field: "value", operator: "is_null" },
      { type: "set", field: "value", operator: "in", values: ["a", "b"] },
    ]) {
      await refused(harness, "sn_query", { table: HEADERS, fields: "sys_id", structured_query: nested(condition) });
      await refused(harness, "sn_batch", {
        table: HEADERS,
        action: "delete",
        confirm: true,
        structured_query: nested(condition),
      });
    }
  });

  it("a dot-walk through a reference into a listed table's closed column is refused with no request", async () => {
    const harness = await connect({ tableAccess: WILD_WRITE, rows });
    // sys_rest_message_fn_headers.rest_message_function -> sys_rest_message_fn.content
    const walk = await harness.call("sn_query", {
      table: "sys_rest_message_fn_headers",
      fields: "sys_id,rest_message_function.content",
    });
    expect(walk.isError, fullTextOf(walk)).toBe(true);
    expect(fullTextOf(walk)).not.toContain(MARKER);
    expect(tableRequests(harness)).toEqual([]);
  });

  it("sn_schema does not return a closed column as a readable field, and offers no value of it", async () => {
    const harness = await connect({
      tableAccess: WILD_WRITE,
      rows,
      respond: (request) =>
        /\/sys_dictionary$/u.test(request.path) && request.params?.sysparm_query?.includes(`name=${HEADERS}`)
          ? {
              result: [
                { element: "name", internal_type: "string", column_label: "Name", max_length: "40" },
                { element: "value", internal_type: "string", column_label: "Value", max_length: "4000" },
              ],
            }
          : undefined,
    });
    const result = await harness.call("sn_schema", { table: HEADERS });
    expect(fullTextOf(result)).not.toContain(MARKER);
    for (const request of tableRequests(harness).filter((entry) => entry.path.endsWith(`/${HEADERS}`))) {
      expect(request.params?.sysparm_fields ?? "", request.path).not.toMatch(/\bvalue\b/u);
    }
  });
});

describe("credential text columns: database views and extension chains", () => {
  const lookup = {
    dictionary: [{ name: "sys_user", element: "user_password", internal_type: "password" }],
    parents: {
      u_hdr_ext: ["sys_rest_message_headers", "sys_metadata"],
      u_hdr_ext_child: ["u_hdr_ext", "sys_rest_message_headers", "sys_metadata"],
    },
    absent: ["u_hdr_view", "u_ext_view", "u_two_view"],
    views: {
      u_hdr_view: [{ table: "sys_rest_message_headers", prefix: "h" }],
      u_ext_view: [{ table: "u_hdr_ext_child", prefix: "e" }],
      u_two_view: [
        { table: "incident", prefix: "i" },
        { table: "kafka_ssl_credentials", prefix: "k" },
      ],
    },
  };
  const rows = [{ sys_id: SYS_ID, h_name: "n", h_value: MARKER, e_value: MARKER, k_keystore: MARKER, i_number: "INC1" }];
  const withViews = (extra: Partial<PolicyHarnessOptions> = {}): PolicyHarnessOptions => ({
    tableAccess: { readTables: ["*"], writeTables: ["*"], targets: [] },
    fieldTypeLoader: "real",
    lookup,
    rows,
    ...extra,
  });

  it.each([
    ["u_hdr_view", "h_value"],
    ["u_ext_view", "e_value"],
    ["u_two_view", "k_keystore"],
    ["u_two_view", "k_sasl_jaas_config"],
    ["u_two_view", "k_additional_properties"],
    ["u_two_view", "k_truststore"],
  ])("view %s: the prefixed column %s is refused as a field, a filter and a group", async (view, column) => {
    const harness = await connect(withViews());
    for (const [tool, args] of [
      ["sn_query", { table: view, fields: `sys_id,${column}` }],
      ["sn_get", { table: view, sys_id: SYS_ID, fields: column }],
      ["sn_query", { table: view, fields: "sys_id", structured_query: { filter: { type: "text", field: column, operator: "contains", value: "x" } } }],
      ["sn_aggregate", { table: view, type: "COUNT", group_by: column }],
    ] as const) {
      const result = await harness.call(tool, args);
      expect(result.isError, `${tool} ${view}.${column}`).toBe(true);
      expect(fullTextOf(result)).not.toContain(MARKER);
    }
    expect(tableRequests(harness)).toEqual([]);
  });

  const VIEW_COLUMNS: Readonly<Record<string, readonly string[]>> = {
    u_hdr_view: ["sys_id", "h_name", "h_value"],
    u_ext_view: ["sys_id", "e_name", "e_value"],
    u_two_view: ["sys_id", "i_number", "k_name", "k_keystore", "k_truststore", "k_sasl_jaas_config", "k_additional_properties"],
  };
  const MARKED = /value|keystore|truststore|jaas|additional/u;

  it.each(Object.keys(VIEW_COLUMNS))("view %s: fields=all and detailed reads never carry the marker or ask for the column", async (view) => {
    const viewRow = Object.fromEntries((VIEW_COLUMNS[view] ?? []).map((column) => [column, column === "sys_id" ? SYS_ID : MARKED.test(column) ? MARKER : "open-value"]));
    const harness = await connect(
      withViews({
        rows: [viewRow],
        respond: (request) => {
          const query = request.params?.sysparm_query ?? "";
          if (request.path.endsWith("/sys_dictionary") && query.startsWith("nameIN")) {
            return { result: (VIEW_COLUMNS[view] ?? []).map((element) => ({ element, internal_type: "string" })) };
          }
          return /\/[0-9a-f]{32}$/u.test(request.path) ? { result: viewRow } : undefined;
        },
      })
    );
    for (const [tool, args] of [
      ["sn_query", { table: view, fields: "all" }],
      ["sn_query", { table: view, response_format: "detailed" }],
      ["sn_get", { table: view, sys_id: SYS_ID, fields: "all" }],
    ] as const) {
      const result = await harness.call(tool, args);
      expect(result.isError, `${tool} ${JSON.stringify(args)}: ${fullTextOf(result).slice(0, 200)}`).toBeFalsy();
      expect(fullTextOf(result), `${tool} ${JSON.stringify(args)}`).not.toContain(MARKER);
    }
    const asked = tableRequests(harness)
      .filter((request) => request.path.endsWith(`/${view}`) || request.path.includes(`/${view}/`))
      .map((request) => request.params?.sysparm_fields ?? "");
    expect(asked.length).toBeGreaterThan(0);
    for (const fields of asked) {
      expect(fields.split(","), fields).toContain(VIEW_COLUMNS[view]![1]);
      expect(fields, fields).not.toMatch(/\b(h_value|e_value|k_keystore|k_truststore|k_sasl_jaas_config|k_additional_properties)\b/u);
    }
  });

  it("a view's other columns stay readable", async () => {
    const harness = await connect(withViews());
    const result = await harness.call("sn_query", { table: "u_hdr_view", fields: "sys_id,h_name" });
    expect(result.isError, fullTextOf(result)).toBeFalsy();
  });

  it("only the view's own field entry opens its prefixed column", async () => {
    for (const fieldPolicy of [
      { sys_rest_message_headers: { readable: ["sys_id", "value"] } },
      { "*": { readable: "*" } },
    ]) {
      const harness = await connect(withViews({ fieldPolicy: { fieldPolicy } }));
      const result = await harness.call("sn_query", { table: "u_hdr_view", fields: "sys_id,h_value" });
      expect(result.isError, JSON.stringify(fieldPolicy)).toBe(true);
    }
    const opened = await connect(withViews({ fieldPolicy: { fieldPolicy: { u_hdr_view: { readable: ["sys_id", "h_value"] } } } }));
    const result = await opened.call("sn_query", { table: "u_hdr_view", fields: "sys_id,h_value" });
    expect(result.isError, fullTextOf(result)).toBeFalsy();
    expect(fullTextOf(result)).toContain(MARKER);
  });

  it("a descendant's grandchild writes are refused too, and its named entry on the parent does not open it", async () => {
    const harness = await connect(
      withViews({ fieldPolicy: { fieldPolicy: { u_hdr_ext: { readable: ["sys_id", "value"], writable: ["value"] } } } })
    );
    const read = await harness.call("sn_query", { table: "u_hdr_ext_child", fields: "sys_id,value" });
    expect(read.isError).toBe(true);
    const write = await harness.call("sn_update", { table: "u_hdr_ext_child", sys_id: SYS_ID, fields: { value: "x" } });
    expect(write.isError).toBe(true);
    expect(tableRequests(harness).filter((request) => request.operation !== "get" && request.operation !== "getWithMeta")).toEqual([]);
  });

  it("a name the table's own entry lists in upper case still opens only that table", () => {
    runWithFieldPolicyConfiguration({ fieldPolicy: { SYS_REST_MESSAGE_HEADERS: { readable: ["sys_id", "VALUE"] } } }, () => {
      expect(resolveReadableFields("sys_rest_message_headers", { fields: "value" })).toEqual(["value"]);
      expect(() => resolveReadableFields("sys_rest_message_fn", { fields: "value,content" })).toThrow();
    });
  });
});

describe("credential text columns: an all-fields read with the table's real column list", () => {
  /** Every column of each table, as its dictionary lists it (closed ones included). */
  const COLUMNS: Readonly<Record<string, readonly string[]>> = {
    kafka_ssl_credentials: ["sys_id", "name", "sasl_mechanism", "sasl_jaas_config", "additional_properties", "keystore", "truststore"],
    sys_rest_message_headers: ["sys_id", "name", "value"],
    sys_rest_message_fn_headers: ["sys_id", "name", "value"],
    sys_rest_message_fn_param_defs: ["sys_id", "name", "value"],
    sys_rest_message_fn_parameters: ["sys_id", "name", "value"],
    sys_rest_message_fn: ["sys_id", "function_name", "http_method", "rest_endpoint", "content"],
    sys_rest_message_fn_test: ["sys_id", "name", "http_method", "endpoint", "content", "response", "parameters"],
    u_hdr_ext: ["sys_id", "u_note"],
  };
  const CLOSED: Readonly<Record<string, readonly string[]>> = {
    kafka_ssl_credentials: ["sasl_jaas_config", "additional_properties", "keystore", "truststore"],
    sys_rest_message_headers: ["value"],
    sys_rest_message_fn_headers: ["value"],
    sys_rest_message_fn_param_defs: ["value"],
    sys_rest_message_fn_parameters: ["value"],
    sys_rest_message_fn: ["content"],
    sys_rest_message_fn_test: ["content", "response", "parameters"],
    u_hdr_ext: ["value"],
  };
  const lookup = {
    dictionary: [{ name: "sys_user", element: "user_password", internal_type: "password" }],
    parents: { u_hdr_ext: ["sys_rest_message_headers"] },
    absent: [],
    views: {},
  };
  // The dictionary read for the columns of a table and its parents.
  const dictionaryRows = (query: string) =>
    [...new Set(query.slice("nameIN".length).split("^")[0]!.split(","))].flatMap((table) =>
      (table === "u_hdr_ext" ? [...(COLUMNS.sys_rest_message_headers ?? []), "u_note"] : COLUMNS[table] ?? []).map((element) => ({
        element,
        internal_type: "string",
      }))
    );
  const rowFor = (table: string) =>
    Object.fromEntries(
      (COLUMNS[table] ?? []).map((column) => [
        column,
        column === "sys_id" ? SYS_ID : (CLOSED[table] ?? []).includes(column) ? MARKER : "open-value",
      ])
    );

  it.each(Object.keys(CLOSED))("%s: fields=all, detailed and a get ask for no closed column and return none", async (table) => {
    const harness = await connect({
      tableAccess: WILD_WRITE,
      fieldTypeLoader: "real",
      lookup,
      rows: [rowFor(table)],
      respond: (request) => {
        const query = request.params?.sysparm_query ?? "";
        if (request.path.endsWith("/sys_dictionary") && query.startsWith("nameIN")) return { result: dictionaryRows(query) };
        // A single record answers with the record itself.
        return /\/[0-9a-f]{32}$/u.test(request.path) ? { result: rowFor(table) } : undefined;
      },
    });
    for (const [tool, args] of [
      ["sn_query", { table, fields: "all" }],
      ["sn_query", { table, response_format: "detailed" }],
      ["sn_get", { table, sys_id: SYS_ID, fields: "all" }],
      ["sn_get", { table, sys_id: SYS_ID, response_format: "detailed" }],
    ] as const) {
      const result = await harness.call(tool, args);
      expect(result.isError, `${tool} ${JSON.stringify(args)}: ${fullTextOf(result).slice(0, 200)}`).toBeFalsy();
      expect(fullTextOf(result), `${tool} ${JSON.stringify(args)}`).not.toContain(MARKER);
    }
    // The projections really were built from the column list: an open column is asked for.
    const asked = tableRequests(harness)
      .filter((request) => request.path.endsWith(`/${table}`) || request.path.includes(`/${table}/`))
      .map((request) => request.params?.sysparm_fields ?? "");
    expect(asked.length).toBeGreaterThan(0);
    const open = (COLUMNS[table] ?? []).filter((column) => column !== "sys_id" && !(CLOSED[table] ?? []).includes(column));
    for (const fields of asked) {
      if (open[0] !== undefined) expect(fields.split(","), fields).toContain(open[0]);
      for (const column of CLOSED[table] ?? []) expect(fields.split(","), fields).not.toContain(column);
    }
  });
});

// ── write-named tables ─────────────────────────────────────────────

describe("write-named tables: name variants under \"*\"", () => {
  const write = {
    sn_create: (table: string) => ({ table, fields: { description: "x" } }),
    sn_update: (table: string) => ({ table, sys_id: SYS_ID, fields: { description: "x" } }),
    sn_delete: (table: string) => ({ table, sys_id: SYS_ID, confirm: true }),
    sn_batch: (table: string) => ({
      table,
      action: "update",
      confirm: true,
      fields: { description: "x" },
      structured_query: { filter: { type: "equality", field: "sys_id", operator: "eq", value: SYS_ID } },
    }),
    sn_attach: (table: string) => ({
      action: "upload",
      table,
      sys_id: SYS_ID,
      file_name: "a.txt",
      content_type: "text/plain",
      content_base64: "eA==",
    }),
  } as const;

  it.each([
    ["SYSAUTO_SCRIPT", "sysauto_script"],
    ["  SysAuto_Report  ", "sysauto_report"],
    ["Sys_Trigger", "sys_trigger"],
    ["ECC_QUEUE", "ecc_queue"],
    ["ECC_QUEUE0003", "ecc_queue0003"],
    ["\tecc_queue0012 ", "ecc_queue0012"],
    ["Sysauto", "sysauto"],
    ["SCHEDULED_DATA_IMPORT", "scheduled_data_import"],
    ["sysauto_x", "sysauto_x"],
    ["SYS_ATTACHMENT", "sys_attachment"],
  ])("%j is refused under \"*\" for every write tool, with no request", async (spelling, table) => {
    for (const [tool, args] of Object.entries(write)) {
      // sn_attach is the one tool a "*" grant still gives sys_attachment.
      if (tool === "sn_attach" && table === "sys_attachment") continue;
      const harness = await connect({ tableAccess: WILD_WRITE });
      const result = await harness.call(tool, args(spelling));
      expect(result.isError, `${tool} ${spelling}`).toBe(true);
      expect(textOf(result), `${tool} ${spelling}`).toContain(`a "*" grant does not cover "${table}"`);
      expect(harness.requests, `${tool} ${spelling}`).toEqual([]);
      expect(harness.getClient, `${tool} ${spelling}`).not.toHaveBeenCalled();
      expect(harness.records.at(-1)).toMatchObject({ tool, outcome: "policy_rejected", reason: "table_access_denied" });
    }
  });

  it("an upload to a record of an upper-case write-named table is refused", async () => {
    const harness = await connect({ tableAccess: WILD_WRITE });
    const result = await harness.call("sn_attach", write.sn_attach("ECC_QUEUE0003"));
    expect(result.isError).toBe(true);
    expect(harness.requests).toEqual([]);
  });

  it("a name in the grant matches in any spelling", async () => {
    const harness = await connect({ tableAccess: { readTables: ["*"], writeTables: ["*", "SYSAUTO_Script", " Ecc_Queue0003 "], targets: [] } });
    for (const table of ["sysauto_script", "SYSAUTO_SCRIPT", "ecc_queue0003"]) {
      const result = await harness.call("sn_update", write.sn_update(table));
      expect(harness.records.at(-1)?.outcome, `${table}: ${textOf(result)}`).not.toBe("policy_rejected");
    }
  });

  it.each(["ecc_queue12a", "ecc_queue_0003", "ecc_queue0003x", "ecc_queue_config", "sysauto2", "sysautox", "sys_auto_script", "x_sysauto_script"])(
    "%s is not covered by the rules, so a \"*\" write grant still reaches it",
    async (table) => {
      expect(isWriteNamedOnlyTable(table)).toBe(false);
      expect(writeNamedOnlyTools(table)).toBeUndefined();
      const harness = await connect({ tableAccess: WILD_WRITE });
      for (const [tool, args] of Object.entries(write)) {
        const result = await harness.call(tool, args(table));
        expect(harness.records.at(-1)?.outcome, `${tool} ${table}: ${textOf(result)}`).not.toBe("policy_rejected");
      }
    }
  );
});

describe("write-named tables: naming one opens only that one", () => {
  const update = (table: string) => ({ table, sys_id: SYS_ID, fields: { description: "x" } });

  it.each([
    ["sysauto_script", "sysauto_report"],
    ["sysauto_script", "sysauto"],
    ["sysauto", "sysauto_script"],
    ["sysauto", "scheduled_data_import"],
    ["ecc_queue", "ecc_queue0003"],
    ["ecc_queue0003", "ecc_queue"],
    ["ecc_queue0003", "ecc_queue0004"],
    ["sys_trigger", "sysauto_script"],
    ["sys_attachment", "sys_trigger"],
    ["scheduled_data_import", "scheduled_import_set"],
  ])("naming %s leaves %s refused", async (named, other) => {
    const harness = await connect({ tableAccess: { readTables: ["*"], writeTables: ["*", named], targets: [] } });
    const opened = await harness.call("sn_update", update(named));
    expect(harness.records.at(-1)?.outcome, textOf(opened)).not.toBe("policy_rejected");
    const before = harness.requests.length;
    const result = await harness.call("sn_update", update(other));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`a "*" grant does not cover "${other}"`);
    expect(harness.requests.length).toBe(before);
  });

  it("names the table in a tool-bound target the same way, and a target's tool list still binds", async () => {
    const target = {
      table: "sys_trigger",
      kind: "canonical" as const,
      tools: ["sn_update"],
      closureComplete: true,
      relatedTables: ["sys_trigger"],
    };
    const harness = await connect({
      tableAccess: { readTables: ["*"], writeTables: ["*", "sys_trigger"], targets: [target] },
    });
    const allowed = await harness.call("sn_update", update("sys_trigger"));
    expect(harness.records.at(-1)?.outcome, textOf(allowed)).not.toBe("policy_rejected");
    const bound = await harness.call("sn_create", { table: "sys_trigger", fields: { name: "x" } });
    expect(bound.isError).toBe(true);
    expect(textOf(bound)).toContain("sn_create");
  });
});

describe("write-named tables: the dry run of a bulk change", () => {
  const filter = { type: "equality", field: "sys_id", operator: "eq", value: SYS_ID } as const;

  it.each(["sysauto_script", "sys_trigger", "ecc_queue0003", "sys_attachment"])(
    "a dry run on %s only reads, and the confirmed run is refused at the plan",
    async (table) => {
      const harness = await connect({ tableAccess: WILD_WRITE });
      for (const action of ["update", "delete"] as const) {
        const dry = await harness.call("sn_batch", {
          table,
          action,
          ...(action === "update" ? { fields: { description: "x" } } : {}),
          structured_query: { filter },
        });
        expect(harness.records.at(-1)?.outcome, `${action} dry ${table}: ${textOf(dry)}`).not.toBe("policy_rejected");
      }
      expect(harness.requests.filter((request) => request.operation !== "get" && request.operation !== "getWithMeta")).toEqual([]);
      const before = harness.requests.length;
      const real = await harness.call("sn_batch", {
        table,
        action: "delete",
        confirm: true,
        structured_query: { filter },
      });
      expect(real.isError).toBe(true);
      expect(textOf(real)).toContain(`a "*" grant does not cover "${table}"`);
      expect(harness.requests.length).toBe(before);
    }
  );
});

describe("write-named tables: the extension-chain rule and its limits", () => {
  const lookup = {
    dictionary: [{ name: "sys_user", element: "user_password", internal_type: "password" }],
    parents: {
      x_acme_import: ["scheduled_data_import", "sysauto"],
      x_acme_import_child: ["x_acme_import", "scheduled_data_import", "sysauto"],
      x_acme_queue: ["ecc_queue"],
      x_acme_trigger: ["sys_trigger"],
      x_acme_file: ["sys_attachment"],
      x_acme_clean: ["task"],
    },
    absent: ["x_acme_job_view", "x_acme_clean_view"],
    views: {
      x_acme_job_view: [
        { table: "incident", prefix: "i" },
        { table: "x_acme_import", prefix: "j" },
      ],
      x_acme_clean_view: [{ table: "incident", prefix: "i" }],
    },
  };
  const withChain = (tableAccess: PolicyHarnessOptions["tableAccess"], extra: Partial<PolicyHarnessOptions> = {}): PolicyHarnessOptions => ({
    tableAccess,
    fieldTypeLoader: "real",
    lookup,
    ...extra,
  });
  const CHILDREN = ["x_acme_import", "x_acme_import_child", "x_acme_queue", "x_acme_trigger", "x_acme_file"] as const;
  const calls = {
    sn_create: (table: string) => ({ table, fields: { description: "x" } }),
    sn_update: (table: string) => ({ table, sys_id: SYS_ID, fields: { description: "x" } }),
    sn_batch: (table: string) => ({
      table,
      action: "update",
      confirm: true,
      fields: { description: "x" },
      structured_query: { filter: { type: "equality", field: "sys_id", operator: "eq", value: SYS_ID } },
    }),
  } as const;

  it.each(CHILDREN.flatMap((table) => (Object.keys(calls) as (keyof typeof calls)[]).map((tool) => [tool, table] as const)))(
    "%s on %s (a table that extends a write-named one) is refused under \"*\", before any write",
    async (tool, table) => {
      const harness = await connect(withChain(WILD_WRITE));
      const result = await harness.call(tool, calls[tool](table));
      expect(result.isError, `${tool} ${table}`).toBe(true);
      expect(textOf(result)).toContain(`a "*" grant does not cover "${table}"`);
      expect(harness.requests.filter((request) => request.operation !== "get" && request.operation !== "getWithMeta")).toEqual([]);
      expect(tableRequests(harness)).toEqual([]);
    }
  );

  it("naming the parent does not name the child, and naming the child does", async () => {
    for (const parent of ["scheduled_data_import", "sysauto"]) {
      const harness = await connect(withChain({ readTables: ["*"], writeTables: ["*", parent], targets: [] }));
      const result = await harness.call("sn_update", calls.sn_update("x_acme_import"));
      expect(result.isError, parent).toBe(true);
      expect(textOf(result)).toContain('a "*" grant does not cover "x_acme_import"');
    }
    const named = await connect(withChain({ readTables: ["*"], writeTables: ["*", "X_Acme_Import"], targets: [] }));
    const allowed = await named.call("sn_update", calls.sn_update("x_acme_import"));
    expect(named.records.at(-1)?.outcome, textOf(allowed)).not.toBe("policy_rejected");
    // Its own child is another table: it needs its own name.
    const child = await named.call("sn_update", calls.sn_update("x_acme_import_child"));
    expect(child.isError).toBe(true);
  });

  it("an upper-case or padded spelling of the child resolves to the same table", async () => {
    const harness = await connect(withChain(WILD_WRITE));
    const result = await harness.call("sn_update", calls.sn_update("  X_ACME_IMPORT "));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('a "*" grant does not cover "x_acme_import"');
    expect(tableRequests(harness)).toEqual([]);
  });

  it("a view that joins a scheduled-job class is refused for writes and reads of it are not", async () => {
    const harness = await connect(withChain(WILD_WRITE));
    const write = await harness.call("sn_update", calls.sn_update("x_acme_job_view"));
    expect(write.isError).toBe(true);
    expect(tableRequests(harness)).toEqual([]);
    const read = await harness.call("sn_query", { table: "x_acme_job_view", fields: "sys_id" });
    expect(read.isError, textOf(read)).toBeFalsy();
    const clean = await harness.call("sn_update", calls.sn_update("x_acme_clean_view"));
    expect(harness.records.at(-1)?.outcome, textOf(clean)).not.toBe("policy_rejected");
  });

  it("a table outside these chains, and every read of the children, are unchanged", async () => {
    const harness = await connect(withChain(WILD_WRITE));
    const clean = await harness.call("sn_update", calls.sn_update("x_acme_clean"));
    expect(clean.isError, textOf(clean)).toBeFalsy();
    for (const table of CHILDREN) {
      const read = await harness.call("sn_query", { table, fields: "sys_id" });
      expect(read.isError, `${table}: ${textOf(read)}`).toBeFalsy();
    }
  });

  it("the tools without a table chain keep only the name rules (documented limit): sn_delete and an upload to a custom child", async () => {
    const harness = await connect(withChain(WILD_WRITE));
    const deleted = await harness.call("sn_delete", { table: "x_acme_import", sys_id: SYS_ID, confirm: true });
    expect(harness.records.at(-1)?.outcome, textOf(deleted)).not.toBe("policy_rejected");
    // The name rules still apply to them.
    const named = await harness.call("sn_delete", { table: "sysauto_script", sys_id: SYS_ID, confirm: true });
    expect(named.isError).toBe(true);
    expect(textOf(named)).toContain('a "*" grant does not cover "sysauto_script"');
  });

  it("without field types the chain is unknown, so only the name rules apply (documented limit)", async () => {
    const harness = await connect({
      tableAccess: WILD_WRITE,
      fieldTypes: { dictionary: "not_required" },
      fieldTypeLoader: async () => {
        throw new Error("unavailable");
      },
    });
    const custom = await harness.call("sn_update", calls.sn_update("x_acme_import"));
    expect(harness.records.at(-1)?.outcome, textOf(custom)).not.toBe("policy_rejected");
    for (const table of ["sysauto_report", "sys_trigger", "ecc_queue0001", "sys_attachment"]) {
      const result = await harness.call("sn_update", calls.sn_update(table));
      expect(result.isError, table).toBe(true);
    }
  });
});

describe("write-named tables: earlier rules stay in force", () => {
  it.each(["sys_user_session", "v_user_session", "sys_user_token", "oauth_session_attribute"])(
    "%s stays unreachable for every tool, even named in the write grant",
    async (table) => {
      const harness = await connect({ tableAccess: { readTables: ["*", table], writeTables: ["*", table], targets: [] } });
      for (const [tool, args] of [
        ["sn_query", { table }],
        ["sn_get", { table, sys_id: SYS_ID }],
        ["sn_aggregate", { table, type: "COUNT" }],
        ["sn_create", { table, fields: { name: "x" } }],
        ["sn_update", { table, sys_id: SYS_ID, fields: { name: "x" } }],
        ["sn_delete", { table, sys_id: SYS_ID, confirm: true }],
      ] as const) {
        const result = await harness.call(tool, args);
        expect(result.isError, `${tool} ${table}`).toBe(true);
      }
      expect(harness.requests).toEqual([]);
    }
  );

  it("an attachment download for a credential table is refused whatever the grant", async () => {
    const harness = await connect({ tableAccess: { readTables: ["*", "sys_certificate"], writeTables: ["*"], targets: [] } });
    const result = await harness.call("sn_attach", { action: "download", table: "sys_certificate", sys_id: SYS_ID, attachment_sys_id: SYS_ID });
    expect(result.isError).toBe(true);
    expect(harness.requests).toEqual([]);
  });

  it("the session-name field stays refused on a table that is otherwise readable", async () => {
    const harness = await connect({ tableAccess: WILD_WRITE });
    const result = await harness.call("sn_query", { table: "sys_atf_agent", fields: "sys_id,session_id" });
    expect(result.isError).toBe(true);
    expect(tableRequests(harness)).toEqual([]);
  });
});

describe("the policy card and the grant texts", () => {
  const card = (writeTables: string[]) =>
    renderPolicyCard(
      buildPolicyCard({
        profile: "p",
        instance: "https://example.service-now.com",
        authType: "basic",
        tableAccess: createTableAccessPolicy({ readTables: ["*"], writeTables, targets: [] }),
        encodedQueryAccess: createEncodedQueryAccessPolicy(),
        atf: createAtfExecutionPolicy(undefined),
      })
    );

  it("lists the write-named tables for a \"*\" write grant, and each row only once", () => {
    const text = card(["*"]);
    for (const table of ["sys_attachment", "sys_trigger", "ecc_queue", "sysauto", "scheduled_data_import", "sys_cs_timer_event"]) {
      expect(text.split("\n").filter((line) => line.includes(`does not cover`) && line.includes(table)), table).toHaveLength(1);
    }
    expect(text.split("\n").filter((line) => line.includes("does not cover sys_atf_step"))).toHaveLength(1);
  });
});
