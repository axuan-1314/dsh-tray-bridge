// test/restart-intent.test.mjs —— 「重启」意图生命周期护航（desktop-bridge/restart-intent.js）。
//
// 背景（2026-11-15 对抗复查坐实）：官方 before-quit 一律先拦截再确认，取消的退出
// 到不了 will-quit；Electron 的 app.relaunch() 登记无撤销 API、多次登记还会叠加成
// 多实例。所以壳内 bridge 的「重启」= 点击时只武装意图，will-quit 时消费并登记
// relaunch；确认被取消 → 意图过期作废。这里用假钟把全部路径校验。

import test from "node:test";
import assert from "node:assert/strict";

import { createRestartIntent, RESTART_INTENT_WINDOW_MS } from "../bridge/restart-intent.js";

/** 手推假钟：setTimeout 只登记不触发，advance 按到期时点排序依次触发。 */
function fakeClock() {
  const jobs = [];
  let now = 0;
  return {
    setTimeoutFn(fn, ms) {
      const job = { fn, at: now + ms };
      jobs.push(job);
      return job;
    },
    clearTimeoutFn(job) {
      const at = jobs.indexOf(job);
      if (at !== -1) jobs.splice(at, 1);
    },
    pendingCount: () => jobs.length,
    advance(ms) {
      now += ms;
      let fired = true;
      while (fired) {
        fired = false;
        for (const job of [...jobs]) {
          if (job.at <= now) {
            jobs.splice(jobs.indexOf(job), 1);
            job.fn();
            fired = true;
          }
        }
      }
    },
  };
}

function makeIntent(clock, windowMs = RESTART_INTENT_WINDOW_MS) {
  let expired = 0;
  const intent = createRestartIntent({
    windowMs,
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
    onExpire: () => {
      expired += 1;
    },
  });
  return { intent, expiredCount: () => expired };
}

test("① arm → consume true（重启意图在 will-quit 兑现）；consume 一次性", () => {
  const clock = fakeClock();
  const { intent } = makeIntent(clock);
  assert.equal(intent.isPending(), false);
  intent.arm();
  assert.equal(intent.isPending(), true);
  assert.equal(intent.consume(), true);
  assert.equal(intent.consume(), false, "消费即清：二次 will-quit 不得再 relaunch（叠加多实例）");
  assert.equal(intent.isPending(), false);
});

test("② 确认被取消（到不了 will-quit）→ 窗口到期作废 + onExpire 恰好一次", () => {
  const clock = fakeClock();
  const { intent, expiredCount } = makeIntent(clock, 1000);
  intent.arm();
  clock.advance(999);
  assert.equal(intent.isPending(), true, "窗口内仍有效（用户还在确认弹窗前）");
  clock.advance(1);
  assert.equal(intent.isPending(), false, "过期后意图作废：残留 flag 不会把下次退出变重启");
  assert.equal(expiredCount(), 1);
  assert.equal(intent.consume(), false, "过期后迟到的 will-quit 不 relaunch");
});

test("③ consume 清定时器：兑现后窗口到期不再触发 onExpire", () => {
  const clock = fakeClock();
  const { intent, expiredCount } = makeIntent(clock, 1000);
  intent.arm();
  assert.equal(intent.consume(), true);
  clock.advance(5000);
  assert.equal(expiredCount(), 0);
  assert.equal(clock.pendingCount(), 0, "定时器已摘，无悬挂回调");
});

test("④ 重复 arm 重置窗口（双击重启不缩短有效期、不叠加定时器）", () => {
  const clock = fakeClock();
  const { intent, expiredCount } = makeIntent(clock, 1000);
  intent.arm();
  clock.advance(600);
  intent.arm();
  assert.equal(clock.pendingCount(), 1, "旧定时器被清，不叠加");
  clock.advance(400);
  assert.equal(intent.isPending(), true, "第一个原到期点上意图仍有效（窗口已重置）");
  clock.advance(600);
  assert.equal(intent.isPending(), false);
  assert.equal(expiredCount(), 1);
});

test("⑤ 没 arm 过的 consume=false：普通退出（托盘「退出」/关机）绝不 relaunch", () => {
  const clock = fakeClock();
  const { intent } = makeIntent(clock);
  assert.equal(intent.consume(), false);
});

test("⑥ windowMs 非法回退缺省；RESTART_INTENT_WINDOW_MS 钉 15s", () => {
  assert.equal(RESTART_INTENT_WINDOW_MS, 15000);
  const clock = fakeClock();
  const { intent } = makeIntent(clock, 0);
  intent.arm();
  clock.advance(14999);
  assert.equal(intent.isPending(), true);
  clock.advance(1);
  assert.equal(intent.isPending(), false);
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2026-12-17 核心缺陷 C1：用户点「重启」但取消官方确认后，意图在窗口内仍残留；
// 此时点官方「退出」会被 will-quit 的 consume() 变成重启。disarm() 提供同步取消口。
// ═══════════════════════════════════════════════════════════════════════════════

test("⑦ disarm：取消重启意图并清定时器，不触发 onExpire；空闲态返回 false 不建定时器", () => {
  const clock = fakeClock();
  const { intent, expiredCount } = makeIntent(clock, 1000);

  assert.equal(intent.disarm(), false, "未武装时 disarm 返回 false");
  assert.equal(clock.pendingCount(), 0, "空闲态 disarm 不创建定时器");

  intent.arm();
  assert.equal(intent.isPending(), true);
  assert.equal(clock.pendingCount(), 1);
  assert.equal(intent.disarm(), true, "返回取消前的 pending 布尔值");
  assert.equal(intent.isPending(), false, "disarm 立即取消 pending");
  assert.equal(intent.consume(), false, "disarm 后 consume=false");
  assert.equal(clock.pendingCount(), 0, "disarm 清掉定时器");
  clock.advance(1000);
  assert.equal(expiredCount(), 0, "disarm 不触发 onExpire");

  intent.arm();
  assert.equal(intent.isPending(), true, "disarm 后再次 arm 正常工作");
  assert.equal(clock.pendingCount(), 1);
  clock.advance(1000);
  assert.equal(intent.isPending(), false);
  assert.equal(expiredCount(), 1, "再次 arm 正常到期触发 onExpire 恰好一次");
});

test("⑧ disarm 后 consume=false：取消后马上点官方退出不会变成重启", () => {
  const clock = fakeClock();
  const { intent, expiredCount } = makeIntent(clock, 1000);
  intent.arm(); // 点「重启」：只武装意图，等官方确认
  intent.disarm(); // 确认被取消（或点官方退出时 beforeQuit 同步 disarm）
  assert.equal(intent.isPending(), false);
  assert.equal(intent.consume(), false, "残留意图已消：will-quit 不得把「退出」变成「重启」");
  clock.advance(1000);
  assert.equal(expiredCount(), 0, "disarm 路径不触发 onExpire");
  assert.equal(clock.pendingCount(), 0, "无悬挂定时器");
});
