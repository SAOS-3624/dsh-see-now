# -*- coding: utf-8 -*-
"""indicator-win.py — Windows 上的「采集区域可见标识」。

设计要点（和 Linux 版 indicator.py 的区别）：

* Linux 版画的是**整屏光晕 + 顶部状态条**，然后靠 gst 的 videocrop 把框裁掉；
  这套在 Windows 上不成立 —— Windows 抓屏走 ffmpeg `ddagrab`，框画在画面里就会被采进去。

* 所以这一版**只在采集矩形外面画四条边**（`--edge` 宽），内部一个像素都不涂。
  框天然不进帧，不需要裁图，也不需要 `SetWindowDisplayAffinity` 这类要实测的 API。

* 坐标全是**物理像素**：进程启动第一件事就 `SetProcessDpiAwareness(2)`
  （per-monitor DPI aware），之后 Tk 的 geometry 就是物理像素、和 gdigrab 一致。
  **入参 region 也是物理像素**（capture.js 的契约），所以这里一次乘法都不做 ——
  多乘一个 dpi/96 会让框在 150% 屏上跑到 1.5 倍位置。

* 四条边窗口：无边框、置顶、点击穿透、不抢焦点。`--timeout` 秒后自己退出；
  父进程关掉 stdin 也会退出（管道 EOF = 宿主没了，别留一个永远置顶的框）。

协议（stdout 一行 JSON，之后保持安静）：

    {"ready": true, "dpi": 144, "scale": 1.5, "rect": {...}, "bars": [...]}

用法：
    python indicator-win.py --x 100 --y 80 --w 1200 --h 800 [--edge 26] [--timeout 3600]
"""

import ctypes
import json
import sys
import threading

BAR_COLOR = "#3B82F6"
BAR_ALPHA = 0.55


def arg(name, default=None, cast=int):
    if name in sys.argv:
        i = sys.argv.index(name)
        if i + 1 < len(sys.argv):
            return cast(sys.argv[i + 1])
    return default


def dpi_aware():
    """尽量声明 per-monitor DPI aware；老系统退回 system aware。"""
    try:
        # 2 = PROCESS_PER_MONITOR_DPI_AWARE
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
        return True
    except Exception:
        pass
    try:
        ctypes.windll.user32.SetProcessDPIAware()
        return True
    except Exception:
        return False


def system_dpi():
    try:
        return int(ctypes.windll.user32.GetDpiForSystem())
    except Exception:
        pass
    try:
        hdc = ctypes.windll.user32.GetDC(0)
        dpi = int(ctypes.windll.gdi32.GetDeviceCaps(hdc, 88))  # LOGPIXELSX
        ctypes.windll.user32.ReleaseDC(0, hdc)
        return dpi or 96
    except Exception:
        return 96


def monitor_count():
    n = ctypes.c_uint(0)
    try:
        ctypes.windll.user32.GetSystemMetrics(80)  # SM_CMONITORS
        return int(ctypes.windll.user32.GetSystemMetrics(80))
    except Exception:
        return 1


def make_click_through(win):
    """WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE。"""
    try:
        win.update_idletasks()
        hwnd = ctypes.windll.user32.GetParent(win.winfo_id()) or win.winfo_id()
        GWL_EXSTYLE = -20
        cur = ctypes.windll.user32.GetWindowLongW(hwnd, GWL_EXSTYLE)
        new = cur | 0x00080000 | 0x00000020 | 0x00000080 | 0x08000000
        ctypes.windll.user32.SetWindowLongW(hwnd, GWL_EXSTYLE, new)
    except Exception:
        pass  # 点击穿透失败只是"框挡鼠标"，不影响采集


def screen_size():
    """主屏物理尺寸（DPI aware 进程里 GetSystemMetrics 给的就是物理像素）。"""
    u = ctypes.windll.user32
    return int(u.GetSystemMetrics(0)), int(u.GetSystemMetrics(1))


def main():
    dpi_aware()

    fullscreen = "--fullscreen" in sys.argv
    edge = arg("--edge", 26)
    timeout = arg("--timeout", 3600)

    if fullscreen:
        # 全屏模式：屏幕边缘之外没有"外面"可画，所以反过来 —— 采集中间那块
        # （四边各缩进 edge），四条边落在被裁掉的边带里。**裁剪由 captureArgs 做**
        # （`crop=iw-2e:ih-2e:e:e` 排在 scale 前面），这里只负责把边画在那条带子中。
        sw, sh = screen_size()
        if sw <= edge * 2 or sh <= edge * 2:
            print(json.dumps({"ready": False, "reason": "screen-too-small"}))
            return
        x, y, w, h = edge, edge, sw - edge * 2, sh - edge * 2
    else:
        x = arg("--x", 0)
        y = arg("--y", 0)
        w = arg("--w", 0)
        h = arg("--h", 0)
        if w <= 0 or h <= 0:
            print(json.dumps({"ready": False, "reason": "empty-rect"}))
            return

    dpi = system_dpi()
    scale = dpi / 96.0

    # **region 已经是物理像素，不再乘 scale。**
    # 契约在 capture.js 里写死了（"region 必须是物理像素整数"，gdigrab 直接拿它当
    # -offset_x/-video_size），这里要是再乘一次 dpi/96，150% 缩放下框会跑到右下角
    # 1.5 倍的位置 —— 看着像"框乱飞"，其实是我多算了一层。
    # dpi/scale 只用于回报和"进程必须以物理像素坐标建窗"这件事。
    px, py, pw, ph = int(x), int(y), int(w), int(h)

    bars = [
        {"x": px - edge, "y": py - edge, "w": pw + edge * 2, "h": edge},   # 上
        {"x": px - edge, "y": py + ph, "w": pw + edge * 2, "h": edge},     # 下
        {"x": px - edge, "y": py, "w": edge, "h": ph},                     # 左
        {"x": px + pw, "y": py, "w": edge, "h": ph},                       # 右
    ]

    import tkinter as tk
    root = tk.Tk()
    root.withdraw()

    wins = []
    for b in bars:
        win = tk.Toplevel(root)
        win.overrideredirect(True)
        win.attributes("-topmost", True)
        try:
            win.attributes("-alpha", BAR_ALPHA)
        except Exception:
            pass
        win.configure(bg=BAR_COLOR)
        win.geometry("%dx%d+%d+%d" % (b["w"], b["h"], b["x"], b["y"]))
        win.update_idletasks()
        make_click_through(win)
        wins.append(win)

    info = {
        "ready": True, "dpi": dpi, "scale": scale,
        "monitors": monitor_count(),
        "rect": {"x": px, "y": py, "w": pw, "h": ph},
        "bars": bars,
    }
    if fullscreen:
        sw, sh = screen_size()
        info["fullscreen"] = True
        info["inset"] = edge
        info["screen"] = {"w": sw, "h": sh}
    print(json.dumps(info), flush=True)

    def quit_soon(*_):
        try:
            root.quit()
        except Exception:
            pass

    def watch_stdin():
        # 父进程一死，管道 EOF —— 别留一个永远置顶的框
        try:
            sys.stdin.read()
        except Exception:
            pass
        quit_soon()

    threading.Thread(target=watch_stdin, daemon=True).start()
    if timeout > 0:
        root.after(int(timeout * 1000), quit_soon)

    root.mainloop()


if __name__ == "__main__":
    main()
