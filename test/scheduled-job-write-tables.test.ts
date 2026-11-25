/**
 * The scheduled-job tables (`sysauto` and the tables that extend it),
 * `sys_trigger`, `ecc_queue` and its numbered shards are named-only for
 * writes, and `sys_attachment` is covered by a "*" write grant for
 * `sn_attach` alone. Reads are unchanged. The refusals happen at the plan,
 * before any ServiceNow request.
 */
import { afterEach, describe, expect, it } from "vitest";

import { runWithFieldPolicyConfiguration, type FieldPolicyConfigurationInput } from "../src/field-policy.js";
import { prepareSteps } from "../src/tools/atf-step-catalog.js";

import { BUILT_IN_TABLE_CLASSES } from "../src/field-policy.js";
import { createAtfExecutionPolicy } from "../src/atf-policy.js";
import { createEncodedQueryAccessPolicy } from "../src/encoded-query-policy.js";
import { renderPolicyCard, buildPolicyCard } from "../src/policy-card.js";
import {
  WRITE_NAMED_ONLY_TABLES,
  TablePolicyError,
  authorizeTableAccess,
  createTableAccessPolicy,
  isWriteNamedOnlyTable,
  tablePolicyDenialMessage,
  writeNamedOnlyTools,
} from "../src/table-policy.js";
import {
  SYS_ID,
  connectPolicyHarness,
  textOf,
  type PolicyHarness,
  type PolicyHarnessOptions,
} from "./fixtures/policy-harness.js";

const SCHEDULED_JOB_TABLES = [
  "sysauto",
  "sysauto_script",
  "sysauto_bm_script",
  "sysauto_template",
  "sysauto_report",
  "sysauto_pa",
  "sysauto_par",
  "sysauto_indicator",
  "sysauto_indicator_notifications",
  "sysauto_internal_timer",
  "sysauto_kb_assist_job",
  "sysauto_ms_report_builder",
  "sysauto_query_builder",
  "sysauto_scan",
  "sysauto_dm_cdc_collector",
  "scheduled_data_export",
  "scheduled_data_import",
  "scheduled_import_set",
  "cds_client_schedule",
  "ml_training_request_schedule",
  "sys_cs_timer_event",
] as const;

/** Tables no tool keeps under a "*" write grant. */
const NO_TOOL_TABLES = [
  ...SCHEDULED_JOB_TABLES,
  "sysauto_x_acme_job",
  "sys_trigger",
  "sys_cluster_message",
  "ecc_queue",
  "ecc_queue0000",
  "ecc_queue0003",
] as const;

const FILTER = { type: "equality", field: "sys_id", operator: "eq", value: SYS_ID } as const;
const WRITE_TOOLS = {
  sn_create: (table: string) => ({ table, fields: { description: "x" } }),
  sn_update: (table: string) => ({ table, sys_id: SYS_ID, fields: { description: "x" } }),
  sn_delete: (table: string) => ({ table, sys_id: SYS_ID, confirm: true }),
  sn_batch_update: (table: string) => ({
    table,
    action: "update",
    confirm: true,
    fields: { description: "x" },
    structured_query: { filter: FILTER },
  }),
  sn_batch_delete: (table: string) => ({
    table,
    action: "delete",
    confirm: true,
    structured_query: { filter: FILTER },
  }),
} as const;
type WriteCase = keyof typeof WRITE_TOOLS;
const toolOf = (name: WriteCase): string => (name.startsWith("sn_batch") ? "sn_batch" : name);
const WRITE_CASES = Object.keys(WRITE_TOOLS) as WriteCase[];

const open: PolicyHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((entry) => entry.close()));
});
async function connect(options: PolicyHarnessOptions): Promise<PolicyHarness> {
  const harness = await connectPolicyHarness(options);
  open.push(harness);
  return harness;
}

const WILD_WRITE = { readTables: ["*"], writeTables: ["*"], targets: [] };

function refusedAtThePlan(harness: PolicyHarness, result: Awaited<ReturnType<PolicyHarness["call"]>>, table: string, tool: string) {
  expect(result.isError, `${tool} ${table}`).toBe(true);
  expect(textOf(result), `${tool} ${table}`).toContain(`a "*" grant does not cover "${table}"`);
  expect(textOf(result), `${tool} ${table}`).toContain(`--write ${table} --tools ${tool}`);
  expect(harness.requests, `${tool} ${table}`).toEqual([]);
  expect(harness.records.at(-1)).toMatchObject({ tool, outcome: "policy_rejected", reason: "table_access_denied" });
}

describe("what the map and its rules cover", () => {
  it("lists every scheduled-job table, sys_trigger and ecc_queue with no tool, and sys_attachment for sn_attach", () => {
    for (const table of [...SCHEDULED_JOB_TABLES, "sys_trigger", "sys_cluster_message", "ecc_queue"]) {
      expect(WRITE_NAMED_ONLY_TABLES[table], table).toEqual([]);
    }
    expect(WRITE_NAMED_ONLY_TABLES.sys_attachment).toEqual(["sn_attach"]);
    for (const table of ["sys_atf_step", "sys_variable_value", "sys_element_mapping"]) {
      expect(WRITE_NAMED_ONLY_TABLES[table], table).toEqual(["sn_atf_author"]);
    }
    expect(Object.isFrozen(WRITE_NAMED_ONLY_TABLES)).toBe(true);
  });

  it.each(NO_TOOL_TABLES)("%s is covered by no tool under \"*\"", (table) => {
    expect(isWriteNamedOnlyTable(table)).toBe(true);
    expect(isWriteNamedOnlyTable(table, "sn_update")).toBe(true);
    expect(isWriteNamedOnlyTable(table, "sn_attach")).toBe(true);
    expect(isWriteNamedOnlyTable(table, "sn_atf_author")).toBe(true);
    expect(writeNamedOnlyTools(table)).toEqual([]);
  });

  it("matches shards by base name and digits only, and other queue tables not at all", () => {
    for (const table of ["ecc_queue0", "ecc_queue0006", "ecc_queue12345"]) {
      expect(isWriteNamedOnlyTable(table), table).toBe(true);
    }
    for (const table of [
      "ecc_queue_config",
      "ecc_queue_stats_by_ecc_agent",
      "ecc_queue_policy",
      "ecc_queue_x1",
      "ecc_queuex1",
      "ecc_queue0a",
      "ecc_queues",
      "ecc_agent",
      "u_ecc_queue0001",
      "sysautomation",
      "sysauto2",
      "sys_trigger_x",
      "sys_triggers",
      "x_sysauto_job",
      "incident",
    ]) {
      expect(isWriteNamedOnlyTable(table), table).toBe(false);
      expect(writeNamedOnlyTools(table), table).toBeUndefined();
    }
  });

  it("keeps sys_attachment for sn_attach and no other tool", () => {
    expect(isWriteNamedOnlyTable("sys_attachment", "sn_attach")).toBe(false);
    for (const tool of ["sn_create", "sn_update", "sn_delete", "sn_batch", "sn_atf_author"]) {
      expect(isWriteNamedOnlyTable("sys_attachment", tool), tool).toBe(true);
    }
    expect(isWriteNamedOnlyTable("sys_attachment")).toBe(true);
  });

  it("is not a built-in system table, so the card's system-table counts do not change", () => {
    for (const table of [...NO_TOOL_TABLES, "sys_attachment"]) {
      expect(BUILT_IN_TABLE_CLASSES.system, table).not.toContain(table);
    }
  });

  it("uses the existing denial text, with --write", () => {
    const policy = createTableAccessPolicy(WILD_WRITE);
    for (const table of ["sysauto_script", "sysauto_x_acme_job", "sys_trigger", "ecc_queue0003"]) {
      let denial: unknown;
      try {
        authorizeTableAccess(policy, { operation: "write", table }, "sn_update");
      } catch (error) {
        denial = error;
      }
      expect(denial, table).toBeInstanceOf(TablePolicyError);
      expect(tablePolicyDenialMessage(denial as TablePolicyError), table).toBe(
        `Table access was denied by policy: a "*" grant does not cover "${table}". ` +
          `This profile has no write grant on "${table}" that allows sn_update. To allow it, run: ` +
          `servicenow-mcp-setup grant --profile <profile> --write ${table} --tools sn_update, then restart the MCP client.`
      );
    }
  });

  it("refuses a related-table declaration that only a \"*\" write grant would cover, naming the table", () => {
    for (const related of ["sysauto_script", "sys_trigger", "ecc_queue0001", "sys_attachment"]) {
      expect(() =>
        createTableAccessPolicy({
          writeTables: ["*"],
          targets: [
            { table: "incident", kind: "view", tools: ["sn_update"], closureComplete: true, relatedTables: ["incident", related] },
          ],
        })
      ).toThrow(`"${related}" must be granted by name`);
      // Named, the same declaration is fine; for reads it was never a problem.
      expect(() =>
        createTableAccessPolicy({
          writeTables: ["*", related],
          targets: [
            { table: "incident", kind: "view", tools: ["sn_update"], closureComplete: true, relatedTables: ["incident", related] },
          ],
        })
      ).not.toThrow();
      expect(() =>
        createTableAccessPolicy({
          readTables: ["*"],
          targets: [
            { table: "incident", kind: "view", tools: ["sn_query"], closureComplete: true, relatedTables: ["incident", related] },
          ],
        })
      ).not.toThrow();
    }
  });
});

describe("under a \"*\" write grant, through the dispatcher", () => {
  const cases = WRITE_CASES.flatMap((name) => NO_TOOL_TABLES.map((table) => [name, table] as const));

  it.each(cases)("%s on %s is refused at the plan, with no request", async (name, table) => {
    const harness = await connect({ tableAccess: WILD_WRITE });
    const result = await harness.call(toolOf(name), WRITE_TOOLS[name](table));
    refusedAtThePlan(harness, result, table, toolOf(name));
    expect(harness.getClient).not.toHaveBeenCalled();
  });

  it.each(cases)("%s on %s is allowed once the profile names the table", async (name, table) => {
    const harness = await connect({ tableAccess: { readTables: ["*"], writeTables: ["*", table], targets: [] } });
    const result = await harness.call(toolOf(name), WRITE_TOOLS[name](table));
    expect(harness.records.at(-1)?.outcome, textOf(result)).not.toBe("policy_rejected");
    expect(harness.getClient).toHaveBeenCalled();
  });

  it.each(NO_TOOL_TABLES)("%s: naming it for read only does not open the write", async (table) => {
    const harness = await connect({ tableAccess: { readTables: ["*", table], writeTables: ["*"], targets: [] } });
    const result = await harness.call("sn_update", WRITE_TOOLS.sn_update(table));
    refusedAtThePlan(harness, result, table, "sn_update");
  });

  it.each(NO_TOOL_TABLES)("an attachment upload to a record of %s is refused", async (table) => {
    const harness = await connect({ tableAccess: WILD_WRITE });
    const result = await harness.call("sn_attach", {
      action: "upload",
      table,
      sys_id: SYS_ID,
      file_name: "a.txt",
      content_type: "text/plain",
      content_base64: "eA==",
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`a "*" grant does not cover "${table}"`);
    expect(harness.requests).toEqual([]);
  });

  it.each(NO_TOOL_TABLES)("reads of %s are unchanged under a \"*\" read grant", async (table) => {
    const harness = await connect({ tableAccess: { readTables: ["*"], writeTables: [], targets: [] } });
    for (const [tool, args] of [
      ["sn_query", { table }],
      ["sn_get", { table, sys_id: SYS_ID }],
      ["sn_aggregate", { table, type: "COUNT" }],
    ] as const) {
      const result = await harness.call(tool, args);
      expect(harness.records.at(-1)?.outcome, `${tool} ${table}: ${textOf(result)}`).not.toBe("policy_rejected");
    }
  });

  it.each(["ecc_queue_config", "ecc_queue_stats_by_ecc_agent", "sysautomation", "sys_trigger_x", "u_ecc_queue0001"])(
    "%s is still covered by \"*\"",
    async (table) => {
      const harness = await connect({ tableAccess: WILD_WRITE });
      for (const name of WRITE_CASES) {
        const result = await harness.call(toolOf(name), WRITE_TOOLS[name](table));
        expect(harness.records.at(-1)?.outcome, `${name} ${table}: ${textOf(result)}`).not.toBe("policy_rejected");
      }
    }
  );

  it("does not change the other tables or tools under \"*\"", () => {
    const policy = createTableAccessPolicy(WILD_WRITE);
    for (const table of ["incident", "sys_user", "sys_script_include", "sys_atf_agent", "x_acme_widget"]) {
      expect(authorizeTableAccess(policy, { operation: "write", table }, "sn_update"), table).toBe(table);
    }
  });

  it("keeps sn_atf_author's own exceptions", () => {
    const policy = createTableAccessPolicy(WILD_WRITE);
    for (const table of ["sys_atf_step", "sys_variable_value", "sys_element_mapping"]) {
      expect(authorizeTableAccess(policy, { operation: "write", table }, "sn_atf_author")).toBe(table);
      expect(() => authorizeTableAccess(policy, { operation: "write", table }, "sn_update")).toThrow(TablePolicyError);
    }
    // The scheduled-job tables are not among them.
    expect(() => authorizeTableAccess(policy, { operation: "write", table: "sysauto_script" }, "sn_atf_author")).toThrow(
      TablePolicyError
    );
  });

  it("lets sn_health keep reading sys_trigger", async () => {
    const harness = await connect({ tableAccess: { readTables: ["*"], writeTables: [], targets: [] } });
    const result = await harness.call("sn_health", { check: "jobs" });
    expect(harness.records.at(-1)?.outcome, textOf(result)).not.toBe("policy_rejected");
  });
});

describe("sys_attachment under a \"*\" write grant", () => {
  it("is still written by an sn_attach upload to a record of a covered table", async () => {
    const harness = await connect({ tableAccess: WILD_WRITE });
    const result = await harness.call("sn_attach", {
      action: "upload",
      table: "incident",
      sys_id: SYS_ID,
      file_name: "a.txt",
      content_type: "text/plain",
      content_base64: "eA==",
    });
    expect(harness.records.at(-1)?.outcome, textOf(result)).not.toBe("policy_rejected");
    expect(harness.getClient).toHaveBeenCalled();
  });

  it.each(WRITE_CASES)("is refused for %s", async (name) => {
    const harness = await connect({ tableAccess: WILD_WRITE });
    const result = await harness.call(toolOf(name), WRITE_TOOLS[name]("sys_attachment"));
    refusedAtThePlan(harness, result, "sys_attachment", toolOf(name));
  });

  it.each(WRITE_CASES)("is allowed for %s when the profile names it", async (name) => {
    const harness = await connect({ tableAccess: { readTables: ["*"], writeTables: ["*", "sys_attachment"], targets: [] } });
    const result = await harness.call(toolOf(name), WRITE_TOOLS[name]("sys_attachment"));
    expect(harness.records.at(-1)?.outcome, textOf(result)).not.toBe("policy_rejected");
    expect(harness.getClient).toHaveBeenCalled();
  });

  it("is still read under a \"*\" read grant", async () => {
    const harness = await connect({ tableAccess: { readTables: ["*"], writeTables: [], targets: [] } });
    const result = await harness.call("sn_query", { table: "sys_attachment" });
    expect(harness.records.at(-1)?.outcome, textOf(result)).not.toBe("policy_rejected");
  });
});

describe("a custom table that extends a write-named table", () => {
  const lookup = {
    dictionary: [{ name: "sys_user", element: "user_password", internal_type: "password" }],
    parents: {
      x_acme_job: ["sysauto"],
      x_acme_script_job: ["x_acme_job", "sysauto_script", "sysauto"],
      x_acme_clean: ["task"],
    },
    absent: [],
    views: {},
  };
  const withChain = (tableAccess: PolicyHarnessOptions["tableAccess"]): PolicyHarnessOptions => ({
    tableAccess,
    fieldTypeLoader: "real",
    lookup,
  });
  const CHILDREN = ["x_acme_job", "x_acme_script_job"] as const;
  // sn_delete and the attachment upload resolve no field policy, so the
  // dispatcher holds no table chain for them; they stay on the name rules.
  const childCases = WRITE_CASES.filter((name) => name !== "sn_delete").flatMap((name) =>
    CHILDREN.map((table) => [name, table] as const)
  );

  it.each(childCases)("%s on %s is refused under \"*\", before the table is written", async (name, table) => {
    const harness = await connect(withChain(WILD_WRITE));
    const result = await harness.call(toolOf(name), WRITE_TOOLS[name](table));
    expect(result.isError, `${name} ${table}`).toBe(true);
    expect(textOf(result)).toContain(`a "*" grant does not cover "${table}"`);
    expect(textOf(result)).toContain(`--write ${table} --tools ${toolOf(name)}`);
    // Only the metadata lookups were made; the table itself was never touched.
    for (const request of harness.requests) {
      expect(request.path, request.path).toMatch(/\/(sys_dictionary|sys_db_object|sys_db_view_table)$/u);
    }
    expect(harness.records.at(-1)).toMatchObject({ outcome: "policy_rejected", reason: "table_access_denied" });
  });

  it.each(childCases)("%s on %s is allowed when the profile names that table", async (name, table) => {
    const harness = await connect(withChain({ readTables: ["*"], writeTables: ["*", table], targets: [] }));
    const result = await harness.call(toolOf(name), WRITE_TOOLS[name](table));
    expect(harness.records.at(-1)?.outcome, textOf(result)).not.toBe("policy_rejected");
    expect(harness.getClient).toHaveBeenCalled();
  });

  it("reads such a table as before, and writes a clean child", async () => {
    const harness = await connect(withChain(WILD_WRITE));
    const read = await harness.call("sn_query", { table: "x_acme_job" });
    expect(read.isError, textOf(read)).toBeUndefined();
    const write = await harness.call("sn_update", WRITE_TOOLS.sn_update("x_acme_clean"));
    expect(write.isError, textOf(write)).toBeUndefined();
  });

  it("falls back to the name rules when the profile does not require field types and they cannot be read", async () => {
    const harness = await connect({
      tableAccess: WILD_WRITE,
      fieldTypes: { dictionary: "not_required" },
      fieldTypeLoader: async () => {
        throw new Error("unavailable");
      },
    });
    const named = await harness.call("sn_update", WRITE_TOOLS.sn_update("sysauto_script"));
    refusedAtThePlan(harness, named, "sysauto_script", "sn_update");
  });
});

describe("the policy card", () => {
  it("says which tables keep which tool, and the names matched by rule", () => {
    const text = renderPolicyCard(
      buildPolicyCard({
        profile: "p",
        instance: "https://example.service-now.com",
        authType: "basic",
        tableAccess: createTableAccessPolicy(WILD_WRITE),
        encodedQueryAccess: createEncodedQueryAccessPolicy(),
        atf: createAtfExecutionPolicy(undefined),
      })
    );
    expect(text).toContain(
      'A "*" write grant does not cover sys_atf_step, sys_variable_value, sys_element_mapping except for sn_atf_author; name them to write them.'
    );
    expect(text).toContain('A "*" write grant does not cover sys_attachment except for sn_attach; name it to write it.');
    const ruleLine = text.split("\n").find((line) => line.includes("does not cover sys_trigger")) ?? "";
    for (const table of [...SCHEDULED_JOB_TABLES, "sys_trigger", "sys_cluster_message", "ecc_queue"]) expect(ruleLine, table).toContain(table);
    expect(ruleLine).toContain("name them to write them.");
    expect(text).toContain("sysauto_<name>");
    expect(text).toContain("numbered ecc_queue shards");
    expect(text).toContain("when the call's field-type lookup succeeds");
  });
});

describe("the owner of an attachment is not changed by a generic write", () => {
  const NAMED = { readTables: ["*"], writeTables: ["*", "sys_attachment"], targets: [] };
  const OPEN_OWNER: FieldPolicyConfigurationInput = {
    fieldPolicy: { sys_attachment: { writable: ["table_name", "table_sys_id", "file_name"] } },
  };
  const FIELDS = ["table_name", "table_sys_id"] as const;
  const OWNER_WRITES = {
    sn_update: (field: string) => ({ table: "sys_attachment", sys_id: SYS_ID, fields: { [field]: "incident" } }),
    sn_create: (field: string) => ({ table: "sys_attachment", fields: { [field]: "incident" } }),
    sn_batch: (field: string) => ({
      table: "sys_attachment",
      action: "update",
      confirm: true,
      fields: { [field]: "incident" },
      structured_query: { filter: FILTER },
    }),
  } as const;

  for (const withOpenPolicy of [false, true]) {
    for (const tool of Object.keys(OWNER_WRITES) as (keyof typeof OWNER_WRITES)[]) {
      it.each(FIELDS)(
        `${tool} on ${"%s"} is refused under a named grant${withOpenPolicy ? ", even when field policy lists it" : ""}`,
        async (field) => {
          const harness = await connect({ tableAccess: NAMED, ...(withOpenPolicy ? { fieldPolicy: OPEN_OWNER } : {}) });
          const result = await harness.call(tool, OWNER_WRITES[tool](field));
          expect(result.isError, textOf(result)).toBe(true);
          expect(textOf(result)).toContain("denied by name");
          expect(harness.requests).toEqual([]);
          expect(harness.records.at(-1)).toMatchObject({ tool, outcome: "policy_rejected", reason: "field_access_denied" });
        }
      );
    }
  }

  it("still writes another field of sys_attachment when it is named", async () => {
    const harness = await connect({ tableAccess: NAMED, fieldPolicy: OPEN_OWNER });
    const result = await harness.call("sn_update", {
      table: "sys_attachment",
      sys_id: SYS_ID,
      fields: { file_name: "renamed.txt" },
    });
    expect(harness.records.at(-1)?.outcome, textOf(result)).not.toBe("policy_rejected");
    expect(harness.requests.some((request) => request.operation === "patch")).toBe(true);
  });

  it.each(FIELDS)("an ATF set_field_values step on %s is refused", (field) => {
    const plan = () =>
      prepareSteps(
        {
          test_sys_id: "b".repeat(32),
          steps: [{ type: "set_field_values", inputs: { table: "sys_attachment", field_values: `${field}=incident` } }],
        },
        false
      );
    expect(() => runWithFieldPolicyConfiguration(OPEN_OWNER, plan)).toThrow();
    expect(() => runWithFieldPolicyConfiguration(undefined, plan)).toThrow();
    const other = () =>
      prepareSteps(
        {
          test_sys_id: "b".repeat(32),
          steps: [{ type: "set_field_values", inputs: { table: "sys_attachment", field_values: "file_name=x" } }],
        },
        false
      );
    expect(() => runWithFieldPolicyConfiguration(OPEN_OWNER, other)).not.toThrow();
  });

  it("leaves an sn_attach upload unchanged", async () => {
    const harness = await connect({ tableAccess: WILD_WRITE });
    const result = await harness.call("sn_attach", {
      action: "upload",
      table: "incident",
      sys_id: SYS_ID,
      file_name: "a.txt",
      content_type: "text/plain",
      content_base64: "eA==",
    });
    expect(harness.records.at(-1)?.outcome, textOf(result)).not.toBe("policy_rejected");
    expect(harness.requests.some((request) => request.operation === "postBinary")).toBe(true);
  });
});
