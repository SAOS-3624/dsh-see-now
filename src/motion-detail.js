import { hasLocalMotion } from './cuts.js';
import { encodePng } from './png.js';
import { composePacked } from './sheet.js';

const FRAME_GAP = 1 / 3;
const FRAME_COUNT = 4;
const MAX_SAMPLE_GAP = 0.6;
const MIN_BURST_GAP = 8;

/** 低频取样。只缓存最近的候选和一个待交付片段。 */
export function createMotionDetail(width, height) {
  let previous = null;
  let burst = [];
  let ready = null;
  let nextBurst = -Infinity;

  return {
    observe(entry) {
      if (previous && entry.t - previous.t < FRAME_GAP - 1e-6) return;
      const adjacent = previous && entry.t - previous.t <= MAX_SAMPLE_GAP;
      if (!adjacent) burst = [];
      const sample = { t: entry.t, buf: entry.buf, hsv: entry.hsv };
      if (burst.length) {
        burst.push(sample);
        if (burst.length === FRAME_COUNT) {
          ready = burst;
          burst = [];
          nextBurst = entry.t + MIN_BURST_GAP;
        }
      } else if (adjacent && !ready && entry.t >= nextBurst && hasLocalMotion(previous.hsv, sample.hsv)) {
        burst = [previous, sample];
      }
      previous = sample;
    },

    cut() {
      previous = null;
      burst = [];
    },

    take(from, to) {
      if (!ready || ready.at(-1).t > to) return null;
      const batch = ready;
      ready = null;
      if (batch[0].t < from) return null;
      // 单独给一张按顺序排的图，主拼图的格子大小不受补帧影响。
      const scale = Math.min(0.5, 630 / Math.max(width, height));
      const w = Math.max(1, Math.round(width * scale));
      const h = Math.max(1, Math.round(height * scale));
      const frames = batch.map(({ buf }) => ({ src: buf, sw: width, sh: height }));
      const rects = batch.map((_, i) => ({
        px: (i % 2) * w, py: Math.floor(i / 2) * h, pw: w, ph: h,
      }));
      const img = composePacked({ frames, rects, width: w * 2, height: h * 2, burn: 'index' });
      return {
        png: encodePng(img.buffer, img.width, img.height, { level: 3 }),
        times: batch.map(({ t }) => +t.toFixed(2)),
      };
    },
  };
}
