/**
 * More coverage for the refused tables, fields and attachment owners: the same
 * refusals through the dispatcher with other spellings of the table name,
 * every write shape, related tables, dot-walks, the lookup reads a refusal may
 * make, and attachment owners that extend a credential table.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ServiceNowClient } from "../src/client.js";
import type { ServiceNowConfig } from "../src/config.js";
import type { ExecutionContext } from "../src/execution-context.js";
import { attachmentOwnerBase, isCredentialAttachmentOwner } from "../src/credential-tables.js";
import { TablePolicyError, tablePolicyDenialMessage } from "../src/table-policy.js";
import { handler } from "../src/tools/attach.js";
import { fieldTypeAnswer, type FieldTypeFixture } from "./fixtures/field-types.js";
import {
  OTHER_SYS_ID,
  SYS_ID,
  connectPolicyHarness,
  fullTextOf,
  textOf,
  type PolicyHarness,
  type RecordedRequest,
} from "./fixtures/policy-harness.js";

const TABLES = [
  "sys_user_session",
  "v_user_session",
  "sys_saved_user_session",
  "sys_user_token",
  "oauth_session_attribute",
] as const;

const WRITE_ARGS = { sys_id: SYS_ID, fields: { description: "x" } };
const FILTER = { type: "equality", field: "sys_id", operator: "eq", value: SYS_ID } as const;

const open: PolicyHarness[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((entry) => entry.close()));
});
async function connect(options: Partial<Parameters<typeof connectPolicyHarness>[0]> = {}) {
  const harness = await connectPolicyHarness({
    tableAccess: { readTables: ["*"], writeTables: ["*"], targets: [] },
    ...options,
  });
  open.push(harness);
  return harness;
}

const METADATA_PATH = /\/api\/now\/table\/(sys_dictionary|sys_db_object|sys_db_view_table)$/u;
const isMetadataRead = (request: RecordedRequest) => METADATA_PATH.test(request.path);

describe("refused tables, through the dispatcher", () => {
  const spellings = (table: string) => [table.toUpperCase(), ` ${table} `, `${table.slice(0, 5).toUpperCase()}${table.slice(5)}`];

  const callsFor = (table: string): ReadonlyArray<readonly [string, Record<string, unknown>]> => [
    ["sn_query", { table }],
    ["sn_query", { table, fields: "sys_id", structured_query: { filter: FILTER }, limit: 1 }],
    ["sn_get", { table, sys_id: SYS_ID }],
    ["sn_get", { table, sys_id: SYS_ID, fields: "sys_id" }],
    ["sn_aggregate", { table, type: "COUNT" }],
    ["sn_aggregate", { table, type: "COUNT", group_by: "sys_id" }],
    ["sn_schema", { table }],
    ["sn_history", { table, sys_id: SYS_ID }],
    ["sn_create", { table, fields: { description: "x" } }],
    ["sn_update", { table, ...WRITE_ARGS }],
    ["sn_delete", { table, sys_id: SYS_ID, confirm: true }],
    ["sn_delete", { table, sys_id: SYS_ID, confirm: false }],
    ["sn_batch", { table, action: "update", structured_query: { filter: FILTER }, fields: { description: "x" }, confirm: false }],
    ["sn_batch", { table, action: "update", structured_query: { filter: FILTER }, fields: { description: "x" }, confirm: true }],
    ["sn_batch", { table, action: "delete", structured_query: { filter: FILTER }, confirm: false }],
    ["sn_batch", { table, action: "delete", structured_query: { filter: FILTER }, confirm: true }],
    ["sn_attach", { table, action: "list", sys_id: SYS_ID }],
    ["sn_attach", { table, action: "upload", sys_id: SYS_ID, file_name: "a.txt", content_base64: "YQ==" }],
    ["sn_attach", { table, action: "download", sys_id: SYS_ID, attachment_sys_id: OTHER_SYS_ID }],
  ];

  describe.each(TABLES)("%s", (table) => {
    it.each(spellings(table))("is refused for every tool when spelled %j, with no request at all", async (spelling) => {
      const harness = await connect();
      for (const [tool, args] of callsFor(spelling)) {
        const result = await harness.call(tool, args);
        const label = `${tool} ${String(args.action ?? "")} ${JSON.stringify(args).slice(0, 60)}`;
        expect(result.isError, label).toBe(true);
        expect(textOf(result), label).toContain("denied by policy");
        expect(textOf(result), label).toContain(`"${table}"`);
        expect(textOf(result), label).toContain("no grant allows it");
      }
      expect(harness.getClient).not.toHaveBeenCalled();
      expect(harness.requests).toEqual([]);
      expect(harness.records.length).toBeGreaterThan(0);
      expect(harness.records.every((entry) => entry.outcome === "policy_rejected")).toBe(true);
    });

    it("is refused with the real field-type lookup too, and the table itself is never read", async () => {
      const harness = await connect({ fieldTypeLoader: "real" });
      for (const [tool, args] of callsFor(table)) {
        const result = await harness.call(tool, args);
        expect(result.isError, tool).toBe(true);
        expect(textOf(result), tool).toContain("no grant allows it");
      }
      // Whatever lookups ran, no request went to the table, its stats, a
      // record of it or an attachment.
      for (const request of harness.requests) {
        expect(isMetadataRead(request), request.path).toBe(true);
        expect(request.params?.sysparm_query ?? "", request.path).not.toMatch(/^table_name=/u);
      }
    });
  });

  it("leaves a neighbour whose name only starts the same alone", async () => {
    const harness = await connect();
    for (const table of ["sys_user_session_archive", "u_sys_user_session", "sys_user_tokens", "v_user_sessions"]) {
      const result = await harness.call("sn_query", { table });
      expect(result.isError, `${table}: ${textOf(result)}`).toBeUndefined();
    }
  });
});

describe("a view that lists an unreachable table as a related table, through the dispatcher", () => {
  const view = (relatedTables: readonly string[]) => ({
    table: "u_report_view",
    kind: "view" as const,
    tools: ["sn_query", "sn_get", "sn_aggregate", "sn_schema", "sn_update", "sn_create", "sn_delete", "sn_batch"],
    closureComplete: true as const,
    relatedTables: [...relatedTables],
  });

  it.each(TABLES)("refuses every tool on the view that joins %s, with no request", async (table) => {
    const harness = await connect({
      tableAccess: {
        readTables: ["u_report_view", table],
        writeTables: ["u_report_view", table],
        targets: [
          view(["u_report_view", table]),
          { table, kind: "canonical" as const, tools: ["sn_query"], closureComplete: true as const, relatedTables: [table] },
        ],
      },
    });
    const calls: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ["sn_query", { table: "u_report_view" }],
      ["sn_get", { table: "u_report_view", sys_id: SYS_ID }],
      ["sn_aggregate", { table: "u_report_view", type: "COUNT" }],
      ["sn_schema", { table: "u_report_view" }],
      ["sn_create", { table: "u_report_view", fields: { description: "x" } }],
      ["sn_update", { table: "u_report_view", ...WRITE_ARGS }],
      ["sn_delete", { table: "u_report_view", sys_id: SYS_ID, confirm: true }],
      ["sn_batch", { table: "u_report_view", action: "delete", structured_query: { filter: FILTER }, confirm: true }],
    ];
    for (const [tool, args] of calls) {
      const result = await harness.call(tool, args);
      expect(result.isError, tool).toBe(true);
      expect(textOf(result), tool).toContain("no grant allows it");
    }
    expect(harness.requests).toEqual([]);
  });

  it("reads a view whose related tables are ordinary", async () => {
    const harness = await connect({
      tableAccess: {
        readTables: ["u_report_view", "incident"],
        targets: [{ ...view(["u_report_view", "incident"]), tools: ["sn_query"] }],
      },
    });
    const result = await harness.call("sn_query", { table: "u_report_view" });
    expect(result.isError, textOf(result)).toBeUndefined();
  });
});

describe("a dot-walk into a table no tool reaches", () => {
  const CANARY = "DOT-WALK-CANARY";
  it.each(["u_link.id", "u_link.data", "u_link.session_id", "u_link.token"])(
    "is refused as a field, a filter and an order: %s",
    async (path) => {
      const harness = await connect({ rows: [{ sys_id: SYS_ID, u_link: { value: CANARY } }] });
      const results = [
        await harness.call("sn_query", { table: "u_widget", fields: path }),
        await harness.call("sn_get", { table: "u_widget", sys_id: SYS_ID, fields: path }),
        await harness.call("sn_query", { table: "u_widget", orderby: path }),
        await harness.call("sn_aggregate", { table: "u_widget", type: "COUNT", group_by: path }),
        await harness.call("sn_query", {
          table: "u_widget",
          structured_query: { filter: { type: "equality", field: path, operator: "eq", value: "x" } },
        }),
      ];
      for (const result of results) {
        expect(result.isError).toBe(true);
        expect(fullTextOf(result)).not.toContain(CANARY);
      }
      expect(harness.requests).toEqual([]);
    }
  );
});

describe("a refused session-identifier field, with the real field-type lookup", () => {
  const DICTIONARY_COLUMNS = ["sys_id", "agent", "status", "session_id", "session_type", "glide_session_id"].map(
    (element) => ({ element, internal_type: "string" })
  );
  const CANARY = "AGENT-VALUE-CANARY";
  const respond = (request: RecordedRequest) =>
    request.path === "/api/now/table/sys_dictionary" && request.params?.sysparm_query?.startsWith("nameIN") === true
      ? { result: DICTIONARY_COLUMNS }
      : undefined;
  const row = { sys_id: SYS_ID, agent: "a1", status: "ok", session_id: CANARY, session_type: "t", glide_session_id: CANARY };

  async function agentHarness() {
    return connect({
      fieldTypeLoader: "real",
      lookup: { dictionary: [{ name: "sys_user", element: "user_password", internal_type: "password" }], parents: {}, absent: [], views: {} },
      rows: [row],
      respond,
    });
  }
  const tableReads = (harness: PolicyHarness) =>
    harness.requests.filter((request) => request.path.endsWith("/sys_atf_agent") || request.path.includes("/sys_atf_agent/"));

  it.each(["session_id", "glide_session_id", "agent,session_id"])(
    "makes no read of the table when the field %s is named",
    async (fields) => {
      const harness = await agentHarness();
      const query = await harness.call("sn_query", { table: "sys_atf_agent", fields });
      const get = await harness.call("sn_get", { table: "sys_atf_agent", sys_id: SYS_ID, fields });
      for (const result of [query, get]) {
        expect(result.isError).toBe(true);
        expect(fullTextOf(result)).not.toContain(CANARY);
      }
      expect(tableReads(harness)).toEqual([]);
      for (const request of harness.requests) expect(isMetadataRead(request), request.path).toBe(true);
    }
  );

  it("makes no read of the table for a structured filter, an order or a group on it", async () => {
    const harness = await agentHarness();
    const results = [
      await harness.call("sn_query", {
        table: "sys_atf_agent",
        structured_query: { filter: { type: "equality", field: "session_id", operator: "eq", value: "x" } },
      }),
      await harness.call("sn_query", { table: "sys_atf_agent", structured_query: { order_by: [{ field: "session_id" }] } }),
      await harness.call("sn_aggregate", { table: "sys_atf_agent", type: "COUNT", group_by: "session_id" }),
      await harness.call("sn_aggregate", { table: "sys_atf_agent", type: "COUNT", group_by: "glide_session_id" }),
    ];
    for (const result of results) expect(result.isError).toBe(true);
    expect(harness.requests.filter((request) => request.path.includes("/stats/"))).toEqual([]);
    expect(tableReads(harness)).toEqual([]);
  });

  it("returns the other columns under fields all, and never the identifiers", async () => {
    const harness = await agentHarness();
    const result = await harness.call("sn_query", { table: "sys_atf_agent", fields: "all" });
    expect(result.isError, textOf(result)).toBeUndefined();
    const text = fullTextOf(result);
    expect(text).not.toContain(CANARY);
    expect(text).not.toMatch(/session_id|glide_session_id/u);
    expect(text).toContain("session_type");
    const read = tableReads(harness)[0];
    const sent = (read?.params?.sysparm_fields ?? "").split(",");
    expect(sent).toEqual(expect.arrayContaining(["agent", "status", "session_type"]));
    expect(sent).not.toContain("session_id");
    expect(sent).not.toContain("glide_session_id");
  });

  it("refuses an identifier a sn_aggregate field names, and a sn_batch write names, with no stats or table request", async () => {
    const harness = await agentHarness();
    const results = [
      await harness.call("sn_aggregate", { table: "sys_atf_agent", type: "MAX", field: "session_id" }),
      await harness.call("sn_batch", {
        table: "sys_atf_agent",
        action: "update",
        structured_query: { filter: FILTER },
        fields: { glide_session_id: "x" },
        confirm: true,
      }),
      await harness.call("sn_update", { table: "sys_atf_agent", sys_id: SYS_ID, fields: { session_id: "x" } }),
    ];
    for (const result of results) expect(result.isError).toBe(true);
    expect(tableReads(harness)).toEqual([]);
    expect(harness.serviceNowClient.patch).not.toHaveBeenCalled();
    expect(harness.serviceNowClient.post).not.toHaveBeenCalled();
  });
});

describe("the identifier rule on the names the platform uses", () => {
  const MATCH = ["session", "session_id", "glide_session_id", "j_session_id", "sessionid", "jsessionid", "bound_session_key", "Session_ID", "SESSION", "kiosk_session", "my_session", "tx_session"];
  const NO_MATCH = ["session_type", "session_wait_time", "session_timeout", "session_user", "str_session_context", "session_parameters", "session_properties"];

  it.each(MATCH)("refuses %s as a read, a filter and a write on an ordinary table", async (field) => {
    const harness = await connect();
    const lower = field.toLowerCase();
    const results = [
      await harness.call("sn_query", { table: "u_widget", fields: lower }),
      await harness.call("sn_query", {
        table: "u_widget",
        structured_query: { filter: { type: "equality", field: lower, operator: "eq", value: "x" } },
      }),
      await harness.call("sn_create", { table: "u_widget", fields: { [lower]: "x" } }),
    ];
    for (const result of results) expect(result.isError, field).toBe(true);
    expect(harness.requests).toEqual([]);
  });

  it.each(NO_MATCH)("allows %s as a read, a filter and a write on an ordinary table", async (field) => {
    const columns = ["sys_id", field].map((element) => ({ element, internal_type: "string" }));
    const harness = await connect({
      rows: [{ sys_id: SYS_ID, [field]: "v" }],
      respond: (request) =>
        request.path === "/api/now/table/sys_dictionary" && request.params?.sysparm_query?.startsWith("nameIN") === true
          ? { result: columns }
          : undefined,
    });
    const read = await harness.call("sn_query", { table: "u_widget", fields: `sys_id,${field}` });
    expect(read.isError, textOf(read)).toBeUndefined();
    const filtered = await harness.call("sn_query", {
      table: "u_widget",
      structured_query: { filter: { type: "equality", field, operator: "eq", value: "x" } },
    });
    expect(filtered.isError, textOf(filtered)).toBeUndefined();
    const written = await harness.call("sn_create", { table: "u_widget", fields: { [field]: "x" } });
    expect(written.isError, textOf(written)).toBeUndefined();
  });
});

// ── Attachments ───────────────────────────────────────────────────────

const config = {} as ServiceNowConfig;
const ATTACHMENT_ID = OTHER_SYS_ID;

const LOOKUP: FieldTypeFixture = {
  dictionary: [],
  parents: {
    ssh_credentials: ["discovery_credentials"],
    sys_user_certificate: ["sys_certificate"],
    u_child_of_session: ["sys_user_session"],
    u_child_of_token: ["u_mid", "sys_user_token"],
    u_child_of_saved: ["sys_saved_user_session"],
    db_image: [],
    incident: ["task"],
    task: [],
    u_widget: [],
  },
  absent: ["u_no_such_table", "zz_yysys_certificate"],
  views: {},
};

function context(dictionary?: "required" | "not_required"): ExecutionContext {
  return (dictionary === undefined ? {} : { effectivePolicy: { fieldTypes: { dictionary } } }) as unknown as ExecutionContext;
}

function fakeClient(owner: string) {
  const reads: Array<{ operation: string; path: string; params?: Record<string, string> }> = [];
  const getWithMeta = vi.fn(async (path: string, params?: Record<string, string>) => {
    reads.push({ operation: "getWithMeta", path, params });
    const answered = fieldTypeAnswer(path, params, LOOKUP);
    if (answered === undefined) throw new Error(`unexpected read ${path}`);
    return answered;
  });
  const get = vi.fn(async (path: string) => {
    reads.push({ operation: "get", path });
    return { result: { table_name: owner, table_sys_id: SYS_ID, file_name: "f.bin", content_type: "text/plain" } };
  });
  const getRaw = vi.fn(async (path: string) => {
    reads.push({ operation: "getRaw", path });
    return { data: Buffer.from("file-bytes"), contentType: "text/plain" };
  });
  const client = { get, getWithMeta, getRaw } as unknown as ServiceNowClient;
  return {
    client,
    reads,
    getRaw,
    chainReads: () => reads.filter((read) => read.path === "/api/now/table/sys_db_object"),
    attachmentRequests: () => reads.filter((read) => read.path.startsWith("/api/now/attachment")),
  };
}

const download = (table: string) => ({ action: "download" as const, table, sys_id: SYS_ID, attachment_sys_id: ATTACHMENT_ID });

async function refusal(call: Promise<unknown>): Promise<string | undefined> {
  try {
    await call;
  } catch (error) {
    if (error instanceof TablePolicyError) return tablePolicyDenialMessage(error);
    throw error;
  }
  return undefined;
}
const denied = (table: string) =>
  tablePolicyDenialMessage(new TablePolicyError({ reason: "unsupported_download", operation: "read", table, tool: "sn_attach" }));
const unconfirmed = (table: string) =>
  tablePolicyDenialMessage(new TablePolicyError({ reason: "owner_unconfirmed", operation: "read", table, tool: "sn_attach" }));

describe("attachment owners that extend a credential table or an unreachable one", () => {
  it.each([
    "sys_user_certificate",
    "zz_yysys_user_certificate",
    "ZZ_YYssh_credentials",
    "SSH_CREDENTIALS",
    " ssh_credentials ",
    "u_child_of_session",
    "u_child_of_token",
    "u_child_of_saved",
  ])("refuses %j after one chain read, with no attachment request", async (table) => {
    const owner = table.trim().toLowerCase();
    const fake = fakeClient(owner);
    const message = await refusal(handler(download(table), fake.client, config, context("required")));
    expect(message).toBe(denied(owner));
    expect(fake.chainReads()).toHaveLength(1);
    expect(fake.reads).toHaveLength(1);
    expect(fake.attachmentRequests()).toEqual([]);
    expect(fake.getRaw).not.toHaveBeenCalled();
  });

  it("checks the chain when the context carries no effective policy", async () => {
    const fake = fakeClient("ssh_credentials");
    const message = await refusal(handler(download("ssh_credentials"), fake.client, config, context()));
    expect(message).toBe(denied("ssh_credentials"));
    expect(fake.chainReads()).toHaveLength(1);
    expect(fake.attachmentRequests()).toEqual([]);
  });

  it("strips only one prefix: a doubled prefix is not a table, so the download is not confirmed", async () => {
    expect(attachmentOwnerBase("zz_yyzz_yysys_certificate")).toBe("zz_yysys_certificate");
    expect(isCredentialAttachmentOwner("zz_yyzz_yysys_certificate")).toBe(false);
    const fake = fakeClient("zz_yyzz_yysys_certificate");
    const message = await refusal(handler(download("zz_yyzz_yysys_certificate"), fake.client, config, context("required")));
    expect(message).toBe(unconfirmed("zz_yyzz_yysys_certificate"));
    expect(fake.chainReads()).toHaveLength(1);
    expect(fake.attachmentRequests()).toEqual([]);
  });

  it("refuses by name, with no read, a table that is also unreachable, prefixed or not", async () => {
    for (const table of ["sys_user_session", "ZZ_YYsys_user_token", "zz_yyv_user_session", "ZZ_YYsys_saved_user_session"]) {
      const fake = fakeClient(table.toLowerCase());
      const message = await refusal(handler(download(table), fake.client, config, context("not_required")));
      expect(message, table).toBe(denied(table.toLowerCase()));
      expect(fake.reads, table).toEqual([]);
    }
  });

  it("refuses a descendant under not_required when its chain can be read, after one read", async () => {
    const fake = fakeClient("sys_user_certificate");
    const message = await refusal(handler(download("sys_user_certificate"), fake.client, config, context("not_required")));
    expect(message).toBe(denied("sys_user_certificate"));
    expect(fake.chainReads()).toHaveLength(1);
    expect(fake.attachmentRequests()).toEqual([]);
  });

  it("does not stop an ordinary or media-field download, and reads the file", async () => {
    for (const table of ["incident", "zz_yydb_image"]) {
      const fake = fakeClient(table);
      const result = await handler(download(table), fake.client, config, context("required"));
      expect(result.isError, table).toBeUndefined();
      expect(fake.chainReads(), table).toHaveLength(1);
      expect(fake.getRaw, table).toHaveBeenCalledTimes(1);
    }
  });

  it("fails closed on an owner whose table row is unknown, prefixed or not", async () => {
    for (const table of ["u_no_such_table", "zz_yyu_no_such_table"]) {
      const fake = fakeClient(table);
      const message = await refusal(handler(download(table), fake.client, config, context("required")));
      expect(message, table).toBe(unconfirmed(table));
      expect(fake.chainReads(), table).toHaveLength(1);
      expect(fake.attachmentRequests(), table).toEqual([]);
    }
  });
});

describe("attachment downloads through the dispatcher, other owners", () => {
  const attachmentRequests = (harness: PolicyHarness) =>
    harness.requests.filter((request) => request.path.startsWith("/api/now/attachment"));
  async function attachHarness(owner: string, extra: Partial<Parameters<typeof connectPolicyHarness>[0]> = {}) {
    return connect({
      lookup: LOOKUP,
      respond: (request) => {
        if (request.path !== `/api/now/attachment/${ATTACHMENT_ID}`) return undefined;
        const metadata = { result: { table_name: owner, table_sys_id: SYS_ID, file_name: "f.bin", content_type: "text/plain" } };
        // A cached client reads through getWithMeta.
        return request.operation === "getWithMeta" ? { data: metadata, status: 200, headers: new Headers() } : metadata;
      },
      ...extra,
    });
  }

  it.each(["ZZ_YYsys_certificate", " sys_certificate ", "SYS_CERTIFICATE"])(
    "refuses a download on %j at the plan, with no client and no request",
    async (table) => {
      const harness = await attachHarness("sys_certificate");
      const result = await harness.call("sn_attach", download(table));
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("does not download attachments owned by table");
      expect(harness.getClient).not.toHaveBeenCalled();
      expect(harness.requests).toEqual([]);
    }
  );

  it.each(["sys_user_certificate", "zz_yyssh_credentials", "ZZ_YYSSH_CREDENTIALS", "u_child_of_token"])(
    "refuses a download on %j after one chain read, before any attachment request",
    async (table) => {
      const harness = await attachHarness(table.toLowerCase());
      const result = await harness.call("sn_attach", download(table));
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(denied(table.toLowerCase()));
      expect(harness.requests.map((request) => request.path)).toEqual(["/api/now/table/sys_db_object"]);
      expect(attachmentRequests(harness)).toEqual([]);
      expect(harness.records.at(-1)).toMatchObject({ outcome: "policy_rejected" });
    }
  );

  it('refuses a name match under "not_required" at the plan, with no request', async () => {
    const harness = await attachHarness("sys_certificate", { fieldTypes: { dictionary: "not_required" } });
    for (const table of ["sys_certificate", "zz_yysys_certificate", "sys_user_session"]) {
      const result = await harness.call("sn_attach", download(table));
      expect(result.isError, table).toBe(true);
    }
    expect(harness.requests).toEqual([]);
  });

  it("refuses a download when the profile grants no attachment table at all, before any read", async () => {
    const harness = await attachHarness("sys_certificate", {
      tableAccess: { readTables: ["incident"], targets: [] },
    });
    const result = await harness.call("sn_attach", download("sys_certificate"));
    expect(result.isError).toBe(true);
    expect(harness.requests).toEqual([]);
  });

  it("serves a second download of the same owner from the memo: one chain read in all", async () => {
    const harness = await attachHarness("incident", { metadataCache: { smallReadBytes: 0 } });
    for (let call = 0; call < 3; call += 1) {
      const result = await harness.call("sn_attach", download("incident"));
      expect(result.isError, textOf(result)).toBeUndefined();
    }
    expect(harness.requests.filter((request) => request.path === "/api/now/table/sys_db_object")).toHaveLength(1);
    expect(attachmentRequests(harness).filter((request) => request.path.endsWith("/file"))).toHaveLength(3);
  });

  it("lists and uploads on a descendant of a credential table with no chain read", async () => {
    const harness = await attachHarness("ssh_credentials");
    const listed = await harness.call("sn_attach", { action: "list", table: "ssh_credentials", sys_id: SYS_ID });
    expect(listed.isError, textOf(listed)).toBeUndefined();
    const uploaded = await harness.call("sn_attach", {
      action: "upload",
      table: "ssh_credentials",
      sys_id: SYS_ID,
      file_name: "a.txt",
      content_base64: "YQ==",
    });
    expect(uploaded.isError, textOf(uploaded)).toBeUndefined();
    expect(harness.requests.filter((request) => request.path === "/api/now/table/sys_db_object")).toEqual([]);
  });
});
