import test from 'node:test';
import assert from 'node:assert/strict';

import { createScorer, estimateScroll, estimateTranslation, SCAN_H, SCAN_W } from '../src/cuts.js';
import { createPipeline } from '../src/pipeline.js';

const width = SCAN_W;
const height = SCAN_H;
const fps = 12;
const row = width * 3;

function document(seed, length = row * (height + 24)) {
  return Buffer.from(Array.from({ length }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 24;
  }));
}

function viewport(page, y = 0) {
  return page.subarray(y * row, (y + height) * row);
}

function grid(rgb, w = width, h = height) {
  return createScorer({ width: w, height: h })(rgb).hsv;
}

function run(frames, options = {}) {
  const p = createPipeline({ width, height, fps, queueDepth: 0, audioStrip: false,
    region: { w: width, h: height }, maxFrames: 1,
    // 功能测试显式开启，默认配置单独验证。
    trackMotion: true, ...options });
  frames.forEach((buf, i) => p.push({ buf, t: i / fps }));
  return { ...p.finish(), log: p.log };
}

const page = document(42);
const start = viewport(page);
const scrolled = viewport(page, 8);
const nextPage = viewport(document(77));

test('快速滚动有一致位移，独立画面的硬切没有一致位移', () => {
  assert.deepEqual(estimateTranslation(grid(start), grid(scrolled)), { dx: 0, dy: -8 });
  assert.equal(estimateTranslation(grid(start), grid(nextPage)), null);
  assert.equal(estimateTranslation(grid(start), grid(start)), null);
  assert.equal(estimateScroll(start, nextPage, width, height), null);
});

test('横向和纵向滚动可以跨过非整数个网格', () => {
  const w = 160;
  const h = 90;
  const scroll = 13;
  const pixels = document(42, w * (h + scroll + 1) * 3);
  const before = pixels.subarray(0, w * h * 3);
  const after = pixels.subarray(w * scroll * 3, w * (scroll + h) * 3);
  assert.equal(estimateTranslation(grid(before, w, h), grid(after, w, h)), null);
  assert.deepEqual(estimateScroll(before, after, w, h), { dx: 0, dy: -scroll });
  const wideRow = (w + scroll) * 3;
  const wide = document(42, wideRow * h);
  const crop = (x) => Buffer.concat(Array.from({ length: h }, (_, y) => {
    const start = y * wideRow + x * 3;
    return wide.subarray(start, start + w * 3);
  }));
  assert.deepEqual(estimateScroll(crop(scroll), crop(0), w, h), { dx: scroll, dy: 0 });
  assert.deepEqual(estimateScroll(crop(1), crop(0), w, h), { dx: 1, dy: 0 });
  assert.deepEqual(estimateScroll(crop(0), crop(1), w, h), { dx: -1, dy: 0 });

  // 采集缩放将滚动位移落在两行之间。
  const fractional = after.map((value, i) => (3 * value + pixels[w * (scroll + 1) * 3 + i]) / 4);
  assert.deepEqual(estimateScroll(before, fractional, w, h), { dx: 0, dy: -scroll });
});

// 3×5 数字字模，每个八进制数字是一行。行距固定为 26 px，相邻行只有字形不同。
function textViewport(w, h, offset, ink = 32) {
  const top = 50;
  const left = 150;
  const digits = ['75557', '26227', '71747', '71717', '55711', '74717', '74757', '71111', '75757', '75717'];
  const frame = Buffer.alloc(w * h * 3, 248);
  frame.fill(48, 0, top * w * 3);
  for (let y = top; y < h; y += 1) {
    const base = y * w * 3;
    frame.fill(180, base, base + left * 3);
    const lineY = y - top + offset;
    const stroke = Math.floor((lineY % 26) / 3);
    if (stroke >= 5) continue;
    const line = Math.floor(lineY / 26);
    for (let x = left + 4, col = 0; x + 6 < w; x += 10, col += 1) {
      const bits = digits[(line + col) % 10][stroke];
      for (let j = 0; j < 3; j += 1) {
        const p = base + (x + j * 2) * 3;
        if (bits & (4 >> j)) frame.fill(ink, p, p + 6);
      }
    }
  }
  return frame;
}

test('文字位移从 1 px 起按内容运动方向计，不能错配到相邻行', () => {
  for (const [w, h] of [[800, 450], [1280, 720]]) {
    const before = textViewport(w, h, 0);
    for (const distance of [1, 2, 3, 4, 6, 8, 12, 20]) {
      const after = textViewport(w, h, distance);
      assert.deepEqual(estimateScroll(before, after, w, h), { dx: 0, dy: -distance });
      assert.deepEqual(estimateScroll(after, before, w, h), { dx: 0, dy: distance });
    }
  }
});

test('固定顶栏和侧栏，只有正文滚动，停稳后默认保留一帧', () => {
  const w = 800;
  const h = 450;
  // 最后一组灰字先快后慢，减速后连续一秒多处于 2～3 分之间，不能提前丢掉跟踪。
  for (const [speed, endSpeed, ink] of [[1, 1, 32], [2, 2, 32], [6, 6, 32], [2, 1, 112]]) {
    const p = createPipeline({ width: w, height: h, fps, queueDepth: 0 });
    let offset = 0;
    for (let i = 0; i < 48; i += 1) {
      if (i >= 12 && i < 36) offset += i < 20 ? speed : endSpeed;
      p.push({ buf: textViewport(w, h, offset, ink), t: i / fps });
    }
    const { stats } = p.finish();
    assert.equal(stats.cuts, 0);
    assert.equal(stats.scrolls, 1);
    assert.equal(p.log.find(({ via }) => via === 'scroll').t, 3);
  }
});

test('重复纹理存在多个同样可靠的位移时保守降级', () => {
  const stripes = (shift) => Buffer.from(Array.from({ length: row * height }, (_, i) =>
    (Math.floor(i / row) + shift) % 7 < 3 ? 230 : 25));
  const a = stripes(0);
  const b = stripes(3);
  assert.equal(estimateTranslation(grid(a), grid(b)), null);
  assert.equal(estimateScroll(a, b, width, height), null);
});

test('滚动不计作切镜，停稳后保留原始 RGB 帧', () => {
  const frames = [...Array(12).fill(start), ...Array(12).fill(scrolled)];
  const baseline = run(frames, { trackMotion: false });
  const result = run(frames);
  assert.equal(baseline.stats.cuts, 1);
  assert.equal(result.stats.cuts, 0);
  assert.equal(result.stats.scrolls, 1);
  assert.deepEqual(result.log.map(({ via }) => via), ['start', 'scroll']);
  assert.ok(result.log[1].t > 1);
  assert.deepEqual(result.sheets.at(-1).png, run([scrolled]).sheets[0].png);
});

test('运动期间累积变化仍能留帧，随后硬切仍被识别', () => {
  const moving = [viewport(page, 8), viewport(page, 16), viewport(page, 24)];
  const frames = [...Array(12).fill(start), ...moving, ...Array(12).fill(moving.at(-1)), ...Array(12).fill(nextPage)];
  const result = run(frames, { integralSeconds: 0.1, markMinGap: 0.15 });
  assert.ok(result.log.some(({ t, via }) => t >= 1 && t <= 1.17 && via === 'mark'));
  assert.equal(result.stats.cuts, 1);
  assert.equal(result.log.find(({ via }) => via === 'cut').t, 2.25);
});

test('低对比分数的滚动停稳时仍保留新内容', () => {
  const textPage = document(42);
  for (let i = 0; i < textPage.length; i += 3) {
    const shade = textPage[i] < 24 ? 170 : 255;
    textPage.fill(shade, i, i + 3);
  }
  const before = viewport(textPage);
  const after = viewport(textPage, 8);
  const frames = [...Array(12).fill(before), ...Array(12).fill(after)];
  assert.equal(run(frames, { trackMotion: false }).stats.kept, 1);
  const result = run(frames);
  assert.deepEqual(result.log.map(({ via }) => via), ['start', 'scroll']);
  assert.deepEqual(result.sheets.at(-1).png, run([after]).sheets[0].png);
});

test('局部移动触发一次补帧，主拼图保持原样，补帧不会跨过硬切', () => {
  const texture = document(123, 9 * 8 * 3);
  const source = Array.from({ length: 24 }, (_, index) => {
    const buf = Buffer.alloc(row * height, 35);
    const x = 4 + Math.floor(index / 2);
    for (let y = 0; y < 8; y += 1) {
      texture.copy(buf, (10 + y) * row + x * 3, y * 27, (y + 1) * 27);
    }
    return buf;
  });
  const grab = (frames, motionDetail) => {
    const p = createPipeline({ width, height, fps, motionDetail, queueDepth: 0 });
    frames.forEach((buf, i) => p.push({ buf, t: i / fps }));
    return p.flushNow(null, 'timeout');
  };
  const a = grab(source, false);
  const b = grab(source, true);
  assert.deepEqual(a.png, b.png);
  assert.deepEqual(b.motion?.times, [0, 0.33, 0.67, 1]);
  assert.equal(b.motion.png.readUInt32BE(16), width);
  assert.equal(grab(Array(24).fill(source[0]), true).motion, undefined);
  const hardCut = [...source.slice(0, 9), ...Array(18).fill(nextPage)];
  assert.equal(grab(hardCut, true).motion, undefined);
  const p = createPipeline({ width, height, fps, motionDetail: true });
  source.forEach((buf, i) => p.push({ buf, t: i / fps }));
  p.setMotionDetail(false);
  assert.equal(p.flushNow().motion, undefined);
});
