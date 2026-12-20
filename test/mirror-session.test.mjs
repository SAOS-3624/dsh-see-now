/**
 * mirror-session.test.mjs — 陪看窗的"正文回显"只认**当前陪看会话**。
 *
 * 病（实测）：`session/event` 钩子对所有会话都调 `mirrorAssistantText`，
 * 只要悬浮窗开着，同一个 DSH 进程里别的会话（并发任务、子代理）的助手正文
 * 也会写进 `chat.jsonl`，陪看窗里就冒出无关任务的进度。
 *
 * 修的规矩：只有常驻循环绑定的那个会话（`loop.state().session`）的
 * `assistant/message` 才镜像进窗。窗开着但没有陪看循环时也不写。
 *
 * 不碰真窗：pid 指向一个本测试拉起的占位进程，心跳由本测试维持。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FFMPEG, ffmpegOk } from './ffmpeg.mjs';

const home = mkdtempSync(join(tmpdir(), 'dsh-see-mirror-'));
process.env.DSH_HOME = home;
delete process.env.DSH_SEE_NO_WINDOW;

const TOOLS_PATH = process.env.DSH_TOOLS_PATH
  ?? join(homedir(), '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js');
process.env.DSH_TOOLS_PATH = TOOLS_PATH;

const FIXTURE = resolve('.tmp', 'mirror-session-clip.mp4');

function makeFixture() {
  if (existsSync(FIXTURE) && statSync(FIXTURE).size > 10_000) return FIXTURE;
  mkdirSync('.tmp', { recursive: true });
  execFileSync(FFMPEG, ['-hide_banner', '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=12', '-t', '8',
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', FIXTURE], { stdio: 'inherit' });
  return FIXTURE;
}

/** 假的"活窗"：pid 指向占位进程 + 心跳由 setInterval 保持新鲜（窗进程本身不启动）。 */
async function fakeWindow() {
  const { pidPath } = await import('../src/window.js');
  const { chatDir } = await import('../src/chat.js');
  const placeholder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e9)'], {
    stdio: 'ignore', windowsHide: true,
  });
  writeFileSync(pidPath(), String(placeholder.pid));
  mkdirSync(chatDir(), { recursive: true });
  const hb = join(chatDir(), 'window-heartbeat');
  writeFileSync(hb, '');
  const beat = setInterval(() => {
    try { const now = new Date(); utimesSync(hb, now, now); } catch { /* 测试收尾时目录可能已经处理 */ }
  }, 1000);
  beat.unref?.();
  return {
    stop() {
      clearInterval(beat);
      try { placeholder.kill(); } catch { /* 已经退出 */ }
    },
  };
}

/** 假上下文：只拿注册、事件钩子和出图要用的服务（不真叫醒，也不碰真窗）。 */
function fakeCtx() {
  const registered = [];
  let onSession = null;
  const ctx = {
    tools: { register(t) { registered.push(t); return () => {}; } },
    attachments: { async saveImage() { return { attachmentId: 'mirror-test' }; } },
    logger: { info() {}, warn() {}, error() {} },
    on(name, cb) { if (name === 'session/event') onSession = cb; return () => {}; },
    sessionController: { async resolveAgent() { return { error: 'mock-no-agent' }; } },
  };
  return {
    ctx,
    registered,
    emit(sessionId, event) { onSession?.({ header: { id: sessionId } }, event); },
  };
}

const runOf = (sessionId) => ({ agent: { session: { header: { id: sessionId, delegationDepth: 0 } } } });

const assistantMessage = (text) => ({
  type: 'assistant/message',
  data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } },
});

const skip = (!ffmpegOk() && '没有 ffmpeg，跳过')
  || (!existsSync(TOOLS_PATH) && '找不到宿主的 dsh-tools，跳过（设 DSH_TOOLS_PATH 可指定）');

test('陪看窗只回显当前陪看会话的助手正文，串不进别的会话', { skip, timeout: 60_000 }, async () => {
  const { apply } = await import('../src/index.js');
  const win = await fakeWindow();
  const { ctx, registered, emit } = fakeCtx();
  const dispose = await apply(ctx);
  try {
    const r = await registered[0].execute({
      action: 'watch',
      source: 'file',
      path: makeFixture(),
      realtime: true,
      seconds: 2,
      minFrames: 1,
    }, runOf('session-A'));
    assert.ok(r && typeof r.text === 'string', 'watch 应该正常返回');

    const st = await registered[0].execute({ action: 'status' });
    assert.equal(st?.meta?.loop?.session, 'session-A', '循环应绑在发起 watch 的 session-A');

    // 先 A 后 B：如果实现误用 lastSessionId（跟着事件走），最后一条 B 会被放进来，
    // 这个顺序能把它挡在测试外。正确实现应只认循环绑定的 session-A。
    emit('session-A', assistantMessage('A 会话的助手正文'));
    emit('session-B', assistantMessage('B 会话的助手正文'));

    const chat = readFileSync(join(home, 'see-now', 'chat.jsonl'), 'utf8');
    assert.match(chat, /A 会话的助手正文/, '当前陪看会话的正文应该进窗');
    assert.doesNotMatch(
      chat, /B 会话的助手正文/,
      '别的会话的助手正文不该串进陪看窗（只有当前陪看会话才镜像）',
    );
  } finally {
    dispose();
    win.stop();
  }
});