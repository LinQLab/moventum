/**
 * Moventum Escapement — state machine transition matrix tests.
 *
 * node tests/state-test.mjs
 *
 * Full 8×8 matrix asserted one by one: legal transitions pass, illegal ones throw TransferError.
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { TRANSITIONS, transfer, canTransfer, isTerminal, isCrashable, TransferError } from "../src/escapement/state.ts";

const ALL_STATES = Object.keys(TRANSITIONS);

describe("T3: Escapement state machine", () => {
  test("transition matrix: legal passes, illegal throws TransferError", () => {
    for (const from of ALL_STATES) {
      for (const to of ALL_STATES) {
        const allowed = TRANSITIONS[from].includes(to);
        if (allowed) {
          assert.equal(transfer(from, to), to, `${from} → ${to} should succeed`);
        } else {
          assert.throws(
            () => transfer(from, to),
            (err) => {
              assert.ok(err instanceof TransferError);
              assert.equal(err.from, from);
              assert.equal(err.to, to);
              assert.deepEqual(err.allowed, TRANSITIONS[from]);
              return true;
            },
            `${from} → ${to} should throw TransferError`,
          );
        }
      }
    }
  });

  test("canTransfer agrees with transfer", () => {
    for (const from of ALL_STATES) {
      for (const to of ALL_STATES) {
        assert.equal(canTransfer(from, to), TRANSITIONS[from].includes(to));
      }
    }
  });

  test("terminal states cannot transition", () => {
    for (const state of ALL_STATES) {
      if (isTerminal(state)) {
        for (const to of ALL_STATES) {
          assert.throws(() => transfer(state, to), TransferError);
        }
      }
    }
  });

  test("crash-recoverable set", () => {
    assert.ok(isCrashable("new"));
    assert.ok(isCrashable("running"));
    assert.ok(isCrashable("unknown"));
    assert.ok(!isCrashable("waiting"));  // waiting does not count as crash-recoverable
    assert.ok(!isCrashable("success"));
    assert.ok(!isCrashable("error"));
    assert.ok(!isCrashable("canceled"));
  });

  test("waiting → running recovery chain", () => {
    // running → waiting (HITL approval interception)
    let status = transfer("running", "waiting");
    assert.equal(status, "waiting");

    // waiting → running (approved and resumed)
    status = transfer(status, "running");
    assert.equal(status, "running");

    // running → success (completed)
    status = transfer(status, "success");
    assert.equal(status, "success");
    assert.ok(isTerminal(status));
  });

  test("crashed → running checkpoint recovery", () => {
    let status = transfer("running", "crashed");
    assert.equal(status, "crashed");
    // crashed is not in CRASHABLE (that set is new/running/unknown, meaning "may have crashed")
    assert.ok(!isCrashable(status));

    status = transfer(status, "running");
    assert.equal(status, "running");
  });

  test("waiting → canceled on user denial", () => {
    let status = transfer("running", "waiting");
    status = transfer(status, "canceled");
    assert.equal(status, "canceled");
    assert.ok(isTerminal(status));
  });
});
