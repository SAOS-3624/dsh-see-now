/**
 * latest.test.mjs — `see_now({action:"latest"})` 的语义守卫（issue #83）。
 *
 * 它要解决的是"想确认这句话到底显示没有"：
 *
 *   - `peek` 在刚开窗/刚发完时回"手上还没有画面"，而 `watch` 可能要等十几秒；
 *   - 自检和回归要的是"给我一张能看的图，我不在乎它有多旧"。
 *
 * 所以这里守四件事：
 *   ① `latest()` 在队列空、但刚交付过一张时，仍拿得到那张（`peek` 拿不到）；
 *   ② 不弹队列、不消耗：调完 `latest` 之后 `take()` 还是拿到同一张；
 *   ③ 队列里有更新的就跟着更新，不会一直退回旧的；
 *   ④ 一张都没出过时是 `null`（不能凭空造图）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createPipeline } from '../src/pipeline.js';

const W = 160;
const H = 90;

/** 底色 + 一个随 f 移动的方块：画面在动，但不是整屏换场景 */
function frame(f) {
  const buf = Buffer.alloc(W * H * 3);
  for (let i = 0; i < buf.length; i += 3) {
    buf[i] = 40; buf[i + 1] = 60; buf[i + 2] = 90;
  }
  const bx = (f * 9) % (W - 24);
  for (let y = 10; y < 40; y += 1) {
    for (let x = bx; x < bx + 24; x += 1) {
      const i = (y * W + x) * 3;
      buf[i] = 250; buf[i + 1] = 240; buf[i + 2] = 230;
    }
  }
  return buf;
}

function run(n, opts = {}) {
  const p = createPipeline({
    width: W, height: H, fps: 12, maxWaitSec: 1e9, silentFloorSec: 1e9, ...opts,
  });
  for (let i = 0; i < n; i += 1) p.push({ t: i * 0.08, buf: frame(i) });
  p.finish();
  return p;
}

test('一张都没出过时 latest 是 null（不造图）', () => {
  const p = createPipeline({ width: W, height: H, fps: 12, maxWaitSec: 1e9, silentFloorSec: 1e9 });
  assert.equal(p.latest(), null);
});

test('刚交付完（队列已空）latest 仍给得出那一张，peek 给不出', () => {
  const p = run(30);
  const taken = p.take();
  assert.ok(taken, '30 帧应该出过一张');
  assert.equal(p.peek(), null, '队列已经空了：peek 语义就是"没有此刻的图"');
  const last = p.latest();
  assert.ok(last, 'latest 要能拿到刚交付的那张');
  assert.equal(last.from, taken.from);
  assert.equal(last.to, taken.to);
});

test('latest 不消耗：调完之后 take 拿到的还是同一张', () => {
  const p = run(30);
  const a = p.latest();
  const b = p.latest();
  assert.equal(a.from, b.from);
  const taken = p.take();
  assert.equal(taken.from, a.from, 'latest 不该把图从队列里取走');
});

test('队列里有更新的一张时，latest 跟着更新而不是一直退回旧的', () => {
  const p = run(30);
  const first = p.take();
  // 再喂一段，逼出第二张
  for (let i = 30; i < 90; i += 1) p.push({ t: i * 0.08, buf: frame(i + 40) });
  p.finish();
  const last = p.latest();
  assert.ok(last, '第二张应该出来了');
  assert.ok(last.to >= first.to, `latest 必须等于/新于已交付的那张（${last.to} vs ${first.to}）`);
});
