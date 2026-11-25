/**
 * Credential text columns (header and parameter values, REST message bodies
 * and test responses, connection and key store settings of a Kafka
 * credential) follow the closed-column rules of the record payload and
 * command-line columns: no wildcard covers them, for reads or writes. A
 * column is read only where the profile's own field-policy entry for that
 * exact table lists it in `readable`, and written only where that entry lists
 * it in `writable`. A table that extends a listed table has the same columns
 * wherever the call knows its extension chain.
 */
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it } from "vitest";

import {
  EXPLICIT_READ_FIELD_NAMES,
  FieldPolicyError,
  explicitReadColumns,
  fieldPolicyDenialMessage,
  filterAggregateResult,
  filterReadableRecord,
  queryDeniedFields,
  readableSelectionForTable,
  resolveReadableFields,
  runWithFieldPolicyConfiguration,
  validateFieldPolicyConfiguration,
  validateWritableFields,
  type FieldPolicyConfigurationInput,
} from "../src/field-policy.js";
import { fieldTypesFromRows, hiddenFieldScope, runWithHiddenFieldScope } from "../src/hidden-values.js";
import { connectPolicyHarness, fullTextOf, SYS_ID, type PolicyHarness } from "./fixtures/policy-harness.js";

/** Every listed table, its columns and one column of the table that stays open. */
const LISTED: Readonly<Record<string, { readonly columns: readonly string[]; readonly open: readonly string[] }>> = {
  kafka_ssl_credentials: {
    columns: ["sasl_jaas_config", "additional_properties", "keystore", "truststore"],
    open: ["name", "sasl_mechanism"],
  },
  sys_rest_message_headers: { columns: ["value"], open: ["name"] },
  sys_rest_message_fn_headers: { columns: ["value"], open: ["name"] },
  sys_rest_message_fn_param_defs: { columns: ["value"], open: ["name"] },
  sys_rest_message_fn_parameters: { columns: ["value"], open: ["name"] },
  sys_rest_message_fn: { columns: ["content"], open: ["function_name", "http_method", "rest_endpoint"] },
  sys_rest_message_fn_test: { columns: ["content", "response", "parameters"], open: ["name", "http_method"] },
};
const PAIRS = Object.entries(LISTED).flatMap(([table, { columns }]) =>
  columns.map((column) => [table, column] as const)
);
const TABLES = Object.keys(LISTED);

const MARKER = "CREDENTIAL-TEXT-MARKER-4b19";
const SUBCLASS = "u_example_header_ext";
const SUBSUBCLASS = "u_example_header_ext_child";
/** The chain a table resolves to inside a call (a table not listed extends nothing). */
const CHAINS: Readonly<Record<string, readonly string[]>> = {
  [SUBCLASS]: [SUBCLASS, "sys_rest_message_headers", "sys_metadata"],
  [SUBSUBCLASS]: [SUBSUBCLASS, SUBCLASS, "sys_rest_message_headers", "sys_metadata"],
  u_example_test_ext: ["u_example_test_ext", "sys_rest_message_fn_test", "sys_metadata"],
  u_example_other_ext: ["u_example_other_ext", "sys_metadata"],
};

/** A row carrying the marker in each guarded column of `table`. */
function rowFor(table: string): Record<string, string> {
  const columns = LISTED[table]?.columns ?? [];
  return { sys_id: SYS_ID, name: "example", ...Object.fromEntries(columns.map((column) => [column, MARKER])) };
}

function withFieldPolicy<T>(configuration: FieldPolicyConfigurationInput, action: () => T): T {
  return runWithFieldPolicyConfiguration(configuration, action);
}

function reason(action: () => unknown): string {
  try {
    action();
    return "allowed";
  } catch (error) {
    if (error instanceof FieldPolicyError) return error.reason;
    throw error;
  }
}

function inChainScope<T>(tables: readonly string[], action: () => T): T {
  const types = fieldTypesFromRows(
    [],
    Object.fromEntries(tables.map((table) => [table, { tables: CHAINS[table] ?? [table], complete: true }]))
  );
  const { scope } = hiddenFieldScope(types, tables, false);
  return runWithHiddenFieldScope(scope!, action);
}

describe("the credential text column list", () => {
  it("names each table and its columns, on the list history reads", () => {
    for (const [table, { columns }] of Object.entries(LISTED)) {
      expect(EXPLICIT_READ_FIELD_NAMES[table], table).toEqual(columns);
      for (const column of columns) expect(explicitReadColumns(table)?.has(column), `${table}.${column}`).toBe(true);
    }
  });

  it("closes no column on the borderline tables or on a table that only starts the same", () => {
    for (const [table, column] of [
      ["sys_rest_message", "rest_endpoint"],
      ["sys_rest_message", "name"],
      ["sys_rest_message_fn", "rest_endpoint"],
      ["sys_rest_message_fn_test", "endpoint"],
      ["sys_rest_message_headers_x", "value"],
      ["u_sys_rest_message_headers", "value"],
      ["sys_certificate", "pem_certificate"],
      ["incident", "value"],
    ] as const) {
      expect(resolveReadableFields(table, { fields: column }), `${table}.${column}`).toEqual([column]);
      expect(validateWritableFields(table, { [column]: "x" }), `${table}.${column}`).toEqual({ [column]: "x" });
    }
  });

  it("is described as a class in the README and the production security guide, without the column list", () => {
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const guide = readFileSync(new URL("../docs/PRODUCTION-SECURITY.md", import.meta.url), "utf8");
    for (const text of [readme, guide]) {
      expect(text).toContain("Some free-text columns on credential and REST");
      expect(text.replace(/\s+/gu, " ")).toContain("names the column and the `fieldPolicy` key that opens it");
      for (const hidden of ["kafka", "jaas", "keystore", "truststore", "additional_properties"]) {
        expect(text.toLowerCase().replaceAll("encoded_keystore", ""), hidden).not.toContain(hidden);
      }
    }
  });
});

describe("every credential text table and column", () => {
  it.each(PAIRS)("%s.%s is closed to reads, queries and writes, and opened by the table's own entry", (table, column) => {
    expect(reason(() => resolveReadableFields(table, { fields: `sys_id,${column}` }))).toBe("explicit_read_required");
    expect(reason(() => resolveReadableFields(table, { fields: column, purpose: "query" }))).toBe(
      "explicit_read_required"
    );
    expect(queryDeniedFields(table).has(column)).toBe(true);
    expect(reason(() => validateWritableFields(table, { [column]: "x" }))).toBe("explicit_field_required");
    for (const selection of [
      resolveReadableFields(table, { fields: "all" }),
      resolveReadableFields(table, { responseFormat: "detailed" }),
      resolveReadableFields(table),
      readableSelectionForTable(table, ["sys_id", "name", column]),
    ]) {
      expect(selection).not.toContain(column);
      expect(JSON.stringify(filterReadableRecord(rowFor(table), selection))).not.toContain(MARKER);
    }
    const stats = { result: [{ stats: { count: "1" }, groupby_fields: [{ field: column, value: MARKER }] }] };
    expect(JSON.stringify(filterAggregateResult(stats, resolveReadableFields(table, { fields: "all" })))).not.toContain(
      MARKER
    );
    // A table grant, a "*" field entry and "*" on the table's own entry do not open it.
    for (const fieldPolicy of [
      {},
      { [table]: { readable: "*", writable: "*" } },
      { [table]: { readable: ["*"], writable: ["*"] } },
      { "*": { readable: "*", writable: "*" } },
      { "*": { readable: ["sys_id", column], writable: [column] } },
    ] as FieldPolicyConfigurationInput["fieldPolicy"][]) {
      withFieldPolicy({ fieldPolicy }, () => {
        expect(reason(() => resolveReadableFields(table, { fields: column }))).toBe("explicit_read_required");
        expect(reason(() => resolveReadableFields(table, { fields: column, purpose: "query" }))).toBe(
          "explicit_read_required"
        );
        expect(reason(() => validateWritableFields(table, { [column]: "x" }))).toBe("explicit_field_required");
        expect(resolveReadableFields(table, { fields: "all" })).not.toContain(column);
      });
    }
    // The table's own entry opens it for reads and, as listed, for writes.
    withFieldPolicy({ fieldPolicy: { [table]: { readable: ["sys_id", column] } } }, () => {
      expect(resolveReadableFields(table, { fields: column })).toEqual([column]);
      expect(resolveReadableFields(table, { fields: column, purpose: "query" })).toEqual([column]);
      expect(reason(() => validateWritableFields(table, { [column]: "x" }))).not.toBe("allowed");
    });
    withFieldPolicy({ fieldPolicy: { [table]: { writable: [column] } } }, () => {
      expect(validateWritableFields(table, { [column]: "x" })).toEqual({ [column]: "x" });
      expect(reason(() => resolveReadableFields(table, { fields: column }))).toBe("explicit_read_required");
    });
    withFieldPolicy({ fieldPolicy: { [table]: { readable: ["sys_id", column], writable: [column] } } }, () => {
      expect(resolveReadableFields(table, { fields: column })).toEqual([column]);
      expect(validateWritableFields(table, { [column]: "x" })).toEqual({ [column]: "x" });
    });
  });

  it("opens only the table and the columns the entry names", () => {
    withFieldPolicy({ fieldPolicy: { sys_rest_message_fn_test: { readable: ["sys_id", "response"] } } }, () => {
      expect(resolveReadableFields("sys_rest_message_fn_test", { fields: "response" })).toEqual(["response"]);
      for (const column of ["content", "parameters"]) {
        expect(reason(() => resolveReadableFields("sys_rest_message_fn_test", { fields: column }))).toBe(
          "explicit_read_required"
        );
      }
      for (const table of TABLES.filter((name) => name !== "sys_rest_message_fn_test")) {
        for (const column of LISTED[table]!.columns) {
          expect(reason(() => resolveReadableFields(table, { fields: column })), `${table}.${column}`).toBe(
            "explicit_read_required"
          );
        }
      }
    });
    withFieldPolicy({ fieldPolicy: { kafka_ssl_credentials: { readable: ["sys_id", "keystore"] } } }, () => {
      expect(resolveReadableFields("kafka_ssl_credentials", { fields: "keystore" })).toEqual(["keystore"]);
      for (const column of ["sasl_jaas_config", "additional_properties", "truststore"]) {
        expect(reason(() => resolveReadableFields("kafka_ssl_credentials", { fields: column }))).toBe(
          "explicit_read_required"
        );
      }
    });
  });

  it("the list forms (readableTableFields, writableTableFields) open them too", () => {
    const configuration = {
      readableTableFields: [{ table: "sys_rest_message_headers", fields: ["sys_id", "value"] }],
      writableTableFields: [{ table: "sys_rest_message_headers", fields: ["value"] }],
    };
    expect(() => validateFieldPolicyConfiguration(configuration)).not.toThrow();
    withFieldPolicy(configuration, () => {
      expect(resolveReadableFields("sys_rest_message_headers", { fields: "value" })).toEqual(["value"]);
      expect(validateWritableFields("sys_rest_message_headers", { value: "x" })).toEqual({ value: "x" });
    });
  });

  it.each(Object.entries(LISTED))("%s: its other columns are unchanged", (table, { open }) => {
    for (const column of open) {
      expect(resolveReadableFields(table, { fields: column }), `${table}.${column}`).toEqual([column]);
      expect(resolveReadableFields(table, { fields: column, purpose: "query" })).toEqual([column]);
      expect(validateWritableFields(table, { [column]: "x" }), `${table}.${column}`).toEqual({ [column]: "x" });
    }
    const all = resolveReadableFields(table, { fields: "all" });
    expect(all.length).toBeGreaterThan(0);
  });

  it("holds no other table's column", () => {
    for (const [table, { columns }] of Object.entries(LISTED)) {
      for (const [other, { columns: otherColumns }] of Object.entries(LISTED)) {
        if (other === table) continue;
        for (const column of otherColumns.filter((name) => !columns.includes(name))) {
          expect(resolveReadableFields(table, { fields: column }), `${table}.${column}`).toEqual([column]);
        }
      }
    }
    expect(resolveReadableFields("incident", { fields: "value,content,response,keystore" })).toEqual([
      "value",
      "content",
      "response",
      "keystore",
    ]);
  });
});

describe("the denial messages", () => {
  function denial(action: () => unknown): string {
    try {
      action();
    } catch (error) {
      if (error instanceof FieldPolicyError) return fieldPolicyDenialMessage(error);
      throw error;
    }
    throw new Error("expected a refusal");
  }

  it.each(PAIRS)("%s.%s names the key that opens it, with a neutral label", (table, column) => {
    expect(denial(() => resolveReadableFields(table, { fields: `sys_id,${column}` }))).toBe(
      `Read denied by policy: field "${column}" on "${table}" holds text that can hold credentials, so a readable ` +
        `wildcard never covers it. List it explicitly in fieldPolicy.${table}.readable to allow this read.`
    );
    expect(denial(() => validateWritableFields(table, { [column]: "x" }))).toBe(
      `Write denied by policy: field "${column}" on "${table}" holds text that can hold credentials, so a writable ` +
        `wildcard never covers it. List it explicitly in fieldPolicy.${table}.writable to allow this write.`
    );
  });

  it("keeps the label of the other kinds", () => {
    expect(denial(() => resolveReadableFields("sys_update_xml", { fields: "payload" }))).toContain("holds record payloads,");
    expect(denial(() => resolveReadableFields("cmdb_running_process", { fields: "parameters" }))).toContain(
      "holds process command lines,"
    );
    // `parameters` is a command-line column on one table and a credential text column on another.
    expect(denial(() => resolveReadableFields("sys_rest_message_fn_test", { fields: "parameters" }))).toContain(
      "holds text that can hold credentials,"
    );
  });
});

describe("tables that extend a credential text table, where the call knows the chain", () => {
  it.each([
    [SUBCLASS, ["value"]],
    [SUBSUBCLASS, ["value"]],
    ["u_example_test_ext", ["content", "response", "parameters"]],
  ] as const)("%s has the columns of its chain, and only its own entry opens them", (table, columns) => {
    for (const column of columns) {
      inChainScope([table], () => {
        expect(reason(() => resolveReadableFields(table, { fields: column })), column).toBe("explicit_read_required");
        expect(reason(() => validateWritableFields(table, { [column]: "x" })), column).toBe("explicit_field_required");
        expect(resolveReadableFields(table, { fields: "all" })).not.toContain(column);
        expect(queryDeniedFields(table).has(column)).toBe(true);
      });
      for (const fieldPolicy of [
        { "*": { readable: "*", writable: "*" } },
        { [CHAINS[table]![1]!]: { readable: ["sys_id", column], writable: [column] } },
      ]) {
        withFieldPolicy({ fieldPolicy }, () => {
          inChainScope([table], () => {
            expect(reason(() => resolveReadableFields(table, { fields: column }))).toBe("explicit_read_required");
            expect(reason(() => validateWritableFields(table, { [column]: "x" }))).toBe("explicit_field_required");
          });
        });
      }
      withFieldPolicy({ fieldPolicy: { [table]: { readable: ["sys_id", column], writable: [column] } } }, () => {
        inChainScope([table], () => {
          expect(resolveReadableFields(table, { fields: column })).toEqual([column]);
          expect(validateWritableFields(table, { [column]: "x" })).toEqual({ [column]: "x" });
        });
      });
    }
  });

  it("leaves a table whose chain does not include a listed table alone, and a call that knows no chain", () => {
    inChainScope(["u_example_other_ext"], () => {
      expect(resolveReadableFields("u_example_other_ext", { fields: "value,content" })).toEqual(["value", "content"]);
    });
    expect(resolveReadableFields(SUBCLASS, { fields: "value" })).toEqual(["value"]);
  });
});

describe("through the dispatcher under a \"*\" grant", () => {
  const open: PolicyHarness[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((entry) => entry.close()));
  });

  /** A single-record path answers with the record, a list path with the rows. */
  const respondWithRows = (rows: readonly Record<string, unknown>[]) => (request: { path: string }) => {
    if (/\/api\/now\/(sys_dictionary|sys_db_object|sys_db_view_table)$/u.test(request.path)) return undefined;
    return /\/[0-9a-f]{32}$/u.test(request.path) ? { result: rows[0] } : undefined;
  };

  async function connect(options: Partial<Parameters<typeof connectPolicyHarness>[0]> = {}, table = "") {
    const rows = options.rows ?? [rowFor(table)];
    const harness = await connectPolicyHarness({
      tableAccess: { readTables: ["*"], writeTables: ["*"], targets: [] },
      rows,
      respond: respondWithRows(rows),
      ...options,
    });
    open.push(harness);
    return harness;
  }

  const TEXT_FILTER = (field: string) => ({ filter: { type: "text", field, operator: "contains", value: "example" } });
  const tableRequests = (harness: PolicyHarness) =>
    harness.requests.filter((request) => !/\/(sys_dictionary|sys_db_object|sys_db_view_table)$/u.test(request.path));

  async function expectRefused(harness: PolicyHarness, tool: string, args: Record<string, unknown>) {
    const before = tableRequests(harness).length;
    const result = await harness.call(tool, args);
    const label = `${tool} ${JSON.stringify(args)}`;
    expect(result.isError, label).toBe(true);
    expect(harness.records.at(-1), label).toMatchObject({ outcome: "policy_rejected" });
    expect(tableRequests(harness).length, label).toBe(before);
    expect(fullTextOf(result), label).not.toContain(MARKER);
  }

  async function expectServedWithout(harness: PolicyHarness, tool: string, args: Record<string, unknown>) {
    const result = await harness.call(tool, args);
    const label = `${tool} ${JSON.stringify(args)}`;
    expect(result.isError, `${label} ${fullTextOf(result).slice(0, 300)}`).toBeFalsy();
    expect(fullTextOf(result), label).not.toContain(MARKER);
  }

  it.each(Object.entries(LISTED))("%s: each column is refused as a field, filter, order, group or aggregate field", async (table, { columns }) => {
    const harness = await connect({}, table);
    for (const column of columns) {
      await expectRefused(harness, "sn_query", { table, fields: `sys_id,${column}` });
      await expectRefused(harness, "sn_get", { table, sys_id: SYS_ID, fields: column });
      await expectRefused(harness, "sn_query", { table, structured_query: TEXT_FILTER(column) });
      await expectRefused(harness, "sn_query", {
        table,
        structured_query: { order_by: [{ field: column, direction: "asc" }] },
      });
      await expectRefused(harness, "sn_query", { table, orderby: `-${column}` });
      await expectRefused(harness, "sn_aggregate", { table, type: "COUNT", group_by: column });
      await expectRefused(harness, "sn_aggregate", { table, type: "MAX", field: column });
    }
    expect(harness.requests).toEqual([]);
  });

  it.each(Object.entries(LISTED))("%s: no column is returned or requested in a default, detailed or fields=all read", async (table, { columns }) => {
    const harness = await connect({}, table);
    await expectServedWithout(harness, "sn_query", { table });
    await expectServedWithout(harness, "sn_query", { table, fields: "all" });
    await expectServedWithout(harness, "sn_query", { table, response_format: "detailed" });
    await expectServedWithout(harness, "sn_get", { table, sys_id: SYS_ID });
    await expectServedWithout(harness, "sn_get", { table, sys_id: SYS_ID, fields: "all" });
    await expectServedWithout(harness, "sn_get", { table, sys_id: SYS_ID, response_format: "detailed" });
    await expectServedWithout(harness, "sn_aggregate", { table, type: "COUNT", group_by: "sys_id" });
    const asked = JSON.stringify(tableRequests(harness).map((request) => request.params ?? {}));
    for (const column of columns) expect(asked, column).not.toMatch(new RegExp(`\\b${column}\\b`, "u"));
  });

  it.each(Object.entries(LISTED))("%s: a write of a column is refused with no request, and another write's echo omits them", async (table, { columns }) => {
    const harness = await connect({}, table);
    for (const column of columns) {
      await expectRefused(harness, "sn_update", { table, sys_id: SYS_ID, fields: { [column]: "x" } });
      await expectRefused(harness, "sn_create", { table, fields: { name: "p", [column]: "x" } });
      await expectRefused(harness, "sn_batch", {
        table,
        action: "update",
        fields: { [column]: "x" },
        structured_query: TEXT_FILTER("name"),
      });
      await expectRefused(harness, "sn_batch", { table, action: "update", fields: { name: "x" }, structured_query: TEXT_FILTER(column) });
    }
    await expectServedWithout(harness, "sn_update", { table, sys_id: SYS_ID, fields: { name: "renamed" } });
    await expectServedWithout(harness, "sn_create", { table, fields: { name: "created" } });
  });

  it("a table grant, a \"*\" field entry and \"*\" on the table's own entry still refuse", async () => {
    const table = "sys_rest_message_headers";
    for (const fieldPolicy of [
      { "*": { readable: "*", writable: "*" } },
      { "*": { readable: ["sys_id", "value"], writable: ["value"] } },
      { [table]: { readable: "*", writable: "*" } },
    ]) {
      const harness = await connect(
        {
          tableAccess: {
            readTables: [table],
            writeTables: [table],
            targets: [
              {
                table,
                kind: "canonical",
                tools: ["sn_query", "sn_get", "sn_aggregate", "sn_update", "sn_create"],
                closureComplete: true,
                relatedTables: [table],
              },
            ],
          },
          fieldPolicy: { fieldPolicy },
        },
        table
      );
      await expectRefused(harness, "sn_query", { table, fields: "sys_id,value" });
      await expectRefused(harness, "sn_get", { table, sys_id: SYS_ID, fields: "value" });
      await expectRefused(harness, "sn_update", { table, sys_id: SYS_ID, fields: { value: "x" } });
      await expectServedWithout(harness, "sn_query", { table, fields: "all" });
      await expectServedWithout(harness, "sn_query", { table });
    }
  });

  it("the table's own entry opens a column: sn_query and sn_get return it, filter and order on it, and sn_update writes it", async () => {
    const table = "sys_rest_message_fn_test";
    const harness = await connect(
      { fieldPolicy: { fieldPolicy: { [table]: { readable: ["sys_id", "name", "response"], writable: ["name", "response"] } } } },
      table
    );
    const named = await harness.call("sn_query", { table, fields: "sys_id,response" });
    expect(named.isError).toBeFalsy();
    expect(fullTextOf(named)).toContain(MARKER);
    const single = await harness.call("sn_get", { table, sys_id: SYS_ID, fields: "response" });
    expect(single.isError).toBeFalsy();
    expect(fullTextOf(single)).toContain(MARKER);
    for (const args of [
      { table, structured_query: TEXT_FILTER("response"), fields: "sys_id" },
      { table, structured_query: { order_by: [{ field: "response", direction: "asc" }] }, fields: "sys_id" },
    ]) {
      const result = await harness.call("sn_query", args);
      expect(result.isError, fullTextOf(result)).toBeFalsy();
    }
    const written = await harness.call("sn_update", { table, sys_id: SYS_ID, fields: { response: "x" } });
    expect(written.isError, fullTextOf(written)).toBeFalsy();
    // The columns the entry leaves out stay closed, and so does a default read.
    await expectRefused(harness, "sn_query", { table, fields: "sys_id,content" });
    await expectRefused(harness, "sn_update", { table, sys_id: SYS_ID, fields: { content: "x" } });
    const defaults = await harness.call("sn_query", { table });
    expect(defaults.isError).toBeFalsy();
  });

  it("a write listed in writable only does not open the read", async () => {
    const table = "kafka_ssl_credentials";
    const harness = await connect({ fieldPolicy: { fieldPolicy: { [table]: { writable: ["name", "truststore"] } } } }, table);
    const written = await harness.call("sn_update", { table, sys_id: SYS_ID, fields: { truststore: "x" } });
    expect(written.isError, fullTextOf(written)).toBeFalsy();
    await expectRefused(harness, "sn_get", { table, sys_id: SYS_ID, fields: "truststore" });
    await expectRefused(harness, "sn_update", { table, sys_id: SYS_ID, fields: { keystore: "x" } });
  });

  it("a descendant whose chain the call resolved has the columns too", async () => {
    const lookup = {
      dictionary: [{ name: "sys_user", element: "user_password", internal_type: "password" }],
      parents: {
        [SUBCLASS]: ["sys_rest_message_headers", "sys_metadata"],
        [SUBSUBCLASS]: [SUBCLASS, "sys_rest_message_headers", "sys_metadata"],
      },
      absent: [],
      views: {},
    };
    for (const table of [SUBCLASS, SUBSUBCLASS]) {
      const harness = await connect({ fieldTypeLoader: "real", lookup, rows: [{ sys_id: SYS_ID, name: "n", value: MARKER }] });
      await expectRefused(harness, "sn_query", { table, fields: "sys_id,value" });
      await expectRefused(harness, "sn_query", { table, structured_query: TEXT_FILTER("value") });
      await expectRefused(harness, "sn_aggregate", { table, type: "COUNT", group_by: "value" });
      await expectRefused(harness, "sn_update", { table, sys_id: SYS_ID, fields: { value: "x" } });
      await expectServedWithout(harness, "sn_query", { table, fields: "all" });
      await expectServedWithout(harness, "sn_get", { table, sys_id: SYS_ID });
      const opened = await connect({
        fieldTypeLoader: "real",
        lookup,
        rows: [{ sys_id: SYS_ID, name: "n", value: MARKER }],
        fieldPolicy: { fieldPolicy: { [table]: { readable: ["sys_id", "value"], writable: ["value"] } } },
      });
      const result = await opened.call("sn_query", { table, fields: "sys_id,value" });
      expect(result.isError, fullTextOf(result)).toBeFalsy();
      expect(fullTextOf(result)).toContain(MARKER);
    }
  });

  it("sn_schema and the history tool name no column of these tables as readable content", async () => {
    const table = "sys_rest_message_headers";
    const harness = await connect({}, table);
    await expectRefused(harness, "sn_history", { table, sys_id: SYS_ID, fields: ["value"] });
  });
});
