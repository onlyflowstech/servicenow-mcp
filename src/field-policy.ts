/**
 * Fail-closed ServiceNow field authorization and response filtering.
 *
 * Table authorization answers whether a tool may reach a table. This module
 * supplies the second, independent boundary: which fields may be requested,
 * written, or returned for the supported V2 table domains. Built-in defaults
 * can be narrowed per profile (`fieldPolicy`, `readableTableFields`,
 * `writableTableFields`), including a generic "*" table fallback. The
 * SN_FIELD_POLICY_DEFINITIONS variable feeds only the SN_PROFILE_NAME
 * environment profile; this module never reads the process environment.
 *
 * @module field-policy
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { types as nodeUtilTypes } from "node:util";

import {
  currentHiddenFieldScope,
  fieldTypesPlanDenialText,
  rowValueHidden,
  rowValueRule,
  withoutFields,
  type RowValueRule,
  type ViewColumnSource,
} from "./hidden-values.js";
import { NAMED_ONLY_TABLES } from "./table-policy.js";

export type ResponseFormat = "concise" | "detailed";

export interface ReadFieldSelectionInput {
  readonly fields?: unknown;
  readonly responseFormat?: unknown;
  /**
   * `"query"` when the fields are used to filter, order, group or aggregate
   * rather than returned. A table's row-rule value field (`sys_properties.value`)
   * is refused then: its secrecy is per row, unknown at query time.
   */
  readonly purpose?: unknown;
}

export type FieldSelection = readonly string[];

export interface PreparedFieldAccess {
  readonly entries: readonly {
    readonly table: string;
    readonly readableFields: FieldSelection;
    /** The table's hidden-typed fields in this call, sorted; empty outside one. */
    readonly hiddenFields: readonly string[];
  }[];
}

export type FieldPolicyFailureReason =
  | "unsupported_table"
  | "invalid_field_selection"
  | "unreadable_field"
  | "invalid_write_payload"
  | "non_writable_field"
  | "sensitive_field"
  | "unsupported_field_path"
  | "explicit_field_required"
  | "explicit_read_required"
  | "traversal_limit_exceeded"
  | "invalid_argument_shape"
  | "field_types_unavailable";

type FieldPolicySet = readonly string[] | "*";

interface TableFieldPolicyDefinition {
  readonly defaults?: FieldPolicySet;
  readonly readable?: FieldPolicySet;
  readonly writable?: FieldPolicySet;
  /**
   * The `readable` and `writable` lists of the profile's own entry for this
   * table, as written (internal: set by the merge, never by configuration).
   * Only they can open a closed column (RECORD_PAYLOAD_COLUMNS,
   * COMMAND_LINE_COLUMNS, CREDENTIAL_TEXT_COLUMNS).
   */
  readonly ownReadable?: FieldPolicySet;
  readonly ownWritable?: FieldPolicySet;
}

interface MutableTableFieldPolicyDefinition {
  readonly defaults?: FieldPolicySet;
  readonly readable?: FieldPolicySet;
  readonly writable?: FieldPolicySet;
}

export interface TableFieldListDefinition {
  readonly table: string;
  readonly fields: readonly string[] | "*";
}

export interface FieldPolicyConfigurationInput {
  readonly fieldPolicy?: unknown;
  readonly readableTableFields?: unknown;
  readonly writableTableFields?: unknown;
}

export interface FieldPolicyEnvironment {
  readonly SN_FIELD_POLICY_DEFINITIONS?: string;
}

interface FieldPolicyConfiguration {
  readonly definitions: Record<string, MutableTableFieldPolicyDefinition>;
}

interface TableFieldPolicy {
  readonly table: string;
  readonly defaults: FieldSelection;
  readonly readable: readonly string[];
  readonly writable: readonly string[];
  readonly allowAnyReadable: boolean;
  readonly allowAnyWritable: boolean;
  /**
   * The field names this table's own entry lists in `readable`, none when it
   * has no entry or the entry's list is a wildcard. Only these can open a
   * closed column of the table (see {@link explicitReadColumns}).
   */
  readonly ownReadable: readonly string[];
  /** The same for `writable`. */
  readonly ownWritable: readonly string[];
}

const FIELD_NAME = /^[a-z][a-z0-9_]{0,79}$/u;
/** @deprecated Field authorization no longer caps the number of selected fields. */
export const MAX_FIELDS_PER_OPERATION = 10_000;
/** Hard bounds for hostile values crossing the field-policy boundary. */
export const MAX_FIELD_VALUE_DEPTH = 24;
export const MAX_FIELD_VALUE_NODES = 50_000;
export const MAX_FIELD_ARRAY_LENGTH = 10_000;
export const MAX_FIELD_OBJECT_OWN_KEYS = 256;
export const MAX_TOOL_ARGUMENT_OWN_KEYS = 64;
const MAX_CANONICAL_ARGUMENT_KEYS = 8;
const FIELD_POLICY_DEFINITIONS_ENV = "SN_FIELD_POLICY_DEFINITIONS";
const MAX_FIELD_POLICY_DEFINITIONS_TEXT_LENGTH = 65_536;
const FIELD_POLICY_WILDCARD = "*";
const ALL_FIELDS_SELECTION = Object.freeze([FIELD_POLICY_WILDCARD]) as readonly string[];
/** Bounded projection for a table whose readable set is a wildcard but whose
 * defaults the operator did not state. An unstated default must stay finite:
 * "may read any field" is not "return every field on every query". */
const GENERIC_DEFAULT_FIELDS = Object.freeze(["sys_id"]) as readonly string[];
/** Write-response projection for a write-only table (`readable: []`). The
 * record's own handle is all a write returns there; denying the write instead
 * would make a write-only policy unable to write anything. */
const WRITE_ONLY_RESPONSE_FIELDS = Object.freeze(["sys_id"]) as readonly string[];
/** Configuration keys a scoped field policy may carry. */
const FIELD_POLICY_CONFIGURATION_KEYS = Object.freeze([
  "fieldPolicy",
  "readableTableFields",
  "writableTableFields",
] as const);
/** The two table-list keys; neither may be combined with `fieldPolicy`. */
const TABLE_FIELD_LIST_KEYS = Object.freeze([
  "readableTableFields",
  "writableTableFields",
] as const);
/** Keys a `fieldPolicy` table entry may state. */
const TABLE_ENTRY_KEYS = Object.freeze(["defaults", "readable", "writable"] as const);
/** Keys a `{ table, fields }` list entry may state. */
const LIST_ENTRY_KEYS = Object.freeze(["table", "fields"] as const);
const FIELD_NAME_RULE =
  "letters, digits, and underscores, starting with a letter, at most 80 characters";
/**
 * Fields that change what a record is rather than what it says:
 * sys_class_name moves it to another class (table), and sys_domain moves it
 * to another domain. sys_class_path and sys_domain_path encode the same
 * class and domain (domain visibility matches on sys_domain_path), so a
 * direct write to either could move the record without touching the other
 * two. A writable wildcard, including the open built-in default, never
 * covers any of them. They are writable only where a profile lists them in
 * `writable`.
 */
const EXPLICIT_WRITE_FIELDS: ReadonlySet<string> = new Set([
  "sys_class_name",
  "sys_class_path",
  "sys_domain",
  "sys_domain_path",
]);

/**
 * Record payload columns: per table, the columns that carry other records'
 * content (whole records as XML, diffs, serialized queue and replication
 * messages, change payloads, flow snapshots) or other packaged content.
 *
 * A wildcard never covers these columns, for reads or writes: not the
 * built-in default, a `"*"` table entry, a profile's `"*"` field entry, or
 * `"*"` on the table's own entry. A column is read only where the profile's
 * own entry for that exact table lists it in `readable`, and written only
 * where that entry lists it in `writable`. Until listed, a column is refused
 * by name (to return, filter, order, group, aggregate or write) and dropped
 * from every wildcard, default, detailed, all-fields and write-response
 * projection. Columns a given release lacks are listed anyway, harmlessly.
 */
const RECORD_PAYLOAD_COLUMNS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  (
    [
      // Customer updates and their versions, previews and diffs, team
      // development previews, application metadata, the upgrade log, and
      // deleted, archived or clone-preserved records.
      ["sys_update_xml", ["payload", "payload_diff"]],
      ["sys_update_version", ["payload", "payload_diff"]],
      ["sys_update_preview_xml", ["payload", "payload_diff"]],
      ["sys_update_diff", ["payload", "payload_diff"]],
      ["sys_sync_preview_remote", ["payload", "payload_diff"]],
      ["sys_upgrade_history_log", ["payload", "payload_diff"]],
      ["sys_metadata_link", ["payload", "payload_diff"]],
      ["sys_metadata_delete", ["payload", "payload_diff"]],
      ["sys_audit_delete", ["payload", "payload_diff"]],
      ["sys_archive_log", ["payload", "payload_diff"]],
      ["clone_preserved_data", ["payload", "payload_diff"]],
      // MID Server, replication and change-data-capture queues.
      ["ecc_queue", ["payload"]],
      ["sys_replication_queue", ["payload", "payload_short"]],
      ["data_replication_queue", ["payload"]],
      ["cdc_queue_ih", ["payload", "previous_payload"]],
      ["cdc_queue_par", ["payload", "previous_payload"]],
      ["cdc_queue_uxa_user_props", ["payload", "previous_payload"]],
      ["sys_rt_change_log", ["payload"]],
      // Flow snapshots and versions.
      ["sys_hub_snapshot", ["payload"]],
      ["sys_hub_snapshot_chunk", ["data"]],
      ["sys_hub_flow_version", ["payload"]],
      // Certificate management.
      ["sn_disco_certmgmt_certificate_ca_credentials", ["encoded_keystore"]],
    ] as const
  ).map(([table, columns]) => [
    table,
    Object.freeze(new Set<string>(columns)) as ReadonlySet<string>,
  ])
);

/**
 * Process command-line columns: per table, the columns that hold the command
 * line a process was started with, or its arguments. They follow the same
 * rules as the record payload columns above: no wildcard covers them, for
 * reads or writes, and a column is read or written only where the profile's
 * own entry for that table lists it in `readable` or `writable`. A table that
 * extends one of these tables has the same columns, wherever its chain is
 * known (see {@link explicitReadColumns}). One line per table adds a table.
 */
const COMMAND_LINE_COLUMNS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  (
    [
      // Running processes, and what discovery copies from them to the
      // application CI (inherited by every application class).
      ["cmdb_running_process", ["command", "parameters", "key_parameters"]],
      ["cmdb_ci_appl", ["running_process_command", "running_process_key_parameters"]],
      // Connections, containers and images.
      ["cmdb_tcp_connection", ["command"]],
      ["cmdb_tcp_half", ["command"]],
      ["cmdb_ci_docker_container", ["command"]],
      ["cmdb_ci_oslv_image", ["command"]],
      // The out-of-the-box table that extends one of the above, listed by name
      // so it is guarded when its chain is not known (see closedColumns).
      ["cmdb_ci_docker_image", ["command"]],
      // Application and endpoint classes with their own command-line column.
      ["cmdb_ci_appl_rabbitmq_cluster", ["command_line"]],
      ["cmdb_ci_appl_mongo_config_serv", ["command_line"]],
      ["cmdb_ci_appl_ca_id_man", ["command_line"]],
      ["cmdb_ci_appl_generic", ["command_line"]],
      ["cmdb_ci_appl_rabbitmq", ["command_line"]],
      ["cmdb_ci_appl_ca_ent_man", ["command_line"]],
      ["cmdb_ci_appl_dot_net", ["command_line"]],
      ["cmdb_ci_appl_mongos", ["command_line"]],
      ["cmdb_ci_appl_ca_dir_server", ["command_line"]],
      ["cmdb_ci_endpoint_mq_mem", ["cmd_line"]],
      ["cmdb_ci_endpoint_wmb_depend", ["cmd_line"]],
      ["cmdb_ci_endpoint_storf", ["args"]],
      ["cmdb_ci_endpoint_xenapp_citrx", ["args"]],
      ["cmdb_ci_endpoint_app", ["args"]],
      ["cmdb_ci_appl_citrix_app", ["app_args"]],
      // The out-of-the-box database views that join the tables above: each
      // joined table's columns under its prefix. Listed by name so they are
      // guarded when the view's joined tables are not known (see closedColumns).
      ["related_servers", ["rp_command", "rp_parameters", "rp_key_parameters"]],
      [
        "classified_apps",
        [
          "p_command",
          "p_parameters",
          "p_key_parameters",
          "a_running_process_command",
          "a_running_process_key_parameters",
        ],
      ],
      ["application_on_servers", ["appl_running_process_command", "appl_running_process_key_parameters"]],
      ["samp_lrb_to_instances_view", ["appl_running_process_command", "appl_running_process_key_parameters"]],
    ] as const
  ).map(([table, columns]) => [
    table,
    Object.freeze(new Set<string>(columns)) as ReadonlySet<string>,
  ])
);

/**
 * Credential text columns: per table, the free-text columns of credential and
 * REST message tables that can hold credentials (header and parameter values,
 * request bodies and responses, connection and key store settings). They
 * follow the same rules as the record payload columns above: no wildcard
 * covers them, for reads or writes, and a column is read or written only
 * where the profile's own entry for that exact table lists it in `readable`
 * or `writable`. A table that extends one of these tables has the same
 * columns, wherever its chain is known (see {@link explicitReadColumns}).
 */
const CREDENTIAL_TEXT_COLUMNS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  (
    [
      ["kafka_ssl_credentials", ["sasl_jaas_config", "additional_properties", "keystore", "truststore"]],
      ["sys_rest_message_headers", ["value"]],
      ["sys_rest_message_fn_headers", ["value"]],
      ["sys_rest_message_fn_param_defs", ["value"]],
      ["sys_rest_message_fn_parameters", ["value"]],
      ["sys_rest_message_fn", ["content"]],
      ["sys_rest_message_fn_test", ["content", "response", "parameters"]],
    ] as const
  ).map(([table, columns]) => [
    table,
    Object.freeze(new Set<string>(columns)) as ReadonlySet<string>,
  ])
);

/**
 * Command-line columns guarded by name on every table, whatever its chain:
 * the names are specific, a custom table can define them outside the
 * application classes, and the chain is not known when a profile sets
 * `"fieldTypes": { "dictionary": "not_required" }`.
 */
const COMMAND_LINE_ANY_TABLE_COLUMNS: ReadonlySet<string> = Object.freeze(
  new Set(["running_process_command", "running_process_key_parameters"])
) as ReadonlySet<string>;

/** The columns guarded by name on every table (for documentation and tests). */
export const COMMAND_LINE_ANY_TABLE_FIELD_NAMES: readonly string[] = Object.freeze([
  ...COMMAND_LINE_ANY_TABLE_COLUMNS,
]);

/** Names that mark a column as a command-line column in a denial message. */
const COMMAND_LINE_FIELD_NAMES: ReadonlySet<string> = new Set([
  ...[...COMMAND_LINE_COLUMNS.values()].flatMap((columns) => [...columns]),
  ...COMMAND_LINE_ANY_TABLE_COLUMNS,
]);
const PAYLOAD_FIELD_NAMES: ReadonlySet<string> = new Set(
  [...RECORD_PAYLOAD_COLUMNS.values()].flatMap((columns) => [...columns])
);
const CREDENTIAL_TEXT_FIELD_NAMES: ReadonlySet<string> = new Set(
  [...CREDENTIAL_TEXT_COLUMNS.values()].flatMap((columns) => [...columns])
);

/**
 * Tables the platform rotates into numbered shards (`ecc_queue0003`,
 * `sys_replication_queue5`), each a separate table that a `"*"` grant reaches
 * by name. A shard is the base name followed by digits only.
 */
const ROTATION_SHARD_BASES: ReadonlySet<string> = new Set([
  "ecc_queue",
  "sys_replication_queue",
  "data_replication_queue",
  "cdc_queue_ih",
  "cdc_queue_par",
  "cdc_queue_uxa_user_props",
]);

/**
 * Change-data-capture queues are created per consumer (`cdc_queue_<consumer>`,
 * with or without a shard suffix). Every table under this prefix carries the
 * CDC payload columns, except the consumer-state tables (`cdc_queue_state_*`).
 */
const CDC_QUEUE_PREFIX = "cdc_queue_";
const CDC_QUEUE_STATE_PREFIX = "cdc_queue_state_";
const CDC_QUEUE_COLUMNS: ReadonlySet<string> = RECORD_PAYLOAD_COLUMNS.get("cdc_queue_ih")!;

const NO_FIELDS: readonly string[] = Object.freeze([]);

/**
 * `table` without its trailing digits, or undefined when it has none or is
 * all digits. A single backward scan, so it is linear in the name's length.
 */
function withoutShardSuffix(table: string): string | undefined {
  let end = table.length;
  while (end > 0) {
    const code = table.charCodeAt(end - 1);
    if (code < 48 || code > 57) break;
    end -= 1;
  }
  return end === table.length || end === 0 ? undefined : table.slice(0, end);
}

/**
 * The closed columns of `table` (a normalized name) by its own name, or
 * undefined. A rotation shard takes its base table's columns, and a CDC queue
 * takes the CDC columns. Lookups and fixed rules only: nothing is stored per
 * name, so arbitrary names never grow any state.
 */
function tableClosedColumns(table: string): ReadonlySet<string> | undefined {
  const exact =
    RECORD_PAYLOAD_COLUMNS.get(table) ?? COMMAND_LINE_COLUMNS.get(table) ?? CREDENTIAL_TEXT_COLUMNS.get(table);
  if (exact !== undefined) return exact;
  if (
    table.length > CDC_QUEUE_PREFIX.length &&
    table.startsWith(CDC_QUEUE_PREFIX) &&
    !table.startsWith(CDC_QUEUE_STATE_PREFIX)
  ) {
    return CDC_QUEUE_COLUMNS;
  }
  const base = withoutShardSuffix(table);
  return base !== undefined && ROTATION_SHARD_BASES.has(base) ? RECORD_PAYLOAD_COLUMNS.get(base) : undefined;
}

/**
 * The columns of `table` that no wildcard covers: the ones guarded by name on
 * every table, its own (see {@link tableClosedColumns}) and, inside a call,
 * those of every ancestor that has any. Ancestors come from the extension
 * chains the dispatcher resolved for the call's tables; a table whose chain
 * is not known has only its own columns. Returns a shared, frozen set, so
 * callers may key on it: a static set itself when one applies, else a union
 * kept per combination (the combinations are fixed by the lists above, never
 * by input).
 */
function closedColumns(table: string): ReadonlySet<string> {
  const own = tableClosedColumns(table);
  const scope = currentHiddenFieldScope();
  const view = scope?.views?.get(table);
  if (view !== undefined) return viewClosedColumns(scope!.views!, table, view, own);
  const hierarchy = scope?.hierarchies?.get(table);
  if (hierarchy === undefined || hierarchy.length < 2) {
    return own === undefined ? COMMAND_LINE_ANY_TABLE_COLUMNS : unionOf([own, COMMAND_LINE_ANY_TABLE_COLUMNS]);
  }
  const sets: ReadonlySet<string>[] = [COMMAND_LINE_ANY_TABLE_COLUMNS];
  if (own !== undefined) sets.push(own);
  for (let index = 1; index < hierarchy.length; index += 1) {
    const inherited = tableClosedColumns(hierarchy[index]!);
    if (inherited !== undefined && !sets.includes(inherited)) sets.push(inherited);
  }
  return unionOf(sets);
}

/**
 * A database view's closed columns: each joined table's closed columns (its
 * chain's, and the ones guarded everywhere) under the view's column prefix for
 * that table, plus the view's own. Built once per view for the call's resolved
 * views, so the returned set is the same object for every check in the call.
 */
function viewClosedColumns(
  views: ReadonlyMap<string, readonly ViewColumnSource[]>,
  table: string,
  sources: readonly ViewColumnSource[],
  own: ReadonlySet<string> | undefined
): ReadonlySet<string> {
  let byView = VIEW_CLOSED_COLUMNS.get(views);
  if (byView === undefined) VIEW_CLOSED_COLUMNS.set(views, (byView = new Map()));
  const known = byView.get(table);
  if (known !== undefined) return known;
  const names = new Set<string>(COMMAND_LINE_ANY_TABLE_COLUMNS);
  for (const column of own ?? []) names.add(column);
  for (const source of sources) {
    const sets = [COMMAND_LINE_ANY_TABLE_COLUMNS];
    for (const name of source.hierarchy) {
      const columns = tableClosedColumns(name);
      if (columns !== undefined) sets.push(columns);
    }
    for (const columns of sets) {
      for (const column of columns) {
        const prefixed = `${source.prefix}_${column}`;
        if (FIELD_NAME.test(prefixed)) names.add(prefixed);
      }
    }
  }
  const closed = Object.freeze(names) as ReadonlySet<string>;
  byView.set(table, closed);
  return closed;
}

const VIEW_CLOSED_COLUMNS = new WeakMap<object, Map<string, ReadonlySet<string>>>();

const CLOSED_COLUMN_SET_IDS = new WeakMap<ReadonlySet<string>, number>();
const CLOSED_COLUMN_UNIONS = new Map<string, ReadonlySet<string>>();

/** The union of static column sets, one shared frozen set per combination. */
function unionOf(sets: readonly ReadonlySet<string>[]): ReadonlySet<string> {
  if (sets.length === 1) return sets[0]!;
  const ids = sets.map((columns) => {
    let id = CLOSED_COLUMN_SET_IDS.get(columns);
    if (id === undefined) CLOSED_COLUMN_SET_IDS.set(columns, (id = nextSetId++));
    return id;
  });
  const key = [...new Set(ids)].sort((left, right) => left - right).join(",");
  let union = CLOSED_COLUMN_UNIONS.get(key);
  if (union === undefined) {
    union = Object.freeze(new Set(sets.flatMap((columns) => [...columns]))) as ReadonlySet<string>;
    CLOSED_COLUMN_UNIONS.set(key, union);
  }
  return union;
}
let nextSetId = 1;

/**
 * The columns of the table `tableCandidate` that a read or write must have
 * listed by name (see {@link closedColumns}), or undefined for a name that is
 * not a table.
 */
export function explicitReadColumns(tableCandidate: unknown): ReadonlySet<string> | undefined {
  try {
    return closedColumns(normalizeTableName(tableCandidate));
  } catch {
    return undefined;
  }
}

/**
 * Each base table and the columns its own entry must list. A rotation shard
 * (see ROTATION_SHARD_BASE_NAMES) has its base table's columns, and every
 * `cdc_queue_*` table except `cdc_queue_state_*` has the CDC queue columns.
 */
export const EXPLICIT_READ_FIELD_NAMES: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(
    [...RECORD_PAYLOAD_COLUMNS, ...COMMAND_LINE_COLUMNS, ...CREDENTIAL_TEXT_COLUMNS].map(([table, columns]) => [
      table,
      Object.freeze([...columns]),
    ])
  )
);

/** The base tables whose numbered rotation shards share their columns. */
export const ROTATION_SHARD_BASE_NAMES: readonly string[] = Object.freeze([...ROTATION_SHARD_BASES]);

const INCIDENT_DEFAULTS = [
  "sys_id",
  "number",
  "short_description",
  "state",
  "priority",
  "assigned_to",
  "assignment_group",
  "caller_id",
  "opened_at",
  "sys_updated_on",
  "active",
] as const;

/**
 * Built-in table entries. Only `defaults`, the bounded projection a read gets
 * when it names no fields, is applied (see FIELD_POLICY_BASE). The `readable`
 * and `writable` lists below are not read by any code path: a `writable: []`
 * here denies nothing. What a profile may read or write is decided by its
 * own field policy, its tableAccess grant, and ServiceNow's ACLs.
 */
const POLICY_DEFINITIONS = {
  incident: {
    defaults: INCIDENT_DEFAULTS,
    readable: [
      ...INCIDENT_DEFAULTS,
      "category",
      "subcategory",
      "description",
      "impact",
      "urgency",
      "contact_type",
      "opened_by",
      "resolved_at",
      "resolved_by",
      "close_code",
      "close_notes",
    ],
    writable: [
      "short_description",
      "description",
      "caller_id",
      "assignment_group",
      "assigned_to",
      "impact",
      "urgency",
      "priority",
      "category",
      "subcategory",
      "state",
      "close_code",
      "close_notes",
      "contact_type",
    ],
  },
  change_request: {
    defaults: [
      "sys_id",
      "number",
      "short_description",
      "state",
      "priority",
      "type",
      "risk",
      "assigned_to",
      "assignment_group",
      "start_date",
      "end_date",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "number",
      "short_description",
      "description",
      "state",
      "priority",
      "type",
      "risk",
      "impact",
      "assigned_to",
      "assignment_group",
      "requested_by",
      "start_date",
      "end_date",
      "sys_updated_on",
    ],
    writable: [],
  },
  problem: {
    defaults: [
      "sys_id",
      "number",
      "short_description",
      "state",
      "priority",
      "assigned_to",
      "assignment_group",
      "known_error",
      "opened_at",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "number",
      "short_description",
      "description",
      "state",
      "priority",
      "assigned_to",
      "assignment_group",
      "known_error",
      "opened_at",
      "resolved_at",
      "sys_updated_on",
    ],
    writable: [],
  },
  sc_request: {
    defaults: [
      "sys_id",
      "number",
      "short_description",
      "state",
      "request_state",
      "priority",
      "requested_for",
      "approval",
      "opened_at",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "number",
      "short_description",
      "state",
      "request_state",
      "priority",
      "requested_for",
      "requested_by",
      "approval",
      "opened_at",
      "sys_updated_on",
    ],
    writable: [],
  },
  sc_req_item: {
    defaults: [
      "sys_id",
      "number",
      "short_description",
      "state",
      "priority",
      "cat_item",
      "request",
      "assigned_to",
      "stage",
      "opened_at",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "number",
      "short_description",
      "state",
      "priority",
      "cat_item",
      "request",
      "requested_for",
      "assigned_to",
      "assignment_group",
      "stage",
      "opened_at",
      "sys_updated_on",
    ],
    writable: [],
  },
  sc_task: {
    defaults: [
      "sys_id",
      "number",
      "short_description",
      "state",
      "priority",
      "assigned_to",
      "assignment_group",
      "request_item",
      "opened_at",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "number",
      "short_description",
      "state",
      "priority",
      "assigned_to",
      "assignment_group",
      "request_item",
      "opened_at",
      "sys_updated_on",
    ],
    writable: [],
  },
  sys_user: {
    defaults: [
      "sys_id",
      "user_name",
      "name",
      "email",
      "title",
      "department",
      "manager",
      "location",
      "active",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "user_name",
      "name",
      "email",
      "title",
      "department",
      "manager",
      "location",
      "active",
      "sys_updated_on",
    ],
    writable: [],
  },
  sys_user_group: {
    defaults: [
      "sys_id",
      "name",
      "description",
      "manager",
      "parent",
      "email",
      "active",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "name",
      "description",
      "manager",
      "parent",
      "email",
      "active",
      "sys_updated_on",
    ],
    writable: [],
  },
  // Group membership grants every role the group holds, so a write here can
  // escalate the integration account as surely as a sys_script write. Nothing
  // in this module denies it: like sys_user_role, sys_user_has_role, and
  // sys_group_has_role (which have no entry here and no table-level block in
  // table-policy.ts), it is writable exactly when the profile's tableAccess
  // grants it and its field policy does not narrow it. Grant it deliberately.
  sys_user_grmember: {
    defaults: ["sys_id", "user", "group"],
    readable: ["sys_id", "user", "group", "sys_created_on", "sys_updated_on"],
    writable: [],
  },
  cmdb_ci: {
    defaults: [
      "sys_id",
      "name",
      "sys_class_name",
      "operational_status",
      "install_status",
      "category",
      "owned_by",
      "support_group",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "name",
      "sys_class_name",
      "operational_status",
      "install_status",
      "category",
      "subcategory",
      "owned_by",
      "managed_by",
      "support_group",
      "location",
      "sys_updated_on",
    ],
    writable: [],
  },
  cmdb_ci_server: {
    defaults: [
      "sys_id",
      "name",
      "host_name",
      "ip_address",
      "os",
      "os_version",
      "classification",
      "operational_status",
      "install_status",
      "support_group",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "name",
      "host_name",
      "ip_address",
      "os",
      "os_version",
      "classification",
      "operational_status",
      "install_status",
      "owned_by",
      "support_group",
      "location",
      "sys_updated_on",
    ],
    writable: [],
  },
  cmdb_ci_computer: {
    defaults: [
      "sys_id",
      "name",
      "host_name",
      "ip_address",
      "os",
      "manufacturer",
      "model_id",
      "operational_status",
      "assigned_to",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "name",
      "host_name",
      "ip_address",
      "os",
      "os_version",
      "manufacturer",
      "model_id",
      "serial_number",
      "operational_status",
      "install_status",
      "assigned_to",
      "support_group",
      "location",
      "sys_updated_on",
    ],
    writable: [],
  },
  kb_knowledge: {
    defaults: [
      "sys_id",
      "number",
      "short_description",
      "workflow_state",
      "kb_knowledge_base",
      "kb_category",
      "author",
      "published",
      "sys_view_count",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "number",
      "short_description",
      "workflow_state",
      "kb_knowledge_base",
      "kb_category",
      "author",
      "published",
      "sys_view_count",
      "sys_updated_on",
    ],
    writable: [],
  },
  task: {
    defaults: [
      "sys_id",
      "number",
      "short_description",
      "state",
      "priority",
      "assigned_to",
      "assignment_group",
      "sys_class_name",
      "opened_at",
      "sys_updated_on",
    ],
    readable: [
      "sys_id",
      "number",
      "short_description",
      "description",
      "state",
      "priority",
      "assigned_to",
      "assignment_group",
      "sys_class_name",
      "opened_at",
      "sys_updated_on",
    ],
    writable: [],
  },
  syslog: {
    defaults: ["sys_id", "level", "source", "message", "sys_created_on"],
    readable: [
      "sys_id",
      "level",
      "source",
      "message",
      "sys_created_on",
      "sys_updated_on",
    ],
    writable: [],
  },
  // The code tables list by identity and metadata, never by script body. A body
  // runs to kilobytes, so a default read that carried it filled the response
  // budget after a handful of rows. `script` stays readable: name it in
  // `fields` (or ask for `fields: "all"`) to read it.
  sys_script: {
    defaults: ["sys_id", "name", "collection", "when", "active", "sys_updated_on"],
    readable: ["sys_id", "name", "script", "active", "collection", "filter", "when", "order", "sys_updated_on"],
    writable: [],
  },
  sys_script_include: {
    defaults: ["sys_id", "name", "api_name", "active", "sys_updated_on"],
    readable: ["sys_id", "name", "script", "active", "api_name", "client_callable", "access", "sys_updated_on"],
    writable: [],
  },
  sys_ui_script: {
    defaults: ["sys_id", "name", "global", "active", "sys_updated_on"],
    readable: ["sys_id", "name", "script", "active", "global", "sys_updated_on"],
    writable: [],
  },
  sys_script_client: {
    defaults: ["sys_id", "name", "table", "type", "active", "sys_updated_on"],
    readable: ["sys_id", "name", "script", "active", "table", "type", "condition", "sys_updated_on"],
    writable: [],
  },
  sys_ws_operation: {
    defaults: ["sys_id", "name", "http_method", "relative_path", "active", "sys_updated_on"],
    readable: ["sys_id", "name", "operation_script", "active", "http_method", "relative_path", "sys_updated_on"],
    writable: [],
  },
  // ES modules: the script is `content`, and a module is named by its `path`
  // (the table has no `name` column of its own).
  sys_module: {
    defaults: ["sys_id", "path", "sys_updated_on"],
    readable: ["sys_id", "path", "content", "sys_updated_on"],
    writable: [],
  },
  sys_db_object: {
    defaults: ["sys_id", "name", "label", "super_class", "sys_scope", "is_extendable"],
    readable: ["sys_id", "name", "label", "super_class", "sys_scope", "is_extendable"],
    writable: [],
  },
  sys_app: {
    defaults: ["sys_id", "name", "version", "scope", "active"],
    readable: ["sys_id", "name", "version", "scope", "active"],
    writable: [],
  },
  sys_store_app: {
    defaults: ["sys_id", "name", "version", "scope", "active"],
    readable: ["sys_id", "name", "version", "scope", "active"],
    writable: [],
  },
  v_plugin: {
    defaults: ["sys_id", "name", "active"],
    readable: ["sys_id", "name", "active"],
    writable: [],
  },
  sys_atf_test: {
    defaults: ["sys_id", "name", "description", "active", "sys_updated_on"],
    readable: ["sys_id", "name", "description", "active", "sys_updated_on", "sys_scope"],
    writable: [],
  },
  sys_atf_test_suite: {
    defaults: ["sys_id", "name", "description", "active"],
    readable: ["sys_id", "name", "description", "active", "sys_updated_on"],
    writable: [],
  },
  sys_atf_test_suite_test: {
    defaults: ["test"],
    readable: ["sys_id", "test", "test_suite"],
    writable: [],
  },
  sys_atf_test_result: {
    defaults: ["sys_id", "test", "status", "output", "duration", "start_time", "end_time"],
    readable: ["sys_id", "test", "test_suite", "execution", "parent", "status", "output", "duration", "start_time", "end_time", "sys_created_on"],
    writable: [],
  },
  // Field names for the tables below are provisional until the ATF platform
  // spike (SNSDK-67) confirms them against an instance. Only `defaults` is
  // applied (see FIELD_POLICY_BASE); an unknown default is ignored upstream.
  sys_atf_step: {
    defaults: ["sys_id", "test", "step_config", "order", "active", "description"],
    readable: ["sys_id", "test", "step_config", "order", "active", "description", "sys_updated_on"],
    writable: [],
  },
  // Shared with catalog and other variable owners; values can be sensitive.
  // Reachable only through an explicit tableAccess grant.
  sys_element_mapping: {
    defaults: ["sys_id", "id", "table", "field", "value"],
    readable: ["sys_id", "id", "table", "field", "value"],
    writable: [],
  },
  sys_variable_value: {
    defaults: ["sys_id", "document", "document_key", "variable", "value"],
    readable: ["sys_id", "document", "document_key", "variable", "value", "order", "sys_updated_on"],
    writable: [],
  },
  sys_atf_test_suite_result: {
    defaults: ["sys_id", "test_suite", "status", "start_time", "end_time", "run_time"],
    readable: [
      "sys_id",
      "test_suite",
      "status",
      "start_time",
      "end_time",
      "run_time",
      "rolled_up_test_success_count",
      "rolled_up_test_failure_count",
      "rolled_up_test_error_count",
      "rolled_up_test_skip_count",
      "sys_created_on",
    ],
    writable: [],
  },
  sys_atf_test_result_step: {
    defaults: ["sys_id", "test_result", "step", "order", "status", "summary"],
    readable: ["sys_id", "test_result", "step", "order", "status", "summary", "output", "start_time", "end_time"],
    writable: [],
  },
  sys_atf_agent: {
    defaults: ["sys_id", "name", "status", "browser_name", "os_name", "sys_updated_on"],
    readable: ["sys_id", "name", "status", "browser_name", "browser_version", "os_name", "os_version", "sys_updated_on"],
    writable: [],
  },
  // The named-only tables (NAMED_ONLY_TABLES in table-policy.ts). A "*" table
  // grant never covers them: a profile reaches them only by naming them in
  // tableAccess. For field policy they belong to the profile, like the ITSM
  // tables, so a profile's "*" field entry narrows them. Each default
  // projection names the record and field a row is about and leaves the value
  // columns to be asked for by name.
  //
  // The audit and journal tables hold the old and new values of other tables'
  // fields, and their comments and work notes (oldvalue, newvalue, value).
  sys_audit: {
    defaults: ["sys_id", "tablename", "documentkey", "fieldname", "user", "sys_created_on"],
    readable: ["sys_id", "tablename", "documentkey", "fieldname", "oldvalue", "newvalue", "user", "reason", "sys_created_on"],
    writable: [],
  },
  sys_journal_field: {
    defaults: ["sys_id", "name", "element_id", "element", "sys_created_by", "sys_created_on"],
    readable: ["sys_id", "name", "element_id", "element", "value", "sys_created_by", "sys_created_on"],
    writable: [],
  },
  // The history built from audit for a record's history view. Value columns:
  // old, new, old_value, new_value. user_id and email name the actor and stay
  // out of the default projection.
  sys_history_line: {
    defaults: ["sys_id", "set", "field", "label", "update", "update_time", "type"],
    readable: ["sys_id", "set", "field", "label", "update", "update_time", "type", "user_name", "old", "new", "old_value", "new_value", "sys_created_on"],
    writable: [],
  },
  // A deleted record, kept whole. Value column: payload (the record's XML).
  sys_audit_delete: {
    defaults: ["sys_id", "tablename", "documentkey", "display_value", "sys_created_on", "sys_created_by"],
    readable: ["sys_id", "tablename", "documentkey", "display_value", "payload", "sys_created_on", "sys_created_by"],
    writable: [],
  },
  // Attachment content, in chunks. Value column: data. sn_attach does not read
  // this table: it uses the Attachment API, under the grants of sys_attachment
  // and the parent table.
  sys_attachment_doc: {
    defaults: ["sys_id", "sys_attachment", "position", "length", "sys_created_on"],
    readable: ["sys_id", "sys_attachment", "position", "length", "data", "sys_created_on"],
    writable: [],
  },
  // Notification copies. Content columns: body, body_text, subject,
  // recipients, copied, blind_copied, reply_to, headers, error_string.
  sys_email: {
    defaults: ["sys_id", "type", "state", "target_table", "instance", "sys_created_on"],
    readable: [
      "sys_id", "type", "state", "notification_type", "target_table", "instance", "mailbox",
      "subject", "body", "body_text", "recipients", "copied", "blind_copied", "reply_to",
      "headers", "error_string", "sys_created_on",
    ],
    writable: [],
  },
  // The platform tables (PLATFORM_BUILT_INS): customer updates, the upgrade
  // log and Instance Scan. A "*" table grant covers them like any table, and
  // for field policy they belong to the profile, so a profile's "*" field
  // entry narrows them. Each default projection names the row and leaves out
  // the columns that carry script, XML or matched code; those are read only
  // when asked for by name.
  //
  // A customer update. Never in the default projection: payload (the record's
  // XML, scripts included).
  sys_update_xml: {
    defaults: ["sys_id", "name", "type", "target_name", "table", "action", "update_set", "application", "sys_updated_on"],
    readable: [
      "sys_id", "name", "type", "target_name", "table", "action", "update_set", "application",
      "replace_on_upgrade", "remote_update_set", "update_guid", "payload", "payload_hash",
      "sys_updated_by", "sys_updated_on", "sys_created_on",
    ],
    writable: [],
  },
  // One file of an upgrade or app-install run. Never in the default
  // projection: payload and payload_diff (the file's XML and its diff).
  sys_upgrade_history_log: {
    defaults: ["sys_id", "upgrade_history", "file_name", "type", "target_name", "disposition", "resolution_status", "change_type", "plugin"],
    readable: [
      "sys_id", "upgrade_history", "file_name", "type", "target_name", "disposition",
      "resolution_status", "change_type", "plugin", "payload", "payload_diff", "sys_created_on",
    ],
    writable: [],
  },
  // An Instance Scan finding. Never in the default projection:
  // finding_details (it can hold the matched code), task and user.
  scan_finding: {
    defaults: ["sys_id", "result", "check", "source_table", "source", "count", "muted", "sys_created_on"],
    readable: [
      "sys_id", "result", "check", "source_table", "source", "count", "muted", "finding_details",
      "task", "user", "check_version", "product_family", "scan_mute_rule", "sys_created_on",
    ],
    writable: [],
  },
  // An Instance Scan run. Never in the default projection: message.
  scan_result: {
    defaults: ["sys_id", "number", "state", "finding_count", "scan_type", "sys_created_on"],
    readable: [
      "sys_id", "number", "state", "finding_count", "scan_type", "execution_time", "message",
      "sys_created_on",
    ],
    writable: [],
  },
  // An Instance Scan check. Never in the default projection: script.
  scan_check: {
    defaults: ["sys_id", "name", "category", "priority", "short_description", "active"],
    readable: [
      "sys_id", "name", "category", "priority", "short_description", "description", "active",
      "finding_type", "script", "sys_updated_on",
    ],
    writable: [],
  },
} as const satisfies Record<string, TableFieldPolicyDefinition>;

/**
 * The policy base.
 *
 * The built-in entries contribute their `defaults` -- the bounded projection
 * used when a caller names no fields -- and nothing else. Their `readable` and
 * `writable` lists are deliberately NOT carried over: field policy does not
 * deny at table granularity. Reachability is decided by the profile's
 * `tableAccess` grant and by ServiceNow's per-user ACLs; a table that reaches
 * this module has already been granted, so denying its fields here would only
 * contradict the operator's own configuration.
 *
 * The "*" entry makes every other table resolvable with the same posture, so
 * a granted custom table needs no field-policy entry to be usable.
 *
 * A profile's own "*" entry reaches further: it also covers the ITSM tables
 * (ITSM_TABLES), the named-only tables (NAMED_ONLY_BUILT_INS), the platform
 * tables (PLATFORM_BUILT_INS) and every table the profile names, key by key,
 * wherever the table's own entry is silent.
 * Only the system tables (SYSTEM_TABLES) are never covered by a "*" entry.
 */
const FIELD_POLICY_BASE: Readonly<Record<string, TableFieldPolicyDefinition>> =
  Object.freeze({
    ...Object.fromEntries(
      Object.entries(POLICY_DEFINITIONS).map(([table, definition]) => [
        table,
        Object.freeze({
          defaults: definition.defaults,
          readable: FIELD_POLICY_WILDCARD,
          writable: FIELD_POLICY_WILDCARD,
        }),
      ])
    ),
    [FIELD_POLICY_WILDCARD]: Object.freeze({
      defaults: GENERIC_DEFAULT_FIELDS,
      readable: FIELD_POLICY_WILDCARD,
      writable: FIELD_POLICY_WILDCARD,
    }),
  });

const BUILT_IN_TABLE_FIELD_POLICIES = buildFieldPolicyMap(FIELD_POLICY_BASE);

/**
 * Built-in tables whose field policy belongs to the profile, like every
 * custom table. For these, `readable` and `writable` resolve from the
 * profile's own table entry, then the profile's "*" entry, then the built-in
 * "*" (open). Their built-in `defaults` stay as a read-projection
 * convenience, clamped to the effective readable set.
 */
const ITSM_TABLES: ReadonlySet<string> = new Set([
  "incident",
  "change_request",
  "problem",
  "sc_request",
  "sc_req_item",
  "sc_task",
  "task",
  "cmdb_ci",
  "cmdb_ci_server",
  "cmdb_ci_computer",
  "kb_knowledge",
]);

/**
 * Every other built-in table is a system table (scripts, users and groups,
 * ATF, application and dictionary metadata, syslog). It keeps its own
 * built-in entry, a "*" entry never covers it, and it is narrowed only by
 * naming it.
 *
 * This list is written out rather than derived as "built-in minus ITSM", so
 * a new built-in entry never escapes every profile's "*" entry by default.
 * Each built-in entry must be in exactly one of ITSM_TABLES, SYSTEM_TABLES,
 * NAMED_ONLY_BUILT_INS and PLATFORM_BUILT_INS; a test enforces this through
 * BUILT_IN_TABLE_CLASSES.
 */
const SYSTEM_TABLES: ReadonlySet<string> = new Set([
  "sys_user",
  "sys_user_group",
  "sys_user_grmember",
  "syslog",
  "sys_script",
  "sys_script_include",
  "sys_ui_script",
  "sys_script_client",
  "sys_ws_operation",
  "sys_module",
  "sys_db_object",
  "sys_app",
  "sys_store_app",
  "v_plugin",
  "sys_atf_test",
  "sys_atf_test_suite",
  "sys_atf_test_suite_test",
  "sys_atf_test_result",
  "sys_atf_step",
  "sys_element_mapping",
  "sys_variable_value",
  "sys_atf_test_suite_result",
  "sys_atf_test_result_step",
  "sys_atf_agent",
]);

/**
 * Built-in tables that a "*" table grant never covers (NAMED_ONLY_TABLES, in
 * table-policy.ts, the one list). For field policy they are profile-owned like
 * the ITSM tables: `readable` and `writable` resolve from the profile's own
 * entry for the table, then its "*" entry, then the built-in "*" (open), so a
 * profile that narrows reads with "*" narrows these too. Their built-in
 * `defaults` leave out the value columns and are clamped to the effective
 * readable set. A table's own entry still narrows or widens it.
 */
const NAMED_ONLY_BUILT_INS: ReadonlySet<string> = new Set(NAMED_ONLY_TABLES);

/**
 * The platform tables: customer updates, the upgrade log and Instance Scan.
 * A "*" table grant covers them, as it covers any table. For field policy
 * they are profile-owned like the ITSM and named-only tables: `readable` and
 * `writable` resolve from the profile's own entry for the table, then its "*"
 * entry, then the built-in "*" (open), so a profile that narrows reads with
 * "*" narrows these too, whether or not it names them. Their built-in
 * `defaults` leave out the script, XML and matched-code columns and are
 * clamped to the effective readable set.
 */
const PLATFORM_BUILT_INS: ReadonlySet<string> = new Set([
  "sys_update_xml",
  "sys_upgrade_history_log",
  "scan_finding",
  "scan_result",
  "scan_check",
]);

/**
 * The built-in tables and how each is classified for a profile's "*" entry.
 * Frozen copies for tests; the policy reads the sets above.
 */
export const BUILT_IN_TABLE_CLASSES: Readonly<{
  builtIn: readonly string[];
  itsm: readonly string[];
  system: readonly string[];
  namedOnly: readonly string[];
  platform: readonly string[];
}> = Object.freeze({
  builtIn: Object.freeze(Object.keys(POLICY_DEFINITIONS)),
  itsm: Object.freeze([...ITSM_TABLES]),
  system: Object.freeze([...SYSTEM_TABLES]),
  namedOnly: Object.freeze([...NAMED_ONLY_BUILT_INS]),
  platform: Object.freeze([...PLATFORM_BUILT_INS]),
});

/**
 * Every built-in table a profile's "*" entry covers: each one that is not a
 * system table, whatever its class. Derived rather than listed by class, so a
 * built-in entry or class added later is covered by a narrowing "*" entry
 * without touching the merge.
 */
const PROFILE_OWNED_BUILT_INS: readonly string[] = Object.freeze(
  Object.keys(POLICY_DEFINITIONS).filter((table) => !SYSTEM_TABLES.has(table))
);

const GENERIC_RECORD_TABLES = new Set([
  "incident",
  "change_request",
  "problem",
  "sc_request",
  "sc_req_item",
  "sc_task",
  "sys_user",
  "sys_user_group",
  "cmdb_ci",
  "cmdb_ci_server",
  "cmdb_ci_computer",
  "kb_knowledge",
  "task",
]);

/** Safe defaults exported for legacy concise-response helpers without drift. */
export const SAFE_DEFAULT_FIELDS: Readonly<Record<string, readonly string[]>> =
  Object.freeze(
    Object.fromEntries(
      [...BUILT_IN_TABLE_FIELD_POLICIES]
        .filter(([table]) => GENERIC_RECORD_TABLES.has(table))
        .map(([table, policy]) => [table, policy.defaults])
    )
  );

const FIELD_POLICY_CONFIGURATION_SCOPE = new AsyncLocalStorage<FieldPolicyConfigurationInput>();

const PREPARED_FIELD_ACCESS = Symbol("PreparedFieldAccess");
const ISSUED_FIELD_POLICY_ERRORS = new WeakSet<object>();
const ISSUED_PREPARED_FIELD_ACCESS = new WeakSet<object>();

/**
 * Bounded policy rejection that never contains a field *value* or the policy
 * contents. The table and field *names* are carried when known so the denial
 * can be explained to an operator; both are caller-supplied identifiers that
 * have already passed the FIELD_NAME regex, so echoing them discloses nothing
 * the caller did not send.
 */
export class FieldPolicyError extends Error {
  readonly table: string | undefined;
  readonly field: string | undefined;

  constructor(
    readonly reason: FieldPolicyFailureReason,
    detail: { readonly table?: string; readonly field?: string } = {}
  ) {
    super("Field access denied by policy");
    this.name = "FieldPolicyError";
    this.table = detail.table;
    this.field = detail.field;
    ISSUED_FIELD_POLICY_ERRORS.add(this);
    Object.freeze(this);
  }
}

/** What a closed column holds, for its denial message. */
function closedColumnContent(field: string, table?: string): string {
  // A column listed on this exact table is named by its kind.
  if (table !== undefined && CREDENTIAL_TEXT_COLUMNS.get(table)?.has(field) === true) {
    return "text that can hold credentials";
  }
  // A database view's column is the joined table's column under a prefix
  // (`rp_command`), so a name also matches by its ending.
  const named = (names: ReadonlySet<string>) =>
    names.has(field) || [...names].some((name) => field.endsWith(`_${name}`));
  if (named(COMMAND_LINE_FIELD_NAMES) && !named(PAYLOAD_FIELD_NAMES)) return "process command lines";
  if (named(CREDENTIAL_TEXT_FIELD_NAMES) && !named(PAYLOAD_FIELD_NAMES)) return "text that can hold credentials";
  return "record payloads";
}

/**
 * Operator-facing explanation for a field-policy denial.
 *
 * Names the table, the offending field, and the configuration key that would
 * grant it, so a denial is fixable without reading source. Two deliberate
 * limits:
 *
 * - Field *values* never appear -- only names the caller itself supplied.
 * - A `sensitive_field` denial names nothing. The field name *is* the signal
 *   there, so echoing it both reflects caller input into a response and hands
 *   back an oracle for the sensitive-name blocklist. That case is not operator-
 *   actionable anyway: a sensitive name cannot be granted by configuration.
 *
 * Every message keeps the phrase "denied by policy" so callers that classify
 * denials on that substring keep working.
 */
export function fieldPolicyDenialMessage(error: FieldPolicyError): string {
  const { table, field } = error;
  switch (error.reason) {
    case "non_writable_field":
      return table && field
        ? `Write denied by policy: field "${field}" is not writable on "${table}" under the ` +
            `configured field policy. Add it to fieldPolicy.${table}.writable to allow this write.`
        : "Write denied by policy: a field in the payload is not writable under the configured field policy.";
    case "unreadable_field":
      return table && field
        ? `Read denied by policy: field "${field}" is not readable on "${table}" under the ` +
            `configured field policy. Add it to fieldPolicy.${table}.readable to allow this read.`
        : "Read denied by policy: a requested field is not readable under the configured field policy.";
    case "unsupported_table":
      return table
        ? `Access denied by policy: table "${table}" has no field policy entry. Add ` +
            `fieldPolicy.${table}, or a fieldPolicy."*" fallback, to allow it.`
        : "Access denied by policy: the requested table has no field policy entry.";
    case "sensitive_field":
      // The same text for a name and a type denial: saying which would tell
      // the caller a field's type, which is what the type rule keeps back.
      return "Access denied by policy: a requested field is denied by name as sensitive and cannot be granted by configuration.";
    case "field_types_unavailable":
      // A table outside the call's resolved plan: this server's own plan
      // decided it, not an instance read (those refusals are the dispatcher's).
      return fieldTypesPlanDenialText(table);
    case "explicit_field_required":
      // Only EXPLICIT_WRITE_FIELDS and closed column names reach this case;
      // each is a fixed name that passed FIELD_NAME.
      if (table && field && !EXPLICIT_WRITE_FIELDS.has(field)) {
        return (
          `Write denied by policy: field "${field}" on "${table}" holds ${closedColumnContent(field, table)}, ` +
          "so a writable wildcard never covers it. List it explicitly in " +
          `fieldPolicy.${table}.writable to allow this write.`
        );
      }
      return table && field
        ? `Write denied by policy: field "${field}" on "${table}" changes the record's ` +
            "class or domain, so a writable wildcard never covers it. List it explicitly " +
            `in fieldPolicy.${table}.writable to allow this write.`
        : "Write denied by policy: a field that a writable wildcard never covers must be listed explicitly in the writable set.";
    case "explicit_read_required":
      // Only closed column names reach this case.
      return table && field
        ? `Read denied by policy: field "${field}" on "${table}" holds ${closedColumnContent(field, table)}, ` +
            "so a readable wildcard never covers it. List it explicitly in " +
            `fieldPolicy.${table}.readable to allow this read.`
        : "Read denied by policy: a field a readable wildcard never covers must be listed explicitly in its table's readable set.";
    case "unsupported_field_path":
      // The key itself is not echoed: as a whole it did not pass FIELD_NAME.
      return (
        `Write denied by policy: write keys${table ? ` on "${table}"` : ""} must be plain field names. ` +
        "Dot-walked names (such as caller_id.email) and catalog variables (variables.*) " +
        "cannot be written through this tool. To change a dot-walked value, update the " +
        "referenced record itself."
      );
    default:
      return `Access denied by policy (${error.reason}).`;
  }
}

export function isFieldPolicyError(error: unknown): error is FieldPolicyError {
  try {
    return (
      (typeof error !== "object" ||
        error === null ||
        !nodeUtilTypes.isProxy(error)) &&
      error instanceof FieldPolicyError &&
      Object.isFrozen(error) &&
      ISSUED_FIELD_POLICY_ERRORS.has(error)
    );
  } catch {
    return false;
  }
}

/**
 * Snapshot untrusted tool arguments without evaluating accessors. Proxy
 * failures, symbols, exotic prototypes, hidden properties, and excessive key
 * sets are rejected before any argument value is traversed.
 */
export function snapshotPlainDataArguments(
  candidate: unknown
): Record<string, unknown> {
  return copyPlainDataArguments(candidate, false);
}

/** Copy already-snapshotted arguments and replace canonical values safely. */
export function withFieldPolicyArgumentValues(
  args: Readonly<Record<string, unknown>>,
  overrides: Readonly<Record<string, unknown>> = {}
): Record<string, unknown> {
  const output = copyPlainDataArguments(args, true);
  const canonicalOverrides = copyPlainDataArguments(overrides, false);
  const keys = argumentOwnKeys(canonicalOverrides, MAX_TOOL_ARGUMENT_OWN_KEYS);
  for (const key of keys) {
    const descriptor = ownDataDescriptor(canonicalOverrides, key);
    if (!descriptor) throw new FieldPolicyError("invalid_argument_shape");
    safeDefineArgument(output, key, descriptor.value);
  }
  return output;
}

/** Resolve a caller selection to a policy-approved field selection. */
export function resolveReadableFields(
  tableCandidate: unknown,
  input: ReadFieldSelectionInput = {}
): FieldSelection {
  const policy = requirePolicy(tableCandidate);
  const canonicalInput = snapshotPlainDataArguments(
    input as Readonly<Record<string, unknown>>
  );
  const responseFormat = normalizeResponseFormat(canonicalInput.responseFormat);
  const requested = canonicalInput.fields;
  const hidden = readHiddenFields(policy.table);
  const explicitDenied = explicitReadDeniedFields(policy.table);
  const queryDenied =
    canonicalInput.purpose === "query" ? rowValueRule(policy.table)?.queryDenied : undefined;

  if (requested === undefined) {
    return visibleSelection(
      policy.table,
      requireNonEmptySelection(
        responseFormat === "detailed" ? readableSelection(policy) : policy.defaults
      )
    );
  }
  if (typeof requested !== "string") {
    throw new FieldPolicyError("invalid_field_selection");
  }
  const trimmed = requested.trim();
  if (trimmed.toLowerCase() === "all") {
    return visibleSelection(policy.table, requireNonEmptySelection(readableSelection(policy)));
  }
  if (!trimmed) throw new FieldPolicyError("invalid_field_selection");

  const selected: string[] = [];
  const seen = new Set<string>();
  for (const candidate of trimmed.split(",")) {
    const field = normalizeFieldName(candidate);
    if (seen.has(field)) throw new FieldPolicyError("invalid_field_selection");
    // A record payload column the profile's own entry for the table does
    // not list. Checked first: unlike a hidden-typed field, configuration can
    // open it, so the refusal says how.
    if (explicitDenied.has(field)) {
      throw new FieldPolicyError("explicit_read_required", { table: policy.table, field });
    }
    // A hidden-typed field is refused exactly like a sensitive name, with the
    // same message, before the readable check, so the refusal says nothing
    // about the field's type or whether a configuration could grant it.
    if (isSensitiveFieldName(field) || hidden.has(field) || queryDenied?.has(field)) {
      throw new FieldPolicyError("sensitive_field", { table: policy.table });
    }
    if (!fieldSetAllows(policy.readable, policy.allowAnyReadable, field)) {
      throw new FieldPolicyError("unreadable_field", { table: policy.table, field });
    }
    seen.add(field);
    selected.push(field);
  }
  return boundSelection(policy.table, selected);
}


/** An attachment's owner is set by the upload alone; no write moves it to another record. */
const ATTACHMENT_OWNER_FIELDS: ReadonlySet<string> = new Set(["table_name", "table_sys_id"]);

/** Validate and clone one Table API write map using the separate write set. */
export function validateWritableFields(
  tableCandidate: unknown,
  payloadCandidate: unknown
): Readonly<Record<string, unknown>> {
  const policy = requirePolicy(tableCandidate);
  if (
    typeof payloadCandidate !== "object" ||
    payloadCandidate === null ||
    nodeUtilTypes.isProxy(payloadCandidate) ||
    Array.isArray(payloadCandidate)
  ) {
    throw new FieldPolicyError("invalid_write_payload");
  }
  assertPlainWriteObject(payloadCandidate);
  const entries = writeOwnDataEntries(payloadCandidate, MAX_FIELD_OBJECT_OWN_KEYS);
  if (entries.length === 0) throw new FieldPolicyError("invalid_write_payload");

  const output: Record<string, unknown> = {};
  const traversal: WriteTraversalState = {
    nodes: 0,
    seen: new WeakSet<object>(),
  };
  for (const [candidate, descriptor] of entries) {
    if (!("value" in descriptor)) {
      throw new FieldPolicyError("invalid_write_payload");
    }
    const field = normalizeWriteFieldName(candidate, policy.table);
    if (Object.hasOwn(output, field)) {
      throw new FieldPolicyError("invalid_write_payload");
    }
    if (isSensitiveFieldName(field) || typeHiddenFields(policy.table).has(field)) {
      throw new FieldPolicyError("sensitive_field", { table: policy.table });
    }
    if (policy.table === "sys_attachment" && ATTACHMENT_OWNER_FIELDS.has(field)) {
      throw new FieldPolicyError("sensitive_field", { table: policy.table });
    }
    // policy.writable holds only explicitly listed names; it is empty when
    // the writable set is a wildcard.
    if (EXPLICIT_WRITE_FIELDS.has(field) && !policy.writable.includes(field)) {
      throw new FieldPolicyError("explicit_field_required", { table: policy.table, field });
    }
    // A closed column is written only where the table's own entry lists it.
    if (closedColumns(policy.table).has(field) && !policy.ownWritable.includes(field)) {
      throw new FieldPolicyError("explicit_field_required", { table: policy.table, field });
    }
    if (!fieldSetAllows(policy.writable, policy.allowAnyWritable, field)) {
      throw new FieldPolicyError("non_writable_field", { table: policy.table, field });
    }
    safeDefine(
      output,
      field,
      cloneJsonSafeWriteValue(descriptor.value, traversal, 0)
    );
  }
  return Object.freeze(output);
}


/**
 * Attach a non-JSON marker after request-field validation. The symbol survives
 * internal object spreads but can never be serialized into ServiceNow data.
 */
export function prepareReadFieldArguments(
  args: Readonly<Record<string, unknown>>,
  table: string,
  options: {
    readonly exposeFieldsArgument: boolean;
    readonly allReadable?: boolean;
  }
): Record<string, unknown> {
  const canonicalArgs = withFieldPolicyArgumentValues(args);
  const canonicalOptions = snapshotPlainDataArguments(
    options as unknown as Readonly<Record<string, unknown>>
  );
  const readableFields = resolveReadableFields(table, {
    fields: canonicalOptions.allReadable ? "all" : canonicalArgs.fields,
    responseFormat: canonicalArgs.response_format,
  });
  const overrides: Record<string, unknown> = { table };
  if (canonicalOptions.exposeFieldsArgument) {
    safeDefineArgument(
      overrides,
      "fields",
      isAllFieldSelection(readableFields) ? "all" : readableFields.join(",")
    );
  }
  const prepared = withFieldPolicyArgumentValues(canonicalArgs, overrides);
  safeDefineArgument(
    prepared,
    PREPARED_FIELD_ACCESS,
    issuePreparedAccess(canonicalArgs, table, readableFields)
  );
  return prepared;
}

/** Add a validated fixed/derived projection without changing public arguments. */
export function prepareAdditionalReadFieldArguments(
  args: Readonly<Record<string, unknown>>,
  table: string,
  fields: unknown
): Record<string, unknown> {
  const canonicalArgs = withFieldPolicyArgumentValues(args);
  const readableFields = resolveReadableFields(table, { fields });
  const prepared = withFieldPolicyArgumentValues(canonicalArgs);
  safeDefineArgument(
    prepared,
    PREPARED_FIELD_ACCESS,
    issuePreparedAccess(canonicalArgs, table, readableFields)
  );
  return prepared;
}

/**
 * The projection a write returns for one table: the table's readable set, or
 * `sys_id` alone when an operator made the table write-only (`readable: []`).
 * A write is authorized by the writable set; an empty readable set narrows
 * what comes back, it does not turn the write into a denial.
 */
export function resolveWriteResponseFields(
  tableCandidate: unknown
): FieldSelection {
  const selection = readableSelection(requirePolicy(tableCandidate));
  return selection.length === 0 ? WRITE_ONLY_RESPONSE_FIELDS : selection;
}

/** Validate write keys and prepare the corresponding safe response projection. */
export function prepareWriteFieldArguments(
  args: Readonly<Record<string, unknown>>,
  table: string
): Record<string, unknown> {
  const canonicalArgs = withFieldPolicyArgumentValues(args);
  const fields = validateWritableFields(table, canonicalArgs.fields);
  const readableFields = resolveWriteResponseFields(table);
  const prepared = withFieldPolicyArgumentValues(canonicalArgs, { table, fields });
  safeDefineArgument(
    prepared,
    PREPARED_FIELD_ACCESS,
    issuePreparedAccess(canonicalArgs, table, readableFields)
  );
  return prepared;
}

/** Recover only a marker issued by this module for the same canonical table. */
export function preparedReadableFields(
  args: unknown,
  tableCandidate: unknown
): FieldSelection | undefined {
  try {
    if (
      typeof args !== "object" ||
      args === null ||
      nodeUtilTypes.isProxy(args)
    ) {
      return undefined;
    }
    const marker = safeOwnDataValue(args, PREPARED_FIELD_ACCESS);
    if (
      typeof marker !== "object" ||
      marker === null ||
      nodeUtilTypes.isProxy(marker) ||
      !ISSUED_PREPARED_FIELD_ACCESS.has(marker) ||
      !Object.isFrozen(marker)
    ) {
      return undefined;
    }
    const table = normalizeTableName(tableCandidate);
    const entries = safeOwnDataValue(marker, "entries");
    if (!Array.isArray(entries) || !Object.isFrozen(entries)) return undefined;
    const entry = entries.find(
      (candidate) =>
        typeof candidate === "object" &&
        candidate !== null &&
        Object.isFrozen(candidate) &&
        safeOwnDataValue(candidate, "table") === table
    );
    if (!entry) return undefined;
    const fields = safeOwnDataValue(entry, "readableFields");
    const policy = requirePolicy(table);
    if (!Array.isArray(fields) || !Object.isFrozen(fields)) return undefined;
    if (isAllFieldSelection(fields)) {
      // The entry's own wildcard, which carries its table's hidden fields.
      return policy.allowAnyReadable ? (fields as readonly string[]) : undefined;
    }
    if (
      fields.some(
        (field) =>
          typeof field !== "string" ||
          !fieldSetAllows(policy.readable, policy.allowAnyReadable, field)
      )
    ) {
      return undefined;
    }
    return fields as readonly string[];
  } catch {
    return undefined;
  }
}

/** Keep approved top-level record fields and scrub sensitive nested keys. */
export function filterReadableRecord(
  candidate: unknown,
  readableFields: FieldSelection
): unknown {
  if (nodeUtilTypes.isProxy(readableFields)) return null;
  const context = selectionContext(readableFields);
  const state = responseTraversalState();
  const filtered = isAllFieldSelection(readableFields)
    ? sanitizeNestedValue(candidate, state, 0)
    : filterRecordNode(candidate, new Set(readableFields.map(normalizeFieldName)), state, 0);
  return context === undefined ? filtered : applyHiddenRules(filtered, context);
}

/** Remove metadata entries for fields the caller is not permitted to discover. */
export function filterSchemaEntries(
  candidate: unknown,
  readableFields: FieldSelection
): Array<Record<string, unknown>> {
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    nodeUtilTypes.isProxy(candidate) ||
    !Array.isArray(candidate)
  ) {
    return [];
  }
  if (nodeUtilTypes.isProxy(readableFields)) return [];
  const allReadable = isAllFieldSelection(readableFields);
  const approved = allReadable ? undefined : new Set(readableFields.map(normalizeFieldName));
  const output: Array<Record<string, unknown>> = [];
  const state = responseTraversalState();
  const view = responseArrayView(candidate);
  if (!view) return output;
  for (let index = 0; index < view.length; index += 1) {
    const key = String(index);
    if (!view.presentKeys.has(key)) continue;
    const entryDescriptor = ownDataDescriptor(candidate, key);
    const entry = entryDescriptor?.value;
    if (
      typeof entry !== "object" ||
      entry === null ||
      nodeUtilTypes.isProxy(entry) ||
      Array.isArray(entry)
    ) {
      continue;
    }
    const keys = responseOwnKeys(entry, MAX_FIELD_OBJECT_OWN_KEYS);
    if (!keys?.includes("element")) continue;
    const rawField = safeOwnDataValue(entry, "element");
    let field: string;
    try {
      field = normalizeFieldName(rawField);
    } catch {
      continue;
    }
    // A wildcard readable set leaves `approved` undefined; the sensitive-name
    // check is then the only thing keeping user_password and its siblings out
    // of schema metadata.
    if ((approved && !approved.has(field)) || isSensitiveFieldName(field)) continue;
    const sanitized = sanitizeNestedValue(entry, state, 1);
    if (
      typeof sanitized !== "object" ||
      sanitized === null ||
      Array.isArray(sanitized)
    ) {
      continue;
    }
    output.push(sanitized as Record<string, unknown>);
  }
  return output;
}

/** Filter the documented Stats API envelope and approved aggregate fields. */
export function filterAggregateResult(
  candidate: unknown,
  readableFields: FieldSelection
): unknown {
  if (nodeUtilTypes.isProxy(readableFields)) return null;
  const hidden = selectionContext(readableFields)?.hidden ?? EMPTY_FIELDS;
  const state = responseTraversalState();
  if (isAllFieldSelection(readableFields)) {
    const sanitized = sanitizeNestedValue(candidate, state, 0);
    return hidden.size === 0 ? sanitized : withoutAggregateFields(sanitized, hidden, 0);
  }
  const approved = new Set(
    readableFields.map(normalizeFieldName).filter((field) => !hidden.has(field))
  );
  return filterAggregateNode(candidate, approved, state, 0);
}



export function runWithFieldPolicyConfiguration<T>(
  configuration: FieldPolicyConfigurationInput | undefined,
  callback: () => T
): T {
  return FIELD_POLICY_CONFIGURATION_SCOPE.run(configuration ?? NO_FIELD_POLICY_CONFIGURATION, callback);
}

const NO_FIELD_POLICY_CONFIGURATION: FieldPolicyConfigurationInput = Object.freeze({});

/**
 * The field-policy configuration in force, as an identity: two preparations
 * that see the same object were checked against the same policy. Undefined
 * outside a configuration scope.
 */
export function currentFieldPolicyConfiguration(): object | undefined {
  return FIELD_POLICY_CONFIGURATION_SCOPE.getStore();
}

/** True when a field selection means ServiceNow should return all fields. */
export function isAllFieldSelection(selection: readonly string[]): boolean {
  return selection.length === 1 && selection[0] === FIELD_POLICY_WILDCARD;
}

/** Convert a policy selection into a Table API sysparm_fields value. */
export function fieldSelectionToSysparmFields(
  selection: readonly string[]
): string | undefined {
  return isAllFieldSelection(selection) ? undefined : selection.join(",");
}

/**
 * Identifier columns of a login session: a name that ends in `session` or
 * `jsessionid`, or in `session_id`, `sessionid` or `session_key`, whole or
 * after an underscore (so a view's prefixed column matches too). It does not
 * match other session columns such as `session_type` or `session_timeout`.
 */
const SESSION_IDENTIFIER_NAME = /(?:^|_)(?:session|jsessionid)$|(?:^|_)session_?(?:id|key)$/u;

/** Sensitive names are denied even if accidentally added to a table policy. */
export function isSensitiveFieldName(candidate: unknown): boolean {
  if (typeof candidate !== "string") return true;
  const normalized = candidate.trim().toLowerCase();
  if (!FIELD_NAME.test(normalized)) return true;
  return (
    /(?:^|_)(?:password|passwd|credential|credentials|secret|token|api_key|private_key|encryption_key|ssn)(?:_|$)/u.test(
      normalized
    ) ||
    normalized === "social_security_number" ||
    SESSION_IDENTIFIER_NAME.test(normalized)
  );
}

const EMPTY_FIELDS: ReadonlySet<string> = Object.freeze(new Set<string>()) as ReadonlySet<string>;

/**
 * Type hiding. The dispatcher resolves each table's hidden-typed fields
 * (`hidden-values.ts`) before a call's plan is prepared and runs the plan and
 * the handler inside that scope. Every check above then treats a hidden-typed
 * field like a sensitive name: refused when named (with the same message),
 * dropped from a wildcard or configured projection, never written, and never
 * used to filter, order or group. Outside a dispatched call there is no scope
 * and only names are checked.
 */
function typeHiddenFields(table: string): ReadonlySet<string> {
  const scope = currentHiddenFieldScope();
  if (scope === undefined) return EMPTY_FIELDS;
  const hidden = scope.tables.get(table);
  if (hidden !== undefined) return hidden;
  if (scope.unresolved === "names_only") return EMPTY_FIELDS;
  // A table outside the call's resolved plan has unknown types: refuse.
  throw new FieldPolicyError("field_types_unavailable", { table });
}

/** The hidden-typed fields of `table` in the running call; empty outside one. */
export function typeHiddenFieldNames(tableCandidate: unknown): ReadonlySet<string> {
  return typeHiddenFields(normalizeTableName(tableCandidate));
}

/** Per policy map, the closed columns of each table it names that its entry partly opens. */
const EXPLICIT_READ_DENIED = new WeakMap<
  TableFieldPolicyMap,
  Map<string, { readonly columns: ReadonlySet<string>; readonly denied: ReadonlySet<string> }>
>();

/**
 * The closed columns of `table` (see {@link closedColumns}) that the current
 * policy does not open: every one, unless the profile's own entry for the
 * table lists it in `readable`. With nothing listed the answer is the table's
 * column set itself, so nothing is stored; a partial opening is cached per
 * policy map and table, and only tables the configuration names can reach
 * that cache.
 */
function explicitReadDeniedFields(table: string): ReadonlySet<string> {
  const columns = closedColumns(table);
  let policies: TableFieldPolicyMap;
  try {
    policies = currentTableFieldPolicies();
  } catch {
    return columns;
  }
  // A table with no entry of its own resolves through "*", which lists none.
  const listed = policies.get(table)?.ownReadable ?? NO_FIELDS;
  if (listed.length === 0 || !listed.some((field) => columns.has(field))) return columns;
  let byTable = EXPLICIT_READ_DENIED.get(policies);
  if (!byTable) EXPLICIT_READ_DENIED.set(policies, (byTable = new Map()));
  const cached = byTable.get(table);
  if (cached !== undefined && cached.columns === columns) return cached.denied;
  const denied = Object.freeze(
    new Set([...columns].filter((field) => !listed.includes(field)))
  ) as ReadonlySet<string>;
  byTable.set(table, { columns, denied });
  return denied;
}

const READ_HIDDEN_UNIONS = new WeakMap<
  ReadonlySet<string>,
  WeakMap<ReadonlySet<string>, ReadonlySet<string>>
>();

/**
 * Every field a read of `table` treats as hidden: its hidden-typed fields and
 * the record payload columns its policy leaves closed. Writes check types
 * here and record payload columns in validateWritableFields.
 */
function readHiddenFields(table: string): ReadonlySet<string> {
  const typed = typeHiddenFields(table);
  const explicit = explicitReadDeniedFields(table);
  if (explicit.size === 0) return typed;
  if (typed.size === 0) return explicit;
  let byExplicit = READ_HIDDEN_UNIONS.get(typed);
  if (!byExplicit) READ_HIDDEN_UNIONS.set(typed, (byExplicit = new WeakMap()));
  let union = byExplicit.get(explicit);
  if (!union) {
    union = Object.freeze(new Set([...typed, ...explicit])) as ReadonlySet<string>;
    byExplicit.set(explicit, union);
  }
  return union;
}

/**
 * Fields of `table` that may never filter, order, group or aggregate a read:
 * its hidden-typed fields, the record payload columns its policy leaves closed,
 * and its row rule's value field. The sensitive-name check applies on top,
 * wherever a caller checks names.
 */
export function queryDeniedFields(tableCandidate: unknown): ReadonlySet<string> {
  const table = normalizeTableName(tableCandidate);
  const hidden = readHiddenFields(table);
  const rule = rowValueRule(table);
  return rule === undefined ? hidden : new Set([...hidden, ...rule.queryDenied]);
}

/** {@link queryDeniedFields} for the table a selection was resolved on. */
export function queryDeniedForSelection(selection: unknown): ReadonlySet<string> {
  const context = selectionContext(selection);
  if (context === undefined) return EMPTY_FIELDS;
  return context.rule === undefined
    ? context.hidden
    : new Set([...context.hidden, ...context.rule.queryDenied]);
}

/**
 * Bind a projection the caller built itself (the bounded all-fields list) to
 * its table, without its hidden-typed fields, so the response filter applies
 * the table's rules to it.
 */
export function readableSelectionForTable(
  tableCandidate: unknown,
  fields: readonly string[],
  /** A selection this one extends; fields it added to fetch a type stay removed. */
  extending?: FieldSelection
): FieldSelection {
  const table = normalizeTableName(tableCandidate);
  const inherited =
    extending === undefined ? undefined : SELECTION_CONTEXTS.get(extending)?.companions;
  return preparedSelection(table, fields, readHiddenFields(table), inherited);
}

interface SelectionContext {
  readonly hidden: ReadonlySet<string>;
  readonly rule?: RowValueRule;
  /** Fields added to fetch a row rule's type; removed from the output again. */
  readonly companions: ReadonlySet<string>;
}

const SELECTION_CONTEXTS = new WeakMap<object, SelectionContext>();

/** A frozen selection that remembers its table's hidden fields and row rule. */
function boundSelection(
  table: string,
  fields: readonly string[],
  hidden: ReadonlySet<string> = readHiddenFields(table),
  companions: ReadonlySet<string> = EMPTY_FIELDS
): FieldSelection {
  const selection = Object.freeze([...fields]);
  const rule = rowValueRule(table);
  SELECTION_CONTEXTS.set(
    selection,
    Object.freeze({ hidden, ...(rule === undefined ? {} : { rule }), companions })
  );
  return selection;
}

/**
 * Bound copies of policy-chosen projections, per source list, table and
 * hidden set, so repeated resolutions in one scope return the same frozen
 * object (as they did before selections were bound).
 */
const VISIBLE_SELECTIONS = new WeakMap<
  readonly string[],
  Map<string, WeakMap<ReadonlySet<string>, FieldSelection>>
>();

/** A policy-chosen projection (defaults, or "all") without hidden-typed fields. */
function visibleSelection(table: string, selection: FieldSelection): FieldSelection {
  const hidden = readHiddenFields(table);
  let byTable = VISIBLE_SELECTIONS.get(selection);
  if (!byTable) VISIBLE_SELECTIONS.set(selection, (byTable = new Map()));
  let byHidden = byTable.get(table);
  if (!byHidden) byTable.set(table, (byHidden = new WeakMap()));
  const cached = byHidden.get(hidden);
  if (cached) return cached;
  const bound = isAllFieldSelection(selection)
    ? boundSelection(table, ALL_FIELDS_SELECTION, hidden)
    : boundSelection(
        table,
        requireNonEmptySelection(selection.filter((field) => !hidden.has(field))),
        hidden
      );
  byHidden.set(hidden, bound);
  return bound;
}

/**
 * The projection a prepared marker carries: hidden-typed fields removed, and
 * a row rule's type field added when its value field is selected, so each
 * row's type comes back to decide the value (the type is dropped from the
 * output again).
 */
function preparedSelection(
  table: string,
  readableFields: readonly string[],
  hidden: ReadonlySet<string>,
  inheritedCompanions: ReadonlySet<string> = EMPTY_FIELDS
): FieldSelection {
  if (isAllFieldSelection(readableFields)) {
    return boundSelection(table, ALL_FIELDS_SELECTION, hidden);
  }
  let fields = readableFields.filter((field) => !hidden.has(field));
  if (fields.length === 0) fields = [...WRITE_ONLY_RESPONSE_FIELDS];
  const rule = rowValueRule(table);
  if (
    rule !== undefined &&
    fields.includes(rule.valueField) &&
    !fields.includes(rule.typeField) &&
    !hidden.has(rule.typeField) &&
    typeFieldReadable(table, rule.typeField)
  ) {
    return boundSelection(
      table,
      [...fields, rule.typeField],
      hidden,
      new Set([...inheritedCompanions, rule.typeField])
    );
  }
  return boundSelection(table, fields, hidden, inheritedCompanions);
}

function typeFieldReadable(table: string, field: string): boolean {
  try {
    const policy = requirePolicy(table);
    return (
      !isSensitiveFieldName(field) &&
      fieldSetAllows(policy.readable, policy.allowAnyReadable, field)
    );
  } catch {
    return false;
  }
}

/**
 * The rules for a selection: its own table's when it was resolved here, else,
 * inside a dispatched call, the union over the call's tables (a projection
 * built elsewhere is held to what any table of the call hides).
 */
function selectionContext(selection: unknown): SelectionContext | undefined {
  if (typeof selection === "object" && selection !== null) {
    const bound = SELECTION_CONTEXTS.get(selection);
    if (bound !== undefined) return bound;
  }
  const scope = currentHiddenFieldScope();
  if (scope === undefined) return undefined;
  const hidden = new Set<string>();
  let rule: RowValueRule | undefined;
  for (const [table, fields] of scope.tables) {
    for (const field of fields) hidden.add(field);
    for (const field of explicitReadDeniedFields(table)) hidden.add(field);
    rule ??= rowValueRule(table);
  }
  return { hidden, ...(rule === undefined ? {} : { rule }), companions: EMPTY_FIELDS };
}

/** Drop hidden-typed fields, apply the row rule, drop companions: per record. */
function applyHiddenRules(filtered: unknown, context: SelectionContext): unknown {
  if (context.hidden.size === 0 && context.rule === undefined && context.companions.size === 0) {
    return filtered;
  }
  return Array.isArray(filtered)
    ? filtered.map((record) => hideInRecord(record, context))
    : hideInRecord(filtered, context);
}

function hideInRecord(record: unknown, context: SelectionContext): unknown {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return record;
  // A row with nothing to hide and no row rule is returned as it is: the
  // response filter has already copied it, and most rows hold no hidden name.
  if (
    context.rule === undefined &&
    context.companions.size === 0 &&
    !Object.keys(record).some((key) => context.hidden.has(key.trim().toLowerCase()))
  ) {
    return record;
  }
  const output = withoutFields(record as Record<string, unknown>, context.hidden);
  const rule = context.rule;
  if (rule !== undefined && Object.hasOwn(output, rule.valueField) && rowValueHidden(rule, output)) {
    Reflect.deleteProperty(output, rule.valueField);
  }
  for (const companion of context.companions) Reflect.deleteProperty(output, companion);
  return output;
}

/** Remove hidden fields from already-sanitized aggregate data, at any depth. */
function withoutAggregateFields(
  candidate: unknown,
  hidden: ReadonlySet<string>,
  depth: number
): unknown {
  if (typeof candidate !== "object" || candidate === null || depth > MAX_FIELD_VALUE_DEPTH) {
    return candidate;
  }
  if (Array.isArray(candidate)) {
    return candidate
      .filter((entry) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return true;
        const field = (entry as Record<string, unknown>).field;
        return typeof field !== "string" || !hidden.has(field.trim().toLowerCase());
      })
      .map((entry) => withoutAggregateFields(entry, hidden, depth + 1));
  }
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(withoutFields(candidate as Record<string, unknown>, hidden))) {
    safeDefine(output, key, withoutAggregateFields(value, hidden, depth + 1));
  }
  return output;
}

/**
 * Read-only view of the field sets the policy enforces for one table in the
 * current field-policy scope. `"*"` means any field not blocked by name: the
 * sensitive-name blocklist applies on top of every set, and a writable `"*"`
 * never covers the EXPLICIT_WRITE_FIELDS. `explicitWritable` is the part of
 * those a profile has listed by name. It is derived from the same resolved
 * policy the request path reads and changes nothing in it.
 */
export interface FieldPolicySummary {
  readonly readable: readonly string[] | "*";
  readonly writable: readonly string[] | "*";
  readonly explicitWritable: readonly string[];
}

/** Names the writable wildcard never covers; a profile must list each one. */
export const EXPLICIT_WRITE_FIELD_NAMES: readonly string[] = Object.freeze([
  ...EXPLICIT_WRITE_FIELDS,
]);

export function describeFieldPolicy(tableCandidate: unknown): FieldPolicySummary {
  const policy = requirePolicy(tableCandidate);
  return Object.freeze({
    readable: policy.allowAnyReadable ? "*" : Object.freeze([...policy.readable]),
    writable: policy.allowAnyWritable ? "*" : Object.freeze([...policy.writable]),
    explicitWritable: Object.freeze(
      EXPLICIT_WRITE_FIELD_NAMES.filter((field) => policy.writable.includes(field))
    ),
  });
}

function requirePolicy(tableCandidate: unknown): TableFieldPolicy {
  const table = normalizeTableName(tableCandidate);
  const policies = currentTableFieldPolicies();
  const policy = policies.get(table);
  if (policy) return policy;
  const fallback = policies.get(FIELD_POLICY_WILDCARD);
  if (!fallback) throw new FieldPolicyError("unsupported_table", { table });
  return Object.freeze({ ...fallback, table });
}

function fieldSetAllows(
  fields: readonly string[],
  allowAny: boolean,
  field: string
): boolean {
  return allowAny || fields.includes(field);
}

type TableFieldPolicyMap = ReadonlyMap<string, TableFieldPolicy>;

/**
 * Policy maps for configurations that validateFieldPolicyConfiguration
 * accepted, keyed by the identity of their three parts (fieldPolicy,
 * readableTableFields, writableTableFields; ABSENT_CONFIGURATION_PART for an
 * unstated one). Only deep-frozen parts are recorded, so an entry can never
 * describe content that changed after validation. The keys are the profile
 * snapshots ProfileManager hands out, so entries go when the snapshots go.
 */
const VALIDATED_POLICY_MAPS = new WeakMap<
  object,
  WeakMap<object, WeakMap<object, TableFieldPolicyMap>>
>();
const ABSENT_CONFIGURATION_PART: object = Object.freeze({});
/** Deeper than any valid field policy: fieldPolicy.table.kind[entry]. */
const MAX_CACHED_CONFIGURATION_DEPTH = 8;

function currentTableFieldPolicies(): TableFieldPolicyMap {
  // Only the profile scope configures field policy. SN_FIELD_POLICY_DEFINITIONS
  // reaches this point solely as the SN_PROFILE_NAME environment profile's
  // own keys (profile-manager.ts), never as a process-wide fallback.
  const scoped = FIELD_POLICY_CONFIGURATION_SCOPE.getStore();
  if (
    !scoped ||
    (scoped.fieldPolicy === undefined &&
      scoped.readableTableFields === undefined &&
      scoped.writableTableFields === undefined)
  ) {
    return BUILT_IN_TABLE_FIELD_POLICIES;
  }
  // A configuration that passed profile load was built once, there.
  const validated = validatedPolicyMap(scoped);
  if (validated) return validated;
  // Anything else takes the full fail-closed path on every call.
  const configured = normalizeConfiguredFieldPolicy(scoped);
  if (!configured) return BUILT_IN_TABLE_FIELD_POLICIES;
  // Configuration narrows the base; it is the only thing that denies a field.
  return buildFieldPolicyMap(
    mergeFieldPolicyDefinitions(FIELD_POLICY_BASE, configured.definitions)
  );
}

function configurationParts(
  input: FieldPolicyConfigurationInput
): readonly [object, object, object] | undefined {
  const parts = [input.fieldPolicy, input.readableTableFields, input.writableTableFields].map(
    (part) => (part === undefined ? ABSENT_CONFIGURATION_PART : part)
  );
  return parts.every((part) => typeof part === "object" && part !== null)
    ? (parts as [object, object, object])
    : undefined;
}

function validatedPolicyMap(
  input: FieldPolicyConfigurationInput
): TableFieldPolicyMap | undefined {
  const parts = configurationParts(input);
  if (!parts) return undefined;
  return VALIDATED_POLICY_MAPS.get(parts[0])?.get(parts[1])?.get(parts[2]);
}

/** Record a validated map, but only for parts that can no longer change. */
function rememberValidatedPolicyMap(
  input: FieldPolicyConfigurationInput,
  map: TableFieldPolicyMap
): void {
  const parts = configurationParts(input);
  if (!parts || !parts.every((part) => isDeepFrozen(part, 0))) return;
  let second = VALIDATED_POLICY_MAPS.get(parts[0]);
  if (!second) {
    second = new WeakMap();
    VALIDATED_POLICY_MAPS.set(parts[0], second);
  }
  let third = second.get(parts[1]);
  if (!third) {
    third = new WeakMap();
    second.set(parts[1], third);
  }
  third.set(parts[2], map);
}

function isDeepFrozen(candidate: unknown, depth: number): boolean {
  if (typeof candidate !== "object" || candidate === null) return true;
  if (
    depth > MAX_CACHED_CONFIGURATION_DEPTH ||
    nodeUtilTypes.isProxy(candidate) ||
    !Object.isFrozen(candidate)
  ) {
    return false;
  }
  return Object.values(candidate).every((value) => isDeepFrozen(value, depth + 1));
}

function mergeFieldPolicyDefinitions(
  base: Readonly<Record<string, TableFieldPolicyDefinition>>,
  configured: Readonly<Record<string, MutableTableFieldPolicyDefinition>>
): Record<string, TableFieldPolicyDefinition> {
  const merged: Record<string, TableFieldPolicyDefinition> = { ...base };
  // A profile's "*" entry also covers every built-in table that is not a
  // system table (the ITSM, named-only and platform tables) when the profile
  // does not name it, so each is merged even without an entry of its own.
  const profileWildcard = Object.hasOwn(configured, FIELD_POLICY_WILDCARD)
    ? configured[FIELD_POLICY_WILDCARD]
    : undefined;
  const tables = new Set(Object.keys(configured));
  if (profileWildcard !== undefined) {
    for (const table of PROFILE_OWNED_BUILT_INS) tables.add(table);
  }
  for (const table of tables) {
    const definition: MutableTableFieldPolicyDefinition = Object.hasOwn(configured, table)
      ? configured[table]!
      : {};
    const existing = merged[table];
    // Every table but the system tables (ITSM, named-only, platform and custom alike) resolves each
    // set from its own entry, then the profile's "*" entry, then the base. A
    // named custom table therefore cannot escape a narrowing "*" by stating
    // only the other key. System tables never take the "*" entry.
    const fallback =
      table === FIELD_POLICY_WILDCARD || SYSTEM_TABLES.has(table)
        ? undefined
        : profileWildcard;
    const readable = definition.readable ?? fallback?.readable;
    merged[table] = {
      defaults:
        definition.defaults ??
        (existing === undefined && definition.readable === undefined
          ? // A named custom table that leaves readable to the "*" entry
            // projects what an unnamed table does: the "*" entry's defaults,
            // else sys_id, clamped. Inheriting the whole "*" readable list
            // made a concise read ask for every readable column.
            clampedDefaults(fallback?.defaults ?? GENERIC_DEFAULT_FIELDS, readable)
          : // Built-in defaults are clamped to the effective readable set, so
            // a narrowed "*" never leaves a default the table may not read.
            // sys_id leads every built-in list and stays whenever readable.
            inheritedDefaults(existing?.defaults, readable)),
      // An entry that states only `defaults` reads exactly those fields.
      readable: readable ?? existing?.readable ?? definition.defaults,
      // Omission no longer denies. An operator who states nothing about
      // writes has not asked for a restriction, and tableAccess already
      // decided whether this table is reachable at all.
      writable: definition.writable ?? fallback?.writable ?? existing?.writable,
      // Only the table's own entry can list a record payload column; the "*"
      // entry and the base never do.
      ...(definition.readable === undefined ? {} : { ownReadable: definition.readable }),
      ...(definition.writable === undefined ? {} : { ownWritable: definition.writable }),
    };
  }
  return merged;
}

/**
 * Clamp a default projection to a readable set, the way the "*" entry's own
 * defaults are clamped for an unnamed table: keep the defaults the set
 * allows, and fall back to the set itself only when none survive.
 */
function clampedDefaults(
  defaults: FieldPolicySet,
  readable: FieldPolicySet | undefined
): FieldPolicySet {
  if (readable === undefined || readable === FIELD_POLICY_WILDCARD) return defaults;
  if (defaults === FIELD_POLICY_WILDCARD) return readable;
  const allowed = new Set(readable);
  const permitted = defaults.filter((field) => allowed.has(field));
  return permitted.length > 0 ? permitted : readable;
}

/**
 * Carry inherited defaults across a configured `readable` replacement.
 *
 * Inheriting them wholesale lets a narrowing override keep defaults the new
 * readable set no longer permits, which the consistency check in
 * buildFieldPolicyMap then rejects on every request.
 */
function inheritedDefaults(
  existingDefaults: FieldPolicySet | undefined,
  configuredReadable: FieldPolicySet | undefined
): FieldPolicySet | undefined {
  if (configuredReadable === undefined) return existingDefaults;
  if (configuredReadable === FIELD_POLICY_WILDCARD) {
    // Widening what may be read says nothing about what to return by default.
    // Keep the inherited projection; where there is none, fall through to the
    // bounded generic default rather than manufacturing a wildcard.
    return existingDefaults === FIELD_POLICY_WILDCARD ? undefined : existingDefaults;
  }
  if (existingDefaults === undefined || existingDefaults === FIELD_POLICY_WILDCARD) {
    return configuredReadable;
  }
  const permitted = existingDefaults.filter((field) =>
    configuredReadable.includes(field)
  );
  return permitted.length > 0 ? permitted : configuredReadable;
}

/**
 * @param root Configuration key the definitions came from. Given only while a
 * configuration is validated at load, so a contradiction names its table.
 */
function buildFieldPolicyMap(
  definitions: Readonly<Record<string, TableFieldPolicyDefinition>>,
  root?: string
): ReadonlyMap<string, TableFieldPolicy> {
  return new Map<string, TableFieldPolicy>(
    Object.entries(definitions).map(([tableCandidate, definition]) => {
      const table = normalizePolicyTableName(tableCandidate);
      // An unstated set is open. Only an explicit operator list narrows.
      const readable = normalizePolicyFieldSet(
        definition.readable ?? FIELD_POLICY_WILDCARD
      );
      const writable = normalizePolicyFieldSet(
        definition.writable ?? FIELD_POLICY_WILDCARD
      );
      const defaultsCandidate = normalizePolicyFieldSet(
        definition.defaults ??
          (readable === FIELD_POLICY_WILDCARD ? GENERIC_DEFAULT_FIELDS : readable)
      );
      const defaults = defaultsCandidate === FIELD_POLICY_WILDCARD ? ALL_FIELDS_SELECTION : defaultsCandidate;
      const readableFields = readable === FIELD_POLICY_WILDCARD ? [] : readable;
      const writableFields = writable === FIELD_POLICY_WILDCARD ? [] : writable;
      if (isAllFieldSelection(defaults)) {
        // "Return every column by default" contradicts a narrowed readable
        // set: a concise read would ask ServiceNow for every field.
        if (readable !== FIELD_POLICY_WILDCARD) {
          rejectConfiguration(
            root === undefined ? undefined : { key: `${root}.${table}.defaults` },
            `is "*" (every field), which ${root}.${table}.readable does not allow. ` +
              'List the default fields, or make readable "*".'
          );
        }
      } else {
        for (const field of defaults) {
          if (!fieldSetAllows(readableFields, readable === FIELD_POLICY_WILDCARD, field)) {
            // Branded so a contradictory operator policy is classified as a
            // policy denial instead of escaping the request path as a raw
            // TypeError.
            rejectConfiguration(
              root === undefined ? undefined : { key: `${root}.${table}.defaults` },
              `lists "${field}", which ${root}.${table}.readable does not allow.`
            );
          }
        }
      }
      return [
        table,
        Object.freeze({
          table,
          defaults,
          readable: readableFields,
          writable: writableFields,
          allowAnyReadable: readable === FIELD_POLICY_WILDCARD,
          allowAnyWritable: writable === FIELD_POLICY_WILDCARD,
          ownReadable: ownListedFields(table, definition.ownReadable, definition.readable, readable),
          ownWritable: ownListedFields(table, definition.ownWritable, definition.writable, writable),
        }),
      ];
    })
  );
}

/**
 * The field names an own-entry list states. The merge passes the own list
 * through as the resolved list, so its normalized form is reused rather than
 * normalized twice. A wildcard own list names nothing, and neither does the
 * "*" entry, which no table's closed columns resolve through.
 */
function ownListedFields(
  table: string,
  own: FieldPolicySet | undefined,
  resolvedSource: FieldPolicySet | undefined,
  resolved: readonly string[] | "*"
): readonly string[] {
  if (own === undefined || table === FIELD_POLICY_WILDCARD) return NO_FIELDS;
  const normalized = own === resolvedSource ? resolved : normalizePolicyFieldSet(own);
  return normalized === FIELD_POLICY_WILDCARD || normalized.length === 0 ? NO_FIELDS : normalized;
}

/**
 * A malformed field-policy configuration, raised when a profile is loaded.
 *
 * The message names the key path to fix, and with it the table. It never
 * repeats a configured value that failed validation; a table or field name
 * appears only once it has passed FIELD_NAME.
 */
export class FieldPolicyConfigurationError extends Error {
  public override readonly name = "FieldPolicyConfigurationError";
}

/** Labels for the three configuration keys, as the operator wrote them. */
interface ConfigurationLabels {
  readonly fieldPolicy: string;
  readonly readableTableFields: string;
  readonly writableTableFields: string;
}

const PROFILE_CONFIGURATION_LABELS: ConfigurationLabels = Object.freeze({
  fieldPolicy: "fieldPolicy",
  readableTableFields: "readableTableFields",
  writableTableFields: "writableTableFields",
});

/**
 * Reject a malformed profile field policy at load instead of on every request.
 *
 * The request path normalizes the same configuration on each call and fails
 * closed, so a malformed entry used to deny every call on the profile, reads
 * included, with an opaque reason. This runs the same normalizers with a key
 * path attached and throws FieldPolicyConfigurationError naming the table and
 * key. A configuration that passes cannot fail normalization on a request.
 *
 * Beyond malformed names and shapes, it rejects what used to load and then
 * silently fail open: `fieldPolicy` stated beside a table list (the request
 * path applied only the lists), unknown keys in a table or list entry (a
 * `writeable` typo narrowed nothing), table keys that differ only in case,
 * and a table repeated within one list (the last entry won).
 *
 * The map built here is kept for the request path when every part is deep
 * frozen, as ProfileManager's snapshots are: requests on a loaded profile
 * then reuse it instead of rebuilding it on each lookup.
 */
export function validateFieldPolicyConfiguration(
  input: FieldPolicyConfigurationInput
): void {
  const map = validateConfiguration(input, PROFILE_CONFIGURATION_LABELS);
  if (map !== undefined) rememberValidatedPolicyMap(input, map);
}

/**
 * Map SN_FIELD_POLICY_DEFINITIONS onto the field-policy keys of the
 * SN_PROFILE_NAME environment profile. The caller passes the environment:
 * this module never reads process.env, so the variable cannot reach a
 * file-backed profile.
 *
 * The value is either a table map (`{"incident":{...}}`) or an object holding
 * the profile keys themselves (`fieldPolicy`, `readableTableFields`,
 * `writableTableFields`); both keep their previous meaning. A value that
 * mixes the two is rejected: the table keys used to be dropped silently.
 */
export function fieldPolicyInputFromEnvironment(
  environment: FieldPolicyEnvironment
): FieldPolicyConfigurationInput {
  const text = environment.SN_FIELD_POLICY_DEFINITIONS;
  if (text === undefined || text.trim() === "") return Object.freeze({});
  if (text.length > MAX_FIELD_POLICY_DEFINITIONS_TEXT_LENGTH) {
    throw new FieldPolicyConfigurationError(
      `${FIELD_POLICY_DEFINITIONS_ENV} exceeds ${MAX_FIELD_POLICY_DEFINITIONS_TEXT_LENGTH} characters.`
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new FieldPolicyConfigurationError(
      `${FIELD_POLICY_DEFINITIONS_ENV} is not valid JSON.`
    );
  }
  if (!isPlainRecordCandidate(parsed)) {
    throw new FieldPolicyConfigurationError(
      `${FIELD_POLICY_DEFINITIONS_ENV} must be a JSON object.`
    );
  }
  const record = definedOwnProperties(parsed as Record<string, unknown>);
  const stated = FIELD_POLICY_CONFIGURATION_KEYS.filter((key) =>
    Object.hasOwn(record, key)
  );
  if (stated.length > 0 && Object.keys(record).length > stated.length) {
    // The other keys are table names; they are not repeated here.
    throw new FieldPolicyConfigurationError(
      `${FIELD_POLICY_DEFINITIONS_ENV} mixes table keys with the profile keys ` +
        `${stated.join(", ")}. Use either a table map or the profile keys ` +
        `(${FIELD_POLICY_CONFIGURATION_KEYS.join(", ")}), not both.`
    );
  }
  const input: FieldPolicyConfigurationInput =
    stated.length > 0
      ? Object.freeze(Object.fromEntries(stated.map((key) => [key, record[key]])))
      : Object.freeze({ fieldPolicy: record });
  validateConfiguration(
    input,
    stated.length > 0
      ? {
          fieldPolicy: `${FIELD_POLICY_DEFINITIONS_ENV}.fieldPolicy`,
          readableTableFields: `${FIELD_POLICY_DEFINITIONS_ENV}.readableTableFields`,
          writableTableFields: `${FIELD_POLICY_DEFINITIONS_ENV}.writableTableFields`,
        }
      : {
          ...PROFILE_CONFIGURATION_LABELS,
          fieldPolicy: FIELD_POLICY_DEFINITIONS_ENV,
        }
  );
  return input;
}

/**
 * @returns The policy map the request path would build for this input, or
 * undefined when the input states no field policy at all (the request path
 * then uses the built-in map).
 */
function validateConfiguration(
  input: unknown,
  labels: ConfigurationLabels
): TableFieldPolicyMap | undefined {
  if (!isPlainRecordCandidate(input)) {
    throw new FieldPolicyConfigurationError(
      "Field policy configuration must be an object."
    );
  }
  const record = definedOwnProperties(input as Record<string, unknown>);
  if (!FIELD_POLICY_CONFIGURATION_KEYS.some((key) => Object.hasOwn(record, key))) {
    return undefined;
  }
  const statedLists = TABLE_FIELD_LIST_KEYS.filter((key) => Object.hasOwn(record, key));
  if (Object.hasOwn(record, "fieldPolicy") && statedLists.length > 0) {
    // The request path applied only the lists and dropped every narrowing in
    // fieldPolicy. There is no unambiguous merge, so the two forms exclude
    // each other.
    throw new FieldPolicyConfigurationError(
      `${labels.fieldPolicy} cannot be combined with ` +
        `${statedLists.map((key) => labels[key]).join(" and ")}. State the field ` +
        "policy in one form: fieldPolicy alone, or readableTableFields and " +
        "writableTableFields without fieldPolicy."
    );
  }
  try {
    // The same normalizers the request path runs, with key paths attached.
    // The labels only shape error messages, so the map is the one a request
    // would build.
    if (Object.hasOwn(record, "fieldPolicy")) {
      return buildFieldPolicyMap(
        mergeFieldPolicyDefinitions(
          FIELD_POLICY_BASE,
          fieldPolicyDefinitions(record.fieldPolicy, labels.fieldPolicy)
        ),
        labels.fieldPolicy
      );
    }
    return buildFieldPolicyMap(
      mergeFieldPolicyDefinitions(
        FIELD_POLICY_BASE,
        tableFieldListDefinitions(record, labels)
      )
    );
  } catch (error) {
    if (error instanceof FieldPolicyConfigurationError) throw error;
    if (isFieldPolicyError(error)) {
      throw new FieldPolicyConfigurationError(
        `Field policy configuration is invalid (${error.reason}).`
      );
    }
    throw error;
  }
}

/**
 * Where in an operator's configuration a normalizer is reading. Present only
 * while a configuration is validated at load, so the operator is told which
 * table and key to fix. Absent on the request path, where a malformed policy
 * stays a branded denial that carries no configuration content.
 */
interface ConfigurationLocation {
  /** Key path as the operator wrote it, such as `fieldPolicy.incident.writable`. */
  readonly key: string;
  /** Table of a list entry whose key path does not already name it. */
  readonly table?: string;
}

function configurationLocation(
  key: string | undefined,
  table?: string
): ConfigurationLocation | undefined {
  if (key === undefined) return undefined;
  return table === undefined ? { key } : { key, table };
}

function rejectConfiguration(
  location: ConfigurationLocation | undefined,
  problem: string,
  entry = ""
): never {
  if (location === undefined) throw new FieldPolicyError("invalid_argument_shape");
  const table = location.table === undefined ? "" : ` (table "${location.table}")`;
  throw new FieldPolicyConfigurationError(
    `${location.key}${entry}${table} ${problem}`
  );
}

function normalizeConfiguredFieldPolicy(
  parsed: unknown
): FieldPolicyConfiguration | undefined {
  if (!isPlainRecordCandidate(parsed)) {
    throw new FieldPolicyError("invalid_argument_shape");
  }
  const outerRecord = definedOwnProperties(parsed as Record<string, unknown>);
  if (TABLE_FIELD_LIST_KEYS.some((key) => Object.hasOwn(outerRecord, key))) {
    // Profile load rejects this combination. A scope that skipped the load
    // fails closed rather than applying one form and dropping the other.
    if (Object.hasOwn(outerRecord, "fieldPolicy")) {
      throw new FieldPolicyError("invalid_argument_shape");
    }
    return Object.freeze({ definitions: tableFieldListDefinitions(outerRecord) });
  }
  if (outerRecord.fieldPolicy === undefined) return undefined;
  return Object.freeze({
    definitions: fieldPolicyDefinitions(outerRecord.fieldPolicy),
  });
}

/**
 * Normalize a `fieldPolicy` table map.
 *
 * @param root Configuration key the map came from; given only at load.
 */
function fieldPolicyDefinitions(
  source: unknown,
  root?: string
): Record<string, MutableTableFieldPolicyDefinition> {
  if (!isPlainRecordCandidate(source)) {
    rejectConfiguration(
      configurationLocation(root),
      "must be an object that maps table names to { defaults, readable, writable }."
    );
  }
  const record = source as Record<string, unknown>;
  const definitions: Record<string, MutableTableFieldPolicyDefinition> = {};
  const firstPosition = new Map<string, number>();
  const keys = Object.keys(record);
  for (let position = 0; position < keys.length; position += 1) {
    const key = keys[position]!;
    const keyLocation = configurationLocation(
      root === undefined ? undefined : `${root} key ${position + 1}`
    );
    const table = normalizePolicyTableName(key, keyLocation);
    // Table names are case-insensitive, so "INCIDENT" and "incident" are one
    // table, and the later entry used to replace the earlier one silently.
    const earlier = firstPosition.get(table);
    if (earlier !== undefined) {
      rejectConfiguration(
        keyLocation,
        `names table "${table}" again (table names are case-insensitive); ` +
          `it repeats key ${earlier + 1}. State each table once.`
      );
    }
    firstPosition.set(table, position);
    const path = root === undefined ? undefined : `${root}.${table}`;
    const value = record[key];
    if (!isPlainRecordCandidate(value)) {
      rejectConfiguration(
        configurationLocation(path),
        "must be an object with defaults, readable, or writable."
      );
    }
    const candidate = definedOwnProperties(value as Record<string, unknown>);
    rejectUnknownKeys(
      candidate,
      TABLE_ENTRY_KEYS,
      configurationLocation(path),
      "A table entry accepts only defaults, readable, and writable."
    );
    const definition: Record<string, FieldPolicySet> = {};
    for (const kind of TABLE_ENTRY_KEYS) {
      if (Object.hasOwn(candidate, kind)) {
        definition[kind] = normalizePolicyFieldSet(
          candidate[kind] as FieldPolicySet,
          configurationLocation(path === undefined ? undefined : `${path}.${kind}`)
        );
      }
    }
    definitions[table] = Object.freeze(definition) as MutableTableFieldPolicyDefinition;
  }
  return definitions;
}

/**
 * Reject a key outside `allowed`. An unknown key used to be ignored, so a
 * typo such as `writeable` loaded and narrowed nothing. The key is named only
 * when it is a valid identifier; anything else is identified by position.
 */
function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  location: ConfigurationLocation | undefined,
  accepted: string
): void {
  const keys = Object.keys(record);
  for (let position = 0; position < keys.length; position += 1) {
    const key = keys[position]!;
    if (allowed.includes(key)) continue;
    rejectConfiguration(
      location,
      `has an unknown key ${FIELD_NAME.test(key) ? `"${key}"` : `at position ${position + 1}`}. ${accepted}`
    );
  }
}

/**
 * Normalize the `readableTableFields` / `writableTableFields` form.
 *
 * @param labels Configuration keys the lists came from; given only at load.
 */
function tableFieldListDefinitions(
  record: Record<string, unknown>,
  labels?: ConfigurationLabels
): Record<string, MutableTableFieldPolicyDefinition> {
  const definitions: Record<string, MutableTableFieldPolicyDefinition> = {};
  applyTableFieldList(definitions, record.readableTableFields, "readable", labels?.readableTableFields);
  applyTableFieldList(definitions, record.writableTableFields, "writable", labels?.writableTableFields);
  return definitions;
}

function isPlainRecordCandidate(candidate: unknown): boolean {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    !Array.isArray(candidate) &&
    !nodeUtilTypes.isProxy(candidate)
  );
}

/**
 * Drop own keys whose value is `undefined`.
 *
 * Policy shape is selected by key presence, and a key materialized with an
 * `undefined` value is indistinguishable from a stated one to Object.hasOwn.
 * Normalizing here keeps an object built with optional keys spread in
 * identical to one that never carried the key at all, so the same policy
 * cannot mean different things depending on how the caller constructed it.
 *
 * The copy has no prototype. On a plain `{}`, assigning a JSON own key
 * `__proto__` would replace the copy's prototype instead of defining a key,
 * so the unknown-key and mixed-key checks would never see it, and stated keys
 * could then be read through that prototype.
 */
function definedOwnProperties(
  record: Record<string, unknown>
): Record<string, unknown> {
  const defined = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (value !== undefined) defined[key] = value;
  }
  return defined;
}

/**
 * @param root Configuration key the list came from; given only at load.
 */
function applyTableFieldList(
  definitions: Record<string, MutableTableFieldPolicyDefinition>,
  candidate: unknown,
  kind: "readable" | "writable",
  root?: string
): void {
  if (candidate === undefined) return;
  if (!Array.isArray(candidate) || nodeUtilTypes.isProxy(candidate)) {
    rejectConfiguration(
      configurationLocation(root),
      "must be a list of { table, fields } entries."
    );
  }
  // A table may appear in both lists, but only once in each: a repeated
  // entry used to replace the earlier one, so the last entry won.
  const firstIndex = new Map<string, number>();
  for (let index = 0; index < candidate.length; index += 1) {
    const path = root === undefined ? undefined : `${root}[${index}]`;
    const normalized = normalizeTableFieldListDefinition(candidate[index], path);
    const earlier = firstIndex.get(normalized.table);
    if (earlier !== undefined) {
      rejectConfiguration(
        configurationLocation(path, normalized.table),
        `repeats a table already listed at ${root}[${earlier}]. List each table once.`
      );
    }
    firstIndex.set(normalized.table, index);
    const previous = definitions[normalized.table] ?? {};
    definitions[normalized.table] = Object.freeze({
      ...previous,
      [kind]: normalized.fields,
    }) as MutableTableFieldPolicyDefinition;
  }
}

function normalizeTableFieldListDefinition(
  candidate: unknown,
  path?: string
): TableFieldListDefinition {
  if (!isPlainRecordCandidate(candidate)) {
    rejectConfiguration(
      configurationLocation(path),
      "must be an object with table and fields."
    );
  }
  const record = candidate as Record<string, unknown>;
  const table = normalizePolicyTableName(
    record.table,
    configurationLocation(path === undefined ? undefined : `${path}.table`)
  );
  rejectUnknownKeys(
    definedOwnProperties(record),
    LIST_ENTRY_KEYS,
    configurationLocation(path, table),
    "A list entry accepts only table and fields."
  );
  const fields = normalizePolicyFieldSet(
    record.fields as FieldPolicySet,
    configurationLocation(path === undefined ? undefined : `${path}.fields`, table)
  );
  return Object.freeze({ table, fields });
}

function readableSelection(policy: TableFieldPolicy): FieldSelection {
  return policy.allowAnyReadable ? ALL_FIELDS_SELECTION : policy.readable;
}

/**
 * A table policy granting no readable field denies the read outright. An
 * empty selection would otherwise serialize to an empty sysparm_fields, which
 * ServiceNow reads as "every field".
 */
function requireNonEmptySelection(selection: FieldSelection): FieldSelection {
  if (selection.length === 0) throw new FieldPolicyError("unreadable_field");
  return selection;
}


function normalizePolicyTableName(
  candidate: unknown,
  location?: ConfigurationLocation
): string {
  if (candidate === FIELD_POLICY_WILDCARD) return FIELD_POLICY_WILDCARD;
  try {
    return normalizeTableName(candidate);
  } catch (error) {
    if (location === undefined) throw error;
    rejectConfiguration(
      location,
      `is not a valid table name. Use a table name (${FIELD_NAME_RULE}) or "*".`
    );
  }
}

function normalizeTableName(candidate: unknown): string {
  if (typeof candidate !== "string") {
    throw new FieldPolicyError("unsupported_table");
  }
  const normalized = candidate.trim().toLowerCase();
  if (!FIELD_NAME.test(normalized)) {
    throw new FieldPolicyError("unsupported_table");
  }
  return normalized;
}

function normalizeFieldName(candidate: unknown): string {
  if (typeof candidate !== "string") {
    throw new FieldPolicyError("invalid_field_selection");
  }
  const normalized = candidate.trim().toLowerCase();
  if (!FIELD_NAME.test(normalized)) {
    throw new FieldPolicyError("invalid_field_selection");
  }
  return normalized;
}

/** Longest dotted write key inspected for a specific denial message. */
const MAX_FIELD_PATH_LENGTH = 1_024;

/**
 * Normalize one write key. A dotted key whose every segment is a field name,
 * such as the dot-walk caller_id.email or variables.requested_for, is still
 * denied: Table API write support for those names is unverified. It gets its
 * own reason so the denial says why instead of reading as a malformed name.
 */
function normalizeWriteFieldName(candidate: unknown, table: string): string {
  try {
    return normalizeFieldName(candidate);
  } catch (error) {
    if (isFieldPath(candidate)) {
      throw new FieldPolicyError("unsupported_field_path", { table });
    }
    throw error;
  }
}

function isFieldPath(candidate: unknown): boolean {
  if (typeof candidate !== "string" || candidate.length > MAX_FIELD_PATH_LENGTH) {
    return false;
  }
  const segments = candidate.trim().toLowerCase().split(".");
  return segments.length > 1 && segments.every((segment) => FIELD_NAME.test(segment));
}

function normalizeResponseFormat(candidate: unknown): ResponseFormat {
  if (candidate === undefined || candidate === "concise") return "concise";
  if (candidate === "detailed") return "detailed";
  throw new FieldPolicyError("invalid_field_selection");
}

function normalizePolicyFieldSet(
  candidates: FieldPolicySet,
  location?: ConfigurationLocation
): readonly string[] | "*" {
  if (candidates === FIELD_POLICY_WILDCARD || isWildcardFieldList(candidates)) {
    return FIELD_POLICY_WILDCARD;
  }
  return normalizePolicyFields(candidates, location);
}

/**
 * `["*"]` is how `tableAccess.writeTables` spells "everything", so an operator
 * writes it here too. It means exactly what the string `"*"` means.
 */
function isWildcardFieldList(candidate: unknown): boolean {
  return (
    Array.isArray(candidate) &&
    !nodeUtilTypes.isProxy(candidate) &&
    candidate.length === 1 &&
    candidate[0] === FIELD_POLICY_WILDCARD
  );
}

function normalizePolicyFields(
  candidates: readonly string[],
  location?: ConfigurationLocation
): readonly string[] {
  // Operator policy is normalized on the request path, so a malformed set
  // must surface as a branded policy denial rather than a raw TypeError.
  if (!Array.isArray(candidates) || nodeUtilTypes.isProxy(candidates)) {
    rejectConfiguration(location, 'must be "*" or a list of field names.');
  }
  const fields: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < candidates.length; index += 1) {
    let field: string;
    try {
      field = normalizeFieldName(candidates[index]);
    } catch (error) {
      if (location === undefined) throw error;
      rejectConfiguration(
        location,
        `is not a field name. List exact field names (${FIELD_NAME_RULE}), or use "*" ` +
          'on its own for every field; patterns such as "u_*" are not supported.',
        `[${index}]`
      );
    }
    if (seen.has(field)) {
      rejectConfiguration(location, `repeats the field "${field}".`, `[${index}]`);
    }
    seen.add(field);
    fields.push(field);
  }
  return Object.freeze(fields);
}

function issuePreparedAccess(
  args: Readonly<Record<string, unknown>>,
  table: string,
  readableFields: FieldSelection
): PreparedFieldAccess {
  const normalizedTable = normalizeTableName(table);
  const previous = issuedPreparedEntries(args).filter(
    (entry) => entry.table !== normalizedTable
  );
  const hidden = readHiddenFields(normalizedTable);
  const entry = Object.freeze({
    table: normalizedTable,
    readableFields: preparedSelection(normalizedTable, readableFields, hidden),
    hiddenFields: Object.freeze([...hidden].sort()),
  });
  const marker = Object.freeze({
    entries: Object.freeze([...previous, entry]),
  });
  ISSUED_PREPARED_FIELD_ACCESS.add(marker);
  return marker;
}

interface WriteTraversalState {
  nodes: number;
  readonly seen: WeakSet<object>;
}

interface ResponseTraversalState {
  nodes: number;
  readonly seen: WeakSet<object>;
}

const AGGREGATE_ENVELOPE_FIELDS = new Set([
  "stats",
  "groupby_fields",
  "field",
  "value",
  "display_value",
  "count",
  "avg",
  "min",
  "max",
  "sum",
]);

function issuedPreparedEntries(
  args: Readonly<Record<string, unknown>>
): PreparedFieldAccess["entries"] {
  try {
    const marker = safeOwnDataValue(args, PREPARED_FIELD_ACCESS);
    if (
      typeof marker !== "object" ||
      marker === null ||
      nodeUtilTypes.isProxy(marker) ||
      !ISSUED_PREPARED_FIELD_ACCESS.has(marker) ||
      !Object.isFrozen(marker)
    ) {
      return [];
    }
    const entries = safeOwnDataValue(marker, "entries");
    return Array.isArray(entries) && Object.isFrozen(entries)
      ? (entries as PreparedFieldAccess["entries"])
      : [];
  } catch {
    return [];
  }
}

function copyPlainDataArguments(
  candidate: unknown,
  allowPreparedMarker: boolean
): Record<string, unknown> {
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    nodeUtilTypes.isProxy(candidate) ||
    Array.isArray(candidate)
  ) {
    throw new FieldPolicyError("invalid_argument_shape");
  }
  try {
    const prototype = Object.getPrototypeOf(candidate);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new FieldPolicyError("invalid_argument_shape");
    }
  } catch (error) {
    if (isFieldPolicyError(error)) throw error;
    throw new FieldPolicyError("invalid_argument_shape");
  }

  const keys = argumentOwnKeys(
    candidate,
    MAX_TOOL_ARGUMENT_OWN_KEYS +
      (allowPreparedMarker ? MAX_CANONICAL_ARGUMENT_KEYS + 1 : 0)
  );
  const carriesPreparedMarker = keys.includes(PREPARED_FIELD_ACCESS);
  if (
    keys.length > MAX_TOOL_ARGUMENT_OWN_KEYS &&
    (!allowPreparedMarker || !carriesPreparedMarker)
  ) {
    throw new FieldPolicyError("invalid_argument_shape");
  }
  const output: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key === "symbol") {
      if (key !== PREPARED_FIELD_ACCESS || !allowPreparedMarker) {
        throw new FieldPolicyError("invalid_argument_shape");
      }
      const descriptor = ownDataDescriptor(candidate, key);
      if (
        !descriptor ||
        typeof descriptor.value !== "object" ||
        descriptor.value === null ||
        !ISSUED_PREPARED_FIELD_ACCESS.has(descriptor.value)
      ) {
        throw new FieldPolicyError("invalid_argument_shape");
      }
      safeDefineArgument(output, key, descriptor.value);
      continue;
    }
    const descriptor = ownDataDescriptor(candidate, key);
    if (!descriptor || !descriptor.enumerable) {
      throw new FieldPolicyError("invalid_argument_shape");
    }
    safeDefineArgument(output, key, descriptor.value);
  }
  return output;
}

function argumentOwnKeys(candidate: object, maximum: number): PropertyKey[] {
  try {
    const keys = Reflect.ownKeys(candidate);
    if (keys.length > maximum) {
      throw new FieldPolicyError("invalid_argument_shape");
    }
    return keys;
  } catch (error) {
    if (isFieldPolicyError(error)) throw error;
    throw new FieldPolicyError("invalid_argument_shape");
  }
}

function ownDataDescriptor(
  candidate: object,
  key: PropertyKey
): (PropertyDescriptor & { value: unknown }) | undefined {
  if (nodeUtilTypes.isProxy(candidate)) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
    return descriptor && "value" in descriptor
      ? (descriptor as PropertyDescriptor & { value: unknown })
      : undefined;
  } catch {
    return undefined;
  }
}

function safeDefineArgument(
  target: Record<string, unknown>,
  key: PropertyKey,
  value: unknown
): void {
  try {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  } catch {
    throw new FieldPolicyError("invalid_argument_shape");
  }
}

function assertPlainWriteObject(candidate: object): void {
  if (nodeUtilTypes.isProxy(candidate)) {
    throw new FieldPolicyError("invalid_write_payload");
  }
  try {
    const prototype = Object.getPrototypeOf(candidate);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new FieldPolicyError("invalid_write_payload");
    }
  } catch (error) {
    if (isFieldPolicyError(error)) throw error;
    throw new FieldPolicyError("invalid_write_payload");
  }
}

function writeOwnKeys(candidate: object, maximum: number): PropertyKey[] {
  if (nodeUtilTypes.isProxy(candidate)) {
    throw new FieldPolicyError("invalid_write_payload");
  }
  try {
    const keys = Reflect.ownKeys(candidate);
    if (keys.length > maximum) {
      throw new FieldPolicyError("traversal_limit_exceeded");
    }
    return keys;
  } catch (error) {
    if (isFieldPolicyError(error)) throw error;
    throw new FieldPolicyError("invalid_write_payload");
  }
}

function writeOwnDataEntries(
  candidate: object,
  maximum: number
): Array<[string, PropertyDescriptor & { value: unknown }]> {
  const keys = writeOwnKeys(candidate, maximum);
  const entries: Array<[string, PropertyDescriptor & { value: unknown }]> = [];
  for (const key of keys) {
    if (typeof key !== "string") {
      throw new FieldPolicyError("invalid_write_payload");
    }
    const descriptor = ownDataDescriptor(candidate, key);
    if (!descriptor || !descriptor.enumerable) {
      throw new FieldPolicyError("invalid_write_payload");
    }
    entries.push([key, descriptor]);
  }
  return entries;
}

function cloneJsonSafeWriteValue(
  candidate: unknown,
  state: WriteTraversalState,
  depth: number
): unknown {
  state.nodes += 1;
  if (depth > MAX_FIELD_VALUE_DEPTH || state.nodes > MAX_FIELD_VALUE_NODES) {
    throw new FieldPolicyError("traversal_limit_exceeded");
  }
  if (candidate === null || typeof candidate === "string" || typeof candidate === "boolean") {
    return candidate;
  }
  if (typeof candidate === "number") {
    if (!Number.isFinite(candidate)) {
      throw new FieldPolicyError("invalid_write_payload");
    }
    return candidate;
  }
  if (typeof candidate !== "object") {
    throw new FieldPolicyError("invalid_write_payload");
  }
  if (nodeUtilTypes.isProxy(candidate)) {
    throw new FieldPolicyError("invalid_write_payload");
  }
  if (state.seen.has(candidate)) {
    throw new FieldPolicyError("invalid_write_payload");
  }
  state.seen.add(candidate);
  try {
    if (Array.isArray(candidate)) {
      const keys = writeOwnKeys(candidate, MAX_FIELD_ARRAY_LENGTH + 1);
      const lengthDescriptor = ownDataDescriptor(candidate, "length");
      const length = lengthDescriptor?.value;
      if (
        typeof length !== "number" ||
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > MAX_FIELD_ARRAY_LENGTH
      ) {
        throw new FieldPolicyError("traversal_limit_exceeded");
      }
      for (const key of keys) {
        if (typeof key !== "string") {
          throw new FieldPolicyError("invalid_write_payload");
        }
        if (key !== "length" && !/^(?:0|[1-9][0-9]*)$/u.test(key)) {
          throw new FieldPolicyError("invalid_write_payload");
        }
      }
      const presentKeys = new Set(keys.filter((key): key is string => typeof key === "string"));
      const output: unknown[] = [];
      for (let index = 0; index < length; index += 1) {
        const key = String(index);
        const descriptor = ownDataDescriptor(candidate, key);
        if (!descriptor) {
          if (presentKeys.has(key)) {
            throw new FieldPolicyError("invalid_write_payload");
          }
          output.push(null);
        } else {
          output.push(cloneJsonSafeWriteValue(descriptor.value, state, depth + 1));
        }
      }
      return Object.freeze(output);
    }

    assertPlainWriteObject(candidate);
    const entries = writeOwnDataEntries(candidate, MAX_FIELD_OBJECT_OWN_KEYS);
    const output: Record<string, unknown> = {};
    for (const [key, descriptor] of entries) {
      if (isSensitiveFieldName(key)) {
        throw new FieldPolicyError("invalid_write_payload");
      }
      safeDefine(
        output,
        key,
        cloneJsonSafeWriteValue(descriptor.value, state, depth + 1)
      );
    }
    return Object.freeze(output);
  } finally {
    state.seen.delete(candidate);
  }
}

function responseTraversalState(): ResponseTraversalState {
  return { nodes: 0, seen: new WeakSet<object>() };
}

function responseNodeAllowed(
  candidate: unknown,
  state: ResponseTraversalState,
  depth: number
): candidate is object {
  state.nodes += 1;
  if (
    depth > MAX_FIELD_VALUE_DEPTH ||
    state.nodes > MAX_FIELD_VALUE_NODES ||
    typeof candidate !== "object" ||
    candidate === null ||
    nodeUtilTypes.isProxy(candidate) ||
    state.seen.has(candidate)
  ) {
    return false;
  }
  state.seen.add(candidate);
  return true;
}

function filterRecordNode(
  candidate: unknown,
  approved: ReadonlySet<string>,
  state: ResponseTraversalState,
  depth: number
): unknown {
  if (!responseNodeAllowed(candidate, state, depth)) {
    return null;
  }
  try {
    if (Array.isArray(candidate)) {
      const output: unknown[] = [];
      const view = responseArrayView(candidate);
      if (!view) return output;
      for (let index = 0; index < view.length; index += 1) {
        const key = String(index);
        if (!view.presentKeys.has(key)) continue;
        const descriptor = ownDataDescriptor(candidate, key);
        if (
          !descriptor ||
          typeof descriptor.value !== "object" ||
          descriptor.value === null ||
          nodeUtilTypes.isProxy(descriptor.value) ||
          Array.isArray(descriptor.value)
        ) {
          continue;
        }
        const filtered = filterRecordNode(
          descriptor.value,
          approved,
          state,
          depth + 1
        );
        if (typeof filtered === "object" && filtered !== null) {
          output.push(filtered);
        }
      }
      return output;
    }
    const keys = responseOwnKeys(candidate, MAX_FIELD_OBJECT_OWN_KEYS);
    if (!keys) return null;
    const output: Record<string, unknown> = {};
    for (const key of keys) {
      if (typeof key !== "string") continue;
      let field: string;
      try {
        field = normalizeFieldName(key);
      } catch {
        continue;
      }
      if (!approved.has(field) || isSensitiveFieldName(field)) continue;
      const descriptor = ownDataDescriptor(candidate, key);
      if (!descriptor || !descriptor.enumerable) continue;
      safeDefine(
        output,
        field,
        sanitizeNestedValue(descriptor.value, state, depth + 1)
      );
    }
    return output;
  } finally {
    state.seen.delete(candidate);
  }
}

function sanitizeNestedValue(
  candidate: unknown,
  state: ResponseTraversalState,
  depth: number
): unknown {
  if (!responseNodeAllowed(candidate, state, depth)) {
    return sanitizePrimitive(candidate);
  }
  try {
    if (Array.isArray(candidate)) {
      const view = responseArrayView(candidate);
      if (!view) return null;
      const output: unknown[] = [];
      for (let index = 0; index < view.length; index += 1) {
        const key = String(index);
        const descriptor = view.presentKeys.has(key)
          ? ownDataDescriptor(candidate, key)
          : undefined;
        output.push(
          descriptor
            ? sanitizeNestedValue(descriptor.value, state, depth + 1)
            : null
        );
      }
      return output;
    }
    const keys = responseOwnKeys(candidate, MAX_FIELD_OBJECT_OWN_KEYS);
    if (!keys) return null;
    const output: Record<string, unknown> = {};
    for (const key of keys) {
      if (typeof key !== "string") continue;
      if (isSensitiveFieldName(key)) continue;
      const descriptor = ownDataDescriptor(candidate, key);
      if (!descriptor || !descriptor.enumerable) continue;
      safeDefine(
        output,
        key,
        sanitizeNestedValue(descriptor.value, state, depth + 1)
      );
    }
    return output;
  } finally {
    state.seen.delete(candidate);
  }
}

function filterAggregateNode(
  candidate: unknown,
  approved: ReadonlySet<string>,
  state: ResponseTraversalState,
  depth: number
): unknown {
  if (!responseNodeAllowed(candidate, state, depth)) {
    return sanitizePrimitive(candidate);
  }
  try {
    if (Array.isArray(candidate)) {
      const view = responseArrayView(candidate);
      if (!view) return [];
      const output: unknown[] = [];
      for (let index = 0; index < view.length; index += 1) {
        const key = String(index);
        const descriptor = view.presentKeys.has(key)
          ? ownDataDescriptor(candidate, key)
          : undefined;
        const value =
          descriptor
            ? filterAggregateNode(descriptor.value, approved, state, depth + 1)
            : null;
        if (value !== null) output.push(value);
      }
      return output;
    }
    const keys = responseOwnKeys(candidate, MAX_FIELD_OBJECT_OWN_KEYS);
    if (!keys) return null;
    const declaredField = keys.includes("field")
      ? ownDataDescriptor(candidate, "field")
      : undefined;
    if (declaredField) {
      try {
        const field = normalizeFieldName(declaredField.value);
        if (!approved.has(field) || isSensitiveFieldName(field)) return null;
      } catch {
        return null;
      }
    }
    const output: Record<string, unknown> = {};
    for (const key of keys) {
      if (typeof key !== "string") continue;
      let normalized: string;
      try {
        normalized = normalizeFieldName(key);
      } catch {
        continue;
      }
      if (
        isSensitiveFieldName(normalized) ||
        (!AGGREGATE_ENVELOPE_FIELDS.has(normalized) && !approved.has(normalized))
      ) {
        continue;
      }
      const descriptor = ownDataDescriptor(candidate, key);
      if (!descriptor || !descriptor.enumerable) continue;
      safeDefine(
        output,
        normalized,
        filterAggregateNode(descriptor.value, approved, state, depth + 1)
      );
    }
    return output;
  } finally {
    state.seen.delete(candidate);
  }
}

function responseOwnKeys(
  candidate: object,
  maximum: number
): PropertyKey[] | undefined {
  if (nodeUtilTypes.isProxy(candidate)) return undefined;
  try {
    const keys = Reflect.ownKeys(candidate);
    return keys.length <= maximum ? keys : undefined;
  } catch {
    return undefined;
  }
}

function responseArrayView(
  candidate: unknown[]
): { readonly length: number; readonly presentKeys: ReadonlySet<string> } | undefined {
  const keys = responseOwnKeys(candidate, MAX_FIELD_ARRAY_LENGTH + 1);
  if (!keys) return undefined;
  const lengthDescriptor = ownDataDescriptor(candidate, "length");
  const rawLength = lengthDescriptor?.value;
  if (
    typeof rawLength !== "number" ||
    !Number.isSafeInteger(rawLength) ||
    rawLength < 0
  ) {
    return undefined;
  }
  return {
    length: Math.min(rawLength, MAX_FIELD_ARRAY_LENGTH),
    presentKeys: new Set(
      keys.filter((key): key is string => typeof key === "string" && key !== "length")
    ),
  };
}

function sanitizePrimitive(candidate: unknown): unknown {
  if (
    candidate === null ||
    typeof candidate === "string" ||
    typeof candidate === "boolean"
  ) {
    return candidate;
  }
  return typeof candidate === "number" && Number.isFinite(candidate)
    ? candidate
    : null;
}

function safeOwnDataValue(candidate: object, key: PropertyKey): unknown {
  if (nodeUtilTypes.isProxy(candidate)) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(candidate, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function safeDefine(
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}
