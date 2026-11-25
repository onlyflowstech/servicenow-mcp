/**
 * Read and write tools hide fields by dictionary type, not only by name.
 *
 * Every test runs the real dispatcher (in-process MCP server and client) over
 * a recording double of the ServiceNow client. The fixture dictionary types
 * fields whose names the sensitive-name check misses as `password` or
 * `password2`, and every row the double returns carries a marker string in
 * those fields, in each display shape the Table API uses: a plain value,
 * `{value, display_value, link}`, and the `sysparm_display_value=all` pair.
 * Display values are treated as secret as the stored value, and are never
 * returned, so the whole field must go, never just its `value`. Synthetic data
 * only.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ServiceNowClient } from "../src/client.js";
import type { ServiceNowConfig } from "../src/config.js";
import { isCredentialTable } from "../src/credential-tables.js";
import type { ExecutionContextDependencies } from "../src/execution-context.js";
import {
  fieldPolicyDenialMessage,
  FieldPolicyError,
  isSensitiveFieldName,
  runWithFieldPolicyConfiguration,
} from "../src/field-policy.js";
import {
  classifyField,
  fieldTypesOptOutWarning,
  fieldTypesFromRows,
  hiddenTypedFields,
  loadFieldTypes,
  rowValueHidden,
  rowValueRule,
  runWithHiddenFieldScope,
  validateFieldTypesConfig,
  withoutFields,
} from "../src/hidden-values.js";
import { createCachedServiceNowOperations } from "../src/metadata-cache.js";
import { buildPolicyCard, renderPolicyCard } from "../src/policy-card.js";
import { ProfileManager } from "../src/profile-manager.js";
import { createMcpServer } from "../src/server.js";
import { createTableAccessPolicy } from "../src/table-policy.js";
import { createToolError, recordTrustedHttpStatus } from "../src/tool-error.js";
import { createEncodedQueryAccessPolicy } from "../src/encoded-query-policy.js";
import { createAtfExecutionPolicy } from "../src/atf-policy.js";
import { prepareSteps } from "../src/tools/atf-step-catalog.js";
import { registerServiceNowTools } from "../src/tools/index.js";
import type { ToolModuleLogger } from "../src/tools/tool-module.js";
import { echoFields } from "./fixtures/echo-fields.js";
import { fieldTypeAnswer, type FieldTypeFixture } from "./fixtures/field-types.js";

/** The name shapes the sensitive-name check misses. */
const MISSED = [
  "temppassword",
  "clientstate",
  "key",
  "passphrase",
  "otp",
  "answer",
  "secure_value",
  "shared_key",
] as const;

const SECRET = "SECRET-MARKER-7f3a";
const SYS_ID = "a".repeat(32);

const FIXTURE: FieldTypeFixture = {
  dictionary: [
    ...MISSED.map((element, index) => ({
      name: "u_vault",
      element,
      internal_type: index % 3 === 0 ? "password" : "password2",
    })),
    { name: "u_vault_child", element: "child_secret", internal_type: "password2" },
    { name: "sys_user", element: "user_password", internal_type: "password" },
  ],
  parents: { u_vault_child: ["u_vault"] },
  absent: ["u_vault_view", "u_ghost"],
  views: { u_vault_view: [{ table: "u_vault", prefix: "v" }] },
};

const TABLES = ["u_vault", "u_vault_child", "u_vault_view", "u_ghost", "sys_properties", "incident"];

/** Display shapes of one value, keyed by the field that carries it. */
function shaped(field: string, index: number): unknown {
  const secret = `${SECRET}-${field}`;
  switch (index % 3) {
    case 0:
      return secret;
    case 1:
      return { value: secret, display_value: secret, link: `https://x/${secret}` };
    default:
      return { display_value: secret, value: secret };
  }
}

/** A u_vault row: ordinary fields plus every hidden-typed field, in all shapes. */
function vaultRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const row: Record<string, unknown> = {
    sys_id: SYS_ID,
    name: "vault-one",
    short_description: "ordinary",
    ...extra,
  };
  MISSED.forEach((field, index) => {
    row[field] = shaped(field, index);
  });
  // A camel-cased key for a lower-case element is the same field.
  row.clientState = shaped("clientState", 1);
  return row;
}

interface Recorded {
  readonly path: string;
  readonly params: Record<string, string>;
}

interface HarnessOptions {
  readonly fieldTypes?: FieldTypeFixture | "unavailable";
  readonly dictionary?: "required" | "not_required";
  readonly rows?: (path: string, params: Record<string, string>) => unknown[];
  readonly writeResult?: Record<string, unknown>;
  /** `null`: the profile states no cache (under NODE_ENV=test, a bare passthrough). */
  readonly metadataCache?: NonNullable<ServiceNowConfig["metadataCache"]> | null;
  readonly instance?: string;
  /** Holds every field-type lookup read open this long. */
  readonly lookupDelayMs?: number;
}

interface Harness {
  readonly client: Client;
  readonly reads: Recorded[];
  readonly writes: { method: string; path: string; body: unknown }[];
  readonly warnings: string[];
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; data: unknown }>;
}

const open: Array<{ client: Client; close: () => Promise<void> }> = [];
let instanceCounter = 0;

afterEach(async () => {
  for (const entry of open.splice(0)) await entry.close();
});

async function harness(options: HarnessOptions = {}): Promise<Harness> {
  instanceCounter += 1;
  const config: ServiceNowConfig = {
    instance: options.instance ?? `https://field-types-${instanceCounter}.service-now.com`,
    user: "field-types-user",
    password: "unused-test-placeholder",
    displayValue: "true",
    relDepth: 3,
    // The memo lives in the metadata cache's scope, so most tests turn the
    // cache on; the type step itself runs either way.
    ...(options.metadataCache === null ? {} : { metadataCache: options.metadataCache ?? { smallReadBytes: 0 } }),
  };
  const reads: Recorded[] = [];
  const writes: { method: string; path: string; body: unknown }[] = [];
  const warnings: string[] = [];
  const fixture = options.fieldTypes ?? FIXTURE;
  const getWithMeta = vi.fn(async (path: string, params: Record<string, string> = {}) => {
    reads.push({ path, params });
    if (fixture === "unavailable" && /sys_dictionary|sys_db_object|sys_db_view_table/u.test(path)) {
      // As the client issues a 403: a trusted error with its status recorded.
      throw recordTrustedHttpStatus(createToolError("authorization", "retry_after_correction"), 403);
    }
    const typed = fixture === "unavailable" ? undefined : fieldTypeAnswer(path, params, fixture);
    if (typed && options.lookupDelayMs !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, options.lookupDelayMs));
    }
    if (typed) return typed;
    const rows = (options.rows?.(path, params) ?? [vaultRow()]).map((row) =>
      echoFields(row as Record<string, unknown>, params)
    );
    // A read by sys_id answers one record, as the Table API does.
    const single = /^\/api\/now\/table\/[a-z_]+\/[0-9a-f]{32}$/u.test(path);
    return {
      data: { result: single ? rows[0] : rows },
      status: 200,
      headers: new Headers(),
    };
  });
  const result = (method: string) =>
    vi.fn(async (path: string, body?: unknown) => {
      writes.push({ method, path, body });
      return { result: options.writeResult ?? vaultRow() };
    });
  const serviceNowClient = {
    getWithMeta,
    get: vi.fn(async (path: string, params: Record<string, string> = {}) => (await getWithMeta(path, params)).data),
    post: result("post"),
    patch: result("patch"),
    put: result("put"),
    delete: vi.fn(async () => ({ status: 204 })),
  } as unknown as ServiceNowClient;
  const profileManager = {
    getProfile: vi.fn(() => ({
      instance: config.instance,
      username: config.user,
      credential: "env:FIELD_TYPES_TEST_SECRET_IS_NEVER_READ",
      authType: "basic" as const,
    })),
    getConfig: vi.fn(() => config),
    getClient: vi.fn(() => serviceNowClient),
  } as unknown as ProfileManager;
  const tableAccess = createTableAccessPolicy({
    readTables: TABLES,
    writeTables: ["u_vault", "sys_properties"],
    targets: TABLES.map((table) => ({
      table,
      kind: "canonical" as const,
      tools: ["sn_query", "sn_get", "sn_aggregate", "sn_create", "sn_update", "sn_batch"],
      closureComplete: true,
      relatedTables: [table],
    })),
  });
  const executionContext: ExecutionContextDependencies = {
    requestMetadataProvider: {
      resolve: ({ requestId }) => ({
        correlationId: `field-types-${String(requestId)}`,
        identity: { ownerId: "owner", clientId: "client" },
      }),
    },
    effectivePolicyProvider: {
      resolve: () => ({
        id: "field-types",
        revision: "test",
        tableAccess,
        ...(options.dictionary === undefined ? {} : { fieldTypes: { dictionary: options.dictionary } }),
      }),
    },
    auditSink: { write: () => {}, writePreContext: () => {} },
  };
  const logger: ToolModuleLogger = {
    write: (entry) => {
      if (entry.level === "warn") warnings.push(entry.event);
    },
  };
  const server = await createMcpServer({
    dependencies: { profileManager, executionContext },
    register: (surface, dependencies) =>
      registerServiceNowTools(surface, dependencies.profileManager, dependencies.executionContext, logger),
  });
  const client = new Client({ name: "field-types-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  open.push({
    client,
    close: async () => {
      await client.close();
      if (server.isConnected()) await server.close();
    },
  });
  return {
    client,
    reads,
    writes,
    warnings,
    async call(name, args) {
      const response = await client.callTool({ name, arguments: { profile: "p", ...args } });
      const text = (response.content as Array<{ type: string; text?: string }>)
        .map((part) => part.text ?? "")
        .join("\n");
      return {
        text: `${text}\n${JSON.stringify(response.structuredContent ?? null)}`,
        isError: response.isError === true,
        data: (response.structuredContent as { data?: unknown } | undefined)?.data,
      };
    },
  };
}

/** Reads of the record tables, not the field-type lookup. */
function tableReads(h: Harness, table: string): Recorded[] {
  return h.reads.filter((read) => read.path.startsWith(`/api/now/table/${table}`));
}

const SENSITIVE_MESSAGE = fieldPolicyDenialMessage(new FieldPolicyError("sensitive_field"));

function expectNoSecret(text: string, extra: readonly string[] = []): void {
  expect(text).not.toContain(SECRET);
  for (const field of [...MISSED, "clientState", ...extra]) {
    expect(text).not.toMatch(new RegExp(`"${field}"\\s*:`, "u"));
  }
}

describe("fixture", () => {
  it("uses names the sensitive-name check misses", () => {
    for (const field of MISSED) expect(isSensitiveFieldName(field), field).toBe(false);
  });
});

describe("sn_query", () => {
  it("refuses a hidden-typed field by name, with the sensitive-name message, before any table read", async () => {
    const h = await harness();
    for (const field of MISSED) {
      const result = await h.call("sn_query", { table: "u_vault", fields: `name,${field}` });
      expect(result.isError, field).toBe(true);
      expect(result.text).toContain(SENSITIVE_MESSAGE);
      // Oracle-free: the field is not named, and the text equals a name denial.
      expect(result.text).not.toContain(`"${field}"`);
    }
    expect(tableReads(h, "u_vault")).toHaveLength(0);
  });

  it("drops hidden-typed fields from fields=all, never asking for them, in every display shape", async () => {
    const h = await harness({
      rows: (path) =>
        path === "/api/now/table/sys_dictionary"
          ? [...MISSED, "name", "short_description", "sys_id"].map((element) => ({ element }))
          : [vaultRow()],
    });
    const result = await h.call("sn_query", { table: "u_vault", fields: "all" });
    expect(result.isError, result.text).toBe(false);
    expectNoSecret(result.text);
    expect(result.text).toContain("vault-one");
    const read = tableReads(h, "u_vault").at(-1)!;
    const requested = read.params.sysparm_fields!.split(",");
    for (const field of MISSED) expect(requested).not.toContain(field);
  });

  it("drops them from the detailed and default projections", async () => {
    const h = await harness();
    for (const args of [{ response_format: "detailed" }, {}]) {
      const result = await h.call("sn_query", { table: "u_vault", ...args });
      expect(result.isError, result.text).toBe(false);
      expectNoSecret(result.text);
    }
  });

  it("drops inherited fields on a child table and view columns on a database view", async () => {
    const h = await harness({
      rows: () => [vaultRow({ child_secret: shaped("child_secret", 1), v_key: shaped("v_key", 2) })],
    });
    const child = await h.call("sn_query", { table: "u_vault_child", fields: "child_secret" });
    expect(child.text).toContain(SENSITIVE_MESSAGE);
    const inherited = await h.call("sn_query", { table: "u_vault_child", fields: "key" });
    expect(inherited.text).toContain(SENSITIVE_MESSAGE);
    const view = await h.call("sn_query", { table: "u_vault_view", fields: "v_key" });
    expect(view.text).toContain(SENSITIVE_MESSAGE);
    const viewAll = await h.call("sn_query", { table: "u_vault_view", response_format: "detailed" });
    expect(viewAll.isError, viewAll.text).toBe(false);
    expect(viewAll.text).not.toContain(`${SECRET}-v_key`);
    const childAll = await h.call("sn_query", { table: "u_vault_child", response_format: "detailed" });
    expect(childAll.isError, childAll.text).toBe(false);
    expectNoSecret(childAll.text, ["child_secret"]);
  });

  it("refuses a hidden-typed field as an order, filter or structured order field", async () => {
    const h = await harness();
    for (const args of [
      { orderby: "-passphrase" },
      { structured_query: { filter: { type: "text", field: "otp", operator: "starts_with", value: "1" } } },
      { structured_query: { order_by: [{ field: "shared_key", direction: "asc" }] } },
    ]) {
      const result = await h.call("sn_query", { table: "u_vault", fields: "name", ...args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    expect(tableReads(h, "u_vault")).toHaveLength(0);
  });
});

describe("sn_get", () => {
  it("refuses a hidden field and drops every hidden field from the record", async () => {
    const h = await harness();
    const denied = await h.call("sn_get", { table: "u_vault", sys_id: SYS_ID, fields: "answer" });
    expect(denied.text).toContain(SENSITIVE_MESSAGE);
    for (const args of [{}, { fields: "all" }, { response_format: "detailed" }]) {
      const result = await h.call("sn_get", { table: "u_vault", sys_id: SYS_ID, ...args });
      expect(result.isError, result.text).toBe(false);
      expectNoSecret(result.text);
    }
  });
});

describe("sn_aggregate", () => {
  it("refuses a hidden field as the aggregate field or the group-by field", async () => {
    const h = await harness();
    const max = await h.call("sn_aggregate", { table: "u_vault", type: "MAX", field: "otp" });
    expect(max.text).toContain(SENSITIVE_MESSAGE);
    const grouped = await h.call("sn_aggregate", { table: "u_vault", type: "COUNT", group_by: "secure_value" });
    expect(grouped.text).toContain(SENSITIVE_MESSAGE);
    expect(h.reads.some((read) => read.path.startsWith("/api/now/stats/"))).toBe(false);
  });
});

describe("writes", () => {
  it("refuses a hidden-typed write key on sn_create, sn_update and sn_batch", async () => {
    const h = await harness();
    const create = await h.call("sn_create", { table: "u_vault", fields: { name: "x", key: "y" } });
    expect(create.text).toContain(SENSITIVE_MESSAGE);
    const update = await h.call("sn_update", { table: "u_vault", sys_id: SYS_ID, fields: { passphrase: "y" } });
    expect(update.text).toContain(SENSITIVE_MESSAGE);
    const batch = await h.call("sn_batch", {
      table: "u_vault",
      action: "update",
      structured_query: { filter: { type: "equality", field: "name", operator: "eq", value: "x" } },
      fields: { answer: "y" },
    });
    expect(batch.text).toContain(SENSITIVE_MESSAGE);
    expect(h.writes).toHaveLength(0);
  });

  it("drops hidden-typed fields from the record sn_create and sn_update return", async () => {
    const h = await harness();
    const create = await h.call("sn_create", { table: "u_vault", fields: { name: "x" } });
    expect(create.isError, create.text).toBe(false);
    expectNoSecret(create.text);
    const update = await h.call("sn_update", { table: "u_vault", sys_id: SYS_ID, fields: { name: "x" } });
    expect(update.isError, update.text).toBe(false);
    expectNoSecret(update.text);
  });

  it("keeps hidden fields out of an sn_batch dry run and refuses them as its filter", async () => {
    const h = await harness();
    const dry = await h.call("sn_batch", {
      table: "u_vault",
      action: "delete",
      structured_query: { filter: { type: "equality", field: "name", operator: "eq", value: "vault-one" } },
    });
    expect(dry.isError, dry.text).toBe(false);
    expectNoSecret(dry.text);
    for (const read of tableReads(h, "u_vault")) {
      for (const field of MISSED) expect(read.params.sysparm_fields ?? "").not.toContain(field);
    }
    const filtered = await h.call("sn_batch", {
      table: "u_vault",
      action: "delete",
      structured_query: { filter: { type: "equality", field: "key", operator: "eq", value: "1" } },
    });
    expect(filtered.isError).toBe(true);
  });
});

describe("sys_properties", () => {
  const properties = [
    { sys_id: "1".repeat(32), name: "p.plain", value: `${SECRET}-plain-ok`, type: "string" },
    { sys_id: "2".repeat(32), name: "p.secret2", value: `${SECRET}-p2`, type: "password2" },
    { sys_id: "3".repeat(32), name: "p.secret", value: `${SECRET}-p1`, type: { value: "password", display_value: "password" } },
    { sys_id: "4".repeat(32), name: "p.untyped", value: `${SECRET}-untyped` },
    { sys_id: "5".repeat(32), name: "p.unknown", value: `${SECRET}-unknown`, type: "Password (2 Way Encrypted)" },
    { sys_id: "6".repeat(32), name: "p.flag", value: { value: "true", display_value: "true" }, type: { value: "true|false", display_value: "true | false" } },
  ];

  it("always fetches type and shows value only for a known non-secret type", async () => {
    const h = await harness({ rows: () => properties.map((row) => ({ ...row })) });
    const result = await h.call("sn_query", { table: "sys_properties", fields: "name,value" });
    expect(result.isError, result.text).toBe(false);
    const read = tableReads(h, "sys_properties").at(-1)!;
    expect(read.params.sysparm_fields!.split(",")).toEqual(expect.arrayContaining(["name", "value", "type"]));
    expect(result.text).toContain(`${SECRET}-plain-ok`);
    for (const hidden of ["p2", "p1", "untyped", "unknown"]) {
      expect(result.text).not.toContain(`${SECRET}-${hidden}`);
    }
    const rows = (result.data as { results: Record<string, unknown>[] }).results;
    expect(rows.find((row) => row.name === "p.flag")?.value).toBeDefined();
    // The type was fetched for the rule, not asked for: it is not returned.
    for (const row of rows) expect(row).not.toHaveProperty("type");
  });

  it("applies the rule to a detailed read and to the write echo", async () => {
    const h = await harness({
      rows: () => properties.map((row) => ({ ...row })),
      writeResult: { ...properties[1]! },
    });
    const detailed = await h.call("sn_query", { table: "sys_properties", response_format: "detailed" });
    expect(detailed.isError, detailed.text).toBe(false);
    expect(detailed.text).not.toContain(`${SECRET}-p2`);
    const update = await h.call("sn_update", { table: "sys_properties", sys_id: "2".repeat(32), fields: { description: "d" } });
    expect(update.isError, update.text).toBe(false);
    expect(update.text).not.toContain(`${SECRET}-p2`);
  });

  it("refuses value as a filter, order, aggregate or group-by field", async () => {
    const h = await harness({ rows: () => properties.map((row) => ({ ...row })) });
    for (const [tool, args] of [
      ["sn_query", { orderby: "value", fields: "name" }],
      ["sn_query", { fields: "name", structured_query: { filter: { type: "text", field: "value", operator: "starts_with", value: "a" } } }],
      ["sn_aggregate", { type: "COUNT", group_by: "value" }],
      ["sn_aggregate", { type: "MAX", field: "value" }],
    ] as const) {
      const result = await h.call(tool, { table: "sys_properties", ...args });
      expect(result.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
    }
  });
});

const OPT_OUT = 'set "fieldTypes": { "dictionary": "not_required" } on this profile to hide fields by name only.';
/** The refusal when the instance refuses the sys_dictionary read with a 403. */
const REFUSED_403 =
  "Field types could not be read: the instance refused the sys_dictionary read (HTTP 403), so password-type " +
  "fields can't be told apart and no values are returned. Grant the integration user read access to " +
  `sys_dictionary and sys_db_object, or ${OPT_OUT}`;
const parentChainText = (clause: string, remedy: string) =>
  `Field types for "u_vault_child" could not be confirmed: ${clause}. No values were returned. ${remedy}`;
const GRANT_CHAIN = `Grant the integration user read access to sys_db_object, or ${OPT_OUT}`;
const OPT_OUT_ALONE = `Set ${OPT_OUT.slice(4)}`;

describe("unavailable field types", () => {
  it("refuses every field-policy tool with the refusal's cause and reads no record", async () => {
    const h = await harness({ fieldTypes: "unavailable" });
    for (const [tool, args] of [
      ["sn_query", { table: "incident", fields: "number" }],
      ["sn_get", { table: "incident", sys_id: SYS_ID }],
      ["sn_aggregate", { table: "incident", type: "COUNT" }],
      ["sn_create", { table: "u_vault", fields: { name: "x" } }],
      ["sn_update", { table: "u_vault", sys_id: SYS_ID, fields: { name: "x" } }],
    ] as const) {
      const result = await h.call(tool, args);
      expect(result.isError, tool).toBe(true);
      expect(result.text).toContain(REFUSED_403);
      // The instance refused a read: not a decision of this server's policy.
      expect(result.text).not.toContain("Access denied by policy");
    }
    expect(tableReads(h, "incident")).toHaveLength(0);
    expect(h.writes).toHaveLength(0);
  });

  it("refuses a table that does not exist, and says so", async () => {
    const h = await harness({ rows: () => [] });
    const result = await h.call("sn_query", { table: "u_ghost", fields: "name" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(
      'Table "u_ghost" does not exist on this instance: sys_db_object has no row for it. Check the table name.'
    );
    expect(result.text).not.toContain("Access denied by policy");
    expect(tableReads(h, "u_ghost")).toHaveLength(0);
  });

  it("falls back to name-only hiding under the opt-out, and warns", async () => {
    const h = await harness({ fieldTypes: "unavailable", dictionary: "not_required" });
    const result = await h.call("sn_query", { table: "u_vault", fields: "name,key" });
    expect(result.isError, result.text).toBe(false);
    // Name-only: the type-hidden `key` is returned, a sensitive name is not.
    expect(result.text).toContain(`${SECRET}-key`);
    const named = await h.call("sn_query", { table: "u_vault", fields: "api_key" });
    expect(named.text).toContain(SENSITIVE_MESSAGE);
    expect(h.warnings).toContain("field_types.names_only");
  });

  it("still hides by type under the opt-out when the types can be read", async () => {
    const h = await harness({ dictionary: "not_required" });
    const result = await h.call("sn_query", { table: "u_vault", fields: "key" });
    expect(result.text).toContain(SENSITIVE_MESSAGE);
    expect(h.warnings).toHaveLength(0);
  });
});

describe("a child table whose parent link cannot be read", () => {
  // u_vault_child inherits every hidden-typed field of u_vault. Its own row is
  // readable; what the account sees of the link to u_vault varies.
  const levels = Array.from({ length: 11 }, (_, index) => `u_vault_level_${index + 1}`);
  const cases: Record<string, FieldTypeFixture> = {
    "no sys_db_object row": { ...FIXTURE, absent: [...FIXTURE.absent, "u_vault_child"] },
    "an empty parent link": { ...FIXTURE, hiddenRows: ["u_vault"], withoutParentLinks: ["u_vault_child"] },
    "a parent reference with no name": { ...FIXTURE, hiddenRows: ["u_vault"] },
    "a parent name with no reference": { ...FIXTURE, withoutParentLinks: ["u_vault_child"] },
    "a chain longer than 12 tables": { ...FIXTURE, parents: { u_vault_child: [...levels, "u_vault"] } },
  };
  /** What each case is refused with: a missing row is a table that does not exist; the rest name the gap. */
  const refusals: Record<string, string> = {
    "no sys_db_object row":
      'Table "u_vault_child" does not exist on this instance: sys_db_object has no row for it. Check the table name.',
    "an empty parent link": parentChainText(
      'the parent table of "u_vault_child" could not be read (the instance did not return its name to the integration user)',
      GRANT_CHAIN
    ),
    "a parent reference with no name": parentChainText(
      'the parent table of "u_vault_child" could not be read (the instance did not return its name to the integration user)',
      GRANT_CHAIN
    ),
    "a parent name with no reference": parentChainText(
      'the parent table of "u_vault_child" could not be read (the instance did not return its name to the integration user)',
      GRANT_CHAIN
    ),
    "a chain longer than 12 tables": parentChainText("its table hierarchy is more than 12 tables deep", OPT_OUT_ALONE),
  };
  const reads = [
    ["sn_query", { table: "u_vault_child", fields: "name,key" }],
    ["sn_query", { table: "u_vault_child", fields: "all" }],
    ["sn_query", { table: "u_vault_child", response_format: "detailed" }],
    ["sn_get", { table: "u_vault_child", sys_id: SYS_ID }],
    ["sn_get", { table: "u_vault_child", sys_id: SYS_ID, fields: "all" }],
  ] as const;

  it("hides the inherited fields when the chain is complete, up to 12 tables", async () => {
    for (const fixture of [FIXTURE, { ...FIXTURE, parents: { u_vault_child: [...levels.slice(0, 10), "u_vault"] } }]) {
      const h = await harness({ fieldTypes: fixture });
      const named = await h.call("sn_query", { table: "u_vault_child", fields: "name,key" });
      expect(named.text).toContain(SENSITIVE_MESSAGE);
      const all = await h.call("sn_get", { table: "u_vault_child", sys_id: SYS_ID });
      expect(all.isError, all.text).toBe(false);
      expectNoSecret(all.text);
    }
  });

  for (const [label, fixture] of Object.entries(cases)) {
    it(`refuses sn_query and sn_get on the child, reading no record, for ${label}`, async () => {
      const h = await harness({ fieldTypes: fixture });
      for (const [tool, args] of reads) {
        const result = await h.call(tool, args);
        expect(result.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
        expect(result.text).toContain(refusals[label]!);
        expect(result.text).not.toContain("Access denied by policy");
        expectNoSecret(result.text);
      }
      expect(tableReads(h, "u_vault_child")).toHaveLength(0);
      // The parent, where its own row is readable, still resolves and is read as usual.
      const parent = await h.call("sn_query", { table: "u_vault", fields: "name" });
      expect(parent.isError, parent.text).toBe((fixture.hiddenRows ?? []).includes("u_vault"));
    });
  }

  it("falls back to name-only hiding under the opt-out, and warns, as for unreadable types", async () => {
    const h = await harness({ fieldTypes: cases["a parent reference with no name"]!, dictionary: "not_required" });
    const result = await h.call("sn_query", { table: "u_vault_child", fields: "name,key" });
    expect(result.isError, result.text).toBe(false);
    expect(h.warnings).toContain("field_types.names_only");
  });

  describe("the incomplete verdict, kept for 30 seconds", () => {
    afterEach(() => {
      vi.useRealTimers();
    });
    const chainReads = (h: Harness) =>
      h.reads.filter(
        (read) => read.path === "/api/now/table/sys_db_object" && read.params.sysparm_query === "nameINu_vault_child,sys_db_object"
      );

    it("reads an incomplete chain once within the window, refusing every call, and again after it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-11-16T12:00:00Z"));
      const h = await harness({ fieldTypes: cases["a parent reference with no name"]! });
      for (let call = 0; call < 3; call += 1) {
        const result = await h.call("sn_query", { table: "u_vault_child", fields: "name,key" });
        expect(result.text).toContain(refusals["a parent reference with no name"]!);
      }
      expect(chainReads(h)).toHaveLength(1);
      vi.setSystemTime(new Date("2026-11-16T12:00:29Z"));
      expect((await h.call("sn_get", { table: "u_vault_child", sys_id: SYS_ID })).text).toContain(
        refusals["a parent reference with no name"]!
      );
      expect(chainReads(h)).toHaveLength(1);
      vi.setSystemTime(new Date("2026-11-16T12:00:31Z"));
      expect((await h.call("sn_query", { table: "u_vault_child", fields: "name" })).text).toContain(
        refusals["a parent reference with no name"]!
      );
      expect(chainReads(h)).toHaveLength(2);
      expect(tableReads(h, "u_vault_child")).toHaveLength(0);
    });

    it("is skipped by force_recache", async () => {
      const h = await harness({ fieldTypes: cases["a parent reference with no name"]! });
      await h.call("sn_query", { table: "u_vault_child", fields: "name" });
      const forced = await h.call("sn_query", { table: "u_vault_child", fields: "name", force_recache: true });
      expect(forced.text).toContain(refusals["a parent reference with no name"]!);
      expect(chainReads(h)).toHaveLength(2);
    });
  });
});

describe("no switch turns type hiding off", () => {
  it("still refuses and drops hidden-typed fields under NODE_ENV=test with no cache configured", async () => {
    expect(process.env.NODE_ENV).toBe("test");
    const h = await harness({ metadataCache: null });
    const named = await h.call("sn_query", { table: "u_vault", fields: "sys_id,secure_value,key" });
    expect(named.text).toContain(SENSITIVE_MESSAGE);
    const all = await h.call("sn_query", { table: "u_vault", response_format: "detailed" });
    expect(all.isError, all.text).toBe(false);
    expectNoSecret(all.text);
    // Without the memo the lookup costs its two reads on every call.
    const typeReads = h.reads.filter((read) => read.params.sysparm_query?.startsWith("internal_typeIN"));
    const chainReads = h.reads.filter(
      (read) => read.path.endsWith("/sys_db_object") && read.params.sysparm_query?.startsWith("nameIN")
    );
    expect(typeReads).toHaveLength(2);
    expect(chainReads).toHaveLength(2);
  });
});

describe("fields=all staleness", () => {
  it("drops a column its own dictionary read types as hidden, even when the type map predates it", async () => {
    const h = await harness({
      rows: (path) =>
        path === "/api/now/table/sys_dictionary"
          ? [
              { element: "name", internal_type: "string" },
              { element: "fresh_secret", internal_type: { value: "password2" } },
              { element: "sys_id", internal_type: "GUID" },
            ]
          : [vaultRow({ fresh_secret: `${SECRET}-fresh` })],
    });
    const result = await h.call("sn_query", { table: "u_vault", fields: "all" });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).not.toContain(`${SECRET}-fresh`);
    const read = tableReads(h, "u_vault").at(-1)!;
    expect(read.params.sysparm_fields!.split(",")).not.toContain("fresh_secret");
    expect(read.params.sysparm_fields!.split(",")).toContain("name");
  });
});

describe("load-time warning", () => {
  it("names the profiles that opted out, and nothing when none did", () => {
    expect(fieldTypesOptOutWarning([])).toBeUndefined();
    const text = fieldTypesOptOutWarning(["dev", "ops"])!;
    expect(text).toContain("WARNING: 2 profile(s)");
    expect(text).toContain('"dev", "ops"');
    expect(text).toContain("by name only");
  });

  it("lists exactly the opted-out profiles from the profile file", () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "field-types-warning-"));
    try {
      const configFilePath = path.join(directory, "config.json");
      const profile = (extra: Record<string, unknown>) => ({
        instance: "https://warn.service-now.com",
        authType: "basic",
        username: "u",
        credential: "env:FIELD_TYPES_WARNING_SECRET",
        ...extra,
      });
      fs.writeFileSync(
        configFilePath,
        JSON.stringify({
          version: 2,
          profiles: {
            strict: profile({}),
            explicit: profile({ fieldTypes: { dictionary: "required" } }),
            relaxed: profile({ fieldTypes: { dictionary: "not_required" } }),
          },
        }),
        { mode: 0o600 }
      );
      const manager = new ProfileManager({ configFilePath });
      expect(manager.getFieldTypesNotRequiredProfileNames()).toEqual(["relaxed"]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("cost", () => {
  it("reads the dictionary once per cache lifetime; a warm call makes no extra request", async () => {
    const h = await harness({ metadataCache: { ttlMs: 200, smallReadBytes: 0 } });
    const lookups = () =>
      h.reads.filter((read) => /sys_dictionary|sys_db_object|sys_db_view_table/u.test(read.path));
    await h.call("sn_query", { table: "u_vault", fields: "name" });
    expect(lookups().map((read) => read.path)).toEqual([
      "/api/now/table/sys_dictionary",
      "/api/now/table/sys_db_object",
    ]);
    // No watermark: the memo is the cache for these reads.
    expect(lookups().some((read) => read.params.sysparm_query === "ORDERBYDESCsys_updated_on")).toBe(false);
    for (let index = 0; index < 3; index += 1) {
      await h.call("sn_query", { table: "u_vault", fields: "name" });
    }
    expect(lookups()).toHaveLength(2);
    // A new table costs one chain read; the dictionary stays memoized.
    await h.call("sn_query", { table: "incident", fields: "number" });
    expect(lookups()).toHaveLength(3);
    // After the profile's cache TTL the lookup runs again.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await h.call("sn_query", { table: "u_vault", fields: "name" });
    expect(lookups()).toHaveLength(5);
  });

  it("20 concurrent cold calls share one dictionary read and one chain read", async () => {
    const h = await harness({ lookupDelayMs: 20 });
    const results = await Promise.all(
      Array.from({ length: 20 }, () => h.call("sn_query", { table: "u_vault", fields: "name,key" }))
    );
    for (const result of results) expect(result.text).toContain(SENSITIVE_MESSAGE);
    const lookups = h.reads.filter((read) => /sys_dictionary|sys_db_object/u.test(read.path));
    expect(lookups.map((read) => read.path).sort()).toEqual([
      "/api/now/table/sys_db_object",
      "/api/now/table/sys_dictionary",
    ]);
  });

  it("keeps the lookup out of the call's reported cache outcome", async () => {
    const h = await harness();
    const result = await h.call("sn_query", { table: "u_vault", fields: "name" });
    expect(result.text).not.toContain('"cache"');
  });
});

describe("hidden-values helper contract", () => {
  const ops = (answer: (path: string, params: Record<string, string>) => unknown) =>
    createCachedServiceNowOperations(
      {
        getWithMeta: async (path: string, params: Record<string, string> = {}) => {
          const data = answer(path, params);
          if (data instanceof Error) throw data;
          return { data, status: 200, headers: new Headers() };
        },
        get: async () => null,
        post: async () => null,
        patch: async () => null,
        delete: async () => ({ status: 204 }),
        postBinary: async () => null,
        getRaw: async () => {
          throw new Error("unused");
        },
      } as never,
      `hidden-values-${Math.random()}`,
      { smallReadBytes: 0 }
    );

  it("returns an explicit unavailable state, never an empty map", async () => {
    for (const answer of [
      () => new Error("403"),
      () => ({ result: [] }),
      () => ({ result: "nope" }),
      () => ({ result: Array.from({ length: 10_000 }, () => ({ name: "t", element: "e", internal_type: "password" })) }),
    ]) {
      const types = await loadFieldTypes(ops((path) => (path.includes("sys_dictionary") ? answer() : { result: [] })), ["incident"]);
      expect(types.state).toBe("unavailable");
      expect(hiddenTypedFields(types, "incident")).toBeUndefined();
      expect(classifyField(types, "incident", "number")).toBe("unknown_type");
    }
  });

  it("resolves dot-walks on the table they end at, and an unresolved hop as unknown", async () => {
    const types = await loadFieldTypes(
      ops((path, params) => fieldTypeAnswer(path, params, FIXTURE)?.data ?? { result: [] }),
      ["incident", "u_vault", "sys_user", "sys_properties"]
    );
    const references: Record<string, string> = { "incident.vault": "u_vault", "incident.caller_id": "sys_user", "incident.prop": "sys_properties" };
    const referenceTarget = (table: string, field: string) => references[`${table}.${field}`];
    expect(classifyField(types, "incident", "vault.key", { referenceTarget })).toBe("type");
    expect(classifyField(types, "incident", "caller_id.user_password", { referenceTarget })).toBe("type");
    expect(classifyField(types, "incident", "vault.name", { referenceTarget })).toBe("visible");
    expect(classifyField(types, "incident", "prop.value", { referenceTarget })).toBe("credential_table");
    expect(classifyField(types, "incident", "nowhere.key", { referenceTarget })).toBe("unknown_type");
    expect(classifyField(types, "incident", "vault.key")).toBe("unknown_type");
    expect(isCredentialTable("sys_auth_profile_basic")).toBe(true);
  });

  it("resolves a database view to its joined table's fields", async () => {
    const types = await loadFieldTypes(
      ops((path, params) => fieldTypeAnswer(path, params, FIXTURE)?.data ?? { result: [] }),
      ["u_vault_view", "u_ghost"]
    );
    expect([...hiddenTypedFields(types, "u_vault_view")!]).toEqual(expect.arrayContaining(MISSED.map((field) => `v_${field}`)));
    expect(hiddenTypedFields(types, "u_ghost")).toBeUndefined();
  });

  it("takes types a caller already read; complete rows make a missing field unknown", () => {
    const rows = [
      { table: "task", element: "number", internal_type: "string" },
      { table: "incident", element: "otp", internal_type: "password" },
    ];
    const types = fieldTypesFromRows(rows, { incident: { tables: ["incident", "task"], complete: true } }, { complete: true });
    expect(classifyField(types, "incident", "otp")).toBe("type");
    expect(classifyField(types, "incident", "number")).toBe("visible");
    expect(classifyField(types, "incident", "mystery")).toBe("unknown_type");
  });

  it("removes a whole field in every display shape", () => {
    const record = { a: "x", Key: "s", b: { value: "s", display_value: "s", link: "l" }, c: { display_value: "s", value: "s" } };
    expect(withoutFields(record, new Set(["key", "b", "c"]))).toEqual({ a: "x" });
  });

  it("hides a sys_properties value unless its type is known and not secret", () => {
    const rule = rowValueRule("sys_properties")!;
    expect(rowValueHidden(rule, { type: "string" })).toBe(false);
    expect(rowValueHidden(rule, { type: { value: "true|false", display_value: "true | false" } })).toBe(false);
    for (const type of ["password", "password2", "", undefined, "Password2", { display_value: "" }]) {
      expect(rowValueHidden(rule, { type }), JSON.stringify(type)).toBe(true);
    }
  });
});

describe("profile opt-out", () => {
  it("validates fieldTypes and flags the opt-out on the policy card", () => {
    expect(validateFieldTypesConfig({ dictionary: "not_required" })).toEqual({ dictionary: "not_required" });
    expect(() => validateFieldTypesConfig({ dictionary: "off" })).toThrow(/fieldTypes.dictionary/u);
    expect(() => validateFieldTypesConfig({ other: true })).toThrow(/fieldTypes supports only/u);
    const input = {
      profile: "p",
      instance: "https://card.service-now.com",
      authType: "basic" as const,
      tableAccess: createTableAccessPolicy({
        readTables: ["incident"],
        targets: [{ table: "incident", kind: "canonical", tools: ["sn_query"], closureComplete: true, relatedTables: ["incident"] }],
      }),
      encodedQueryAccess: createEncodedQueryAccessPolicy(),
      atf: createAtfExecutionPolicy(undefined),
    };
    const required = buildPolicyCard(input);
    expect(required.field_types).toEqual({ dictionary: "required" });
    expect(renderPolicyCard(required)).not.toContain("field types not required");
    const optedOut = buildPolicyCard({ ...input, fieldTypes: { dictionary: "not_required" } });
    expect(optedOut.field_types).toEqual({ dictionary: "not_required" });
    expect(renderPolicyCard(optedOut)).toContain("WARNING: field types not required");
  });
});

describe("ATF step conditions", () => {
  // The dispatcher prepares sn_atf_author's plan again inside the call's
  // hidden-field scope; this is that second preparation.
  const scope = {
    tables: new Map<string, ReadonlySet<string>>([
      ["u_vault", new Set(MISSED)],
      ["sys_properties", new Set<string>()],
      ...["sys_atf_step", "sys_variable_value", "sys_element_mapping", "sys_atf_step_config", "sys_atf_test"].map(
        (table) => [table, new Set<string>()] as [string, ReadonlySet<string>]
      ),
    ]),
    unresolved: "names_only" as const,
  };
  const prepare = (type: string, inputs: Record<string, unknown>) =>
    runWithHiddenFieldScope(scope, () =>
      prepareSteps({ test_sys_id: "b".repeat(32), steps: [{ type, inputs }] }, false)
    );

  it("refuses a password-typed field, or sys_properties.value, as a condition or an assignment", () => {
    expect(() => prepare("record_query", { table: "u_vault", field_values: "name=x" })).not.toThrow();
    for (const conditions of ["key=abc", "nameSTARTSWITHa^ORDERBYotp", "answerISNOTEMPTY"]) {
      expect(() => prepare("record_query", { table: "u_vault", field_values: conditions }), conditions).toThrow(
        FieldPolicyError
      );
      expect(() => prepare("field_values_validation", { table: "u_vault", conditions }), conditions).toThrow(
        FieldPolicyError
      );
    }
    expect(() => prepare("record_query", { table: "sys_properties", field_values: "valueSTARTSWITHa" })).toThrow(
      FieldPolicyError
    );
    expect(() => prepare("set_field_values", { table: "u_vault", field_values: "passphrase=x" })).toThrow(
      FieldPolicyError
    );
  });

  it("reuses the first preparation's parsed steps and still checks them in the scoped pass", () => {
    const candidate = {
      test_sys_id: "b".repeat(32),
      steps: [{ type: "record_query", inputs: { table: "u_vault", field_values: "key=abc" } }],
    };
    const first = runWithFieldPolicyConfiguration(undefined, () => prepareSteps(candidate, false, candidate));
    const steps = (first.args as { preparedSteps: unknown[] }).preparedSteps;
    // Outside a scope the condition passes the name check; inside it the type check refuses it.
    expect(() =>
      runWithFieldPolicyConfiguration(undefined, () =>
        runWithHiddenFieldScope(scope, () => prepareSteps(candidate, false, candidate))
      )
    ).toThrow(FieldPolicyError);
    const harmless = {
      test_sys_id: "b".repeat(32),
      steps: [{ type: "record_query", inputs: { table: "u_vault", field_values: "name=abc" } }],
    };
    const parsed = runWithFieldPolicyConfiguration(undefined, () => prepareSteps(harmless, false, harmless));
    const second = runWithFieldPolicyConfiguration(undefined, () =>
      runWithHiddenFieldScope(scope, () => prepareSteps(harmless, false, harmless))
    );
    expect(steps).toHaveLength(1);
    // The same parsed steps, not a second parse.
    expect((second.args as { preparedSteps: unknown }).preparedSteps).toBe(
      (parsed.args as { preparedSteps: unknown }).preparedSteps
    );
    expect(second.requests).toEqual(expect.arrayContaining([{ operation: "read", table: "u_vault" }]));
  });
});
