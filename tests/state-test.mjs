/**
 * Moventum Escapement — 状态机迁移矩阵测试。
 *
 * node tests/state-test.mjs
 *
 * 8×8 全矩阵逐一断言：合法迁移通过，非法迁移抛 TransferError。
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { TRANSITIONS, transfer, canTransfer, isTerminal, isCrashable, TransferError } from "../src/escapement/state.ts";

const ALL_STATES = Object.keys(TRANSITIONS);

describe("T3: Escapement 状态机", () => {
  test("迁移矩阵：合法通过，非法抛 TransferError", () => {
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

  test("canTransfer 与 transfer 一致", () => {
    for (const from of ALL_STATES) {
      for (const to of ALL_STATES) {
        assert.equal(canTransfer(from, to), TRANSITIONS[from].includes(to));
      }
    }
  });

  test("终态不可迁移", () => {
    for (const state of ALL_STATES) {
      if (isTerminal(state)) {
        for (const to of ALL_STATES) {
          assert.throws(() => transfer(state, to), TransferError);
        }
      }
    }
  });

  test("崩溃可恢复集合", () => {
    assert.ok(isCrashable("new"));
    assert.ok(isCrashable("running"));
    assert.ok(isCrashable("unknown"));
    assert.ok(!isCrashable("waiting"));  // waiting 不算崩溃可恢复
    assert.ok(!isCrashable("success"));
    assert.ok(!isCrashable("error"));
    assert.ok(!isCrashable("canceled"));
  });

  test("waiting → running 恢复链", () => {
    // running → waiting（HITL 审批拦截）
    let status = transfer("running", "waiting");
    assert.equal(status, "waiting");

    // waiting → running（审批通过恢复）
    status = transfer(status, "running");
    assert.equal(status, "running");

    // running → success（完成）
    status = transfer(status, "success");
    assert.equal(status, "success");
    assert.ok(isTerminal(status));
  });

  test("crashed → running 断点恢复", () => {
    let status = transfer("running", "crashed");
    assert.equal(status, "crashed");
    // crashed 不在 CRASHABLE（那是 new/running/unknown 的集合，表示"可能崩溃"）
    assert.ok(!isCrashable(status));

    status = transfer(status, "running");
    assert.equal(status, "running");
  });

  test("waiting → canceled 用户拒绝", () => {
    let status = transfer("running", "waiting");
    status = transfer(status, "canceled");
    assert.equal(status, "canceled");
    assert.ok(isTerminal(status));
  });
});
