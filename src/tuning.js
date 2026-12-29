/**
 * tuning.js — `~/.dsh/see-now.json`：用户自己的节奏参数。
 *
 * 为什么要这个文件：`MAX_AUTONOMOUS_WAKES`（8 次）和 `IDLE_STOP_MS`（3 分钟）
 * 原来写死在 `loop.js`，而**悬浮窗开着时「3 分钟没人说话」那条不判** ——
 * 于是 8 次叫醒就是实际的最长陪看时长（normal 档 15 秒一次 ≈ 2 分钟）。
 * 想让它多陪一会儿的用户只能改源码，或者每次开新会话先手动 `pace:"calm"`（#8）。
 *
 * 和 voice.json / tts.json / asr.json 一个套路：放 `$DSH_HOME`，不进 profile，
 * 所以 `dsh plugin update` 不会覆盖。**改完要重开 DSH**（启动时读一次，
 * 每帧读盘是拿帧率换便利，不划算）。
 *
 * 所有字段都可选；写错类型就退回默认值并记一条 warn —— 配置永远不该把插件弄挂。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
// `tiers.js` 是叶子模块（不 import 任何东西），拿它的默认表当默认值不会成环。
// **不许在这里手抄一份数字** —— 抄了就会和 tiers.js 漂移。
import { LEVEL_THRESHOLDS } from './tiers.js';

/** 与 loop.js 的常量保持一致；这里放默认值是为了不形成反向依赖。 */
export const TUNING_DEFAULTS = Object.freeze({
  /**
   * **用户侧的「屏幕读取总开关」**（issue #77 第 3 条），默认开。
   *
   * 为什么需要它：在这之前，"别看了"只有两个入口，`stop` 和 `pause`，**都是模型调的**；
   * 用户自己唯一能按的是关窗。也就是"关掉看屏幕"这件事得先说服模型去做 —— 方向反了。
   * 用户的原话很直接：「一不小心会向 AI 输入大量无效画面」。
   *
   * 关掉之后 `watch` / `start` / `peek` 一律硬拒（不是软提示），且**只有用户侧入口能打开**：
   * 设置页的开关、`/seenow on`。`see_now` 工具**没有**任何能打开它的 action ——
   * 模型自己能解开的闸不算闸（和 `guardReason` 里的 `hung-up` 同一个道理）。
   *
   * 和 `hungUp` 的区别：`hungUp` 允许"显式传了来源"放行（用户明确说了要看什么），
   * 这个开关**连显式来源也不放行** —— 它表达的是"我不许你看屏幕"，不是"这一轮不想看"。
   */
  enabled: true,
  maxAutonomousWakes: 8,
  idleStopMin: 3,
  defaultPace: 'normal',
  /**
   * 采集与打分的**帧率**（默认 12）。
   *
   * 采集侧（`capture.js`）和 `pipeline.js` 用的是**同一个值**（`runner` 里
   * `fps: p.constants.fps` 传下去），所以两者不会漂。
   *
   * 它只影响两件事：① 采集多久出一帧；② `pipeline` 里"秒 ↔ 帧"的换算比例
   * （积分阈值 `4×fps×3`、密度窗 `dtFrames/fps`）。**阈值本身全是秒/分数**，
   * 所以改帧率不会让切点判定变松变紧。
   *
   * ⚠️ 唯一按**帧数**写的是三处内部窗口（`smoothFrames` 6 / `BAR_WINDOW` 24 /
   * `cutBgWindow` 6），它们由 `timeNormalizeFrames` 按 `帧数/12×fps` 折算，
   * 秒数恒定。默认开，且 `fps: 12` 时折算系数正好 1，行为逐位不变。
   *
   * 手机上同一台机请求 12 可能落到 15（AE 只给固定档），所以 App 那边取的是
   * **实测值**而不是这里的请求值。
   */
  fps: 12,
  /**
   * 超省模式：攒够几张图才交给模型（1 = 现在这样，攒满一张就交）。
   *
   * 省的不是图的钱 —— 一张 798×450 只有 222 token，多带两张几乎不要钱。
   * 省的是**每一轮请求都要把整个上下文重过一遍**的那笔：按实测 142k 的会话算，
   * 3 张一起交比分 3 次交，输入侧少算 2/3。会话越短省的越少。
   *
   * **光攒不交是不省的**：叫醒了却还是一次只给一张，剩下两张它还得再 peek 两次，
   * 等于又变回三轮。所以 `takeSheets()` 必须把队列里攒下的一次全给出去。
   */
  wakeBatch: 1,
  /**
   * **攒批的第二个出口**（issue #77 第 4 条）：队列里最老那张排了这么久就交，不用等凑够张数。
   * `0` = 关掉，只按 `wakeBatch` 张数判。
   *
   * 为什么需要它：静止画面（看文档、看代码）要 45~90 秒才够 3 张 —— 用户点开始是想
   * "现在就看看"，等一分半才听到第一句，攒批省下的那点钱完全不值。
   *
   * 15 秒是**折中**：比 `wakeMinGapSec`（8 秒）宽一档，静止屏幕上通常能攒到 1~2 张；
   * 又远小于"凑够 3 张"的 45~90 秒。调小等于逼近 `wakeBatch=1` 的频率，调大就把人晾着。
   */
  batchMaxWaitMs: 15_000,
  /**
   * 会话里涨到多少张**本插件出的图**就动手省（`imageTrigger`）。**0 = 关掉张数这一维**。
   *
   * 为什么不直接"一到留底数就省"：留 8 张时，第 9 张进来省 1 张、第 10 张再省 1 张 ——
   * **每出一张图就改一次历史，前缀缓存每轮全量失效**，比不省还贵得多（实测口径见 offload.js）。
   * 拆成「触发线 20 / 留底 8」后，攒 12 张才重算一次。
   *
   * 旧默认是 300 / 100：DSH 0.4 的模型适配器单次请求只给 50 张 / 20 MiB（pi-ai）或 20 MiB
   * inline（DeepSeek），100 张早就撞预算了 —— 2026-12-29 起对齐到 20 / 8。
   */
  imageTrigger: 20,
  /**
   * 省完保留最近几张（`imageKeep`）。**必须小于** `imageTrigger`，否则一触发就白省。
   */
  imageKeep: 8,
  /** 会话里本插件出的图总字节涨到多少 MB 就动手省（0 = 关掉字节这一维）。 */
  imageTriggerMB: 16,
  /** 省完保留的总字节上限（MB）；0 = 字节维不限。非 0 时必须小于 `imageTriggerMB`。 */
  imageKeepMB: 8,
  /**
   * 档位映射：这张图里每帧占多大格子。
   *
   * `standard` 把 1 档压成 1/2（默认）；`native` 原样不压；`full` 整体降一档（格子更大）；
   * `compact` 整体升一档（格子更小）；`custom` 走 `tierMap` 逐档查表。
   *
   * 以前这条只能用 `watch({opts:{strategy}})` 传，而模型从来不会传 —— 等于没得配。
   */
  tierStyle: 'standard',
  /** `custom` 时的查表：第 i 个数 = "档位 i+1 映射到哪一档"。默认恒等。 */
  tierMap: [1, 2, 3, 4, 5, 6, 7, 8],
  /**
   * 档位**怎么算出来**（见 `pipeline.js` 的 `tierMode`）：
   *
   * - `density`（默认）：过去 1 秒平均每秒几帧 —— 这一带节奏快不快；
   * - `weight`：出图时按变化分切面积 —— 变化越大越值得占地方。
   *
   * 曾经还有 `dwell`（按停留时长），五段素材零次胜出，已删（见 `tiers.js` 里的注释）。
   */
  tierMode: 'density',
  /**
   * 七道阈值取哪一套：`docx`（照抄 docx）/ `perceptual`（按人眼瞬时记忆定标）/ `custom`。
   *
   * `custom` 读 `tierThresholds`，**和曲线互斥**：选了 custom 就只看数组，不看曲线名。
   */
  tierCurve: 'docx',
  /** `custom` 时的七道阈值（帧/秒，必须严格递增）。默认就是 docx 那一套。 */
  tierThresholds: [...LEVEL_THRESHOLDS],
  // 「上一句说多久，就等多久再叫下一轮」（见 pacing.js）。false = 退回固定 8 秒。
  speechPacing: true,
  /**
   * 变化日志：交付时在图下面附一段「这期间屏幕怎么动的」（时间 / 变化分 / 方位）。
   * 默认关 —— 每次交付加约 100 token，属于按需打开的能力，不该改所有人的默认成本。
   */
  changeLog: false,
  /**
   * 亮度归一 + 黑边补偿（见 `cuts.js` 的 `normalizeScore`）。默认开。
   *
   * 关掉等于回到 0.1.3 的绝对分：夜戏/暗调影视剧的真切点只有约 5 分，门槛 12 够不着；
   * 2.39:1 的片子上下黑边把分数打了 75 折。**亮场（V ≥ 160）无黑边时它逐位不变**，
   * 所以留着不影响日常屏幕，只在暗场/宽银幕上起作用。
   */
  scoreNormalize: true,
  /**
   * **为凑行高最多裁掉多少画面**（`pack.solve` 的裁切预算，默认 0.1）。
   *
   * 老行为是 0.3：格子可以被拉成 1.3:1 再 cover 裁掉溢出一维 —— 混合档位的一张图里
   * 多数格子会少掉 10~23% 的画面，而那部分模型**永远看不到**。
   *
   * | 值 | 效果（400 条随机序列实测，平均每张能装几帧） |
   * |---|---|
   * | `0`（默认） | 一格不裁 · 8.28 帧 |
   * | `0.1` | 最多裁 10% · 8.35 帧（+0.8%，不值） |
   * | `0.2` | 最多裁 20% · 8.70 帧（+5.1%） |
   * | `0.3` | 0.4.0 之前的老行为 · 9.02 帧（+8.9%） |
   *
   * 默认取 0：多 flush 一次很便宜，被裁掉的那圈画面却永远看不到。
   */
  maxCrop: 0,
});

/**
 * 「听声音」那一链的延迟参数（`see-now.json` 的 `listen` 段）。
 *
 * 这几个数决定"视频里说的话多久之后能变成台词"，是全链路唯一能调的地方：
 *
 * ```
 * 开口 ──silence/maxSeg 断句──▶ 落盘 ──pollMs──▶ 转写 ──▶ 台词可读
 *        └─ liveMin/liveStep：长句不等断句，先给一版临时台词
 * ```
 *
 * `live` 那组是 2026-11-04 加的：实测本地 paraformer 转 1.5 秒音频只要 140ms，
 * 而长句要等 `maxSeg`（3 秒）强切才动 —— **等断句的时间是转写本身的 20 倍**。
 */
export const LISTEN_DEFAULTS = Object.freeze({
  /**
   * 用哪个转写器（`auto` / `host` / `local`，见 listen.js 的 `resolveTranscriber`）。
   *
   * 默认 `auto` = 宿主优先、没有就回落本地 —— 社区用户那边不用装任何东西。
   * 另外两个是**说到做到**：指定了就不偷偷换成另一个。之所以要这个开关：
   * 两者转出来的东西不一样（宿主 SenseVoice 走 CPU、70ms 级；自建服务往往是 GPU、
   * 带字级时间码），而原来写死宿主优先，等于自己搭了服务也用不上。
   */
  prefer: 'auto',
  /**
   * 声音从哪来（Windows）。`auto` 先试进程回环，起不来回落设备回环；`device` 是老的整机回环；
   * `process` 只抓目标进程树 —— TTS 在别的进程里，天然不会"听见自己"（issue #34）。
   *
   * 默认 `auto`：新系统上自动变好，旧系统/没目标进程时行为与以前完全一样。
   */
  source: 'auto',
  /**
   * 进程回环抓谁（进程名，如 `chrome.exe`）。留空 = 自动找"正在出声、且不是播放器"的那个。
   *
   * 为什么不默认写 `chrome.exe`：看视频的可能是 Chrome / Edge / mpv / PotPlayer，
   * 写死一个等于对别的用户失效；自动挑 + 配置覆盖才是 #34 讨论出来的形态。
   */
  targetProcess: '',
  /** 长句「边说边出字幕」：说满 `liveMin` 秒就先转一版，整句落盘后覆盖它。 */
  live: true,
  /** 说满这么多秒才发第一版快照。1.0 秒的片段质量明显掉（实测丢一半），1.5 可用，1.8 稳。 */
  liveMin: 1.8,
  /** 之后每这么多秒刷新一次。**别低于 1.0** —— 转写服务是串行的，压太密只会互相排队。 */
  liveStep: 1.2,
  /** 静音多久算一句说完。0.35 是"人话气口"的下限，再低会把"第一个维/度是技术"切成两半。 */
  silence: 0.35,
  /** 一句话最长多少秒强切。长句靠 `live` 提前出字幕，这里不必再压。 */
  maxSeg: 3.0,
  /** Node 扫目录的间隔（毫秒）。直接计进延迟，200 → 100 净省 100ms。 */
  pollMs: 100,
});

/** 可用节奏。和 runner.js 的 PACES 同步，但不在模块层 import（避免环形依赖）。 */
export const PACES_KEYS = Object.freeze(['calm', 'normal', 'dense', 'game-economic']);

/**
 * 转写服务的三种选择。
 *
 * `auto` 的顺序就是回落方向：宿主能用就用宿主，没有再找本地。
 * `host` / `local` 是严格的（找不到就明说没有，不换一个顶上）。
 */
export const PREFER_KEYS = Object.freeze(['auto', 'host', 'local']);

/** 采集来源：`auto`（先进程回环、失败回退）、`device`（老行为）、`process`（只抓目标进程）。 */
export const LISTEN_SOURCES = Object.freeze(['auto', 'device', 'process']);

/**
 * 档位映射的四种取法。
 *
 * `native` / `full` / `compact` 和 `tiers.js` 的 `STRATEGIES` 同名，
 * `custom` 是设置页展开八个下拉的那一档（走 `tierMap`）。
 * 注意 `single`（逐帧模式固定整幅）**不在这里**：它是逐帧模式的内部约定，不该被用户改。
 */
export const TIER_STYLES = Object.freeze(['standard', 'native', 'full', 'compact', 'custom']);

/** 档位怎么算出来。与 `pipeline.js` 的 `tierMode` 同名。`dwell` 已删（零次胜出）。 */
export const TIER_MODE_KEYS = Object.freeze(['density', 'weight']);

/** 七道阈值取哪一套。`custom` 走 `tierThresholds`。 */
export const TIER_CURVE_KEYS = Object.freeze(['docx', 'perceptual', 'custom']);

function dshHome(env) {
  return env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
}

export function tuningPath(env = process.env) {
  return join(dshHome(env), 'see-now.json');
}

const clampInt = (value, min, max, fallback) => {
  // 只收数字或非空数字字符串。`Number(null)` / `Number('')` / `Number(false)` 都是 0，
  // 不拦住的话面板清空输入框（JSON 里是 null）会被静默当成 0 —— 比如把「空闲收工」
  // 或「省略触发线」直接关掉，而不是报校验错误。
  if (typeof value !== 'number' && typeof value !== 'string') return fallback;
  if (typeof value === 'string' && value.trim() === '') return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

/**
 * `listen` 段。每项都夹在自己那段区间里，越界退回默认并记一条 warn ——
 * 写成 `"silence": "0.3"`（字符串）这种也必须能跑，配置不该把听声音弄停。
 */
function readListen(raw) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const out = { ...LISTEN_DEFAULTS };
  const bad = [];

  if (src.prefer !== undefined) {
    if (PREFER_KEYS.includes(src.prefer)) out.prefer = src.prefer;
    else bad.push(`listen.prefer 只能是 ${PREFER_KEYS.join(' / ')}，已用默认 auto`);
  }
  if (src.source !== undefined) {
    if (LISTEN_SOURCES.includes(src.source)) out.source = src.source;
    else bad.push(`listen.source 只能是 ${LISTEN_SOURCES.join(' / ')}，已用默认 auto`);
  }
  if (src.targetProcess !== undefined) {
    if (typeof src.targetProcess !== 'string') bad.push('listen.targetProcess 必须是字符串（进程名）');
    else if (src.targetProcess.length > 120) bad.push('listen.targetProcess 太长（>120 字符），已忽略');
    else out.targetProcess = src.targetProcess.trim();
  }
  if (src.live !== undefined) {
    if (typeof src.live === 'boolean') out.live = src.live;
    else bad.push('listen.live 只能是 true / false');
  }
  // 判据必须看**原始值**，不能看夹回后的值：`clampNum(x, min, max, out[key])` 越界时
  // 返回的 fallback 就是 `out[key]` 本身，于是 `v !== out[key]` 恒为 false ——
  // 越界的值悄悄被夹回、一条警告都不留（用户以为改生效了）。反方向也错：合法但
  // 不等于默认的值（`silence: 0.5`）会被报成"必须在 0.15–1.5 之间"。
  const num = (key, min, max) => {
    if (src[key] === undefined) return;
    const want = Number(src[key]);
    const ok = Number.isFinite(want) && want >= min && want <= max;
    if (!ok) bad.push(`listen.${key} 必须在 ${min}–${max} 之间（秒）`);
    out[key] = ok ? want : out[key];
  };
  num('liveMin', 0.8, 6);
  num('liveStep', 0.4, 4);
  num('silence', 0.15, 1.5);
  num('maxSeg', 0.8, 15);

  if (src.pollMs !== undefined) {
    const n = Number(src.pollMs);
    const ok = Number.isInteger(n) && n >= 50 && n <= 1000;
    if (!ok) bad.push('listen.pollMs 必须是 50–1000 的整数（毫秒）');
    out.pollMs = ok ? n : out.pollMs;
  }
  // 快照间隔必须小于强切上限，否则一遍都发不出来
  if (out.live && out.liveStep > out.maxSeg) {
    bad.push('listen.liveStep 不能大于 maxSeg，已按 maxSeg 收窄');
    out.liveStep = out.maxSeg;
  }
  return { listen: out, warnings: bad };
}

/**
 * @param {{env?:NodeJS.ProcessEnv, readFile?:typeof readFileSync}} [opts]
 * @returns {{maxAutonomousWakes:number, idleStopMin:number, idleStopMs:number,
 *            defaultPace:string, path:string, warnings:string[]}}
 */
export function readTuning({ env = process.env, readFile = readFileSync } = {}) {
  const path = tuningPath(env);
  const warnings = [];
  let raw = {};
  try {
    raw = JSON.parse(readFile(path, 'utf8')) ?? {};
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      warnings.push('see-now.json 不是 JSON 对象，整份忽略');
      raw = {};
    }
  } catch (err) {
    // ENOENT 是正常的（没配过）；其它错误要说出来，否则用户改坏了也不知道
    if (err?.code !== 'ENOENT') warnings.push(`see-now.json 读不了：${err?.message ?? err}`);
    raw = {};
  }

  /**
   * 总开关。**只认真正的布尔** —— 写成 `"false"` 是最容易踩的坑（字符串是真值，
   * 用户以为关掉了，实际一直开着），所以类型不对就报出来并回默认（开）。
   */
  let enabled = TUNING_DEFAULTS.enabled;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled === 'boolean') enabled = raw.enabled;
    else {
      warnings.push(`enabled 只能是 true / false（收到 ${JSON.stringify(raw.enabled)}），已用默认 true`);
    }
  }

  const maxAutonomousWakes = clampInt(
    raw.maxAutonomousWakes, 1, 200, TUNING_DEFAULTS.maxAutonomousWakes,
  );
  if (raw.maxAutonomousWakes !== undefined && maxAutonomousWakes === TUNING_DEFAULTS.maxAutonomousWakes) {
    const n = Number(raw.maxAutonomousWakes);
    if (!(Number.isInteger(n) && n >= 1 && n <= 200)) {
      warnings.push('maxAutonomousWakes 必须是 1–200 的整数，已用默认 8');
    }
  }

  // 0 = 关掉这条收工线（愿意一直陪着的人自己负责）
  const idleStopMin = clampInt(raw.idleStopMin, 0, 1440, TUNING_DEFAULTS.idleStopMin);
  if (raw.idleStopMin !== undefined && Number(raw.idleStopMin) !== idleStopMin) {
    warnings.push('idleStopMin 必须是 0–1440 的整数（分钟），已用默认 3');
  }

  /**
   * 采集帧率。README 的 `see-now.json` 示例里一直写着 `"fps": 12`，
   * 但 `readTuning` **从没解析过它** —— 写了也不生效，`index.js` 拿到 undefined 后
   * 由采集层退回默认 12。这里补上解析（5–30，整数），行为不变、文档不再骗人。
   */
  let fps = TUNING_DEFAULTS.fps;
  if (raw.fps !== undefined) {
    const n = Number(raw.fps);
    if (Number.isInteger(n) && n >= 5 && n <= 30) fps = n;
    else warnings.push('fps 必须是 5–30 的整数，已用默认 12');
  }

  const wakeBatch = clampInt(raw.wakeBatch, 1, 4, TUNING_DEFAULTS.wakeBatch);
  if (raw.wakeBatch !== undefined && Number(raw.wakeBatch) !== wakeBatch) {
    warnings.push('wakeBatch 必须是 1–4 的整数（攒够几张图才交），已用默认 1');
  }

  /**
   * 攒批的第二个出口（issue #77 第 4 条）：0 = 关；上限 120 秒（再长就等于没有这个出口）。
   * `wakeBatch: 1` 时它天然不起作用 —— 一张就叫，没有"攒"这回事。
   */
  const batchMaxWaitMs = clampInt(raw.batchMaxWaitMs, 0, 120_000, TUNING_DEFAULTS.batchMaxWaitMs);
  if (raw.batchMaxWaitMs !== undefined && Number(raw.batchMaxWaitMs) !== batchMaxWaitMs) {
    warnings.push('batchMaxWaitMs 必须是 0–120000 的整数（毫秒，0 = 关），已用默认 15000');
  }

  // 触发线：0 = 关掉；留底：0 = 全省（只留触发线之后新来的）
  let imageTrigger = clampInt(raw.imageTrigger, 0, 2000, TUNING_DEFAULTS.imageTrigger);
  if (raw.imageTrigger !== undefined && Number(raw.imageTrigger) !== imageTrigger) {
    warnings.push(`imageTrigger 必须是 0–2000 的整数（0 = 关闭），已用默认 ${TUNING_DEFAULTS.imageTrigger}`);
  }
  let imageKeep = clampInt(raw.imageKeep, 0, 2000, TUNING_DEFAULTS.imageKeep);
  if (raw.imageKeep !== undefined && Number(raw.imageKeep) !== imageKeep) {
    warnings.push(`imageKeep 必须是 0–2000 的整数，已用默认 ${TUNING_DEFAULTS.imageKeep}`);
  }

  /**
   * `keep >= trigger` 是**没意义**的配置：一触发就想省，结果发现不用省。
   * 不拒绝加载（配置不该把插件弄挂），把它夹到 `trigger - 1` 并说一声。
   */
  if (imageTrigger > 0 && imageKeep >= imageTrigger) {
    const fixed = Math.max(0, imageTrigger - 1);
    warnings.push(`imageKeep（${imageKeep}）必须小于 imageTrigger（${imageTrigger}），已改为 ${fixed}`);
    imageKeep = fixed;
  }

  // 字节维（MB）：0 = 这一维关掉/不限
  let imageTriggerMB = clampInt(raw.imageTriggerMB, 0, 1024, TUNING_DEFAULTS.imageTriggerMB);
  if (raw.imageTriggerMB !== undefined && Number(raw.imageTriggerMB) !== imageTriggerMB) {
    warnings.push(`imageTriggerMB 必须是 0–1024 的整数（MB，0 = 关闭），已用默认 ${TUNING_DEFAULTS.imageTriggerMB}`);
  }
  let imageKeepMB = clampInt(raw.imageKeepMB, 0, 1024, TUNING_DEFAULTS.imageKeepMB);
  if (raw.imageKeepMB !== undefined && Number(raw.imageKeepMB) !== imageKeepMB) {
    warnings.push(`imageKeepMB 必须是 0–1024 的整数（MB，0 = 不限），已用默认 ${TUNING_DEFAULTS.imageKeepMB}`);
  }
  if (imageTriggerMB > 0 && imageKeepMB > 0 && imageKeepMB >= imageTriggerMB) {
    const fixed = Math.max(0, imageTriggerMB - 1);
    warnings.push(`imageKeepMB（${imageKeepMB}）必须小于 imageTriggerMB（${imageTriggerMB}），已改为 ${fixed}`);
    imageKeepMB = fixed;
  }

  let tierStyle = TUNING_DEFAULTS.tierStyle;
  if (raw.tierStyle !== undefined) {
    const want = String(raw.tierStyle ?? '').trim();
    if (TIER_STYLES.includes(want)) tierStyle = want;
    else {
      // 警告里带上提交值：`writeTuning` 靠“警告是否变多”判断本次提交是否合法。
      // 如果两条不同的坏值产生同一句警告，历史坏值会遮住新坏值，用户看到保存成功，
      // 实际却被静默换成默认值。
      warnings.push(`tierStyle 只能是 ${TIER_STYLES.join(' / ')}（收到 ${JSON.stringify(want)}），已用默认 ${TUNING_DEFAULTS.tierStyle}`);
    }
  }

  /**
   * 逐档映射。**坏值逐项忽略，不整份作废** —— 用户手改 `see-now.json` 时写错一个数字，
   * 不该让另外 7 档也跟着回到默认。长度不足按默认补齐，超出截断。
   */
  let tierMap = [...TUNING_DEFAULTS.tierMap];
  if (raw.tierMap !== undefined) {
    if (Array.isArray(raw.tierMap)) {
      // 数组没有"只写想改的那一项"这回事 —— 少写就是漏配，说清楚比默默补齐好
      if (raw.tierMap.length !== 8) {
        warnings.push(`tierMap 必须是 8 个数（现在是 ${raw.tierMap.length} 个），缺的按默认补齐`);
      }
      for (let i = 0; i < 8; i += 1) {
        const n = Number(raw.tierMap[i]);
        if (Number.isInteger(n) && n >= 1 && n <= 8) tierMap[i] = n;
        else if (raw.tierMap[i] !== undefined) warnings.push(`tierMap[${i + 1}] 必须是 1–8 的整数，已用 ${i + 1}`);
      }
    } else {
      warnings.push('tierMap 必须是 8 个数字的数组，已用默认映射');
    }
  }

  /**
   * 档位怎么算 + 七道阈值取哪一套。
   *
   * 阈值那一组**必须严格递增**：`createTiers` 的滞回是「升档越 `up[i]`、降档跌穿
   * `down[i]`」，一旦不递增，两道阈值的滞回带会互相盖住，档位会卡在某一档不动 ——
   * 表现是"改了阈值完全没反应"，最难查。所以宁可整份退回默认并说明。
   */
  let tierMode = TUNING_DEFAULTS.tierMode;
  if (raw.tierMode !== undefined) {
    const want = String(raw.tierMode ?? '').trim();
    if (TIER_MODE_KEYS.includes(want)) tierMode = want;
    else if (want === 'dwell') {
      // 这个值是**真存在过**的，不能只报"只能是 density / weight" —— 用户会以为自己拼错了，
      // 翻半天配置。明确说它被删了、为什么删。
      warnings.push('tierMode 的 "dwell"（按停留时长）已移除：真实素材上零次胜出，已用默认 density');
    } else {
      warnings.push(`tierMode 只能是 ${TIER_MODE_KEYS.join(' / ')}，已用默认 density`);
    }
  }

  let tierCurve = TUNING_DEFAULTS.tierCurve;
  if (raw.tierCurve !== undefined) {
    const want = String(raw.tierCurve ?? '').trim();
    if (TIER_CURVE_KEYS.includes(want)) tierCurve = want;
    else warnings.push(`tierCurve 只能是 ${TIER_CURVE_KEYS.join(' / ')}，已用默认 docx`);
  }

  let tierThresholds = [...TUNING_DEFAULTS.tierThresholds];
  if (raw.tierThresholds !== undefined) {
    if (!Array.isArray(raw.tierThresholds)) {
      warnings.push('tierThresholds 必须是 7 个数字的数组，已用默认那一套');
    } else {
      const src = raw.tierThresholds;
      if (src.length !== 7) {
        warnings.push(`tierThresholds 必须是 7 个数（现在是 ${src.length} 个），缺的按默认补齐`);
      }
      const parsed = [];
      for (let i = 0; i < 7; i += 1) {
        const n = Number(src[i]);
        const ok = Number.isFinite(n) && n > 0;
        if (!ok && src[i] !== undefined) {
          warnings.push(`tierThresholds[${i + 1}] 必须是正数（帧/秒），已用默认 ${TUNING_DEFAULTS.tierThresholds[i]}`);
        }
        parsed.push(ok ? n : TUNING_DEFAULTS.tierThresholds[i]);
      }
      // 单项坏值已经各自退回默认，这里只判"合并后整条还增不递增"
      let increasing = true;
      for (let i = 1; i < 7; i += 1) if (!(parsed[i] > parsed[i - 1])) increasing = false;
      if (increasing) tierThresholds = parsed;
      else warnings.push('tierThresholds 必须从左到右严格递增（帧/秒，阈值越大格子越小），已用默认那一套');
    }
  }

  let defaultPace = TUNING_DEFAULTS.defaultPace;
  if (typeof raw.defaultPace === 'string' && raw.defaultPace.trim()) {
    const want = raw.defaultPace.trim();
    if (PACES_KEYS.includes(want)) defaultPace = want;
    else warnings.push(`defaultPace 只能是 ${PACES_KEYS.join(' / ')}，已用默认 normal`);
  }

  // true / "follow" = 按上一句时长排；"guard" = 旧间隔与说完取更晚；false = 关掉
  let speechPacing = TUNING_DEFAULTS.speechPacing;
  if (raw.speechPacing !== undefined) {
    if (typeof raw.speechPacing === 'boolean') speechPacing = raw.speechPacing;
    else if (raw.speechPacing === 'guard') speechPacing = 'guard';
    else warnings.push('speechPacing 只能是 true / false / "guard"，已用默认 true');
  }

  let changeLog = TUNING_DEFAULTS.changeLog;
  if (raw.changeLog !== undefined) {
    if (typeof raw.changeLog === 'boolean') changeLog = raw.changeLog;
    else warnings.push('changeLog 只能是 true / false，已用默认 false');
  }

  // 只认真正的布尔：写成 `0` / `"false"` 是最容易踩的坑 —— `"false"` 是真值，
  // 用户以为关掉了，实际一直开着。所以类型不对就报出来并回默认。
  let scoreNormalize = TUNING_DEFAULTS.scoreNormalize;
  if (raw.scoreNormalize !== undefined) {
    if (typeof raw.scoreNormalize === 'boolean') scoreNormalize = raw.scoreNormalize;
    else warnings.push('scoreNormalize 只能是 true / false，已用默认 true');
  }

  // 裁切预算：0–0.9 的小数。写 1 或 30 这种（把百分比当小数写）要报出来，别静默取默认
  let maxCrop = TUNING_DEFAULTS.maxCrop;
  if (raw.maxCrop !== undefined) {
    const rawOk = typeof raw.maxCrop === 'number'
      || (typeof raw.maxCrop === 'string' && raw.maxCrop.trim() !== '');
    const n = Number(raw.maxCrop);
    if (rawOk && Number.isFinite(n) && n >= 0 && n <= 0.9) maxCrop = n;
    else warnings.push('maxCrop 必须是 0–0.9 的小数（0.2 = 最多裁 20%），已用默认 0');
  }

  const listenCfg = readListen(raw.listen);
  warnings.push(...listenCfg.warnings);

  return {
    enabled,
    fps,
    maxAutonomousWakes,
    idleStopMin,
    wakeBatch,
    batchMaxWaitMs,
    imageTrigger,
    imageKeep,
    imageTriggerMB,
    imageKeepMB,
    idleStopMs: idleStopMin * 60 * 1000,
    tierStyle,
    tierMap,
    tierMode,
    tierCurve,
    tierThresholds,
    defaultPace,
    speechPacing,
    changeLog,
    scoreNormalize,
    maxCrop,
    listen: listenCfg.listen,
    path,
    warnings,
  };
}

// ------------------------------------------------------------------ 写回（设置面板）

/** 面板能改的顶层键。`idleStopMs` 是派生的，不在这里 —— 传进来会被拒。 */
export const WRITABLE_KEYS = Object.freeze([
  'enabled',
  'maxAutonomousWakes', 'idleStopMin', 'wakeBatch', 'batchMaxWaitMs', 'fps',
  'imageTrigger', 'imageKeep', 'imageTriggerMB', 'imageKeepMB', 'tierStyle', 'tierMap',
  'tierMode', 'tierCurve', 'tierThresholds',
  'defaultPace', 'speechPacing', 'scoreNormalize', 'maxCrop', 'listen',
]);

/** `listen` 段能改的键。 */
export const WRITABLE_LISTEN_KEYS = Object.freeze([
  'prefer', 'source', 'targetProcess', 'live', 'liveMin', 'liveStep', 'silence', 'maxSeg', 'pollMs',
]);

/**
 * 读原始 JSON（不做校验）。`readTuning` 内部那份是内联的，写回需要一个"原样"的副本 ——
 * 合并时要保住用户手写、而面板不认识的键，所以不能拿 `readTuning` 的返回值当底稿
 * （那个已经被夹过、也只含九个字段）。
 */
function readRaw(env, readFile) {
  const path = tuningPath(env);
  try {
    const raw = JSON.parse(readFile(path, 'utf8')) ?? {};
    return (typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  } catch {
    return {};
  }
}

/**
 * 把设置面板提交的值合并进 `see-now.json`。
 *
 * 三条规矩，都是为了"配置不该把插件弄挂"这一条：
 *
 * 1. **只动白名单里的键**。文件里其它键原样保留 —— 用户手写过什么、以后版本加了什么，
 *    面板不认识就不该碰。认不出来的键直接拒，而不是静默丢掉。
 * 2. **校验复用 `readTuning`，不另写一套**。把合并后的内容喂给它，如果警告**变多**了，
 *    说明是这次提交引入的，整份拒写并把原话返回前端。用"变多"而不是"有没有"，
 *    是因为文件里可能本来就躺着一处历史错误，不该因此让面板永远存不进去。
 * 3. **只写用户提交过的键**。改一个值就只多一行，不把九个键全刷一遍 ——
 *    否则用户改完打开文件，会看到一堆他从没设过的默认值。
 *
 * @param {object} patch 面板提交的片段，例如 `{ idleStopMin: 10, listen: { silence: 0.4 } }`
 * @returns {{ok:boolean, path:string, values:object, warnings:string[], rejected:string[]}}
 *   - `values`：规范化之后**实际写进去**的那几个键（越界的值进不来，见规矩 2）
 *   - `warnings`：读取时文件里本来就有的警告（给面板做提醒，不阻塞保存）
 *   - `rejected`：本次被拒的原因，直接显示给用户
 */
export function writeTuning(patch, {
  env = process.env, readFile = readFileSync, writeFile = writeFileSync, mkdir = mkdirSync,
} = {}) {
  const path = tuningPath(env);
  const fail = (...rejected) => ({ ok: false, path, values: {}, warnings: [], rejected });

  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return fail('提交的内容必须是 JSON 对象');
  }
  const unknown = Object.keys(patch).filter((k) => !WRITABLE_KEYS.includes(k));
  if (unknown.length) return fail(`面板不认识这些字段：${unknown.join(', ')}`);

  const raw = readRaw(env, readFile);
  const next = { ...raw, ...patch };

  if (patch.listen !== undefined) {
    const src = patch.listen;
    if (src === null || typeof src !== 'object' || Array.isArray(src)) {
      return fail('listen 必须是一个对象');
    }
    const bad = Object.keys(src).filter((k) => !WRITABLE_LISTEN_KEYS.includes(k));
    if (bad.length) return fail(`listen 里不认识这些字段：${bad.join(', ')}`);
    const base = (raw.listen && typeof raw.listen === 'object' && !Array.isArray(raw.listen)) ? raw.listen : {};
    next.listen = { ...base, ...src };
  }

  // 规矩 2：拿他自己的校验器判，警告变多就是这次提交的问题
  const before = readTuning({ env, readFile });
  const after = readTuning({ env, readFile: () => JSON.stringify(next) });
  const added = after.warnings.filter((w) => !before.warnings.includes(w));
  if (added.length) return { ok: false, path, values: {}, warnings: before.warnings, rejected: added };

  // 规矩 3：只写提交过的键，值取规范化之后的
  const values = {};
  for (const key of Object.keys(patch)) {
    if (key !== 'listen') values[key] = after[key];
  }
  if (patch.listen !== undefined) {
    values.listen = {};
    for (const key of Object.keys(patch.listen)) values.listen[key] = after.listen[key];
  }

  const out = { ...raw, ...values };
  if (values.listen !== undefined) {
    const base = (raw.listen && typeof raw.listen === 'object' && !Array.isArray(raw.listen)) ? raw.listen : {};
    out.listen = { ...base, ...values.listen };
  }

  try {
    mkdir(dirname(path), { recursive: true });
    writeFile(path, `${JSON.stringify(out, null, 2)}\n`, 'utf8');
  } catch (err) {
    // 写不进去要说清楚是哪一步，否则用户看到的是"保存没反应"
    return fail(`写 ${path} 失败：${err?.message ?? err}`);
  }

  return { ok: true, path, values, warnings: before.warnings, rejected: [] };
}

