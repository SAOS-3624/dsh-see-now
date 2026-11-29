import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../src/index.js';
import { createRunner } from '../src/runner.js';
import { captureArgs } from '../src/capture.js';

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
