/**
 * index.js — 插件入口。只做三件事：注册工具、路由 action、把图交成附件。
 *
 * **唯一的取图方式是 `watch`**：它阻塞到「攒够一张」或超时，然后把图作为**工具返回值**
 * 交给宿主。不要用 `sessionController.prompt` 往会话里推 —— 那样模型看到图又去调工具、
 * 自己唤醒自己，停不下来（0.0.1 就是死在这儿）。
 */

import { createRunner, SCENE_OPTS, PACES, DEFAULT_PACE } from './runner.js';
import { resolveFfmpeg } from './binaries.js';
import { parseRegion } from './layout.js';
import { seeNowToolSpec, TOOL_TIMEOUT_MS, DEFAULT_BLOCK_SEC, TOOL_NAME } from './tool-spec.js';
import { SEE_NOW_HELP } from './help.js';
import { interjectNote, replyReminder, clearInterjected } from './interject.js';
import { appendSpoken, appendChat, lastSaidNote, lastSaidText, chatDir } from './chat.js';
import { serviceOf } from './timer.js';
import { ensureConfiguredVoice, detachAdapters, attachedAdapters, configuredVoiceAdapter, lastVoiceError } from './voice.js';
import { speechSubscribers, onSpeech } from './speech.js';
import { markSpeaking } from './listen.js';
import { startLoop, HANGUP_NOTE } from './loop.js';
import { readTuning, writeTuning, TIER_STYLES } from './tuning.js';
import { planOffload, planOffloadWithTrigger, applyOffload, rememberOwnedImages } from './offload.js';
import { defineToolCompat } from './define-tool.js';
import { createSettingsApi, ROUTE_PREFIX } from './settings-api.mjs';
import { windowAlive, windowHidden, setWindowHidden, hiddenForShow, windowReport, windowLine,
  setWindowDanmaku, readWindowDanmaku, openWindow, closeWindow } from './window.js';
import { registerSeenowCommand, shutDownAll, COMMAND_NAME } from './command.js';
import { pickRegion, loadRegion, saveRegion, clearRegion, regionText } from './region.js';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { createRequire } from 'node:module';

/** ESM 里拿到同步 require（`node:sqlite` 只有同步 API，动态 import 是异步的）。 */
const nodeRequire = createRequire(import.meta.url);

/**
 * `source:"file"` 的 path 会原样交给 `ffmpeg -i`。ffmpeg 把 `http:` / `tcp:` / `concat:`
 * 这类前缀当协议 —— 不先拦，模型给一个 URL，它就真的去连。
 * 工具说明写的是「本地视频的绝对路径」，那就只收这个：绝对路径、存在、是普通文件。
 *
 * Windows 上 `\\server\share\…` 也算绝对路径，但光是 stat 它就已经在连网络了，所以
 * 两个分隔符开头的一律不收（`\\?\`、`\\.\` 这类设备路径也在里面），而且要在 stat 之前判。
 *
 * @returns {string|null} 错误说明；没问题返回 null
 */
function filePathError(path) {
  if (typeof path !== 'string' || !path) return 'source:"file" 要带 path（本机视频文件的绝对路径）。';
  const shown = path.slice(0, 200);
  if (!isAbsolute(path) || (process.platform === 'win32' && /^[\\/]{2}/.test(path))) {
    return `path 要是本机视频文件的绝对路径，现在是「${shown}」。`;
  }
  // stat 失败（不存在 / 没权限 / …）和「存在但不是普通文件」分开说，前者带上错误码
  let st;
  try { st = statSync(path); } catch (e) {
    return `path 不存在或无法访问（${e?.code ?? 'stat 失败'}）：「${shown}」。`;
  }
  if (!st.isFile()) return `path 指向的不是普通文件（比如是个目录）：「${shown}」。`;
  return null;
}

/**
 * 从工具参数构造 source 描述。`watch` 和 `start` 两个入口共用。
 *
 * `region` 是 `source:"screen"` 的**修饰参数**，不是独立 kind：
 *   - 它同时把 engine 钉死在 `gdigrab` —— `ddagrab` 是 filter source，没有
 *     `-offset_x`/`-video_size`，带 region 给它会把偏移**静默丢掉**（抓到整屏，
 *     用户和模型都以为生效了，这是最坏的一种失败）；
 *   - 格式不对时**明确返回错误**，同样不静默退化成全屏。
 *
 * `source:"file"` 的 path 由 `filePathError` 把关，不合格同样明确报错。
 *
 * @returns {{src: object|null, error?: string, reason?: string}}
 *   `reason` 只有 path 不合格时才带（`bad-path`）；region 的错误不带，调用方按 `bad-region` 报。
 */
function srcOf(args) {
  const kind = args.source ? String(args.source).toLowerCase() : null;
  // `source:"portal"` 是 Linux 采集的调试别名（不写进工具说明，省常驻 token）：
  // 语义和 `source:"screen"` 完全一样，只是把引擎钉死在 portal、不再自动探测。
  if (kind === 'portal') return { src: { kind: 'screen', engine: 'portal' } };
  if (kind === 'rtmp') {
    const { port = 19350, url } = args;
    if (!Number.isInteger(port) || port < 1024 || port > 65535
      || url !== undefined || args.region != null) {
      return { src: null, error: 'RTMP 只接受本机监听端口（1024–65535），不接受 URL 或区域。', reason: 'bad-rtmp' };
    }
    return { src: { kind, listen: true, url: `rtmp://127.0.0.1:${port}/live/see-now` } };
  }
  const src = kind ? { kind } : null;
  if (src && kind === 'file') {
    const bad = filePathError(args.path);
    if (bad) return { src: null, error: bad, reason: 'bad-path' };
    src.path = args.path;
    src.realtime = args.realtime === true;
  }
  const rawRegion = args.region;
  if (rawRegion === undefined || rawRegion === null || rawRegion === '') return { src };
  if (src && kind !== 'screen') {
    return { src: null, error: `region 只能配 source:"screen"，现在是 "${kind}"。` };
  }
  const region = parseRegion(rawRegion);
  if (!region) {
    return {
      src: null,
      error: `region 格式不对：「${String(rawRegion)}」。要 "x,y,w,h" 四个整数（屏幕物理像素，`
        + '和 desktop_control 的 window rect 同一套坐标），例如 "1593,375,568,1010"。'
        + '\n没有按全屏抓 —— 那会让你以为 region 生效了。',
    };
  }
  const out = src ?? { kind: 'screen' };
  out.region = region;
  /**
   * Linux：portal 交出来的是整块屏幕的流，**region 坐标就用这条流的坐标系**
   * （KDE 上是逻辑像素，例如 2048×1280；`status` 会报当前流的尺寸）。
   * 裁切由 worker 按 portal 报的 size 做 `videocrop`，越界会明确报错。
   *
   * 不钉 `engine: 'gdigrab'` —— 那是 Windows 的抓屏引擎，Linux 上要让 runner
   * 继续走 portal。
   */
  if (process.platform !== 'linux') out.engine = 'gdigrab';
  return { src: out };
}

export const name = 'dsh-see-now';

/**
 * `watch` 最多阻塞多久。
 *
 * **必须比宿主的 timeoutMs 早收工**：工具自己挂得比宿主的死线还久，到点就不是
 * "返回一张图"，而是整条调用被 abort（`signal` 一起 abort，模型看到的是超时错误）。
 * 留 40 秒给建图/交附件/模型想一想。
 */
const MAX_BLOCK_SEC = Math.max(30, Math.floor(TOOL_TIMEOUT_MS / 1000) - 40);

/** 字节换算（图片省略的 MB 配置用）。 */
const MB = 1024 * 1024;

/** 版本号：从 package.json 读，只为日志里能分清"跑的是哪一版"。读不到就 `?`。 */
const VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return '?'; }
})();

// 三个都在 inject 里声明：cordis 的属性访问只沿 fiber 父链找**已注册**的服务，
// 不声明时 `ctx.attachments` 是 undefined，而且 `?.` 挡不住（get 陷阱直接 throw）。
export const inject = ['tools', 'attachments', 'sessionController'];

/**
 * 「刚交出去图」的回调。`attachAndReturn` 是模块级函数，够不到 apply 作用域里的
 * `tuning` / `lastSessionId`，所以走这条钩子：apply 时挂上，交付后触发自动省略。
 * 用钩子而不是把 `attachAndReturn` 改成闭包 —— 它被测试和其他分支到处调用。
 *
 * 参数是**图交到了哪个会话**（`watch` 是开始等待前锁定的 owner，`peek` 是这次调用的会话）。不能让钩子自己
 * 现取 `lastCallerSessionId`：`watch` 要阻塞 15–40 秒，这期间别的会话调一次 see_now
 * 就会把它改掉，省略就打到别人的历史上去了。
 */
let afterDelivery = null;

/**
 * 把返回值洗成**无损 JSON**。宿主会校验 `JSON.parse(JSON.stringify(v))` 与原值等价，
 * 只要对象里有 `undefined`（哪怕只是某个可选字段没赋值）就判
 * `tool returned invalid output: value is not lossless JSON`，整条调用作废。
 */
function toLosslessJson(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(toLosslessJson);
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = toLosslessJson(v);
  return out;
}

async function loadDefineTool() {
  try {
    const mod = await import('@deepseek-ai/dsh-tools');
    if (mod?.defineTool) return mod.defineTool;
  } catch { /* 落到环境变量 —— 本地开发/测试时用 */ }
  /**
   * 第二跳：`DSH_TOOLS_PATH` 指向磁盘上的那份（本地开发时用）。
   * **包一层 try**：路径写错不该让插件整个废掉。
   */
  const override = process.env.DSH_TOOLS_PATH;
  if (override) {
    try {
      const { pathToFileURL } = await import('node:url');
      const mod = await import(pathToFileURL(override).href);
      if (mod?.defineTool) return mod.defineTool;
    } catch { /* 路径不对，继续落到兜底 */ }
  }
  /**
   * 最后一跳：内置兼容实现。**不能再抛** ——
   * 宿主的包在 `app.asar` 里，插件侧经常解析不到（社区实报），
   * 抛出去会被 apply 的 catch 吞掉，结果是**整个插件静默不注册任何工具**。
   * 内置版只少了运行时参数校验，工具照常能用（详见 define-tool.js）。
   */
  return defineToolCompat;
}

/**
 * 台词清单。**只在真有台词时出现** —— 转写没开/没听见的时候，凭空来一行
 * "台词："只会让模型以为转写坏了，然后去猜。
 *
 * 两个时间都给：
 *  - **本机时钟**（`15:57:32`）：用户回头找"那句话是什么时候说的"只能靠它 ——
 *    实时看屏幕没有"视频进度"这个东西，浏览器放第几秒我们根本不知道；
 *  - **相对秒**（`9.3s`）：和上面每帧那个 `24.1s` 是同一个坐标系，模型才能把
 *    "这句话"对到"第几格画面"。
 */
/**
 * DSH 认证 cookie 的"拥挤度"（实际还活着的条数）。
 *
 * 宿主每次登录都会在 127.0.0.1 上签一个 **新的** `dsh-auth-<随机串>` cookie，旧的从不清理。
 * 攒到 70 条左右，`Cookie` 头就超过 16KB，**下次启动在认证那一步直接挂**
 * （`desktop welcome: Web authentication failed`，`phase: startup`）——
 * 那时候任何插件都跑不起来，也就没法自救。所以只能趁还能跑的时候提醒。
 *
 * 用宿主内置的 `node:sqlite` 精确数。**不用"扫文件里的字符串"**：sqlite 删行不擦页，
 * 清理完之后残留还在——实测清到 1 条，按字符串数能数出 95 条，纯误报。
 *
 * @param {string|null} file 覆盖路径（测试用）
 * @returns {number|null} 条数；读不到（mac / 没装 / 没权限 / 没有 sqlite）返回 null
 */
export function authCookiePressure(file = null) {
  try {
    const p = file || join(process.env.APPDATA || '', '@deepseek-ai', 'dsh-desktop', 'Network', 'Cookies');
    // 动态 require：`node:sqlite` 在某些 Node 版本里还是 experimental，
    // 静态 import 会在没有它的运行时直接让整个插件加载失败 —— 一个体检功能不值这个。
    const { DatabaseSync } = nodeRequire('node:sqlite');
    const db = new DatabaseSync(p, { readOnly: true });
    try {
      const row = db.prepare("select count(*) as c from cookies where name like 'dsh-auth-%'").get();
      return Number(row?.c ?? 0);
    } finally { db.close(); }
  } catch { return null; }
}

/**
 * 台词清单。**只在真有台词时出现** —— 转写没开/没听见的时候，凭空来一行
 * "台词："只会让模型以为转写坏了，然后去猜。
 *
 * 三个信息叠在一行：
 *  - **`#2`**：这句话最接近第几格画面。模型不用自己拿时间码去对格子，
 *    一眼就知道"这句配那张图"；
 *  - **本机时钟**（`15:57:32`）：用户回头找"那句话是几点说的"只能靠它 ——
 *    实时看屏幕没有"视频进度"这个东西，浏览器放到第几秒我们根本不知道；
 *  - **相对秒**（`9.3s`）：和每帧那个 `24.1s` 同一坐标系，可交叉验证。
 */
export function linesText(sheet) {
  const got = sheet.lines;
  if (!got?.length) return '';
  const frames = sheet.frames ?? [];
  const f0 = frames[0];
  // frame.wall 是 epoch ms、frame.t 是相对秒 → 两者相减就是"t=0 那一刻的 epoch"
  const origin = f0?.wall != null ? f0.wall - f0.t * 1000 : null;

  /** 这句话落在哪一格：最后一个 `t <= 本句起点` 的帧（比首帧还早的归第 1 格）。 */
  const cellFor = (tRel) => {
    if (!frames.length) return null;
    let idx = 0;
    for (let i = 0; i < frames.length; i += 1) if (frames[i].t <= tRel + 1e-6) idx = i;
    return idx + 1;
  };

  const rows = got.map((l) => {
    const tRel = origin === null ? null : (l.t0 - origin) / 1000;
    const rel = tRel === null ? null : `${tRel.toFixed(1)}s`;
    let clock = null;
    try { clock = new Date(l.t0).toLocaleTimeString('zh-CN', { hour12: false }); } catch { /* 时区数据缺失 */ }
    const stamp = [clock, rel].filter(Boolean).join(' / ');
    const cell = tRel === null ? null : cellFor(tRel);
    // `partial` = 长句说到一半先给的临时版（还没断句）。标出来，模型才不会当成定论。
    const tail = l.partial ? '（还在说…）' : '';
    return `  ${cell === null ? '' : `#${cell}  `}${stamp || '—'}  ${l.text}${tail}`;
  });
  return `\n台词（这段时间里视频里在说的，机器转写，可能有错字/听岔；`
    + '`#n` = 这句最接近第 n 格画面，后面是本机时钟 / 相对这张图起点的秒数；'
    + '带「还在说…」的是说了一半的临时版）：\n'
    + rows.join('\n');
}

/**
 * 循环状态那一行。三种态要分清，别都写成"在跑"：
 *   - `listen`：采集停了，但窗口里的输入还收得到（用户打字仍然能叫醒模型）
 *   - `active`：正常在跑
 *   - 已停 / 没起
 *
 * **必须在模块顶层**：它原来写在 `route()` 里面（靠函数提升才没报错），
 * 于是每次工具调用都要重新创建三个闭包，而且缩进是 0 —— 读代码的人会以为它在外面。
 */
/**
 * 一行档位分布。`hist` = `{1: 3, 3: 12}`。
 *
 * 为什么要有：用户看到"格子变了"时，原因可能是**节奏**（帧变稀 → 密度档位变小）、
 * **映射**（strategy/tierMap）、或者**锁定**。三者都改尺寸，只报节奏那一行分不出来。
 */
function tierLine(hist, src) {
  const entries = Object.entries(hist ?? {}).filter(([, n]) => Number(n) > 0);
  if (!entries.length) return '';
  const total = entries.reduce((sum, [, n]) => sum + Number(n), 0);
  const parts = entries
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([k, n]) => `${k}档×${n}`);
  /**
   * 尺寸有**四个来源**：判据（密度/变化）→ 密度 → 阈值表 → 映射。只报最后一个，
   * 用户看到格子变了却查不出是哪一层 —— 所以非默认的都跟一句，默认的不占地方。
   */
  const bits = [src?.style ?? 'native'];
  if (src?.mode && src.mode !== 'density') bits.push(`判据 ${src.mode}`);
  if (src?.curve && src.curve !== 'docx') bits.push(`阈值 ${src.curve}`);
  return `\n档位：${bits.join(' · ')}（${parts.join(' ')}，共 ${total} 帧）`;
}

function loopLine(lp) {
  if (!lp) return '没起（还没调过 watch）';
  if (lp.mode === 'listen') {
    // 判据说不清就等于没说（#69 第 5 条）：`wake-unanswered` 和 `idle-silent`
    // 的处理方式完全不同 —— 一个是"它叫了你 8 次"，一个是"你好久没开窗"。
    const why = lp.listenReason === 'wake-unanswered' ? '连续叫醒没人理'
      : lp.listenReason === 'idle-silent' ? '没开窗 + 一阵没说话'
        : null;
    return `只听（采集已停${why ? ` —— ${why}` : ''}；窗口里的输入还收得到，要看就调 peek）`;
  }
  if (lp.stopped) return lp.reason ? `已停（${lp.reason}）` : '已停';
  const fail = lp.wakeFailures ? `，失败 ${lp.wakeFailures} 次` : '';
  const last = lp.lastWakeAt
    ? `，上一次 ${Math.round((Date.now() - lp.lastWakeAt) / 1000)}s 前${lp.lastWakeOk === false ? '（失败）' : ''}`
    : '';
  // 节奏诊断：上一句多长、下一轮最早什么时候 —— 用户问"怎么半天不说话"时先看这两个数
  const speech = lp.lastSpeechMs ? `，上一句约 ${(lp.lastSpeechMs / 1000).toFixed(1)}s` : '';
  const wait = lp.nextWakeAt && lp.nextWakeAt > Date.now()
    ? `，下一轮最早 ${Math.ceil((lp.nextWakeAt - Date.now()) / 1000)}s 后` : '';
  // 投递通道：插话（人打的）走 steer 应该即时；这个数为 0 而用户在窗口里说过话 = 退回排队了
  const via = (lp.steers || lp.followups)
    ? `，插话 steer ${lp.steers ?? 0} 次 / 排队 ${lp.followups ?? 0} 次`
    : '';
  return `在跑（叫醒 ${lp.wakes} 次${fail}${last}${speech}${wait}${via}，会话 ${lp.session ?? '未知'}）`;
}

/** 快到临界才提醒 —— 超了之后插件根本跑不起来，只能趁现在说。 */
function cookieWarnLine() {
  const n = authCookiePressure();
  if (n === null || n < 50) return '';
  return `\n⚠ DSH 认证 cookie 已约 ${n} 条：攒到 70 条左右宿主会起不来`
    + '（`Web authentication failed`，跟插件无关）。关掉 DSH 后跑 `tools/fix-dsh-startup.cmd` 清一下。';
}

/**
 * 「听声音」一行。
 *
 * 用户说"它好像没听见台词"时，答案全在这一行：是没转写服务、没 Python 包、
 * 还是这台机器根本抓不到回环。**不要把未启用写成"正常"** —— 那会让人一直查画面。
 */
function listenLine(l) {
  if (!l) return '没起（还没调过 watch）';
  if (!l.enabled) return `没在听 —— ${l.reason}`;
  // **转写挂了不能说成"在听"**：那会让人一直去查画面。
  // 2026-11-04 社区实报：本地 ASR 服务没起，界面上一直显示"在听、0 句"，
  // 看起来和"视频是默片"一模一样。
  if (l.paused) return `在听但转写停了：${l.error ?? '原因未知'}（30 秒后自动重试，音量条还在）`;
  if (l.error) return `在听（${l.backend}），但最近一次转写失败：${l.error}`;
  const last = l.lastSegAt ? `，最近一句 ${Math.round((Date.now() - l.lastSegAt) / 1000)}s 前` : '，还没转出过台词';
  // 延迟诊断：从"这句话开口"到"进了台词缓冲"用了多久。调快慢就看这一个数。
  const lag = l.lastLineLagMs != null ? `，上一句开口→可读 ${(l.lastLineLagMs / 1000).toFixed(1)}s` : '';
  const part = l.partials ? `，临时字幕 ${l.partials} 次` : '';
  return `在听（${l.backend}，累计 ${l.total} 句${last}${lag}${part}）`;
}

/** 变化区域 → 「中右」这种方位词。`box` 是 0..1 的比例（见 pipeline 的 `noteChange`）。 */
function whereText(box) {
  if (!box) return '';
  const cx = (box.x0 + box.x1) / 2;
  const cy = (box.y0 + box.y1) / 2;
  const h = cx < 0.34 ? '左' : cx > 0.66 ? '右' : '';
  const v = cy < 0.34 ? '上' : cy > 0.66 ? '下' : '';
  if (!h && !v) return '中心';
  return `${v}${h}`;
}

/**
 * 变化日志 → 一段文本。每行是「这期间屏幕变了多少、哪里变」。
 *
 * 它补的正是 `queueDepth: 1` 挤掉的那些画面：模型只看到"现在"的时候，
 * 靠它知道"刚才"。`changeLog` 关着时 `sheet.changes` 不存在，这里什么都不输出。
 */
function changeText(changes) {
  if (!Array.isArray(changes) || !changes.length) return '';
  const rows = changes.map((c) => {
    const what = c.peak < 2 ? '静止' : c.cut ? '⚡切场景' : '变化';
    const pos = whereText(c.box);
    const area = c.box ? Math.round((c.box.x1 - c.box.x0) * (c.box.y1 - c.box.y0) * 100) : 0;
    const at = c.at >= 60 ? `${Math.floor(c.at / 60)}分${Math.round(c.at % 60)}秒` : `${c.at.toFixed(1)}s`;
    return `  ${at} · 分 ${c.peak} · ${what}${pos ? ` · ${pos}` : ''}${area ? ` ${area}%` : ''}`;
  });
  return `\n变化日志（${changes.length} 段；图被挤掉时只有这个）：\n${rows.join('\n')}`;
}

/** 一张图 → 模型看得懂的清单。数字都是「这张图里第几格」，不是抽象指标。 */
function sheetText(sheet, { waited = 0, partial = false, userText = null, say = null, looping = false, order = null } = {}) {
  const { frames, from, to, why } = sheet;
  // 单帧时首尾相等，写成区间会变成"过去 24.1–24.1 秒"，读起来像出错了
  const span = frames.length === 1
    ? `此刻（第 ${frames[0].t.toFixed(1)} 秒）的 1 个画面`
    : `过去 ${from.toFixed(1)}–${to.toFixed(1)} 秒的 ${frames.length} 个画面`;
  const head = (order ? `第 ${order.i}/${order.n} 张 · ` : '') + `${span} · ${sheet.w}×${sheet.h}`
    + `${partial ? '，还没攒满就截断了' : ''}`
    + `${waited ? ` · 等了 ${waited.toFixed(0)}s` : ''}`;
  const lines = frames.map((f, i) => {
    const cell = sheet.cells?.[i];
    const size = cell ? `${cell.pw}×${cell.ph}` : '—';
    // 档位要报**两件事**：算法给的档位，和它实际占多少画布。
    // 两者不一致是因为排布器为了把这一批塞进一张图，把格子压小了 —— 只报档位会让
    // 人以为"1 档 = 整幅"，而实际是 400×225（踩过：用户看到"1 档"配 400×225 以为算错了）。
    const k = cell ? Math.max(1, Math.round(sheet.w / Math.max(1, cell.pw))) : null;
    const tierText = k && k !== f.tier ? `${f.tier}档→1/${k}` : `${f.tier} 档`;
    return `  ${i + 1}. ${f.t.toFixed(1)}s · ${size} · ${f.via} · ${tierText}`;
  });
  const whyText = why === 'user' ? '用户插话截断的'
    : why === 'timeout' ? '等满了先给你'
      : why === 'time' ? '攒到这个点先给你'
        : why === 'full' ? '这张装满了'
          : why === 'first' ? '刚打开，先给你此刻'
            : why === 'oneshot' ? '换了清晰度，先给你此刻'
              : '流结束';
  const ask = userText
    ? `\n${interjectNote(userText, { at: Date.now() })}`
    : '';
  // 常驻模式要**明说**，否则模型会以为"还得我自己再调一次"，或者以为"看一眼就完事了"
  const loopNote = looping
    ? '\n**已经进入常驻模式**：下一张攒够我会再叫你，不用你现在就调下一次。'
      + '你现在只要做一件事 —— 值得说就用 `say` 说一句，不值得说就别出声。'
      + '用户关掉悬浮窗我就停。'
    : '';
  /**
   * 格子太小时**必须自己说出来**（issue #82 第 4 条）。
   *
   * 实测：原屏 2520 宽、2 帧拼图时一格只有 399×225，正文小字糊成一团；返回值只报了"2 档"，
   * 模型于是照着看、然后猜。这不是渲染问题，是分辨率不够 —— 唯一解是换档重取。
   * 480 是经验线：480 宽的中文正文勉强能认，小于它就别指望读字。
   */
  const smallest = frames.reduce((w, _f, i) => {
    const c = sheet.cells?.[i];
    return c ? Math.min(w, c.pw) : w;
  }, Infinity);
  const smallNote = Number.isFinite(smallest) && smallest < 480
    ? `\n⚠ 一格只有 ${smallest}px 宽：**小字读不清（分辨率不够，不是没渲染）**。`
      + '别从这张图上抄正文；要读字请用 `quality:"high"` 再取一次。'
    : '';
  return `${head}\n${lines.join('\n')}${linesText(sheet)}${changeText(sheet.changes)}${smallNote}${ask}${lastSaidNote()}${loopNote}\n（${whyText}；想看下一段就再调一次 \`see_now({action:"watch"})\`。）${replyReminder({ answered: Boolean(say) })}`;
}

/**
 * 提交成宿主附件，并组装工具返回值。
 *
 * **`saveImage` 必须 `.call(svc, …)`**：它内部读 `this.compression`，方法取下来裸调会丢 this，
 * 报 `Cannot read properties of undefined (reading 'compression')` —— 所有出图工具一起挂。
 */
/**
 * 把一张**或多张**图交给宿主，拼成一次工具结果。
 *
 * 超省模式（`wakeBatch > 1`）下一次要交好几张 —— 分成几次交就等于没攒：
 * 模型每轮都要把整个上下文重过一遍，省下来的钱全在这条上。
 *
 * `meta` 里单张的字段（`frames` / `from` / `to` / `fill` / `why` / `bytes`）保持不变，
 * 单张时语义完全一样；多张时 `frames` / `bytes` 是合计，`from` / `to` 是首尾，
 * 逐张的区间放进 `sheets[]`。`batch` 说明这次交了几张。
 *
 * `sessionId` 是这批图交给的会话，只用来告诉自动省略该看哪一份历史；
 * 不放进 `extra` —— `extra` 会原样进 `meta`。
 */
async function attachAndReturn(ctx, sheets, extra = {}, { sessionId = null } = {}) {
  const svc = serviceOf(ctx, 'attachments');
  const list = (Array.isArray(sheets) ? sheets : [sheets]).filter(Boolean);
  if (!list.length) {
    return { text: '没有可交付的画面。', meta: { ok: false, ...extra, batch: 0 } };
  }
  if (!svc?.saveImage) {
    return { text: '拿到图了，但宿主没有 attachments 服务，交不上去。', meta: { ok: false, ...extra } };
  }
  const refs = [];
  for (const s of list) {
    refs.push(await svc.saveImage.call(svc, {
      data: s.png,
      mediaType: 'image/png',
      name: `see-now-${Date.now()}${list.length > 1 ? `-${refs.length + 1}` : ''}.png`,
    }));
  }
  const motion = [];
  for (const sheet of list) {
    if (!sheet.motion) continue;
    const { png, times } = sheet.motion;
    refs.push(await svc.saveImage.call(svc, {
      data: png, mediaType: 'image/png', name: `see-now-motion-${Date.now()}-${refs.length + 1}.png`,
    }));
    motion.push({ image: refs.length, times, bytes: png.length });
  }
  const motionText = motion.map(({ image, times }) =>
    `附件 ${image} 是动作补帧，四格按左上、右上、左下、右下排列（${times.map((t) => `${t.toFixed(2)}s`).join('、')}）。`).join('\n');
  // `say` 是给清单用的，不进 meta —— 那是整段话，塞进 meta 只会让返回值翻倍
  const { say: said, ...meta } = extra;
  // 图已经交给宿主了：先记下这几张是本插件出的（重启后靠 see-now-*.png 名字兜底），
  // 再顺手看要不要省略老的（异步、不阻塞、失败只记日志）
  try {
    rememberOwnedImages(refs);
    afterDelivery?.(sessionId);
  } catch { /* 省略绝不能影响这一张图的交付 */ }
  const first = list[0];
  const last = list[list.length - 1];
  return {
    images: refs,
    text: list
      .map((s, i) => sheetText(s, { ...extra, order: list.length > 1 ? { i: i + 1, n: list.length } : null }))
      .join('\n\n') + (motionText ? `\n\n${motionText}` : ''),
    meta: {
      ...meta,
      said: said ? String(said).slice(0, 200) : null,
      batch: list.length,
      sheets: list.map((s) => ({
        from: +s.from.toFixed(2), to: +s.to.toFixed(2), frames: s.frames.length, bytes: s.png.length,
      })),
      frames: list.reduce((n, s) => n + s.frames.length, 0),
      from: +first.from.toFixed(2),
      to: +last.to.toFixed(2),
      fill: +first.fill.toFixed(3),
      why: first.why,
      bytes: list.reduce((n, s) => n + s.png.length, 0) + motion.reduce((n, detail) => n + detail.bytes, 0),
      ...(motion.length ? { motion } : {}),
    },
  };
}

/** 当前声音状态（status 用）。**听不到声音时第一个要看的就是它。** */
function voiceState() {
  const configured = configuredVoiceAdapter();
  let speakers = 0;
  try { speakers = speechSubscribers(); } catch { /* 总线还没建起来 */ }
  return {
    configured: configured ?? null,
    adapters: attachedAdapters(),
    speakers,
    // 配了但没挂上：把最后一次失败原因带出来，否则只能猜"是不是没重启"
    reason: speakers > 0 ? null : (lastVoiceError() ?? null),
  };
}

/**
 * 测试钩子：`attachAndReturn` 是**多图交付**的核心（超省模式一轮交好几张），
 * 但它藏在 `apply` 的闭包里，不导出就只能靠起整个插件去验。
 * 和 `client.js` 的 `__test` 一个路数 —— 只暴露纯函数，不碰宿主状态。
 * `srcOf` 一起导出：`source:"file"` 的路径校验要能不起插件就单测。
 */
export const __test = { attachAndReturn, sheetText, srcOf };

export async function apply(ctx) {
  try {
    return await registerAll(ctx);
  } catch (e) {
    // 最坏的情况是插件不能用，不是应用起不来
    try { ctx?.logger?.error?.(`[dsh-see-now] failed to load: ${e?.stack ?? e}`); } catch { /* ignore */ }
    /**
     * **失败必须留痕。** 以前只打 logger.error —— 那玩意儿只在开发者工具里，
     * 用户看到的现象是"这个会话根本没有 see_now 这个工具"，模型只能靠读文件猜，
     * 还把猜出来的调用当正文吐出来（2026-11-03 实报）。
     * 现在写到 `~/.dsh/see-now/plugin-error.log`，出问题直接看这个文件。
     */
    writeLoadError(e);
    if (process.env.DSH_SEE_DEBUG) throw e;
    return () => {};
  }
}

/**
 * 挂设置页的两条路由（`/api/see-now/status` 与 `/api/see-now/config`）。
 *
 * `webServer` **刻意不写进 `inject`**：它是可选能力，写进去会让没有它的部署连
 * 插件都起不来 —— 工具也跟着一起消失。改为 `ctx.inject` 按需拿。
 *
 * 而且它可能比本插件晚挂载，所以必须在这个回调里注册，不能在 apply 时读一次：
 * 读一次会永远拿到 `undefined`，面板就永远不出现，宿主那头却毫无异样。
 *
 * 这里整段包在 try 里：面板是附加能力，挂不上只该少一页设置，不该影响看屏幕。
 */
function installSettings(ctx, log, gate = {}) {
  try {
    if (typeof ctx?.inject !== 'function') {
      log('宿主没有 ctx.inject，跳过设置页接口');
      return;
    }
    const handle = createSettingsApi({ logger: ctx?.logger, ...gate });
    ctx.inject(['webServer'], (scoped) => {
      /*
       * 认证交给内核，我们只接结果。
       *
       * `webServer` 的 `authPolicy()` 是 `auth ?? "required"`：路由不声明 `auth` 就等于
       * 要认证。`authorize()` 在调用 handler **之前**跑完准入，拒绝时直接回 401 / 403 /
       * 503，handler 根本不会进来；成功时把 `peer` 作为第三个参数交过来。
       *
       * 曾经这里自己 inject `connection` 再调 `admit()`。`admit()` 内部要读
       * `this.authentication.authenticate`，而那个 authentication 同样是代理 —— 它按
       * **求值时的 fiber** 校验注入，所以我们这边怎么 inject 都拿不到。异常冒出后被
       * catch，退到来源栅栏**并放行**，等于把内核刚做完的身份认证扔掉，换成一个只能
       * 证明「请求来自本机」的判据。
       *
       * 显式写 `auth: 'required'` 而不是靠默认值：默认值是宿主的实现细节，上游改一行
       * 就能变；写出来才是我们的意图。旧宿主（webServer 只认 kind/path/handler）会忽略
       * 这个未知字段，那种情况下 `peer` 是 undefined，`settings-trust.js` 退回来源栅栏。
       */
      scoped.effect(
        () =>
          scoped.webServer.register({
            kind: 'prefix',
            path: ROUTE_PREFIX,
            auth: 'required',
            handler: (req, res, peer) => handle(req, res, peer),
          }),
        'dsh-see-now: settings routes',
      );
    });
  } catch (e) {
    log(`设置页接口没挂上：${e?.message ?? e}`);
  }
}

/** 加载失败落盘（追加，超过 64KB 就重开一份；不抛）。 */
function writeLoadError(e) {
  try {
    const path = join(chatDir(), 'plugin-error.log');
    mkdirSync(dirname(path), { recursive: true });
    let old = '';
    try { old = readFileSync(path, 'utf8'); } catch { /* 第一次 */ }
    if (old.length > 64 * 1024) old = old.slice(-32 * 1024);
    writeFileSync(path, `${old}${new Date().toISOString()} ${e?.stack ?? e}\n`, 'utf8');
  } catch { /* 记不住也不能再炸一次 */ }
}

async function registerAll(ctx) {
  const defineTool = await loadDefineTool();
  const disposers = [];
  const log = (m) => { try { ctx?.logger?.info?.(`[dsh-see-now] ${m}`); } catch { /* ignore */ } };

  // DSH 桌面版把 ffmpeg 放在 `~/.dsh/tools/ffmpeg/bin`，**不进 PATH**。
  // 写裸 'ffmpeg' 在 macOS 上就是 ENOENT，而且会伪装成"插件坏了"。
  const ffmpeg = resolveFfmpeg();
  log(`ffmpeg: ${ffmpeg.path}（${ffmpeg.source}）`);
  /**
   * 用户自己的节奏参数（`~/.dsh/see-now.json`）。在 apply 时读一次：
   * 改配置要重开 DSH，和 voice.json 的热读不同 —— 这些值影响的是循环的收工线，
   * 每拍读盘不值得。
   *
   * **必须在 createRunner 之前读**：`listen` 段要传给听声音那条链
   * （断句参数、pollMs、长句快照都在里面）。
   */
  const tuning = readTuning();
  if (tuning.warnings.length) log?.(`[see-now] ${tuning.warnings.join('；')}`);

  // 设置页那条路要把总开关的实况读/写接进来（issue #77）。箭头函数只是建闭包，
  // 真正求值要等到请求进来 —— 那时 `runner` 早就建好了。
  installSettings(ctx, log, {
    getEnabled: () => runner.enabled(),
    setEnabled: (next, o) => applyEnabled(next, o),
  });
  const runner = createRunner({
    ffmpegPath: ffmpeg.path,
    log,
    // 听声音要宿主 `speechToText`（社区用户那边零安装）；给不到就只降级成"没字幕"
    ctx,
    listen: tuning.listen,
    // 变化日志（`~/.dsh/see-now.json` 的 `changeLog`，默认关）
    changeLog: tuning.changeLog,
    // 屏幕读取总开关的初值（`enabled`，默认开）。之后由 `setEnabled` 改，不重读配置
    enabled: tuning.enabled,
    // 超省模式：攒够几张图才交（`wakeBatch`，默认 1 = 现在这样）
    wakeBatch: tuning.wakeBatch,
    // 采集帧率（`fps`，默认 12）。采集与打分共用这一个值
    fps: tuning.fps,
    // 档位映射：这张图里每帧占多大格子（设置页「高级」里那项）
    tierStyle: tuning.tierStyle,
    tierMap: tuning.tierMap,
    // 档位怎么算 / 七道阈值取哪一套（设置页「高级」里的三项）
    tierMode: tuning.tierMode,
    tierCurve: tuning.tierCurve,
    tierThresholds: tuning.tierThresholds,
    // 亮度归一 + 黑边补偿（默认开；关掉 = 回到 0.1.3 的绝对分）
    scoreNormalize: tuning.scoreNormalize,
    // 为凑行高最多裁掉多少画面（`maxCrop`，默认 0 = 一格不裁；0.3 = 老行为）
    maxCrop: tuning.maxCrop,
  });
  disposers.push(() => runner.stop());

  // 声音：和陪看共用同一份 `~/.dsh/voice.json`。**失败一律不抛** ——
  // 声音是可选能力，装坏了最多没声音，不能让看屏幕起不来。
  // 不 await 到阻塞启动：适配器要 import 模块、探测引擎，可能几百毫秒。
  // 启动时挂一次只是热身；真正保证"改完配置就生效"的是每次调用前的 ensureConfiguredVoice。
  ensureConfiguredVoice({ log })
    .then((r) => { if (!r.ok && r.reason !== 'not-configured') log(`声音没挂上：${r.reason}`); })
    .catch(() => { /* 已经在里面兜过了 */ });
  disposers.push(() => { detachAdapters().catch(() => {}); });

  /**
   * 念之前占住"静音窗口"。
   *
   * 不占会怎样：AI 用自己的声音念台词 → 音箱出声 → 回环收回去 → 转成文字 →
   * 被当成"视频里说的" → 模型接着那句话聊下去。自己跟自己聊，停不下来。
   *
   * **`voice: false` 不能省**：那是"只观察、不出声"的订阅者。标成 true 会让
   * `speechSubscribers()` 一直 > 0，展示层就会一直等一个永远不会来的 `spoken`。
   */
  disposers.push(onSpeech((e) => {
    /**
     * `spoken` = **声音真的出来了**（适配器在开始播放那一瞬发的）。
     *
     * 这里必须再占一次窗口：`due` 是"该念了"，慢 TTS 从 due 到出声可能要几十秒，
     * 那期间窗口早过期了，AI 自己的声音会被回环收回去当成视频台词 ——
     * 模型接着自己的话聊，停不下来（issue #33 的自激）。
     *
     * 适配器要是给了 `durationMs`，就按真实时长收口，不再按字数猜。
     */
    if (e?.state === 'spoken') {
      markSpeaking(e.text, e.durationMs ? { durationMs: e.durationMs } : {});
      return;
    }
    if (e?.state === 'due') markSpeaking(e.text);
  }, { voice: false }));

  /**
   * 当前会话 id：从 `session/event` 钩子里拿（`session.header.id`）。
   *
   * 必须有它才能叫醒模型 —— 没有就退化成"看完一张就停"，那正是要修的病。
   * 用**函数**而不是快照：会话 id 由钩子随时更新，闭包里存值会让第一次之后全用旧的。
   *
   * ⚠️ **它是"这个进程里最后说过话的会话"，不是"正在跟你看屏幕的会话"**。
   * 多开对话时，任何一个会话冒一条事件（心跳、排队消息、后台压缩）都会把它顶掉 ——
   * 拿它当循环 owner，就会出现"在 A 里开的窗，话却投给了 B"。所以真正的归属要优先用
   * **工具调用本身带的 agent**（`run.agent`，见 `callerSessionOf`），`lastSessionId` 只做兜底。
   */
  let lastSessionId = null;

  /**
   * **这一次调用**是从哪个会话发起的（`run.agent.session.header.id`）。
   *
   * 这是宿主给的、不参与竞争的身份：谁调的工具，图就叫醒谁。
   * 只在最近一次调用之后保留，给没带 `run` 的路径（自动省略那一条）当兜底。
   *
   * `delegationDepth > 0` 的是子会话（subagent）：它没有能给用户看的窗口，
   * 把循环绑过去等于把话投进黑洞 —— 那种情况退回 `lastSessionId`。
   */
  let lastCallerSessionId = null;

  /** 从宿主给的执行上下文里取"发起这次调用的会话 id"（取不到就是 null）。 */
  function callerSessionOf(run) {
    const session = run?.agent?.session;
    const id = session?.header?.id ?? session?.id ?? null;
    if (!id) return null;
    const depth = session?.header?.delegationDepth;
    if (typeof depth === 'number' && depth > 0) return null;
    return id;
  }

  /**
   * 省略历史里较早的图（写好 `image/offload` 事件）。手动 action 和自动触发共用。
   *
   * 为什么需要它：一张图进了历史就跟着每一轮请求走，宿主不回收；攒到 600 张
   * 或者 128 MiB 才自动省略一次。想让「只看最近 N 张」提前生效，只能自己写。
   *
   * 写的是宿主的正规事件，**不是改文件** —— 改文件会被 `readImageFile` 的三重校验
   * 判成 ATTACHMENT_CORRUPT（那比删掉更糟：删掉至少能看出是"文件没了"）。
   * 事件一落地，投影就把那些图换成占位文本，之后既不发出去、也能从磁盘删。
   *
   * @param {{trigger?: number, keep?: number}} [limits] - `trigger`：历史里超过几张才省略（0 = 关）；
   *   `keep`：保留最近几张不省略。缺省或不合法时用 `tuning.imageTrigger` / `tuning.imageKeep`
   * @param {{silent?: boolean, sessionId?: string|null}} [opts] - `silent`：自动触发时静默，出错只记日志，不打扰模型；
   *   `sessionId`：要省略的会话（调用方知道图交给了谁时必须传），不传时依次退到
   *   `lastCallerSessionId`、`lastSessionId`
   * @returns {Promise<{ok:boolean, text:string, meta:object}>}
   */
  async function runOffload(limits, { silent = false, sessionId = null } = {}) {
    const trigger = Number.isFinite(limits?.trigger) && limits.trigger >= 0 ? Math.floor(limits.trigger) : tuning.imageTrigger;
    const keep = Number.isFinite(limits?.keep) && limits.keep >= 0 ? Math.floor(limits.keep) : tuning.imageKeep;
    const triggerBytes = Number.isFinite(limits?.triggerBytes) && limits.triggerBytes >= 0
      ? Math.floor(limits.triggerBytes) : tuning.imageTriggerMB * MB;
    const keepBytes = Number.isFinite(limits?.keepBytes) && limits.keepBytes >= 0
      ? Math.floor(limits.keepBytes) : tuning.imageKeepMB * MB;
    if (!trigger && !triggerBytes) {
      return { ok: true, text: '省略是关的（`imageTrigger` 和 `imageTriggerMB` 都为 0）。', meta: { ok: true, offload: { trigger: 0, keep, triggerBytes: 0, keepBytes, skipped: 'disabled' } } };
    }
    if (trigger > 0 && keep >= trigger) {
      return {
        ok: false,
        text: `配置不对：留底（${keep} 张）必须小于触发线（${trigger} 张），否则一触发就白省。`,
        meta: { ok: false, offload: { trigger, keep, reason: 'keep>=trigger' } },
      };
    }
    if (triggerBytes > 0 && keepBytes > 0 && keepBytes >= triggerBytes) {
      return {
        ok: false,
        text: `配置不对：留底体积（${Math.round(keepBytes / MB)} MB）必须小于字节触发线（${Math.round(triggerBytes / MB)} MB），否则一触发就白省。`,
        meta: { ok: false, offload: { triggerBytes, keepBytes, reason: 'keepBytes>=triggerBytes' } },
      };
    }

    const sc = serviceOf(ctx, 'sessionController');
    if (!sc?.resolveAgent) {
      return { ok: false, text: '宿主没有 sessionController，没法写会话事件。', meta: { ok: false, offload: { reason: 'no-session-controller' } } };
    }
    // 省略是**会话级**动作：优先用调用方传进来的会话（图交给了谁），
    // 其次是"最近一次调用的会话"，`lastSessionId` 只兜底。
    // 以前只认 `lastSessionId`，多开时会把图从**别的会话**的历史里省掉；
    // 只认 `lastCallerSessionId` 也不够 —— `watch` 阻塞期间别的会话一调就把它改了。
    const sid = sessionId ?? lastCallerSessionId ?? lastSessionId;
    if (!sid) {
      return { ok: false, text: '还不知道是哪个会话（这个进程还没收到过 session/event）。先 `watch` 一次再来。', meta: { ok: false, offload: { reason: 'no-session' } } };
    }

    let resolved;
    try {
      resolved = await sc.resolveAgent(sid);
    } catch (e) {
      resolved = { error: e };
    }
    const session = resolved?.agent?.session;
    if (!session) {
      const why = resolved?.error?.message ?? resolved?.error ?? 'resolve-failed';
      if (silent) log(`自动省略跳过：拿不到会话（${String(why).slice(0, 120)}）`);
      return { ok: false, text: `拿不到这个会话：${String(why).slice(0, 160)}`, meta: { ok: false, offload: { reason: 'resolve-failed' } } };
    }

    /**
     * `snapshotEvents()` 在宿主里标了 deprecated，但它是**唯一**能同步读到当前日志的
     * 公开口子，surface 重放要的就是这份。真被删了会明确报出来，不会静默当成"没有图"。
     */
    const events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : null;
    if (!events || !Array.isArray(events)) {
      return { ok: false, text: '这个宿主版本读不到会话日志（`snapshotEvents` 没了），省略做不了。', meta: { ok: false, offload: { reason: 'no-events' } } };
    }

    // 涨到触发线（张数或字节）才动手，一次省到只留 keep 张 / keepBytes 字节（只算本插件出的图）
    const { triggered, plan, byCount, byBytes } = planOffloadWithTrigger(events, {
      trigger, keep, triggerBytes, keepBytes,
    });
    if (!triggered) {
      return {
        ok: true,
        text: `不用省略：历史里本插件的图 ${plan.total} 张 / ${(plan.totalBytes / MB).toFixed(1)} MB，`
          + `还没到触发线（${trigger ? `${trigger} 张` : '张数关'} / ${triggerBytes ? `${(triggerBytes / MB).toFixed(0)} MB` : '字节关'}；`
          + `到线会一次省到 ${keep} 张 / ${keepBytes ? `${(keepBytes / MB).toFixed(0)} MB` : '不限字节'}）。`,
        meta: { ok: true, offload: { ...plan, trigger, target: keep, triggerBytes, targetBytes: keepBytes, applied: false, byCount, byBytes } },
      };
    }

    const r = await applyOffload(session, plan.targets, serviceOf(ctx, 'sessions'));
    if (!r.ok) {
      if (silent) log(`自动省略失败：${r.reason}`);
      return { ok: false, text: `省略失败：${r.reason}`, meta: { ok: false, offload: { ...plan, reason: r.reason } } };
    }

    log(`省略了 ${plan.offloading} 张图（保留 ${plan.kept} / 共 ${plan.total}）`);
    return {
      ok: true,
      text: `已省略 ${plan.offloading} 张，保留最近 ${plan.kept} 张`
        + `（${plan.total} 张触发线 ${trigger}）。\n`
        + '- 这些图从现在起换成一段占位文本，**不再进请求、也不再读盘**，磁盘上那份可以删了（`tools/attachments-gc.mjs`）；\n'
        + '- 会话照常继续，模型知道"这里有过图"，只是看不到画面；\n'
        + '- ⚠ 这会**一次性让前缀缓存全量重算**（历史被改了一处），别频繁调。',
      meta: { ok: true, offload: { ...plan, applied: true } },
    };
  }

  /**
   * 自动省略：出图后隔一会儿看一眼，超了就把早的省掉。
   *
   * **节流 30 秒** —— 重放整份会话日志是要花钱的（一次几十毫秒到几百毫秒），
   * 不能每交一张图就跑。出图间隔本身是 15–40 秒，所以实际是"差不多每次出图检查一次"。
   * 用 `setTimeout(0)` 甩出去，**绝不拖慢交付**：模型拿到图的时间不能受这个影响。
   *
   * **节流按会话记**：只有一个全局时间戳的话，A 刚交完图，30 秒内 B 交的图就不检查了。
   * 会话 id 在这里**同步**定下来，不留到 `setTimeout` 里现取。
   * 写新时间戳时顺手清掉过了节流窗口的条目 —— 它们已经挡不住任何检查，
   * 留着只会让这张表跟着见过的会话数一直长（进程常驻，会话来来去去）。
   */
  const OFFLOAD_THROTTLE_MS = 30_000;
  const lastOffloadCheck = new Map();
  function maybeAutoOffload(sessionId = null) {
    if (!tuning.imageTrigger && !tuning.imageTriggerMB) return;
    const sid = sessionId ?? lastCallerSessionId ?? lastSessionId;
    const now = Date.now();
    if (now - (lastOffloadCheck.get(sid) ?? 0) < OFFLOAD_THROTTLE_MS) return;
    for (const [k, at] of lastOffloadCheck) {
      if (now - at >= OFFLOAD_THROTTLE_MS) lastOffloadCheck.delete(k);
    }
    lastOffloadCheck.set(sid, now);
    setTimeout(() => {
      void runOffload({
        trigger: tuning.imageTrigger,
        keep: tuning.imageKeep,
        triggerBytes: tuning.imageTriggerMB * MB,
        keepBytes: tuning.imageKeepMB * MB,
      }, { silent: true, sessionId: sid });
    }, 0);
  }
  afterDelivery = maybeAutoOffload;


  /**
   * **逐帧 / 逐场景模式**（默认关）。
   *
   * 开了之后：每留下 1 帧就单独出一张满幅图 → 每换一次场景模型就收到一张图 + 一次唤醒。
   * 这是给演示用的（"每换一个场景就告诉我这是什么"），**平时别开**：
   * 2 秒换一张画面就是每分钟 30 次唤醒，每次一张图（222 token，含音轨条）+ 一轮模型往返。
   *
   * 之所以做成"会话级粘性开关"而不是每次 watch 传参：模型很容易忘，
   * 忘一次就退回多帧拼图，演示当场露馅。所以开一次管到 `scene:false` 或 `stop` 为止。
   */
  let sceneMode = false;
  /** 节奏：calm / normal / dense（粘性）。**这是"省点钱"唯一能真的生效的旋钮。** */
  let paceMode = PACES[tuning.defaultPace] ? tuning.defaultPace : DEFAULT_PACE;
  /**
   * 当前生效的档位（每帧占画布几分之几）。
   *
   * 初值取设置页那一项；模型可以通过 `tier` 参数改它，改了就**粘住**（和 `pace` 一样）。
   * 它只在常规模式下进 `opts.strategy` —— 逐帧模式必须整幅，不能被这个覆盖。
   */
  let tierMode = TIER_STYLES.includes(tuning.tierStyle) ? tuning.tierStyle : 'standard';
  /** 模型能用 `tier` 选的四个值（不含 `custom`，理由见下面处理 `args.tier` 那段）。 */
  const TIER_MODES = ['standard', 'native', 'full', 'compact'];
  /**
   * **上一次真正生效的 source 类型**。`cutAbs` 的自动选择要靠它，不能看本次请求的 `src`：
   * 第二次 `watch` 通常不带 path（接着看同一段），那时 `src` 是 undefined，判定就会从
   * "文件回放"翻回默认档 —— 参数一变 runner 就重启采集，画面从 0 秒重来。
   * 实测 e2e「连看两次，第二张不会重复第一张」就是这么挂的。
   */
  let lastSrcKind = null;
  /** 循环是按哪个模式起的 —— 模式变了要重建，不然唤醒节奏还是旧的 */
  let loopScene = null;
  /** 切模式时那一句说明：下一次工具结果里带给模型，然后清掉 */
  let pendingModeNote = '';
  /**
   * 上一次告诉模型的区域。变了才说一句 —— 每张图都重复"你在看 x,y,w,h"是噪音，
   * 但**变了不说**更糟：模型会拿一块区域的画面去回答整屏的问题。
   */
  let lastRegionKey = regionText(loadRegion());
  /** 正在跑的常驻循环（同一时刻只有一个）。声明在 `session/event` 钩子之前 —— 钩子里要读它 */
  let loop = null;

  /**
   * 把模型的**正文**也记进小窗那条流。
   *
   * 为什么：小窗原来只有 `say` 气泡和用户自己打的字 —— 模型正常回的话一句都不在
   * 里面，于是它只好跟用户解释"我们的对话不会记录在窗口"（2026-11-03 社区反馈）。
   * 记录本来就该是完整的：窗开着的时候，把这一轮的正文追加进 `chat.jsonl`
   * （**不朗读** —— 只有 `say` 才念，这条只是留痕）。
   *
   * 四条护栏：
   *   - 窗没开着就不写：没人在看，写了只是让文件长胖；
   *   - 只写当前陪看循环绑定的会话：同一进程里别的会话只是共享同一扇窗，
   *     它们的正文（并发任务、子代理）不该串进来；
   *   - `say` 已经进过窗的（正文包含那句 say）就跳过，不然用户会看到同一句两遍；
   *   - 超长截断到 600 字：小窗是气泡流，不是终端。
   */
  const mirrorAssistantText = (event) => {
    try {
      if (event?.type !== 'assistant/message') return;
      const payload = event.data ?? event;
      const blocks = payload?.message?.content;
      if (!Array.isArray(blocks)) return;
      const text = blocks
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n')
        .trim();
      if (text.length < 2) return;
      if (!windowAlive()) return;
      const said = lastSaidText();
      const norm = (s) => String(s).replace(/\s+/g, '');
      if (said && Date.now() - said.at < 120_000 && norm(text).includes(norm(said.text))) return;
      appendChat('assistant', text.length > 600 ? `${text.slice(0, 600)}…` : text);
    } catch { /* 记录失败绝不能影响会话本身 */ }
  };
  if (typeof ctx.on === 'function') {
    try {
      const off = ctx.on('session/event', (session, event) => {
        const id = session?.header?.id ?? session?.id;
        if (id) lastSessionId = id;
        // 只镜像当前陪看会话的正文；同一进程里别的会话只是共享这扇窗，
        // 它们的助手回复不该出现在陪看窗里。
        if (id && id === loop?.state?.().session) mirrorAssistantText(event);
        /**
         * **用户在会话里说话 = 人在**（#69）。
         *
         * 循环原来只盯悬浮窗那条 `chat.jsonl`：用户切到 DSH 主聊天窗跟 agent 聊十几分钟，
         * 它一个字都看不见，照样按「连续 N 次叫醒没人理」收工 —— 采集停了，人还在看，
         * agent 却继续被空叫醒。
         *
         * 判据只认 `source.kind === 'user'`：宿主 UI 发的消息是
         * `createUserMessage({ source: { kind: 'user' } })`（ACP bridge），
         * 而插件自己的叫醒带的是 `{ kind: 'see-now' }`（`timer.js` 的 `userMessage()`）——
         * 把自己投的提词当成"人说话了"，`wakesSinceUser` 就永远归零，那条兜底线等于没有。
         * `action-cards` 是用户点了卡片按钮，按人类活动算。
         *
         * 只认循环绑定的那个会话（`state().session`）：别的会话里的对话不该续命。
         */
        const kind = event?.data?.source?.kind;
        if (event?.type === 'user/message' && (kind === 'user' || kind === 'action-cards')
          && id && id === loop?.state?.().session) {
          loop.noteUserSpoke();
        }
      });
      if (typeof off === 'function') disposers.push(off);
    } catch (e) {
      // 拿不到就退化成"只能手动调"，但要说出来 —— 静默失败是这类 bug 的温床
      log(`session/event 钩子失败：${e?.message ?? e}`);
    }
  }

  /** `/seenow` 是否真的注册上了（给 `status` 报出来 —— 用户问"打了 / 怎么没有它"时第一眼看这个） */
  let commandRegistered = false;
  const stopLoop = (reason = '手动') => {
    if (!loop) return;
    const wasStopped = loop.stopped();
    loop.dispose();
    loop = null;
    if (!wasStopped) log(`循环停了（${reason}）`);
  };
  disposers.push(() => stopLoop('插件卸载'));

  /**
   * 改「屏幕读取总开关」——**三个入口共用这一份**（issue #77）。
   *
   * | 入口 | 谁调 | 落盘 |
   * |---|---|---|
   * | 设置页那一格 | `settings-api.mjs` 的 `/config` | 它自己写完再调这里（`persist:false`）|
   * | `/seenow on` / `/seenow off` | `command.js` | 这里写 |
   * | `see_now` 工具 | **调不到** —— 模型能解开的闸不算闸 | — |
   *
   * 关掉时连带 `shutDownAll`：不关采集，"关掉之后不采集"就是假的；不关窗，
   * 循环已经没了而窗还在，用户在窗里打字回车有反应、永远没人回（#76 那条）。
   * 顺序交给 `shutDownAll`（先循环、再采集、最后窗），见它的注释。
   *
   * @param {boolean} next
   * @param {{persist?:boolean}} [o]
   * @returns {{enabled:boolean, wasEnabled:boolean, saved:object}}
   */
  function applyEnabled(next, { persist = true } = {}) {
    const want = next !== false;
    const r = runner.setEnabled(want);
    if (!want) {
      shutDownAll({
        stopLoop: (reason) => stopLoop(reason),
        stopCapture: () => { try { runner.stop(); } catch { /* 没在跑 */ } },
        closeWindow: () => closeWindow(),
      }, '用户关闭屏幕读取');
    }
    let saved = { ok: true, skipped: true };
    if (persist) {
      saved = writeTuning({ enabled: want });
      if (!saved.ok) {
        // 写不进去也要让这一次生效（内存已经改了），但必须说出来 ——
        // 否则用户以为"关掉了"，重启 DSH 又开了。
        log(`总开关写不进 see-now.json：${(saved.rejected ?? []).join('；') || '未知原因'}`);
      }
    }
    return { ...r, saved };
  }

  /**
   * 一行状态（给 `/seenow status` 用）。
   *
   * 工具的 `status` 是**诊断用**的十几行；命令只是"看一眼"，倒那么多反而看不清。
   * 三行：采集、窗口、循环（含绑在哪个会话 —— 这正是"话投错人"时第一眼要看的）。
   */
  const statusSummary = () => {
    const st = runner.status();
    const lp = loop?.state() ?? null;
    const cap = st.running
      ? `在跑（收到 ${st.frames ?? 0} 帧，出图 ${st.stats?.sheets ?? 0}）`
      : (st.pending ? `停了，队列里还有 ${st.pending} 张` : '没在跑');
    return [
      `看屏幕：${cap}`,
      // 总开关要放在第一行看得见的位置：`/seenow status` 就是用户"它怎么不动了"第一眼看的地方
      `总开关：${st.enabled ? '开' : '**关**（你自己关的；/seenow on 才能打开）'}`,
      windowLine(),
      `循环：${lp
        ? (lp.stopped
          ? `已停（${lp.reason ?? '未知'}）`
          : `在跑 · 叫醒 ${lp.wakes} 次 · 绑定 ${lp.session ?? '未知会话'}`)
        : '没起'}`,
      `命令：/${COMMAND_NAME}${commandRegistered ? ' 已注册' : ' 未注册'}`,
    ].join('\n');
  };

  /**
   * 起循环（幂等，按会话）。
   *
   * **这是"看完一张就停"和"一直看下去"的分界线**：以前 `watch` 返回一张图就结束了，
   * 模型回完话自然收工。现在 watch 返回第一张图之后，插件自己接着跑，
   * 攒够下一张就叫醒模型 —— 直到用户关窗。
   *
   * **不接 `run.signal`**：那是单次调用的取消通知，挂上去等于"这一轮结束循环就死"
   * （实测表现就是"它答一句就没下文了"）。取消/超时在 `runner.watch()` 里自己判。
   *
   * **换会话要换循环**：`lastSessionId` 会被任何一个会话的 `session/event` 顶掉，
   * 沿用旧循环就会把话投到别的会话里（"我在这个窗口说话，另一个窗口回答"）。
   *
   * **owner 由调用方传入的优先**：`watch` 是阻塞的（15~40 秒），等它返回时
   * `lastSessionId` 可能已经被另一个会话的事件顶掉了。所以 `watch` 会在**开始等待前**
   * 把当时的会话 id 记下来传进来，而不是让这里现取（issue #1 的归属竞争）。
   */
  const ensureLoop = (owner = null) => {
    /**
     * **非实时的文件回放不起常驻循环。**
     *
     * 循环的意义是"实时源一直在产帧，攒够一张就叫你"。而 `source:"file"` 是调试用的：
     * 有限、放完就停，模型自己调 `watch` 就能一段段取完。给它起循环的后果是
     * 24 秒解出 1955 帧、刷出几十张图、把模型反复叫醒（社区实报）。
     */
    const st0 = runner.status();
    const finiteFile = st0?.lastSource?.kind === 'file' && st0?.lastSource?.realtime !== true;
    if (finiteFile) {
      if (loop) stopLoop('文件回放（有限，不需要循环）');
      loopScene = null;
      return null;
    }
    const sid = owner ?? lastSessionId;
    // 模式和节奏都影响唤醒间隔，任一个变了都得重建循环
    const key = sceneMode ? 'scene' : paceMode;
    if (loop && !loop.stopped() && loop.state().session === sid && loopScene === key) return loop;
    if (loop) stopLoop(loop.state().session ? '换会话' : '重建');
    loopScene = key;
    loop = startLoop({
      ctx,
      sessionId: sid,
      getSessionId: () => lastSessionId,
      runner,
      log,
      scene: sceneMode,
      // 逐帧模式出图最密，4 秒是"一句短话念得完"的下限；
      // 常规按节奏走（normal 15 秒 / calm 30 秒）—— 8 秒一次太吵，实报过。
      wakeMinGapSec: sceneMode ? 4 : PACES[paceMode].wakeGapSec,
      // 收工线（叫醒次数上限 / 空闲分钟）可由 ~/.dsh/see-now.json 覆盖
      tuning,
      onStop: (reason) => {
        if (reason === 'window-closed') {
          // 用户关窗 = 不看了。**落进待领说明**，下一次工具结果带走。
          // 不能写 chat.jsonl：窗已经关了，那条流没人看，模型也拿不到 ——
          // 实测会连写两条，而模型还在说"我还在看"。
          try { runner.note(HANGUP_NOTE); } catch { /* 记不住也要停 */ }
          // **必须用 hangUp 而不是 stop**：stop 只是停采集，下一条 watch 会立刻
          // 重启并把窗重新开起来 —— 用户体感是"关掉又弹出来，只能卸载插件"。
          try { runner.hangUp(); } catch { /* 已经停了 */ }
          return;
        }
        try { runner.stop(); } catch { /* 已经停了 */ }
      },
    });
    log(`常驻循环已启动（会话 ${sid ?? '未知'}）`);
    return loop;
  };

  /**
   * 把"待领的说明"（挂断那一条）贴到工具结果最前面。
   *
   * 取完就没了 —— 同一句话不该每一轮都念一遍。这也解释了为什么不能写进 chat.jsonl：
   * 窗关掉之后那条流没人看，模型也拿不到（实测它继续调 watch，还说"我还在看"）。
   */
  const withPendingNote = (value) => {
    let note = null;
    try { note = runner.takeNote(); } catch { note = null; }
    if (!note || !value || typeof value !== 'object') return value;
    const text = typeof value.text === 'string' ? value.text : '';
    return { ...value, text: text ? `${note}\n\n${text}` : note };
  };

  /**
   * `say` 到底有没有送达（issue #82 第 2 条）。
   *
   * **送达 = 窗在跑且没被藏起来**。两个判据分开说，因为修法不同：
   *   - 窗没在跑 ⇒ 这句话只进了 `chat.jsonl`，屏幕上什么都没有（下次开窗才看得到）；
   *   - 窗藏着 ⇒ 字看不见，但**声音照常**（`appendSpoken` 的发声不看窗口状态）。
   *
   * `watch` 那条路自己有两段更细的提示（`windowOpen === false` / `invisible`），这里跳过它，
   * 免得同一件事说两遍。
   *
   * @returns {{note:string, meta:object}|null} 没有 `say` 或走 watch 时返回 null
   */
  const sayReceipt = (said, action) => {
    if (!said || !String(said).trim()) return null;
    if (String(action ?? 'watch').toLowerCase() === 'watch') return null;
    let alive = false;
    let hidden = false;
    try { alive = windowAlive(); } catch { alive = false; }
    if (!alive) {
      return {
        note: '（`say` 写进了 chat.jsonl，但**悬浮窗没在跑** —— 用户此刻屏幕上什么都没有。）',
        meta: { sayDelivered: false, windowOpen: false },
      };
    }
    try { hidden = windowHidden(); } catch { hidden = false; }
    if (hidden) {
      return {
        note: '（`say` 写进去了、声音也照常，但**窗是藏着的** —— 用户看不见字。）',
        meta: { sayDelivered: false, windowHidden: true },
      };
    }
    return { note: '', meta: { sayDelivered: true } };
  };

  const toolObj = {
    ...seeNowToolSpec(),
    async execute(args = {}, run = {}) {
      // 任何一次调用都算"接住了上一条叫醒"：循环据此避免在模型没回应时继续投递唤醒
      // （以前的毛病：一轮跑几十秒，叫醒照发不误，用户屏幕上积一串「有新画面了」）。
      loop?.noteActivity?.();
      /**
       * **归属优先取"这一次调用"的身份**（`run.agent`）：谁调的工具，后续唤醒就投给谁。
       * 不再依赖 `lastSessionId` 那个"最后说过话的会话"——多开对话时它会被别的会话顶掉，
       * 于是出现"在 A 里开窗、话投给了 B"（issue #1 只修了等待期的时序，没换数据源）。
       */
      const callerId = callerSessionOf(run);
      if (callerId) lastCallerSessionId = callerId;
      // 第二个参数是宿主的 `ToolRunContext`：`signal` 是"这一轮被取消了"的唯一通知。
      // 它只交给**阻塞等待**（watch）；常驻循环不挂它，理由见 ensureLoop。
      const out = await toolObj.route(args, run);
      /**
       * **`say` 的送达回执**（issue #82 第 2 条）。
       *
       * 窗没开 / 藏着的时候，`say` 以前照样返回成功，调用方只能从下一次 `watch` 的附注里
       * 才知道"用户其实没看见"。`watch` 那两条提示更细，这里只补它没覆盖到的 action
       * （`peek` / `start` / `status` 带 `say` 的情况）。
       */
      const rc = sayReceipt(args.say, args.action);
      const withSay = rc && out && typeof out.text === 'string'
        ? {
          ...out,
          text: rc.note ? `${out.text}\n\n${rc.note}` : out.text,
          meta: { ...(out.meta || {}), ...rc.meta },
        }
        : out;
      // 切模式那句话只带一次：模型要立刻知道"从现在起一张图一个画面"，
      // 但下一轮还念一遍就变成噪音了。
      const noted = pendingModeNote && withSay && typeof withSay.text === 'string'
        ? { ...withSay, text: `${pendingModeNote}\n\n${withSay.text}` }
        : withSay;
      pendingModeNote = '';
      return toLosslessJson(withPendingNote(noted));
    },

    async route(args = {}, run = {}) {
      const action = String(args.action ?? 'watch').toLowerCase();

      // **每次调用都检查一遍声音**：改了 voice.json / tts.json，下一句就生效，不用重启宿主。
      // 代价是一次 stat —— 挂载状态没变时 ensure 立刻返回，不会重复 import。
      await ensureConfiguredVoice({ log }).catch(() => { /* 声音永远不该挡住看屏幕 */ });

      // **`say` 的唯一入口**，在**任何采集动作之前**处理。
      //
      // 两件事必须同时发生，所以只能有一处：
      //   ① 写盘 + 发声（`appendSpoken`）—— 窗口里有字、嘴里有声，缺一个就是 bug；
      //   ② 撤掉"你还没回她"的待回执 —— 说了话就等于回了。
      //
      // 以前这两件事写在 `runner.watch()` 里，于是 `peek` 带 `say` 时既不发声也不清待回执
      // （实测：peek 回了话，下一轮还在念"你还没回"）。放在这里所有 action 都覆盖到。
      const said = args.say ? String(args.say).trim().slice(0, 800) : null;
      if (said) {
        // `src` 只用于事后分责（窗口侧原样透传、不渲染）：模型自己说的标 `model`，
        // 外部脚本写的标 `cli` / 别的名字（issue #82 第 2 条）
        try { appendSpoken('assistant', said, { src: 'model' }); } catch { /* 写不进不影响看屏幕 */ }
        clearInterjected();
      }

      /**
       * `help` —— 手册按需取。
       *
       * 工具契约是**每一轮都要重发**的常驻文案，所以"为什么/多少 token/实测数字"这类
       * 一辈子问不了一次的东西搬到了 `help.js`，模型不确定时自己调一次。
       * 放在 `say` 之后、采集之前：`help` 不该启动采集，也别让用户看不见它附带的那句话。
       */
      if (action === 'help') {
        return { text: SEE_NOW_HELP, meta: { action } };
      }

      /**
       * 模式开关（粘性）。
       *
       * 变了就必须**把管线拆掉重开**：`maxFrames` / `strategy` 是建管线时定死的参数，
       * 运行中改不了。同时把循环也重建一次 —— 唤醒间隔跟着模式走
       * （逐帧 4 秒 / 常规 8 秒），不重建的话切过去还是旧节奏。
       */
      let modeNote = '';
      if (typeof args.scene === 'boolean' && args.scene !== sceneMode) {
        sceneMode = args.scene;
        try { runner.stop(); } catch { /* 没在跑 */ }
        stopLoop('换模式');
        loopScene = null;
        modeNote = sceneMode
          ? '已切到**逐帧模式**：每换一次场景给你一张满幅图（一张图 = 一个画面）。'
            + '只在演示/逐场景播报时用；说完话接着调 watch，换场景时我会叫你。'
          : '已切回**常规模式**：一张图装几帧、攒够才发。';
        log(modeNote.replace(/\*\*/g, ''));
        pendingModeNote = modeNote;
      }

      /**
       * 节奏（粘性）。**这是"太密了 / 省点钱"唯一真正生效的入口。**
       *
       * 光靠模型在 `say` 里答应没用 —— 出图频率和唤醒间隔都是插件参数，
       * 不改参数就是不改行为。所以听到"慢一点 / 省点钱"就传 `pace:"calm"`。
       */
      let wantPace = args.pace ? String(args.pace).toLowerCase() : null;
      // 旧名兼容：`action` 曾短暂用过，收到就走新档
      if (wantPace === 'action') wantPace = 'game-economic';
      /**
       * 档位：模型传 `tier` 才会走到这里，没传就保持当前值。
       * 不在 schema 里教它什么时候用 —— 见 `tool-spec.js` 那段注释。
       */
      const wantTier = args.tier ? String(args.tier).toLowerCase() : null;
      /**
       * 模型只能选这四档。**`custom` 故意不给它** —— 那是一张八项的表，
       * 模型填不准（它看不到当前档位分布），传了 `custom` 却没有表等于什么都不改。
       */
      if (wantTier && TIER_MODES.includes(wantTier) && wantTier !== tierMode) {
        tierMode = wantTier;
        log(`档位改成 ${wantTier}`);
      }

      if (wantPace && PACES[wantPace] && wantPace !== paceMode) {
        paceMode = wantPace;
        try { runner.stop(); } catch { /* 没在跑 */ }
        stopLoop('换节奏');
        loopScene = null;
        const t = {
          calm: '已切到**省电节奏**：20 分以上才算换画面，最多 30 秒叫你一次。',
          normal: '已切回**默认节奏**：12 分算换画面，最多 15 秒叫一次。',
          dense: '已切到**灵敏节奏**：7 分就算换画面，最多 8 秒叫一次（费钱，只在演示/逐帧时用）。',
          'game-economic': '已切到**动作节奏**：80 分以上才算换画面，出帧按"攒够 30 秒运动量"算，'
            + '最多 20 秒叫一次，每张图最多 8 帧（全屏游戏/高速画面用，信息量比 normal 少）。',
        }[wantPace];
        pendingModeNote = [t, pendingModeNote].filter(Boolean).join('\n\n');
        log(t.replace(/\*\*/g, ''));
      }

      if (action === 'watch') {
        // **循环的 owner 必须在等待开始前锁定**。`runner.watch()` 会阻塞 15~40 秒，
        // 这期间任何会话的 `session/event` 都会改写 `lastSessionId`；等它返回再
        // `ensureLoop()` 现取，就会把后续唤醒投到"等待期间最后说话的那个会话"去
        // （issue #1 的复现：watch 在 A 会话发起，结束后循环绑到了 B）。
        // **owner 必须在等待开始前锁定**，而且**优先取"这一次调用"的会话**。
        // `runner.watch()` 会阻塞 15~40 秒，这期间任何会话的 `session/event` 都会改写
        // `lastSessionId`；更根本的是：`lastSessionId` 是"最后说过话的会话"，
        // 多开对话时它天然会被别的会话顶掉 —— 那才是"在 A 里开窗、话投给 B"的根因。
        // 宿主在 `execute(args, exec)` 里本来就给了 `exec.agent`，直接用它。
        // `lastSessionId` 只在拿不到调用身份时兜底（issue #1 的时序修复保持原样）。
        const ownerAtStart = lastCallerSessionId ?? lastSessionId;
        /**
         * region 的三个入口，优先级从高到低：
         *   1. `region:"off"` —— 取消（存的那块一起删掉）
         *   2. `region:"x,y,w,h"` —— 这一次用这块（`srcOf` 负责校验和报错）
         *   3. 都没传 —— 用用户上次框好的那块（`~/.dsh/see-now/region.json`）
         *
         * 第 3 条是这次的重点：**模型不该被要求记住四个数字**。用户框一次，之后
         * 每轮 `watch` 自动就是那块。
         */
        const rawRegion = typeof args.region === 'string' ? args.region.trim() : '';
        const regionOff = /^(off|none|clear)$/i.test(rawRegion);
        const built = srcOf(regionOff ? { ...args, region: undefined } : args);
        if (built.error) return { text: built.error, meta: { ok: false, reason: built.reason ?? 'bad-region' } };
        const src = built.src;
        const stickyRegion = regionOff ? null : (rawRegion ? undefined : loadRegion());
        if (regionOff) {
          clearRegion();
        } else if (rawRegion) {
          // 显式传的 region 也要落盘，否则下一轮 watch 不带 region 就回到整屏
          const parsed = parseRegion(rawRegion);
          if (parsed) {
            try { saveRegion(parsed); } catch { /* 写不了盘不影响这一次 */ }
          }
        }
        // 变了一次说一次：模型要知道自己现在只看这一块，也得知道已经回到整屏
        const regionKey = regionText(stickyRegion ?? src?.region ?? null);
        if (regionKey !== lastRegionKey) {
          lastRegionKey = regionKey;
          pendingModeNote = [
            regionKey
              ? `现在只抓屏幕上的 **${regionKey}** 这一块`
                + `${process.platform === 'linux' ? '（采集流坐标）' : '（屏幕物理像素）'}`
                + '—— 画面之外的东西你看不到，'
                + '也不要假设整屏发生过什么。'
              : '已经回到**整屏**，不再只抓那一块。',
            pendingModeNote,
          ].filter(Boolean).join('\n\n');
        }
        // **封顶必须小于宿主给这个工具的 timeoutMs**（见 tool-spec）：工具自己挂得比
        // 宿主的死线还久，到点就不是"返回一张图"，而是整条调用被 abort（还会顺带 abort signal）。
        const seconds = Math.min(
          Number(args.seconds) > 0 ? Number(args.seconds) : DEFAULT_BLOCK_SEC,
          MAX_BLOCK_SEC,
        );
        const requestedMinFrames = Number(args.minFrames) > 0 ? Number(args.minFrames) : 1;
        // **逐帧模式和 minFrames 互斥**：逐帧一张图就 1 帧，`minFrames > 1` 永远等不满，
        // 会一路等到超时再报"画面没变"——那是假故障。让 minFrames 让路（它只是
        // "别给我太碎的图"，而逐帧本来就要碎），并把这句说出去，别让人以为设了 5 就真有 5。
        const minFrames = sceneMode ? 1 : requestedMinFrames;
        if (sceneMode && requestedMinFrames > 1) {
          pendingModeNote = [
            `逐帧模式下每张图只有 1 帧，\`minFrames: ${requestedMinFrames}\` 这条路上不生效（已按 1 处理）。`
            + '要按帧数攒图，先 `see_now({scene:false})`。',
            pendingModeNote,
          ].filter(Boolean).join('\n\n');
        }
        if (src?.kind) lastSrcKind = src.kind;
        const r = await runner.watch({
          seconds,
          minFrames,
          motionDetail: args.motionDetail === true && !sceneMode,
          src,
          // 存下来的那块（undefined = 这次没提，保持原样；null = 显式取消）
          region: regionOff ? null : stickyRegion,
          quality: args.quality ? String(args.quality).toLowerCase() : null,
          // 逐帧模式：一张图一帧 + 档位固定 1（铺满）；常规按节奏定切点门槛。
          // 参数变了 runner 会自己重开管线。
          opts: {
            ...(sceneMode ? SCENE_OPTS : {}),
            // 档位自带的管线覆盖（`action` 用：积分阈值、每张帧数、兜底间隔…）。
            // 逐帧模式不吃这套 —— 它自己已经定死了 maxFrames/strategy。
            ...(sceneMode ? {} : (PACES[paceMode].pipeline ?? {})),
            /**
             * 每帧多大。`tierMode` 变了签名就变，runner 会自己重开管线（约 0.5 秒），
             * 不用在这里手动 stop。逐帧模式由 `SCENE_OPTS` 钉成 `single`，这里跳过。
             */
            ...(sceneMode ? {} : { strategy: tierMode }),
            // 设置页选了「自定义」时把那张表带上；模型改过档位后就不再是 custom 了
            ...(sceneMode || tierMode !== 'custom' ? {} : { tierMap: tuning.tierMap }),
            // **文件回放（看视频）走视频最优门槛**：实测 27 段短视频上，cutAbs 7 的切点 F1 是 56.8%，
            // 默认 12 只有 51.9%（12fps 采样本来就会吃掉一部分快切）。屏幕采集不受影响。
            // 用户显式传了 pace 就尊重用户。
            cutAbs: (sceneMode
              ? PACES.dense
              : (lastSrcKind === 'file' && !wantPace && paceMode === 'normal' ? PACES.dense : PACES[paceMode])).cutAbs,
          },
          signal: run?.signal ?? null,
        });
        if (!r.ok) {
          /**
           * 用户关掉了「屏幕读取总开关」（issue #77）。
           *
           * 这句话要说死三件事：不是故障、重试没用、**你没有权限打开它**。
           * 不写第三条的话，模型会去翻别的 action 找绕过的路（`window show` / `region`），
           * 而那些路全都是白跑 —— 闸在 runner 的 `guardReason` 里，比它们都早。
           */
          if (r.reason === 'disabled-by-user') {
            return {
              text: '用户关掉了「屏幕读取」总开关，现在不许采集屏幕。\n'
                + '**这不是故障，也不要重试、更不要换参数绕开** —— 闸在你调不动的层。\n'
                + '能打开它的只有用户自己：设置页的开关，或者 `/seenow on`。\n'
                + '想继续看就直接请他打开；在那之前别再说"我在看着你"。',
              meta: { ok: false, reason: 'disabled-by-user', enabled: false },
            };
          }
          // 用户关过窗：**只有他重新要求看，才允许再开**。这一条以前只靠工具描述
          // 里的一句"别再调了"，模型不照做就会把窗重新弹出来。
          if (r.reason === 'hung-up') {
            return {
              text: '用户已经关掉了悬浮窗，这一轮看屏幕结束了。\n'
                + '**别再自己重试 `watch`**（重试也不会开窗）。\n'
                + '怎么重新开始，按用户的说法选一条：\n'
                + '- 用户说"接着看 / 再看一眼"：先 `see_now({action:"window", show:true})`，'
                + '它会解除这条挂断，然后正常 `watch` 即可；\n'
                + '- 用户自己点了托盘图标或 `Ctrl+Alt+W` 把窗拉回来：直接 `watch` 就行（会自动解除）；\n'
                + '- 用户只是要看一个本地视频：`watch` 时显式传 `source:"file"` + `path`，'
                + '显式来源一律放行。',
              meta: { ok: false, reason: 'hung-up' },
            };
          }
          // 文件回放放完了：不能自动从头重播，必须显式再传一次来源。
          if (r.reason === 'file-ended') {
            return {
              text: `这个文件已经放完了（${r.path ?? ''}）。\n`
                + '**不会自动重播**。要再看一遍就显式传 `source:"file"` + `path`，'
                + '要接着看屏幕就传 `source:"screen"`。',
              meta: { ok: false, reason: 'file-ended', path: r.path ?? null },
            };
          }
          if (r.reason.startsWith('rtmp-')) {
            if (r.reason === 'rtmp-source-active') return {
              text: '已有采集正在运行。请先停止，再显式选择新的来源或 RTMP 端口。',
              meta: { ok: false, reason: r.reason },
            };
            const msg = r.reason === 'rtmp-waiting' ? '正在等待本机 OBS 推流，尚未收到视频帧。'
              : r.reason === 'rtmp-disconnected' ? 'OBS 视频推流已断开。'
                : r.reason === 'rtmp-failed' ? 'RTMP 接收失败，未收到视频帧。' : 'RTMP 接收已停止。';
            return { text: `${msg}${r.reason === 'rtmp-failed' && r.error ? `\n${r.error}` : ''}\n不会自动切换到整屏。`
              + (r.reason === 'rtmp-waiting' ? '' : '要重新监听，请显式选择 `source:"rtmp"`。'),
            meta: { ok: false, reason: r.reason, waited: +r.waited.toFixed(1) } };
          }
          if (r.reason === 'cancelled') {
            return {
              text: '这一轮被取消了（用户按了停止，或者调用超时），等待已经结束。\n'
                + '他想接着看时说一声，再调 `see_now({action:"watch"})`。',
              meta: { ok: false, reason: 'cancelled', waited: +r.waited.toFixed(1) },
            };
          }
          if (r.userText) {
            return {
              text: `用户刚说话：「${r.userText}」——但这一刻还没收到画面（刚开或刚发完）。\n`
                + '先回答他，需要看图就再调一次 `see_now`。',
              meta: { ok: false, reason: r.reason, userText: r.userText, waited: +r.waited.toFixed(1) },
            };
          }
          return {
            text: r.reason === 'no-change'
              ? `看了 ${r.waited.toFixed(0)} 秒，画面基本没变（不够 ${minFrames} 帧就不发）。`
                + '\n再等一会儿，或者直接问用户想让你看什么。'
              : `没看成（${r.reason}）${r.error ? `：${r.error}` : ''}。`,
            meta: { ok: false, reason: r.reason, waited: +r.waited.toFixed(1) },
          };
        }
        // **拿到第一张图之后就把钟起起来** —— 这是"看一眼就完"和"一直看下去"的分界线。
        // 之后每攒够一张，循环会自己叫醒你，不用你再调。
        const lp = ensureLoop(ownerAtStart);
        const out = await attachAndReturn(ctx, r.sheets, {
          waited: r.waited, partial: r.partial, quality: r.quality,
          userText: r.userText ?? null,
          say: said,
          looping: Boolean(lp) && !lp.stopped(),
          loopWakes: lp ? lp.state().wakes : 0,
        }, { sessionId: ownerAtStart });
        /**
         * **窗被藏起来时必须当面说清**，否则就是"你说'眼睛开上了'，屏幕上什么都没有"。
         * 只在藏着的时候加这一句（正常情况不加噪音），并给出唯一能用的那条指令。
         */
        if (r.windowOpen === false) {
          // 窗压根没开起来（最常见：没有带 tkinter 的 python）。这时候 `say` 同样是石沉大海，
          // 但**不能**叫模型去 show —— show 改的是配置，解决不了"进程起不来"。
          const why = runner.status().window?.reason;
          return {
            ...out,
            text: `${out.text}\n\n**悬浮窗没开起来${why ? `（${why}）` : ''}** —— 用户看不到也听不到你的 \`say\`。`
              + '\n别说"我在看着你"这类话；先在正文里告诉他这个情况（正文能到，`say` 到不了）。',
            meta: { ...out.meta, windowOpen: false },
          };
        }
        /**
         * 判断"用户是不是真的看不见"，**以窗口自报的可见性为准**。
         *
         * `windowHidden()` 只读配置文件（意图）；这里要回答的是事实。
         * 实测踩过：配置写着 `hidden:true`，窗口其实好好的（残留状态已被自愈写回，
         * 只是这一拍还没刷盘）—— 照着配置提示"用户看不见"就是纯噪音；
         * 反过来配置 `hidden:false`、Python 侧 withdraw 了，提示就该出现。
         */
        const wr = windowReport();
        const invisible = wr.visible === null ? windowHidden() : !wr.visible;
        if (!invisible) return out;
        return {
          ...out,
          text: `${out.text}\n\n${windowLine(wr)}\n`
            + '**用户看不到你的 `say`** —— 窗是藏起来的。'
            + '要他看见就调 `see_now({action:"window", show:true})`。',
          meta: { ...out.meta, windowHidden: true, windowState: wr.state },
        };
      }

      if (action === 'peek') {
        /**
         * 总开关关掉时**不能落到下面那句"手上还没有画面"**：
         * 那句话会把责任推给"还没攒到"，模型于是继续等、继续 peek（issue #77）。
         * 和 `watch` 的分支共用同一套说法，免得同一个状态两处口径不一致。
         */
        if (!runner.enabled()) {
          return {
            text: '用户关掉了「屏幕读取」总开关，现在没有画面可给。\n'
              + '**别重试** —— 只有用户自己能打开（设置页的开关 / `/seenow on`）。',
            meta: { ok: false, reason: 'disabled-by-user', enabled: false },
          };
        }
        const s = runner.peek();
        const st = runner.status();
        // 走 peek 路线的会话也要有循环：不然模型摘完这一张就结束，没人再叫它。
        // **但采集都停了就别起** —— 起一个下一拍就自杀的钟只是噪音。
        // 注意 `s` 现在是**数组**：空数组是 truthy，不能直接 `!s`
        const lp = (s?.length || st.running || st.pending) ? ensureLoop(lastCallerSessionId) : null;
        if (!s?.length) {
          return {
            text: '手上还没有画面（刚开或刚发完，下一张还在攒）。\n'
              + `循环${!lp || lp.stopped() ? '没在跑' : '在跑'} —— 攒够我会叫你；要看此刻可以调 \`see_now({action:"watch"})\`。`,
            meta: { ok: false, reason: 'no-sheet', loop: lp?.state() ?? null },
          };
        }
        return await attachAndReturn(ctx, s, { looping: Boolean(lp) && !lp.stopped() }, { sessionId: callerSessionOf(run) });
      }

      if (action === 'latest') {
        /**
         * **自检入口**：立刻给手上最新的一张，哪怕它是几秒前已经交付过的（issue #83）。
         *
         * 和 `peek` 的三条硬区别，别改：
         *   1. 不吃队列、不碰预留 —— 取了这一张，正常路径的下一张 `peek` 还是那一张；
         *   2. 不写 `lastSaw`、不进唤醒评分 —— 低分帧经这条路过一遍，不能把"没变化"教成"变了"；
         *   3. 明确回报 `stale` / `ageMs` —— 调用方必须知道自己在看几秒前的画面，
         *      否则"这句话到底显示没有"这种核对会被旧图糊过去。
         */
        if (!runner.enabled()) {
          return {
            text: '用户关掉了「屏幕读取」总开关，现在没有画面可给。\n'
              + '**别重试** —— 只有用户自己能打开（设置页的开关 / `/seenow on`）。',
            meta: { ok: false, reason: 'disabled-by-user', enabled: false },
          };
        }
        const s = runner.latest();
        if (!s) {
          return {
            text: '一张图都还没有（刚开窗，或还没攒够第一张）。\n'
              + '先调 `see_now({action:"watch", timeoutSec:15})` 等一张出来，之后这条 `latest` 就能立刻给图了。',
            meta: { ok: false, reason: 'no-sheet', stale: false },
          };
        }
        const ageMs = s.ageMs;
        const ageSec = ageMs === null ? null : +(ageMs / 1000).toFixed(1);
        const out = await attachAndReturn(ctx, [s], {}, { sessionId: callerSessionOf(run) });
        return {
          ...out,
          text: `${out.text}\n\n---\n**这是手上最新的一张${ageSec === null ? '' : `，${ageSec} 秒前出的`}**`
            + `${ageSec !== null && ageSec > 2 ? '（已经交付过）' : ''}。\n`
            + '`latest` 只回看、不推进：它不唤醒你、不改「最后一帧」记录，'
            + '要看此刻仍然是 `peek`（取不到才说明真的没新画面）。',
          meta: { ...out.meta, stale: true, ageMs },
        };
      }

      if (action === 'pause' || action === 'resume' || action === 'seek' || action === 'configure') {
        // 本地视频回放控制。屏幕和摄像头源会被明确拒绝（不假装成功）。
        const r = action === 'seek' ? await runner.seek(args.position)
          : action === 'configure' ? await runner.configure({ quality: args.quality })
            : await runner[action]();
        return {
          text: r.ok ? (r.text ?? `文件操作完成：${action}`) : (r.text ?? `文件操作未完成：${r.reason}`),
          meta: { ok: r.ok !== false, reason: r.reason ?? null, playback: r.playback ?? null },
        };
      }

      if (action === 'start') {
        // 总开关优先于一切参数：关掉了就不解析 src、不碰采集（issue #77）
        if (!runner.enabled()) {
          return {
            text: '用户关掉了「屏幕读取」总开关，起不了采集。\n'
              + '**别重试** —— 只有用户自己能打开（设置页的开关 / `/seenow on`）。',
            meta: { ok: false, reason: 'disabled-by-user', enabled: false },
          };
        }
        const built = srcOf(args);
        if (built.error) return { text: built.error, meta: { ok: false, reason: built.reason ?? 'bad-region' } };
        const r = await runner.start({ src: built.src ?? { kind: 'screen' } });
        if (r.blocked === 'rtmp-source-active') return {
          text: '已有采集正在运行。请先停止，再显式选择新的来源或 RTMP 端口。',
          meta: { ok: false, reason: r.blocked },
        };
        /**
         * `meta` **只能回纯量**。
         *
         * 以前这里直接 `meta: r`，而 `r.params` 是管道的内部参数对象（含 undefined / 函数位），
         * 宿主序列化时报 `value is not lossless JSON`，整个工具调用失败 —— 用户看到的是
         * "第一次 `start` 就报错，`watch`/`peek` 却正常"（issue #60）。
         * `stop` 一直是 `{ok:true}`，只有这里漏了，所以按白名单挑字段。
         */
        /**
         * issue #82 第 1 条：`start` 只起采集，**窗要 `watch` 才开**。
         * 中间那段时间采集在跑、窗不在，写进 chat.jsonl 的话没人看得见 ——
         * 这句话必须进返回值（只写文档的话模型不会去读）。
         */
        const noWindowNote = windowAlive()
          ? ''
          : '\n（窗还没开：`start` 只起采集，**开窗要 `watch`**。这期间 `say` 没有人看得见。）';
        return {
          text: r.source.kind === 'rtmp'
            ? `本机 RTMP：${r.source.url}（${runner.status().rtmpState === 'receiving' ? '正在接收视频' : '等待 OBS 推流'}）。`
            : r.already ? '已经在看了。'
            : `开始看 ${r.source.kind}（引擎 ${r.engine}）${r.warning ? `。⚠️ ${r.warning}` : '。'}${noWindowNote}`,
          meta: {
            ok: true,
            already: Boolean(r.already),
            engine: r.engine ?? null,
            sourceKind: r.source?.kind ?? null,
            quality: r.quality ?? null,
            warning: r.warning ?? null,
          },
        };
      }

      if (action === 'stop') {
        /**
         * **窗一起收掉**（issue #76）。
         *
         * 以前只停循环和采集、把窗留在屏幕上，理由写在文案里（"窗口还开着"）——
         * 但循环没了就意味着 `chat.jsonl` 再没有人消费：用户在窗里打的字回车有反应、
         * 永远不会有人回，`status` 还写着"窗口：活着 · 显示中"。用户侧看到的就是
         * "它还在听吗？"的静默失败。
         *
         * `/seenow off` 一直是连窗一起关的；两个入口对同一件事给出两种结果，本身就是坑。
         * 现在共用 `shutDownAll()`（顺序：先停循环，再停采集，最后关窗 ——
         * 循环先停掉，关窗就不会被判定成"用户关窗"而落一条挂断）。
         */
        shutDownAll({
          stopLoop: (reason) => stopLoop(reason),
          stopCapture: () => runner.stop(),
          closeWindow: () => closeWindow(),
        }, '手动 stop');
        return {
          text: '停了。窗口也关了 —— 想再看就说一声，调一次 watch 会重新开窗。',
          meta: { ok: true },
        };
      }

      /**
       * 悬浮窗的显示 / 隐藏 / 状态。
       *
       * **这是"窗在但看不见"的唯一出口。** 以前没有它：模型发现窗被藏起来了，
       * 只能去读 `~/.dsh/watch-window.json`，又没有写权限，于是答
       * "我这边只有读权限，发不了「显示」指令"（2026-11-03 社区反馈）。
       *
       * 改的是窗口进程每 250ms 轮询的那份文件，所以**不用重启窗口**，一拍就生效。
       */
      if (action === 'window') {
        const wants = typeof args.show === 'boolean' ? args.show : null;
        const wantsDanmaku = typeof args.danmaku === 'boolean' ? args.danmaku : null;
        let changed = null;
        let dm = null;
        let resumed = null;
        if (wants !== null) {
          // `show` 和 `hidden` 方向相反，换算只在 hiddenForShow 一处
          changed = setWindowHidden(hiddenForShow(wants), { log });
          log(`悬浮窗${wants ? '显示' : '最小化'}${changed.changed ? '' : '（本来就是）'}`);
        }
        /**
         * `show:true` = 用户明确说"我要看见它" → 顺带解除挂断（issue #59）。
         *
         * 以前关窗之后本轮就再也调不动 `watch`（只认"窗被用户自己重新打开"），
         * 而拒绝语里又没说怎么出来 —— 社区用户试了六种写法才放弃。
         * 这里是那条明确的门：模型只会在用户要求时才调 `show:true`。
         */
        if (wants === true) {
          resumed = runner.resumeByUser();
          if (resumed.wasHungUp) log('挂断已解除，下一次 watch 会重新开窗。');
        }
        if (wantsDanmaku !== null) {
          dm = setWindowDanmaku(wantsDanmaku, { log });
          log(`弹幕${wantsDanmaku ? '开' : '关'}${dm.changed ? '' : '（本来就是）'}`);
        }
        const r = windowReport();
        /**
         * 刚写完配置的这一拍，窗口那边还没跟上：`_sync_visible()` 每 250ms 读一次，
         * 心跳每秒才写一次。所以 `visible` 可能还是上一秒的值。
         * 不区分的话，`show:true` 刚成功就会输出"已让悬浮窗显示出来 \n 窗口：**藏起来的**"，
         * 自相矛盾，还会顺带触发下面那条"用户现在看不到任何东西"的警告。
         */
        // 写的是"想让它可见/隐藏"，r.hidden 是窗口自报的事实：两者不一致才算还没跟上。
        // `hiddenForShow(wants)` = 期望落盘后的 hidden，拿它比而不是拿 `wants` 比（方向相反）。
        const lagging = Boolean(changed?.changed) && r.hidden !== hiddenForShow(wants);
        const head = wants === null
          ? '悬浮窗现在是这样：'
          : wants
            ? (changed?.error ? `没改成显示（${changed.error}），现状：` : '已让悬浮窗显示出来。')
            : (changed?.error ? `没改成隐藏（${changed.error}），现状：` : '已把悬浮窗藏起来（采集照常，只是看不见）。');
        return {
          text: `${head}\n${windowLine(r)}`
            + (resumed?.wasHungUp
              ? '\n**之前的"用户关窗"已解除** —— 下一次 `watch` 会重新开一个窗（采集也会重开）。'
              : '')
            + (dm ? `\n弹幕已${dm.danmaku ? '打开（台词会从屏幕顶部飘过）' : '关掉'}。` : '')
            + (lagging ? '\n（这一行还是上一秒的状态，最多 1 秒后刷新。）' : '')
            + (r.alive ? '' : '\n窗没开着 —— 下一次 `watch` 会重新开一个。')
            + (r.alive && r.hidden && wants !== false && !lagging
              ? '\n**用户现在看不到任何东西**：要么 `see_now({action:"window", show:true})`，'
                + (dm?.danmaku ? '要么就靠弹幕说话（弹幕开着）。' : '要么就别再用 `say` 说话，等他主动问。')
              : ''),
          meta: {
            ok: changed ? !changed.error : (dm ? !dm.error : true),
            window: r,
            changed: changed?.changed ?? false,
            danmaku: dm?.danmaku ?? readWindowDanmaku(),
          },
        };
      }

      /**
       * 框一块屏幕给它看（`action:"region"`）。
       *
       * 为什么要有这条：`region:"x,y,w,h"` 是 PR #9 加的，但**谁来量这四个数**是
       * 没人解决的问题 —— 让用户去截图软件里读像素不现实。这里起一个全屏取框窗
       * （`pick_region.py`，和悬浮窗共用同一个带 tkinter 的 python），拖一下松手，
       * 坐标直接落盘，之后 `watch` 默认就用它。
       *
       * 会**阻塞到用户框完**（最长 3 分钟）。调用前最好先 `say` 一句"屏幕上会变暗，
       * 拖个框就行"，否则用户不知道那块黑罩子是哪来的。
       */
      if (action === 'region') {
        if (/^(off|none|clear)$/i.test(String(args.region ?? '').trim())) {
          const had = loadRegion();
          clearRegion();
          lastRegionKey = null;
          return {
            text: had ? `已取消区域（原来是 ${regionText(had)}），下一次 watch 抓整屏。` : '本来就没设区域，现在还是整屏。',
            meta: { ok: true, region: null },
          };
        }
        const linux = process.platform === 'linux';
        const active = linux ? runner.status() : null;
        const stream = active?.running && active.source?.engine === 'portal' ? active.stream : null;
        if (linux && (!stream?.width || !stream?.height)) {
          return {
            text: '请先调用 `see_now({action:"start", source:"screen"})`，选好显示器后再框选区域。',
            meta: { ok: false, reason: 'no-active-screen-stream' },
          };
        }
        if (stream?.position?.some(value => value !== 0)) {
          return {
            text: '当前共享的显示器和取框窗口起点不同。请共享位于桌面原点的显示器，或直接传入该流的区域坐标。',
            meta: { ok: false, reason: 'picker-screen-mismatch' },
          };
        }
        const r = await pickRegion({ log, stream });
        if (!r.ok) {
          const why = {
            cancelled: '用户取消了框选（Esc / 右键），什么都没改。',
            timeout: '等了三分钟没框完，取框窗已经收掉了。',
            'no-python': `找不到能跑取框窗的 python（要带 tkinter）：${r.detail ?? ''}`,
            'no-script': `取框脚本不见了：${r.detail ?? ''}`,
            failed: `取框失败：${r.detail ?? ''}`,
          }[r.reason] ?? `取框没成（${r.reason}）。`;
          return { text: why, meta: { ok: false, reason: r.reason, detail: r.detail ?? null } };
        }
        const t = regionText(r.region);
        lastRegionKey = t;
        const coordinates = linux ? '采集流坐标' : '屏幕物理像素';
        pendingModeNote = `用户刚框好一块：**${t}**（${coordinates}）。下一次 watch 只看这一块。`;
        log(`区域已选：${t}`);
        return {
          text: `框好了：**${t}**（${r.region.w}×${r.region.h}，${coordinates}）。\n`
            + '从现在起 `watch` 默认只抓这块，不用再传 `region`。\n\n'
            + '- 抓的是**屏幕上正在显示的像素**：这块被别的窗口挡住，你看到的就是挡住它的那个窗口。\n'
            + '- 没接 OBS，抓不到后台窗口、最小化的窗口。\n'
            + (linux ? '' : '- 只在主屏有效；框到主屏外面会被拒绝（gdigrab 不接受负偏移）。\n')
            + '换一块：再调一次 `see_now({action:"region"})`；不要了：`see_now({action:"region", region:"off"})`。',
          meta: { ok: true, region: r.region },
        };
      }

      if (action === 'offload') {
        const askedTrigger = args.trigger === undefined ? tuning.imageTrigger : Number(args.trigger);
        const askedKeep = args.keep === undefined ? tuning.imageKeep : Number(args.keep);
        const trigger = Number.isFinite(askedTrigger) && askedTrigger >= 0 ? Math.floor(askedTrigger) : tuning.imageTrigger;
        const keep = Number.isFinite(askedKeep) && askedKeep >= 0 ? Math.floor(askedKeep) : tuning.imageKeep;
        const r = await runOffload({ trigger, keep }, { sessionId: callerSessionOf(run) });
        return { text: r.text, meta: r.meta };
      }

      if (action === 'status') {
        const s = runner.status();
        // 窗口状态只算一次：`windowLine()` 内部会 `windowReport()`，下面 meta 又要一份 ——
        // 每次都是"读 pid + 读心跳 + 读配置"，status 被模型反复调，没必要算两遍
        const windowNow = windowReport();
        const voice = voiceState();
        const lp = loop?.state() ?? null;
        /**
         * 图库水位：**只报"本次采集"出了几张**，不假装知道整个会话。
         *
         * 说清楚为什么只能这样：一张图落在宿主附件库里，被会话历史的 attachmentId
         * 引用着，谁引用谁留存；宿主不会回收，插件也读不到别人的会话日志。
         * 所以这里给的是"这一趟看了多少"，换算按 798×450 的实测口径
         * （222 token / 约 130 KB 一张），只当量级参考，别当账单。
         */
        const sheets = s.stats?.sheets ?? 0;
        const estKTok = Math.round(sheets * 222 / 1000);
        const estMB = Math.round(sheets * 130 / 1024);
        return {
          text: (s.enabled
            ? ''
            : '⛔ 屏幕读取：**已被用户关掉**（这是他的总开关，不是故障）。\n'
              + '   采集与取图全都停了；只有他能打开 —— 设置页那一格，或 `/seenow on`。\n')
            + (s.running
            ? `在看 ${s.source?.kind}${s.source?.engine === 'portal' ? '/portal' : ''} @${s.size?.[0]}×${s.size?.[1]}（${s.quality}，${s.since}s，收到 ${s.frames} 帧，留帧 ${s.stats?.kept ?? 0}，出图 ${s.stats?.sheets ?? 0}）`
              + `${s.lastError ? `\n⚠ ${s.lastError}` : ''}`
            : `没在采集（${s.idleSec}s 前停的）${s.lastError ? `\n⚠ ${s.lastError}` : ''}`)
            + (s.rtmpState ? `\nOBS RTMP：${({ waiting: '等待推流', receiving: '正在接收视频', disconnected: '推流已断开', failed: '接收失败', stopped: '已停止' })[s.rtmpState]}` : '')
            // 循环状态单独一行：**"模型答一句就停"时第一个要看的就是它**
            + `\n循环：${loopLine(lp)}`
            // 队列：手上有没有攒着没取走的图 —— `pending` 一直是 1 时模型不会收到新图，只会一直被叫
            + `\n队列：${s.pending ? `有 ${s.pending} 张没取走（出图序号 ${s.sheets}）` : '空'}`
            // 图库水位：**同一个会话里反复看，历史里的图只会累积**（宿主不回收、压缩也不释放磁盘）
            + (sheets > 0
              ? `\n图库：本次采集出 ${sheets} 张（≈${estKTok}k token、${estMB} MB）`
                + (sheets >= 200
                  ? `\n  ↳ 已经不少了：这些图都留在本会话历史里，每轮请求都会重发。`
                    + '再往下看，重算会越来越贵 —— 建议新开一个会话继续。'
                  : '')
              : '')
            // 预留：**"叫醒了却没图"这两个数一起看** —— `pending 空 + 预留有` 是正常的
            // （图已经叫醒、等人来 peek）；两个都空而模型说没图，才是真的空手
            + `${s.reserved ? ` · 预留 1 张（${s.reserved.ageSec}s 前叫醒的，等 peek 取）` : ''}`
            + `${s.takes?.peekEmpty ? ` · peek 空过 ${s.takes.peekEmpty}/${s.takes.peek} 次` : ''}`
            // 窗口：**"它在看但我什么都没看到"时第一个要看的就是这一行**
            + `\n${windowLine(windowNow)}`
            + (s.window?.ok === false && s.window?.reason ? `\n  ↳ 开窗失败：${s.window.reason}` : '')
            // 指示框：用户屏幕上的"有人在看"。采集时被裁掉，所以模型看到的结果里没有它
            + (s.indicator?.running
              ? `\n指示框：在（逻辑 ${s.indicator.logicalWidth}×${s.indicator.logicalHeight}；`
                + '采集流里不含它，所以不裁）'
              : '')
            // 模式：逐帧时一张图只有一帧、铺满；常规是多帧拼格
            + `\n模式：${sceneMode ? '逐帧（一张图 = 一个场景，铺满）' : '常规（多帧拼一张）'}`
            + ` · 节奏：${sceneMode ? 'dense（跟逐帧走）' : paceMode}`
            + `（切点门槛 ${(sceneMode ? PACES.dense : PACES[paceMode]).cutAbs}，`
            + `最多 ${sceneMode ? 4 : PACES[paceMode].wakeGapSec} 秒叫一次）`
            // 门槛是常数，归一之后它的含义变了（"参考亮度下"的 12）—— 不写出来会对不上账
            + (tuning.scoreNormalize ? ' · 亮度归一开（暗场/黑边已补偿）' : ' · 亮度归一关')
            // 超省模式是"一次交几张"，和"多久叫一次"是两件事，单独说
            + (tuning.wakeBatch > 1 ? `\n超省模式：攒够 ${tuning.wakeBatch} 张才交（一轮看完，省上下文重算）` : '')
            /**
             * 档位分布：**"格子怎么变了"有两级原因**（节奏 → 密度 → 档位，再由映射偏移），
             * 只报"节奏"看不清。这一行能分出"帧太少所以格子大"和"映射被改了"。
             */
            + tierLine(s.stats?.tierHist, {
              style: tierMode, mode: tuning.tierMode, curve: tuning.tierCurve,
            })
            // 收工线：用户改过 see-now.json 时要能看出来，否则"怎么陪我一会儿就停了"查不到
            + `\n收工线：连续 ${tuning.maxAutonomousWakes} 次叫醒没人理`
            + ` · ${tuning.idleStopMin > 0 ? `没开窗时 ${tuning.idleStopMin} 分钟没说话` : '空闲线已关闭'}`
            + `${tuning.path && tuning.maxAutonomousWakes === 8 && tuning.idleStopMin === 3 ? '（默认）' : `（${tuning.path}）`}`
            // 命令：`/` 菜单里有没有这一项 —— 用户"打了 / 找不到它"时第一眼要看的
            + `\n命令：/${COMMAND_NAME}${commandRegistered ? ' 已注册（`/` 菜单里能看到）' : ' 未注册（宿主没有 commands 服务）'}`
            // 区域：只看一小块时，模型得知道自己看到的不是整屏
            + `\n区域：${regionText(s.lastSource?.region ?? loadRegion()) ?? '整屏'}`
            // 采集流的坐标系：Linux 上 region 的 x,y,w,h 就是按这个尺寸量的
            + (s.stream?.width ? `（采集流 ${s.stream.width}×${s.stream.height}，region 坐标用这个空间）` : '')
            // 声音单独一行：听不到声音时第一个要看的就是这里
            + `\n声音：${voice.speakers > 0
              ? `已接上 ${voice.adapters.join(', ') || '适配器'}（${voice.speakers} 个会出声的订阅者）`
              : voice.configured
                ? `配了 ${voice.configured} 但没挂上（${voice.reason ?? '原因未知'}）`
                : '没配 —— 写 ~/.dsh/voice.json 的 {"adapter":"…"} 才有声音'}`
            // 听声音（视频里的台词）：**"它不知道台词"时第一个要看的就是这一行**
            + `\n听声音：${listenLine(s.listen)}`
            // 宿主 cookie 拥挤度：只快满了才出现（满了之后插件根本起不来，提醒不到）
            + cookieWarnLine(),
          meta: { ...s, voice, loop: lp, window: windowNow },
        };
      }

      return { text: `未知 action: ${action}（可用 watch / peek / latest / start / stop / status / window / region / offload / help）`, meta: { action } };
    },
  };

  /**
   * 注册工具。**单独兜住"已经被别人注册过"**：装了两次（profile 的 bundles 里有一份、
   * 又在 patch 里插了一份）时这里会抛 `tool "see_now" is already registered`。
   * 以前这句会一路冒到 `apply()` 的兜底里，把整个插件判死 —— 连窗和循环都不起。
   * 现在只记一行，让已经注册的那一份继续工作。
   */
  try {
    disposers.push(ctx.tools.register(defineTool(toolObj)));
    // 注册成功要留一行：出问题时"加载失败"（有 plugin-error.log）和"装了两份、被去重"
    // 是两回事，没有这行只能靠猜。
    log(`已注册工具 ${TOOL_NAME}（v${VERSION}）`);
  } catch (e) {
    const msg = String(e?.message ?? e);
    if (!/already registered/i.test(msg)) throw e;
    /**
     * 装了两份：另一份已经在供货。**这一份必须整个退掉** —— 只是"不注册工具"的话，
     * 它的 runner / 常驻循环 / 窗口照样起来，于是同一个模型被两套循环各叫一次。
     */
    log(`工具 ${TOOL_NAME} 已经注册过了（${msg}）—— 这一份直接退出，避免两套循环同时叫醒模型`);
    for (const d of disposers.reverse()) { try { d?.(); } catch { /* 收不干净也不能再炸 */ } }
    return () => {};
  }

  /**
   * 注册 `/seenow`：用 `/` 直接把悬浮窗叫出来。
   *
   * 三条约束，每一条都有原因：
   *   - **拿不到 `commands` 服务就安静跳过**：headless / 老宿主 / 当普通 Node 库用时
   *     这个插件必须照常加载，为了一个可选入口让整棵树挂掉是最糟的取舍
   *     （所以走 `ctx.get('commands')`，**不加进 `inject`**）；
   *   - 命令里**不提交用户消息**：它只负责开窗/起采集/绑循环，然后投一句话给模型；
   *   - 绑循环用**发起命令的这个会话**（`invocation.agent`），不是"最后说过话的会话"。
   */
  try {
    const disposeCmd = registerSeenowCommand(ctx, {
      log,
      openWindow: (o) => openWindow({ ...o, log }),
      closeWindow: () => closeWindow(),
      setWindowHidden: (hidden) => setWindowHidden(hidden, { log }),
      startCapture: async () => {
        const built = srcOf({});
        if (built.error) return { error: built.error };
        return runner.start({ src: built.src ?? { kind: 'screen' } });
      },
      stopCapture: () => { try { runner.stop(); } catch { /* 没在跑 */ } },
      ensureLoop: (owner) => ensureLoop(owner ?? null),
      // `invocation.agent` 拿不到时的兜底：命令至少还能绑到"最近一次发起调用的会话"
      getCaller: () => lastCallerSessionId ?? lastSessionId,
      getLoop: () => loop,
      stopLoop: (reason) => stopLoop(reason),
      statusText: () => statusSummary(),
      // 总开关（issue #77）：命令是用户侧入口，所以能改，而且**落盘**
      setScreenEnabled: (next) => applyEnabled(next),
    });
    if (disposeCmd) {
      disposers.push(disposeCmd);
      commandRegistered = true;
      log(`已注册命令 /${COMMAND_NAME}`);
    } else {
      log(`/${COMMAND_NAME} 没注册：宿主没有 commands 服务（不影响 see_now 工具）`);
    }
  } catch (e) {
    log(`/${COMMAND_NAME} 注册失败：${e?.message ?? e}`);
  }

  return () => { for (const d of disposers.reverse()) d?.(); };
}
