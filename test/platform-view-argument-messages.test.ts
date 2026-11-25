/**
 * Test-worker coverage: every argument problem of `sn_platform_view` through
 * the real dispatcher and the production module, each with its own sentence
 * (no "conflicting resource state"), the value the caller sent never echoed,
 * the call refused before any read, a conflict category with correction
 * advice, and every sentence one line of printable ASCII of at most 300
 * characters. Plus the sentence builder over every view and every argument
 * name the tool has: no name of the tool's own is ever replaced.
 * Synthetic data only.
 */
import { describe, expect, it } from "vitest";

import {
  PLATFORM_VIEWS,
  PLATFORM_VIEW_ALL_TABLES,
  PLATFORM_VIEW_SELECTORS,
  platformViewArgumentMessage,
  platformViewInputSchema,
  type PlatformView,
} from "../src/tools/platform-view-contracts.js";
import { harness, readPolicy, recordingInstance, textOf } from "./platform-view-harness.js";

const SYS_ID = "0123456789abcdef0123456789abcdef";
const CANARY = "CANARY-VALUE-MUST-NOT-RETURN";

interface Case {
  readonly label: string;
  readonly args: Record<string, unknown>;
  readonly message: string;
}

/** Every problem the tool can name, as a call that reaches it. Values are canaries where the schema takes text. */
const CASES: readonly Case[] = [
  { label: "a selector the view does not take", args: { view: "update_sets", upgrade: "latest" }, message: 'view "update_sets" does not take upgrade; it takes: state, name_contains, application, updated_since, batch_root, limit, offset, max_response_bytes.' },
  { label: "several selectors the view does not take", args: { view: "batch", update_set: SYS_ID, state: "complete", name_contains: CANARY }, message: 'view "batch" does not take state, name_contains; it takes: update_set, limit, offset, max_response_bytes.' },
  { label: "five selectors the view does not take", args: { view: "update_set", update_set: SYS_ID, state: "complete", name_contains: "x", application: "global", updated_since: "2026-01-01", batch_root: SYS_ID }, message: 'view "update_set" does not take state, name_contains, application, updated_since and 1 more; it takes: update_set, limit, offset, max_response_bytes.' },
  { label: "the changes view's selector on update_sets", args: { view: "update_sets", update_set: SYS_ID }, message: 'view "update_sets" does not take update_set; it takes: state, name_contains, application, updated_since, batch_root, limit, offset, max_response_bytes.' },
  { label: "a text selector empty once escaped", args: { view: "update_sets", name_contains: "^" }, message: '"name_contains" is empty once escaped.' },
  { label: "an update_set empty once escaped", args: { view: "update_set", update_set: "^^" }, message: '"update_set" is empty once escaped.' },
  { label: "an upgrade that is neither latest nor a sys_id", args: { view: "upgrade_skipped", upgrade: CANARY }, message: '"upgrade" must be "latest" or a 32-character sys_id.' },
  { label: "a scan result that is neither latest nor a sys_id", args: { view: "scan_findings", result: CANARY }, message: '"result" must be "latest" or a 32-character sys_id.' },
  { label: "an updated_since that is not a stored UTC time", args: { view: "update_sets", updated_since: CANARY }, message: '"updated_since" must be "YYYY-MM-DD" or "YYYY-MM-DD HH:MM:SS" (UTC).' },
  { label: "a state the update_sets view does not have", args: { view: "update_sets", state: CANARY }, message: 'state for view "update_sets" must be one of in progress, complete, ignore.' },
  { label: "a state the remote_update_sets view does not have", args: { view: "remote_update_sets", state: CANARY }, message: 'state for view "remote_update_sets" must be one of ' },
  { label: "a source_table that is not a table name", args: { view: "scan_findings", source_table: CANARY }, message: '"source_table" must be a table name.' },
  { label: "an application that is neither global nor a scope sys_id", args: { view: "update_sets", application: CANARY }, message: '"application" must be "global" or a 32-character scope sys_id.' },
  { label: "a disposition outside the skipped set", args: { view: "upgrade_skipped", disposition: 7 }, message: 'disposition for view "upgrade_skipped" must be one of 4, 9, 10, 11, 104.' },
  { label: "the update_set view with no selector", args: { view: "update_set" }, message: 'view "update_set" needs update_set.' },
  { label: "the batch view with no selector", args: { view: "batch" }, message: 'view "batch" needs update_set.' },
  { label: "the changes view with no selector", args: { view: "changes" }, message: 'view "changes" needs exactly one of update_set, remote_update_set.' },
  { label: "the changes view with both selectors", args: { view: "changes", update_set: SYS_ID, remote_update_set: SYS_ID }, message: 'view "changes" needs exactly one of update_set, remote_update_set.' },
  { label: "a payload with no change", args: { view: "changes", update_set: SYS_ID, payload: true }, message: "payload: true needs change." },
  { label: "problems with no remote update set", args: { view: "remote_update_sets", problems: true }, message: "problems: true needs remote_update_set." },
  { label: "the evaluate view with no selector", args: { view: "evaluate" }, message: 'view "evaluate" needs exactly one of update_set, batch_root, remote_update_set.' },
  { label: "the evaluate view with two selectors", args: { view: "evaluate", update_set: SYS_ID, batch_root: SYS_ID }, message: 'view "evaluate" needs exactly one of update_set, batch_root, remote_update_set.' },
  { label: "a batch root with include_children false", args: { view: "evaluate", batch_root: SYS_ID, include_children: false }, message: "batch_root includes its descendants, so include_children cannot be false with it." },
];

describe("every sn_platform_view argument problem, through the dispatcher", () => {
  for (const { label, args, message } of CASES) {
    it(`${label}: its own sentence, no value, no read`, async () => {
      const instance = recordingInstance();
      const { call } = await harness(instance.ops, { tableAccess: readPolicy(PLATFORM_VIEW_ALL_TABLES) });
      const result = await call(args);
      const text = textOf(result);
      expect(result.isError, text).toBe(true);
      expect(text).toContain(`${message}`);
      expect(text).toContain("Error category: conflict. Retry after correcting the request or configuration.");
      expect(text).not.toContain("conflicting resource state");
      expect(text).not.toContain(CANARY);
      expect(text).not.toContain("Invalid sn_platform_view arguments");
      // The sentence, up to the category tail, is one short line of printable ASCII.
      const sentence = text.split(" Error category:")[0]!.replace(/^ERROR: /u, "");
      expect(sentence.length).toBeLessThanOrEqual(300);
      expect(sentence).toMatch(/^[\x20-\x7e]+$/u);
      // Refused before any read: an argument problem needs nothing from the instance.
      expect(instance.calls.map((call) => call.path)).toEqual([]);
    });
  }
});

describe("the sentence builder over every view and every argument the tool has", () => {
  const argumentNames = Object.keys(platformViewInputSchema.shape).filter((key) => key !== "view");

  it("never replaces a name of the tool's own (a name is replaced only when it is not one)", () => {
    for (const view of PLATFORM_VIEWS) {
      const taken = platformViewArgumentMessage({ kind: "not_taken", view, arguments: argumentNames as never });
      expect(taken, view).not.toContain("an argument");
      expect(taken.startsWith(`view "${view}" does not take `), view).toBe(true);
      for (const selector of PLATFORM_VIEW_SELECTORS[view]) expect(taken, `${view} ${selector}`).toContain(selector);
      expect(platformViewArgumentMessage({ kind: "needs", view, argument: "update_set" }), view).not.toContain("an argument");
    }
    for (const argument of argumentNames) {
      for (const kind of ["empty", "not_sys_id", "not_scope", "not_utc_time", "not_table_name"] as const) {
        const text = platformViewArgumentMessage({ kind, argument } as never);
        expect(text, `${kind} ${argument}`).toContain(`"${argument}"`);
        expect(text, `${kind} ${argument}`).not.toContain("an argument");
      }
      expect(platformViewArgumentMessage({ kind: "flag_needs", argument, needs: "update_set" } as never)).not.toContain("an argument");
    }
  });

  it("keeps every sentence for every view within 300 printable ASCII characters", () => {
    for (const view of PLATFORM_VIEWS as readonly PlatformView[]) {
      const sentences = [
        platformViewArgumentMessage({ kind: "not_taken", view, arguments: argumentNames as never }),
        platformViewArgumentMessage({ kind: "bad_state", view }),
        platformViewArgumentMessage({ kind: "needs", view, argument: "update_set" }),
        platformViewArgumentMessage({ kind: "needs_one_of", view, arguments: ["update_set", "batch_root", "remote_update_set"] }),
        platformViewArgumentMessage({ kind: "not_one_of_numbers", view, argument: "disposition", allowed: [4, 9, 10, 11, 104] }),
      ];
      for (const sentence of sentences) {
        expect(sentence.length, sentence).toBeLessThanOrEqual(300);
        expect(sentence).toMatch(/^[\x20-\x7e]+$/u);
      }
    }
  });

  it("lists the offenders four at most, then counts the rest, and always lists the view's whole allowed set", () => {
    const text = platformViewArgumentMessage({ kind: "not_taken", view: "batch", arguments: argumentNames as never });
    const offenders = /does not take (.*?); it takes:/u.exec(text)![1]!;
    expect(offenders.split(", ").length).toBeLessThanOrEqual(4);
    expect(offenders).toMatch(/ and \d+ more$/u);
    expect(text).toContain("it takes: update_set, limit, offset, max_response_bytes.");
  });
});
