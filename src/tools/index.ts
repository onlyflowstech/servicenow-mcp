import { atfResultStore } from "../atf-result-cache.js";
/**
 * High-level ServiceNow tool registry.
 *
 * Tool-local Zod schemas describe handler inputs. Registration composes each
 * one with the required profile selector, making the resulting Zod object the
 * single source for both MCP discovery and runtime validation.
 *
 * @module tools
 */

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/types.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { types as utilTypes } from "node:util";

import {
  createServiceNowOperations,
  runWithServiceNowRequestSignal,
  type ServiceNowClient,
} from "../client.js";
import type { ServiceNowConfig } from "../config.js";
import { CallMetrics } from "../call-metrics.js";
import { createCachedServiceNowOperations } from "../metadata-cache.js";
import {
  FIELD_TYPES_UNAVAILABLE,
  fieldTypesRefusal,
  hiddenFieldScope as hiddenFieldScopeFor,
  loadFieldTypes,
  runWithHiddenFieldScope,
  scopeTableBehind,
  type FieldTypes,
  type HiddenFieldScope,
} from "../hidden-values.js";
import {
  fieldPolicyDenialMessage,
  isFieldPolicyError,
  runWithFieldPolicyConfiguration,
} from "../field-policy.js";
import {
  ENCODED_QUERY_MIGRATION_MESSAGE,
  isEncodedQueryPolicyError,
  rawReadResponseByteCap,
} from "../encoded-query-policy.js";
import { isCredentialSourceDescriptor } from "../profile-credentials.js";
import {
  incidentJournalMigrationMessage,
  isIncidentJournalPolicyError,
} from "../incident-journal-policy.js";
import {
  isWriteValuePolicyError,
  writeValueDenialMessage,
} from "../write-value-policy.js";
import { atfHandlerSettings } from "../atf-config.js";
import { atfPolicyDenialMessage, isAtfPolicyError } from "../atf-policy.js";
import {
  createAuditRecord,
  createExecutionContext,
  createPreContextAuditRecord,
  emitAudit,
  emitPreContextAudit,
  fallbackRequestMetadata,
  immutableRequestMetadata,
  requestCancellationAuditReason,
  type ExecutionContext,
  type ExecutionContextDependencies,
  type PreContextAuditRecord,
  type RequestMetadata,
  type ToolAuditRecord,
  type ToolAuditDisposition,
} from "../execution-context.js";
import {
  credentialFingerprint,
  normalizeInstanceUrl,
  type Profile,
  type ProfileManager,
} from "../profile-manager.js";
import type { McpServerRegistrationSurface } from "../server.js";
import {
  TablePolicyError,
  allowlistNamesTable,
  authorizeTableAccessPlan,
  isTablePolicyError,
  isUnreachableTable,
  isWriteNamedOnlyTable,
  tablePolicyDenialMessage,
} from "../table-policy.js";
import { StructuredQueryError } from "../structured-query.js";
import { createResponseBytesTooSmallError, createToolError, formatToolError } from "../tool-error.js";
import { err } from "../utils.js";

import { allToolModules } from "./catalog.js";

import * as aggregate from "./aggregate.js";
import * as atf from "./atf.js";
import * as attach from "./attach.js";
import * as batch from "./batch.js";
import * as codesearch from "./codesearch.js";
import * as create from "./create.js";
import * as del from "./delete.js";
import * as discover from "./discover.js";
import * as get from "./get.js";
import * as health from "./health.js";
import * as nl from "./nl.js";
import * as profile from "./profile.js";
import * as query from "./query.js";
import * as relationships from "./relationships.js";
import * as schema from "./schema.js";
import { schemaCacheBinding } from "./schema-module.js";
import * as syslog from "./syslog.js";
import * as update from "./update.js";
import {
  finalizeEnvelopeResult,
  isCallerSizedTool,
  withCallMetadata,
  withoutCallMetadata,
} from "./result-envelope.js";
import { guardedHandlerResult } from "./handler-result.js";
import {
  profileNameSchema,
  SILENT_TOOL_MODULE_LOGGER,
  snapshotIssuedToolSchema,
  snapshotToolModuleCatalog,
  type ContextOnlyToolModuleContract,
  type SchemaCacheBinding,
  type ServiceNowToolHandlerServices,
  type ServiceNowToolModuleContract,
  type ToolModuleContract,
  type ToolModuleLogger,
} from "./tool-module.js";

export {
  defineContextOnlyToolModule,
  defineServiceNowToolModule,
  profileNameSchema,
  profileOutputSchema,
  validateToolModuleCatalog,
  withRequiredProfile,
  withResolvedProfileOutput,
} from "./tool-module.js";
export type {
  AnyZodObject,
  ContextOnlyToolHandlerServices,
  RequiredToolAnnotations,
  SchemaCacheBinding,
  ServiceNowToolHandlerServices,
  ServiceNowToolSettings,
  ToolDefinition,
  ToolModuleContract,
  ToolModuleLogger,
  ToolModuleRequirements,
} from "./tool-module.js";
export {
  envelopeCompatibilityResult,
  finalizeEnvelopeResult,
  productionToolOutputSchemas,
  resultMetadataSchema,
  resultPaginationSchema,
  withStructuredResultEnvelope,
} from "./result-envelope.js";

type RegistrationServer = Pick<McpServerRegistrationSurface, "registerTool">;

type ProfileResolution =
  | {
      kind: "resolved";
      metadata: { readonly authType?: Profile["authType"] };
      canonicalInstance: string;
    }
  | { kind: "unknown" }
  | { kind: "invalid" };

/** Standard tools that resolve a client/config only after profile validation. */
export const tools = [
  query,
  get,
  create,
  update,
  del,
  batch,
  aggregate,
  schema,
  health,
  attach,
  relationships,
  syslog,
  codesearch,
  discover,
  atf,
  nl,
] as const;

/** Read-only diagnostic tool; it deliberately never resolves credentials. */
export const profileTools = [profile] as const;

/** Contract-bearing modules consumed by the registration dispatcher. */
export const toolModules = allToolModules;

export const REGISTERED_TOOL_COUNT = toolModules.length;

/**
 * Register all 26 published tools through the SDK's high-level API.
 *
 * The contract factory retains each module's inferred Zod type while this
 * dispatcher consumes its deliberately erased, runtime-validated boundary.
 */
export async function registerServiceNowTools(
  mcpServer: RegistrationServer,
  profileManager: ProfileManager,
  contextDependencies: ExecutionContextDependencies,
  logger: ToolModuleLogger = SILENT_TOOL_MODULE_LOGGER
): Promise<void> {
  await registerServiceNowToolModules(
    mcpServer,
    profileManager,
    contextDependencies,
    toolModules,
    logger
  );
}

/** Register an explicit catalog after an all-or-nothing contract preflight. */
export async function registerServiceNowToolModules(
  mcpServer: RegistrationServer,
  profileManager: ProfileManager,
  contextDependencies: ExecutionContextDependencies,
  modules: readonly ToolModuleContract[],
  logger: ToolModuleLogger = SILENT_TOOL_MODULE_LOGGER
): Promise<void> {
  if (!logger || typeof logger.write !== "function") {
    throw new TypeError("tool module logger must implement write");
  }
  const catalog = snapshotToolModuleCatalog(modules);
  const plans = Object.freeze(
    catalog.map((module) =>
      Object.freeze({ module, config: toolRegistrationConfig(module) })
    )
  );
  await preflightSdkToolConfigurations(plans);
  for (const { module, config } of plans) {
    if (module.runtime === "servicenow") {
      registerStandardTool(
        mcpServer,
        profileManager,
        contextDependencies,
        module,
        logger,
        config
      );
    } else {
      registerProfileDiagnostic(
        mcpServer,
        profileManager,
        contextDependencies,
        module,
        logger,
        config
      );
    }
  }
}

function toolRegistrationConfig(tool: ToolModuleContract) {
  return Object.freeze({
    description: tool.definition.description,
    inputSchema: snapshotIssuedToolSchema(tool.inputSchema, "input"),
    outputSchema: snapshotIssuedToolSchema(tool.outputSchema, "output"),
    annotations: tool.definition.annotations,
  });
}

type ToolRegistrationPlan = Readonly<{
  module: ToolModuleContract;
  config: ReturnType<typeof toolRegistrationConfig>;
}>;

/**
 * Validator factory for the preflight client only. It compiles nothing; a
 * validator it returns rejects every input, so it cannot silently accept
 * tool output if the preflight ever started calling tools.
 *
 * Output schemas are therefore no longer compiled at preflight, so a
 * malformed one (bad regex, dangling $ref, wrong keyword types) is not
 * refused here; validateDiscoveredToolConfigurations only checks the
 * discovery shape. The strict-Ajv test in
 * test/snsdk-50-structured-output.test.ts, which compiles every advertised
 * schema in CI, is what guards against malformed ones.
 */
const PREFLIGHT_INERT_SCHEMA_VALIDATOR: jsonSchemaValidator = Object.freeze({
  getValidator: () => () => ({
    valid: false as const,
    data: undefined,
    errorMessage: "preflight client does not validate tool output",
  }),
});

/** Materialize and discover every frozen config before target writes. */
async function preflightSdkToolConfigurations(
  plans: readonly ToolRegistrationPlan[]
): Promise<void> {
  const preflight = new McpServer(
    { name: "servicenow-tool-catalog-preflight", version: "0.0.0" },
    { capabilities: { tools: {} } }
  );
  for (const { module, config } of plans) {
    preflight.registerTool(module.definition.name, config, async () => ({
      content: [{ type: "text", text: "registration preflight only" }],
      structuredContent: { profile: "registration-preflight" },
    }));
  }
  // The preflight never calls a tool, so the client's output-schema
  // validators would be compiled by Ajv on listTools() and never used. Hand
  // it an inert validator factory instead. This client is private to the
  // preflight; the server's own input/output validation is unaffected.
  const client = new Client(
    {
      name: "servicenow-tool-catalog-preflight-client",
      version: "0.0.0",
    },
    { jsonSchemaValidator: PREFLIGHT_INERT_SCHEMA_VALIDATOR }
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await preflight.connect(serverTransport);
    await client.connect(clientTransport);
    const discovered = (await client.listTools()).tools;
    validateDiscoveredToolConfigurations(plans, discovered);
  } finally {
    await client.close().catch(() => {});
    if (preflight.isConnected()) await preflight.close().catch(() => {});
  }
}

function validateDiscoveredToolConfigurations(
  plans: readonly ToolRegistrationPlan[],
  discovered: readonly unknown[]
): void {
  if (discovered.length !== plans.length) {
    throw new TypeError("SDK tool catalog preflight returned an incomplete catalog");
  }
  const byName = new Map<string, Readonly<Record<string, unknown>>>();
  for (const candidate of discovered) {
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
      throw new TypeError("SDK tool catalog preflight returned an invalid tool");
    }
    const record = candidate as Readonly<Record<string, unknown>>;
    if (typeof record.name !== "string" || byName.has(record.name)) {
      throw new TypeError("SDK tool catalog preflight returned an invalid tool name");
    }
    byName.set(record.name, record);
  }
  for (const { module } of plans) {
    const discoveredTool = byName.get(module.definition.name);
    if (!discoveredTool) {
      throw new TypeError("SDK tool catalog preflight omitted a tool");
    }
    validateDiscoveryObjectSchema(
      module.definition.name,
      "input",
      discoveredTool.inputSchema
    );
    validateDiscoveryObjectSchema(
      module.definition.name,
      "output",
      discoveredTool.outputSchema
    );
  }
}

function validateDiscoveryObjectSchema(
  toolName: string,
  kind: "input" | "output",
  candidate: unknown
): void {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    throw new TypeError(`${toolName}: SDK ${kind} discovery schema is invalid`);
  }
  const schema = candidate as Readonly<Record<string, unknown>>;
  const properties = schema.properties;
  const required = schema.required;
  if (
    schema.type !== "object" ||
    schema.additionalProperties !== false ||
    typeof properties !== "object" ||
    properties === null ||
    Array.isArray(properties) ||
    !Array.isArray(required) ||
    !required.includes("profile")
  ) {
    throw new TypeError(`${toolName}: SDK ${kind} discovery schema is incomplete`);
  }
  const profileProperty = Reflect.get(properties, "profile");
  if (
    typeof profileProperty !== "object" ||
    profileProperty === null ||
    Reflect.get(profileProperty, "type") !== "string"
  ) {
    throw new TypeError(`${toolName}: SDK ${kind} discovery profile is invalid`);
  }
  try {
    JSON.stringify(schema);
  } catch {
    throw new TypeError(`${toolName}: SDK ${kind} discovery schema is not materializable`);
  }
}

function registerStandardTool(
  mcpServer: RegistrationServer,
  profileManager: ProfileManager,
  sharedContextDependencies: ExecutionContextDependencies,
  tool: ServiceNowToolModuleContract,
  logger: ToolModuleLogger,
  registrationConfig: ReturnType<typeof toolRegistrationConfig>
): void {
  mcpServer.registerTool(
    tool.definition.name,
    registrationConfig,
    async (args, extra) => {
      // Started before anything else, so `timing.total_ms` covers the whole call.
      const metrics = new CallMetrics();
      const contextDependencies = dependenciesForToolInvocation(
        sharedContextDependencies
      );
      const request = await resolveRequestMetadata(
        tool.definition.name,
        extra,
        contextDependencies
      );
      if (request.kind === "cancelled") {
        auditPreContextCancellation(
          contextDependencies,
          tool.definition.name,
          request.metadata,
          request.reason
        );
        return err(
          `Tool ${JSON.stringify(tool.definition.name)} was cancelled. ` +
            `Correlation ID: ${request.metadata.correlationId}.`
        );
      }
      if (request.kind === "unavailable") {
        auditPreContextRejection(
          contextDependencies,
          tool.definition.name,
          request.metadata
        );
        return err(
          `Request metadata could not be initialized. Correlation ID: ${request.metadata.correlationId}.`
        );
      }

      // The SDK has already validated and transformed this composed schema.
      // Reassert the shared selector type because the SDK's generic callback
      // widens an extended AnyZodObject property to unknown in TypeScript.
      const profileName = profileNameSchema.parse(args.profile);
      const resolution = resolveProfile(profileManager, profileName);
      if (resolution.kind === "unknown") {
        auditInvocation(
          contextDependencies,
          { outcome: "profile_rejected", reason: "unknown_profile" },
          tool.definition.name,
          request.metadata
        );
        return correlateErrorResult(
          unknownProfile(profileName),
          request.metadata.correlationId
        );
      }
      if (resolution.kind === "invalid") {
        auditInvocation(
          contextDependencies,
          { outcome: "profile_rejected", reason: "invalid_profile" },
          tool.definition.name,
          request.metadata
        );
        return correlateErrorResult(
          invalidProfile(profileName),
          request.metadata.correlationId
        );
      }

      const binding = Object.freeze({
        name: profileName,
        instance: resolution.canonicalInstance,
      });
      let context: ExecutionContext;
      try {
        context = await createExecutionContext(
          request.metadata,
          binding,
          tool.definition.name,
          contextDependencies.effectivePolicyProvider,
          contextDependencies.requestSignal
        );
      } catch {
        const cancellation = cancellationResultIfIssued(
          contextDependencies,
          contextDependencies.requestSignal,
          binding,
          tool.definition.name,
          request.metadata
        );
        if (cancellation) return cancellation;
        auditInvocation(
          contextDependencies,
          {
            outcome: "context_rejected",
            reason: "policy_context_unavailable",
            profile: binding,
          },
          tool.definition.name,
          request.metadata
        );
        return err(
          `Request context could not be initialized. Correlation ID: ${request.metadata.correlationId}.`
        );
      }
      const contextCancellation = cancellationResultIfIssued(
        contextDependencies,
        context.signal,
        binding,
        tool.definition.name,
        request.metadata
      );
      if (contextCancellation) return contextCancellation;

      // Resolve and authorize the complete table plan before configuration,
      // credential-bearing client construction, or handler execution. The
      // resolver also canonicalizes caller-selected table identifiers so the
      // value evaluated by policy is the value used by the handler.
      const resolvePlan = () => {
        const planned = runWithFieldPolicyConfiguration(
          context.effectivePolicy.fieldPolicy,
          () => tool.resolveAccess(args, context.effectivePolicy)
        );
        authorizeTableAccessPlan(
          context.effectivePolicy.tableAccess,
          planned.requests,
          tool.definition.name
        );
        return planned;
      };
      const policyRejection = (error: unknown) => {
        const cancellation = cancellationResultIfIssued(
          contextDependencies,
          context.signal,
          binding,
          tool.definition.name,
          request.metadata
        );
        if (cancellation) return cancellation;
        const encodedQueryDenied = isEncodedQueryPolicyError(error);
        const structuredQueryDenied = error instanceof StructuredQueryError;
        const journalUpdateDenied =
          isIncidentJournalPolicyError(error) &&
          error.reason === "generic_journal_update" &&
          error.field !== undefined;
        // A field-policy denial is a distinct failure from a table denial and
        // is fixed in a different configuration key. Reporting it as
        // "table access denied" points the operator at the wrong place.
        const fieldAccessDenied =
          !journalUpdateDenied && isFieldPolicyError(error);
        // A bounded-value denial is not a table denial: it is not fixed in
        // tableAccess.writeTables. Reporting it as one sends the operator to
        // edit a key that cannot change the outcome.
        const writeValueDenied = isWriteValuePolicyError(error);
        // An ATF execution denial is lifted by the profile's atf.execute
        // grant, never by a table rule, so it must not read as one.
        const atfExecutionDenied = isAtfPolicyError(error);
        auditInvocation(
          contextDependencies,
          {
            outcome: "policy_rejected",
            reason: encodedQueryDenied
              ? "encoded_query_denied"
              : structuredQueryDenied
                ? "structured_query_denied"
                : journalUpdateDenied
                  ? "journal_update_denied"
                  : fieldAccessDenied
                    ? "field_access_denied"
                    : writeValueDenied
                      ? "write_value_denied"
                      : atfExecutionDenied
                        ? "atf_execution_denied"
                        : "table_access_denied",
            profile: binding,
          },
          tool.definition.name,
          request.metadata
        );
        return err(
          encodedQueryDenied
            ? `${ENCODED_QUERY_MIGRATION_MESSAGE} Correlation ID: ${context.correlationId}.`
            : structuredQueryDenied
              ? `Structured query was denied by policy (${error.reason}). Correlation ID: ${context.correlationId}.`
              : journalUpdateDenied
                ? `${incidentJournalMigrationMessage(error.field!, tool.definition.name)} Correlation ID: ${context.correlationId}.`
                : fieldAccessDenied
                  ? `${fieldPolicyDenialMessage(error)} Correlation ID: ${context.correlationId}.`
                  : writeValueDenied
                    ? `${writeValueDenialMessage(error, tool.definition.name)} Correlation ID: ${context.correlationId}.`
                    : atfExecutionDenied
                      ? `${atfPolicyDenialMessage(error, tool.definition.name)} Correlation ID: ${context.correlationId}.`
                      : `${tableDenialMessage(error)} Correlation ID: ${context.correlationId}.`
        );
      };
      let access: ReturnType<typeof resolvePlan>;
      try {
        access = resolvePlan();
      } catch (error) {
        return policyRejection(error);
      }
      let authorizedArgs: Record<string, unknown> = access.args;

      // Profile existence is established before these credential-bearing
      // paths. Initialization errors are sanitized at this trust boundary.
      let config: ServiceNowConfig;
      try {
        config = profileManager.getConfig(context.profile.name);
      } catch {
        return clientInitializationFailure(
          contextDependencies,
          "client_initialization_failed",
          binding,
          tool.definition.name,
          request.metadata,
          context.correlationId
        );
      }
      let configInstance: string;
      try {
        configInstance = normalizeInstanceUrl(config.instance);
      } catch {
        return clientInitializationFailure(
          contextDependencies,
          "client_initialization_failed",
          binding,
          tool.definition.name,
          request.metadata,
          context.correlationId
        );
      }
      if (configInstance !== context.profile.instance) {
        return clientInitializationFailure(
          contextDependencies,
          "profile_binding_changed",
          binding,
          tool.definition.name,
          request.metadata,
          context.correlationId
        );
      }

      let client: ServiceNowClient;
      try {
        // Use the exact immutable configuration resolved and bound above.
        // A second resolver read here could select different rotating secret
        // material from the values the handler and preflight authorized.
        client = profileManager.getClient(context.profile.name, config);
      } catch {
        return clientInitializationFailure(
          contextDependencies,
          "client_initialization_failed",
          binding,
          tool.definition.name,
          request.metadata,
          context.correlationId
        );
      }

      const serviceNow = createCachedServiceNowOperations(
        createServiceNowOperations(client),
        // Scoped by instance AND credential identity. ServiceNow applies
        // per-user ACLs, and a cache hit bypasses the upstream read, so
        // two identities on one instance must never share a partition.
        `${context.profile.instance}|${credentialFingerprint(config)}`,
        config.metadataCache
      );

      // Type hiding: resolve the hidden-typed fields of every table in the
      // plan (memoized per credential; a warm call makes no request), then
      // prepare the plan again inside that scope, so every field check in it
      // and in the handler also refuses or drops those fields.
      //
      // It runs for every tool with field policies, whatever the cache or
      // the environment: without the memo (a bare passthrough) it costs its
      // two reads on every call. Only an injected `fieldTypeLoader` (code
      // that builds the dependencies; never a profile, config or env) can
      // stand in for the lookup.
      let hiddenFieldScope: HiddenFieldScope | undefined;
      if (tool.requirements.fieldPolicies.length > 0) {
        const loader = contextDependencies.fieldTypeLoader ?? loadFieldTypes;
        const tables = access.requests.map((entry) => entry.table);
        let types: FieldTypes;
        try {
          // The whole lookup (memo hit, reads, retry and its pause) is timed
          // as `field_types_ms`.
          types = await metrics.measure("field_types", () =>
            runWithServiceNowRequestSignal(
              context.signal,
              () =>
                loader(serviceNow, tables, {
                  forceRecache: authorizedArgs.force_recache === true,
                }),
              // Its own metrics: the call's reported cache outcome and upstream
              // time describe the reads the tool made, not this lookup (which
              // `field_types_ms` reports).
              new CallMetrics()
            )
          );
        } catch {
          const cancellation = cancellationResultIfIssued(
            contextDependencies,
            context.signal,
            binding,
            tool.definition.name,
            request.metadata
          );
          if (cancellation) return cancellation;
          types = FIELD_TYPES_UNAVAILABLE;
        }
        const resolved = hiddenFieldScopeFor(
          types,
          tables,
          context.effectivePolicy.fieldTypes.dictionary === "not_required"
        );
        if (resolved.scope === undefined) {
          const refusal = fieldTypesRefusal(types, tables);
          auditInvocation(
            contextDependencies,
            // Only a cause of this server's own policy is a policy rejection.
            // Anything else (a table that does not exist, an instance that
            // refused or failed a read, a chain that cannot be confirmed) is
            // not one, and is fixed by a grant to the integration user, a
            // retry, or the profile's fieldTypes opt-out.
            refusal.policy
              ? { outcome: "policy_rejected", reason: "field_access_denied", profile: binding }
              : {
                  outcome: "handler_error",
                  reason: "field_types_unavailable",
                  profile: binding,
                  error: refusal.auditError,
                },
            tool.definition.name,
            request.metadata
          );
          return err(`${refusal.message} Correlation ID: ${context.correlationId}.`);
        }
        if (resolved.degraded) {
          logger.write({
            level: "warn",
            event: "field_types.names_only",
            correlationId: context.correlationId,
            tool: tool.definition.name,
          });
        }
        hiddenFieldScope = resolved.scope;
        // A table that extends one no tool reaches, or a view that joins one,
        // is refused like the table itself. The scope already holds the chains.
        const behind = scopeTableBehind(hiddenFieldScope, tables, isUnreachableTable);
        if (behind !== undefined) {
          return policyRejection(
            new TablePolicyError({
              reason: "unsupported_table",
              operation: access.requests.find((entry) => entry.table === behind)?.operation ?? "read",
              table: behind,
              tool: tool.definition.name,
            })
          );
        }
        // A write to a table that extends one a "*" write grant does not cover
        // (a custom scheduled-job class) needs the table named, like its
        // parent. The scope already holds the chains: no request.
        for (const entry of access.requests) {
          if (entry.operation !== "write") continue;
          const covered = scopeTableBehind(hiddenFieldScope, [entry.table], (parent) =>
            isWriteNamedOnlyTable(parent, tool.definition.name)
          );
          if (
            covered !== undefined &&
            !allowlistNamesTable(context.effectivePolicy.tableAccess, "write", covered)
          ) {
            return policyRejection(
              new TablePolicyError({
                reason: "named_only",
                operation: "write",
                table: covered,
                tool: tool.definition.name,
              })
            );
          }
        }
        try {
          access = runWithHiddenFieldScope(hiddenFieldScope, resolvePlan);
        } catch (error) {
          return policyRejection(error);
        }
        authorizedArgs = access.args;
      }
      const inHiddenFieldScope = <T>(callback: () => T): T =>
        hiddenFieldScope === undefined
          ? callback()
          : runWithHiddenFieldScope(hiddenFieldScope, callback);

      let result: unknown;
      try {
        const services: ServiceNowToolHandlerServices = Object.freeze({
          serviceNow,
          ...(tool.definition.name === "sn_atf_run" || tool.definition.name === "sn_atf_results" ? { atfResults: atfResultStore(binding.name, config, JSON.stringify(context.effectivePolicy)) } : {}),
          // Partitioned like the metadata cache, plus the profile and its
          // effective policy: the policy decides which fields a schema shows.
          ...(tool.definition.name === "sn_schema"
            ? schemaCacheServices(context, config)
            : {}),
          settings: Object.freeze({
            instance: context.profile.instance,
            displayValue: config.displayValue,
            relDepth: config.relDepth,
            atf: atfHandlerSettings(config.atf),
          }),
          context,
          policy: context.effectivePolicy,
          logger,
        });
        result = await runWithServiceNowRequestSignal(context.signal, () =>
          inHiddenFieldScope(() =>
            runWithFieldPolicyConfiguration(context.effectivePolicy.fieldPolicy, () =>
              tool.invoke(authorizedArgs, services)
            )
          ),
          metrics
        );
      } catch (error) {
        const cancellation = cancellationResultIfIssued(
          contextDependencies,
          context.signal,
          binding,
          tool.definition.name,
          request.metadata
        );
        if (cancellation) return cancellation;
        // A table-policy denial raised inside a handler (an attachment
        // download from a credential table) is reported like one raised by
        // the plan.
        if (isTablePolicyError(error)) return policyRejection(error);
        // A journal denial raised inside a handler is a policy rejection, not
        // an internal fault. Without this it reaches the caller as "the
        // operation failed unexpectedly", which tells them nothing about the
        // tool they should have used.
        const journalDenied =
          isIncidentJournalPolicyError(error) &&
          error.reason === "generic_journal_update" &&
          error.field !== undefined;
        if (journalDenied) {
          auditInvocation(
            contextDependencies,
            {
              outcome: "policy_rejected",
              reason: "journal_update_denied",
              profile: binding,
            },
            tool.definition.name,
            request.metadata
          );
          return err(
            `${incidentJournalMigrationMessage(error.field!, tool.definition.name)} ` +
              `Correlation ID: ${context.correlationId}.`
          );
        }
        auditInvocation(
          contextDependencies,
          {
            outcome: "handler_error",
            reason: "handler_threw",
            profile: binding,
            error,
          },
          tool.definition.name,
          request.metadata
        );
        return correlatedToolError(error, context.correlationId);
      }

      const completionCancellation = cancellationResultIfIssued(
        contextDependencies,
        context.signal,
        binding,
        tool.definition.name,
        request.metadata
      );
      if (completionCancellation) return completionCancellation;
      return finalizeHandlerInvocation(
        result,
        registrationConfig.outputSchema,
        metrics,
        context.profile.name,
        contextDependencies,
        binding,
        tool.definition.name,
        request.metadata,
        context.correlationId,
        rawReadResponseByteCap(
          context.effectivePolicy.encodedQueryAccess,
          tool.definition.name,
          authorizedArgs.query === undefined ? undefined : authorizedArgs.table
        )
      );
    }
  );
}

function registerProfileDiagnostic(
  mcpServer: RegistrationServer,
  profileManager: ProfileManager,
  sharedContextDependencies: ExecutionContextDependencies,
  tool: ContextOnlyToolModuleContract,
  logger: ToolModuleLogger,
  registrationConfig: ReturnType<typeof toolRegistrationConfig>
): void {
  mcpServer.registerTool(
    tool.definition.name,
    registrationConfig,
    async (args, extra) => {
      // Started before anything else, so `timing.total_ms` covers the whole call.
      const metrics = new CallMetrics();
      const contextDependencies = dependenciesForToolInvocation(
        sharedContextDependencies
      );
      const request = await resolveRequestMetadata(
        tool.definition.name,
        extra,
        contextDependencies
      );
      if (request.kind === "cancelled") {
        auditPreContextCancellation(
          contextDependencies,
          tool.definition.name,
          request.metadata,
          request.reason
        );
        return err(
          `Tool ${JSON.stringify(tool.definition.name)} was cancelled. ` +
            `Correlation ID: ${request.metadata.correlationId}.`
        );
      }
      if (request.kind === "unavailable") {
        auditPreContextRejection(
          contextDependencies,
          tool.definition.name,
          request.metadata
        );
        return err(
          `Request metadata could not be initialized. Correlation ID: ${request.metadata.correlationId}.`
        );
      }

      const profileName = args.profile;
      const resolution = resolveProfile(profileManager, profileName);
      if (resolution.kind === "unknown") {
        auditInvocation(
          contextDependencies,
          { outcome: "profile_rejected", reason: "unknown_profile" },
          tool.definition.name,
          request.metadata
        );
        return correlateErrorResult(
          unknownProfile(profileName),
          request.metadata.correlationId
        );
      }
      if (resolution.kind === "invalid") {
        auditInvocation(
          contextDependencies,
          { outcome: "profile_rejected", reason: "invalid_profile" },
          tool.definition.name,
          request.metadata
        );
        return correlateErrorResult(
          invalidProfile(profileName),
          request.metadata.correlationId
        );
      }

      const binding = Object.freeze({
        name: profileName,
        instance: resolution.canonicalInstance,
      });
      let context: ExecutionContext;
      try {
        context = await createExecutionContext(
          request.metadata,
          binding,
          tool.definition.name,
          contextDependencies.effectivePolicyProvider,
          contextDependencies.requestSignal
        );
      } catch {
        const cancellation = cancellationResultIfIssued(
          contextDependencies,
          contextDependencies.requestSignal,
          binding,
          tool.definition.name,
          request.metadata
        );
        if (cancellation) return cancellation;
        auditInvocation(
          contextDependencies,
          {
            outcome: "context_rejected",
            reason: "policy_context_unavailable",
            profile: binding,
          },
          tool.definition.name,
          request.metadata
        );
        return err(
          `Request context could not be initialized. Correlation ID: ${request.metadata.correlationId}.`
        );
      }
      const contextCancellation = cancellationResultIfIssued(
        contextDependencies,
        context.signal,
        binding,
        tool.definition.name,
        request.metadata
      );
      if (contextCancellation) return contextCancellation;

      let authorizedArgs: Record<string, unknown>;
      try {
        const access = runWithFieldPolicyConfiguration(
          context.effectivePolicy.fieldPolicy,
          () => tool.resolveAccess(args, context.effectivePolicy)
        );
        authorizeTableAccessPlan(
          context.effectivePolicy.tableAccess,
          access.requests,
          tool.definition.name
        );
        authorizedArgs = access.args;
      } catch (error) {
        const cancellation = cancellationResultIfIssued(
          contextDependencies,
          context.signal,
          binding,
          tool.definition.name,
          request.metadata
        );
        if (cancellation) return cancellation;
        // Same classification as the primary dispatch path: a field-policy
        // denial is fixed in a different configuration key than a table one,
        // and a bounded-value denial is fixed in no configuration key at all.
        // No context-only tool reaches the write-value policy today; the
        // branch keeps the two paths from drifting apart again.
        const fieldAccessDenied = isFieldPolicyError(error);
        const writeValueDenied = isWriteValuePolicyError(error);
        const atfExecutionDenied = isAtfPolicyError(error);
        auditInvocation(
          contextDependencies,
          {
            outcome: "policy_rejected",
            reason: fieldAccessDenied
              ? "field_access_denied"
              : writeValueDenied
                ? "write_value_denied"
                : atfExecutionDenied
                  ? "atf_execution_denied"
                  : "table_access_denied",
            profile: binding,
          },
          tool.definition.name,
          request.metadata
        );
        return err(
          fieldAccessDenied
            ? `${fieldPolicyDenialMessage(error)} Correlation ID: ${context.correlationId}.`
            : writeValueDenied
              ? `${writeValueDenialMessage(error, tool.definition.name)} Correlation ID: ${context.correlationId}.`
              : atfExecutionDenied
                ? `${atfPolicyDenialMessage(error, tool.definition.name)} Correlation ID: ${context.correlationId}.`
                : `${tableDenialMessage(error)} Correlation ID: ${context.correlationId}.`
        );
      }

      let result: unknown;
      try {
        const services = Object.freeze({
          context,
          policy: context.effectivePolicy,
          logger,
          profileMetadata: Object.freeze({
            instance: context.profile.instance,
            authType: resolution.metadata.authType ?? "basic",
          }),
        });
        result = await runWithServiceNowRequestSignal(context.signal, () =>
          runWithFieldPolicyConfiguration(context.effectivePolicy.fieldPolicy, () =>
            tool.invoke(authorizedArgs, services)
          ),
          metrics
        );
      } catch (error) {
        const cancellation = cancellationResultIfIssued(
          contextDependencies,
          context.signal,
          binding,
          tool.definition.name,
          request.metadata
        );
        if (cancellation) return cancellation;
        // A journal denial raised inside a handler is a policy rejection, not
        // an internal fault. Without this it reaches the caller as "the
        // operation failed unexpectedly", which tells them nothing about the
        // tool they should have used.
        const journalDenied =
          isIncidentJournalPolicyError(error) &&
          error.reason === "generic_journal_update" &&
          error.field !== undefined;
        if (journalDenied) {
          auditInvocation(
            contextDependencies,
            {
              outcome: "policy_rejected",
              reason: "journal_update_denied",
              profile: binding,
            },
            tool.definition.name,
            request.metadata
          );
          return err(
            `${incidentJournalMigrationMessage(error.field!, tool.definition.name)} ` +
              `Correlation ID: ${context.correlationId}.`
          );
        }
        auditInvocation(
          contextDependencies,
          {
            outcome: "handler_error",
            reason: "handler_threw",
            profile: binding,
            error,
          },
          tool.definition.name,
          request.metadata
        );
        return correlatedToolError(error, context.correlationId);
      }

      const completionCancellation = cancellationResultIfIssued(
        contextDependencies,
        context.signal,
        binding,
        tool.definition.name,
        request.metadata
      );
      if (completionCancellation) return completionCancellation;
      return finalizeHandlerInvocation(
        result,
        registrationConfig.outputSchema,
        metrics,
        context.profile.name,
        contextDependencies,
        binding,
        tool.definition.name,
        request.metadata,
        context.correlationId
      );
    }
  );
}

/** Provider-neutral subset of the official SDK callback extra. */
interface StableToolCallbackExtra {
  readonly requestId: string | number;
  readonly sessionId?: string;
  readonly authInfo?: { readonly clientId: string };
}

/**
 * Begin timing before metadata/profile/policy work and finish from the same
 * issued audit record already used by the tool boundary. The wrapper is local
 * to one callback, so concurrent calls cannot finish each other's span.
 */
function dependenciesForToolInvocation(
  dependencies: ExecutionContextDependencies
): ExecutionContextDependencies {
  const observer = dependencies.toolAuditObserver;
  if (!observer) return dependencies;

  let observation: ReturnType<typeof observer.begin>;
  try {
    observation = observer.begin();
    if (!observation || typeof observation.finish !== "function") {
      return dependencies;
    }
  } catch {
    return dependencies;
  }

  return Object.freeze({
    ...dependencies,
    auditSink: Object.freeze({
      write(record: ToolAuditRecord): void {
        try {
          suppressObserverThenable(observation.finish(record) as unknown);
        } catch {
          // Timing/telemetry is isolated from the authoritative audit sink.
        }
        dependencies.auditSink.write(record);
      },
      writePreContext(record: PreContextAuditRecord): void {
        try {
          suppressObserverThenable(observation.finish(record) as unknown);
        } catch {
          // Pre-context rejection behavior cannot depend on telemetry.
        }
        dependencies.auditSink.writePreContext(record);
      },
    }),
  });
}

function suppressObserverThenable(value: unknown): void {
  if (
    ((typeof value === "object" && value !== null) ||
      typeof value === "function") &&
    typeof Reflect.get(value, "then") === "function"
  ) {
    void Promise.resolve(value).catch(() => {});
  }
}

type RequestMetadataResolution =
  | { readonly kind: "resolved"; readonly metadata: RequestMetadata }
  | {
      readonly kind: "cancelled";
      readonly metadata: RequestMetadata;
      readonly reason: "request_cancelled" | "request_deadline_exceeded";
    }
  | { readonly kind: "unavailable"; readonly metadata: RequestMetadata };

/** Resolve safe request identity before any profile lookup or context creation. */
async function resolveRequestMetadata(
  toolName: string,
  extra: StableToolCallbackExtra,
  dependencies: ExecutionContextDependencies
): Promise<RequestMetadataResolution> {
  const invocation = Object.freeze({
    tool: toolName,
    requestId: extra.requestId,
    ...(extra.sessionId === undefined ? {} : { sessionId: extra.sessionId }),
    ...(extra.authInfo?.clientId === undefined
      ? {}
      : { authenticatedClientId: extra.authInfo.clientId }),
  });

  try {
    const candidate = await dependencies.requestMetadataProvider.resolve(invocation);
    const metadata = immutableRequestMetadata(candidate);
    const cancellationReason = dependencies.requestSignal
      ? requestCancellationAuditReason(dependencies.requestSignal)
      : undefined;
    return cancellationReason === undefined
      ? { kind: "resolved", metadata }
      : { kind: "cancelled", metadata, reason: cancellationReason };
  } catch {
    const cancellationReason = dependencies.requestSignal
      ? requestCancellationAuditReason(dependencies.requestSignal)
      : undefined;
    if (cancellationReason !== undefined) {
      return {
        kind: "cancelled",
        metadata: fallbackRequestMetadata(),
        reason: cancellationReason,
      };
    }
    return {
      kind: "unavailable",
      metadata: fallbackRequestMetadata(),
    };
  }
}

function auditInvocation(
  dependencies: ExecutionContextDependencies,
  disposition: ToolAuditDisposition,
  tool: string,
  request: RequestMetadata
): void {
  try {
    const record = createAuditRecord({
      ...disposition,
      tool,
      request,
    });
    emitAudit(dependencies.auditSink, record);
  } catch {
    // Even record construction is isolated from the caller's tool result.
  }
}

function cancellationResultIfIssued(
  dependencies: ExecutionContextDependencies,
  signal: AbortSignal | undefined,
  profile: ExecutionContext["profile"],
  tool: string,
  request: RequestMetadata
): CallToolResult | undefined {
  if (!signal) return undefined;
  const reason = requestCancellationAuditReason(signal);
  if (reason === undefined) return undefined;
  auditInvocation(
    dependencies,
    { outcome: "cancelled", reason, profile },
    tool,
    request
  );
  return err(
    `Tool ${JSON.stringify(tool)} was cancelled. ` +
      `Correlation ID: ${request.correlationId}.`
  );
}

function auditPreContextRejection(
  dependencies: ExecutionContextDependencies,
  tool: string,
  request: RequestMetadata
): void {
  try {
    const record = createPreContextAuditRecord({
      tool,
      request,
      reason: "request_metadata_unavailable",
    });
    emitPreContextAudit(dependencies.auditSink, record);
  } catch {
    // Operational audit construction/delivery cannot alter safe rejection.
  }
}

function auditPreContextCancellation(
  dependencies: ExecutionContextDependencies,
  tool: string,
  request: RequestMetadata,
  reason: "request_cancelled" | "request_deadline_exceeded"
): void {
  try {
    const record = createPreContextAuditRecord({ tool, request, reason });
    emitPreContextAudit(dependencies.auditSink, record);
  } catch {
    // Cancellation audit construction/delivery cannot alter safe rejection.
  }
}

function clientInitializationFailure(
  dependencies: ExecutionContextDependencies,
  reason: "client_initialization_failed" | "profile_binding_changed",
  profile: ExecutionContext["profile"],
  tool: string,
  request: RequestMetadata,
  correlationId: string
): CallToolResult {
  // Every credential source/provider/decryption/client-construction failure is
  // intentionally identical to a final upstream authentication rejection.
  const error = createToolError("authentication", "retry_after_correction");
  auditInvocation(
    dependencies,
    { outcome: "client_rejected", reason, profile, error },
    tool,
    request
  );
  return correlatedToolError(error, correlationId);
}

function finalizeHandlerInvocation(
  candidate: unknown,
  outputSchema: ReturnType<typeof toolRegistrationConfig>["outputSchema"],
  metrics: CallMetrics,
  canonicalProfile: string,
  dependencies: ExecutionContextDependencies,
  profile: ExecutionContext["profile"],
  tool: string,
  request: RequestMetadata,
  correlationId: string,
  maxResponseBytesCap?: number
): CallToolResult {
  try {
    const guarded = guardedHandlerResult(candidate);
    if (guarded.kind === "error") {
      return handlerResultFailure(
        dependencies,
        profile,
        tool,
        request,
        correlationId
      );
    }
    const enriched = validateSuccessfulModuleResult(
      outputSchema,
      guarded.result,
      metrics,
      canonicalProfile,
      tool,
      profile.instance,
      maxResponseBytesCap
    );
    if (enriched === RESULT_DOES_NOT_FIT || !enriched) {
      return handlerResultFailure(
        dependencies,
        profile,
        tool,
        request,
        correlationId,
        enriched === RESULT_DOES_NOT_FIT ? createResponseBytesTooSmallError() : undefined
      );
    }
    auditInvocation(
      dependencies,
      { outcome: "success", reason: null, profile },
      tool,
      request
    );
    return enriched;
  } catch {
    return handlerResultFailure(
      dependencies,
      profile,
      tool,
      request,
      correlationId
    );
  }
}

function handlerResultFailure(
  dependencies: ExecutionContextDependencies,
  profile: ExecutionContext["profile"],
  tool: string,
  request: RequestMetadata,
  correlationId: string,
  error: Error = createToolError("internal", "do_not_retry")
): CallToolResult {
  auditInvocation(
    dependencies,
    {
      outcome: "handler_error",
      reason: "handler_returned_error",
      profile,
      error,
    },
    tool,
    request
  );
  return correlatedToolError(error, correlationId);
}

/**
 * The denial text for a table-access failure. An issued denial that carries
 * detail names the table and the tool and the grant that lifts it; anything
 * else (a malformed table name, a failure that is not a denial) keeps the
 * fixed sentence, which says nothing about the request.
 */
function tableDenialMessage(error: unknown): string {
  return isTablePolicyError(error)
    ? tablePolicyDenialMessage(error)
    : "Table access was denied by policy.";
}

function correlatedToolError(
  error: unknown,
  correlationId: string
): CallToolResult {
  return err(`${formatToolError(error)}\nCorrelation ID: ${correlationId}.`);
}

/** The sn_schema cache partition for one call, when the cache is on. */
function schemaCacheServices(
  context: ExecutionContext,
  config: ServiceNowConfig
): { readonly schemaCache?: SchemaCacheBinding } {
  const schemaCache = schemaCacheBinding({
    profile: context.profile.name,
    instance: context.profile.instance,
    credentialIdentity: credentialFingerprint(config),
    policy: context.effectivePolicy,
    ttlMs: config.schemaCacheTtlMs,
  });
  return schemaCache === undefined ? {} : { schemaCache };
}

/** Preserve handler output and centrally attach the canonical profile envelope. */
export function enrichSuccessfulResult(
  result: CallToolResult,
  canonicalProfile: string
): CallToolResult {
  return {
    ...result,
    structuredContent: {
      ...result.structuredContent,
      profile: canonicalProfile,
    },
  };
}

/**
 * A valid result that cannot be fitted to the caller's `max_response_bytes`,
 * for a tool whose whole result follows that argument.
 */
const RESULT_DOES_NOT_FIT: unique symbol = Symbol("result does not fit");

/** Validate the exact canonical envelope before either MCP client can see it. */
function validateSuccessfulModuleResult(
  outputSchema: ReturnType<typeof toolRegistrationConfig>["outputSchema"],
  result: CallToolResult,
  metrics: CallMetrics,
  canonicalProfile: string,
  tool: string,
  instanceOrigin: string,
  maxResponseBytesCap?: number
): CallToolResult | typeof RESULT_DOES_NOT_FIT | undefined {
  try {
    // Cache status and timing are the dispatcher's to report: whatever a
    // handler put there is discarded before anything reads it.
    const enriched = enrichSuccessfulResult(withoutCallMetadata(result), canonicalProfile);
    const parsed = outputSchema.safeParse(enriched.structuredContent);
    if (!parsed.success) return undefined;
    const validated = {
      ...enriched,
      structuredContent: parsed.data,
    };
    // The instance origin feeds only renderer context, never structuredContent.
    const finalized = finalizeEnvelopeResult(validated, tool, {
      instanceOrigin,
      ...(maxResponseBytesCap === undefined ? {} : { maxResponseBytesCap }),
    });
    if (!finalized) return isCallerSizedTool(tool) ? RESULT_DOES_NOT_FIT : undefined;
    const finalParsed = outputSchema.safeParse(finalized.structuredContent);
    if (!finalParsed.success) return undefined;
    const block = finalized.content[0];
    if (
      finalized.content.length !== 1 ||
      !block ||
      block.type !== "text"
    ) {
      return undefined;
    }
    // Cache status and timing go in last and are not counted against the byte
    // limit: the result is fitted to it without them, so they never cost a
    // record or a field, and they are never dropped.
    return withCallMetadata(
      {
        content: [{ type: "text", text: block.text }],
        structuredContent: finalParsed.data,
      },
      metrics.snapshot()
    );
  } catch {
    return undefined;
  }
}

/** Add safe correlation to callback-reachable errors and drop structured data. */
function correlateErrorResult(
  result: CallToolResult,
  correlationId: string
): CallToolResult {
  const safeResult = { ...result };
  delete safeResult.structuredContent;
  return {
    ...safeResult,
    isError: true,
    content: result.content.map((block) =>
      block.type === "text"
        ? { ...block, text: `${block.text}\nCorrelation ID: ${correlationId}.` }
        : block
    ),
  };
}

/** Existence-only resolution: getProfile does not resolve credentials. */
function resolveProfile(
  profileManager: ProfileManager,
  profileName: string
): ProfileResolution {
  let candidate: unknown;
  try {
    candidate = profileManager.getProfile(profileName);
  } catch {
    return { kind: "unknown" };
  }

  let snapshot: ProfileValidationSnapshot | undefined;
  try {
    snapshot = snapshotProfileRecord(candidate);
  } catch {
    return { kind: "invalid" };
  }
  if (!snapshot || !isValidProfileRecord(snapshot)) {
    return { kind: "invalid" };
  }
  const canonicalInstance = canonicalProfileInstance(snapshot.instance);
  if (!canonicalInstance) {
    return { kind: "invalid" };
  }
  return {
    kind: "resolved",
    metadata: Object.freeze({ authType: snapshot.authType }),
    canonicalInstance,
  };
}

interface ProfileValidationSnapshot {
  readonly instance: unknown;
  readonly username: unknown;
  readonly credential: unknown;
  readonly scope: unknown;
  readonly scope_sys_id: unknown;
  readonly vendor_code: unknown;
  readonly description: unknown;
  readonly authType: unknown;
  readonly clientId: unknown;
  readonly clientSecret: unknown;
  readonly grantType: unknown;
  readonly apiKey: unknown;
  readonly apiKeyHeader: unknown;
  readonly timeoutMs: unknown;
}

const INVALID_PROFILE_FIELD = Symbol("invalid-profile-field");

/** Snapshot own data descriptors without invoking getters or proxy traps. */
function snapshotProfileRecord(candidate: unknown): ProfileValidationSnapshot | undefined {
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    utilTypes.isProxy(candidate)
  ) {
    return undefined;
  }
  const prototype = Object.getPrototypeOf(candidate);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(candidate);
  const read = (key: keyof ProfileValidationSnapshot): unknown => {
    const descriptor = descriptors[key];
    if (!descriptor) return undefined;
    return "value" in descriptor ? descriptor.value : INVALID_PROFILE_FIELD;
  };
  return Object.freeze({
    instance: read("instance"),
    username: read("username"),
    credential: read("credential"),
    scope: read("scope"),
    scope_sys_id: read("scope_sys_id"),
    vendor_code: read("vendor_code"),
    description: read("description"),
    authType: read("authType"),
    clientId: read("clientId"),
    clientSecret: read("clientSecret"),
    grantType: read("grantType"),
    apiKey: read("apiKey"),
    apiKeyHeader: read("apiKeyHeader"),
    timeoutMs: read("timeoutMs"),
  });
}

/** Validate a plain snapshot without resolving or exposing credentials. */
function isValidProfileRecord(
  profile: ProfileValidationSnapshot
): profile is ProfileValidationSnapshot & {
  readonly authType: Profile["authType"] | undefined;
} {
  if (!canonicalProfileInstance(profile.instance)) return false;
  const timeoutMs = profile.timeoutMs;
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs <= 0)
  ) {
    return false;
  }

  const authType = profile.authType ?? "basic";
  switch (authType) {
    case "basic":
      return (
        isNonEmptyString(profile.username) &&
        isCredentialSourceDescriptor(profile.credential)
      );
    case "oauth": {
      const grantType = profile.grantType ?? "client_credentials";
      if (
        !isNonEmptyString(profile.clientId) ||
        !isCredentialSourceDescriptor(profile.clientSecret) ||
        (grantType !== "client_credentials" && grantType !== "password")
      ) {
        return false;
      }
      return (
        grantType !== "password" ||
        (isNonEmptyString(profile.username) &&
          isCredentialSourceDescriptor(profile.credential))
      );
    }
    case "apikey":
      return (
        isCredentialSourceDescriptor(profile.apiKey) &&
        (profile.apiKeyHeader === undefined || isNonEmptyString(profile.apiKeyHeader))
      );
    default:
      return false;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Return a safe canonical origin, rejecting URL credential/metadata channels. */
function canonicalProfileInstance(instance: unknown): string | undefined {
  if (typeof instance !== "string") return undefined;
  try {
    return normalizeInstanceUrl(instance);
  } catch {
    return undefined;
  }
}

function unknownProfile(profileName: string): CallToolResult {
  return err(`Unknown profile ${JSON.stringify(profileName)}.`);
}

function invalidProfile(profileName: string): CallToolResult {
  return err(`Profile ${JSON.stringify(profileName)} is invalid or incomplete.`);
}
