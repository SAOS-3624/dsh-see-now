/**
 * indicator-win.js — Windows 采集区域标识的进程管理 + 几何计算。
 *
 * 为什么要单开一个文件：Linux 那套（`indicator.js` + `indicator.py`）是"整屏光晕 +
 * videocrop 裁掉"，Windows 上 ddagrab 把框画进画面就是污染。这里的方案反过来 ——
 * **框只画在采集矩形外面**，内部一个像素不涂，所以框天然不进帧、也不用裁图。
 *
 * 三件事这个模块负责：
 *   1. 几何：region 本来就是物理像素 → 四边沿矩形外沿摆放（不缩放，见 physicalRect）；
 *   2. 进程：拉起 `indicator-win.py`，拿到它报的 dpi/scale/四条边；
 *      全屏模式下它按屏幕物理尺寸自算 `inset`（四边各缩进多少），JS 拿这个数去裁图；
 *   3. 诚实：拿不到 DPI、或者检测到多屏时**不画**，并给出原因 —— 画歪比不画更糟。
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./indicator-win.py', import.meta.url));

/** 边宽（物理像素）。26 和 Linux 版一致；它落在采集矩形外面，不占画面。 */
export const EDGE_WIN = 26;

let proc = null;
let meta = null;

/**
 * 归一 region 成整数矩形。**不做任何缩放。**
 *
 * `region` 在这条链路上已经是**物理像素**：`capture.js` 把它原样交给 gdigrab 的
 * `-offset_x/-video_size`，校验文案也写着"必须是物理像素整数"。所以这里只做取整和
 * 合法性收敛 —— 再乘一次 `dpi/96` 会让框在 150% 缩放的屏上跑到 1.5 倍位置，
 * 看着像"框乱飞"，其实是多算了一层。
 *
 * @param {{x:number,y:number,w:number,h:number}} region 物理像素
 * @returns {{x:number,y:number,w:number,h:number}}
 */
export function physicalRect(region) {
  const r = region ?? {};
  const n = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
  return {
    x: n(r.x),
    y: n(r.y),
    w: Math.max(1, n(r.w)),
    h: Math.max(1, n(r.h)),
  };
}

/**
 * 采集矩形外面的四条边。**它们和 rect 不相交**（这是"框不进帧"的全部依据，
 * 也是唯一值得写测试的地方）。
 *
 * @param {{x:number,y:number,w:number,h:number}} rect 物理像素矩形
 * @param {number} [edge]
 * @returns {Array<{x:number,y:number,w:number,h:number,side:'top'|'bottom'|'left'|'right'}>}
 */
export function barsAround(rect, edge = EDGE_WIN) {
  const e = Math.max(1, Math.round(Number(edge) || EDGE_WIN));
  const { x, y, w, h } = rect;
  return [
    { side: 'top', x: x - e, y: y - e, w: w + e * 2, h: e },
    { side: 'bottom', x: x - e, y: y + h, w: w + e * 2, h: e },
    { side: 'left', x: x - e, y, w: e, h },
    { side: 'right', x: x + w, y, w: e, h },
  ];
}

/** 两个矩形是否相交（半开区间：贴边不算碰）。 */
export function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

export function indicatorWinState() {
  return meta ? { ...meta, running: Boolean(proc) } : { running: false };
}

/**
 * 起四条边。幂等：已经在跑就直接返回上次那组几何。
 *
 * 失败一律不致命（画不出框只是少一个提示，采集照旧），所以全部返回 `{ok:false, reason}`。
 *
 * @param {object} o
 * @param {{x:number,y:number,w:number,h:number}} o.region 逻辑像素
 * @param {string} o.pythonPath
 * @param {number} [o.edge]
 * @param {number} [o.timeoutMs] 起不来的等待上限
 * @param {(s:string)=>void} [o.log]
 */
export async function startIndicatorWin({
  region, fullscreen = false, pythonPath = 'python', edge = EDGE_WIN, timeoutMs = 6000, log = () => {},
} = {}) {
  if (proc && meta) return { ok: true, ...meta };
  if (!fullscreen && (!region || !(Number(region.w) > 0) || !(Number(region.h) > 0))) {
    return { ok: false, reason: 'no-region' };
  }

  /**
   * 全屏模式（`fullscreen: true`）：**屏幕边缘之外没有"外面"可画**，所以反过来——
   * 抓中间那块（四边各缩进 `edge`），把四条边画进被裁掉的边带里（由 `captureArgs`
   * 的 `crop=iw-2e:ih-2e:e:e` 实现）。几何由 python 按主屏物理尺寸自己算，JS 只拿它
   * 报回来的 `inset` 去裁图 —— 两边同一个数，才不会"画了没裁/裁了没画"。
   */
  const geo = fullscreen
    ? ['--fullscreen']
    : ['--x', String(region.x), '--y', String(region.y),
        '--w', String(region.w), '--h', String(region.h)];

  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    const child = spawn(pythonPath, [SCRIPT,
      ...geo,
      // 宿主没了就自己退；再叠一层硬超时，绝不留一个永远置顶的框
      '--edge', String(edge), '--timeout', '7200',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });
    proc = child;

    const finish = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, reason: 'timeout' });
      try { child.kill(); } catch { /* 已退出 */ }
    }, timeoutMs);
    timer.unref?.();

    let pending = '';
    child.stdout.on('data', (chunk) => {
      pending += chunk.toString();
      const nl = pending.indexOf('\n');
      if (nl < 0) return;
      let info = null;
      try { info = JSON.parse(pending.slice(0, nl)); } catch { return; }
      if (!info?.ready) {
        finish({ ok: false, reason: info?.reason ?? 'not-ready' });
        return;
      }
      /**
       * 多屏不画：负坐标、跨屏矩形、每屏不同 DPI 都要单独实测，
       * 没有实测数据时画出来大概率是歪的 —— 宁可不画。
       */
      if (Number(info.monitors) > 1) {
        stopIndicatorWin();
        finish({ ok: false, reason: `多屏（${info.monitors} 块）暂不支持，坐标未验证` });
        return;
      }
      meta = {
        dpi: Number(info.dpi) || 96,
        scale: Number(info.scale) || 1,
        monitors: Number(info.monitors) || 1,
        rect: info.rect ?? null,
        bars: Array.isArray(info.bars) ? info.bars : [],
        edge: Number(edge) || EDGE_WIN,
        fullscreen: Boolean(info.fullscreen),
        inset: Number(info.inset) || 0,
        screen: info.screen ?? null,
      };
      log(`[indicator-win] 起来了：物理 ${meta.rect.w}×${meta.rect.h} @${meta.scale}x，`
        + `四条边各 ${meta.edge}px（画在采集区外面，不进帧）`
        + (meta.fullscreen ? `；全屏：四边各缩进 ${meta.inset}px 后裁掉` : ''));
      finish({ ok: true, ...meta });
    });

    child.stderr.on('data', (d) => {
      stderr = `${stderr}${d}`.slice(-2000);
      if (process.env.DSH_SEE_NOW_DEBUG) log(`[indicator-win] ${String(d).trim()}`);
    });

    child.on('error', (e) => {
      proc = null;
      finish({ ok: false, reason: `spawn 失败：${e?.message ?? e}` });
    });

    child.on('close', (code) => {
      if (proc === child) proc = null;
      const tail = stderr.trim().split('\n').slice(-2).join(' ');
      if (!settled) finish({ ok: false, reason: `进程退出（code=${code}）${tail ? `：${tail}` : ''}` });
      meta = null;
    });
  });
}

/** 停掉。调用方负责"要不要停"的判断（换清晰度不该停）。 */
export function stopIndicatorWin() {
  const child = proc;
  proc = null;
  meta = null;
  if (!child) return;
  try { child.stdin?.end(); } catch { /* 已关 */ }
  try { child.kill(); } catch { /* 已退出 */ }
}
