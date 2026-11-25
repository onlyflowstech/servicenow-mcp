/**
 * A cancelled request during the attachment owner's chain read is a
 * cancellation, not a refusal, and no attachment request follows it.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/client.js", async (original) => ({
  ...(await original<typeof import("../src/client.js")>()),
  isServiceNowRequestCancellation: (error: unknown) =>
    error instanceof Error && error.name === "TestCancellation",
}));

import type { ServiceNowClient } from "../src/client.js";
import type { ServiceNowConfig } from "../src/config.js";
import type { ExecutionContext } from "../src/execution-context.js";
import { TablePolicyError } from "../src/table-policy.js";
import { handler } from "../src/tools/attach.js";

const RECORD_ID = "1".repeat(32);
const ATTACHMENT_ID = "2".repeat(32);

describe("sn_attach download: cancellation during the owner's chain read", () => {
  it("rethrows the cancellation and makes no attachment request", async () => {
    const cancellation = Object.assign(new Error("cancelled"), { name: "TestCancellation" });
    const getWithMeta = vi.fn(async () => {
      throw cancellation;
    });
    const get = vi.fn();
    const getRaw = vi.fn();
    const client = { get, getWithMeta, getRaw } as unknown as ServiceNowClient;
    const context = { effectivePolicy: { fieldTypes: { dictionary: "required" } } } as unknown as ExecutionContext;

    const outcome = await handler(
      { action: "download", table: "incident", sys_id: RECORD_ID, attachment_sys_id: ATTACHMENT_ID },
      client,
      {} as ServiceNowConfig,
      context
    ).then(
      () => undefined,
      (error: unknown) => error
    );

    expect(outcome).toBe(cancellation);
    expect(outcome).not.toBeInstanceOf(TablePolicyError);
    expect(getWithMeta).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(getRaw).not.toHaveBeenCalled();
  });
});
