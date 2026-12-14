// Command-line mode: argument parsing and real exports through cli.run().
// Has its own fixture, since node --test runs test files in parallel.
const { test, before } = require('node:test');
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cli = require('../src/main/cli');
const { FFMPEG } = require('../src/main/engine');

const fixture = (name) => path.join(__dirname, '.fixtures', name);
const outDir = path.join(__dirname, '.fixtures', 'cli_out');

async function runCli(args) {
  const out = [];
  const err = [];
  const code = await cli.run(args, { out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, out, err: err.join('\n') };
}

// 12 s, 30 fps, H.264 with B-frames and a keyframe every second, plus audio.
before(() => {
  fs.mkdirSync(path.dirname(fixture('cli.mp4')), { recursive: true });
  if (fs.existsSync(fixture('cli.mp4'))) return;
  execFileSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=12',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30',
    '-bf', '3', '-preset', 'veryfast', '-c:a', 'aac', '-shortest', fixture('cli.mp4')]);
});

function freshOut(name) {
  const dir = path.join(outDir, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('times, sizes and ranges parse', () => {
  assert.equal(cli.parseTime('90'), 90);
  assert.equal(cli.parseTime('90s'), 90);
  assert.equal(cli.parseTime('2m'), 120);
  assert.equal(cli.parseTime('1h'), 3600);
  assert.equal(cli.parseTime('1:30'), 90);
  assert.equal(cli.parseTime('1:02:03.5'), 3723.5);
  assert.throws(() => cli.parseTime('soon'), cli.UsageError);
  assert.equal(cli.parseSize('25MB'), 25e6);
  assert.equal(cli.parseSize('4gb'), 4e9);
  assert.equal(cli.parseSize('60s'), null);
  assert.deepEqual(cli.parseRanges('0:10-0:25, 1:00-end'), [[10, 25], [60, Infinity]]);
  assert.throws(() => cli.parseRanges('5-2'), cli.UsageError);
});

test('only CLI flags switch to command-line mode', () => {
  assert.equal(cli.isCli(['--split', '60s', 'a.mp4']), true);
  assert.equal(cli.isCli(['--cut=1-2', 'a.mp4']), true);
  assert.equal(cli.isCli(['a.mp4']), false);
  assert.equal(cli.isCli(['--window=1920,0,1371,857', '--profile=x']), false);
});

test('bad arguments exit 2 with a reason', async () => {
  for (const args of [[], ['--split', '60s'], ['--split', '0s', fixture('cli.mp4')], ['--bogus'],
    ['--cut', '1-2', fixture('cli.mp4'), fixture('cli.mp4')], ['--split', '5s', 'missing.mp4']]) {
    const { code, err } = await runCli(args);
    assert.equal(code, 2, args.join(' '));
    assert.match(err, /^cuts: /);
  }
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.out[0], /--split/);
});

test('--split makes parts within the limit, verified', async () => {
  const dir = freshOut('split');
  const { code, out, err } = await runCli(['--split', '4s', '--out', dir, fixture('cli.mp4')]);
  assert.equal(code, 0, err);
  // 12 s with a keyframe every second: 4 + 4 + 4.
  assert.equal(out.length, 3);
  for (const file of out) assert.ok(fs.existsSync(file));
  assert.match(err, /verified: 360\/360 frames identical/);
});

test('--cut snaps to keyframes, --join makes one file', async () => {
  const dir = freshOut('cut');
  const { code, out, err } = await runCli(['--cut', '1.4-3,6-end', '--join', '--out', dir, fixture('cli.mp4')]);
  assert.equal(code, 0, err);
  assert.equal(out.length, 1);
  assert.match(err, /0:00:01\.40-0:00:03\.00 -> 0:00:01\.00-0:00:03\.00/);
  // (3 - 1) + (12 - 6) seconds at 30 fps.
  assert.match(err, /verified: 240\/240 frames identical/);
});

test('--smart cuts on the exact frame', async () => {
  const dir = freshOut('smart');
  const { code, out, err } = await runCli(['--cut', '1.4-3', '--smart', '--out', dir, fixture('cli.mp4')]);
  assert.equal(code, 0, err);
  assert.equal(out.length, 1);
  assert.match(err, /verified: \d+\/48 frames identical to the source, \d+ re-encoded around cuts/);
});
