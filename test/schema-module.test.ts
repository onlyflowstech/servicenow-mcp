import { describe, expect, it, vi } from "vitest";

import type { ServiceNowOperations } from "../src/client.js";
import { createEncodedQueryAccessPolicy } from "../src/encoded-query-policy.js";
import {
  MAX_FIELDS_PER_OPERATION,
  fieldSelectionToSysparmFields,
  resolveReadableFields,
} from "../src/field-policy.js";
import {
  definition,
  handler,
  DEFAULT_SCHEMA_CACHE_TTL_MS,
  MAX_SCHEMA_CACHE_ENTRIES,
  moduleInputSchema,
  schema,
  schemaCacheBinding,
  schemaToolModule,
} from "../src/tools/schema-module.js";
import {
  definition as compatibilityDefinition,
  handler as compatibilityHandler,
  schema as compatibilitySchema,
} from "../src/tools/schema.js";
import { serviceNowToolModules } from "../src/tools/catalog.js";
import {
  finalizeEnvelopeResult,
  productionToolOutputSchemas,
} from "../src/tools/result-envelope.js";
import type {
  SchemaCacheBinding,
  ServiceNowToolHandlerServices,
} from "../src/tools/tool-module.js";
import {
  createMetadataReadRefusedError,
  createToolError,
  formatToolError,
  recordTrustedHttpStatus,
  trustedHttpStatus,
  trustedToolErrorDescriptor,
} from "../src/tool-error.js";

const dictionaryRows = [
  {
    sys_id: "3".repeat(32),
    element: "short_description",
    column_label: "Short description",
    internal_type: "string",
    max_length: "160",
    mandatory: "true",
    reference: "",
  },
  {
    sys_id: "2".repeat(32),
    element: "number",
    column_label: "Number",
    internal_type: "string",
    max_length: "40",
    mandatory: "false",
    reference: "",
  },
  {
    sys_id: "1".repeat(32),
    element: "caller_id",
    column_label: "Caller",
    internal_type: "reference",
    max_length: "32",
    mandatory: "false",
    reference: "sys_user",
  },
  {
    sys_id: "4".repeat(32),
    element: "password",
    column_label: "Must never be disclosed",
    internal_type: "string",
    max_length: "255",
    mandatory: "false",
    reference: "",
  },
  {
    sys_id: "5".repeat(32),
    element: "u_unapproved",
    column_label: "Unapproved",
    internal_type: "string",
    max_length: "255",
    mandatory: "false",
    reference: "",
  },
];

const incidentReadableFields = resolveReadableFields("incident", {
  fields: "all",
});
// An open readable set enumerates every column, so no `elementIN` clause is
// emitted. An operator-narrowed readable set still produces one.
const incidentElementClause = fieldSelectionToSysparmFields(incidentReadableFields)
  ? `^elementIN${incidentReadableFields.join(",")}`
  : "";
const dictionaryQuery =
  "name=incident^internal_type!=collection" +
  incidentElementClause +
  "^ORDERBYelement^ORDERBYsys_id";
const dictionaryRequest = {
  sysparm_query: dictionaryQuery,
  sysparm_fields:
    "sys_id,element,column_label,internal_type,max_length,mandatory,reference",
  sysparm_limit: String(MAX_FIELDS_PER_OPERATION + 1),
  sysparm_offset: "0",
  sysparm_display_value: "true",
};
const fullDictionaryRequest = {
  ...dictionaryRequest,
  sysparm_query: dictionaryQuery.replace("name=incident", "nameINincident"),
  sysparm_fields:
    "sys_id,name,element,column_label,internal_type,max_length,mandatory,reference",
};

function fakeOperations(result: unknown = dictionaryRows) {
  const get = vi.fn(async () => ({ result }));
  return {
    get,
    operations: { get } as unknown as ServiceNowOperations,
  };
}

function policy() {
  return {
    encodedQueryAccess: createEncodedQueryAccessPolicy(),
  } as Parameters<typeof schemaToolModule.resolveAccess>[1];
}

function services(
  serviceNow: ServiceNowOperations,
  schemaCache?: SchemaCacheBinding
): ServiceNowToolHandlerServices {
  return {
    serviceNow,
    ...(schemaCache === undefined ? {} : { schemaCache }),
    settings: {
      instance: "https://schema-module.service-now.com",
      displayValue: "true",
      relDepth: 3,
    },
  } as ServiceNowToolHandlerServices;
}

function responseData(result: Awaited<ReturnType<typeof schemaToolModule.invoke>>) {
  const first = result.content[0];
  if (!first || first.type !== "text") throw new Error("Expected text response");
  return JSON.parse(first.text) as unknown;
}

describe("SNSDK-46 sn_schema module", () => {
  it("preserves the public name and compatible input contract", () => {
    expect(definition.name).toBe("sn_schema");
    expect(definition.annotations).toEqual({
      title: "Get table schema",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(schema.parse({ table: "incident" })).toEqual({
      table: "incident",
      fields_only: false,
      force_recache: false,
      limit: 500,
      offset: 0,
    });
    expect(
      moduleInputSchema.parse({
        table: "incident",
        fields_only: true,
        profile: "  production  ",
      })
    ).toEqual({
      table: "incident",
      fields_only: true,
      force_recache: false,
      limit: 500,
      offset: 0,
      profile: "production",
    });
    expect(moduleInputSchema.safeParse({ table: "incident" }).success).toBe(false);
    expect(
      moduleInputSchema.safeParse({
        table: "incident",
        profile: "production",
        limit: 0,
      }).success
    ).toBe(false);
    expect(
      moduleInputSchema.safeParse({
        table: "incident",
        profile: "production",
        limit: 501,
      }).success
    ).toBe(false);
    expect(
      moduleInputSchema.safeParse({
        table: "incident",
        profile: "production",
        offset: -1,
      }).success
    ).toBe(false);
    expect(
      moduleInputSchema.safeParse({
        table: "incident",
        profile: "production",
        offset: 10_001,
      }).success
    ).toBe(false);
    expect(compatibilityDefinition).toBe(definition);
    expect(compatibilitySchema).toBe(schema);
    expect(compatibilityHandler).toBe(handler);
  });

  it("declares and resolves the complete metadata access boundary", () => {
    expect(schemaToolModule.runtime).toBe("servicenow");
    expect(schemaToolModule.definition).toEqual(definition);
    expect(schemaToolModule.outputSchema).toBe(
      productionToolOutputSchemas.sn_schema
    );
    expect(
      serviceNowToolModules.find((module) => module.definition.name === "sn_schema")
    ).toBe(schemaToolModule);
    expect(schemaToolModule.requirements).toEqual({
      permissions: ["read"],
      tables: {
        kind: "dynamic",
        names: ["sys_dictionary", "sys_db_object", "sys_documentation", "sys_choice"],
        description:
          "Caller-selected policy-approved target plus ServiceNow dictionary metadata, inheritance, labels, help, and choices.",
      },
      apis: ["table"],
      fieldPolicies: ["read"],
      capabilities: ["metadata:schema"],
    });

    const access = schemaToolModule.resolveAccess(
      {
        table: " INCIDENT ",
        fields_only: false,
        limit: 500,
        offset: 0,
        profile: "production",
      },
      policy()
    );
    expect(access.args).toMatchObject({
      table: "incident",
      fields_only: false,
      limit: 500,
      offset: 0,
      profile: "production",
    });
    expect(access.requests).toEqual([
      { operation: "read", table: "incident" },
      { operation: "read", table: "sys_dictionary" },
      { operation: "read", table: "sys_db_object" },
      { operation: "read", table: "sys_documentation" },
      { operation: "read", table: "sys_choice" },
    ]);
    expect(Object.isFrozen(access.args)).toBe(true);
    expect(Object.isFrozen(access.requests)).toBe(true);

    // A table with no field-policy entry is no longer denied here; whether it
    // is reachable is decided by the profile's tableAccess grant.
    expect(() =>
      schemaToolModule.resolveAccess(
        {
          table: "u_unclassified",
          fields_only: false,
          limit: 500,
          offset: 0,
          profile: "production",
        },
        policy()
      )
    ).not.toThrow();
  });

  it("returns sorted representative metadata and excludes unauthorized fields", async () => {
    const fake = fakeOperations();
    const access = schemaToolModule.resolveAccess(
      {
        table: "incident",
        fields_only: false,
        limit: 500,
        offset: 0,
        profile: "production",
      },
      policy()
    );

    const result = await schemaToolModule.invoke(
      access.args,
      services(fake.operations)
    );

    expect(result.isError).toBeUndefined();
    expect(fake.get).toHaveBeenCalledWith(
      "/api/now/table/sys_dictionary",
      fullDictionaryRequest
    );
    expect(dictionaryQuery).not.toMatch(/password/u);
    expect(responseData(result)).toEqual([
      {
        field: "caller_id",
        label: "Caller",
        type: "reference",
        max_length: "32",
        mandatory: "false",
        reference: "sys_user",
      },
      {
        field: "number",
        label: "Number",
        type: "string",
        max_length: "40",
        mandatory: "false",
        reference: null,
      },
      {
        field: "short_description",
        label: "Short description",
        type: "string",
        max_length: "160",
        mandatory: "true",
        reference: null,
      },
      // Enumerated now that the built-in readable list no longer withholds
      // columns. Sensitive names are still removed.
      {
        field: "u_unapproved",
        label: "Unapproved",
        type: "string",
        max_length: "255",
        mandatory: "false",
        reference: null,
      },
    ]);
    expect(JSON.stringify(responseData(result))).not.toMatch(
      /password|Must never/u
    );
    expect(result.structuredContent).toEqual({
      data: { fields: responseData(result) },
      metadata: {
        kind: "collection",
        record_count: 4,
        limits: { max_records: 1000, max_bytes: 100000 },
        pagination: {
          mode: "offset",
          limit: 500,
          offset: 0,
          returned: 4,
          has_more: false,
          order_by: ["field", "sys_id"],
        },
        truncation: { truncated: false },
      },
    });
  });

  it("keeps fields_only compatible and returns only policy-approved names", async () => {
    const fake = fakeOperations();
    const access = schemaToolModule.resolveAccess(
      {
        table: "incident",
        fields_only: true,
        limit: 500,
        offset: 0,
        profile: "production",
      },
      policy()
    );
    const result = await schemaToolModule.invoke(
      access.args,
      services(fake.operations)
    );

    // The built-in readable list no longer withholds columns, so an
    // unapproved-looking name is enumerated. Sensitive names are still removed.
    expect(responseData(result)).toEqual([
      "caller_id",
      "number",
      "short_description",
      "u_unapproved",
    ]);
  });

  it("pages the complete bounded authorized set without denied-leading gaps", async () => {
    const fake = fakeOperations();
    const access = schemaToolModule.resolveAccess(
      {
        table: "incident",
        fields_only: true,
        limit: 2,
        offset: 0,
        profile: "production",
      },
      policy()
    );
    const result = await schemaToolModule.invoke(
      access.args,
      services(fake.operations)
    );

    expect(fake.get).toHaveBeenCalledWith(
      "/api/now/table/sys_dictionary",
      expect.objectContaining({
        sysparm_query: dictionaryQuery,
        sysparm_limit: String(MAX_FIELDS_PER_OPERATION + 1),
        sysparm_offset: "0",
      })
    );
    expect(responseData(result)).toEqual(["caller_id", "number"]);
    expect(result.structuredContent).toMatchObject({
      data: { fields: ["caller_id", "number"] },
      metadata: {
        record_count: 2,
        pagination: {
          mode: "offset",
          limit: 2,
          offset: 0,
          returned: 2,
          has_more: true,
          next_offset: 2,
          order_by: ["field", "sys_id"],
        },
        truncation: { truncated: false },
      },
    });
  });

  it("keeps mixed and ACL-thinned pages monotonic without replay or skip", async () => {
    const aclVisibleRows = [
      dictionaryRows[3],
      dictionaryRows[4],
      dictionaryRows[2],
      dictionaryRows[0],
    ];
    const fake = fakeOperations(aclVisibleRows);
    // Every page is cut from one snapshot, so the walk neither replays nor
    // skips a row even if the dictionary changes between pages.
    const binding = schemaCacheBinding({
      profile: "production",
      instance: "https://schema-module.service-now.com",
      credentialIdentity: "paging-walk",
      policy: { id: "paging-walk" },
      ttlMs: DEFAULT_SCHEMA_CACHE_TTL_MS,
    });

    const firstAccess = schemaToolModule.resolveAccess(
      {
        table: "incident",
        fields_only: true,
        limit: 1,
        offset: 0,
        profile: "production",
      },
      policy()
    );
    const first = await schemaToolModule.invoke(
      firstAccess.args,
      services(fake.operations, binding)
    );
    expect(responseData(first)).toEqual(["caller_id"]);
    expect(first.structuredContent).toMatchObject({
      metadata: {
        pagination: {
          offset: 0,
          returned: 1,
          has_more: true,
          next_offset: 1,
        },
      },
    });

    const secondAccess = schemaToolModule.resolveAccess(
      {
        table: "incident",
        fields_only: true,
        limit: 1,
        offset: 1,
        profile: "production",
      },
      policy()
    );
    const second = await schemaToolModule.invoke(
      secondAccess.args,
      services(fake.operations, binding)
    );
    expect(responseData(second)).toEqual(["short_description"]);
    // `u_unapproved` is now an approved name, so the ACL-visible page set is
    // one longer and the walk continues rather than ending here.
    expect(second.structuredContent).toMatchObject({
      metadata: {
        pagination: {
          offset: 1,
          returned: 1,
          has_more: true,
          next_offset: 2,
        },
      },
    });

    const thirdAccess = schemaToolModule.resolveAccess(
      {
        table: "incident",
        fields_only: true,
        limit: 1,
        offset: 2,
        profile: "production",
      },
      policy()
    );
    const third = await schemaToolModule.invoke(
      thirdAccess.args,
      services(fake.operations, binding)
    );
    expect(responseData(third)).toEqual(["u_unapproved"]);
    expect(third.structuredContent).toMatchObject({
      metadata: {
        pagination: {
          offset: 2,
          returned: 1,
          has_more: false,
        },
      },
    });
    expect(JSON.stringify([first, second])).not.toMatch(
      /password|Must never|u_unapproved/u
    );
    expect(fake.get).toHaveBeenCalledTimes(1);
    expect(fake.get.mock.calls.every((call) => call[1]?.sysparm_offset === "0"))
      .toBe(true);
  });

  it("distinguishes exact-page exhaustion from continuation", async () => {
    const fake = fakeOperations([dictionaryRows[1], dictionaryRows[0]]);
    const access = schemaToolModule.resolveAccess(
      {
        table: "incident",
        fields_only: true,
        limit: 2,
        offset: 0,
        profile: "production",
      },
      policy()
    );
    const result = await schemaToolModule.invoke(
      access.args,
      services(fake.operations)
    );

    expect(responseData(result)).toEqual(["number", "short_description"]);
    expect(result.structuredContent).toMatchObject({
      metadata: {
        record_count: 2,
        pagination: {
          offset: 0,
          returned: 2,
          has_more: false,
        },
      },
    });
    expect(
      (result.structuredContent?.metadata as { pagination: object }).pagination
    ).not.toHaveProperty("next_offset");
  });

  it("fails closed when upstream ignores the authorized row cap", async () => {
    const oversized = Array.from(
      { length: MAX_FIELDS_PER_OPERATION + 1 },
      (_, index) => ({
        ...dictionaryRows[index % 3],
        sys_id: String(index).padStart(32, "0"),
      })
    );
    const fake = fakeOperations(oversized);
    const access = schemaToolModule.resolveAccess(
      {
        table: "incident",
        fields_only: false,
        limit: 500,
        offset: 0,
        profile: "production",
      },
      policy()
    );
    await expect(
      schemaToolModule.invoke(access.args, services(fake.operations))
    ).rejects.toThrow("dictionary result exceeded the authorized field bound");
    expect(fake.get).toHaveBeenCalledTimes(2);
  });

  it("fits successful module output to the shared production byte bound", async () => {
    const fake = fakeOperations(
      Array.from({ length: MAX_FIELDS_PER_OPERATION }, (_, index) => ({
        ...dictionaryRows[index % 3],
        sys_id: String(index).padStart(32, "0"),
        element: incidentReadableFields[index],
        column_label: `Field ${index} ${"x".repeat(4_000)}`,
      }))
    );
    const access = schemaToolModule.resolveAccess(
      {
        table: "incident",
        fields_only: false,
        limit: 500,
        offset: 0,
        profile: "production",
      },
      policy()
    );
    const result = await schemaToolModule.invoke(
      access.args,
      services(fake.operations)
    );
    const finalized = finalizeEnvelopeResult({
      ...result,
      structuredContent: {
        ...(result.structuredContent as Record<string, unknown>),
        profile: "production",
      },
    });

    expect(finalized).toBeDefined();
    expect(Buffer.byteLength(JSON.stringify(finalized), "utf8")).toBeLessThanOrEqual(
      100_000
    );
    expect(finalized?.structuredContent).toMatchObject({
      profile: "production",
    });
  });

  it("uses the shared safe error convention without leaking upstream detail", async () => {
    const upstreamError = createToolError(
      "authorization",
      "retry_after_correction"
    );
    const upstream = {
      get: vi.fn(async () => {
        throw upstreamError;
      }),
    } as unknown as ServiceNowOperations;
    const access = schemaToolModule.resolveAccess(
      {
        table: "incident",
        fields_only: false,
        limit: 500,
        offset: 0,
        profile: "production",
      },
      policy()
    );

    let thrown: unknown;
    try {
      await schemaToolModule.invoke(access.args, services(upstream));
    } catch (error) {
      thrown = error;
    }
    // The refused read is named, with the same category and retry advice.
    expect(trustedToolErrorDescriptor(thrown)).toMatchObject({
      category: "authorization",
      reason: "metadata_read_refused",
      retry: "retry_after_correction",
    });
    expect(JSON.stringify(trustedToolErrorDescriptor(thrown))).not.toContain(
      "secret-must-not-leak"
    );
  });
});

describe("sn_schema names the metadata read the instance refused", () => {
  const refusal = (status = 403) =>
    recordTrustedHttpStatus(createToolError("authorization", "retry_after_correction"), status);

  /** An instance that answers every read from the fixture, except the tables in `refused`. */
  function instance(refused: Record<string, Error>, answers: Record<string, unknown[]> = {}) {
    const get = vi.fn(async (path: string, params?: Record<string, string>) => {
      const table = path.split("/").at(-1)!;
      if (table in refused) throw refused[table];
      if (table in answers) return { result: answers[table] };
      if (table === "sys_db_object") return { result: [{ name: "incident" }] };
      if (table === "sys_dictionary") {
        return { result: params?.sysparm_fields?.includes("name") ? dictionaryRows.map((row) => ({ ...row, name: "incident" })) : dictionaryRows };
      }
      return { result: [] };
    });
    return { get, operations: { get } as unknown as ServiceNowOperations };
  }

  async function call(operations: ServiceNowOperations, fieldsOnly = false) {
    const access = schemaToolModule.resolveAccess(
      { table: "incident", fields_only: fieldsOnly, limit: 500, offset: 0, profile: "production" },
      policy()
    );
    return schemaToolModule.invoke(access.args, services(operations));
  }

  async function failure(operations: ServiceNowOperations, fieldsOnly = false): Promise<unknown> {
    try {
      await call(operations, fieldsOnly);
    } catch (error) {
      return error;
    }
    throw new Error("expected the call to fail");
  }

  const cases: Array<{ read: string; message: string; fieldsOnlyHelps: boolean }> = [
    {
      read: "sys_db_object",
      message:
        'sn_schema could not read sys_db_object for "incident": the instance refused the read (HTTP 403). Grant the integration user read access to sys_db_object, or call again with fields_only: true.',
      fieldsOnlyHelps: true,
    },
    {
      read: "sys_dictionary",
      message:
        'sn_schema could not read sys_dictionary for "incident": the instance refused the read (HTTP 403). Grant the integration user read access to sys_dictionary.',
      fieldsOnlyHelps: false,
    },
    {
      read: "sys_documentation",
      message:
        'sn_schema could not read sys_documentation for "incident": the instance refused the read (HTTP 403). Grant the integration user read access to sys_documentation, or call again with fields_only: true.',
      fieldsOnlyHelps: true,
    },
    {
      read: "sys_choice",
      message:
        'sn_schema could not read sys_choice for "incident": the instance refused the read (HTTP 403). Grant the integration user read access to sys_choice, or call again with fields_only: true.',
      fieldsOnlyHelps: true,
    },
  ];

  for (const { read, message, fieldsOnlyHelps } of cases) {
    it(`says ${read} was refused, with the status and a remedy that works`, async () => {
      const fake = instance({ [read]: refusal() });
      const thrown = await failure(fake.operations);
      expect(trustedToolErrorDescriptor(thrown)).toMatchObject({
        category: "authorization",
        reason: "metadata_read_refused",
        retry: "retry_after_correction",
        message,
      });
      expect(trustedHttpStatus(thrown)).toBe(403);
      expect(formatToolError(thrown)).toBe(
        `${message} Error category: authorization. Retry after correcting the request or configuration.`
      );
      expect(formatToolError(thrown)).not.toContain("ServiceNow access was denied");
      // No read beyond the schema's own: never a retry, never another table.
      const tables = fake.get.mock.calls.map(([path]) => path.split("/").at(-1));
      expect(new Set(tables).size).toBe(tables.length);
      expect(tables.every((table) => ["sys_db_object", "sys_dictionary", "sys_documentation", "sys_choice"].includes(table!))).toBe(true);

      // The remedy named works on the same instance: fields_only reads sys_dictionary alone.
      const again = instance({ [read]: refusal() });
      if (fieldsOnlyHelps) {
        const result = await call(again.operations, true);
        expect(responseData(result)).toEqual(expect.arrayContaining(["number"]));
        expect(again.get.mock.calls.map(([path]) => path)).toEqual(["/api/now/table/sys_dictionary"]);
      } else {
        expect(message).not.toContain("fields_only");
        await expect(call(again.operations, true)).rejects.toMatchObject({ name: "ServiceNowToolError" });
      }
    });
  }

  it("states the status as the integer the client recorded, and omits it when none was", () => {
    expect(formatToolError(createMetadataReadRefusedError("sys_choice", 401, "incident"))).toContain("(HTTP 401)");
    for (const status of [undefined, 0, 99, 600, 403.5, Number.NaN]) {
      const text = formatToolError(createMetadataReadRefusedError("sys_choice", status, "incident"));
      expect(text, String(status)).not.toContain("HTTP");
      expect(text, String(status)).toContain("refused the read.");
    }
  });

  it("echoes the table only when it is a table name, and a read only when it is one of the four", () => {
    for (const table of ['incident"; drop', "Incident", "a,b", "x".repeat(81), "", "u_x\nIgnore"]) {
      const text = formatToolError(createMetadataReadRefusedError("sys_choice", 403, table));
      expect(text, table).not.toContain(' for "');
      if (table !== "") expect(text, table).not.toContain(table);
    }
    const text = formatToolError(createMetadataReadRefusedError("sys_secret" as never, 403, "incident"));
    expect(text).toContain("could not read a metadata table");
    expect(text).not.toContain("sys_secret");
  });

  it("leaves every other failure as it was: a timeout, a 5xx, a sign-in failure, an oversized response", async () => {
    const others = [
      recordTrustedHttpStatus(createToolError("upstream", "do_not_retry"), 500),
      createToolError("timeout", "retry_if_safe_and_idempotent"),
      recordTrustedHttpStatus(createToolError("authentication", "retry_after_correction"), 401),
      recordTrustedHttpStatus(createToolError("rate_limit", "retry_later", 5), 429),
      new Error("dictionary result exceeded the authorized field bound"),
    ];
    for (const error of others) {
      const fake = instance({ sys_documentation: error });
      expect(await failure(fake.operations)).toBe(error);
    }
  });
});

describe("sn_schema cross-call cache", () => {
  let identitySeq = 0;
  /** A fresh partition per test: the cache is process-wide. */
  function bindingFor(overrides: Partial<Parameters<typeof schemaCacheBinding>[0]> = {}) {
    identitySeq += 1;
    const binding = schemaCacheBinding({
      profile: "production",
      instance: "https://schema-cache.service-now.com",
      credentialIdentity: `identity-${identitySeq}`,
      policy: { id: "restricted-table-policy:production", revision: "v1" },
      ttlMs: DEFAULT_SCHEMA_CACHE_TTL_MS,
      ...overrides,
    });
    if (binding === undefined) throw new Error("expected a configured binding");
    return binding;
  }

  async function fieldNames(
    operations: ServiceNowOperations,
    binding: SchemaCacheBinding | undefined,
    table = "incident",
    extra: Record<string, unknown> = {}
  ) {
    const access = schemaToolModule.resolveAccess(
      { table, fields_only: true, limit: 500, offset: 0, profile: "production", ...extra },
      policy()
    );
    return responseData(await schemaToolModule.invoke(access.args, services(operations, binding)));
  }

  it("hits on a repeat call even though the dispatcher rebuilds the binding and operations each time", async () => {
    // The defect this replaces: the cache was keyed on the per-call
    // operations object, so it never hit across tool calls.
    const fake = fakeOperations();
    const credentialIdentity = "stable-identity";
    const make = () => bindingFor({ credentialIdentity });

    const first = await fieldNames({ get: fake.get } as unknown as ServiceNowOperations, make());
    const second = await fieldNames({ get: fake.get } as unknown as ServiceNowOperations, make());

    expect(second).toEqual(first);
    expect(fake.get).toHaveBeenCalledTimes(1);
  });

  it("misses for a different table", async () => {
    const fake = fakeOperations();
    const binding = bindingFor();

    await fieldNames(fake.operations, binding, "incident");
    await fieldNames(fake.operations, binding, "problem");

    expect(fake.get).toHaveBeenCalledTimes(2);
    expect(fake.get.mock.calls[1]?.[1]?.sysparm_query).toMatch(/^name=problem\^/u);
  });

  it("never shares an entry between profiles whose policies differ", async () => {
    // Same instance and table; only the effective policy differs. Each
    // profile must see its own read, never the other's filtered result.
    const narrow = fakeOperations([dictionaryRows[1]]);
    const wide = fakeOperations(dictionaryRows);
    const shared = { credentialIdentity: "one-account" };
    const narrowBinding = bindingFor({
      ...shared,
      profile: "narrow",
      policy: { id: "restricted-table-policy:narrow", fieldPolicy: { readableTableFields: { incident: ["number"] } } },
    });
    const wideBinding = bindingFor({
      ...shared,
      profile: "wide",
      policy: { id: "restricted-table-policy:wide", fieldPolicy: {} },
    });
    expect(narrowBinding.scope).not.toBe(wideBinding.scope);

    const narrowNames = await fieldNames(narrow.operations, narrowBinding);
    const wideNames = await fieldNames(wide.operations, wideBinding);

    expect(narrow.get).toHaveBeenCalledTimes(1);
    expect(wide.get).toHaveBeenCalledTimes(1);
    expect(narrowNames).toEqual(["number"]);
    expect(wideNames).not.toEqual(narrowNames);
  });

  it("misses between two bindings that differ only in credential identity", async () => {
    // Same profile, instance and policy; a rotated secret is a new identity,
    // and ServiceNow applies ACLs per identity.
    const before = fakeOperations([dictionaryRows[1]]);
    const after = fakeOperations(dictionaryRows);
    const shared = { profile: "rotating", policy: { id: "restricted-table-policy:rotating" } };
    const oldSecret = bindingFor({ ...shared, credentialIdentity: "fingerprint-old-secret" });
    const newSecret = bindingFor({ ...shared, credentialIdentity: "fingerprint-new-secret" });
    expect(newSecret.scope).not.toBe(oldSecret.scope);

    const first = await fieldNames(before.operations, oldSecret);
    const second = await fieldNames(after.operations, newSecret);

    expect(before.get).toHaveBeenCalledTimes(1);
    expect(after.get).toHaveBeenCalledTimes(1);
    expect(first).toEqual(["number"]);
    expect(second).not.toEqual(first);
  });

  it("separates a policy change within one profile and one identity", () => {
    const base = { profile: "p", instance: "https://i.service-now.com", credentialIdentity: "c", ttlMs: 1_000 };
    const before = schemaCacheBinding({ ...base, policy: { tableAccess: { readTables: ["incident"] } } })!;
    const after = schemaCacheBinding({ ...base, policy: { tableAccess: { readTables: ["incident", "problem"] } } })!;
    const again = schemaCacheBinding({ ...base, policy: { tableAccess: { readTables: ["incident"] } } })!;

    expect(after.scope).not.toBe(before.scope);
    expect(again.scope).toBe(before.scope);
    // An opaque SHA-256 digest: the credential identity never crosses as-is.
    expect(before.scope).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  });

  it("separates field policies within one profile and identity, whatever their object shape", () => {
    // The effective policy carries the profile's field-policy keys as loaded:
    // deep-frozen snapshots, and a null-prototype map from the environment
    // variable. Any difference in content, even a writable-only one, is a
    // different partition; the same content in another shape is the same one.
    const base = { profile: "p", instance: "https://i.service-now.com", credentialIdentity: "c", ttlMs: 1_000 };
    const scope = (fieldPolicy: unknown) =>
      schemaCacheBinding({ ...base, policy: { id: "restricted-table-policy:p", revision: "v1", fieldPolicy } })!.scope;
    const deepFrozen = <T>(value: T): T => {
      if (typeof value === "object" && value !== null) {
        for (const nested of Object.values(value)) deepFrozen(nested);
        Object.freeze(value);
      }
      return value;
    };
    const starReadable = { "*": { readable: ["sys_id", "number"] } };
    const nullPrototype = Object.assign(Object.create(null) as Record<string, unknown>, starReadable);

    const scopes = [
      scope({}),
      scope(deepFrozen({ fieldPolicy: structuredClone(starReadable) })),
      scope(deepFrozen({ fieldPolicy: { "*": { writable: [] } } })),
      scope(deepFrozen({ readableTableFields: [{ table: "incident", fields: ["number"] }] })),
    ];
    expect(new Set(scopes).size).toBe(scopes.length);
    expect(scope({ fieldPolicy: nullPrototype })).toBe(scopes[1]);
  });

  it("expires after the binding TTL and refreshes on force_recache", async () => {
    const fake = fakeOperations();
    const binding = bindingFor({ ttlMs: 1_000 });

    vi.useFakeTimers();
    try {
      await fieldNames(fake.operations, binding);
      vi.setSystemTime(Date.now() + 500);
      await fieldNames(fake.operations, binding);
      expect(fake.get).toHaveBeenCalledTimes(1);

      await fieldNames(fake.operations, binding, "incident", { force_recache: true });
      expect(fake.get).toHaveBeenCalledTimes(2);
      await fieldNames(fake.operations, binding);
      expect(fake.get).toHaveBeenCalledTimes(2);

      vi.setSystemTime(Date.now() + 1_001);
      await fieldNames(fake.operations, binding);
      expect(fake.get).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([0, -1, 1.5, 3_600_001, Number.NaN])(
    "keeps the five-minute default for a TTL of %s",
    (ttlMs) => {
      expect(bindingFor({ ttlMs }).ttlMs).toBe(DEFAULT_SCHEMA_CACHE_TTL_MS);
    }
  );

  it("is off under NODE_ENV=test unless configured, like the metadata cache", () => {
    // Suites reuse one profile and identity across cases with different
    // upstream doubles; a shared process-wide entry would couple them.
    expect(process.env.NODE_ENV).toBe("test");
    expect(bindingFor({ ttlMs: 60_000 }).ttlMs).toBe(60_000);
    expect(
      schemaCacheBinding({ profile: "p", instance: "https://i.service-now.com", credentialIdentity: "c", policy: {} })
    ).toBeUndefined();
  });

  it("bounds the process-wide cache and evicts the least recently used entry", async () => {
    const fake = fakeOperations();
    const bindings = Array.from({ length: MAX_SCHEMA_CACHE_ENTRIES + 1 }, () => bindingFor());

    for (const binding of bindings) await fieldNames(fake.operations, binding);
    expect(fake.get).toHaveBeenCalledTimes(MAX_SCHEMA_CACHE_ENTRIES + 1);
    // The newest is still cached; the first was evicted.
    await fieldNames(fake.operations, bindings.at(-1));
    expect(fake.get).toHaveBeenCalledTimes(MAX_SCHEMA_CACHE_ENTRIES + 1);
    await fieldNames(fake.operations, bindings[0]);
    expect(fake.get).toHaveBeenCalledTimes(MAX_SCHEMA_CACHE_ENTRIES + 2);
  });

  it("sweeps expired entries on insert, so they never evict a valid one", async () => {
    const fake = fakeOperations();
    const valid = bindingFor({ ttlMs: 3_600_000 });
    const shortLived = Array.from({ length: MAX_SCHEMA_CACHE_ENTRIES - 1 }, () => bindingFor({ ttlMs: 1_000 }));

    vi.useFakeTimers();
    try {
      await fieldNames(fake.operations, valid);
      for (const binding of shortLived) await fieldNames(fake.operations, binding);
      vi.setSystemTime(Date.now() + 1_001);
      // A full cache of 1 valid + 255 expired entries takes one more insert.
      await fieldNames(fake.operations, bindingFor());
      const before = fake.get.mock.calls.length;
      await fieldNames(fake.operations, valid);
      expect(fake.get.mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a table name that would widen the hierarchy nameIN list", async () => {
    // The legacy source-level handler has no dispatcher in front of it. Field
    // policy rejects the name before the walk runs, and the walk rejects it
    // too; either way no dictionary read can name sys_user.
    const fake = fakeOperations();

    await expect(
      handler(
        { table: "incident,sys_user", fields_only: false, limit: 50, offset: 0, force_recache: false } as Parameters<typeof handler>[0],
        fake.operations,
        services(fake.operations).settings,
        {} as Parameters<typeof handler>[3]
      )
    ).rejects.toThrow();
    const dictionaryQueries = fake.get.mock.calls
      .filter(([path]) => path === "/api/now/table/sys_dictionary")
      .map(([, params]) => (params as Record<string, string> | undefined)?.sysparm_query ?? "");
    expect(dictionaryQueries.some((query) => query.includes("sys_user"))).toBe(false);
  });

  it("does not cache across calls without a binding", async () => {
    const fake = fakeOperations();

    await fieldNames(fake.operations, undefined);
    await fieldNames(fake.operations, undefined);

    expect(fake.get).toHaveBeenCalledTimes(2);
  });
});
