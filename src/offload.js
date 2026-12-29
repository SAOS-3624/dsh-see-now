/**
 * offload.js — 把会话历史里较早的**插件自己出的图**"省略"掉，让它们不再被发出去。
 *
 * **和 `dsh-video-storyboard/src/storyboard/offload.js` 是同一份逻辑**（两个包独立发版、
 * 不能互相 import，只能各存一份；改这里时**记得同步另一边**），
 * 尤其是 surface 重放的规则、`image/offload` 的校验口径、以及「只省自己的图」的判定。
 *
 * ## 为什么需要它
 *
 * 一张图进了会话历史就跟着每一轮请求走，直到会话结束。宿主不会回收它 ——
 * **但宿主有一个正规机制叫 `image/offload`**：往会话日志里追加一条事件，
 * 声明"这几张图以后换成一段占位文本"，之后 `projectOffloadedImages` 会把它们
 * 替换成 `offloadedImageText`，图就不再进请求、也不会被读盘。
 *
 * 于是图文件可以安全删掉（磁盘下来），会话还能继续聊（占位文本顶上）。
 *
 * ## 为什么不用"把文件换成一张小图"
 *
 * `dsh-attachment-local` 读盘时三重校验（内容 sha256、bytes、width/height），
 * 换内容直接 `ATTACHMENT_CORRUPT` —— 比删掉更糟（删掉是 `ATTACHMENT_NOT_FOUND`，
 * 至少能看出是"文件没了"）。内容寻址存储就是靠这个防掉包的。
 *
 * ## 宿主自己也有这个机制，为什么还要写
 *
 * 宿主只在**请求因为图片预算被拒**时才补做（DSH 0.4 的 pi-ai 默认 50 张 / 20 MiB，
 * DeepSeek 20 MiB inline），撞上才动；而且它按全部图片来。想让"看久了攒到 20 张
 * 就开始省略自己的图"提前生效、又不碰用户截图，得自己调 `session.append`。
 *
 * ## 代价
 *
 * 追加事件会改历史 → 前缀缓存从第一条被省略的消息起失效 → **一次性全量重算**。
 * 所以别频繁调；攒够一批再一次做完（见 `keep` 的语义：一次保留最近 N 张）。
 */

/** 能承载图片的 surface 事件类型（宿主 `image/offload` 校验就认这两种）。 */
const IMAGE_CARRYING = new Set(['user/message', 'tool/result']);

/**
 * 本插件自己出的图的显示名：`see-now-<ts>.png` / `see-now-<ts>-<k>.png` /
 * `see-now-motion-<ts>-<n>.png`（见 `src/index.js` 的 `attachAndReturn`）。
 * 只认数字时间戳（加可选序号），不能写成 `see-now-*.png` 通配 —— 用户自己上传的
 * 文件恰好叫 `see-now-notes.png` 时不能被当成插件出的图省掉。
 * 改命名规则时这里必须一起改；更稳的一层是同进程交付时记下的 `attachmentId`
 * （`rememberOwnedImages`）。
 */
const OWN_IMAGE_NAME = /^see-now-(?:motion-)?\d+(?:-\d+)?\.png$/i;

/** 同进程里由本插件提交过、确认属于本插件的附件 id（重启后靠名字兜底）。 */
const ownedIds = new Set();

/**
 * 记住本插件刚提交的附件引用（`saveImage()` 返回的 `{attachmentId, name, ...}`）。
 * 去重、忽略坏数据，永不做 IO。
 */
export function rememberOwnedImages(images) {
  const list = Array.isArray(images) ? images : [images];
  for (const ref of list) {
    const id = ref?.attachmentId ?? ref?.attachment?.attachmentId;
    if (typeof id === 'string' && id) ownedIds.add(id);
  }
}

/** 一个图片块是不是本插件出的（供 `planOffload` 与单测用）。 */
export function isOwnedImage(block) {
  const attachment = block?.attachment;
  if (!attachment || typeof attachment !== 'object') return false;
  if (typeof attachment.attachmentId === 'string' && ownedIds.has(attachment.attachmentId)) return true;
  return typeof attachment.name === 'string' && OWN_IMAGE_NAME.test(attachment.name);
}

/**
 * 把一条消息里的图按 depth-first 顺序摊平（宿主就是这么编号的）。
 *
 * 顺带取 `bytes` —— 那是**附件原始字节**，和 `objects/<hash>` 里的文件大小逐字节一致
 * （2026-11-06 对 70 张图核过，70/70 相同）。所以体积门槛可以用它精确算。
 *
 * `onlyOwned` 时**仍按全部图片编号**，只是不是本插件出的块不返回 ——
 * 宿主 `imageIndexes` 数的是消息里的所有图片（含用户手传的截图），跳着数会把索引全算错。
 * @param {unknown} content - 消息的 content 数组
 * @param {boolean} onlyOwned - 是否只返回本插件的图
 * @returns {Array<{index:number, bytes:number}>}
 */
function imagesIn(content, onlyOwned = true) {
  const out = [];
  let seen = 0;
  if (!Array.isArray(content)) return out;
  const visit = (blocks) => {
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'image') {
        const index = seen;
        seen += 1;
        if (onlyOwned && !isOwnedImage(block)) continue;
        const b = block?.attachment?.bytes;
        out.push({ index, bytes: Number.isFinite(b) && b > 0 ? b : 0 });
      } else if (Array.isArray(block.content)) {
        visit(block.content);
      }
    }
  };
  visit(content);
  return out;
}

/**
 * 重放 surface，得到"当前还在模型可见历史里"的节点，按出现顺序。
 *
 * 和 `attachments-gc.mjs` 用的是同一套规则：`append` 追加，
 * `{op:'replace',startSeq,endSeq}` 遮蔽区间后把自己追加进来。
 * @param {Array} events - 会话事件（按 seq 升序）
 * @returns {Array<{seq:number, event:object}>}
 */
function replaySurface(events) {
  const nodes = [];
  for (const e of events) {
    const op = e?.surfaceOp;
    if (op === undefined) continue;
    if (op === 'append') {
      nodes.push({ seq: e.seq, event: e });
      continue;
    }
    if (op && op.op === 'replace') {
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (nodes[i].seq >= op.startSeq && nodes[i].seq <= op.endSeq) nodes.splice(i, 1);
      }
      nodes.push({ seq: e.seq, event: e });
    }
  }
  return nodes;
}

/**
 * 已经被省略过的 (seq, index)，避免重复标记 —— 宿主会拒绝重复 target。
 * @param {Array} events
 * @returns {Set<string>} `"seq:index"`
 */
function alreadyOffloaded(events) {
  const done = new Set();
  for (const e of events) {
    if (e?.type !== 'image/offload') continue;
    const targets = e?.data?.targets;
    if (!Array.isArray(targets)) continue;
    for (const t of targets) {
      if (!t || !Array.isArray(t.imageIndexes)) continue;
      for (const i of t.imageIndexes) done.add(`${t.seq}:${i}`);
    }
  }
  return done;
}

/**
 * 算出该省略哪些图：只看**本插件出的图**（`onlyOwned`，默认 true），
 * **保留最新的 `keep` 张且总字节不超过 `keepBytes`，更早的全部标记**。
 *
 * 用户自己贴的截图（附件名不在本插件命名空间里）**永远不动**。
 *
 * `keep` 是**省完之后停在哪**，不是"一到就省" —— 什么时候动手由
 * `planOffloadWithTrigger()` 决定（那边有独立的触发阈值）。
 *
 * 字节和张数是"与"的关系：两个上限都要满足；按张数保留了 `keep` 张，如果它们的总字节
 * 仍超过 `keepBytes`，就从最老的开始再砍，但**永远保留最新的 1 张**（刚交给模型看的那张
 * 不能被自己浇掉）。`keep === 0` 表示全省（手动卸载时的"一张不留"）。
 *
 * @param {Array} events - `session.snapshotEvents()` 的结果
 * @param {{keep?:number, keepBytes?:number, onlyOwned?:boolean}} limits
 * @returns {{targets: Array<{seq:number,imageIndexes:number[]}>, total:number, offloading:number,
 *            kept:number, keptBytes:number, offloadingBytes:number, totalBytes:number}}
 */
export function planOffload(events, limits = {}) {
  const keep = Math.max(0, Math.floor(Number(limits?.keep) || 0));
  const keepBytes = Math.max(0, Math.floor(Number(limits?.keepBytes) || 0));
  const onlyOwned = limits?.onlyOwned !== false;

  const done = alreadyOffloaded(events);
  const nodes = replaySurface(events);

  // 按模型可见顺序把 (seq, index, bytes) 拉平（只包含自己出的图，除非 onlyOwned:false）
  const occurrences = [];
  let totalBytes = 0;
  for (const node of nodes) {
    if (!IMAGE_CARRYING.has(node.event?.type)) continue;
    const content = node.event?.data?.message?.content ?? node.event?.data?.content;
    for (const img of imagesIn(content, onlyOwned)) {
      if (done.has(`${node.seq}:${img.index}`)) continue;
      occurrences.push({ seq: node.seq, index: img.index, bytes: img.bytes });
      totalBytes += img.bytes;
    }
  }

  const total = occurrences.length;
  // 先按张数定出保留段的起点
  let keepStart = Math.max(0, total - keep);

  // 再按字节收紧保留段：从最新的一张往回数，超过 keepBytes 就停；至少保留最新 1 张
  if (keep > 0 && keepBytes > 0 && total > 0) {
    let acc = 0;
    let keptByBytes = 0;
    for (let i = total - 1; i >= 0; i -= 1) {
      const b = occurrences[i].bytes;
      if (keptByBytes === 0 || acc + b <= keepBytes) {
        acc += b;
        keptByBytes += 1;
      } else {
        break;
      }
    }
    keepStart = Math.max(keepStart, total - keptByBytes);
  }

  const picked = occurrences.slice(0, keepStart);
  const kept = occurrences.slice(keepStart);
  const offloadingBytes = picked.reduce((a, o) => a + o.bytes, 0);
  const keptBytes = kept.reduce((a, o) => a + o.bytes, 0);

  // 按 seq 分组（宿主要求同一 seq 的 index 严格递增、且每个 seq 只出现一次）
  const bySeq = new Map();
  for (const { seq, index } of picked) {
    if (!bySeq.has(seq)) bySeq.set(seq, []);
    bySeq.get(seq).push(index);
  }
  const targets = [...bySeq.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([seq, imageIndexes]) => ({ seq, imageIndexes: imageIndexes.sort((a, b) => a - b) }));

  return { targets, total, offloading: picked.length, kept: kept.length, keptBytes, offloadingBytes, totalBytes };
}

/**
 * 带「触发阈值」的计划：**涨到 `trigger` 张（或总字节到 `triggerBytes`）才动手，
 * 一次省到只留 `keep` 张 / `keepBytes` 字节**。
 *
 * ## 为什么要分成两个数
 *
 * 只用 `keep`（一超就省）的话：留 100 张，第 101 张进来省 1 张、第 102 张再省 1 张 ——
 * **每出一张图就改一次历史，前缀缓存每轮全量失效**，比不省还贵。
 * 所以拆成「触发线」和「留底」：涨到触发线才动，一次省到留底。
 *
 * ## 0 语义
 *
 * - `trigger = 0` 且 `triggerBytes = 0`：整个功能关掉。
 * - 任一触发线为 0：这一维不触发（另一维照常）。
 * - `keep = 0`：省完一张不留；`keepBytes = 0`：字节维不限（只按张数留底）。
 *
 * @param {Array} events - `session.snapshotEvents()` 的结果
 * @param {{trigger?:number, keep?:number, triggerBytes?:number, keepBytes?:number, onlyOwned?:boolean}} limits
 * @returns {{triggered:boolean, plan:object, byCount:boolean, byBytes:boolean}}
 */
export function planOffloadWithTrigger(events, limits = {}) {
  const trigger = Math.max(0, Math.floor(Number(limits?.trigger) || 0));
  const keep = Math.max(0, Math.floor(Number(limits?.keep) || 0));
  const triggerBytes = Math.max(0, Math.floor(Number(limits?.triggerBytes) || 0));
  const keepBytes = Math.max(0, Math.floor(Number(limits?.keepBytes) || 0));
  const onlyOwned = limits?.onlyOwned !== false;

  const plan = planOffload(events, { keep, keepBytes, onlyOwned });
  const countArmed = trigger > 0 && trigger > keep;
  const bytesArmed = triggerBytes > 0 && (keepBytes === 0 || keepBytes < triggerBytes);
  const byCount = countArmed && plan.total >= trigger;
  const byBytes = bytesArmed && plan.totalBytes >= triggerBytes;
  const triggered = (byCount || byBytes) && plan.offloading > 0;
  return { triggered, plan, byCount, byBytes };
}

/**
 * 把计划写进会话，并确认落盘。
 *
 * `session.append` 的校验很严（seq 必须是当前 surface 节点、index 严格递增、
 * 不能重复省略），所以**算完立刻写**，中间别 await 别的事情 —— 否则 surface 变了会被拒。
 *
 * @param {object} session - `agent.session`
 * @param {Array<{seq:number,imageIndexes:number[]}>} targets
 * @param {object|null} sessions - 用来 flush 的 sessions 服务（可空）
 * @returns {Promise<{ok:boolean, reason?:string}>}
 */
export async function applyOffload(session, targets, sessions = null) {
  if (!session?.append) return { ok: false, reason: 'no-session' };
  if (!Array.isArray(targets) || targets.length === 0) return { ok: true, reason: 'nothing-to-do' };
  try {
    session.append('image/offload', { targets });
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e).slice(0, 200) };
  }
  try {
    if (sessions?.flush) await sessions.flush(session);
  } catch {
    /* flush 失败不算失败：事件已经 append 进内存，下一次落盘会带上 */
  }
  return { ok: true };
}
