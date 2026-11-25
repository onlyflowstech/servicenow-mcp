/**
 * A dispatcher harness for table, field and attachment policy tests: the real
 * MCP server and tool registry behind an in-memory transport, with a spy
 * ServiceNow client that records every request and answers from a callback.
 * Synthetic data only.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { vi } from "vitest";

import type { ServiceNowClient } from "../../src/client.js";
import type { ServiceNowConfig } from "../../src/config.js";
import type { EncodedQueryAccessPolicyInput } from "../../src/encoded-query-policy.js";
import type {
  ExecutionContextDependencies,
  ToolAuditRecord,
} from "../../src/execution-context.js";
import type { FieldPolicyConfigurationInput } from "../../src/field-policy.js";
import type { FieldTypeLoader } from "../../src/hidden-values.js";
import type { MetadataCacheConfigInput } from "../../src/metadata-cache.js";
import type { ProfileManager } from "../../src/profile-manager.js";
import { createMcpServer } from "../../src/server.js";
import { createTableAccessPolicy, type TableAccessPolicyInput } from "../../src/table-policy.js";
import { registerServiceNowTools } from "../../src/tools/index.js";
import { fieldTypeAnswer, noHiddenFieldTypes, type FieldTypeFixture } from "./field-types.js";

export const SYS_ID = "a".repeat(32);
export const OTHER_SYS_ID = "b".repeat(32);
export const PROFILE = "policy-harness";

export type Operation = "get" | "getWithMeta" | "post" | "patch" | "delete" | "postBinary" | "getRaw";

export interface RecordedRequest {
  readonly operation: Operation;
  readonly path: string;
  readonly params: Readonly<Record<string, string>> | undefined;
}

export interface PolicyHarnessOptions {
  readonly tableAccess: TableAccessPolicyInput;
  readonly fieldPolicy?: FieldPolicyConfigurationInput;
  readonly encodedQueryAccess?: EncodedQueryAccessPolicyInput;
  readonly fieldTypes?: { readonly dictionary: "required" | "not_required" };
  /**
   * The field-type lookup. Omitted: no field is hidden by type. `"real"` runs
   * the production loader against `lookup`, answered like an instance.
   */
  readonly fieldTypeLoader?: FieldTypeLoader | "real";
  /** The sys_db_object, sys_dictionary and sys_db_view_table the instance holds. */
  readonly lookup?: FieldTypeFixture;
  /** Rows every table read returns. */
  readonly rows?: readonly Record<string, unknown>[];
  /** An override for any request; return undefined to fall through to the default answer. */
  readonly respond?: (request: RecordedRequest & { readonly body?: unknown }) => unknown;
  readonly metadataCache?: MetadataCacheConfigInput;
}

const EMPTY_LOOKUP: FieldTypeFixture = { dictionary: [], parents: {}, absent: [], views: {} };

export async function connectPolicyHarness(options: PolicyHarnessOptions) {
  const records: ToolAuditRecord[] = [];
  const requests: RecordedRequest[] = [];
  const rows = options.rows ?? [{ sys_id: SYS_ID }];
  const lookup = options.lookup ?? EMPTY_LOOKUP;
  const config: ServiceNowConfig = {
    instance: "https://policy-harness.service-now.com",
    user: "policy-user",
    password: "unused-test-placeholder",
    displayValue: "true",
    relDepth: 3,
    ...(options.metadataCache === undefined ? {} : { metadataCache: options.metadataCache }),
  };
  const record = (operation: Operation, path: string, params: Record<string, string> | undefined, body?: unknown) => {
    const request: RecordedRequest = Object.freeze({ operation, path, params });
    requests.push(request);
    return options.respond?.({ ...request, body });
  };
  const spy = (operation: Operation) =>
    vi.fn(async (path: string, ...rest: unknown[]) => {
      const params = (
        operation === "get" || operation === "getWithMeta"
          ? rest[0]
          : operation === "post"
            ? rest[1]
            : operation === "postBinary"
              ? rest[2]
              : undefined
      ) as Record<string, string> | undefined;
      const answer = record(operation, path, params, rest[0]);
      if (answer !== undefined) return answer;
      const typed = operation === "get" || operation === "getWithMeta" ? fieldTypeAnswer(path, params, lookup) : undefined;
      if (typed !== undefined) return operation === "getWithMeta" ? typed : typed.data;
      if (operation === "getWithMeta") {
        return { data: { result: rows }, status: 200, headers: new Headers() };
      }
      if (operation === "getRaw") return { data: Buffer.from("bytes"), contentType: "text/plain" };
      return { result: operation === "get" ? rows : rows[0] };
    });
  const serviceNowClient = {
    get: spy("get"),
    getWithMeta: spy("getWithMeta"),
    post: spy("post"),
    patch: spy("patch"),
    delete: spy("delete"),
    postBinary: spy("postBinary"),
    getRaw: spy("getRaw"),
  } as unknown as ServiceNowClient;
  const getClient = vi.fn(() => serviceNowClient);
  const profileManager = {
    getProfile: vi.fn(() => ({
      instance: config.instance,
      username: config.user,
      credential: "env:POLICY_HARNESS_SECRET_IS_NEVER_READ",
      authType: "basic" as const,
    })),
    getConfig: vi.fn(() => config),
    getClient,
  } as unknown as ProfileManager;
  const tableAccess = createTableAccessPolicy(options.tableAccess);
  const loader = options.fieldTypeLoader === "real" ? undefined : options.fieldTypeLoader ?? noHiddenFieldTypes;
  const executionContext: ExecutionContextDependencies = {
    requestMetadataProvider: {
      resolve: ({ requestId }) => ({
        correlationId: `policy-harness-${String(requestId)}`,
        identity: { ownerId: "policy-owner", clientId: "policy-client" },
      }),
    },
    effectivePolicyProvider: {
      resolve: () => ({
        id: "policy-harness",
        revision: "policy-harness",
        tableAccess,
        ...(options.fieldPolicy === undefined ? {} : { fieldPolicy: options.fieldPolicy }),
        ...(options.encodedQueryAccess === undefined ? {} : { encodedQueryAccess: options.encodedQueryAccess }),
        ...(options.fieldTypes === undefined ? {} : { fieldTypes: options.fieldTypes }),
      }),
    },
    ...(loader === undefined ? {} : { fieldTypeLoader: loader }),
    auditSink: {
      write: (entry) => records.push(entry),
      writePreContext: () => {},
    },
  };
  const server = await createMcpServer({
    dependencies: { profileManager, executionContext },
    register: (surface, dependencies) =>
      registerServiceNowTools(surface, dependencies.profileManager, dependencies.executionContext),
  });
  const client = new Client({ name: "policy-harness-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const close = async () => {
    await client.close();
    if (server.isConnected()) await server.close();
  };
  const call = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: { profile: PROFILE, ...args } });
  return { client, call, close, records, requests, getClient, serviceNowClient };
}

export type PolicyHarness = Awaited<ReturnType<typeof connectPolicyHarness>>;

export function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const first = result.content[0];
  if (!first || first.type !== "text") throw new Error("Expected text response");
  return first.text;
}

/** Every text the result carries: its content blocks and its structured content. */
export function fullTextOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const texts = (result.content as Array<{ type: string; text?: string }>)
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "");
  return [...texts, JSON.stringify(result.structuredContent ?? null)].join("\n");
}
