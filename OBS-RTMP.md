# OBS 指定场景 → See Now（本机纯视频）

1. 在测试用的 See Now 环境中调用 `see_now({action:"start",source:"rtmp"})`。默认监听 `127.0.0.1:19350`；占用时可传 `port`（1024–65535）。工具会显示完整推流地址。
2. 在 OBS 中，把 [Branch Output](https://github.com/OPENSPHERE-Inc/branch-output) 滤镜加在**要发送的场景或来源**上，不要加在整个节目输出上。选 RTMP，自定义服务器 `rtmp://127.0.0.1:19350/live`，流密钥 `see-now`；如果界面只有一个 URL 栏，填 `rtmp://127.0.0.1:19350/live/see-now`。建议用 H.264。先监听，再启用该滤镜的推流。
3. 调用 `see_now({action:"watch"})` 取带相对秒数的画面拼图；`status` 可查看连接状态。See Now 只解出第一路视频，不为该来源启动音频转写，既有虚拟摄像头 `source:"obs"` 不变。
4. `see_now({action:"stop"})` 结束接收。断流不会自动切到整屏；需要时重新显式启动 RTMP。接收期间 `watch` 沿用已建立的采集画质和取样模式，避免重建连接；换端口或来源前先 `stop`。

`/live/see-now` 是约定的推流地址，不是认证或路径过滤。FFmpeg 原生监听只绑定 IPv4 回环；同机器上的进程仍可连接该端口。不要将端口转发到网络。

## 真实 OBS 切场验收（与合成测试分开）

- 目标场景 A 放醒目的标记；节目画面切到带另一标记的 B。确认 See Now 仍只收到 A；接着修改 A，确认拼图及相对时间码反映变化。
- 停止 Branch Output，确认断流提示、无整屏回退且端口释放。记录 OBS/Branch Output 版本及 Studio Mode 是否开启。
- 目前自动化使用本机 FFmpeg 合成视频，不代表真实 OBS 切场已通过。
