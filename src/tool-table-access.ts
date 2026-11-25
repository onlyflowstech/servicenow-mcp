/**
 * Resolve the complete table-access plan for one registered tool invocation.
 *
 * The dispatcher evaluates this plan before profile credentials, a cached
 * ServiceNow client, or a tool handler can be reached. Every registered V2
 * tool is classified explicitly; an unknown or intentionally unclassified
 * composed operation fails closed.
 *
 * @module tool-table-access
 */

import {
  TablePolicyError,
  authorizeTableAccess,
  isTablePolicyError,
  normalizeTableName,
  type TableAccessPolicy,
  type TableAccessRequest,
} from "./table-policy.js";
import { isCredentialAttachmentOwner } from "./credential-tables.js";
import {
  FieldPolicyError,
  isFieldPolicyError,
  prepareAdditionalReadFieldArguments,
  prepareReadFieldArguments,
  prepareWriteFieldArguments,
  preparedReadableFields,
  resolveReadableFields,
  snapshotPlainDataArguments,
  validateWritableFields,
  withFieldPolicyArgumentValues,
} from "./field-policy.js";
import {
  authorizeRawEncodedRead,
  createEncodedQueryAccessPolicy,
  EncodedQueryPolicyError,
  isEncodedQueryPolicyError,
  rejectRawEncodedWrite,
  type EncodedQueryAccessPolicy,
} from "./encoded-query-policy.js";
import { compileStructuredQuery, StructuredQueryError } from "./structured-query.js";
import {
  isIncidentJournalPolicyError,
  prepareIncidentJournalArguments,
} from "./incident-journal-policy.js";
import {
  isWriteValuePolicyError,
  prepareWriteFieldValues,
} from "./write-value-policy.js";
import {
  FLOW_VIEW_TABLES,
  canonicalFlowViewArgs,
} from "./tools/flow-view-contracts.js";
import { flowViewFieldSelection } from "./tools/flow-view-policy.js";
import {
  CODE_SEARCH_TARGETS,
  codeSearchReads,
  codeSearchTarget,
  findProjection,
  type CodeSearchTarget,
} from "./code-search-targets.js";

export interface ToolTableAccessResolution {
  readonly args: Record<string, unknown>;
  readonly requests: readonly TableAccessRequest[];
}

const CODE_SEARCH_TOOL = "sn_codesearch";

const HEALTH_TABLES = Object.freeze({
  version: ["sys_properties"],
  nodes: ["sys_cluster_state"],
  jobs: ["sys_trigger"],
  semaphores: ["sys_semaphore"],
  stats: ["incident", "change_request", "problem"],
});

const DENY_ALL_ENCODED_QUERIES = createEncodedQueryAccessPolicy();

/** Build a normalized, immutable preflight plan for one known tool. */
export function resolveToolTableAccess(
  tool: string,
  candidateArgs: unknown,
  encodedQueryAccess: EncodedQueryAccessPolicy = DENY_ALL_ENCODED_QUERIES,
  /**
   * The profile's table policy, for a tool that reads a fixed set of tables and
   * can do its work on the part of the set the profile may read. The dispatcher
   * still authorizes whatever plan this returns, so passing it narrows a plan
   * and never widens one.
   */
  tableAccess?: TableAccessPolicy
): ToolTableAccessResolution {
  try {
    const args = snapshotPlainDataArguments(candidateArgs);
    switch (tool) {
      case "sn_query": {
        const table = requiredTable(args.table);
        let prepared = prepareReadFieldArguments(args, table, {
          exposeFieldsArgument: true,
        });
        if (args.structured_query !== undefined && args.orderby !== undefined) {
          throw new StructuredQueryError("invalid_shape");
        }
        const orderby = canonicalLegacyReadOrderBy(args.orderby, table);
        if (orderby !== undefined) {
          prepared = withFieldPolicyArgumentValues(prepared, { orderby });
        }
        if (args.query !== undefined) {
          const rawPlan = authorizeReadQuery(
            encodedQueryAccess,
            "sn_query",
            table,
            prepared,
            preparedReadableFields(prepared, table)
          );
          prepared = withFieldPolicyArgumentValues(prepared, {
            query: rawPlan?.query,
            fields: rawPlan?.outputFields.join(","),
          });
        }
        if (args.structured_query !== undefined) {
          if (args.query !== undefined || args.orderby !== undefined) {
            throw new StructuredQueryError("invalid_shape");
          }
          const structuredPlan = compileStructuredQuery(
            args.structured_query,
            resolveReadableFields(table, { fields: "all" })
          );
          prepared = withFieldPolicyArgumentValues(prepared, {
            structured_query: structuredPlan.structuredQuery,
          });
        }
        return resolution(
          prepared,
          [read(table)]
        );
      }
      case "sn_get": {
        const table = requiredTable(args.table);
        return resolution(
          prepareReadFieldArguments(args, table, {
            exposeFieldsArgument: true,
          }),
          [read(table)]
        );
      }
      case "sn_aggregate":
        return aggregateResolution(args, encodedQueryAccess);
      case "sn_create": {
        rejectRawEncodedWrite(args.query);
        const table = requiredTable(args.table);
        // High-level SDK validation requires the write payload. Keeping the
        // table-only classification helper usable without one preserves its
        // narrow plan-inspection contract; registered invocations always take
        // the validated branch below before client construction.
        if (!Object.hasOwn(args, "fields")) {
          return resolution(withFieldPolicyArgumentValues(args, { table }), [write(table)]);
        }
        return resolution(prepareWriteFieldArguments(args, table), [write(table)]);
      }
      case "sn_update": {
        rejectRawEncodedWrite(args.query);
        const table = requiredTable(args.table);
        if (!Object.hasOwn(args, "fields")) {
          return resolution(withFieldPolicyArgumentValues(args, { table }), [write(table)]);
        }
        return resolution(prepareWriteFieldArguments(args, table), [write(table)]);
      }
      case "sn_incident_add_comment":
      case "sn_incident_add_work_note": {
        rejectRawEncodedWrite(args.query);
        const prepared = prepareIncidentJournalArguments(args);
        // The same field policy that decides sn_update {comments|work_notes}
        // decides the dedicated tool, so a writable set narrowed to exclude a
        // journal field denies both routes to it.
        validateWritableFields("incident", {
          [tool === "sn_incident_add_comment" ? "comments" : "work_notes"]:
            prepared.content,
        });
        return resolution(
          withFieldPolicyArgumentValues(args, prepared),
          [write("incident")]
        );
      }
      case "sn_delete":
        rejectRawEncodedWrite(args.query);
        return withNamedTable(args, ["write"]);
      case "sn_batch":
        return batchResolution(args);
      case "sn_schema": {
        const target = requiredTable(args.table);
        return resolution(
          prepareReadFieldArguments(args, target, {
            exposeFieldsArgument: false,
            allReadable: true,
          }),
          [
            read(target),
            read("sys_dictionary"),
            read("sys_db_object"),
            read("sys_documentation"),
            read("sys_choice"),
          ]
        );
      }
      case "sn_health":
        return healthResolution(args);
      case "sn_attach":
        return attachmentResolution(args);
      case "sn_relationships":
        // Both ends and the type of every relationship row, and the sys_id of
        // a CI, must be readable under field policy, or there is nothing to
        // walk or to show.
        resolveReadableFields("cmdb_rel_ci", { fields: "parent,child,type" });
        resolveReadableFields("cmdb_ci", { fields: "sys_id" });
        return resolution(args, [read("cmdb_ci"), read("cmdb_rel_ci")]);
      case "sn_syslog":
        authorizeReadQuery(encodedQueryAccess, "sn_syslog", "syslog", args);
        return resolution(
          syslogFieldArguments(args),
          [read("syslog")]
        );
      case "sn_codesearch":
        return codeSearchResolution(args, tableAccess);
      case "sn_discover":
        return discoveryResolution(args);
      case "sn_atf":
        return atfResolution(args, encodedQueryAccess);
      case "sn_flow_view":
        return flowViewResolution(args);
      case "sn_nl":
        // Natural-language composition can select reads or writes only after
        // parsing inside the handler. Until that parser emits a typed access
        // plan, the operation is deliberately unclassified and denied.
        throw new TablePolicyError();
      default:
        throw new TablePolicyError();
    }
  } catch (error) {
    if (
      error instanceof TablePolicyError ||
      isFieldPolicyError(error) ||
      isEncodedQueryPolicyError(error) ||
      isIncidentJournalPolicyError(error) ||
      // A value denial is fixed in no table key, so it must keep its own
      // classification instead of becoming a table denial.
      isWriteValuePolicyError(error)
    ) {
      throw error;
    }
    throw new TablePolicyError();
  }
}

function healthResolution(
  args: Record<string, unknown>
): ToolTableAccessResolution {
  const check = typeof args.check === "string" ? args.check : "all";
  if (check === "all") {
    return resolution(
      args,
      Object.values(HEALTH_TABLES).flat().map(read)
    );
  }
  if (!Object.hasOwn(HEALTH_TABLES, check)) throw new TablePolicyError();
  return resolution(
    args,
    HEALTH_TABLES[check as keyof typeof HEALTH_TABLES].map(read)
  );
}

function attachmentResolution(
  args: Record<string, unknown>
): ToolTableAccessResolution {
  switch (args.action) {
    case "list": {
      const target = requiredTable(args.table);
      return resolution(
        withFieldPolicyArgumentValues(args, { table: target }),
        [read("sys_attachment"), read(target)]
      );
    }
    case "download":
      {
        const target = requiredTable(args.table);
        // The same refusal whatever the grant, before any request. The handler
        // adds the check by extension chain.
        if (isCredentialAttachmentOwner(target)) {
          throw new TablePolicyError({
            reason: "unsupported_download",
            operation: "read",
            table: target,
            tool: "sn_attach",
          });
        }
        return resolution(
          withFieldPolicyArgumentValues(args, { table: target }),
          [read("sys_attachment"), read(target)]
        );
      }
    case "upload": {
      const target = requiredTable(args.table);
      return resolution(
        withFieldPolicyArgumentValues(args, { table: target }),
        [write("sys_attachment"), write(target)]
      );
    }
    default:
      throw new TablePolicyError();
  }
}

function codeSearchResolution(
  args: Record<string, unknown>,
  tableAccess: TableAccessPolicy | undefined
): ToolTableAccessResolution {
  if (args.table !== undefined) {
    const table = requiredTable(args.table);
    const target = codeSearchTarget(table);
    if (target === undefined) {
      throw new TablePolicyError({
        reason: "unsupported_table",
        operation: "read",
        table,
        tool: CODE_SEARCH_TOOL,
      });
    }
    let field = target.defaultField;
    if (target.fixedField) {
      // The searched field of this target is part of its definition.
      if (args.field !== undefined) throw new FieldPolicyError("invalid_field_selection");
    } else {
      const selected = resolveReadableFields(table, {
        fields: args.field ?? target.defaultField,
      });
      // Exactly one searched field: a list would silently search only its first.
      if (selected.length !== 1) throw new FieldPolicyError("invalid_field_selection");
      field = selected[0]!;
    }
    // Every table the search reads is prepared, so the handler reads each with
    // the fields the policy approved for this call and no others.
    const prepared = codeSearchPlan(
      withFieldPolicyArgumentValues(args, { table, field }),
      target,
      field
    );
    return resolution(
      prepared,
      codeSearchReads(target).map((name) => read(name))
    );
  }
  if (args.field !== undefined) {
    throw new FieldPolicyError("invalid_field_selection");
  }

  // A search of every code table works on the ones this profile may read. Each
  // is decided on its own, by the table policy and then by the field policy
  // that governs the script field, and a table that is refused is left out of
  // the plan (the handler names it in a warning) instead of failing the call.
  // A target that reads several tables is in only when every one of them passes.
  // Only when nothing is left does the call fail, and then with the reason.
  let prepared = args;
  const granted: string[] = [];
  let fieldDenial: unknown;
  for (const target of CODE_SEARCH_TARGETS) {
    try {
      if (tableAccess !== undefined) {
        for (const name of codeSearchReads(target)) {
          authorizeTableAccess(tableAccess, read(name), CODE_SEARCH_TOOL);
        }
      }
      prepared = codeSearchPlan(prepared, target, target.defaultField);
      granted.push(...codeSearchReads(target));
    } catch (error) {
      // Without a policy to consult, a refusal is the whole call's, as before.
      if (tableAccess === undefined) throw error;
      if (isFieldPolicyError(error)) fieldDenial ??= error;
      else if (!isTablePolicyError(error)) throw error;
    }
  }
  if (granted.length === 0) {
    if (fieldDenial !== undefined) throw fieldDenial;
    throw new TablePolicyError({
      reason: "none_granted",
      operation: "read",
      tool: CODE_SEARCH_TOOL,
      tables: CODE_SEARCH_TARGETS.map((target) => target.table),
    });
  }
  return resolution(prepared, granted.map((name) => read(name)));
}

/**
 * The fields an sn_syslog call may read. A tail also reads the two that give a
 * row its place in the log (sys_id and sys_created_on), whatever `fields` asks
 * for, and they are checked like any other: a policy that does not let the
 * profile read them refuses the tail instead of handing out a cursor that
 * could not be kept in step with the rows.
 */
function syslogFieldArguments(
  args: Record<string, unknown>
): Record<string, unknown> {
  const prepared = prepareReadFieldArguments(args, "syslog", {
    exposeFieldsArgument: true,
  });
  if (args.tail !== true && args.after_cursor === undefined) return prepared;
  const selected = prepared.fields;
  if (typeof selected !== "string" || selected === "all") return prepared;
  const wanted = new Set(selected.split(","));
  wanted.add("sys_id");
  wanted.add("sys_created_on");
  return prepareAdditionalReadFieldArguments(prepared, "syslog", [...wanted].join(","));
}

/**
 * Prepare the fields a search of one target may read from each table it reads:
 * the identifier, name and searched field of the searched table, and what its
 * lookups read. All are checked, so a field the policy refuses fails the target.
 */
function codeSearchPlan(
  args: Record<string, unknown>,
  target: CodeSearchTarget,
  field: string
): Record<string, unknown> {
  let prepared = prepareAdditionalReadFieldArguments(
    args,
    target.queryTable,
    resolveReadableFields(target.queryTable, {
      fields: findProjection(target, target.nameField, field).join(","),
    }).join(",")
  );
  for (const lookup of target.lookups) {
    prepared = prepareAdditionalReadFieldArguments(
      prepared,
      lookup.table,
      resolveReadableFields(lookup.table, { fields: lookup.fields.join(",") }).join(",")
    );
  }
  return prepared;
}

function discoveryResolution(
  args: Record<string, unknown>
): ToolTableAccessResolution {
  switch (args.type) {
    case "tables": {
      const prepared = prepareAdditionalReadFieldArguments(
        args,
        "sys_db_object",
        "sys_id,name,label,super_class,sys_scope,is_extendable"
      );
      return resolution(prepared, [read("sys_db_object")]);
    }
    case "apps": {
      let prepared = prepareAdditionalReadFieldArguments(
        args,
        "sys_app",
        "sys_id,name,version,scope,active"
      );
      prepared = prepareAdditionalReadFieldArguments(
        prepared,
        "sys_store_app",
        "sys_id,name,version,scope,active"
      );
      return resolution(prepared, [read("sys_app"), read("sys_store_app")]);
    }
    case "plugins": {
      const prepared = prepareAdditionalReadFieldArguments(
        args,
        "v_plugin",
        "sys_id,name,active"
      );
      return resolution(prepared, [read("v_plugin")]);
    }
    default:
      throw new TablePolicyError();
  }
}

function atfResolution(
  args: Record<string, unknown>,
  encodedQueryAccess: EncodedQueryAccessPolicy
): ToolTableAccessResolution {
  switch (args.action) {
    case "list": {
      authorizeReadQuery(encodedQueryAccess, "sn_atf", "sys_atf_test", args);
      let prepared = prepareReadFieldArguments(args, "sys_atf_test", {
        exposeFieldsArgument: true,
      });
      if (args.suite_name) {
        prepared = prepareAdditionalReadFieldArguments(
          prepared,
          "sys_atf_test_suite",
          "sys_id,name"
        );
        prepared = prepareAdditionalReadFieldArguments(
          prepared,
          "sys_atf_test_suite_test",
          "test"
        );
      }
      return resolution(
        prepared,
        args.suite_name
          ? [
              read("sys_atf_test"),
              read("sys_atf_test_suite"),
              read("sys_atf_test_suite_test"),
            ]
          : [read("sys_atf_test")]
      );
    }
    case "suites":
      authorizeReadQuery(
        encodedQueryAccess,
        "sn_atf",
        "sys_atf_test_suite",
        args
      );
      return resolution(
        prepareReadFieldArguments(args, "sys_atf_test_suite", {
          exposeFieldsArgument: true,
        }),
        [read("sys_atf_test_suite")]
      );
    case "results":
      authorizeReadQuery(
        encodedQueryAccess,
        "sn_atf",
        "sys_atf_test_result",
        args
      );
      return resolution(
        prepareReadFieldArguments(args, "sys_atf_test_result", {
          exposeFieldsArgument: true,
        }),
        [read("sys_atf_test_result")]
      );
    case "run":
    case "run-suite":
      // Compatibility actions only return migration guidance and perform no I/O.
      return resolution(args, []);
    default:
      throw new TablePolicyError();
  }
}

/**
 * Read on the whole flow closure, all or nothing. sn_flow_view reads only
 * these tables through the Table API (never Flow Designer's internal API),
 * and every value it returns is projected through its source (table, field).
 */
function flowViewResolution(
  args: Record<string, unknown>
): ToolTableAccessResolution {
  const canonical = canonicalFlowViewArgs(args);
  let prepared = withFieldPolicyArgumentValues(args, { ...canonical });
  for (const table of FLOW_VIEW_TABLES) {
    prepared = prepareAdditionalReadFieldArguments(
      prepared,
      table,
      flowViewFieldSelection(table, canonical.include_inputs).join(",")
    );
  }
  return resolution(prepared, FLOW_VIEW_TABLES.map(read));
}

function aggregateResolution(
  args: Record<string, unknown>,
  encodedQueryAccess: EncodedQueryAccessPolicy
): ToolTableAccessResolution {
  const table = requiredTable(args.table);
  authorizeReadQuery(encodedQueryAccess, "sn_aggregate", table, args);
  const type = typeof args.type === "string" ? args.type.toUpperCase() : "";
  if (!type) {
    return resolution(
      prepareAdditionalReadFieldArguments(
        withFieldPolicyArgumentValues(args, { table }),
        table,
        "sys_id"
      ),
      [read(table)]
    );
  }
  if (!["COUNT", "AVG", "MIN", "MAX", "SUM"].includes(type)) {
    throw new FieldPolicyError("invalid_field_selection");
  }
  if (type !== "COUNT" && args.field === undefined) {
    throw new FieldPolicyError("invalid_field_selection");
  }

  const selected: string[] = [];
  let field: string | undefined;
  let groupBy: string | undefined;
  if (args.field !== undefined) {
    field = resolveReadableFields(table, { fields: args.field, purpose: "query" })[0];
    selected.push(field);
  }
  if (args.group_by !== undefined) {
    groupBy = resolveReadableFields(table, { fields: args.group_by, purpose: "query" })[0];
    if (!selected.includes(groupBy)) selected.push(groupBy);
  }
  if (selected.length === 0) selected.push("sys_id");

  const canonical: Record<string, unknown> = { table, type };
  if (field) canonical.field = field;
  if (groupBy) canonical.group_by = groupBy;
  const prepared = prepareAdditionalReadFieldArguments(
    withFieldPolicyArgumentValues(args, canonical),
    table,
    selected.join(",")
  );
  return resolution(prepared, [read(table)]);
}

function batchResolution(
  args: Record<string, unknown>
): ToolTableAccessResolution {
  const table = requiredTable(args.table);
  rejectRawEncodedWrite(args.query);
  if (args.structured_query === undefined) {
    throw new EncodedQueryPolicyError("encoded_write_prohibited");
  }
  if (
    args.action !== undefined &&
    args.action !== "update" &&
    args.action !== "delete"
  ) {
    throw new TablePolicyError();
  }
  let prepared = prepareAdditionalReadFieldArguments(
    withFieldPolicyArgumentValues(args, { table }),
    table,
    "sys_id"
  );
  const structuredPlan = compileStructuredQuery(
    args.structured_query,
    resolveReadableFields(table, { fields: "all" })
  );
  if (structuredPlan.structuredQuery.filter === undefined) {
    throw new EncodedQueryPolicyError("encoded_write_prohibited");
  }
  prepared = withFieldPolicyArgumentValues(prepared, {
    structured_query: structuredPlan.structuredQuery,
  });
  if (args.action === "update") {
    prepared = prepareWriteFieldArguments(prepared, table);
    // The same value policy as sn_update, before any credential or client
    // work, so the handler receives the canonical strings it sends upstream.
    const fields = prepareWriteFieldValues("update", table, prepared.fields);
    prepared = withFieldPolicyArgumentValues(prepared, { fields });
  }
  return resolution(
    prepared,
    args.confirm === true ? [read(table), write(table)] : [read(table)]
  );
}

function authorizeReadQuery(
  policy: EncodedQueryAccessPolicy,
  tool: string,
  table: string,
  args: Record<string, unknown>,
  outputFields: unknown = []
) {
  if (args.query === undefined) return undefined;
  return authorizeRawEncodedRead(policy, {
    tool,
    table,
    query: args.query,
    limit: args.limit ?? 20,
    offset: args.offset ?? 0,
    maxResponseBytes: args.max_response_bytes ?? 100_000,
    orderBy: args.orderby,
    outputFields,
  });
}

function withNamedTable(
  args: Record<string, unknown>,
  operations: readonly ("read" | "write")[]
): ToolTableAccessResolution {
  const table = requiredTable(args.table);
  return resolution(
    withFieldPolicyArgumentValues(args, { table }),
    operations.map((operation) => ({ operation, table }))
  );
}

function requiredTable(candidate: unknown): string {
  return normalizeTableName(candidate);
}

/** Validate and canonicalize the compatibility sort before any client work. */
function canonicalLegacyReadOrderBy(
  candidate: unknown,
  table: string
): string | undefined {
  if (candidate === undefined) return undefined;
  if (typeof candidate !== "string") {
    throw new FieldPolicyError("invalid_field_selection");
  }
  const trimmed = candidate.trim();
  const descending = trimmed.startsWith("-");
  const requestedField = descending ? trimmed.slice(1) : trimmed;
  const fields = resolveReadableFields(table, { fields: requestedField, purpose: "query" });
  if (fields.length !== 1) {
    throw new FieldPolicyError("invalid_field_selection");
  }
  const [field] = fields;
  return `${descending ? "-" : ""}${field}`;
}

function read(table: string): TableAccessRequest {
  return Object.freeze({ operation: "read", table });
}

function write(table: string): TableAccessRequest {
  return Object.freeze({ operation: "write", table });
}

function resolution(
  args: Record<string, unknown>,
  requests: readonly TableAccessRequest[]
): ToolTableAccessResolution {
  const deduplicated = new Map<string, TableAccessRequest>();
  for (const request of requests) {
    const table = normalizeTableName(request.table);
    const normalized = Object.freeze({ operation: request.operation, table });
    deduplicated.set(`${request.operation}:${table}`, normalized);
  }
  return Object.freeze({
    args: Object.freeze(withFieldPolicyArgumentValues(args)),
    requests: Object.freeze([...deduplicated.values()]),
  });
}
