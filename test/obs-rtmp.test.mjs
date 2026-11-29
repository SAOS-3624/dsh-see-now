import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../src/index.js';
import { createRunner } from '../src/runner.js';
import { captureArgs } from '../src/capture.js';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { FFMPEG } from './ffmpeg.mjs';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// node:test runs this file in its own worker. Never interact with a live profile/window.
const testHome = mkdtempSync(join(tmpdir(), 'see-now-rtmp-'));
process.env.DSH_HOME = testHome;
process.env.DSH_SEE_NO_WINDOW = '1';
test.after(() => rmSync(testHome, { recursive: true, force: true }));

async function until(check, message, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  assert.fail(message);
}

async function bind(port = 0) {
  const server = createServer().listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server;
}

const close = (server) => new Promise((resolve) => server.close(resolve));

test('synthetic RTMP yields a sheet, reports disconnect and releases its port', { skip: !FFMPEG, timeout: 25000 }, async () => {
  const reservation = await bind();
  const { port } = reservation.address();
  const { src } = srcOf({ source: 'rtmp', port });
  await close(reservation);
  const runner = createRunner({ ffmpegPath: FFMPEG, fps: 6 });
  let publisher;
  let exited;
  let stderr = '';
  try {
    await runner.start({ src, opts: { oneShot: true } });
    await until(async () => {
      try { await close(await bind(port)); return false; }
      catch (err) { if (err.code !== 'EADDRINUSE') throw err; return true; }
    }, 'FFmpeg did not bind the loopback port');
    publisher = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi',
      '-i', 'testsrc2=size=160x90:rate=12', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-tune', 'zerolatency', '-g', '12', '-t', '6', '-f', 'flv', src.url], { stdio: ['ignore', 'ignore', 'pipe'] });
    publisher.stderr.on('data', (chunk) => { stderr += chunk; });
    exited = once(publisher, 'close');
    try {
      await until(() => runner.status().pending > 0, 'No sheet from synthetic publisher', 9000);
    } catch (error) {
      throw new Error(`${error.message}: ${JSON.stringify(runner.status())}; publisher: ${stderr}`);
    }
    const other = srcOf({ source: 'rtmp', port: port === 19350 ? 19351 : 19350 }).src;
    assert.equal((await runner.start({ src: other })).blocked, 'rtmp-source-active');
    const switched = await runner.watch({ src: other, seconds: 2 });
    assert.equal(switched.reason, 'rtmp-source-active');
    const result = await runner.watch({ seconds: 2, quality: 'high', opts: { strategy: 'single' } });
    assert.equal(result.ok, true, JSON.stringify(result));
    const sheet = result.sheets[0];
    assert.ok(sheet.frames.length > 0);
    assert.ok(sheet.frames.every(({ t }, i) => Number.isFinite(t) && t >= 0 && (!i || t >= sheet.frames[i - 1].t)));
    assert.match(__test.sheetText(sheet), /1\. \d+\.\d+s ·/);
    assert.equal(runner.status().rtmpState, 'receiving');
    const [code] = await exited;
    assert.equal(code, 0, stderr);
    await until(() => runner.status().rtmpState === 'disconnected', 'Disconnect was not recorded');
    const after = await runner.watch({ region: '0,0,160,90' });
    assert.equal(after.reason, 'rtmp-disconnected');
    assert.equal(runner.status().running, false);
    const occupied = await bind(port);
    try {
      await runner.start({ src });
      await until(() => runner.status().rtmpState === 'failed', 'Occupied port was not reported as failed');
      assert.equal(runner.status().frames, 0);
    } finally { await close(occupied); }
    await runner.start({ src });
    await until(async () => {
      try { await close(await bind(port)); return false; }
      catch (err) { if (err.code !== 'EADDRINUSE') throw err; return true; }
    }, 'Explicit restart did not bind');
    runner.stop();
    await until(async () => {
      try { await close(await bind(port)); return true; }
      catch (err) { if (err.code !== 'EADDRINUSE') throw err; return false; }
    }, 'Stopping while waiting did not release the port');
  } finally {
    runner.stop();
    if (publisher) { publisher.kill(); await exited; }
  }
});

test('RTMP waiting and explicit stop are not reported as receiving video', { skip: !FFMPEG }, async () => {
  const reserve = createServer().listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const { port } = reserve.address();
  await new Promise((resolve) => reserve.close(resolve));
  const runner = createRunner({ ffmpegPath: FFMPEG });
  try {
    await runner.start({ src: srcOf({ source: 'rtmp', port }).src });
    assert.equal(runner.status().frames, 0);
    assert.equal(runner.status().rtmpState, 'waiting');
    runner.stop();
    assert.equal(runner.status().rtmpState, 'stopped');
    const result = await runner.watch({ seconds: 2 });
    assert.equal(result.reason, 'rtmp-stopped');
    assert.equal(runner.status().running, false);
  } finally { runner.stop(); }
});

test('RTMP video capture maps only the first video stream', () => {
  const args = captureArgs({ source: srcOf({ source: 'rtmp' }).src, width: 160, height: 90, fps: 6 });
  assert.equal(args[args.indexOf('-map') + 1], '0:v:0');
  assert.ok(args.includes('-an'));
});

test('RTMP does not enable the parallel audio listener', async () => {
  const runner = createRunner({ ffmpegPath: 'see-now-test-no-such-ffmpeg', listen: { enabled: false } });
  try {
    await runner.start({ src: srcOf({ source: 'rtmp' }).src });
    assert.equal(runner.status().listen.enabled, false);
    assert.equal(runner.status().listen.reason, 'rtmp-video-only');
  } finally { runner.stop(); }
});

const { srcOf } = __test;

test('RTMP explicitly listens on loopback at the default or selected port', () => {
  assert.deepEqual(srcOf({ source: 'rtmp' }).src, {
    kind: 'rtmp', listen: true, url: 'rtmp://127.0.0.1:19350/live/see-now',
  });
  assert.equal(srcOf({ source: 'rtmp', port: 24444 }).src.url, 'rtmp://127.0.0.1:24444/live/see-now');
});

test('RTMP rejects invalid endpoints without producing a capture source', () => {
  for (const port of [null, '19350', 1023, 65536, 19350.5]) {
    assert.equal(srcOf({ source: 'rtmp', port }).src, null);
  }
  assert.equal(srcOf({ source: 'rtmp', url: 'rtmp://0.0.0.0/live/test' }).src, null);
  assert.equal(srcOf({ source: 'rtmp', region: '0,0,640,480' }).src, null);
});
