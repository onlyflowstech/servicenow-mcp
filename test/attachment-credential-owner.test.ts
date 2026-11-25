/**
 * sn_attach download refuses an attachment owned by a credential table, or by
 * a table that extends one, before any attachment request. list and upload
 * are unchanged.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ServiceNowClient } from "../src/client.js";
import type { ServiceNowConfig } from "../src/config.js";
import type { ExecutionContext } from "../src/execution-context.js";
import { attachmentOwnerBase, isCredentialAttachmentOwner } from "../src/credential-tables.js";
import { loadFieldTypes, loadTableChain } from "../src/hidden-values.js";
import { createCachedServiceNowOperations } from "../src/metadata-cache.js";
import { TablePolicyError, tablePolicyDenialMessage } from "../src/table-policy.js";
import { handler } from "../src/tools/attach.js";
import { fieldTypeAnswer, type FieldTypeFixture } from "./fixtures/field-types.js";
import {
  OTHER_SYS_ID,
  SYS_ID,
  connectPolicyHarness,
  textOf,
  type PolicyHarness,
} from "./fixtures/policy-harness.js";

const config = {} as ServiceNowConfig;
const ATTACHMENT_ID = OTHER_SYS_ID;

const LOOKUP: FieldTypeFixture = {
  dictionary: [],
  parents: {
    ssh_credentials: ["discovery_credentials"],
    ssh_private_key_credentials: ["ssh_credentials", "discovery_credentials"],
    sys_ca_certificate: ["sys_certificate"],
    u_deep: ["u_mid", "oauth_entity"],
    db_image: [],
    incident: ["task"],
    task: [],
    u_widget: [],
  },
  absent: ["u_no_such_table"],
  views: {},
};

type Metadata = Record<string, unknown> | null;

function context(dictionary: "required" | "not_required" = "required"): ExecutionContext {
  return { effectivePolicy: { fieldTypes: { dictionary } } } as unknown as ExecutionContext;
}

/** A client that answers the chain read like an instance, and records every request. */
function fakeClient(options: {
  lookup?: FieldTypeFixture;
  metadata?: Metadata;
  chain?: (path: string, params: Record<string, string> | undefined) => unknown;
} = {}) {
  const reads: Array<{ operation: string; path: string; params?: Record<string, string> }> = [];
  const getWithMeta = vi.fn(async (path: string, params?: Record<string, string>) => {
    reads.push({ operation: "getWithMeta", path, params });
    // A cached wrapper serves its get through this read.
    if (path.startsWith("/api/now/attachment/")) {
      return { data: { result: options.metadata ?? null }, status: 200, headers: new Headers() };
    }
    if (options.chain !== undefined) {
      const custom = options.chain(path, params);
      if (custom !== undefined) return custom;
    }
    const answered = fieldTypeAnswer(path, params, options.lookup ?? LOOKUP);
    if (answered === undefined) throw new Error(`unexpected read ${path}`);
    return answered;
  });
  const get = vi.fn(async (path: string) => {
    reads.push({ operation: "get", path });
    return { result: options.metadata ?? null };
  });
  const getRaw = vi.fn(async (path: string) => {
    reads.push({ operation: "getRaw", path });
    return { data: Buffer.from("file-bytes"), contentType: "text/plain" };
  });
  const postBinary = vi.fn(async (path: string) => {
    reads.push({ operation: "postBinary", path });
    return { result: { sys_id: ATTACHMENT_ID, table_name: "incident", table_sys_id: SYS_ID } };
  });
  const unused = vi.fn(async () => {
    throw new Error("unused");
  });
  const client = {
    get,
    getWithMeta,
    getRaw,
    postBinary,
    post: unused,
    patch: unused,
    delete: unused,
  } as unknown as ServiceNowClient;
  const chainReads = () => reads.filter((read) => read.path === "/api/now/table/sys_db_object");
  const attachmentRequests = () => reads.filter((read) => read.path.startsWith("/api/now/attachment"));
  return { client, reads, get, getWithMeta, getRaw, chainReads, attachmentRequests };
}

function download(table: string) {
  return { action: "download" as const, table, sys_id: SYS_ID, attachment_sys_id: ATTACHMENT_ID };
}

function ownedBy(table: string, extra: Record<string, unknown> = {}): Metadata {
  return { table_name: table, table_sys_id: SYS_ID, file_name: "f.bin", content_type: "text/plain", ...extra };
}

const text = (result: Awaited<ReturnType<typeof handler>>) =>
  (result.content[0] as { text: string }).text.replace(/^ERROR: /u, "");

const attachmentDownloadDeniedMessage = (table: string) =>
  tablePolicyDenialMessage(
    new TablePolicyError({ reason: "unsupported_download", operation: "read", table, tool: "sn_attach" })
  );
const attachmentDownloadUnconfirmedMessage = (table: string) =>
  tablePolicyDenialMessage(
    new TablePolicyError({ reason: "owner_unconfirmed", operation: "read", table, tool: "sn_attach" })
  );

/** The table-policy denial the handler throws for a download, or undefined when it did not. */
async function refusal(call: Promise<unknown>): Promise<string | undefined> {
  try {
    await call;
  } catch (error) {
    if (error instanceof TablePolicyError) return tablePolicyDenialMessage(error);
    throw error;
  }
  return undefined;
}

describe("the refusal texts", () => {
  it("say no grant allows it, name the table, and keep the denied-by-policy prefix", () => {
    expect(attachmentDownloadDeniedMessage("sys_certificate")).toBe(
      'Table access was denied by policy: sn_attach does not download attachments owned by table "sys_certificate", so no grant allows it.'
    );
    expect(attachmentDownloadUnconfirmedMessage("ssh_credentials")).toBe(
      'Table access was denied by policy: sn_attach could not confirm which tables "ssh_credentials" extends, ' +
        'so the download was refused. Grant the integration user read access to sys_db_object, try again later, ' +
        'or set "fieldTypes": { "dictionary": "not_required" } on this profile to check the table name only ' +
        "when they can't be read."
    );
  });

  it("echo only a valid table name", () => {
    expect(attachmentDownloadUnconfirmedMessage("x; DROP")).toContain("the owning table extends");
    expect(attachmentDownloadUnconfirmedMessage("x; DROP")).not.toContain("DROP");
  });
});

describe("the owner name helpers", () => {
  it("strip one leading zz_yy and nothing else", () => {
    expect(attachmentOwnerBase("zz_yydb_image")).toBe("db_image");
    expect(attachmentOwnerBase(" ZZ_YYdb_image ")).toBe("db_image");
    expect(attachmentOwnerBase("zz_yy")).toBe("zz_yy");
    expect(attachmentOwnerBase("zz_yyzz_yysys_certificate")).toBe("zz_yysys_certificate");
    expect(attachmentOwnerBase("incident")).toBe("incident");
    expect(attachmentOwnerBase("u_zz_yy_thing")).toBe("u_zz_yy_thing");
  });

  it("find a credential table by name, with or without the prefix, and nothing else", () => {
    for (const table of ["sys_certificate", "zz_yysys_certificate", "ZZ_YYSYS_PROPERTIES", "sys_auth_profile_x"]) {
      expect(isCredentialAttachmentOwner(table), table).toBe(true);
    }
    for (const table of ["incident", "zz_yyincident", "zz_yydb_image", "sys_user", "", "bad name", 42, undefined]) {
      expect(isCredentialAttachmentOwner(table), String(table)).toBe(false);
    }
  });
});

describe("loadTableChain", () => {
  it("confirms only a complete chain, the table first", async () => {
    const fake = fakeClient();
    const incident = await loadTableChain(fake.client as never, "incident");
    expect(incident).toEqual({ confirmed: true, tables: ["incident", "task"] });
    expect((await loadTableChain(fake.client as never, "u_no_such_table")).confirmed).toBe(false);
    expect((await loadTableChain(fake.client as never, "not a table")).confirmed).toBe(false);
    expect(fake.chainReads()).toHaveLength(2);
  });
});

describe("download by the owning table's name, before any request", () => {
  it.each([
    "sys_certificate",
    "sys_properties",
    "sys_auth_profile_basic",
    "sys_auth_profile_oauth2",
    "oauth_entity",
    "oauth_credential",
    "discovery_credentials",
    "sys_update_set_source",
    "sys_rest_message",
    "sys_rest_message_headers",
    "sys_user_session",
    "sys_saved_user_session",
    "sys_user_token",
    "v_user_session",
    "oauth_session_attribute",
    "zz_yysys_certificate",
    "zz_yysys_properties",
    "SYS_CERTIFICATE",
    "ZZ_YYsys_certificate",
    " zz_yyOAUTH_ENTITY ",
  ])("refuses %j with no request at all", async (table) => {
    const fake = fakeClient({ metadata: ownedBy(table.trim().toLowerCase()) });
    const message = await refusal(handler(download(table), fake.client, config, context()));
    expect(message).toBe(attachmentDownloadDeniedMessage(table.trim().toLowerCase()));
    expect(fake.reads).toEqual([]);
  });

  it("refuses by name even when the profile does not require the dictionary", async () => {
    const fake = fakeClient({ metadata: ownedBy("sys_certificate") });
    const message = await refusal(handler(download("sys_certificate"), fake.client, config, context("not_required")));
    expect(message).toBe(attachmentDownloadDeniedMessage("sys_certificate"));
    expect(fake.reads).toEqual([]);
  });
});

describe("download by the owning table's extension chain", () => {
  it.each([
    ["ssh_credentials", ["discovery_credentials"]],
    ["ssh_private_key_credentials", ["ssh_credentials", "discovery_credentials"]],
    ["sys_ca_certificate", ["sys_certificate"]],
    ["u_deep", ["u_mid", "oauth_entity"]],
    ["zz_yyssh_credentials", ["discovery_credentials"]],
  ])("refuses %s, with one chain read and no attachment request", async (table) => {
    const fake = fakeClient({ metadata: ownedBy(table) });
    const message = await refusal(handler(download(table), fake.client, config, context()));
    expect(message).toBe(attachmentDownloadDeniedMessage(table));
    expect(fake.chainReads()).toHaveLength(1);
    expect(fake.reads).toHaveLength(1);
    expect(fake.attachmentRequests()).toEqual([]);
  });

  it("reads the chain of the table without a leading zz_yy", async () => {
    const fake = fakeClient({ metadata: ownedBy("zz_yyssh_credentials") });
    await refusal(handler(download("zz_yyssh_credentials"), fake.client, config, context()));
    expect(fake.chainReads()[0]?.params?.sysparm_query).toMatch(/^nameIN(ssh_credentials)(,|$)/u);
  });
});

describe("a chain that cannot be confirmed fails closed", () => {
  const unconfirmed = (table: string) => attachmentDownloadUnconfirmedMessage(table);

  async function refusedFor(fake: ReturnType<typeof fakeClient>, table: string) {
    const message = await refusal(handler(download(table), fake.client, config, context()));
    expect(message).toBe(unconfirmed(table));
    expect(fake.attachmentRequests()).toEqual([]);
    expect(fake.chainReads()).toHaveLength(1);
  }

  it("when the table has no sys_db_object row", async () => {
    await refusedFor(fakeClient({ metadata: ownedBy("u_no_such_table") }), "u_no_such_table");
  });

  it("when a parent's row is hidden from the integration user", async () => {
    await refusedFor(
      fakeClient({ metadata: ownedBy("u_widget"), lookup: { ...LOOKUP, parents: { u_widget: ["u_hidden"] }, hiddenRows: ["u_hidden"] } }),
      "u_widget"
    );
  });

  it("when the rows come back without the parent references", async () => {
    await refusedFor(
      fakeClient({ metadata: ownedBy("u_widget"), lookup: { ...LOOKUP, withoutParentLinks: ["u_widget"] } }),
      "u_widget"
    );
  });

  it("when the chain is longer than the read covers", async () => {
    const parents = Array.from({ length: 14 }, (_, index) => `u_level_${index}`);
    await refusedFor(
      fakeClient({ metadata: ownedBy("u_widget"), lookup: { ...LOOKUP, parents: { u_widget: parents } } }),
      "u_widget"
    );
  });

  it("when the instance refuses the read", async () => {
    await refusedFor(
      fakeClient({ metadata: ownedBy("u_widget"), chain: () => ({ data: { error: {} }, status: 403, headers: new Headers() }) }),
      "u_widget"
    );
  });

  it("when the read returns no rows with a 200 (the user sees none)", async () => {
    await refusedFor(
      fakeClient({ metadata: ownedBy("u_widget"), chain: () => ({ data: { result: [] }, status: 200, headers: new Headers() }) }),
      "u_widget"
    );
  });

  it("when the read fails", async () => {
    await refusedFor(
      fakeClient({
        metadata: ownedBy("u_widget"),
        chain: () => {
          throw new Error("upstream down");
        },
      }),
      "u_widget"
    );
  });

  it("when the answer is not rows", async () => {
    await refusedFor(
      fakeClient({ metadata: ownedBy("u_widget"), chain: () => ({ data: "<html>", status: 200, headers: new Headers() }) }),
      "u_widget"
    );
  });
});

describe('a profile with fieldTypes.dictionary "not_required"', () => {
  it.each(["ssh_credentials", "sys_ca_certificate", "u_deep", "zz_yyssh_credentials"])(
    "still refuses %s when its chain can be read: one chain read, no attachment request",
    async (table) => {
      const fake = fakeClient({ metadata: ownedBy(table) });
      const message = await refusal(handler(download(table), fake.client, config, context("not_required")));
      expect(message).toBe(attachmentDownloadDeniedMessage(table));
      expect(fake.chainReads()).toHaveLength(1);
      expect(fake.reads).toHaveLength(1);
      expect(fake.attachmentRequests()).toEqual([]);
    }
  );

  const UNREADABLE: ReadonlyArray<readonly [string, Parameters<typeof fakeClient>[0]]> = [
    ["no sys_db_object row", { lookup: LOOKUP }],
    ["a hidden parent row", { lookup: { ...LOOKUP, parents: { incident: ["u_hidden"] }, hiddenRows: ["u_hidden"] } }],
    ["a refused read", { chain: () => ({ data: { error: {} }, status: 403, headers: new Headers() }) }],
    [
      "a failed read",
      {
        chain: () => {
          throw new Error("upstream down");
        },
      },
    ],
  ];

  it.each(UNREADABLE)("falls back to the name check when the chain cannot be read: %s", async (cause, options) => {
    // "No row" is a table the instance does not know; the others hide or fail a real one.
    const owner = cause === "no sys_db_object row" ? "u_no_such_table" : "incident";
    const fake = fakeClient({ ...options, metadata: ownedBy(owner) });
    const result = await handler(download(owner), fake.client, config, context("not_required"));
    expect(result.isError, cause).toBeUndefined();
    expect(fake.chainReads()).toHaveLength(1);
    expect(fake.getRaw).toHaveBeenCalled();
  });

  it.each(UNREADABLE)("the same cause is a refusal under the default setting: %s", async (cause, options) => {
    const owner = cause === "no sys_db_object row" ? "u_no_such_table" : "incident";
    const fake = fakeClient({ ...options, metadata: ownedBy(owner) });
    const message = await refusal(handler(download(owner), fake.client, config, context("required")));
    expect(message).toBe(attachmentDownloadUnconfirmedMessage(owner));
    expect(fake.attachmentRequests()).toEqual([]);
  });

  it("still refuses a name match with no request when the chain cannot be read", async () => {
    const fake = fakeClient({ chain: () => ({ data: {}, status: 403, headers: new Headers() }), metadata: ownedBy("sys_certificate") });
    const message = await refusal(handler(download("sys_certificate"), fake.client, config, context("not_required")));
    expect(message).toBe(attachmentDownloadDeniedMessage("sys_certificate"));
    expect(fake.reads).toEqual([]);
  });
});

describe("downloads that stay allowed", () => {
  it("incident: one chain read, then the metadata and the file", async () => {
    const fake = fakeClient({ metadata: ownedBy("incident") });
    const result = await handler(download("incident"), fake.client, config, context());
    expect(result.isError).toBeUndefined();
    expect(fake.reads.map((read) => read.path)).toEqual([
      "/api/now/table/sys_db_object",
      `/api/now/attachment/${ATTACHMENT_ID}`,
      `/api/now/attachment/${ATTACHMENT_ID}/file`,
    ]);
  });

  it("a media-field attachment whose table's chain is clean", async () => {
    const fake = fakeClient({ metadata: ownedBy("zz_yydb_image") });
    const result = await handler(download("zz_yydb_image"), fake.client, config, context());
    expect(result.isError).toBeUndefined();
    expect(fake.chainReads()[0]?.params?.sysparm_query).toMatch(/^nameIN(db_image)(,|$)/u);
    expect(fake.getRaw).toHaveBeenCalled();
  });

  it("keeps the ownership check: another owner is still refused after the chain check", async () => {
    const fake = fakeClient({ metadata: ownedBy("problem") });
    const result = await handler(download("incident"), fake.client, config, context());
    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Attachment ownership could not be verified");
    expect(fake.getRaw).not.toHaveBeenCalled();
  });

  it("list and upload make no chain read and are unchanged, even on a credential table", async () => {
    for (const table of ["incident", "sys_certificate", "ssh_credentials"]) {
      const fake = fakeClient({ metadata: null });
      fake.get.mockResolvedValue({ result: [{ sys_id: ATTACHMENT_ID, file_name: "a" }] });
      const listed = await handler(
        { action: "list", table, sys_id: SYS_ID, limit: 10, offset: 0 },
        fake.client,
        config,
        context()
      );
      expect(listed.isError, table).toBeUndefined();
      const uploaded = await handler(
        { action: "upload", table, sys_id: SYS_ID, file_name: "a.txt", content_base64: "YQ==", limit: 10, offset: 0 },
        fake.client,
        config,
        context()
      );
      expect(uploaded.isError, table).toBeUndefined();
      expect(fake.chainReads(), table).toEqual([]);
      expect(fake.getWithMeta, table).not.toHaveBeenCalled();
    }
  });
});

describe("the chain lookup is memoized", () => {
  function cached() {
    const fake = fakeClient({ metadata: ownedBy("incident") });
    const wrapper = () =>
      createCachedServiceNowOperations(fake.client as never, "attach-scope-1", { ttlMs: 60_000, smallReadBytes: 0 });
    return { fake, wrapper };
  }

  it("a warm call adds no request, a cold call adds at most one sys_db_object read", async () => {
    const { fake, wrapper } = cached();
    const first = await handler(download("incident"), wrapper() as never, config, context());
    expect(first.isError).toBeUndefined();
    expect(fake.chainReads()).toHaveLength(1);
    const second = await handler(download("incident"), wrapper() as never, config, context());
    expect(second.isError).toBeUndefined();
    expect(fake.chainReads()).toHaveLength(1);
  });

  it("is served by a chain the dispatcher's field-type lookup already read", async () => {
    const { fake, wrapper } = cached();
    await loadFieldTypes(wrapper() as never, ["incident"]);
    const before = fake.chainReads().length;
    const result = await handler(download("incident"), wrapper() as never, config, context());
    expect(result.isError).toBeUndefined();
    expect(fake.chainReads()).toHaveLength(before);
  });

  it("keeps a refusal for a descendant warm too", async () => {
    const fake = fakeClient({ metadata: ownedBy("ssh_credentials") });
    const wrapper = () =>
      createCachedServiceNowOperations(fake.client as never, "attach-scope-2", { ttlMs: 60_000, smallReadBytes: 0 });
    for (let call = 0; call < 3; call += 1) {
      const message = await refusal(handler(download("ssh_credentials"), wrapper() as never, config, context()));
      expect(message).toBe(attachmentDownloadDeniedMessage("ssh_credentials"));
    }
    expect(fake.chainReads()).toHaveLength(1);
    expect(fake.attachmentRequests()).toEqual([]);
  });

  it("does not keep a failed read: the next call reads again", async () => {
    let failing = true;
    const fake = fakeClient({
      metadata: ownedBy("incident"),
      chain: () => {
        if (failing) throw new Error("upstream down");
        return undefined;
      },
    });
    const wrapper = () =>
      createCachedServiceNowOperations(fake.client as never, "attach-scope-3", { ttlMs: 60_000, smallReadBytes: 0 });
    expect(await refusal(handler(download("incident"), wrapper() as never, config, context()))).toBe(
      attachmentDownloadUnconfirmedMessage("incident")
    );
    failing = false;
    expect((await handler(download("incident"), wrapper() as never, config, context())).isError).toBeUndefined();
  });
});

describe("through the dispatcher", () => {
  const open: PolicyHarness[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((entry) => entry.close()));
  });
  async function connect(options: Partial<Parameters<typeof connectPolicyHarness>[0]> & { owner?: string } = {}) {
    const { owner, ...rest } = options;
    const harness = await connectPolicyHarness({
      tableAccess: { readTables: ["*"], writeTables: ["*"], targets: [] },
      lookup: LOOKUP,
      respond: (request) =>
        request.path === `/api/now/attachment/${ATTACHMENT_ID}`
          ? { result: ownedBy(owner ?? "incident") }
          : undefined,
      ...rest,
    });
    open.push(harness);
    return harness;
  }
  const attachmentRequests = (harness: PolicyHarness) =>
    harness.requests.filter((request) => request.path.startsWith("/api/now/attachment"));

  it.each(["sys_certificate", "zz_yysys_certificate", "SYS_PROPERTIES", "sys_auth_profile_basic", "oauth_entity", "sys_user_token"])(
    "refuses a download on %s at the plan: no client, no request",
    async (table) => {
      const harness = await connect();
      const result = await harness.call("sn_attach", download(table));
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Table access was denied by policy");
      expect(textOf(result)).toContain("does not download attachments owned by table");
      expect(textOf(result)).toContain("so no grant allows it");
      expect(harness.getClient).not.toHaveBeenCalled();
      expect(harness.requests).toEqual([]);
      expect(harness.records.at(-1)).toMatchObject({ outcome: "policy_rejected", reason: "table_access_denied" });
    }
  );

  it("refuses it when the profile names the table with the grant that would otherwise allow it", async () => {
    const harness = await connect({
      tableAccess: {
        readTables: ["sys_attachment", "sys_certificate"],
        targets: ["sys_attachment", "sys_certificate"].map((table) => ({
          table,
          kind: "canonical" as const,
          tools: ["sn_attach"],
          closureComplete: true as const,
          relatedTables: [table],
        })),
      },
    });
    const result = await harness.call("sn_attach", download("sys_certificate"));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("so no grant allows it");
    expect(harness.requests).toEqual([]);
  });

  it("refuses a descendant after one chain read and before any attachment request", async () => {
    const harness = await connect({ owner: "ssh_credentials" });
    const result = await harness.call("sn_attach", download("ssh_credentials"));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(attachmentDownloadDeniedMessage("ssh_credentials"));
    expect(harness.requests.map((request) => request.path)).toEqual(["/api/now/table/sys_db_object"]);
    expect(attachmentRequests(harness)).toEqual([]);
    expect(harness.records.at(-1)).toMatchObject({ outcome: "policy_rejected", reason: "table_access_denied" });
  });

  it("refuses a table whose chain cannot be confirmed, and says how to opt out", async () => {
    const harness = await connect({ owner: "u_no_such_table" });
    const result = await harness.call("sn_attach", download("u_no_such_table"));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("could not confirm which tables");
    expect(attachmentRequests(harness)).toEqual([]);
    expect(harness.records.at(-1)).toMatchObject({ outcome: "policy_rejected", reason: "table_access_denied" });
  });

  it('refuses a descendant under "not_required" when its chain can be read: one read, no attachment request', async () => {
    const harness = await connect({ owner: "ssh_credentials", fieldTypes: { dictionary: "not_required" } });
    const result = await harness.call("sn_attach", download("ssh_credentials"));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(attachmentDownloadDeniedMessage("ssh_credentials"));
    expect(harness.requests.map((request) => request.path)).toEqual(["/api/now/table/sys_db_object"]);
    expect(harness.records.at(-1)).toMatchObject({ outcome: "policy_rejected" });
  });

  it('under "not_required" falls back to the name check when the chain cannot be read, and refuses a name match at the plan', async () => {
    const harness = await connect({
      owner: "incident",
      fieldTypes: { dictionary: "not_required" },
      respond: (request) =>
        request.path === "/api/now/table/sys_db_object"
          ? { data: { error: {} }, status: 403, headers: new Headers() }
          : request.path === `/api/now/attachment/${ATTACHMENT_ID}`
            ? { result: ownedBy("incident") }
            : undefined,
    });
    const allowed = await harness.call("sn_attach", download("incident"));
    expect(allowed.isError, textOf(allowed)).toBeUndefined();
    harness.requests.length = 0;
    const refused = await harness.call("sn_attach", download("sys_certificate"));
    expect(refused.isError).toBe(true);
    expect(harness.requests).toEqual([]);
  });

  it("refuses under the default setting when the chain cannot be read", async () => {
    const harness = await connect({
      owner: "incident",
      respond: (request) =>
        request.path === "/api/now/table/sys_db_object"
          ? { data: { error: {} }, status: 403, headers: new Headers() }
          : undefined,
    });
    const result = await harness.call("sn_attach", download("incident"));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("could not confirm which tables");
    expect(attachmentRequests(harness)).toEqual([]);
  });

  it("downloads an ordinary attachment with one chain read, lists and uploads without any", async () => {
    const harness = await connect();
    const downloaded = await harness.call("sn_attach", download("incident"));
    expect(downloaded.isError, textOf(downloaded)).toBeUndefined();
    expect(harness.requests.map((request) => request.path)).toEqual([
      "/api/now/table/sys_db_object",
      `/api/now/attachment/${ATTACHMENT_ID}`,
      `/api/now/attachment/${ATTACHMENT_ID}/file`,
    ]);
    harness.requests.length = 0;
    const listed = await harness.call("sn_attach", { action: "list", table: "incident", sys_id: SYS_ID });
    expect(listed.isError, textOf(listed)).toBeUndefined();
    const uploaded = await harness.call("sn_attach", {
      action: "upload",
      table: "incident",
      sys_id: SYS_ID,
      file_name: "a.txt",
      content_base64: "YQ==",
    });
    expect(uploaded.isError, textOf(uploaded)).toBeUndefined();
    expect(harness.requests.every((request) => request.path.startsWith("/api/now/attachment"))).toBe(true);
  });

  it("downloads a media-field attachment whose chain is clean", async () => {
    const harness = await connect({ owner: "zz_yydb_image" });
    const result = await harness.call("sn_attach", download("zz_yydb_image"));
    expect(result.isError, textOf(result)).toBeUndefined();
  });

  it("list and upload on a credential table are not refused by this check", async () => {
    const harness = await connect();
    const listed = await harness.call("sn_attach", { action: "list", table: "sys_certificate", sys_id: SYS_ID });
    expect(listed.isError, textOf(listed)).toBeUndefined();
  });
});
