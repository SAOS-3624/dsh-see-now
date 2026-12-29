/**
 * source-switch.test.mjs — 运行中显式换源必须真的重开采集。
 *
 * 回归：watch 里重启判据只看清晰度 / opts / region，没比源本身。
 * 于是看文件 A 时再调 watch(source:"file", path:B)，管线不重开，
 * 拿回来的还是 A 的画面 —— 用户以为换视频了，其实一直在看上一个。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { FFMPEG, ffmpegOk } from './ffmpeg.mjs';

process.env.DSH_SEE_NO_WINDOW = '1';
const home = mkdtempSync(join(tmpdir(), 'dsh-see-srcswitch-'));
process.env.DSH_HOME = home;

const A = resolve('.tmp', 'src-switch-a.mp4');
const B = join(home, 'src-switch-b.mp4');

function makeFixture() {
  if (!existsSync(A) || statSync(A).size <= 10_000) {
    mkdirSync('.tmp', { recursive: true });
    execFileSync(FFMPEG, ['-hide_banner', '-v', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12', '-t', '4',
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', A], { stdio: 'inherit' });
  }
  copyFileSync(A, B);
}

test('watch 换 file path 会重开采集并指向新文件', { skip: !ffmpegOk(), timeout: 30000 }, async () => {
  makeFixture();
  const { createRunner } = await import('../src/runner.js');
  const runner = createRunner({ ffmpegPath: FFMPEG });
  const opts = { maxFrames: 1, strategy: 'single' };
  try {
    await runner.start({ src: { kind: 'file', path: A, realtime: true }, opts });
    assert.equal(runner.status().source?.path, A);

    const r = await runner.watch({
      src: { kind: 'file', path: B, realtime: true },
      opts,
      seconds: 8,
      minFrames: 1,
    });
    assert.equal(
      runner.status().source?.path, B,
      `显式换文件后采集仍指向旧源（watch=${r.ok ? 'ok' : r.reason}）`,
    );
    assert.equal(r.ok, true, `换源后应该能拿到新源的图：${JSON.stringify(r)}`);
  } finally {
    runner.stop();
  }
});
