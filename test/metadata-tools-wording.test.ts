/**
 * Test-worker coverage, through the real dispatcher (in-process MCP server
 * and client over a scripted double of the ServiceNow client), of what
 * `sn_schema` and `sn_history` say when the account cannot read the metadata:
 *
 * - under `required` (W1): a parent table that could not be read is named
 *   before a refused database-view check, with a remedy that fixes it, and the
 *   refusal order across the causes is not found, the dictionary, a chain gap,
 *   a failed read, in plan order within a kind. The live shape is the
 *   limited account's: the asked table's row is returned with its parent's name empty,
 *   the metadata tables' rows (and sys_db_object's own) are not returned, and
 *   the view lookup is refused. No value, no record, no data table is read;
 * - under `not_required` (W2): `sn_schema` names the metadata read the
 *   instance refused and a remedy that works (`fields_only: true` then
 *   succeeds on the same fixture), and a 5xx, a timeout or a sign-in failure
 *   is handled as it was.
 *
 * Synthetic data only.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/client.js", async (original) => {
  const actual = await original<typeof import("../src/client.js")>();
  return { ...actual, pauseUnlessServiceNowRequestCancelled: async () => {} };
});

import type { ServiceNowClient } from "../src/client.js";
import type { ServiceNowConfig } from "../src/config.js";
import type { ExecutionContextDependencies, ToolAuditRecord } from "../src/execution-context.js";
import type { ProfileManager } from "../src/profile-manager.js";
import { createMcpServer } from "../src/server.js";
import { createTableAccessPolicy } from "../src/table-policy.js";
import { createToolError, recordTrustedHttpStatus, type ToolErrorCategory } from "../src/tool-error.js";
import { registerServiceNowTools } from "../src/tools/index.js";
import { fieldTypeAnswer, type FieldTypeFixture } from "./fixtures/field-types.js";

const SECRET = "SECRET-MARKER-241";
const SYS_ID = "c".repeat(32);

const OPT_OUT = 'set "fieldTypes": { "dictionary": "not_required" } on this profile to hide fields by name only.';
const GRANT_CHAIN = `Grant the integration user read access to sys_db_object, or ${OPT_OUT}`;
const UNREADABLE = (table: string) =>
  `Field types for "${table}" could not be confirmed: the parent table of "${table}" could not be read (the instance did not return its name to the integration user). No values were returned. ${GRANT_CHAIN}`;

function http(status: number): Error {
  const category: ToolErrorCategory = status === 401 ? "authentication" : status === 403 ? "authorization" : status === 404 ? "not_found" : "upstream";
  const retry = status === 401 || status === 403 ? "retry_after_correction" : "do_not_retry";
  return recordTrustedHttpStatus(createToolError(category, retry), status);
}

/** The metadata tables, and the tables the history tool reads. */
const METADATA = ["sys_db_object", "sys_dictionary", "sys_documentation", "sys_choice"] as const;
const SOURCES = ["sys_audit", "sys_journal_field", "sys_flow_context"] as const;
const HISTORY_ONLY_ABSENT = ["sys_audit", "sys_journal_field", "sys_flow_context"];

interface Options {
  readonly fixture: FieldTypeFixture;
  /** An error to throw for a read, by table and (optionally) the read's own check. */
  readonly fail?: Partial<Record<string, Error>>;
  /** Run the profile with this dictionary mode. */
  readonly dictionaryMode?: "required" | "not_required";
}

interface Harness {
  readonly reads: { path: string; params: Record<string, string> }[];
  readonly audits: ToolAuditRecord[];
  tablesRead(): string[];
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}

const open: Array<() => Promise<void>> = [];
let counter = 0;
afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

const TABLES = ["sys_report", "u_ghost", "incident", ...METADATA, ...SOURCES];

async function harness(options: Options): Promise<Harness> {
  counter += 1;
  const config: ServiceNowConfig = {
    instance: `https://wording-241-${counter}.service-now.com`,
    user: "wording-user",
    password: "unused-test-placeholder",
    displayValue: "true",
    relDepth: 3,
    metadataCache: { smallReadBytes: 0 },
  };
  const reads: Harness["reads"] = [];
  const audits: ToolAuditRecord[] = [];
  const getWithMeta = vi.fn(async (path: string, params: Record<string, string> = {}) => {
    reads.push({ path, params });
    const table = /\/api\/now\/table\/([a-z_]+)(?:\/|$)/u.exec(path)?.[1];
    const typed = fieldTypeAnswer(path, params, options.fixture);
    const fault = table === undefined ? undefined : options.fail?.[table];
    if (fault !== undefined) throw fault;
    // The field-type lookup's reads (a name list) are scripted apart from the tool's own reads.
    const lookup = typed !== undefined && /^(nameIN|view\.nameIN|internal_typeIN)/u.test(params.sysparm_query ?? "");
    if (lookup) return typed;
    const single = /^\/api\/now\/table\/[a-z_]+\/[0-9a-f]{32}$/u.test(path);
    if (table === "sys_db_object") return { data: { result: [{ name: params.sysparm_query?.replace(/^name=/u, "") ?? "x", super_class: "" }] }, status: 200, headers: new Headers() };
    if (table === "sys_dictionary") {
      const rows = [
        { sys_id: "1".repeat(32), name: "sys_report", element: "title", column_label: "Title", internal_type: "string", max_length: "80", mandatory: "false", reference: "" },
      ];
      return { data: { result: rows }, status: 200, headers: new Headers() };
    }
    if (table === "sys_documentation" || table === "sys_choice") return { data: { result: [] }, status: 200, headers: new Headers() };
    const row = { sys_id: SYS_ID, sys_class_name: "sys_report", title: SECRET, password: SECRET };
    return { data: { result: single ? row : [row] }, status: 200, headers: new Headers() };
  });
  const serviceNowClient = {
    getWithMeta,
    get: vi.fn(async (path: string, params: Record<string, string> = {}) => (await getWithMeta(path, params)).data),
    post: vi.fn(),
    patch: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  } as unknown as ServiceNowClient;
  const profileManager = {
    getProfile: vi.fn(() => ({ instance: config.instance, username: config.user, credential: "env:WORDING_241_NEVER_READ", authType: "basic" as const })),
    getConfig: vi.fn(() => config),
    getClient: vi.fn(() => serviceNowClient),
  } as unknown as ProfileManager;
  const tableAccess = createTableAccessPolicy({
    readTables: TABLES,
    writeTables: [],
    targets: TABLES.map((table) => ({
      table,
      kind: "canonical" as const,
      tools: ["sn_schema", "sn_history", "sn_query"],
      closureComplete: true,
      relatedTables: [table],
    })),
  });
  const executionContext: ExecutionContextDependencies = {
    requestMetadataProvider: {
      resolve: ({ requestId }) => ({ correlationId: `w-${String(requestId)}`, identity: { ownerId: "owner", clientId: "client" } }),
    },
    effectivePolicyProvider: {
      resolve: () => ({
        id: "wording",
        revision: "test",
        tableAccess,
        ...(options.dictionaryMode === undefined ? {} : { fieldTypes: { dictionary: options.dictionaryMode } }),
      }),
    },
    auditSink: { write: (record) => audits.push(record), writePreContext: () => {} },
  };
  const server = await createMcpServer({
    dependencies: { profileManager, executionContext },
    register: (surface, dependencies) => registerServiceNowTools(surface, dependencies.profileManager, dependencies.executionContext, { write: () => {} }),
  });
  const client = new Client({ name: "wording-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  open.push(async () => {
    await client.close();
    if (server.isConnected()) await server.close();
  });
  return {
    reads,
    audits,
    tablesRead: () => reads.map((read) => /\/api\/now\/table\/([a-z_]+)/u.exec(read.path)?.[1] ?? read.path),
    async call(name, args) {
      const response = await client.callTool({ name, arguments: { profile: "p", ...args } });
      const text = (response.content as Array<{ type: string; text?: string }>).map((part) => part.text ?? "").join("\n");
      return { text, isError: response.isError === true };
    },
  };
}

// ---------------------------------------------------------------------------
// W1: an account that cannot read the metadata rows
// ---------------------------------------------------------------------------

/**
 * The account sees sys_report's row, its parent's row is hidden (the link is
 * set, every name past it is empty), no row of the metadata tables or of
 * sys_db_object itself comes back, and the view lookup is refused (403).
 */
const HIDDEN_PARENT: FieldTypeFixture = {
  dictionary: [{ name: "sys_user", element: "user_password", internal_type: "password" }],
  parents: { sys_report: ["analytics_visualization"] },
  hiddenRows: ["analytics_visualization"],
  absent: [...METADATA, ...HISTORY_ONLY_ABSENT],
  views: {},
};
const viewsRefused = { sys_db_view_table: http(403) };
const LOOKUP_TABLES = new Set(["sys_dictionary", "sys_db_object", "sys_db_view_table"]);

const CALLS = [
  ["sn_schema", { table: "sys_report" }],
  ["sn_history", { table: "sys_report", sys_id: SYS_ID }],
] as const;

/** A refusal before any read of the data: only the lookup's own tables were read, no value in the text. */
function expectRefusedBeforeData(h: Harness, result: { text: string; isError: boolean }) {
  expect(result.isError, result.text).toBe(true);
  expect(result.text).not.toContain(SECRET);
  expect(result.text).not.toContain("Access denied by policy");
  const read = h.tablesRead();
  expect(read.length).toBeGreaterThan(0);
  for (const table of read) expect(LOOKUP_TABLES.has(table), `a read of ${table}`).toBe(true);
  expect(h.audits.at(-1)).toMatchObject({ outcome: "handler_error", reason: "field_types_unavailable" });
}

describe("W1: the metadata tools under `required`, with a limited account", () => {
  for (const [tool, args] of CALLS) {
    describe(tool, () => {
      it("names the parent table that could not be read, with a grant that fixes it, not the refused view check", async () => {
        const h = await harness({ fixture: HIDDEN_PARENT, fail: viewsRefused });
        const result = await h.call(tool, args);
        expectRefusedBeforeData(h, result);
        expect(result.text).toContain(UNREADABLE("sys_report"));
        expect(result.text).toContain("Grant the integration user read access to sys_db_object");
        expect(result.text).not.toContain("sys_db_view_table");
        expect(result.text).not.toContain("analytics_visualization");
        expect(result.text).not.toContain("HTTP 403");
      });

      it("reads nothing past the lookup's three tables, and the view lookup is made once", async () => {
        const h = await harness({ fixture: HIDDEN_PARENT, fail: viewsRefused });
        await h.call(tool, args);
        expect(h.tablesRead().filter((table) => table === "sys_db_view_table")).toHaveLength(1);
        expect(h.tablesRead().filter((table) => table === "sys_db_object")).toHaveLength(1);
      });

      it("says the same for a name the metadata read showed no row for, when the anchor row is missing too", async () => {
        // Every row hidden: not even the asked table's. The cause is the read, not a missing table.
        const h = await harness({ fixture: { ...HIDDEN_PARENT, absent: [...HIDDEN_PARENT.absent, "sys_report"] }, fail: viewsRefused });
        const result = await h.call(tool, args);
        expectRefusedBeforeData(h, result);
        expect(result.text).toContain("the instance returned no sys_db_object rows to the integration user (HTTP 200)");
        expect(result.text).toContain("Grant the integration user read access to sys_dictionary and sys_db_object, or set");
        expect(result.text).not.toContain("sys_db_view_table");
        expect(result.text).not.toContain("does not exist");
      });

      it("keeps a refused view check as the cause when the anchor row came back (the read worked)", async () => {
        // sys_report is no table here: a database view's name, say. The read worked, so the view check is the cause.
        const fixture: FieldTypeFixture = { ...HIDDEN_PARENT, parents: {}, hiddenRows: [], absent: ["sys_report", "sys_dictionary", "sys_documentation", "sys_choice"] };
        const h = await harness({ fixture, fail: viewsRefused });
        const result = await h.call(tool, args);
        expectRefusedBeforeData(h, result);
        expect(result.text).toContain("refused the sys_db_view_table read (HTTP 403)");
        expect(result.text).toContain("Grant the integration user read access to sys_db_view_table");
      });

      it("does not turn into a different cause by a 5xx on the view lookup", async () => {
        const h = await harness({ fixture: HIDDEN_PARENT, fail: { sys_db_view_table: http(503) } });
        const result = await h.call(tool, args);
        expectRefusedBeforeData(h, result);
        expect(result.text).toContain(UNREADABLE("sys_report"));
      });
    });
  }

  it("reads no more, and says no less, than before for a table with a complete chain", async () => {
    // Control: the same tools over a world where the account sees everything do not refuse.
    const world: FieldTypeFixture = { dictionary: HIDDEN_PARENT.dictionary, parents: { sys_report: [] }, absent: [], views: {} };
    const h = await harness({ fixture: world });
    const result = await h.call("sn_schema", { table: "sys_report" });
    expect(result.isError, result.text).toBe(false);
  });
});

describe("the order of the causes, through the dispatcher", () => {
  // The plan of sn_schema: the table, sys_dictionary, sys_db_object, sys_documentation, sys_choice. The plan
  // of sn_history: the table, sys_db_object, sys_dictionary, sys_audit, sys_journal_field, sys_flow_context.
  const TOOLS = [
    { tool: "sn_schema", args: { table: "u_ghost" }, later: ["sys_documentation", "sys_choice"] },
    { tool: "sn_history", args: { table: "u_ghost", sys_id: SYS_ID }, later: ["sys_audit", "sys_journal_field"] },
  ] as const;
  const gapAt = (...tables: readonly string[]): Partial<FieldTypeFixture> => ({
    parents: Object.fromEntries(tables.map((table) => [table, ["analytics_hidden"]])),
    hiddenRows: ["analytics_hidden"],
  });
  // u_ghost has no sys_db_object row, but the anchor row came back: the read worked.
  const GHOST_WITH_ANCHOR: FieldTypeFixture = { dictionary: HIDDEN_PARENT.dictionary, parents: {}, absent: ["u_ghost"], views: {} };

  for (const { tool, args, later } of TOOLS) {
    describe(tool, () => {
      it("a table that does not exist comes before a parent that could not be read", async () => {
        const h = await harness({ fixture: { ...GHOST_WITH_ANCHOR, ...gapAt(later[0]) } });
        const result = await h.call(tool, args);
        expect(result.isError).toBe(true);
        expect(result.text).toContain('Table "u_ghost" does not exist on this instance: sys_db_object has no row for it. Check the table name.');
        expect(result.text).not.toContain("could not be read");
      });

      it("a name with no row, the anchor back and the view check refused, still names the refused check", async () => {
        const h = await harness({ fixture: GHOST_WITH_ANCHOR, fail: viewsRefused });
        const result = await h.call(tool, args);
        // The anchor came back and the view check was refused: the refused check is the cause for the name, as before.
        expect(result.isError).toBe(true);
        expect(result.text).toContain("refused the sys_db_view_table read (HTTP 403)");
      });

      it("the dictionary's own cause comes before a parent that could not be read", async () => {
        const h = await harness({ fixture: HIDDEN_PARENT, fail: { ...viewsRefused, sys_dictionary: http(403) } });
        const result = await h.call(tool, { ...args, table: "sys_report" });
        expect(result.isError).toBe(true);
        expect(result.text).toContain("refused the sys_dictionary read (HTTP 403)");
        expect(result.text).toContain("Grant the integration user read access to sys_dictionary");
        expect(result.text).not.toContain("the parent table of");
      });

      it("a parent that could not be read comes before a refused view check, whichever table has which", async () => {
        const h = await harness({ fixture: { ...GHOST_WITH_ANCHOR, ...gapAt(later[0]) }, fail: viewsRefused });
        const result = await h.call(tool, args);
        expect(result.isError).toBe(true);
        expect(result.text).toContain(UNREADABLE(later[0]));
        expect(result.text).not.toContain("sys_db_view_table");
      });

      it("names the first table with a gap in the plan's order, not the last", async () => {
        const h = await harness({ fixture: { ...GHOST_WITH_ANCHOR, absent: [], ...gapAt(...later) } });
        const result = await h.call(tool, { ...args, table: "incident" });
        expect(result.text).toContain(UNREADABLE(later[0]));
        expect(result.text).not.toContain(`"${later[1]}"`);
      });
    });
  }
});

describe("the opt-out and the grant, named by W1's refusal, work", () => {
  it("`not_required` lets the same call through by name only, on the same fixture", async () => {
    const h = await harness({ fixture: HIDDEN_PARENT, fail: viewsRefused, dictionaryMode: "not_required" });
    const result = await h.call("sn_schema", { table: "sys_report" });
    expect(result.isError, result.text).toBe(false);
    expect(result.text).not.toContain("Field types");
  });

  it("the grant (the account sees the rows) lets it through under `required`", async () => {
    const h = await harness({ fixture: { dictionary: HIDDEN_PARENT.dictionary, parents: { sys_report: ["task"] }, absent: [], views: {} } });
    const result = await h.call("sn_schema", { table: "sys_report" });
    expect(result.isError, result.text).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// W2: sn_schema under `not_required`
// ---------------------------------------------------------------------------

describe("W2: sn_schema under `not_required` names the metadata read the instance refused", () => {
  const world: FieldTypeFixture = { dictionary: [], parents: {}, absent: [], views: {} };
  const mode = { dictionaryMode: "not_required" } as const;
  const refused = (read: string) => `sn_schema could not read ${read} for "sys_report": the instance refused the read (HTTP 403).`;

  for (const read of ["sys_documentation", "sys_choice"] as const) {
    it(`${read} refused: the specific text and a remedy that works, then \`fields_only: true\` succeeds on the same fixture`, async () => {
      const h = await harness({ fixture: world, fail: { [read]: http(403) }, ...mode });
      const result = await h.call("sn_schema", { table: "sys_report" });
      expect(result.isError).toBe(true);
      expect(result.text).toContain(refused(read));
      expect(result.text).toContain(`Grant the integration user read access to ${read}, or call again with fields_only: true.`);
      expect(result.text).toContain("Error category: authorization.");
      expect(result.text).not.toContain("ServiceNow access was denied");
      expect(result.text).not.toContain(SECRET);

      const again = await h.call("sn_schema", { table: "sys_report", fields_only: true });
      expect(again.isError, again.text).toBe(false);
      expect(again.text).not.toContain(read);
    });
  }

  it("sys_db_object refused (the hierarchy): the specific text, and `fields_only: true` skips it", async () => {
    // The lookup's own sys_db_object read is not made under not_required; the tool's hierarchy read is.
    const h = await harness({ fixture: world, fail: { sys_db_object: http(403) }, ...mode });
    const result = await h.call("sn_schema", { table: "sys_report" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(refused("sys_db_object"));
    expect(result.text).toContain("Grant the integration user read access to sys_db_object, or call again with fields_only: true.");
    const again = await h.call("sn_schema", { table: "sys_report", fields_only: true });
    expect(again.isError, again.text).toBe(false);
  });

  it("sys_dictionary refused: the grant is the only remedy, and `fields_only: true` still fails with the same text", async () => {
    const h = await harness({ fixture: world, fail: { sys_dictionary: http(403) }, ...mode });
    const result = await h.call("sn_schema", { table: "sys_report" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(refused("sys_dictionary"));
    expect(result.text).toContain("Grant the integration user read access to sys_dictionary.");
    expect(result.text).not.toContain("fields_only");
    const again = await h.call("sn_schema", { table: "sys_report", fields_only: true });
    expect(again.isError).toBe(true);
    expect(again.text).toContain(refused("sys_dictionary"));
  });

  it("a 5xx, a timeout and a sign-in failure on the same read keep their old handling", async () => {
    const cases: Array<[Error, RegExp, string]> = [
      [http(500), /upstream/iu, "category: upstream"],
      [createToolError("timeout", "retry_if_safe_and_idempotent"), /timed out|timeout/iu, "category: timeout"],
      [http(401), /authentication|sign-in|credentials/iu, "category: authentication"],
    ];
    for (const [error, pattern, category] of cases) {
      const h = await harness({ fixture: world, fail: { sys_documentation: error }, ...mode });
      const result = await h.call("sn_schema", { table: "sys_report" });
      expect(result.isError, category).toBe(true);
      expect(result.text, category).toContain(category);
      expect(result.text, category).toMatch(pattern);
      expect(result.text, category).not.toContain("could not read sys_documentation");
      expect(result.text, category).not.toContain("refused the read");
    }
  });

  it("says the same under `required`, where the lookup passed and only the tool's own read was refused", async () => {
    const complete: FieldTypeFixture = { dictionary: HIDDEN_PARENT.dictionary, parents: { sys_report: [] }, absent: [], views: {} };
    const h = await harness({ fixture: complete, fail: { sys_documentation: http(403) } });
    const result = await h.call("sn_schema", { table: "sys_report" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("sn_schema could not read sys_documentation for \"sys_report\": the instance refused the read (HTTP 403).");
    expect(result.text).not.toContain("Field types");
    const again = await h.call("sn_schema", { table: "sys_report", fields_only: true });
    expect(again.isError, again.text).toBe(false);
  });

  it("makes no read beyond the schema's own, and none twice for a refusal", async () => {
    const h = await harness({ fixture: world, fail: { sys_documentation: http(403) }, ...mode });
    await h.call("sn_schema", { table: "sys_report" });
    const tables = h.tablesRead();
    expect(tables.every((table) => (METADATA as readonly string[]).includes(table))).toBe(true);
    expect(tables.filter((table) => table === "sys_documentation")).toHaveLength(1);
  });
});
