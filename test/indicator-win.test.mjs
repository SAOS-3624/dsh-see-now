/**
 * indicator-win.test.mjs — Windows 区域标识的**几何**守卫。
 *
 * 这条功能唯一的正确性判据是"框不压进采集区"：一旦压进去，每张宫格图都带一条边
 * （既占 token 又干扰模型），而用户看不出是框的问题。所以这里不测窗口，只测几何：
 *
 *   ① 逻辑 → 物理要乘 dpi/96（150% 下少乘就是"框小一圈、压在采集区里"）；
 *   ② 四条边与采集矩形**不相交**（贴边可以，重叠不行）；
 *   ③ 四条边首尾相接、不漏角；
 *   ④ 非法输入不炸（宽 0 / 负数 / 缺字段）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { barsAround, EDGE_WIN, overlaps, physicalRect } from '../src/indicator-win.js';

test('physicalRect: region 本来就是物理像素，**不许再乘 dpi/96**', () => {
  // 150% 缩放的机器上，region 是 1000 宽，抓屏就是 1000 宽；
  // 再乘 1.5 会让框跑到右下角 1.5 倍的位置（看着像"框乱飞"）。
  assert.deepEqual(physicalRect({ x: 100, y: 80, w: 1200, h: 800 }),
    { x: 100, y: 80, w: 1200, h: 800 });
});

test('physicalRect: 小数取整，缺字段/负数不炸，宽高至少 1', () => {
  const r = physicalRect({});
  assert.equal(r.w, 1);
  assert.equal(r.h, 1);
  assert.equal(physicalRect({ x: -5, y: -5, w: 0, h: -3 }).w, 1);
  assert.deepEqual(physicalRect({ x: 10.4, y: 20.6, w: 30.5, h: 40.5 }),
    { x: 10, y: 21, w: 31, h: 41 });
});

test('barsAround: 四条边一个都不许压进采集矩形（这是"框不进帧"的全部依据）', () => {
  const rect = physicalRect({ x: 100, y: 80, w: 1200, h: 800 });
  for (const b of barsAround(rect, EDGE_WIN)) {
    assert.equal(overlaps(b, rect), false, `${b.side} 压进采集区了：${JSON.stringify(b)} vs ${JSON.stringify(rect)}`);
  }
});

test('barsAround: 四条边首尾相接，四角不漏', () => {
  const rect = { x: 0, y: 0, w: 100, h: 60 };
  const [top, bottom, left, right] = barsAround(rect, 10);
  // 上边和左边在左上角相接：top.x === left.x，top.y + top.h === left.y
  assert.equal(top.x, left.x);
  assert.equal(top.y + top.h, left.y);
  // 上边横跨整个宽度（含两个角的宽度）
  assert.equal(top.w, rect.w + 20);
  // 下边紧接矩形底边
  assert.equal(bottom.y, rect.y + rect.h);
  assert.equal(bottom.x, top.x);
  // 右边紧贴矩形右边
  assert.equal(right.x, rect.x + rect.w);
  assert.equal(right.h, rect.h);
});

test('barsAround: 负坐标（副屏在左侧）也能算，且仍不相交', () => {
  const rect = { x: -1920, y: 0, w: 1920, h: 1080 };
  for (const b of barsAround(rect, EDGE_WIN)) {
    assert.equal(overlaps(b, rect), false, `${b.side} 压进采集区`);
  }
});

/* ---------------------------------------------------------------- 全屏模式裁剪（#77） */

test('全屏 + inset：crop 排在 scale 前，参数按物理像素算', async () => {
  const { captureArgs } = await import('../src/capture.js');
  const args = captureArgs({
    source: { kind: 'screen', inset: 26 }, width: 800, height: 450, fps: 12,
    ffmpegPath: 'ffmpeg', engine: 'gdigrab', platform: 'win32',
  });
  const vf = args[args.indexOf('-vf') + 1];
  assert.match(vf, /crop=iw-52:ih-52:26:26,scale=800:450/,
    `裁剪必须缩进 26px 且排在 scale 前面，实际：${vf}`);
});

test('全屏 + 无 inset：参数里没有 crop（不影响既有全屏采集）', async () => {
  const { captureArgs } = await import('../src/capture.js');
  const args = captureArgs({
    source: { kind: 'screen' }, width: 800, height: 450, fps: 12,
    ffmpegPath: 'ffmpeg', engine: 'gdigrab', platform: 'win32',
  });
  const vf = args[args.indexOf('-vf') + 1];
  assert.equal(vf.includes('crop='), false, `不该有 crop：${vf}`);
});

test('区域源带 inset 也不裁：框在采集矩形外沿，裁了反而丢画面', async () => {
  const { captureArgs } = await import('../src/capture.js');
  const args = captureArgs({
    source: { kind: 'screen', inset: 26, region: { x: 10, y: 10, w: 200, h: 100 } },
    width: 800, height: 450, fps: 12, ffmpegPath: 'ffmpeg', engine: 'gdigrab', platform: 'win32',
  });
  const vf = args[args.indexOf('-vf') + 1];
  assert.equal(vf.includes('crop='), false, `区域源不该被裁：${vf}`);
});
