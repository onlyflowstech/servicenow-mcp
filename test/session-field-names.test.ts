/**
 * Session-identifier column names are sensitive names: refused when named,
 * dropped from every projection, never filtered, ordered, grouped, aggregated
 * or written, and not opened by a profile's field policy. Other columns whose
 * names contain "session" are unaffected.
 */
import { afterEach, describe, expect, it } from "vitest";

import { createEncodedQueryAccessPolicy } from "../src/encoded-query-policy.js";
import { isSensitiveFieldName, resolveReadableFields } from "../src/field-policy.js";
import {
  SYS_ID,
  connectPolicyHarness,
  fullTextOf,
  textOf,
  type PolicyHarness,
} from "./fixtures/policy-harness.js";

const SESSION_NAMES = [
  "session",
  "session_id",
  "sessionid",
  "glide_session_id",
  "cometd_session_id",
  "uxa_session_id",
  "client_session_id",
  "j_session_id",
  "jsessionid",
  "session_key",
  "sessionkey",
  "bound_session_key",
  "kiosk_session",
  "my_session",
  "tx_session",
  "tx_jsessionid",
  "tx_session_id",
  "SESSION_ID",
  " session_id ",
];

const OTHER_SESSION_NAMES = [
  "session_user",
  "session_type",
  "session_wait_time",
  "session_timeout",
  "session_context",
  "str_session_context",
  "session_properties",
  "sessions",
  "session_count",
  "session_idle",
  "session_ids",
  "session_key_count",
  "user_session_type",
];

describe("the session-identifier name rule", () => {
  it.each(SESSION_NAMES)("treats %j as a sensitive name", (name) => {
    expect(isSensitiveFieldName(name)).toBe(true);
  });

  it.each(OTHER_SESSION_NAMES)("does not treat %j as a sensitive name", (name) => {
    expect(isSensitiveFieldName(name)).toBe(false);
  });

  it("keeps the earlier families", () => {
    for (const name of ["password", "user_password", "client_secret", "refresh_token", "api_key", "ssn"]) {
      expect(isSensitiveFieldName(name), name).toBe(true);
    }
    for (const name of ["key", "value", "description", "short_description", "url", "response_time"]) {
      expect(isSensitiveFieldName(name), name).toBe(false);
    }
  });

  it("refuses a name in a field-name selection and drops it from a table's defaults", () => {
    expect(() => resolveReadableFields("syslog_transaction", { fields: "url,session" })).toThrow();
    expect(() => resolveReadableFields("syslog_transaction", { fields: "session_id" })).toThrow();
    expect(resolveReadableFields("syslog_transaction", { fields: "url,session_wait_time" })).toEqual([
      "url",
      "session_wait_time",
    ]);
  });
});

const CANARY = "SESSION-VALUE-CANARY";
const DICTIONARY_COLUMNS = [
  "sys_id",
  "url",
  "response_time",
  "session_wait_time",
  "session",
  "session_id",
  "glide_session_id",
  "cometd_session_id",
  "jsessionid",
  "session_key",
  "id",
].map((element) => ({ element, internal_type: "string" }));

/** The instance's column list for the table, so a wildcard selection resolves. */
function columnsFor(request: { readonly path: string; readonly params?: Readonly<Record<string, string>> }) {
  return request.path === "/api/now/table/sys_dictionary" && request.params?.sysparm_query?.startsWith("nameIN") === true
    ? { result: DICTIONARY_COLUMNS }
    : undefined;
}

const ROW = {
  sys_id: SYS_ID,
  url: "/incident.do",
  response_time: "12",
  session_wait_time: "3",
  session: CANARY,
  session_id: CANARY,
  glide_session_id: CANARY,
  cometd_session_id: CANARY,
  jsessionid: CANARY,
  session_key: CANARY,
  id: "plain-id",
};

describe("every path", () => {
  const open: PolicyHarness[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((entry) => entry.close()));
  });
  async function connect(options: Partial<Parameters<typeof connectPolicyHarness>[0]> = {}) {
    const harness = await connectPolicyHarness({
      tableAccess: { readTables: ["*"], writeTables: ["*"], targets: [] },
      rows: [ROW],
      ...options,
    });
    open.push(harness);
    return harness;
  }

  function refused(result: Awaited<ReturnType<PolicyHarness["call"]>>, harness: PolicyHarness, label: string) {
    expect(result.isError, label).toBe(true);
    expect(textOf(result), label).not.toContain(CANARY);
    // Refused at the plan: no request reached the instance.
    expect(harness.requests, label).toEqual([]);
    expect(harness.records.at(-1), label).toMatchObject({ outcome: "policy_rejected" });
  }

  describe("reads", () => {
    it.each(["session", "session_id", "glide_session_id", "url,session_id", "jsessionid", "session_key"])(
      "sn_query and sn_get refuse a named field: %s",
      async (fields) => {
        const harness = await connect();
        refused(await harness.call("sn_query", { table: "syslog_transaction", fields }), harness, `query ${fields}`);
        refused(
          await harness.call("sn_get", { table: "syslog_transaction", sys_id: SYS_ID, fields }),
          harness,
          `get ${fields}`
        );
      }
    );

    it("names nothing about the field in the refusal, as for any sensitive name", async () => {
      const harness = await connect();
      const sensitive = textOf(await harness.call("sn_query", { table: "syslog_transaction", fields: "session_id" }));
      const password = textOf(await harness.call("sn_query", { table: "syslog_transaction", fields: "user_password" }));
      expect(sensitive.replace(/Correlation ID: \S+/u, "")).toBe(password.replace(/Correlation ID: \S+/u, ""));
    });

    it.each([
      ["default", {}],
      ["fields all", { fields: "all" }],
      ["detailed", { response_format: "detailed" }],
      ["a field list that leaves them out", { fields: "url,response_time" }],
    ])("drops the values from the response: %s", async (_label, extra) => {
      const harness = await connect({ respond: columnsFor });
      const result = await harness.call("sn_query", { table: "syslog_transaction", ...extra });
      expect(result.isError).toBeUndefined();
      const text = fullTextOf(result);
      expect(text).not.toContain(CANARY);
      expect(text).not.toMatch(/session_id|glide_session_id|jsessionid|session_key|cometd_session_id/u);
      // A wildcard selection resolves to the table's columns, minus the session identifiers.
      const read = harness.requests.find((request) => request.path.endsWith("/syslog_transaction"));
      const sent = (read?.params?.sysparm_fields ?? "").split(",");
      expect(sent).not.toEqual(expect.arrayContaining(["session"]));
      for (const field of ["session", "session_id", "glide_session_id", "cometd_session_id", "jsessionid", "session_key"]) {
        expect(sent, field).not.toContain(field);
      }
      if (extra.fields === "all" || extra.response_format === "detailed") {
        expect(sent).toEqual(expect.arrayContaining(["url", "response_time", "session_wait_time", "id"]));
        expect(text).toContain("/incident.do");
        expect(text).toContain("session_wait_time");
      }
    });

    it("drops the values from sn_get, and from a sn_batch dry run", async () => {
      const harness = await connect({
        respond: (request) =>
          columnsFor(request) ?? (request.path.endsWith(`/syslog_transaction/${SYS_ID}`) ? { result: ROW } : undefined),
      });
      const got = await harness.call("sn_get", { table: "syslog_transaction", sys_id: SYS_ID, fields: "all" });
      expect(got.isError, textOf(got)).toBeUndefined();
      expect(fullTextOf(got)).not.toContain(CANARY);
      const batch = await harness.call("sn_batch", {
        table: "syslog_transaction",
        action: "update",
        structured_query: { filter: { type: "equality", field: "url", operator: "eq", value: "/incident.do" } },
        fields: { description: "x" },
        confirm: false,
      });
      expect(fullTextOf(batch)).not.toContain(CANARY);
    });

    it("sends only readable columns when it names them", async () => {
      const harness = await connect();
      const result = await harness.call("sn_query", { table: "syslog_transaction", fields: "url,session_wait_time" });
      expect(result.isError).toBeUndefined();
      const read = harness.requests.find((request) => request.path.endsWith("/syslog_transaction"));
      expect(read?.params?.sysparm_fields).toBe("url,session_wait_time");
    });
  });

  describe("filters, ordering and grouping", () => {
    it.each(["session", "session_id", "glide_session_id"])(
      "a structured filter or order_by on %s is refused",
      async (field) => {
        const harness = await connect();
        refused(
          await harness.call("sn_query", {
            table: "syslog_transaction",
            structured_query: { filter: { type: "equality", field, operator: "eq", value: "x" } },
          }),
          harness,
          `filter ${field}`
        );
        refused(
          await harness.call("sn_query", {
            table: "syslog_transaction",
            structured_query: { order_by: [{ field }] },
          }),
          harness,
          `order_by ${field}`
        );
        refused(
          await harness.call("sn_query", { table: "syslog_transaction", orderby: field }),
          harness,
          `orderby ${field}`
        );
      }
    );

    it("a filter or order_by on an ordinary column, and on session_wait_time, still works", async () => {
      const harness = await connect({ respond: columnsFor });
      for (const field of ["url", "session_wait_time"]) {
        const result = await harness.call("sn_query", {
          table: "syslog_transaction",
          structured_query: { filter: { type: "equality", field, operator: "eq", value: "x" }, order_by: [{ field }] },
        });
        expect(result.isError, `${field}: ${textOf(result)}`).toBeUndefined();
      }
    });

    it("sn_aggregate refuses the field and group_by", async () => {
      const harness = await connect();
      for (const field of ["session_id", "session"]) {
        refused(
          await harness.call("sn_aggregate", { table: "syslog_transaction", type: "MAX", field }),
          harness,
          `field ${field}`
        );
        refused(
          await harness.call("sn_aggregate", { table: "syslog_transaction", type: "COUNT", group_by: field }),
          harness,
          `group_by ${field}`
        );
      }
      const ordinary = await harness.call("sn_aggregate", {
        table: "syslog_transaction",
        type: "COUNT",
        group_by: "session_type",
      });
      expect(ordinary.isError).toBeUndefined();
    });

    it("sn_batch refuses a filter and a written field", async () => {
      const harness = await connect();
      refused(
        await harness.call("sn_batch", {
          table: "syslog_transaction",
          action: "update",
          structured_query: { filter: { type: "equality", field: "session_id", operator: "eq", value: "x" } },
          fields: { description: "x" },
          confirm: false,
        }),
        harness,
        "batch filter"
      );
      refused(
        await harness.call("sn_batch", {
          table: "syslog_transaction",
          action: "update",
          structured_query: { filter: { type: "equality", field: "url", operator: "eq", value: "x" } },
          fields: { session_id: "x" },
          confirm: false,
        }),
        harness,
        "batch write"
      );
    });
  });

  describe("a raw encoded query allowed by an explicit rule", () => {
    const rule = {
      tool: "sn_query",
      table: "syslog_transaction",
      maxLength: 256,
      maxTerms: 4,
      fields: ["url", "response_time"],
      operators: ["="],
      maxLimit: 50,
      maxOffset: 100,
      maxResponseBytes: 100_000,
    } as const;

    it("still reaches a field the rule lists", async () => {
      const harness = await connect({ encodedQueryAccess: { rules: [rule] } });
      const result = await harness.call("sn_query", { table: "syslog_transaction", query: "url=/x", limit: 5, fields: "url" });
      expect(result.isError, textOf(result)).toBeUndefined();
    });

    it("refuses a session column the rule does not list, in the query, the order and the output", async () => {
      const harness = await connect({ encodedQueryAccess: { rules: [rule] } });
      refused(
        await harness.call("sn_query", { table: "syslog_transaction", query: "session_id=x", limit: 5, fields: "url" }),
        harness,
        "raw query"
      );
      refused(
        await harness.call("sn_query", { table: "syslog_transaction", query: "url=/x", orderby: "session_id", limit: 5, fields: "url" }),
        harness,
        "raw order"
      );
      refused(
        await harness.call("sn_query", { table: "syslog_transaction", query: "url=/x", limit: 5, fields: "session_id" }),
        harness,
        "raw output"
      );
    });

    it("cannot be written to list one: the rule is refused when it is created", () => {
      for (const field of ["session", "session_id", "glide_session_id"]) {
        expect(() =>
          createEncodedQueryAccessPolicy({ rules: [{ ...rule, fields: ["url", field] }] })
        ).toThrow();
      }
      expect(() =>
        createEncodedQueryAccessPolicy({ rules: [{ ...rule, fields: ["url", "session_type"] }] })
      ).not.toThrow();
    });
  });

  describe("writes", () => {
    it.each(["session", "session_id", "glide_session_id", "session_key"])(
      "sn_create and sn_update refuse %s",
      async (field) => {
        const harness = await connect();
        refused(
          await harness.call("sn_create", { table: "u_widget", fields: { [field]: "x", name: "y" } }),
          harness,
          `create ${field}`
        );
        refused(
          await harness.call("sn_update", { table: "u_widget", sys_id: SYS_ID, fields: { [field]: "x" } }),
          harness,
          `update ${field}`
        );
        expect(harness.serviceNowClient.post).not.toHaveBeenCalled();
        expect(harness.serviceNowClient.patch).not.toHaveBeenCalled();
      }
    );

    it("still writes session_type and an ordinary column", async () => {
      const harness = await connect();
      const created = await harness.call("sn_create", {
        table: "u_widget",
        fields: { session_type: "x", name: "y" },
      });
      expect(created.isError, textOf(created)).toBeUndefined();
      expect(harness.serviceNowClient.post).toHaveBeenCalled();
    });
  });

  describe("a profile's field policy that lists one", () => {
    const fieldPolicy = {
      syslog_transaction: {
        readable: ["sys_id", "url", "session", "session_id", "glide_session_id"],
        writable: ["session", "session_id", "url"],
      },
      u_widget: { readable: ["sys_id", "session_id"], writable: ["session_id", "name"] },
    };

    it("does not open it for a named read or a filter", async () => {
      const harness = await connect({ fieldPolicy });
      for (const field of ["session", "session_id", "glide_session_id"]) {
        refused(await harness.call("sn_query", { table: "syslog_transaction", fields: field }), harness, `read ${field}`);
        refused(
          await harness.call("sn_query", {
            table: "syslog_transaction",
            structured_query: { filter: { type: "equality", field, operator: "eq", value: "x" } },
          }),
          harness,
          `filter ${field}`
        );
      }
    });

    it("does not return it under fields all, or by default", async () => {
      const harness = await connect({ fieldPolicy });
      for (const extra of [{ fields: "all" }, {}, { response_format: "detailed" as const }]) {
        const result = await harness.call("sn_query", { table: "syslog_transaction", ...extra });
        expect(result.isError, JSON.stringify(extra)).toBeUndefined();
        expect(fullTextOf(result), JSON.stringify(extra)).not.toContain(CANARY);
        const read = harness.requests.at(-1);
        expect(read?.params?.sysparm_fields ?? "", JSON.stringify(extra)).not.toMatch(/session/u);
      }
    });

    it("does not open it for a write", async () => {
      const harness = await connect({ fieldPolicy });
      refused(
        await harness.call("sn_update", { table: "syslog_transaction", sys_id: SYS_ID, fields: { session_id: "x" } }),
        harness,
        "write"
      );
      refused(
        await harness.call("sn_create", { table: "u_widget", fields: { session_id: "x", name: "y" } }),
        harness,
        "create"
      );
    });
  });

  describe("a database view that joins a table under a column prefix", () => {
    const lookup = {
      dictionary: [{ name: "sys_user", element: "user_password", internal_type: "password" }],
      parents: {},
      absent: ["u_tx_view"],
      views: { u_tx_view: [{ table: "syslog_transaction", prefix: "tx" }] },
    };
    const viewRow = { sys_id: SYS_ID, tx_url: "/incident.do", tx_session: CANARY, tx_jsessionid: CANARY, tx_session_id: CANARY };
    const viewColumns = ["sys_id", "tx_url", "tx_session", "tx_jsessionid", "tx_session_id"].map((element) => ({
      element,
      internal_type: "string",
    }));
    const connectView = () =>
      connect({
        tableAccess: { readTables: ["*"], targets: [] },
        fieldTypeLoader: "real",
        lookup,
        rows: [viewRow],
        respond: (request) =>
          request.path === "/api/now/table/sys_dictionary" && request.params?.sysparm_query?.startsWith("nameIN") === true
            ? { result: viewColumns }
            : undefined,
      });

    it.each(["tx_session", "tx_jsessionid", "tx_session_id"])("refuses %s by name, as a field and as a filter", async (field) => {
      const harness = await connectView();
      const named = await harness.call("sn_query", { table: "u_tx_view", fields: field });
      expect(named.isError, field).toBe(true);
      const filtered = await harness.call("sn_query", {
        table: "u_tx_view",
        structured_query: { filter: { type: "equality", field, operator: "eq", value: "x" } },
      });
      expect(filtered.isError, field).toBe(true);
      expect(fullTextOf(named) + fullTextOf(filtered)).not.toContain(CANARY);
      // Only metadata lookups were made.
      for (const request of harness.requests) {
        expect(request.path, field).toMatch(/\/(sys_dictionary|sys_db_object|sys_db_view_table)$/u);
      }
    });

    it("drops the prefixed columns from fields all and keeps the others", async () => {
      const harness = await connectView();
      const result = await harness.call("sn_query", { table: "u_tx_view", fields: "all" });
      expect(result.isError, textOf(result)).toBeUndefined();
      expect(fullTextOf(result)).not.toContain(CANARY);
      expect(fullTextOf(result)).toContain("/incident.do");
      const read = harness.requests.find((request) => request.path.endsWith("/u_tx_view"));
      const sent = (read?.params?.sysparm_fields ?? "").split(",");
      expect(sent).toContain("tx_url");
      for (const field of ["tx_session", "tx_jsessionid", "tx_session_id"]) expect(sent, field).not.toContain(field);
    });
  });

  describe("columns that are not session identifiers", () => {
    it("syslog_transaction's other columns behave as before", async () => {
      const harness = await connect();
      const result = await harness.call("sn_query", {
        table: "syslog_transaction",
        fields: "url,response_time,session_wait_time",
      });
      expect(result.isError).toBeUndefined();
      expect(fullTextOf(result)).toContain("/incident.do");
    });

    it("incident reads and writes are unchanged", async () => {
      const harness = await connect();
      expect((await harness.call("sn_query", { table: "incident", fields: "number,short_description" })).isError).toBeUndefined();
      expect(
        (await harness.call("sn_update", { table: "incident", sys_id: SYS_ID, fields: { short_description: "x" } })).isError
      ).toBeUndefined();
    });
  });
});
