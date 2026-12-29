/**
 * window-action-lag.test.mjs — `see_now({action:"window", show:true})` 的"窗口还没跟上"判断。
 *
 * 回归：lagging 写成了 `r.hidden !== (wants === true)` —— 方向反了。
 * 刚把配置改成可见、心跳还停在 visible:false 的那一拍，本该提示"这一行还是上一秒的状态"，
 * 却输出了"用户现在看不到任何东西"；反过来窗口已经可见时又一直说状态滞后。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'dsh-see-winlag-'));
process.env.DSH_HOME = home;
delete process.env.DSH_SEE_NO_WINDOW;

const { apply } = await import('../src/index.js');
const { pidPath, windowConfigPath } = await import('../src/window.js');
const { chatDir } = await import('../src/chat.js');

function fakeCtx() {
  const registered = [];
  return {
    registered,
    ctx: {
      tools: { register(t) { registered.push(t); return () => {}; } },
      attachments: { async saveImage() { return { attachmentId: 'unused' }; } },
      logger: { info() {}, warn() {}, error() {} },
      on() { return () => {}; },
    },
  };
}

test('show:true 后心跳仍报 hidden 时，判定为滞后而不是继续喊"用户看不到"', { timeout: 20000 }, async () => {
  writeFileSync(pidPath(), String(process.pid), 'utf8');
  mkdirSync(chatDir(), { recursive: true });
  // 窗口自报还停在"藏着"（上一秒的心跳）；配置里也先写着 hidden:true
  writeFileSync(join(chatDir(), 'window-heartbeat'), JSON.stringify({ visible: false, hidden: true, state: 'withdrawn' }), 'utf8');
  writeFileSync(windowConfigPath(), JSON.stringify({ hidden: true }), 'utf8');

  const { ctx, registered } = fakeCtx();
  const dispose = await apply(ctx);
  try {
    const r = await registered[0].execute({ action: 'window', show: true });
    assert.match(r.text, /已让悬浮窗显示出来/);
    assert.match(r.text, /上一秒的状态/, `应说明心跳还没跟上：${r.text}`);
    assert.doesNotMatch(r.text, /用户现在看不到任何东西/, `刚 show 成功不该又说看不到：${r.text}`);
  } finally {
    dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
