# Changelog

## [0.5.1] - 2026-12-29

### Fixed — 代码审计修复（窗口协议 / 换源 / 省略匹配 / 面板校验 / ASR 子进程）

- **`window` action 状态滞后判断写反**：`show:true`/`show:false` 后用 `r.hidden !== hiddenForShow(wants)` 判断心跳是否跟上；以前拿布尔 show 和 hidden 直接比，方向相反，刚 show 成功仍可能提示“用户看不到任何东西”。
- **窗口协议 `ready` 被当成启动即死**：`acceptWindowProtocol` 的 `record.ready(record)` 传了恒真对象，`openWindowOnce` 的 `Promise.race` 直接判定窗口死亡并换下一个解释器，协议窗口永远起不来；现在 ready 传 `null`、closed/failed 传错误对象，同一批报文先 ready 后 closed 时按最终状态兜底，失败时清全局 `protocol` 指针。
- **运行中显式换源被静默忽略**：`watch` 重开条件补 `srcChanged`（kind/path/url/device），文件 A→B、屏幕↔文件会跳过 hotSwap 并按 `oneShot` 重启；`start()` 在旧 run 仍在时先 `run.stop()` 再 spawn 新进程，避免旧进程继续往新管线灌帧；`reuse` 热切换不再用带 `oneShot` 的 opts 覆盖 `runOpts`。
- **省略匹配过宽**：`OWN_IMAGE_NAME` 收紧为 `^see-now-(?:motion-)?\d+(?:-\d+)?\.png$`，用户恰好命名为 `see-now-notes.png` 的上传图片不再被当成插件图计数/省略（同进程 `attachmentId` 兜底保留）。
- **设置面板清空输入框被静默当成 0**：`tuning.js` 的 `clampInt` 只接受数字或非空数字字符串，`null`/`''`/`false`/`[]` 不再悄悄变成 0（会误关 `idleStopMin` / `imageTrigger` 等）；补 `imageKeep` 越界警告；`maxCrop` 同样拒绝非数字类型。
- **ASR 子进程异步 `error` 未监听**：`ensureService` 与 `createListener.start` 补 `error` 监听，spawn 失败（ENOENT/EACCES）返回可读原因而不是触发 `uncaughtException` 打崩宿主；`createListener` 的 exit/error 闭包绑定本轮 `proc`，stop 后立刻 start 时旧进程迟到事件不再清掉新进程；新一轮重置 `pausedUntil`/`fails`/`lastError`/`liveSeen`。

全量 616 项：592 pass / 0 fail / 24 skip。

## [0.5.0] - 2026-12-29

### Changed — 适配 DSH 0.4.0-rc.1：历史图片保留默认降到 20 张 / 8 张，并支持字节维与「只省自己的图」

- 核对 0.4.0-rc.1 契约（`defineTool` / `saveImage` / `session/event` / `webserver` 路由与
  `index-inject` / `speechToText` / `commands` 注册 / 斜杠命令 `invocation` / 服务键名与
  `ctx.on` 选项）：无破坏性变化；真实 0.4 web profile 启动加载通过。全量测试在同一套 0.4
  `dsh-tools` 下通过。
- 与 `dsh-video-storyboard` 0.10.0 同步同一份 offload 逻辑（两处镜像）：
  - 默认 `imageTrigger` / `imageKeep` 由 **300 / 100** 降为 **20 / 8**，新增 `imageTriggerMB`（16）/
    `imageKeepMB`（8）字节维（0 = 该维关闭/不限），对齐 0.4 适配器单次请求 50 张 / 20 MiB 的图片预算；
  - 只省略本插件出的图（`see-now-*.png` / `see-now-motion-*.png`，以及同进程交付时记下的
    `attachmentId`）；用户手动上传的截图不计数、不动，同条消息的 `imageIndexes` 仍按全部图片编号；
  - `action:"offload"` 与自动省略都按两维触发线判断，`meta.offload` 回报 `byCount` / `byBytes`；
  - 设置面板与 `~/.dsh/see-now.json` 新增 `imageTriggerMB` / `imageKeepMB` 两个可写键。
- 新增/镜像 `test/offload.test.mjs` 用例（用户截图保留、字节触发/字节留底、只认自己的命名）。


### Fixed — 陪看窗只镜像当前陪看会话的助手正文（合 PR #89）

`session/event` 钩子对所有会话都调 `mirrorAssistantText()`，只要悬浮窗开着，同一进程里其他会话
（并发任务、子代理）的助手正文也会写进 `chat.jsonl`，陪看窗里冒出无关进度。

- 只镜像常驻循环绑定的会话（`loop.state().session`）的 `assistant/message`；`lastSessionId` 仍更新，
  但不再决定正文回显。与 #69「用户在会话里说话 = 人在」同一套会话归属规则；
- 没有陪看循环（例如有限、非实时的文件回放）时没有会话归属，暂不回显正文；
- 新增 `test/mirror-session.test.mjs`：A 会话正文进窗、B 会话正文不进窗（旧代码两条都进）。

## [0.4.2] - 2026-12-08

Linux Portal 这条链路修了一轮（**#84，CARROT-1122**）。在 KDE Plasma 6.8.3 / Wayland /
portal 1.22.1 / GStreamer 1.28.9 上实测：首次选屏约 49 秒，确认后出帧；同一会话里切区域、
切尺寸都能继续出帧。

### Fixed — 等选屏的时间被算进了首帧超时

原来 12 秒的"没出帧就重开"是从 spawn 开始算的 —— 用户还在选屏框上点选、这时已经超时，
于是被反复重开（每次都要重新授权）。现在 `ready`（Gst 已启动）之后才开始计时，选屏走
worker 自己的超时。

### Fixed — 预订阅用的 `handle_token` 和实际请求不一致

Portal 的 Response 信号可能在请求返回**之前**就到；订阅得先于请求发出，且两边的 token
必须一致。原来不一致，快速响应（有些后端几乎立刻回）会被漏掉，只能等 60 秒超时。

### Fixed — 重启 Gst 时丢了 PipeWire 连接信息

- 后端提供 `pipewire-serial` 时优先按 serial 连（旧版用节点 ID，重启后可能已经失效）；
- 每次重启管线**重新取一次 fd**，但复用同一个授权会话（不再重握手）；
- 停止时等 Gst 退出并让 worker 调 `Session.Close`，3.5 秒后才 SIGKILL —— 少一条僵尸链。

### Fixed — 帧组装按分片直接写进最终缓冲区

Node 侧不再 `Buffer.concat` 累积（每来一小片就复制整帧前缀），改成读 4 字节头 + 直接写入
预分配帧缓冲；长度 > `w*h*3` 直接判无效并结束，不再可能无限等。Python 侧同样分片读入预分配缓冲。

### Fixed — Linux 取框用了过期的流尺寸

流尺寸以前通过 `stream-size.json` 落盘给取框脚本，那个文件在会话切换后是旧值。现在
`status().stream` 直接传给取框，按**当前**流换算；分数缩放（125% / 150%）改成换算矩形的
两个端点再求差（旧版按 x/w 各自乘系数，右边缘会漂出流外）。取框前没在采集时会明确要求先
`start` 选显示器，不再拿 1:1 坐标硬框。

### Docs

- Arch / Ubuntu 的 GStreamer 依赖补上 `gst-plugins-good`（`videocrop` 在里面）。
- Linux 区域框选的正确顺序：先 `start` 选显示器，再 `region` 框选。

## [0.4.1] - 2026-12-06

### Fixed — 文件源上点跳转/改清晰度必报错

`seek()` / `configure()` 都先 `await teardown()`，而 teardown 会把 `source` 置成 null；
两处偏偏在 teardown **之后**才读 `source` —— `{...null}` 变成 `{}`，`start()` 报
`unknown source kind: undefined`（configure 更直接：读 null 的属性）。现在先把源存下来。
补了一条用真实文件源走 `start → seek → configure` 的回归测试（旧代码上必红）。

### Fixed — `fps` 是"文档里有、代码不认"的配置项

README 的 `see-now.json` 示例一直写着 `"fps": 12`，但 `readTuning()` 从没解析过它 ——
改了不生效，`index.js` 拿到 undefined 后由采集层退回默认值。现在解析（5–30 整数），
写错会进 `warnings`。

### Fixed — `help` 里四处和代码相反

`normal` 的叫醒间隔（写 20 秒，实际 `wakeGapSec` 15）、tier 的方向（写"full 升一档"，
实际是格子变大）、`imageKeep: 0` 的语义（写"关掉"，实际是"全省"；关闭要 `imageTrigger: 0`）、
以及 action 列表漏了 `pause / resume / seek / configure`。

### Fixed — 插话唤醒文案承诺了拿不到的图

"要同时看一眼就调 `peek`，图马上给你" —— 但只听模式（`enterListen()`）会把采集停掉，
那时 peek 只会回"还在攒"。现在文案给出退路：没图就走 `watch`（它会重新起采集）。

### Changed — 每处只算一遍

- `status` 同一段文本里算两遍窗口状态（`windowLine()` 内部一次 + meta 一次），改成一次复用。
- `pipeline` 的标定 `log` 数组没有上限（常驻循环每 2 秒一轮、一轮几千帧），封顶 4000 条。
- `captureArgs` 的 `fast` / `sws` 两个参数全仓库没人传过（恒为 `true` / `'area'`）→ 删除参数、内联常量。
- `loop.wake()` 的 `cooldownMs` 参数函数体一次都没读过 → 删除。
- `index.js` 自己那份 `serviceOf()` 与 `timer.js` 的逐行重复 → 改为 import。

### Fixed — `npm run check:window` 什么都不校验

`--check` 判完 `window.py` 就 `exit`，后面那份 14 个资源的清单只在"写入"分支才跑 ——
`window_widgets.py` / `glass_*` / `mic.py` 漂了也发现不了。现在逐个比（换行归一），
并打印真正的上游路径。

## [0.4.0] - 2026-12-06

### Added — 悬浮窗的外部写入契约：任何脚本都能一句话推进窗里（#82，xingyueDanYang）

以前也能写 `chat.jsonl`，但那条路**全靠读源码猜**：字段含义、去重键、迟到规则、
`role:"user"` 会叫醒模型这件事，全都没写在文档里 —— 任何一处改动，第三方就静默失效。
现在把它变成契约：

- **`docs/chat-stream.md`**：文件位置、四个字段（`role` / `text` / `at` 毫秒 / `src`）、
  去重键 `(role, text, at)`、迟到只影响弹幕不影响气泡、送达语义、`role:"user"` 的副作用、稳定承诺。
- **`src` 来源标记**：外部写入方给自己起个名字（`cli` / `ticker` / …），窗口**不渲染、只透传**
  到消息里 —— 事后翻日志能分清"这句是模型说的还是脚本写的"。它**不参与去重**。
  模型自己的 `say` 标 `src:"model"`。
- **`npx dsh-see-window --say "…" [--src 名字] [--role …] [--json]`**：不用自己拼 JSONL。
  `--json` 回 `{ok, delivered, alive, hidden, file, entry}` —— 第三方要判断"用户此刻看不看得见"
  就看 `delivered`。窗没开也照样写（下次开窗会看到），但**不会**谎报送达。

### Fixed — `say` 没送达时不再"静默成功"（#82 第 2 条）

`watch` 的结果里本来有"窗没开 / 窗藏着"的提示，但 `peek` / `start` / `status` 带 `say` 时没有 ——
调用方只能等下一次 `watch` 才知道那句话没人看见。现在所有 action 都带一条回执
（`meta.sayDelivered`），`watch` 那两条更细的提示保持原样、不重复。

### Fixed — 一格 < 480px 时明确说"读不了字"（#82 第 4 条）

实测 2520 宽屏、2 帧拼图时一格只有 399×225，正文糊成一团，而返回值只报了"2 档" ——
模型于是照着看、然后猜。现在会直接写："小字读不清（分辨率不够，不是没渲染），要读字用 `quality:"high"`。"

### Fixed — `start` 说清"窗要 `watch` 才开"（#82 第 1 条）

`start` 只起采集。中间那段时间采集在跑、窗不在，写进 `chat.jsonl` 的话没人看得见。
这句话现在进返回值（只写文档的话模型不会去读），窗已经开着时不出噪音。

### Fixed — `see-now-window.log` 不再被 libpng 警告刷屏（#82 第 5 条）

用 `tkinter.PhotoImage` 读带 iCCP 块的 PNG，libpng 会往 stderr 打
`libpng warning: iCCP: known incorrect sRGB profile`（实测 48 行日志里 13 行是这个）。
落盘前按整行滤掉，只留一行说明；`errTail`（启动失败时的死因）也一起滤，免得真错误被淹没。

### Docs — `window_protocol.py` 的头注释指向了不存在的文件（#82 第 6 条）

原文写"Node 侧只看 `src/window-protocol.js`"，但没说**哪个包** —— 装 see-now 的人在自己包里找
会扑空（它其实是 `dsh-watch-together/src/window-protocol.js`）。已补全并指明 see-now 侧的对等实现。

### 核查后**没改**的两条

- **#82 第 7 条（`ChatFeed.poll()` 从 offset 0 开始，开窗那一轮把整个文件读一遍）**：
  现在的 `window.py` 在 build 时就调 `feed.reload()`（第 718 行），把 `_pos` 直接置到文件尾、
  历史消息进 `messages` 但不进 `recent`。实测：文件里 2 条历史 → `_pos == size`（156/156）、
  `poll()` 返回 `False`、`recent` 为空 ⇒ **不会把历史推成弹幕**。这条不成立，没动代码。
- **#82 第 3 条（`peek` 缺一个"立刻给我最近一帧"的确定性入口）**：真问题，但要动取帧语义
  （低分帧不参与唤醒评分、刚开/刚发完时返回手上那一张而不是空），单独排，不塞进这一版。

## [0.3.0] - 2026-12-03

### Added — `source: "rtmp"`：看 OBS 里**指定的那个场景**，哪怕主节目已经切走（#81，emibotz）

OBS 的 Branch Output 滤镜可以把**一个场景或来源**单独推一路出去。现在 See Now 能直接听这路：

```
see_now({action:"start", source:"rtmp"})     // 默认 rtmp://127.0.0.1:19350/live/see-now
```

- **只绑 `127.0.0.1`**，端口 1024–65535 可传；`/live/see-now` 是约定地址、**不是认证** ——
  同机进程仍能连进来（文档里写明了，别把端口转发出去）；
- 只解**第一路视频**（`-map 0:v:0`）、不启动音频转写（`listen.enabled=false`、
  `reason:"rtmp-video-only"`），既有虚拟摄像头 `source:"obs"` 不变；
- RTMP 不加 `-fflags nobuffer` —— 它会把首包 probe 掉，实测开头几帧黑；改给
  `-analyzeduration 500000` + `-probesize 32768`；
- 已有采集在跑时换来源/端口 → `blocked: "rtmp-source-active"`，**不偷偷切换**；
- 断流 → `rtmp-disconnected`、端口被占 → `rtmp-failed`，**都不回退整屏采集**
  （否则就成了"以为是那个场景，其实看的是桌面"）；
- schema 里 `port` 只写 `type:"integer"`，不用 `minimum/maximum` —— DSH Desktop 的
  author schema 不认这两个键，写了整个工具注册不了。

### Fixed — 找不到 ffmpeg 时把「找过哪、该放哪」说全（#79）

原来只有一句"找不到 ffmpeg.exe"，而 README 里"缺 ffmpeg 不影响采集"那句只适用于
Linux 的 Wayland portal 链 —— 报告人没法判断是文档错了还是装错了。

### Added — 攒批的两个出口（#77 第 4 条）

`pending >= wakeBatch` **或** 最老那张等了 `batchMaxWaitMs`（默认 15000ms，0 = 关）；
队列深度 `wakeBatch × 2`，溢出的留给下一轮；本轮第一张直通攒批（但**不跳**节奏闸）。

## [0.2.9] - 2026-11-25

### Fixed — 麦克风：模型目录不再写死，启动失败也看得见了（跟着 watch-together 0.3.7）

本包的 `examples/floating-chat/{window,mic}.py` 是 watch-together 那份的同步副本。
upstream 修了 #66（单 C 盘机器上点 🎤 完全没反应），这里跟着同步 —— **本包没有自己的改动**。

不跟着发的话，只装 see-now 的用户仍然会撞上那三层：`mic.py` 写死
`D:/asr-local/models-sherpa`、`window.py` 把子进程 stderr 丢掉、250ms 轮询又把状态清空。

细节看 watch-together 0.3.7 的 CHANGELOG。同步方式：`node scripts/sync-window.mjs`
（`prepack` 也会跑）。

## [0.2.8] - 2026-11-24

### Fixed — 常驻文案超预算（0.2.7 的收尾）

0.2.7 加「屏幕读取总开关」那段说明时，把工具 description 顶到了 3946 字符，过了
`test/schema-audit` 的两道预算（head ≤3800、合计 ≤6500），CI 在两个 Node 版本上都红。

契约里只留三句（这是什么 `reason`、你打不开、请用户开），细节留在 `help.js` 的
「用户关掉了屏幕读取」一节；顺带压掉两处没有信息损失的啰嗦措辞（本地回放、安全网）。

现在 head 3585 / 合计 6495（余量只剩 5，下次再往契约里加字要重新算）。
**功能与 0.2.7 完全一致**，差别只是模型读到的常驻文案更短了 —— 发这一版是为了
让 npm 上的包和仓库 HEAD 对得上。

## [0.2.7] - 2026-11-24

### Added — 屏幕读取总开关（`enabled`，#77 第 3 条）

在这之前，"别看了"只有两个入口，`stop` 和 `pause`，**都是模型调的**；用户自己唯一能按的是关窗。
也就是"关掉看屏幕"这件事得先说服模型去做 —— 方向反了。用户的原话：「一不小心会向 AI 输入
大量无效画面」。

`~/.dsh/see-now.json` 加 `enabled`（默认 `true`）。关掉之后：

- `watch` / `start` / `peek` **一律立刻返回 `reason:"disabled-by-user"`**，不采集、不取图、不叫醒；
- **显式传 `source` 也不放行** —— 这和 `hungUp` 是两件事：那条闸允许"用户明确说了要看什么"，
  这条表达的是"我不许你看屏幕"，所以它排在 `guardReason` 的最前面；
- **`see_now` 没有任何 action 能打开它**。模型能自己解开的闸不算闸。能打开的只有两个用户侧入口：
  设置页那一格、`/seenow on`；
- 关掉时顺手 `teardown` + 停循环 + 关窗（不 teardown 的"关掉"是假的：采集还在跑，只是没人取图；
  不关窗则循环已经没了、窗里打字永远没人回 —— 同 #76 那个坑）。

改完**立刻生效**，不重读配置、不重开 DSH：内存里那个状态由 `runner.setEnabled()` 管，
设置页走 `/config` 写盘后直接通知它（`persist:false`，不再重复写），`/seenow on|off` 走同一份
`applyEnabled()`。`status` 多一行「总开关：开 / **关**」，`/seenow status` 也一样 —— 关着的时候
第一眼就能看出"是你关的，不是坏了"。

`/seenow off` 从这一版起**也是持久的**：除了收工，还把 `enabled` 落成 `false`。
用户说"关掉"时的意图从来不只是关这一扇窗。

新增 `test/screen-gate.test.mjs`（7 项：`disabled` 压过显式来源 / 关掉后三个入口全拒且不去开窗 /
配置写成字符串要报错 / `/seenow off` 不重复 `shutDownAll` / 设置页落盘并通知 `persist:false` /
`/status` 报内存实况而非文件）。

### Fixed — `stop` 之后悬浮窗还开着、能打字但没人理（#76）

`see_now({action:"stop"})` 以前只停循环和采集，**把窗留在屏幕上**（文案自己都写着
"窗口还开着"）。可循环一停，`chat.jsonl` 就再没有人消费 —— 用户在窗里打的字回车有反应、
永远没有回音，`status` 还写着"窗口：进程 xxx 活着 · 显示中"。用户侧看到的就是
"它还在听吗"的静默失败，而这跟 #53/#56 不是一条线：那两条修的是投递通道，
这里根本没有投递方。

`stop` 现在跟 `/seenow off` 走**同一份**「彻底收工」：停循环 → 停采集 → 关窗
（`src/command.js::shutDownAll()`，两个入口共用，免得再出现"命令关了、工具没留"的割裂）。
顺序是刻意的：**循环先停**，否则关窗会被循环判定成"用户关窗"，落一条挂断说明、
之后 `watch` 全被硬闸拦住。窗关了不影响下次开始 —— `start()` 见窗不在会把
`windowState` / `windowOpened` 复位，再调一次 `watch` 就重新开窗。

只关窗不置灰输入那条路没走：窗口生命周期 = 采集生命周期，比"窗在但禁用"少一个状态。

新增 `test/command.test.mjs` 两条：三件套的顺序、以及某一步没在跑/抛错时后面照走。

## [0.2.6] - 2026-11-21

### Fixed — 每次 `/seenow` 起两个 window.py，关掉一个另一个也没了（#75）

根因是**两条路都会调 `openWindow()`**：命令自己开一次，循环的 `ensureWindow()` 在 peek/watch
里又开一次。而 `windowAlive()` 的依据是 pid 文件，pid 要 spawn 之后 700ms 才写 —— 两次调用挤在
这段时间里就都判"没有窗"，各 spawn 一个。实测（同一台机器，`Promise.all` 两个 `openWindow`）
稳定起两个真进程；`force` 那条路也一样。

- `openWindow` 现在走一道"同时只开一次"的闸：启动在飞时，后到的调用直接拿同一个 promise。
  `force` 也不例外 —— 正在开的时候再强制开一次，只会开出第二个窗。
- 收旧窗改用 `killWindowTree()`（Windows 走 `taskkill /T /F`）：原来 `process.kill(pid)` 杀的只是
  **启动器**，真正在画窗口的是它的子进程 —— 杀了启动器窗还在，接着又 spawn 一个，用户看到的就是
  "两个窗"。`closeWindow()` 同样改成杀整棵树。
- 窗口脚本同步上游（dsh-watch-together）：`chat.jsonl` 撞 `EACCES` 时 `append_user` 会用
  "整份读出 + 临时文件 + `os.replace`"把坏 ACL 换掉；失败时状态栏给可操作的提示，输入框不清空。

新增 `test/window-single-flight.test.mjs`（并发共享同一次启动 / 结束后闸要放开 / 非法 pid 不抛）。
回归：`test/window*.test.mjs` + command/loop/heartbeat/client-wiring 共 72 项全过；
`check-syntax.mjs` 51 files ok。并发实测：改前 2 个进程，改后 1 个。

## [0.2.5] - 2026-11-18

> 0.2.2 与 0.2.4 这两个版本里，桌面版的设置面板一律打不开（「读不到配置：请求不被信任」）。
> 这一版修的就是它 —— 已经装了 0.2.2/0.2.4 的话，升级后不用改任何配置，面板自己就通了。

### Fixed — 设置面板读不到配置：认证交回内核（#73）

社区修复（citydirector）。面板从 #24 合并进主干起，在桌面版里一直是「读不到配置：请求不被信任」。
根子不在面板：本插件的前缀比内核 `/api` 长，请求不经过内核准入，于是插件自己复刻了一份判据 ——
而那份复刻把「`Referer: dsh-app://app/` 与 `Sec-Fetch-Site` 同时出现」当成跨站证据。
Chromium 给同源请求一律加 `Sec-Fetch-Site`，桌面转发又必留那个 Referer，
于是窗口发出的每一个合法请求都被 403。

- 路由改成声明 `auth: 'required'`：认证由内核做，`peer` 作为 handler 的第三个参数交进来。
  旧宿主的 `webServer.register()` 只认 `kind`/`path`/`handler`，没有这条机制，
  `peer` 缺席时才退来源栅栏 —— 而且**失败一律拒绝**，不再「服务自己报错就放行」。
- 复刻判据对齐内核的 `isTrustedApiRequest()`：只看 Host / `sec-fetch-site` / Origin，**不看 Referer**。
- `/status` 多一个 `trust.path`（`peer` / `legacy`）。退到兜底时面板上写一行灰字：
  兜底通道不该悄悄变成常走的路，否则哪天内核修好了也没人发现我们还在用更弱的判据。
- 新增 `test/settings-trust.test.mjs`（7 项）—— 这个模块此前零测试覆盖，
  那条过严的判据才能在仓库里躺过两个版本。

## [0.2.4] - 2026-11-16

> 0.2.3 打过包但**没发到 npm**（registry 上从来没有 0.2.3，用户装到的都是 0.2.2）——
> 这一版把 0.2.3 的内容一并带上，所以下面比 0.2.2 多出一截。
### Fixed — 「关」要关到底：最小化之后抓屏线程必须真的停

社区实报（2026-11-16，B 站评论）：**状态位早就是「关」，窗口还在全速抓屏，4 秒吃掉
5 秒的 CPU 时间**。用户眼里的「关」是三件事 —— 指示灯灭、预览停、CPU 落回 0；
只做第一件的后果是后两件安静地开着，那正是「被装上摄像头」的感觉来源。

- `_minimize()` 只 `withdraw()` 了窗口，**没有停抓屏线程**：`live` 样式下 `mss`
  照样每帧抓整屏 + 跑一遍模糊，屏幕上什么都没有。
- 现在 `_minimize()` 收尾调 `_stop_worker()`（连 `mss` 句柄一起释放，不是让线程
  空转 `sleep`），`_restore()` 调 `_start_worker()` 重新拉起来。
- `_work()` 的循环判据补 `or self._hidden` 作为第三道闸 —— 防别的路径设了
  `_hidden` 却没停线程。
- 改动在上游 `dsh-watch-together`，包内 `examples/floating-chat/window.py` 是
  `sync-window.mjs` 的产物。
- 验收不只验状态位：冒烟脚本真起 live 窗口，最小化后断言**线程退出 +
  渲染回调 0 次**。同一脚本跑旧版是红的（700ms 内又画了 21 帧）—— 这条就是它存在的意义。

### Fixed — 用户在 DSH 会话里说话，也算「人在」（#69）

循环原来只盯悬浮窗那条 `chat.jsonl`：用户切到 DSH 主聊天窗跟 agent 聊十几分钟，
它一个字都看不见，照样按「连续 8 次叫醒没人理」收工 —— 采集停了，人明明还在看，
agent 却被反复空叫醒。

- `index.js` 的 `session/event` 钩子里认人类消息（`type === 'user/message'` 且
  `source.kind === 'user'` / `'action-cards'`），只认循环绑定的那个会话，命中就
  `loop.noteUserSpoke()` → `lastUserAt` / `wakesSinceUser` 一起归零。
- **判据必须看 `source.kind`**：插件自己的叫醒带的是 `{ kind: 'see-now' }`
  （`timer.js` 的 `userMessage()`）。把自己投的提词当成"人说话了"，那条兜底线
  就永远不触发 —— 比不修更糟。
- `shouldGoIdle` 拆出 `idleReason()`（`wake-unanswered` / `idle-silent` / null），
  `status` 的「只听」那行现在写得出**为什么**停（#69 第 5 条：只有"688s 前停的"
  这种话，用户和模型都查不出是谁判的）。
- `test/loop.test.mjs` 两条防回归：说了话就不停 / 没说话照样停在 `idle`。

### Fixed — mac 上能打字、能双指滚、候选框不被压住；滚动底板不再逐格重建（#70 #71）

改动在上游 `dsh-watch-together` 的 `examples/floating-chat/window.py`，包内是
`sync-window.mjs` 的产物。

- **打不进字**：aqua 上 `overrideredirect(True)` 拿到的不是 key window，操作系统
  不送键盘事件。Tk 9 删了 `::tk::unsupported::MacWindowStyle`，所以 macOS 上保留
  系统标题栏（代价是顶部多一条系统栏）。
- **触控板不滚**：Tk 9 在 mac 上拆出了 `<TouchpadScroll>`，`%D` 是
  `dx<<16 | dy`（有符号像素增量、~60Hz）。按 `::tk::PreciseScrollDeltas` 解包，
  攒够 32px 滚一格。Tk 8.6 没这个事件类型，bind 失败就保持只有滚轮。
- **候选框被压住**：输入框有焦点期间跳过 `_keep_on_top()` 并撤掉 topmost，
  失焦恢复（只对 mac）。
- **滚动性能**：底板重建推迟到停手 200ms 之后，滚动期间只重画气泡
  （社区实测底板 11~12ms/次、单格 45~60ms）。

### Fixed — portal 采集失败要分清「没装包」和「这台机器没有图形会话」（#68）

proot / 容器 / SSH 无图形环境里，`gi` 抛 `Cannot autolaunch D-Bus without X11 $DISPLAY`
时 python 退 1，而 `classify()` 把 `code === 1` **无条件**归成 `dependency-missing` ——
提示永远是「去 sudo apt install python3-gi ...」，人家那些包全装齐了。

- 新增分类 `no-desktop-session`，特征串**排在 `code === 1` 之前**判（`autolaunch D-Bus` /
  `without X11 $DISPLAY` / `cannot open display` / `Unable to init server` /
  `XDG_RUNTIME_DIR ... not set`）。
- 提示直说「装包解决不了，该装的你已经装了」，并给三条真能走的路：换有桌面的会话、
  `source:"file"` 看本地视频、手机端 see-on-phone。
- `test/portal-error.test.mjs` 5 条，其中两条是防回归的：真缺依赖时仍是 `dependency-missing`、
  `code 1 + 空 stderr` 保持老行为（没证据就不改口）。

### Docs — 合入 #67 的「子代理上下文治理」实测，并补了读定位

`yan9690` 的 PR，纯文档。记了三种投递方式的实测成本（parent ≈1 毛 2 / caller ≈2.8 分 /
切断继承 ≈7 厘），以及一条反直觉数据：图片 1280→800 体积降 47%、token 只降 1.5%。

合进来时在开头补了一段**读定位**：它比的是子代理三种方式**之间**哪个便宜，
不是「用子代理比主模型自己看便宜」—— 后者差两个数量级（见下一条 "Docs — 说清派子代理"）。

### Docs — 说清「派子代理去看」是可选项，不是主路径

宿主有 `subagent`，模型可以让它去调 `see_now`、只读它回来的文字。这条路能走，但**贵得离谱**：
一张宫格 222 token，子代理跑一轮约 2.2 万（≈100 张）—— 它的钱主要花在自己的系统提示、
工具定义和几轮工具往返上，看图那点 token 不算大头。而且回来只有一句话，模型不能再"看一眼"、
也没法核对它说得对不对。

写进两处（**没有代码改动**，只是把话说到位）：

- `action:"help"` 加一节「该不该派子代理去看」。
- README 的「有多省」加一节，附 token 对照表和三种损失。

**故意没写进工具契约**：那份契约有硬预算（`description ≤3800`、合计 `≤6500`），`schema-audit.test.mjs`
的注释也写着「真要写，搬进 `src/help.js`，别加在契约里」。而且不写进去其实更好 ——
模型不知道有这条「省钱捷径」，就不会把它当技巧滥用，只在真的需要长任务时自己想到派子代理。

> 那种「子代理只要 7 厘」的说法，比的是**子代理三种投递方式之间**哪个便宜，
> 不是「用子代理比主模型自己看便宜」—— 这两个数差将近两个数量级。

### Refactor — 裁切预算只留一套实现（和 storyboard 对齐）

先把 `stretch` 夹进预算（`effectiveStretch`），再生成候选 —— 删掉上一轮临时加的
`fitsCrop()` 逐行闸门。两套机制并存的坏处是"整行被丢弃"：0.1 预算下 9 帧的序列只能装 7 帧，
比完全不裁（9 帧）还差。现在只有一套换算，storyboard 的 `pack.js` 同步改成一样，语义一字不差。
行为不变（默认 `maxCrop: 0`），494 pass。

> ⚠️ **0.2.3 从来没发出去过**（`main` 上有 release 提交，但 `npm publish` 没跑，registry 上
> 只有 0.2.2）。下次发版时要把 0.2.3 的帧率修正一起带上，版本号直接取下一个。
>
> 排布不再"拿画面换张数"：以前一格可以比画面宽/窄 30%，靠 cover 把溢出一维裁掉 ——
> 混合档位的一张图里多数格子要少掉 10~23% 的画面，而那部分模型**永远看不到**。
> 现在**默认一格都不裁**（实测只影响 8.9% 的装帧数，见下），要老行为可以把
> `maxCrop` 调回 `0.3`。

### Changed — 排布默认不裁画面，裁切改成可配的预算（`maxCrop`）

`pack.solve` 的 `stretch`（0.3）从来不只是"拉伸"：拉到 `1+s` 倍，cover 就会裁掉
`1 − 1/(1+s)` 的画面。现在多了一个硬预算 `crop: {cropX, cropY}`，`stretch` 会被夹进预算里
（`effectiveStretch()`）；预算 0（默认）时**一格都不裁**，混合档位靠 `bounds()` 把相邻档
缩到同一尺寸来填满。

实测（400 条随机档位序列、`binCost: 1000`、看"一张能装几帧"）：

| `maxCrop` | 平均每张装 | 相对不裁 | 格子最多裁掉 |
|---|---|---|---|
| **0（新默认）** | **8.28 帧** | —— | 0% |
| 0.1 | 8.35 帧 | +0.8% | 10% |
| 0.2 | 8.70 帧 | +5.1% | 20% |
| 0.3（老行为） | 9.02 帧 | +8.9% | 30% |

也就是说 **裁 10% 的画面只换来 0.8% 的装帧数** —— 实时场景一张图才 200 出头 token，
多 flush 一次很便宜，被裁掉的画面却补不回来。所以默认取 0。

- `~/.dsh/see-now.json` 写 `"maxCrop": 0.3` 即回到老行为；写 1 / 30 这种（百分比当小数）
  会 warn 并退回默认；
- `pipeline.js` 加了 `maxCrop`（默认 0），`runner` / `index` 从 tuning 读下来；
- 注意：**重建几何必须和生成候选用同一个 stretch**。只夹候选不夹重建会造出
  "DP 以为 10%、实际裁了 30%" 的图 —— 这次真踩了，已用 `effectiveStretch()` 一处收口。

### Test — 三条新守卫

`pack.test.mjs` 加了：默认一格不裁（多组序列逐个验证 `h === w`）、`maxCrop` 是硬上限
（0/0.05/0.1/0.2 逐档验证裁切比例）、`stretchForCrop` / `effectiveStretch` 的换算与夹逼。
原来那四条"拉伸确实生效"的用例改为显式传预算（机制没删，只是不再默认开）。

## [0.2.3] - 2026-11-11

> 一版**只修帧率**：采集跑在 12fps 以外的机器上，阈值和三个"帧数"窗口会整体偏 ——
> 8fps 的出图张数掉到 5（正常 9），24/30fps 的积分帧直接归零。`fps: 12` 的老配置逐位不变。

### Fixed — 阈值与窗口不再随 fps 漂（`timeNormalizeFrames`）

`integralNeed` 原来是 `4 × fps × 3`，但 `acc` 累的 `scorePair` 是**绝对差** —— 帧间隔越短、
差越小，Σscore 本身与 fps 无关（同一段 40 秒素材实测 8/12/15/24/30fps 是
5093/5092/5090/5090/5090）。旧写法让阈值从 96 涨到 360，高帧率的积分帧直接归零
（marks 实测 8/3/5/**0/0**）。改成按 `INTEGRAL_BASE_FPS` 算，现在是 3/3/5/5/5。

三处**按帧**标的内部窗口（`dtFrames` 12 / `smoothFrames` 6 / `cutBgWindow` 6 / `BAR_WINDOW` 24）
同样只在 12fps 下等于设计值：8fps 的卷积窗变成 1.5 秒、30fps 下 0.4 秒。按
`帧数/12×fps` 折算（`timeNormalizeFrames`，默认开；`fps: 12` 系数正好 1，逐位不变）。
只补积分阈值、漏掉卷积窗时实测 8fps 的张数从 9 掉到 5 —— 这两件事必须一起改。

`fps` 同时进了 tuning：采集和打分共用一个值，否则两边的"秒 ↔ 帧"各走各的。
对拍未破：8fps 素材打分器 160 帧 + 七组参数 × 720 帧仍逐字节一致。

### Changed — 同步上游 `window.py`（0.3.3 的 ⏸ 按钮**这一版不出现**）

按 `sync:window` 拿了上游的暂停按钮代码，但 see-now 这侧还没有 outbox 消费者，
所以启动时传 `DSH_WINDOW_PAUSE=0`：**不画那个按钮**。画出来就是"点了没反应、
字还从 ‖ 变 ▶"的假按钮，比没有更糟。接上 `runner.pause()` 之后再去掉这个开关。

## [0.2.2] - 2026-11-10

> 两个社区 PR（都带会先红的测试）+ 两个不显眼但一直在坏的修复：**自动省略可能省到别的会话头上**
> （多开会话时省掉的可能是你自己贴的图）、**Linux 在 798/1050 宽度下整幅画面斜切**
> （每行 2 字节 padding 累积）。外加同步了 watch 那边的弹幕修复。

### Fixed — 自动省略可能省到**别的会话**头上，节流是全局的（PR #65）

`attachAndReturn()` 交完图调自动省略时不带会话，`maybeAutoOffload()` 又用
`setTimeout(0)` 甩出去，等真跑起来才读 `lastCallerSessionId` —— 而这个值在
`execute()` 开头被**任何一次** see_now 调用改写。`watch` 锁定 owner 之后要阻塞
15–40 秒，这期间另一个会话调一次 `status` / `help` / `peek`，交付后的省略就去
重放**那个**会话的日志：那边超线时省掉的是别人的老图，真正在涨图的会话反而没省。

- 交付时同步定下会话（`watch` 用开始等待前锁定的 owner，`peek` 用这次调用的会话），
  一直传到 `runOffload`；拿不到会话的老宿主 / 子会话行为不变；
- 30 秒节流从**一个全局时间戳**改成**按会话记** —— 以前 A 刚检查过，B 交的图 30 秒内
  就不检查了；写新时间戳时顺手清过期条目，表不会跟着见过的会话数一直长。

### Fixed — `source:"file"` 的 path 能拼出协议 URL，`-i undefined`（PR #66）

`path` 是模型能填的参数，`srcOf()` 原样收下、`sourceArgs()` 原样拼进 `ffmpeg -i`：
填 `http://…` / `tcp://…` / `concat:…` 时 ffmpeg 真的会去连（那是协议前缀）。

- 入口只收**本机文件的绝对路径**：绝对、存在、普通文件，否则报一句能照做的话、
  不起采集（`meta.reason` 从写死的 `bad-region` 改成 `bad-path`）；
- Windows 上两个分隔符开头的一律在 `stat` 之前拒（UNC / `\\?\` / `\\.\`）——
  光 stat 一个 UNC 路径就已经在连网络了；映射成盘符的网络盘不受影响；
- 文件源的 ffmpeg 参数加 `-protocol_whitelist file` 兜底（直接调 `runner` / `spawnFrames`
  的调试脚本也走这里）；
- **兼容变化**：相对路径以前「碰巧能用」（按宿主 cwd 解析，结果不可预期），现在会明确被拒。

### Fixed — 弹幕开了不飘：窗口只从 `chat.jsonl` 轮询推弹幕（上游 #61 / PR #62，随 `sync:window` 下来）

消息 0.2 之后走 `window-events.jsonl`，`_render_event()` 那条路径只上聊天框，
弹幕唯一的推送入口挂在老的轮询上 —— 协议文件存在时 `chat.jsonl` 基本不再产生新行，
于是弹幕整体失效。同步下来的 `window.py` 里：协议消息 `add()` 成功后直接推、
开场回放不推、`meta` 和迟到 5 秒以上的历史不推；顺带 `utf-8-sig` 读配置（BOM 不再
把整份配置吞成 `{}`）、`danmakuInset` 生效、默认位置从竖着居中改到右下角。

### Fixed — Linux 抓屏在 798 / 1050 这类宽度下画面是「斜切」的

GStreamer 的 RGB 行按 **4 字节对齐**：`width*3` 不是 4 的倍数时，每行尾部会多出 padding。
实测 798 → 每行多 2 字节（整帧 1078200 而不是 1077300）；而 `portal_stream.py` 一直按
`width*height*3` 切帧，于是每行错位 2 字节逐行累积 —— 画面**斜切**（不是旋转，所以按任意角度
都对不齐），看动态游戏截图最明显。

- 改成：从 gst 按 `stride` 读，**逐行剥掉 padding** 再按紧凑大小写给宿主（热点路径不变，
  只有 `stride != width*3` 时才多一次行拼接）；
- 受影响的是 `low 798×450` / `standard 1050×600`（以及 region 的 1066 长边）；
  `high 1260` / `ultra 1596` 的 `width*3` 本来就是 4 的倍数，没出过问题；
- 修完 798 抓帧实测：字节数 = 1077300，画面正了（旧代码同一时刻是斜的）。

## [0.2.1] - 2026-11-08

> 这一版把社区 13 个 PR 合完、5 个 issue 修掉。三件最值得看的：
> **Windows 按进程分声源**（不再听见自己的 TTS）、**`/seenow` 命令**（`/` 菜单直达）、
> **关窗之后真的能重新开始**。另外 Linux 也能听声音了。

### Added — Windows 按进程分声源：`listen.source`（#34，PR #50）

默认 `auto`：先试 WASAPI **进程回环**，只收目标进程那棵树的声音 —— TTS 从别的进程出来，
根本进不了这条流。起不来（Win10 2004 以下 / 没有目标进程 / 激活失败）**自动回落整机回环**，
行为与以前一致。

- 实现在 `examples/floating-chat/procloopback.py`：纯 ctypes 搓 `ActivateAudioInterfaceAsync`
  + 4 槽 vtable 当完成回调（必须同时答 `IAgileObject`，否则 `E_ILLEGAL_METHOD_CALL`），
  **不新增任何运行时依赖**；激活后直接要 16k / 单声道 / s16，热路径免重采样；
- 目标进程退出会按名字重解析（浏览器重启很常见），等不到才回退；
- **进程回环生效时不读 `quiet-until.json`** —— TTS 不在目标进程树里，那个窗口挡不掉任何
  AI 声音，只会把窗口期间真实存在的台词整段误杀（实测 TTS 连念 128 秒、视频里的话一条
  定稿都没有）；
- 新配置：`listen.source`（`auto` / `device` / `process`）、`listen.targetProcess`（进程名，
  留空 = 自动挑「正在出声、且不是播放器」的那个），设置页可写。

### Added — `/seenow` 斜杠命令（PR #57）

命令是宿主侧执行的一段代码，不等模型：开窗（幂等）→ 起采集 → 把常驻循环绑到**发命令的这个
会话** → 投一句话告诉模型「眼睛已经开了」。全程不提交用户消息、不消耗一轮模型。
`/seenow off|status|show|hide`。拿不到 `commands` 服务就安静跳过（headless / 老宿主照常加载）。

### Added — Linux 也能听声音（PR #58）

`listen.py` 按平台分叉：Linux 用 `ffmpeg -f pulse` 读默认输出的 `.monitor` 源（`pactl` 找
默认 sink）。断句、音量条、静音窗口、落盘抽成 `Recorder` 复用 —— 两边只差「怎么取音频」。
依赖分开报：Linux 只要 numpy + ffmpeg，不需要 pyaudiowpatch。

### Added — 弹幕外观可配（PR #51）

`danmakuFontSize` / `danmakuFont` / `danmakuFontWeight` / `danmakuFg` / `danmakuShadow`。
顺带修一个真 bug：轨道高度原来按 `max(26, 字号+13)` 估，30 磅字实测行高 52px，第二轨会被
窗口底边裁掉下半截 —— 改成问字体要 `metrics("linespace")`。

### Fixed — 关窗之后本轮再也调不动 `see_now`（#59）

「用户关窗 = 不看了」是单向门，历史上唯一的出口是「窗被用户自己重新打开过」。随手关一下窗，
助手在这一轮里就再没有第二次机会，而拒绝语还在说「不要再调 see_now」——用户试了六种写法才放弃。

- **`window` + `show:true` 现在会解除挂断**（用户明确说「我要看见它」时才调），返回里明说
  「下一次 watch 会重新开窗」；
- 拒绝语改成列出三条路：`window show:true` 再 `watch` / 用户自己点托盘或 `Ctrl+Alt+W` /
  本地视频直接 `source:"file"`；
- **没有**放宽那条闸：不带显式来源的 `watch` 仍返回 hung-up（否则就是「关掉又弹出来」）。

### Fixed — 采集进程只杀 venv launcher，`listen.py` 变孤儿继续录音（#61 #62）

Windows 上 `child.kill()` 只杀 launcher，基座解释器活着 —— 关窗后麦克风灯一直亮。

- 改成按**进程树**结束；杀之前先确认该 pid 的映像名含 python（pid 会被复用），对不上就跳过；
- `listen.py` 启动时把 `{pid, script, at}` 写进 `<audioDir>/listen.pid`，`stop()` 把内存 pid 和
  pid 文件**并起来各杀一次** —— `hangUp()` 那条路上引用丢了也能清干净；
- `start()` 开工前先扫 pid 文件清孤儿（否则两根管道同时录音、同一句话转两遍）。

### Fixed — `start` 的 meta 不是无损 JSON（#60）

`meta` 整个塞了 `runner.start()` 的返回对象，里面有 `params.audio.levels`（函数），宿主序列化
直接报 `value is not lossless JSON`。改成白名单纯量，和 `stop` 的 `{ok:true}` 对齐。

### Fixed — 悬浮窗里用户输入走 `steer`，不再排队等这一轮跑完（PR #56）

DSH 的 agent 有两个收件箱：`followup` → `next-turn`（这一轮跑完才看得到）、
`steer` → `next-step`（下一个 step 就交给模型）。人在窗口里说的话改走 `steer`，
机器自己叫的「有新画面了」仍走 `followup`。`status` 增加 `steers` / `followups` / `lastVia`。

### Fixed — 循环 owner 取「发起调用的会话」（PR #55）

`lastSessionId` 是「这个进程里最后说过话的会话」，多开对话时会被别的会话顶掉 —— 表现是
「在 A 里开窗，话却投给了 B」。改用工具调用自带的 `run.agent`；子会话（`delegationDepth > 0`）
除外，它没有能给用户看的窗口。

### Fixed — Linux：悬浮窗默认静态磨砂 / worker 用系统 python / 边距不再填黑（PR #49）

- 非 Windows 默认 `DSH_GLASS_FROST=1`：`live` 要抓窗口背后的像素，Wayland 拿不到、macOS 没
  授权就是整窗发黑。用户显式选过样式的仍尊重他的选择；
- 采集 worker 不再吃 `DSH_SEE_PYTHON`（那是给 PySide6 venv 的指示框用的，venv 里没有系统
  `gi`），新增 `DSH_SEE_WORKER_PYTHON`；
- 非 Windows 的圆角/阴影边距填面板底色：那边没有 `-transparentcolor`，填 KEY 就是一圈黑框。

### Fixed — `tierStyle` 坏值被历史坏值遮住（PR #47）

`writeTuning` 靠「警告是否变多」判断本次提交合法与否；两个不同的坏值产生同一句警告时，
用户看到「保存成功」而值被静默换回默认。警告里带上提交值即可。

### Docs — 本地化元数据与详情页（PR #48）

`locale/{zh,en}.json` + `docs/plugin*.md`。

### Added — Linux 也能「听声音」了

`examples/floating-chat/listen.py` 原来只有 WASAPI 回环（`pyaudiowpatch`，Windows 专有）。
现在按平台分叉：**Linux 抓 PulseAudio/PipeWire 的 monitor 源**（`ffmpeg -f pulse`，`pactl`
找默认输出），断句、音量条、静音窗口、落盘全部复用同一套（抽成 `Recorder`，两边只差「怎么取音频」）。

- 依赖：Linux 只要 `numpy` + `ffmpeg`（`pactl` 来自 `pipewire-pulse` / `pulseaudio-utils`），
  **不需要 pyaudiowpatch**；`canListen()` 的探测也按平台分开了。
- 转写不变：宿主 `speechToText` 或 `~/.dsh/asr.json`，和 Windows 同一条链。
- 实测：KDE Wayland 上播 8 秒音频，收到 2 段 `seg-*.wav`（各 3.05 秒，按 `maxSeg` 切），
  Node 侧正常转写进台词缓冲。


## [0.2.0] - 2026-11-07

> **这一版是"能用了"。** 三件新事：Linux 能看屏幕了；窗口能最小化到托盘、台词能飘成弹幕；
> 本地视频能暂停能跳。外加把一批"以为是自己装错"的问题修掉 —— 其中两个是真的从发布包里就错的：
> 麦克风从 0.0.2 起一直缺 `aec.py`，以及有些机器装完一个工具都不出现。
>
> 档位的算法也第一次交到用户手上（`tierMode` / `tierCurve` / `tierThresholds` 进设置页），
> 下面有实测数据说明为什么默认仍是密度。


### Added — 第二套档位阈值：`tierCurve: 'perceptual'`（按人眼瞬时记忆定标，默认不开）

档位阈值原来只有一套 —— 照抄 docx 的七道「每帧切点概率」× 30。这次按**人眼瞬时记忆 /
主观现在的实测时长**重排了一版，做成可选曲线，`docx` 仍是默认：

| 曲线 | 七道阈值（帧/秒） | 一格代表 |
|---|---|---|
| `docx`（默认） | 0.26 / 0.6 / 0.9 / 1.2 / 1.8 / 2.4 / 3.0 | 3.9 → 0.33 s |
| `perceptual` | 0.333 / 0.489 / 0.718 / 1.054 / 1.547 / 2.271 / 3.333 | 3.00 → 0.30 s |

两个端点各有实验依据：**下界 3 s**（Pöppel 的"主观现在" 2~3 s、电影镜头时长本身就有 ~3 s 的偏好）、
**上界 0.3 s**（注意眨眼 200~500 ms、图标记忆的部分报告优势在 250~500 ms 内消失、变化检测可用窗口
只有 ~120 ms —— 比 300 ms 更近的两次变化人眼当成一次）。中间六道按等比排（公比 1.4678，时长辨别
服从 Weber 律）。

实测两段素材（`scripts/sim.mjs --tierCurve=…`，各 90 秒）：**留帧数完全一样，只是把同样多的帧塞进
更少、更小的格子** —— PV 11 张 → 9 张（-18% token/分），游戏 7 张 → 6 张（-14%）。平均档位
+0.5（格子小一档）。没有切点的素材两套完全一样。

⚠️ 阈值表**不改变"一格代表多少秒"**（那是 `1/F`，由切点密度决定），它只决定"一张图放几格"。
所以文献时长能硬约束的只有两端；中间五道是"按比例排"的选择，不是实验结论。

### Added — `tierMode`：格子大小除了「密度」，还能按「重要性」分（默认仍 `density`）

模型没有瞬时视觉，**格子大小是唯一能表达"这一刻有多重要"的通道**。原来只有一套判据 ——
过去 1 秒的平均密度，它是平均值，不知道单独哪一刻值钱（快切里夹一个 3 秒长镜头会被拖成小格，
安静段落里闪过一帧又白占大格）。新增了两种，其中一种随后被删：

| 模式 | 判据 | 现状 |
|---|---|---|
| `density`（默认） | 过去 1 秒平均每秒几帧（邻域 + EMA） | 默认 |
| `weight` | 出图时按变化分切面积：`area ∝ score`，`k = ceil(1/√area)` | 可选 |
| ~~`dwell`~~ | ~~这一段在屏幕上停了多久（≥3 s 大格 / ≤0.3 s 小格）~~ | **已删** |

实测（60 s 素材，行式排布）：

| 素材 | 模式 | 张数 | 帧/张 | 一张图覆盖 | fill | token/分 |
|---|---|---|---|---|---|---|
| PV | `density` | 11 | 6.0 | 5.5 s | 80.3% | 2358 |
| 同 | `dwell` | 5 | 13.2 | 12.0 s | 82.5% | 1075 |
| 同 | `weight` | 6 | 11.0 | 10.0 s | 81.1% | **1290（-45%）** |
| 游戏 | `density` | 7 | 14.3 | 8.6 s | 87.1% | 1501 |
| 同 | `dwell` | 4 | 25.0 | 15.0 s | 79.6% | 860 |
| 同 | `weight` | 5 | 20.0 | 12.0 s | 83.5% | **1075（-28%）** |

- **`dwell` 删了**（两张 60 s 素材之外又补测三段，**五段零次胜出**）：游戏素材 100 帧里 64 帧
  落在 8 档（平均 7.28，density 是 4.56）；`base`（14 s / 7 刀）2 张 fill 100% → 3 张 fill **51.1%**；
  `dark-jian` 90.5% → **74.3%**。根因不是信号不好，是**我们量错了对象** —— 采样间隔由我们自己定
  （积分帧、兜底帧把节奏压平到 0.5~0.6 s），"两次**采样**之间隔多久"几乎不携带内容信息。
  真要用它得量"两次**真切点**之间"的时长，那是另一件事。
  旧配置里写了 `tierMode:"dwell"` 的会在 `status` 里收到一句明确的"已移除"，不会被静默改成 density。
- **`weight` 真的分级** —— 同一张图里能排出 `8,6,7,3,2,5,5,5,5,5,4,4`，变化大的拿大格。
  积分帧 / 兜底帧的权重会按 `markBoost` / `floorBoost` 打折（它们本来就不是"一幕"）——
  不折的话游戏素材会倒过来多花 29%（7 张 → 9 张）。
- 还试过第四种 `salient`（密度打底 + 长镜头加权）：200 帧 **0 次触发**，直接删掉 —— 采样节奏
  已把间隔压平，比值永远接近 1，那条是死路。

**默认仍是 `density`**，理由不是成本而是**节奏**：`weight` 把一张图的覆盖时长从 5.5 s 拉到 10 s
（游戏 8.6 → 12），在"实时解说"里这是能感觉到的变慢；省 45% token 是账本上的好处，但用户先
感受到的是出图变稀。想要省流就自己切 `weight`，设置页里一改就行。

### Added — 设置页能改「档位怎么算」和「七道阈值」

三项都进了「高级」，落盘到 `see-now.json`：

| 键 | 取值 | 说明 |
|---|---|---|
| `tierMode` | `density` / `dwell` / `weight` | 格子大小按什么算 |
| `tierCurve` | `docx` / `perceptual` / `custom` | 七道阈值取哪一套 |
| `tierThresholds` | 7 个数（帧/秒） | `custom` 时自己填，**必须严格递增** |

校验放在 `tuning.js`（唯一的判定点，前端不拦）：单项坏值退回默认并逐项报，
**整条不递增就整份退回默认**（滞回带互相盖住会让档位卡死，那种"改了没反应"最难查）。
`TUNING_DEFAULTS.tierThresholds` 直接取 `tiers.js` 的 `LEVEL_THRESHOLDS`，不手抄数字。

⚠️ 三个都是**会话级**（改完重开 DSH），因为它们在建管线时读一次；`tierMode` 每帧用。

### Added — 天幕排布 `packMode: 'skyline'`（试过，默认不开）

行式排布的硬伤：一行里宽度凑不满就整块留空（`[1/7,1/5,1/6]` 只占 0.51，下一格 1/2 又塞不进
剩下的 0.49）。尺寸越不均匀洞越多，而"按重要性给大小"恰恰制造不均匀。

天幕按"放上去之后地平线最低"的位置塞，小的可以叠在大的旁边。实测（`tierMode:'weight'`，60 s）：

| 素材 | 排布 | 张数 | 帧/张 | fill | 每帧平均面积 |
|---|---|---|---|---|---|
| PV | rows | 6 | 11.0 | **81.1%** | **26.5k px²** |
| 同 | skyline | **5** | 13.2 | 76.1% | 20.7k px²（-22%） |
| 游戏 | rows | **5** | 20.0 | **83.5%** | 15.0k px² |
| 同 | skyline | 6 | 16.7 | 79.1% | **17.1k px²（+14%）** |

**缩放用的是同一套 `bounds()`**（k=1 只能缩到 1/2、k=2 只能缩到 1/3、k≥3 上下各靠一档），
不另立 1/24 那套；而且**先试原尺寸，放不下才靠档** —— 让缩放参与"择优"的话打包器会一路挑小的
（实测四个 1/2 被排成 1/2+1/2+1/3+1/3，fill 掉到 72%）。

结果不是"更差"，是**变成一个权衡**：PV 少一张图但每帧少 22% 像素，游戏多一张图但每帧多 14% 像素。
fill 两边都更低（凹角还在，只是变小了）—— 也就是说 skyline 始终在**拿画布面积换别的**。

判定：不采纳，代码留在 `pack.js`（8 条单测），默认 `rows`，未上设置页。

### Added — 本地视频回放控制：`pause` / `resume` / `seek` / `configure`（合 PR #42）

`see_now` 接进本地视频文件之后，既不能暂停也不能跳。这个 PR 补齐四个动作，并且**真的
接到采集层**（上一版 #31 的三个坑：`run?.pause()` 抛异常、`seek` 被 `running` 短路、
`position` 不在 schema 里被宿主丢掉）：

- `spawnFrames()` 新增 `pause()` / `resume()`：暂停时不再读 stdout，ffmpeg 写满管道后
  自然背压、进程保持存活；继续时先消费缓冲的字节再恢复流；
- `seek(position)` / `configure({quality})`：先 teardown 再按新起点 / 新档位重开，
  不再"回 ok: true 但什么都没变"；
- `baseSec` 接线：seek 之后每帧时间戳从起点起算（`t = baseSec + i / fps`）。原先参数加了
  却没用，清单时间和台词的 `wallTo` 会整体差一个偏移 —— 正是"字幕和画面对不上"那种难查的错；
- 工具契约补 `pause | resume | seek | configure` 与 `position` —— 不补的话宿主按 schema
  过滤参数，模型传的 `position` 会被**静默丢掉**（`schema-audit` 就是为这类问题建的）；
- `configure()` 不带 `quality` 时保持当前档位，不打回默认档。

顺带把常驻文案预算收回来：新增的 `position` 加上 `quality` 里那串 token 数字一起重排，
`head + params` = 6450（预算 6500）。token 口径在 `help.js` 里本来就有完整一份，
契约里不必再抄一遍。

测试 +5（`test/file-playback.test.mjs`）：暂停后 4 秒内帧数不增长、resume 恢复出帧、
seek 后首帧 `t >= 10`、非文件源明确拒绝、非法位置拒绝。

### Fixed — 悬浮窗起不来时只报 `code=1`：现在带版本闸和 stderr 尾巴（#45）

macOS 上 `see_now({action:"watch"})` 能截到画面，窗口却始终起不来，工具只回
`没有能用的解释器（要带 tkinter）：python3（启动后 700ms 内退出，code=1）` ——
这句话把人往"装 python"的方向带，而真因是 `window.py` 里那行 `-transparentcolor`
（Tk 的 Windows 专有属性，上游已修，这次随 `sync:window` 一起进来）。

- **探针加版本闸**：`import tkinter` 之前先查 `sys.version_info >= (3, 8)`。原先探针只验
  tkinter，而脚本里有 `dataclass(slots=True)` / `X | Y` 注解（3.10+），于是 3.9
  **通过了探针、崩在 import 里**，这边只看得到 `code=1`；
- **探针报具体原因**：`python3（版本太低（要 ≥ 3.8））` / `python（tkinter 不可用：No module
  named '_tkinter'）` / `…（跑不起来：ENOENT）`，不再是清一色"无 tkinter"；
- **stderr 不再只写进日志文件**：spawn 时 pipe 出来，照旧追加到 `~/.dsh/see-now-window.log`，
  同时留最后 8 行进失败的 `reason`。等 `stderr` 的 `end` 才拼 reason，否则最后那句
  Traceback 会漏（`code=1` 什么都说明不了，死因只在这条通道上）；
- README 补「悬浮窗对解释器的要求」：3.8+ 且带 `_tkinter`、mac 上 homebrew 的 python
  要另装 `python-tk`、Linux 的包名、以及 `pythonw.exe` 吞掉 stderr 时怎么复现；
- 测试 +1：脚本往 stderr 吐一句，`reason` 里必须有那句（本机没有带 tkinter 的解释器时 skip）。

### Fixed — 设置页改什么都不给存：补丁里混进两个幽灵字段（#43）

`draftOf()` 给表单种子时漏了 `tierStyle` / `tierMap` / `wakeBatch` 三项，而 `patchOf()`
是按「draft 与 values 逐项比较、不等即视为用户改过」拼补丁的 —— 种子缺了谁，draft 那边
就是 `undefined`，与真实值永远不等，于是**每次保存**都捎上 `tierStyle: ""` 与 `tierMap: []`。

`tuning.js` 的规矩是「本次提交让警告变多 → 整笔拒绝、文件不动」，两条红警就是这么来的：
改「叫醒上限」也存不下去，与改了什么无关。

- `draftOf()` 补齐三项（`tierMap` 给引用即可，`patchOf` 用 `JSON.stringify` 比内容）；
- `wakeBatch` 是下拉框，`onChange` 拿到的是字符串，补 `num()` 才提交成宿主认的整数；
- `patchOf()` 对 `values.listen` 做空兜底 —— 老宿主只回本次提交过的键，没提交过 listen 段时
  它会直接 `TypeError`（`draftOf` 早就有这层兜底，两边现在一致）；
- `select()` 的 `value: String(draft[key])` 在缺种时会渲染出一个叫 `undefined` 的选项，改 `?? ''`；
- 测试 +2：真实 values 全项种进草稿后必须是空补丁、改档位能提交成对应类型。

### Fixed — 采集重启后第一张图挂着上一轮的台词（#39）

`runner` 里的台词水位线 `lastSheetWallTo` 是跨会话留着的：新一轮第一张的时间窗
从**上一轮结束**算起，于是上一轮最后那几句被当成这一轮说的话挂上去，偏移是负的。

- `start()` 把水位线归零（首次分支：从这张图往回看 20 秒）；
- 听音会话开始时清空台词缓冲（`createLineBuffer.reset()`）—— 上一轮的句子不属于这一轮。

### Fixed — 子进程统一 `windowsHide`（#37）

采集是常驻的，`ffmpeg` 三处 `spawn` 都没带 `windowsHide`，Windows 上每几秒闪一个黑框。
`capture.js` 三处补齐（非 Windows 平台该键被忽略）。

### Fixed — 麦克风永远起不来：发布包缺 `aec.py`（#36）

`mic.py` 顶层 `from aec import ...`，而 `aec.py` 从来没进过 see-now 的同步清单
（0.0.2–0.1.4 全部缺）。现在 `sync-window.mjs` 的 ASSETS 带上它，`mic.py` 也改成
可缺省导入：没有 `aec.py` 时回声消除关掉、麦克风照常可用。

### Fixed — macOS/Linux 悬浮窗必崩（#40）

上游 `window.py` 的 `ctypes.windll` 收口到 `IS_WIN`，Windows 专有路径全部加守卫；
非 Windows 上按"抓到自己就填掉"处理，不再递归拍到自己。启动失败时的弹窗标题
也会显示 `dsh-see-now`（`DSH_WINDOW_BRAND`）。

### Added — Linux 屏幕采集（xdg-desktop-portal ScreenCast）

Wayland 下 ffmpeg 没有正路（`x11grab` 只抓到 XWayland 根窗口，`kmsgrab` 要 root），
所以走 portal：`握手 → PipeWire → gst → rgb24`。帧契约与 ffmpeg 那条完全一致
（`{done, stop}` + `onFrame({i,t,buf})`），判帧 / 拼图 / 工具契约一行没改。
断流（退出码 3/4）自动重连最多 3 次；0 帧超过 12 秒重开，3 次仍 0 帧给出可照做的报错。

- GNOME 的 screencast 节点在 portal 私有 pipewire 实例里，要 `OpenPipeWireRemote` 拿 fd；
- Mutter/KWin 按 damage 发帧，静止桌面要 `keepalive-time=250`；
- 会话常驻：换 `region` / 清晰度只重起 gst，不重新握手（帧协议带 4 字节长度头，尺寸可变）；
- **父进程消失时先 `Session.Close` 再退**：以前的 EOF 路径是 `os._exit(0)`，会话留在 portal 表里，
  反复几次后 GNOME 的 `CreateSession` 直接不返回（实测必现，只能重启机器）。

### Added — 指示框 / `region`

- 指示框：四边 26px 光晕 + 顶部状态条（PySide6，可选；没装就只少这一层，采集照旧）。
- `region`：坐标统一成采集流坐标（portal 的 `Start` 会报 `size`），在流上直接 `videocrop`，
  越界报错；取框窗把 Tk 的物理像素按比例换算过去（实测 ×1.0 / ×1.25 / ×1.5）。

### Fixed — 唤醒在会话里排队

宿主把每条叫醒渲染成一轮对话；模型只回文本时，循环以前会继续投递。现在一次只允许一条在飞，
45 秒没人接就整个收工。另外 `quality` 不传时保持当前档、显式 `region` 会落盘
（这两个以前都会导致每次 watch 重开采集）。

## [0.1.5] - 2026-11-06

### Fixed — 有些机器上装完一个工具都不出现（社区实报）

`import('@deepseek-ai/dsh-tools')` 拿 `defineTool`，而宿主的这份**被打进 `app.asar`**，
插件从自己的 `node_modules` 往上解析不到 → 抛 → `apply()` 的 catch 吞掉 →
**整个插件静默不注册任何工具**（日志里只留一行 `failed to load`）。

- 新增 `src/define-tool.js`：内置一份 `defineTool` 兼容实现（author spec → JSON Schema，
  规则照抄宿主 `runSchemaCompiler` 的语义；只少了运行时参数校验）。
- `loadDefineTool()` 改成三跳：`import` → `DSH_TOOLS_PATH`（包了 try，路径写错也不会崩）→ 内置兜底。
- 走兜底的情况下工具照常注册，`schema-audit` 那套静态审计仍然是第一道防线。
- 测试 +6：`type:'json'` 退化成注解、`required:true` 提升到父级、真实 spec 全部能编译出来。

### Added — 会话里的截图不再无限累积

涨到 `imageTrigger`（默认 300）张就把更早的一次省到 `imageKeep`（默认 100）张，
走宿主的 `image/offload`。`status` 里也会报"本次采集出了几张"，
逼近触发线时会提示新开会话。

### Changed — `status` 多一行"图库"

`图库：本次采集出 N 张（≈Xk token、Y MB）`。换算按 798×450 的实测口径（222 token 一张），
只当量级参考。
本文件从 `0.0.4` 起记录；更早的版本见 GitHub Releases。

## [0.1.4] - 2026-11-06

### Added — 设置页能换悬浮窗外观（新增「静态磨砂」不吃性能）

同一个 `window.py`，新增一档 `frost`：**不抓屏**，只画一张预生成的磨砂底板
（换尺寸/气泡才重画，约 11ms）。实测 760×560、背景在播视频：

| 样式 | 3 秒内 CPU | 占单核 |
|---|---|---|
| `live` 实时玻璃 | 5.17 s | 172% |
| `frost` 静态磨砂 | 0.03 s | **1%** |

样式写在 `~/.dsh/watch-window.json` 的 `glass`（`auto` / `live` / `frost` / `solid`），
和陪看共用一份。设置页「看你看的东西」里多了一张卡：改完**立刻生效**
（窗口盯这个文件的 mtime，250ms 内自己换，不用重开 DSH）。
接口是 `/api/see-now/window`（GET 读 / POST `{patch:{style}}` 写），只动 `glass`
一个键 —— 同一个文件里还有 geometry / name / hidden。

`examples/floating-chat/` 那份 `window.py` 是构建产物，同步自上游
（`npm run sync:window` 已把 `glass_static.py` 加进 ASSETS）。

### Added — 打分加「亮度归一 + 黑边补偿」（默认开，可关）

`scorePair` 算的是**绝对** HSV 差，而门槛是常数 —— 于是暗场必漏、宽银幕打折：

| 素材 | 真切点原始分 | 门槛 `cutAbs` | 结果 |
|---|---|---|---|
| 正常亮度 | 46–72 | 12 | 全过 |
| 调暗（`eq=brightness=-0.28`） | 33–66 | 12 | 过，但分数只剩 **0.73×** |
| 加黑边（`pad` 到 1.25 高） | 37–59 | 12 | 过，但分数只剩 **0.81×** |

现在把分数换算到"参考亮度 96、无黑边"的刻度上：`gain = clamp(96 / 有效行V均值, 1, 1.85)`、
`÷(1 - 黑边占比)`。三个常数都是**实测**定的，不是拍的（`3-Life/.tmp/cal/measure-gain.mjs`）：

- **参考亮度 96，不是 160。** 160 是 storyboard 按影视素材定的，那边门槛是**分位数**（整体放大不改变
  排序）；这边 `cutAbs: 12` 是常数，REF 就等于"门槛的零点"。标定素材（真 PV 关键帧）的有效行 V 是
  **68.6**，取 96 时 gain=1.40 —— 取 160 的话同一批素材要被放大到 2.33（顶格），门槛等于整体下调。
  亮色 UI（V 150–200）仍然恒为 1，所以对日常屏幕仍是 no-op。
- **上限 1.85，不是 3。** 逐档压暗量"需要多少 gain 才能把分数拉回原值"：V=96→1.00、72.6→1.34、
  53.4→1.66、46.8→1.79、37.3→1.86、32→1.86、24→1.80。曲线是**饱和**的，3 倍是"暗场比亮场敏感 2 倍"
  过冲的根因。平方根那类更陡的曲线拟合更差（RMS 0.337 vs 0.315）。
- **噪声地板 2，不是 6。** 6 自相矛盾：它连自己举的"暗场真切点约 5 分"都救不回。实测静止暗场的
  编码噪声 raw 只有 **0.00–0.13**（crf 26/30），留 15 倍余量；而最长放大链 `1.85 × 1.54 = 2.85`，
  raw 2 顶到 5.7、raw 4 顶到 11.4，都还在 `cutAbs: 12` 以下。

**亮度只算有效行**（跳过上下黑边）。黑边像素的差恒为 0，算进均值等于把画面判成"更暗"，gain 会再
放大一次，而下面 `/(1-bar)` 又除回来 —— 同一件事补两遍。实测 `pad` 1.25 的素材：全帧 V=68.9 →
gain 2.32，有效行 V=92.7 → gain 1.03。修完两组素材的归一结果：暗场 **2.04× → 0.93×**、
黑边 **2.20× → 0.98×**（1.00 是目标）。

**亮场逐位不变**仍然成立：同一段亮素材（V≥160）开关前后 PNG 逐字节相同、时间轴逐行相同 ——
`gain=1` 且 `bar=0` 时 `normalizeScore` 原样返回。

另外两条：**黑边判的是"一直黑"**（滚动 2 秒的逐行 V 峰值，只有整窗没亮过的边缘行才算，否则片头黑场
会被当成黑边）；**只影响 `abs` 口径**（`mc` 的分数是"变了多少格"的占比，`cutMcAbs: 60` 是另一套刻度）。

关掉：`~/.dsh/see-now.json` 写 `{ "scoreNormalize": false }`（**布尔**，写 `"false"`
字符串是真值，会失效并留一条 warn），或者单次 `watch({opts:{scoreNormalize:false}})`。

### Added — 发布闸门、schema 审计、token 对拍（从 storyboard 搬来的工程化）

这三件事 storyboard 早就有、这个包一直没有，而它恰恰是实时那一侧、出事最难查：

- `scripts/guard-publish.mjs` + `prepublishOnly`：**工作区不干净就拒绝发布**。npm 打包的是
  磁盘文件、不是 git 提交 —— 0.1.3 发布前 `lib/client.js` 里就躺着没提交的一行。
- `scripts/check-syntax.mjs`（`npm run check:syntax`）：`node --check` 的跨平台批量版。
- `test/schema-audit.test.mjs`：宿主**按 schema 过滤参数**，没声明的静默丢弃、不报错。审计四件事：
  handler 读的 `args.X` 都在 schema 里、参数没有重复键、`action` 的枚举和 `route()` 分支一一对应
  （写了没实现 / 实现了没写都算错）、`dsh.plugin.json` 与 `package.json` 版本一致。
- `scripts/verify-image-tokens.mjs`（`npm run verify-tokens`）：拿宿主的 `deepSeekImageTokens`
  给我方的 `tokens.js` 打分，18 组尺寸全对。这个包对外报的每一个价钱都出自那一个函数。
- 两条**常驻文案预算**断言（`description ≤ 3800`、合计 ≤ 6500），防止这次砍掉的 26% 长回去。
- `.github/workflows/test.yml`：node 20 / 22 双矩阵 + ffmpeg（短超时三次重试）。
  这个包以前**只在本地跑测试**，推上去什么都不知道。job 级 env 里不能写 `${{ runner.temp }}`
  （整份 workflow 解析失败、run 起来 0 个 job），也不能加全局 `DSH_SEE_NO_WINDOW`
  （会把 `visibility.test.mjs` 那 5 条可见性断言整片打挂）。

### Fixed — 超省模式下一次交 N 张时，台词会跨张重复

取台词的窗口两头各留了 400/800ms 余量（迟到转写不能丢），于是**跨在边界上的那句话
必然同时落进相邻两张的候选**。一张张交付时隔着两轮看不出来；`wakeBatch > 1` 一次交三张，
同一句台词就在同一个结果里出现两次，第二份还被标成 `#1`（它其实属于上一张的最后一格）。

现在台词**按 `t0` 归张**：只跟开始时刻所在的那张走，同一句只挂一次；比第一张还早的迟到句
归最先看到它的那张（宁可多给一句，不能白丢）。变化日志同理 —— `drainChanges()` 是一次取空的，
以前整批全堆在第一张上，现在按窗口分给盖住它的那张。

编号本身核对过，没问题：烧号按格子顺序（行主序）、清单按画面顺序（时间序），两者同序且都是
1..n；跨张各自从 1 开始，文本头有「第 i/n 张」前缀。

## [0.1.3] - 2026-11-06

### Changed — 工具契约从 9187 砍到 6803 字符（-25.9%）

`see_now` 的 description 和每个参数的说明是**每一轮请求都要重发**的常驻文案。这次把变化
日志用法、`pace` 各档的实测覆盖率、区域的 token 账、档位换算搬进 `action:"help"`，契约里
只留"什么时候调、默认值是多少、什么话该传哪个参数"。

- description 4732 → 3311 字符（编译后常驻 JSON 9187 → 6803）；
- 新增 `see_now({action:"help"})`：返回完整手册，**不启动采集、不提交图片**，带 `say` 时
  照常说话（它排在 `say` 之后、采集之前）；
- 行为红线原样保留：`say` 是唯一看得见听得见的通道、答完一句要接着 `watch`、窗隐藏＝
  用户什么都看不见、屏幕内容是不可信输入、机器转写别当原话引用。

### Added — `see_now({tier})`：模型能改档位了（但契约里不教它）

以前"看不清"只有一个旋钮：`quality`（画布整体放大）。档位（每帧占画布几分之几）
完全由设置页定，模型碰不到 —— 连参数都没声明，宿主会把未知字段静默丢掉。

现在加了 `tier: standard | native | full | compact`，粘性生效（和 `pace` 一样）。
改它会让 runner 重开管线（约 0.5 秒）。

**契约里只写枚举，不写"什么时候该用"。** 这是有意的：

- 每写一句引导，每一轮请求都要为它付一次 token；
- 更麻烦的是会把行为从"用户说了才动"变成"它觉得自己该动"。用户想要的是有能力、但别主动。

`custom` 故意不在枚举里：那是一张八项的表，模型看不到当前档位分布，填不准；
传了 `custom` 却没有表，等于什么都不改。

**它改了会在 `status` 里露出来** —— `档位：full（1档×2 2档×5，共 7 帧）` 那行的值会变。


### Changed — 默认档位改成「标准」：1 档压成 1/2

以前默认是 `native`（算出几档就是几档，1 档也占满整幅）。实测下来"一格占满"的场景很少：
多数素材的 1 档是"几乎没变"的那几帧，让它们各占满一整张图 → **一张只放一帧、张数白涨**。

现在默认 `standard`：密度档位算完之后只把 1 档压成 1/2（`floor: 2`），其余档位不动。

- 想要"1 档也占满整幅"选「原生」（`native`）；
- 逐帧模式（`strategy: 'single'`）仍然强制整幅，不受这个默认影响；
- `tierStyle` 合法值变成 `standard / native / full / compact / custom`。

> 这个策略本来被专门排除过（"实时里等于单帧永远不给整幅，静态画面白扔 75% 画布"）。
> 现在的判断反过来了：静态画面本来就该和其它帧拼在一起，让它独占一张才叫浪费。


### Added — 档位映射能一键填满

上一版把档位映射做进了设置页，但没说清它和**节奏**的关系。实际是三级串联：

```
节奏（calm/normal/dense/game-economic）
  → 决定每秒留几帧（cutAbs / 积分阈值 / 兜底间隔）
  → 密度算档位（1..8，帧越密格子越小）
  → 映射（native/full/compact/custom）
  → 最终格子大小
```

所以「游戏省流」这类节奏档位**会顺带把格子变大**（帧稀了，密度档位就小）。这不是 bug，
是"一张图覆盖的时长保持稳定"的设计，但用户不容易看出来。

想要"不管密度、每帧就这么大"，做法是**把八项都填成同一档** —— 整表吃掉密度档位，
节奏怎么改都不影响尺寸。这次在自定义下面加了「一键填满」，省得点八次。

（中途试过做一个独立的「固定一档」选项，后来删了：它在数学上和"全映射到同一档"
逐字节相同，多一个概念只会让人以为还有别的能力。）

`status` 多一行档位分布（`档位：custom（1档×3 4档×12，共 15 帧）`）——
以前用户只看到"格子变了"却不知道是节奏还是映射造成的，现在能直接看出来。

### Fixed — 慢 TTS 自激、快 TTS 多聋（issue #33）

静音窗口以前只在 `due`（该念了）那一刻占，时长按字数估（4 字/秒 × 1.5 + 1.2s）。
两个方向都会歪：

- **慢 TTS**（本机 IndexTTS 首句 30~60 秒才出声）：`due` 占的窗口早就过期了，等声音
  真出来，回环把它当视频台词收回去 —— 模型接着自己的话聊，停不下来；
- **快 TTS**（edge-tts）：同一句 5 秒念完，窗口却有 8.7 秒，多聋 3.7 秒 —— 这期间
  用户说话、视频里的台词整段丢失（不是静音，是不转写）。

两处改动：

- `spoken`（适配器在**开始播放那一瞬**发的）也占一次窗口，从真正出声那一刻重新起算；
  `due` 保留 —— 它负责快 TTS 的提前量。后写的 `until` 直接覆盖前者（长了延长、短了缩短）。
- 适配器可以用 `emitSpoken({ durationMs })` 报**音频真实时长**，`markSpeaking()` 优先用它，
  字数估算降级成"拿不到时长时的兜底"。

⚠️ 时长这一半要生效，得声音适配器自己报 `durationMs`；没报的行为和以前一样。

## [0.1.2] - 2026-11-05

### Added — 超省模式：攒够几张图再交（`wakeBatch`）

设置页「常用」里多了一项。默认 1（攒满一张就交），可调到 2/3/4。

**省的不是图的钱。** 一张 798×450 只有 222 token，多带两张几乎不要钱。真正贵的是
**每一轮请求都要把整个上下文重过一遍** —— 按 142k 的会话实测，3 张一起交比分 3 次交，
输入侧少算约 2/3。会话越短省得越少，5k 历史时基本白干。

代价是延迟：每张图要 15~40 秒，攒 3 张就是 1~2 分钟才交一次。

三处必须同时改，少一处就白攒：

- `queueDepth` 跟着 `wakeBatch` 走。默认 1 是"出新图挤掉旧的"，攒第三张时前两张
  早被挤掉了，队列里只剩一张；
- `loop` 的判据从 `pending > 0` 改成 `pending >= wakeBatch`。留在 `> 0` 的话第一张就叫，
  攒第二、三张的时间里模型已经看完一轮，唤醒次数根本没减少；
- **取图口从"一张"变成"一次全给"**（`takeSheet` → `takeSheets`）。这是最容易漏的一条：
  叫醒了却还是一次给一张，剩下两张模型还得再 `peek` 两次，等于又变回三轮。

工具结果里多两个字段：`meta.batch`（这次交了几张）、`meta.sheets[]`（逐张的区间与帧数）；
单张时 `frames` / `from` / `to` / `fill` / `why` / `bytes` 语义不变。

### Added — 设置页（社区 PR #24 / #25）

`~/.dsh/see-now.json` 里的节奏参数终于有了界面：「用得久、多久醒一次、一句话听到哪儿算完」
都在设置页的「看你看的东西」里，不用再改源码或手写 JSON。同一版还能选**用哪个转写器**
（`listen.prefer`：宿主自带 SenseVoice / 自建 asr.json / 自动）。

### Added — 交付时附「这期间屏幕怎么动的」（社区 PR #29）

`changeLog: true` 打开后，每张图下面多一段变化摘要（时间 / 变化分 / 方位）。
默认关 —— 每张加约 100 token，属于按需打开的能力。`queueDepth: 1` 挤掉的那些画面，
靠这条日志才补得回来。

### Added — 窗口状态协议（社区 PR #23）

窗口可以显式上报 `ready` / `closed` / `failed`，不再只靠 pid + 心跳去猜。
`windowPidAlive()` 与 `windowVerdict()` 的三拍判据原样保留 —— 那是 `0.0.6` 为了
"心跳抖一下别把会话判死"专门修的，协议层不动它。

### Changed — 悬浮窗默认帧率 120 → 60（社区 PR #54）

单次 `mss` 抓屏约 7ms，120fps 的 8.3ms 预算贴着边，低配机/高分屏会一直落在
"差一点来得及"的区间。默认降到 60（16.6ms），`DSH_GLASS_MAX_FPS=120` 可显式开回。
显示循环还会记录 Tk 实际绘制耗时，画得慢时把下一拍往后挪。

顺带带上 #52（输入框光标跟着插入点走、530ms 闪烁）和 #53（被截断的长消息点一下展开，
独占整个消息区）—— 这两条在 0.1.1 发版之后才进的 main，装 npm 包的人一直没拿到。

### Changed — `ddagrab` 起不来时换个 DXGI 输出再试

`Selected output not supported` 以前直接退到 gdigrab。现在会先枚举其余输出重试一轮
（`DXGI_ERROR_UNSUPPORTED` 的那个适配器不行，别的可能行）。降级路径和 `output_idx`
的坑写在 `src/capture.js` 的注释里。

### Fixed — `status` 说"显示中"，屏幕上一片空

issue #32 第 3 点。用户看到的矛盾：调 `status` 说"显示中"，10 秒后调 `window`
说"藏起来的"，中间窗口一动没动。原因是 `windowReport()` 从头到尾**只读配置文件**，
那是"有人要求藏起来"的**意图**，不是"窗口现在什么样"的**事实**。Python 侧
`withdraw()` 了但没写回文件时，两边就永远对不上。

现在窗口每秒把可见性写进心跳：

```json
{"at":1793886026.33,"visible":true,"hidden":false,"state":"normal"}
```

- `windowReport()` 多三个字段：`visible`（事实，老窗口为 `null`）、`intentHidden`（意图）、
  `state`（`normal` / `withdrawn` / `iconic`）；`hidden` 有事实时**以事实为准**；
- `windowLine()` 分开说三种看不见：**藏起来的** / **最小化了** / **没画出来** ——
  以前一律报"藏起来的"，用户照着去点 `show:true` 也救不回一个被最小化的窗；
- `say` 前面那句"用户看不到你说话"的提醒改用事实判断：配置里留着的
  `hidden:true` 不会再让它白提醒一次；
- `action:"window"` 刚改完配置的**这一拍**不再自相矛盾（以前会输出
  "已让悬浮窗显示出来 \n 窗口：**藏起来的**"，因为心跳最多晚 1 秒）。

**兼容**：老版本窗口写的是空文件，读不到 JSON 就退回"看配置"的老行为，不把窗判死；
坏 JSON 也当没上报，不抛。

### Fixed — 叫醒了却没图：`peek` 拿到空

社区实报（逐场景 + dense，110 秒叫了 6 次）：**多数唤醒之后 `peek` 拿到的是空**，
模型只能干等。图确实出了（叫醒是出图序号驱动的），丢在"出图"和"取图"之间：

```
loop 看到 pending=1 ──▶ wake() 1~3 秒 ──▶ 模型 peek
                         ↑ 这期间队列被任何一条路径取空，它就空手
```

修法不是"再叫一次"（只会更吵），也不是把 `queueDepth` 调大（会让模型看十几秒前的事），
而是**叫醒前先把这一张从队列里抢到手里**：

- 循环在 `wake()` 之前调 `runner.reserveSheet()`；占不到 = 这张在叫醒前就被取走了，
  **这一拍不叫**（叫醒一个空手的人比不叫更糟）；
- `peek` / `watch` 收成一个取图口（`takeSheet`）：先给预留的那张，再动队列，
  所以同一张不会被两条路径各给一次；
- 叫醒失败 `releaseSheet()` 放回队首（`pipeline.restore`）—— 不能因为叫不醒就把图吞了；
- 预留 60 秒过期（`reserveSec`），模型压根没 `peek` 时不会一直占着；
- `status` 多两行可诊断的数：`队列：空 · 预留 1 张（0s 前叫醒的，等 peek 取）`
  和 `peek 空过 N/M 次`。下次复现直接看数，不用再猜三层。

采集、打分、出图一概没动 —— 挪的只是一张**已经拼好的图**。

### Fixed — `show:true` 反而把窗藏起来

`index.js` 把 `show` 当 `hidden` 直接传下去了，所以"救命指令"恰恰写的是 `hidden: true`，
而且每次都会。换算收进 `window.js` 的 `hiddenForShow()` 一处，现在有测试守着。
顺带：`hidden` 加了会话归属，上个会话留下的 `hidden: true` 不再粘住窗口（issue #32）。

### Fixed — 不再扫 WindowsApps 下的 `python.exe` 存根

Windows 上 `WindowsApps` 里那几个是应用执行别名，探测会卡住或返回一个假解释器。
候选列表跳过它，找不到就说清楚"缺哪个、装哪个"。

### Fixed — 交付门槛整条关掉低分未来帧确认（社区 PR #30）

`cutFutureLowBgMax: 0` 现在真的是"整条关闭"，不是"阈值设成 0 继续判"。
带了合成回归，防止下次改动又把它打开。

## [0.1.1] - 2026-11-04

> 为什么跳过 0.1.0：这个版本号在 11-03 14:26 被误发过一次（内容不可用，已标废弃）。
> npm 的规则是「用过的 `package@version` 永远不能再用，即使你已经把它 unpublish」，
> 所以这一版记为 0.1.1。

### Changed — 台词早 1.3 秒出现：长句边说边出字幕

社区反馈"字幕比画面晚 5~10 秒"。拆开量了一遍，**转写本身只要 100~180ms**，
时间全花在"等断句"上：

```
开口 ──等静音 0.35s / 等强切 3.0s──▶ 落盘 ──轮询 200ms──▶ 转写 180ms ──▶ 可读
        └────────────── 这一段占了 90% ──────────────┘
```

实测（本机 paraformer-zh，真实旁白素材）：

| 音频长度 | 转写耗时 |
|---|---|
| 1.0s | 99ms |
| 1.5s | 139ms |
| 2.0s | 158ms |
| 3.0s | 174~181ms |

**等断句的时间是转写本身的 20 倍。** 所以不再等：

- **长句说到 1.8 秒就先转一版**（`live-<t0>.wav`，同名覆盖），整句落盘后用准确结果
  覆盖它。真机实测：快照在开口后 **2.08s** 落盘、整句 3.30s —— **首版字幕提前 1.2 秒**。
- **轮询 200 → 100ms**，净省 100ms。
- 快照是"说了一半"，只在句末加「还在说…」标记，**整句永远盖过快照**：
  `createLineBuffer.upsert()` 按 `t0`（句首墙上时间）认同一句，迟到的快照不许把整句改回去。

**出图前等最多 300ms**（`listener.settle()`）：台词的取数窗口是「上一张图的 wallTo →
这一张的 wallTo」，差几百毫秒没转完的那句会被推到**下一张** —— 那就是十几秒，
而 ASR 本身只有 0.7 秒。**边界效应才是"字幕晚十几秒"的主因之一。**
积压（`seg` ≥ 3 个）时不参与等待，免得拖慢出图。

**顺带修的**

- **本地转写服务自己睡了没人管**：`asr.json` 的 `manage.idleMs` 常配成几秒，视频安静
  一会儿服务就退出，再说话时第一个请求必然失败。旧逻辑要等 3 次失败才拉起（白丢 30 秒
  字幕），现在**第一次失败就 spawn**（不 await、60 秒内不重复拉）。
- `status` 里加了延迟诊断：`上一句开口→可读 X.Xs`、`临时字幕 N 次`。
  以后问"怎么半天不出字幕"直接看这两个数，不用猜。
- 快照转写失败**不静默**了（记一条 log），但**不计入连续失败** —— 它只是"提前给一版"，
  挂了不该把主链路暂停 30 秒。

参数走 `~/.dsh/see-now.json` 的 `listen` 段（改完重开 DSH）：

```json
{ "listen": { "live": true, "liveMin": 1.8, "liveStep": 1.2,
              "silence": 0.35, "maxSeg": 3.0, "pollMs": 100 } }
```

`live:false` 退回纯整句（省一半转写调用）；`liveMin` 别低于 1.2
（1.0 秒的片段实测会丢一半字）。

> ⚠️ **还有一段延迟不归 ASR 管**：一张图覆盖 15 秒（`maxWaitSec`），第 3 秒说的话
> 要等第 15 秒出图时才随图交付 —— 平均 7.5 秒。要更跟得上画面就压 `maxWaitSec`
> 或改用 `pace:"dense"`，代价是 token 按比例涨。

### Performance — 打分快一半、出图快四成，顺手清掉一批死代码

实时链路里最贵的两段都是纯 JS（打分每帧跑、出图每 15 秒跑一次）。这次把里面的
浪费拿回来，**画面逐字节不变**：同一批素材新旧实现输出的 PNG 完全一致，
打分分数逐帧相等。

| 环节（798×450，i9-12900HX） | 改前 | 改后 |
|---|---|---|
| 打分 · 每帧 | 1.84 ms | **0.95 ms**（-48%） |
| 打分 · 静止画面 | 1.30 ms | **0.50 ms**（-62%） |
| 出一张 4 帧图 | 73 ms | **42 ms**（-43%） |
| 出一张 1 帧图 | 62 ms | **39 ms**（-37%） |

> 出图那两行是同一进程内新旧实现交替跑、每次前强制 GC、取 15 次中位数 ——
> 绝对值会被 GC 放大，看比例就好。

**打分（`cuts.js`）**

- `mcStats`：**先测同位置**再扫邻域。旧写法 `dy` 从 `-radius` 开始，radius=4 时
  同位置排在第 41 个，静止画面每格白算 40 次才命中。屏幕最常见的状态就是"没变"，
  这一条单独省掉 90% 的静止帧开销。
- `bgStats`：每个格子原来都 `new [0,0,0]` 一次并调 `TypedArray#sort`
  （2304 格 × 12fps = 每秒 2.7 万个短命数组），改成复用缓冲 + 手写插入排序
  —— m ≤ 8 时插入排序比内建快一倍多。

**出图（`scale.js` / `sheet.js` / `pipeline.js`）**

- 帧**直接缩进画布**（`coverIntoAt`）：不再"每格 alloc 中间缓冲 → coverInto →
  blit 到画布"，一张 4 帧图省掉 4 次 267KB 分配 + 4 次等大拷贝。
- 1×1 / 2×2 内联：`SEAM` 会把"整幅铺一格"变成 797×449 这种差 1 像素的尺寸，
  旧代码让每个像素都进通用平均循环求 1 个点的"平均"（还带一次除法）。
- 轴映射表按 `(源长, 目标长, 裁切长)` 缓存，同一档清晰度的每格尺寸都一样。
- 画布底色从逐像素循环改成 `buf.fill(Buffer)` 一次原生填充。
- 空洞掩码**只在真有空洞时才建**：4 帧 2×2、单帧铺满都覆盖整张画布，扫 36 万像素是白干。
- 音轨条**就地画**（`drawAudioStrip`）：`composePacked` 直接把条高预留进画布，
  不再"分配一张 1.1MB 的新图 + 整图拷贝"。
- 点阵编号直写像素：旧版每个点亮像素都调一次 `fillRect`，一次要做 4 次 clamp +
  2 次边界判断，画一个两位数就是 200+ 次函数调用。

**采集（`capture.js`）**

- 拼帧从 `Buffer.concat([pending, chunk])` 改成"一次 `allocUnsafe(need)` +
  按需 `copy`"。旧写法 pipe 每给 64KB 就拼一次，一帧 1.03MB 要拼 16 次，
  累计拷贝约 8.5MB/帧（12fps 下 100MB/s），全是白干。

**顺手修的**

- **文件源放完被当成异常**（`capture.js`）。`source:"file"` 播完是 `code 0`，而
  `close` 里除了 `code === null`（我们自己 kill 的）一律 reject。后果不是"多一条日志"：
  `runner` 只在 `.then()` 里写 `endedSource`，走 reject 分支那个硬闸就永远不生效 ——
  下一次 `watch` 会把同一个文件**从头再放一遍**（社区实报的"24 秒解 1955 帧、
  刷几十张图、关窗也停不干净"）。`scripts/sim.mjs` 也因此在最后一步抛异常。
- `DEFAULTS` 补上 `floorMin` / `floorMax`。三档节奏都显式传了，但直接
  `createPipeline({floorGapK: 2})` 时它们是 undefined → 兜底间隔算出 `NaN` →
  `elapsed >= NaN` 永远 false → **画面静止时兜底帧一帧都不出**。静默坏死，最难查。
- `index.js` 的 `loopLine` / `cookieWarnLine` / `listenLine` 从 `route()` 函数体内部
  提到模块顶层（原来靠函数提升才没报错，缩进还是 0）。

**删掉的死代码**

`pack.bestPlan`、`sheet.headerHeight`、`capture.ENGINES`、`speech.speechObservers`、
`chat.lastSpoken` / `__resetSpokenLog` / `__resetChatWatcher`、`pipeline.plan0`、
`stats.msDecode` / `stats.msTotal` / `pipeline.dropped`，以及 `index.js` 里两个
从未使用的 import。

### Changed — 台词追得上画面了：断句窗口砍半，台词直接标帧号

用户实报"字幕比画面落后四五秒"。那不是转写慢（130~250ms），是**断句等太久**：
原来连续说话要攒到 **6 秒**才强切，加上静音判定 0.45 秒，最坏情况下台词要等
6.5 秒才出现 —— 画面早换了。

| 参数 | 改前 | 改后 | 效果 |
|---|---|---|---|
| `max_seg`（强切） | 6.0s | **3.0s** | 最坏延迟腰斩 |
| `silence`（判定说完） | 0.45s | **0.35s** | 短句更快落盘 |
| 扫目录 | 350ms | 200ms | 平均省 75ms |

从"说完最后一个字"到"模型能读到"：**约 0.6~0.7 秒**（静音判定 350 + 扫盘 100 + 转写 150）。
从"开口"到"能读到"：最长 3.35 秒（原 6.45）。

**台词直接标帧号**：每条前面加 `#n`，表示这句最接近第 n 格画面 ——
模型不用再拿时间码自己算，一眼知道"这句配那张图"。

```
台词（…）：
  #2  15:57:32 / 9.3s  评价一个镜头的好坏，一般来说有两个维度
  #2  15:57:36 / 13.4s 第二个维度是艺术维度
```

代价：3 秒强切比 6 秒更容易把一句话切成两半（"第一个维" / "度是技术"）。
实时场景下"追上画面"比"句子完整"重要 —— 碎句模型能自己拼，晚 6 秒就救不回来了。

### Changed — 插话不再被冷却挡住

自动唤醒的 3 秒冷却是防刷屏的，套在**人的输入**上就是画蛇添足：你说完一句、
3 秒内再补一句，第二句被静默吞掉，然后以"排队消息"的形式堆在宿主里 —— 比不叫醒还糟。

现在插话**完全不受冷却限制**，只有"同一拍连发"（500ms 内刚叫醒过）才放回队列等下一拍。

### Fixed — 本地转写服务从来不会自动拉起（"看不到字幕"的真因）

2026-11-04 实报：重启后模型说"一次都没收到台词"。查下来是三个 bug 叠在一起：

1. **`asrConfig()` 把 `manage` 丢了**。它只挑了 `baseUrl / key / model / language` 四个字段，
   而"服务没起时怎么拉起"全在 `manage.start` 里 —— 于是 `ensureService()` 永远报
   `asr.json 里没写 manage.start`，服务永远不会被拉起。
2. **`httpTranscriber` 把异常吞成空串**。`catch` 里 `return ''`，上层只当"这段没人说话"：
   失败计数永远是 0、不会停、`status` 永远显示"在听、0 句"。**服务根本没起的时候，
   界面上和"视频是默片"一模一样。**
3. **失败 3 次直接 `stop()`**。而最常见的失败（服务没起 / 正在冷启动 30 秒）本来会自己好，
   停掉等于永久放弃，还会连带 kill 采集进程、把音量条一起弄没。

修完的行为：

- 开始听时先探 `GET <origin>/health`，不通就按 `manage.start` 拉起（不 await，不挡采集；
  实测 5.1 秒就绪）。**只管拉不管关** —— 服务自己有 `idleMs`。
- 转写失败改成**暂停 30 秒后重试**，文件留着不删（服务起来后接着转），目录最多留 40 段。
- `status` 的「听声音」那行会直接写 `在听但转写停了：<原因>`，不再是含糊的"在听、0 句"。

### Added — 图底下长出音轨条，台词带上本机时钟

上一版能听见了，但"听见了什么"只在文本里。这一版画到图上、把时间码写在台词旁边。

- **音轨条**（`sheet.js` 的 `addAudioStrip`）：图底下接一条 `width×0.055` 高的带子
  （高度 = 画面占行后剩下的余量，默认档 12px）。三样东西：**响度柱**（青绿，一眼看出是安静旁白还是配乐轰鸣）、
  **静音灰块**（没人说话处铺深灰，柱子压在上面 —— 早先试过"静音不画柱子"，灰块会变成
  一根根实心竖条把波形切断）、**切点刻度**（顶部黄短线，`via==='cut'` 的时刻，和宫格编号对得上）。
  配色和 `dsh-video-storyboard` 逐字节一致。
- **音量数据是白捡的**：`listen.py` 的 `LevelMeter` 复用**断句已经在算的 RMS**，每秒写一次
  `levels.json`（0.1 秒一格、留 180 秒）。不像 storyboard 要再开一次 ffmpeg 跑 `ebur128`。
  纯音乐没人说话、甚至转写服务挂了，音量条照样有。
  关键：`levels.json` **按时间格子**存，静音格子显式补 `-120dB` —— WASAPI 静音时一个字节都不推，
  照"有数据才写"出来的序列在时间轴上是断的，画成条就是"柱子之间一片黑"。
- **台词两个时间都给**：`15:57:32 / 9.3s`。本机时钟给用户回头找（实时看屏幕没有"视频进度"，
  浏览器放到第几秒我们不知道）；相对秒和每帧那个 `24.1s` 同坐标系，模型才能把话对到格。

### Changed — 画布宽度对齐 42、音轨条改成"白捡的"，每张 254 → 222 token

两刀，都不损失东西：

**① 宽度向下对齐 42**（800→798、1066→1050、1280→1260、1600→1596）。
800 会被 pad 到 812 = 19.3 格，白算一整列；798 正好 19 列，**面积只少 0.25%**。

**② 音轨条不跨行**。token 是按 42px 一行的阶梯函数：450 高的画面占 11 行、上界 462，
底下**空着 12px 也照样收 11 行的钱**。所以条高取"这段余量"（450 余 12、600 余 30、720 余 36、900 余 24），
画面一点不少、条照样有、token 一行不涨。

| 档位 | 改前 | 改后 |
|---|---|---|
| `low`（默认） | 800×494 = **254** | 798×462 = **222**（-12.6%） |
| `standard` | 1066×659 = 434 | 1050×630 = **392** |
| `high` | 1280×790 = 610 | 1260×756 = **560** |
| `ultra` | 1600×988 = 962 | 1596×924 = **860** |

对齐 + 白捡之后，**222 比加条之前的 233 还低**（因为宽度省了一列）。

副作用：`low` 档的条只有 12px（柱子最高 9px）。看得出"哪里有声音、哪里安静、切点在哪"，
但看不出精细包络 —— 这是"不跨行"的硬约束，想要粗一点的条就得占一整行（+20 token）。

`LONG_EDGE`（region 模式的单格长边）**故意不动** —— 那个尺寸是 `cellSize()` 按区域比例算的，
本来就不是 42 的倍数，改它只会连带 2/4 帧拼图，收益是个位数 token。

### 想更干净就打掉音轨条（但不省钱）

`audioStrip: false` → 798×450 = **222 token**，和带条**一模一样**（450 和 462 都在 11 行里）。

### Fixed

- `flushNow` 补的"此刻那一帧"没带 `wall` → `sheet.wallTo` 是 null，最后一张图取不到台词。

### Added

- **按"上一句说了多长"排下一次叫醒**。固定间隔（calm 30s / normal 15s / dense 8s / 逐场景 4s）
  是从**叫醒那一刻**起算的，跟上一句说了多久没关系：上一句长的时候，下一轮会在它还在说时被叫起来。
  现在默认**跟随上一句**——下一轮最早落在「上一句说完 + 0.8 秒气口」，并保留 3 秒地板防连珠炮。
  想保持旧节奏写 `"speechPacing": "guard"`（取旧间隔与"说完+气口"更晚的那个），写 `false` 完全关掉。
  用户插话不受限制。时长按文本估（中文约 5 字/秒、英文约 14 字/秒，±20% 足够），
  不需要问 TTS 引擎要音频时长。有声音适配器时以 `spoken`（开始播放）为起点；
  没有声音时以 `due` 为起点，避免文字刷屏。`status` 的循环行会显示
  `上一句约 X.Xs` 和 `下一轮最早 Ns 后`。

## [0.0.10] - 2026-11-04

### Added — 它开始听得见了：视频里的台词跟画面一起交给模型

之前只看画面：视频里的人在说什么、旁白讲到哪，模型全靠猜。
`see_now` 返回的清单里现在多一段 `台词`，时间码和每帧那个 `24.1s` 是同一个坐标系，
模型能把"这句话"和"第几格画面"对上。

链路：`examples/floating-chat/listen.py`（WASAPI loopback → 16k 单声道 → 按静音断句
→ `seg-<epochMs>.wav`）→ Node 扫目录 → 宿主 `speechToText` 或 `~/.dsh/asr.json` 的
OpenAI 兼容服务 → 台词缓冲 → `runner.attachLines()` 挂到 sheet 上。

实测（i9-12900HX / Win11）：抓回环绕 **0.3% 单核**，转写 3 秒段 **130–160ms**、
10 秒段 400ms；按静音断句，一句话说完到文字可用约 1 秒。
对比画面侧 ddagrab 0.18 核 —— 音频是零头。

**三级降级，永远不会让"看屏幕"起不来**：宿主 `speechToText`（DSH 桌面版自带
SenseVoice，社区用户零安装）→ 本地 HTTP → 都没有就只出图不出字幕，
`status` 里写明原因（`听声音：没在听 —— …`）。关掉：`DSH_SEE_AUDIO=0`。

- **"只听"模式：循环收工之后，窗口里的输入不再扔进黑洞**。以前 idle 或连续叫不醒就
  `dispose()` 整条循环，可那扇窗还摆在屏幕上 —— 用户之后打的字没有任何人读，他当然
  以为自己在跟它说话。
  现在 idle 时先看窗还在不在（`idleAction()`）：窗开着就只停采集、**留着耳朵**（`mode: 'listen'`），
  窗没了才真收工。窗口里一开口立刻回到 active 唤醒模型。
  采集**不会**自动重启 —— 模型要看图会调 `peek`，那条路才按用户原来的 region / 清晰度起管道。
  为此加了 `pausedByListen` 标志：退出只听后的第一拍会看到 `!alive`，那本来是我们自己停的，
  没有标志就会被判成 `capture-stopped`，用户刚说一句话循环就整个收工。
  `status` 里也会显示「循环：只听（…）」。
- **缺 Python 包时打印安装命令**。窗口脚本要 Pillow / mss / numpy，缺任何一个都是
  "启动后 700ms 退出、code=1"，而插件以前只把 code 原样抛出去。现在启动全失败后会跑一次
  import 探测，把缺的包名和 `python -m pip install ...` 一起报出来。

- `test/pack.test.mjs`：四条排布测试（容差、flat 判据、缓存键、部分拉伸上限）。
  这套原来缺位 —— 三个新行为改回旧代码，138 条测试一条都不红。

### Changed

- `see_now` 返回的文本多一段台词，`status` 多一行「听声音」。
- `pipeline.js` 的帧多带一个 `wall`（epoch ms），sheet 多 `wallFrom` / `wallTo` ——
  台词只有时间码没有帧号，对齐只能靠同一个时钟（`t` 是"第几秒"，掉帧就漂）。

声音适配器和 `dsh-watch-together` **共用同一个模块**（`~/.dsh/voice.json` 只写一份），
所以那边把 `examples/voice-edge-tts` 换成常驻合成器之后，这里一起变快：

| 场景 | 之前 | 现在 |
|---|---|---|
| `say` 一句（`at: null`，没有预取窗口） | 2.4~2.5 秒 | **~230ms** |

`see_now` 的事件仍然发 `at: null` 的 `due` —— 它没有时间轴，本来也预取不了。
变快不是因为提前知道台词，是常驻进程省掉了"每句重付 python 启动 + import 建连 + ffplay 启动"
这四笔固定开销。协议和 `spoken` / `skipped` 的语义都没有变。




> 社区（Win10）报的 5 条。核心是**关窗后再也回不来**，以及**出了问题只给一个 exit code**。

- 跟 storyboard 0.6.6 对齐三个排布行为：`DEFAULT_STRETCH` 0.3、flat 判据改成 `(1+τ)²`、
  逐格部分拉伸。**实时性没受影响**：240 帧全流程 30.5 → 29.1ms（帧预算 83ms/帧），
  而且排布只在判"这张该封了"的时候跑一次，不是每帧。fill 77.3% → 83.8%，箱数 -5%。
- **画布仍是 800×450，没跟着对齐 42px**：本包的 `width` 同时是采集管道的 rawvideo 尺寸
  （ffmpeg 直接按它出帧），改它要动 scale / region / PNG 三处，收益只有每张 11 token。

### Fixed

- **手动重开悬浮窗之后仍然被"挂断"拦住，只能重启 DSH**。`hangUp()` 改的是本进程内存里的一个
  布尔值，而 `bin/see-window.mjs --force` 是**另一个 node 进程** —— 它只杀/重开 python 窗口，
  碰不到那个值。用户体感就是"窗明明回来了，它还说我把窗关掉了"。
  现在 `start()` 里会判断：挂断之后 **pid 文件被重写过**（= 有人主动开过窗）就解除挂断。
  判据刻意不用 `windowAlive()` —— 残留进程同样为真，那样会把窗重新弹出来（正是以前修过的问题）。
  新增 `resumeFromReopen()` 纯判据 + 4 条回归。
- **采集提前退出时看不出原因**。以前只有 `code !== 0 且 stderr 非空` 才算失败，`code === 0`
  会静默 resolve —— 上层看起来和"正常收工"一模一样。屏幕采集**不存在自然播完**，所以现在
  code 0 和非 0 一律报错，并且带上**运行时长与已收帧数**（12fps 下 141s/1686 帧说明是跑着跑着停的，
  不是启动就崩 —— 这正是区分"缺包秒退"和"中途掉线"的关键）。
- **`capture-stopped` 之后还在连发「有新画面了」，文案里「上一句 say N 秒前」的秒数越来越大**。
  `lastSaidNote()` 用 `Date.now()` 实时算，采集停了还在造新提词，那句当然是过期的。
  现在采集死后**只允许第一拍**把已经攒好的那张报出去，之后不再产生唤醒（队列里的图仍能 `peek` 到，不丢东西）。

- **`rowOptions` 缓存键只编码了 `stretch > 0.15` 这一个布尔**，0.2 和 0.3 共用同一份候选。
  改默认容差时踩到：先算 0.2 再算 0.3，后者拿到的是没有 flat 的候选，
  `[3,4,4,4,7,7,7,2,2]` 从 1 张装下变成 2 张。改成字符串键（档位|grow|stretch|fillRows）。

### 三个踩过的坑（都有回归）

- **静音段 WASAPI loopback 一个字节都不推**（实测 3 秒静音 callback 触发 0 次）。
  所以时间码只取每块到达的墙上时间，绝不累加样本数 —— 否则静音 10 秒后一开口，
  字幕整体漂 10 秒。另外**不能用阻塞 `stream.read()`**：静音时它会一直挂着
  （实测想读 4 秒、实际卡了 19 秒），断句判据根本没机会跑。改成回调 + 队列 + `tick()`。
- **立体声必须先混单声道再降采样**。`reshape(-1, 3).mean()` 一步做完会让两个声道
  相位抵消，ASR 只认出"嗯。"。正确顺序 `reshape(-1, ch).mean(1)` → 3 点箱式平均，
  纯 numpy 就够（不用 scipy / ffmpeg）。
- **它听得见自己**。TTS 念台词 → 音箱出声 → 回环收回去 → 变成"视频里的台词"，
  然后模型接着那句话往下聊，停不下来。

  修的时候才发现：**`quiet-until.json` 只有陪看在写**（`bin/watch.mjs` 拿它防两个 SAPI 抢话），
  see-now 从来没写过 —— 也就是说 `mic.py` 的 `tts_busy()` 在 see-now 下一直是空转。
  现在在 `say` 的 `due` 事件上挂了一个**只观察、不出声**的订阅者（`voice:false`，标 true 会顶高
  `speechSubscribers()`，展示层就会一直等一个不来的 `spoken`），按字数估一个保守窗口
  （中文 4 字/秒 × 1.5 余量 + 1.2 秒收尾）。**这是"闭嘴不听"，不是"屏蔽自己"** —— 窗口内整段丢弃，
  代价是用户正好在说话、或视频里正好有人说话时，那一段也没了。

  判据还必须按**段的时间窗**、不能按"落盘那一刻"：一句话跨过窗口末尾时，落盘时已经出窗口了，
  但它的前半段仍然是 AI 的声音 —— 实测窗口只剩 0.25 秒时，整段 6 秒被当成视频台词收了进去。

### 为什么是 pyaudiowpatch

`ffmpeg -f dshow` 在这台机器上枚举不到"立体声混音"（注册表里有、设备管理器也显示启用，
dshow 就是看不到）；`soundcard` 的 loopback 两个端点、四组采样率**恒返回 0**；
`sounddevice`（PortAudio 原生）的 WASAPI host API 里**根本没有 loopback 设备**
—— 官方 PortAudio 不暴露，只有 pyaudiowpatch 那个 fork 打了补丁。它也不需要虚拟声卡。
缺这个包就静默降级，`status` 里会说缺什么。

## [0.0.9] - 2026-11-03

> 自选一块屏幕给它看（框一下就行，不用报坐标）；接社区三条反馈：
> 抓屏失败不再变透明玻璃、对话记全、语音模型可以自定义。

### Added — 自选区域（`action:"region"`）

`region:"x,y,w,h"` 是 PR #9 加的，但**谁来量这四个数**没人管：让用户去截图软件里读像素
不现实，让模型猜更不行。现在补上交互那一半：

- `see_now({action:"region"})` 起一个全屏取框窗（`pick_region.py`，和悬浮窗共用同一个
  带 tkinter 的 python），屏幕变暗 → 拖一个框 → 松手，坐标自动落盘
- 落盘在 `~/.dsh/see-now/region.json`，之后每轮 `watch` **默认就用它** ——
  模型不用记数字，用户也不用每次再说一遍
- `region:"off"` 取消，回到整屏（顺手修了撤回不生效：原来"一边有一边没有"不触发重开，
  用户点了取消画面还在抓那一小块）
- 取框前声明 per-monitor v2 DPI 感知：Tk 的坐标是逻辑像素，150% 缩放下拿去做
  `-offset_x` 会偏（和 `window.py` 同一个坑）
- 只支持主屏：虚拟桌面起点可能是负坐标，Tk 的 `+x+y` 表达不了，gdigrab 也不接受负
  offset —— 与其给一个错的矩形，不如明确说"请在主屏里框"
- **能力边界要说清**：抓的是屏幕上正在显示的像素，被别的窗口挡住就只看到挡住它的东西；
  没接 OBS，抓不到后台 / 最小化窗口（这条写进了工具描述，模型会如实转述）

### Fixed — 悬浮窗被藏起来之后没有任何办法叫回来

`hidden` 是 `~/.dsh/watch-window.json` 里的**粘性**状态，由窗口进程每 250ms 读一次。
用户点过一次「藏起来」之后，下一次 `watch` 开出来的窗**带着 `hidden:true` 启动**：
进程活着、心跳在跳、日志一行不报，但屏幕上什么都没有。工具以前完全不碰这个文件，
也没有「显示」这条 action —— 模型只能去读配置，又没有写权限，于是答
"我这边只有读权限，发不了「显示」指令"（2026-11-03 社区反馈原话）。

- 新 action `see_now({action:"window", show:true|false})`：不传 `show` 只报状态；
  改的是窗口进程轮询的那份文件，**不用重启窗口**，一拍（250ms）生效；
- `watch` / `peek` / `start` 开出一个**新**进程时自动清掉 `hidden`（`already` 时不动 ——
  那是用户自己开着的窗，可能正故意藏着）；
- `watch` 的结果、`status` 都带上 `窗口：进程 N 活着 · 心跳 0s 前 · 藏起来的（用户看不见）`；
  藏着时 `watch` 会明说「用户看不到你的 `say`」并给出那条指令。

### Fixed — 抓屏失败时窗变成一块透明玻璃

BitBlt 会在锁屏 / UAC 安全桌面 / 远程桌面 / 某些 HDR 或全屏独占的机器上失败。
以前 `grab()` 把异常直接抛给渲染线程：每帧一条 `capture error`，一帧都画不出来，
窗口只剩文字浮在桌面上 ——「背景不知道为什么变成透明的了」（2026-11-03 社区反馈）。

- 抓不到就返回一块**纯色底板**的替身截图（同尺寸复用，不每帧分配），
  模糊 / 透镜 / 圆角 / 文字全都不受影响；
- 替身同时给 `.rgb`（CPU）和 `.bgra`（GPU）：只给 rgb 的话 `DSH_GLASS_GPU=1` 的机器
  会每帧在 GPU 路径 `AttributeError`；
- 失败日志 30 秒最多一条（每帧刷屏等于没有日志）。

### Fixed — 对话现在记全了

小窗原来只有 `say` 气泡和用户自己打的字，模型正常回的话一句都不在里面，
于是它只好跟用户解释"我们的对话不会记录在窗口"。现在每轮的**正文**也会追加进
`chat.jsonl`（不朗读 —— 只有 `say` 会念），并且：窗没开着不写、`say` 已经进过窗的跳过
（避免同一句出现两遍）、超长截到 600 字。工具描述里那句"你的正文永远不会到窗里"
也改掉了，模型不会再说反话。

### Added — 语音模型可以自定义（`voice.json` 的 `options`）

核心仍然不内置任何引擎，但以前除了"用哪个适配器"没有任何透传入口，适配器只能把模型
路径写死在自己代码里 —— 用户换一个自己训的模型就得改别人的源码（2026-11-03 社区反馈）。
现在：

```json
// ~/.dsh/voice.json
{ "adapter": "D:/my-voice/index.mjs", "options": { "model": "D:/my/models/xxx" } }
```

`options` 原样交给 `attach(api, options)`，并计入挂载指纹（改了就重挂，不用重启）。
老适配器不受影响：它们本来就只接一个参数。

### Fixed — 加载失败只写进 logger，用户那一侧完全无声

`apply()` 以前把异常吞成一行 `logger.error`（只在开发者工具里）。用户看到的现象是
"这个会话里根本没有 `see_now`" —— 模型只能靠读文件猜，还把猜出来的调用当正文吐出来。
现在同一份错误追加到 `~/.dsh/see-now/plugin-error.log`（超 64KB 自动截断），
注册成功也打一行 `已注册工具 see_now（v0.0.9）`：空日志 + 有注册行 = 插件没问题，
找宿主/沙箱；有错误行 = 看堆栈。装了两份时只记一行并**整份退出**，不留两套常驻循环
各叫一次模型。

### Changed — `install-dev.mjs --check` 报版本对账

以前只说"已安装 / 已注册"，装的是哪一版要靠自己翻文件。现在直接对：

```
源码版本  : 0.0.9
副本版本  : 0.0.3  ⚠️ 和源码不一致（跑的是旧代码）
  ⚠️ 副本里 dsh.plugin.json 写的是 0.0.2 —— 和 package.json 不一致
→ 跑 `node scripts/install-dev.mjs` 同步，然后**重启 DSH Desktop**。
  （新开一个会话不够：插件树是进程启动时组合的，已加载的代码不会换。）
```

### Tests

135 条通过（新增 `region-file` 5 条、`visibility` 5 条、`picker` 1 条；
`picker` 默认 skip —— 它会真的闪一个全屏罩子，`DSH_PICK_SELFTEST=1` 才跑）。

## [0.0.8] - 2026-11-03

> 跟上上游的悬浮窗重构：窗口从一个 1931 行的单文件拆成五层。

### Changed — 同步 `dsh-watch-together` 0.2.11 的窗口

`examples/floating-chat/` 是 `scripts/sync-window.mjs` 从上游生成的产物，这次跟着更新：

- `window.py` 1931 → 1218 行，玻璃拆成 `glass_geometry`（不可变 `Geometry`）/
  `glass_capture`（抓屏 + 运动判定，CPU/GPU 共用）/ `glass_cpu` / `glass_gpu` /
  `window_widgets`；
- GPU 路径修了三个真 bug：OpenGL context 建在主线程（每帧 `cannot create texture`）、
  录屏模式没挖掉自己（永不跳帧）、`DSH_GLASS_NATIVE=1` 是假开关。
  这台机器上实测 87.9% → 32.1% 单核；
- `capturable` 模式下桌面图标被沿上下 / 左右拉成条的问题修掉了（填充只用窗口外
  四角的中位色，不再沿边缘插值）。

细节见 `dsh-watch-together` 的 CHANGELOG 0.2.11。

### Fixed — 同步脚本会漏掉拆分后的玻璃模块

`scripts/sync-window.mjs` 原来只拷 `window.py` + `mic.py` + `window_protocol.py` +
`mic-dsh.png`。上游拆包之后，只装了 see-now 的机器会直接崩在
`ModuleNotFoundError: glass_geometry` —— 而且开发机上永远复现不了（兄弟仓库里
那几个文件一直都在）。ASSETS 补上 `glass_*.py` / `window_widgets.py`。

### Fixed — 包内窗口的守卫用「单文件大小」当代理，拆包后变成假失败

`test/packaged-window.test.mjs` 原来断言 `window.py` 大于 50000 字符。拆包后它从
78KB 掉到 43KB，这条直接红。而且它本来就没守住真正的问题（漏一个模块照样发得出去）。
改成逐文件存在性 + 单文件非空 + 总量 > 90k。

## [0.0.7] - 2026-11-03

### Fixed — 心跳抖一下就被当成"用户关窗"，会话再也回不来

社区 1 例反馈"会话自己结束了"。链路是：窗口心跳 6 秒没更新（机器睡一觉醒来、
窗口主线程被拖住几秒）→ `windowAlive()` 判否 → 常驻循环**第一拍**就
`stop('window-closed')` → 落挂断说明（"用户关掉了窗……不要再调 see_now"）+ `hangUp()`
→ 之后 `watch` 一律被硬闸拦，这个会话只能重开。

根因是**一个判据回答了两个问题**：`windowAlive()` 的语义是"这窗还能不能用"
（过期就该重开），而循环要的是"用户是不是不看了"。现在分开：

- 新增 `windowPidAlive()`：只看进程在不在，不看心跳。
- 新增纯函数 `windowVerdict()`：进程没了才算 `closed`（照旧挂断）；
  进程还在、只是心跳断了算 `stalled`，连续 `WINDOW_GONE_TICKS`（3 拍 = 6 秒）才停，
  而且**不挂断** —— 下一条 `watch` 能自己把窗重开起来。
- 停因照旧能从 `see_now({action:"status"})` 的 `循环：已停（…）` 看到，
  现在多了 `window-stalled` 这个值，正好用来区分"用户关的"和"它自己卡了"。

回归：`test/heartbeat.test.mjs`。

## [0.0.6] - 2026-11-02

> 主题：**macOS 能用**（avfoundation 移植），外加 issue #1 / #2 / #3 一起收掉。
> macOS 与声音适配器那两块来自 **布丁** 的补丁（`macos-port.patch`，13 文件 / +735−35）。

### Added — `avfoundation` 屏幕/摄像头源

- 屏幕：`-f avfoundation -framerate 12 -pixel_format nv12 -capture_cursor 0 -i "Capture screen 0:none"`。
  音频写 `none`，否则某些系统会去开麦克风、多弹一次权限。
- 摄像头 / OBS 虚拟摄像头：同样走 avfoundation，`-i "<设备名或索引>:none"`。
- 局部裁剪：avfoundation 没有 gdigrab 的 `-video_size`，改在滤镜里 `crop`（坐标按采集分辨率算）。
- `pickScreenEngine()` 按平台分派：macOS 探 avfoundation、Windows 探 ddagrab、其它平台**明确报错**，
  不再假装能用。

### Added — 像素格式探针

屏幕输入**不支持** ffmpeg 默认的 `yuv420p`，每个进程都会刷一行 "not supported" 到 stderr
（真出错时被截断的 300 字里全是它）。现在探针按 CPU 从省到费试
`nv12` → `uyvy422` → `bgr0` → 设备默认，挑第一个真能出帧的并缓存。

### Added — `binaries.js`：自己找 ffmpeg

DSH 桌面版把 ffmpeg 放在 `~/.dsh/tools/ffmpeg/bin`，**不进 PATH**。原来写死裸 `'ffmpeg'`，
在 macOS 上就是 ENOENT，而且看起来像"插件坏了"。现在按
`DSH_FFMPEG_PATH` → `FFMPEG_PATH` → `DSH_FFMPEG_DIR` → `$DSH_HOME/tools/ffmpeg/bin` → `$DSH_HOME/bin` → PATH 找。

### Added — 屏幕录制权限提示

macOS 没给「屏幕录制」权限时 ffmpeg **不报错**：exit 0、帧数正常、画面全黑。
探针算平均像素，全黑就在 `start` 的返回里带一句去系统设置的提示。

### Fixed — 每次 `stop` 都往 `lastError` 里写一条假错误

`stop()` 是 SIGKILL，子进程 `code` 是 `null`。原来的判断 `err.trim() && code !== 0`
把"我们主动杀的"也算成失败 —— 只要 stderr 有过任何一行输出（macOS 上就有），
每次收工都会盖一条 `ffmpeg exit null`。现在 `code === null` 一律按正常收尾处理。

### Fixed — 测试改成了平台无关

原来的采集参数断言全是 Windows 引擎行为，在 Mac 上跑会走 avfoundation 分支。
现在显式传 `platform`，并补了 macOS 屏幕/摄像头/裁剪三条和"其它平台明确报错"一条。
#### Added — 声音适配器（macOS / `say`）

`examples/voice-say-mac.mjs`：把「该念了」翻译成一次 `say`，音色语速读 `~/.dsh/tts.json`
（和 `dsh-watch-together` 共用）。核心仍然不内置引擎，只认 `~/.dsh/voice.json` 里的
`adapter` 路径。

三条实现上的决定：**不排队**（正在念时新句子直接 `skipped` —— 等它念完，画面早就过去了）、
**`spoken` 在进程起来那一刻发**（展示层"字跟着声音走"）、**detach 要杀进程**
（关窗时正在念的那句必须立刻停）。

#### Added — `ensureConfiguredVoice()`：每次调用前检查一次

原来只在插件启动时读一次 `~/.dsh/voice.json`，于是「配置文件是插件启动之后才写的」这种情况
必须重启整个 DSH。现在工具入口每次都过一遍：

- 没配 → 什么都不做；
- 配了指纹没变 → 一次读文件的代价就返回；
- 指纹变了（换了适配器，或改了 `tts.json` 内容）→ 卸载重挂。

指纹用 `tts.json` 的**内容摘要**而不是 mtime：mtime 只到毫秒，同一毫秒内两次等长写入会被判成
"没变"—— 写这个的单测里当场踩到，改成 sha256 前 16 位。代价是这个几十字节的文件每轮读一次。


### Fixed — 持续陪看链路（#1）

- **`peek` 不再丢弃已拼好的图**：它原来走 `flushNow()`（插话专用），会把 `sheets` 清空、
  再把"此刻那一帧"塞成一张新图 —— 后台喊"有新画面了"、模型调 peek，拿到的是当场截的一张，
  攒好的多帧摘要反而没了（复现：`queued [0,2,4]` → `[5.92]`、`pending 0`）。现在走 `take()`，
  取一张少一张；队列空就返回 `null`，不再凭空造图。
- **循环 owner 在 watch 开始前锁定**：`watch` 阻塞 15~40 秒，期间任何会话的 `session/event`
  都会改写 `lastSessionId`；循环是等它返回才建的，现取就会绑到"等待期间最后说话的那个会话"
  （复现：A 发起 watch，结束后 `loop.session === B`）。
- **`minFrames` 在正常返回路径也生效**：以前只有超时分支检查，队列先到的路会交一张 1 帧的图
  还报 `ok: true`。现在不够就丢掉接着等。顺带理清"逐帧模式 × minFrames"：逐帧一张图只有 1 帧，
  `minFrames > 1` 永远等不满，会让路并说明。

### Fixed — 悬浮窗可用性（#2）

- **关窗后能自己重开**：新增 `bin/see-window.mjs`（`npx dsh-see-window`，支持 `--status` /
  `--force` / `--close`）。原来只有模型调 `watch` 才能拉起来，点了 × 就只能重启 DSH。
- **高 DPI 下窗口不再变小**：进程声明了 per-monitor v2 DPI 感知，Tk 坐标因此全是物理像素 ——
  150% 屏上摆 760×560 观感只有 506×373。现在默认尺寸按 `GetDpiForSystem()/96` 放大，
  字号同步走 `tk scaling`。用户已有的 `geometry` 配置仍然优先，不会被强行改大。
- **spawn 失败不再"假成功"**：窗口每秒写一个心跳文件，`windowAlive()` 除了 pid 还会看它 ——
  pid 被复用、进程活着但界面卡死、或是一张全透明的空窗，都会判死，于是下次能重开。
  `--force` 现在真的会先收掉旧进程（原来会叠两个窗）。没有心跳文件的旧窗口不误杀。

### Changed — 安装方式规范化（#3）

README 的主路径改成 `dsh plugin --profile web add dsh-see-now`（DSH 自带的 profile 级 pnpm
包装器，装前预检 engines/peer、装后自动登记 `dsh.bundle`），`install-dev.mjs` 收进
"从源码装（改代码时用）"折叠块。

## [0.0.5] - 2026-11-02

`examples/floating-chat/window.py` 同步上游 `dsh-watch-together` **0.2.4**（生成产物，
`npm run sync:window` 自动更新）。0.0.4 带出去的那份窗口有两个问题，这个版本一起修掉：

### Fixed — 气泡里的字一直黑白闪

字色是按背景亮度选的（气泡透明，背后就是桌面/视频）。原来每 0.12 秒按
`p50 < 0.50` 硬切白/深两色，画面一动亮度就在阈值附近来回穿，字一秒能翻七八次。
现在改成**滞回**（白的暗到 0.38 才翻深、深的亮到 0.62 才翻白）+ **连续两次同向才切**，
同样 16 次抖动从翻 15 次降到 0 次。顶部细条同样处理。

### Changed — 玻璃合成与气泡布局（上游 PR #28）

- 小框（气泡/输入框）边缘改用 blur 1.45 的帧做 smoothstep 过渡，不再二值硬切。
- CPU 管线补齐外缘 R/B 色散与上一帧运动混合（原来只有 GPU 有）；移动帧跳过色散，
  拖动/滚动响应更快。
- 消息气泡改成按正文实测的自适应宽高，时间戳移到气泡上方不再占框内空间。
- 麦克风回到玻璃帧合成（`MIC_POS`），不再在 Canvas 上单独建图。

## [0.0.4] - 2026-11-02

> 主题两件：**协议换成 Apache-2.0**，以及**常驻循环学会自己收工**。

### License — 改成 Apache-2.0

- `PolyForm-Noncommercial-1.0.0` → **`Apache-2.0`**。个人、公司内部、闭源产品、SaaS、
  二次分发都不需要授权、不收费，保留 `LICENSE` 与 `NOTICE` 即可。
- **删掉 `CLA.md` 与 `COMMERCIAL.md`**：Apache-2.0 下不需要贡献者签 CLA，
  也没有"商业授权"这回事了。`package.json` 的 `files` 同步移除这两个文件。
- `NOTICE` 重写：标准 Apache 声明 + 保留原来那份"这个项目**不做什么**"（不上传屏幕、
  不连续录制、不内置采集驱动、不内置 TTS 引擎）。
- `README` 的「授权说明」与「协议」两节、`CONTRIBUTING.md` 第一节、PR 模板里的 CLA 勾选项
  全部同步；`examples/floating-chat/` 不再需要"单独 Apache"的例外说明 —— 整个包同一个协议。
- README 挂上**赞赏码**（`docs/images/reward-qr.png`）：纯自愿，**不解锁任何功能**，
  也不影响以后的授权方式。

### Fixed — 常驻循环不再"卡读图循环"

社区实报：装上之后会话会一轮一轮读图，用户什么都没问也不停。根因是常驻循环
**只有"采集停了"一个退出条件** —— 屏幕一直在动（放视频、刷网页）就会每 `wakeMinGapSec`
叫醒模型一次、模型看一眼图回一句、下一张再叫一次，永远不停，而且每次都是一轮模型调用。

- 新增 `shouldGoIdle()`，两条收工线互为兜底：
  - `IDLE_STOP_MS`（3 分钟）：**没开悬浮窗**且用户超过 3 分钟没说话 → 停。
    悬浮窗开着就不按这条判 —— 那是陪看场景，两小时的电影中途不说话是正常的。
  - `MAX_AUTONOMOUS_WAKES`（8 次）：连续自动唤醒都没人搭理 → 停，窗开着也算
    （防"窗开着但人走了"）。
  - 用户一说话，计数与时间戳都重置。
- 收工不是"突然哑掉"：会在窗口里留一行灰字（`（有一阵没人说话了，我先停一停；要看再说一声。）`），
  且不朗读。
- `test/idle.test.mjs` 三条用例钉住：上限到就停、没窗+久不说话就停、窗开着不按时间判。

### Changed — 悬浮窗同步到 `dsh-watch-together` 0.2.3

`examples/floating-chat/window.py` 是**生成产物**（`npm run sync:window` / `prepack` 自动同步），
这次带上游 0.2.3 的一整轮窗口修复：

- 气泡改成「时间头 + 两行正文」，88px 统一高度，超长按框高折行/截断，标点不落行首。
- 折叠不再重建整窗几何（原来会在 `rounded_mask` 抛 `y1 must be >= y0`）；折叠不跳回原位、
  折叠背景有圆角、配置存展开高度。
- 每 1.8 秒重新置顶一次，DSH 抢焦点后浮窗不再被压下去。
- 拖动/缩放越界钳位，抓屏前挡掉非正尺寸（`Region has zero or negative size` 每帧刷日志、
  背景永久花不了）。
- snapshot 模式不再被 `_tick` 重新打开 WDA；`window` 接口 hide/show 兼容只返回布尔的实现。
- 麦克风改 Canvas 矢量图标，不再往合成帧上贴第二层。

### Fixed — 版本号漂移

`dsh.plugin.json` 还写着 `0.0.2`，与 `package.json` 的 `0.0.3` 不一致。这次一起对齐到 `0.0.4`
（宿主按 `dsh.plugin.json` 认版本，漂着会让"装了新版但页面显示旧版"）。

## [0.0.3] - 2026-11-01

首个公开版本：让 AI 实时看见屏幕 —— 按画面变化量筛帧、拼成一张图推进会话。
