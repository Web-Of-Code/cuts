// Proves the promise the app makes: exported frames are byte-identical to the
// source. Fixtures imitate DJI output: B-frames, 1s GOPs, H.264 and 10-bit HEVC,
// with audio (Action 2, Pocket 2) and without (Mini 3), plus split recordings.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const engine = require('../src/main/engine');

const dir = path.join(__dirname, '.fixtures');
const out = path.join(dir, 'out');
const fixture = (name) => path.join(dir, name);
const ffmpeg = (...args) => execFileSync(engine.FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 1 << 28 });

// Per-packet hashes of the video stream without decoding anything. Column 6
// is the packet hash; later columns, when present, describe side data.
function hashes(file, stream = 'v:0') {
  return ffmpeg('-i', file, '-map', `0:${stream}`, '-c', 'copy', '-f', 'framemd5', '-').toString()
    .split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',')[5].trim());
}

// Frames a player actually shows, which can be fewer than the packets when a
// clip starts on a keyframe that depends on earlier frames.
function decodedFrames(file) {
  return Number(execFileSync(engine.FFPROBE, ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', file]).toString().trim());
}

// x265 uses open GOPs by default. openGop: false gives closed GOPs, as most
// camera encoders write.
function make(name, { codec, seconds, audio, seed = 0, openGop = false }) {
  if (fs.existsSync(fixture(name))) return;
  const x265 = `keyint=30:min-keyint=30:bframes=3:open-gop=${openGop ? 1 : 0}:log-level=error`;
  const v = codec === 'hevc'
    ? ['-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-tag:v', 'hvc1', '-x265-params', x265]
    : ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30', '-bf', '3'];
  const a = audio ? ['-f', 'lavfi', '-i', `sine=frequency=${440 + seed}:duration=${seconds}`, '-c:a', 'aac', '-shortest'] : [];
  ffmpeg('-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=30:duration=${seconds}`, ...a, ...v, '-preset', 'veryfast', fixture(name));
}

before(() => {
  fs.mkdirSync(dir, { recursive: true });
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out);
  make('h264_audio.mp4', { codec: 'h264', seconds: 12, audio: true });
  make('hevc_closed.mp4', { codec: 'hevc', seconds: 12, audio: false });
  make('hevc_open.mp4', { codec: 'hevc', seconds: 12, audio: false, openGop: true });
  make('chunk_a.mp4', { codec: 'h264', seconds: 6, audio: true });
  make('chunk_b.mp4', { codec: 'h264', seconds: 6, audio: true, seed: 110 });
});

async function load(name) {
  const info = await engine.probe(fixture(name));
  return { info, kf: await engine.keyframes(info) };
}

for (const name of ['h264_audio.mp4', 'hevc_closed.mp4']) {
  test(`${name}: slices reassemble to exactly the source packets`, async () => {
    const { info, kf } = await load(name);
    assert.equal(kf.length, 12);
    const cuts = [0, kf[3].time, kf[7].time, info.duration];
    const clips = cuts.slice(0, -1).map((start, i) => ({ info, start, end: cuts[i + 1] }));
    const sub = path.join(out, name);
    fs.mkdirSync(sub);
    const files = await engine.exportClips({ clips, mode: 'separate', outDir: sub });
    assert.equal(files.length, 3);
    const source = hashes(info.path);
    const pieces = files.flatMap((f) => hashes(f));
    assert.equal(pieces.length, source.length, 'no frames lost or duplicated at the slice points');
    assert.deepEqual(pieces, source);
    for (const f of files) assert.equal(decodedFrames(f), hashes(f).length, `${path.basename(f)} plays every frame`);
    assert.equal(fs.readdirSync(sub).filter((f) => f.includes('cuts-tmp')).length, 0);
    for (const f of files) {
      const clip = await engine.probe(f);
      assert.equal(clip.videoCodec, info.videoCodec);
      assert.equal(clip.pixFmt, info.pixFmt);
      assert.equal(clip.videoTag, info.videoTag);
      assert.equal(clip.audio.length, info.audio.length);
    }
  });
}

test('open-GOP keyframes are detected and kept out of the slice points', async () => {
  const closed = await load('hevc_closed.mp4');
  assert.ok(closed.kf.every((p) => p.clean));
  assert.deepEqual(engine.cutPoints(closed.kf), { points: closed.kf, openGop: false, lossyCuts: false });

  const open = await load('hevc_open.mp4');
  assert.equal(open.kf.length, 12);
  assert.ok(open.kf[0].clean);
  assert.ok(open.kf.slice(1).every((p) => !p.clean));
  const cuts = engine.cutPoints(open.kf);
  assert.equal(cuts.openGop, true);
  assert.equal(cuts.lossyCuts, true, 'no clean keyframe past the start, so every keyframe stays usable');

  // A mix of clean and open keyframes offers only the clean ones.
  const mixed = engine.cutPoints([open.kf[0], { ...open.kf[3], clean: true }, open.kf[6]]);
  assert.deepEqual(mixed.points.map((p) => p.time), [open.kf[0].time, open.kf[3].time]);
  assert.equal(mixed.lossyCuts, false);

  // Why it matters: a clip starting on an open keyframe plays a frame short.
  const sub = path.join(out, 'open');
  fs.mkdirSync(sub);
  const [file] = await engine.exportClips({ clips: [{ info: open.info, start: open.kf[3].time, end: open.kf[6].time }], mode: 'separate', outDir: sub });
  assert.ok(decodedFrames(file) < hashes(file).length);
});

test('removing a middle section and joining keeps only the kept packets', async () => {
  const { info, kf } = await load('h264_audio.mp4');
  const clips = [{ info, start: 0, end: kf[2].time }, { info, start: kf[8].time, end: info.duration }];
  const sub = path.join(out, 'join');
  fs.mkdirSync(sub);
  const [file] = await engine.exportClips({ clips, mode: 'join', outDir: sub });
  const source = hashes(info.path);
  assert.deepEqual(hashes(file), [...source.slice(0, 60), ...source.slice(240)]);
  assert.deepEqual(fs.readdirSync(sub), [path.basename(file)]);
  const result = await engine.probe(file);
  assert.ok(Math.abs(result.duration - 6) < 0.15, `duration was ${result.duration}`);
});

test('split recordings join into one file', async () => {
  const a = await load('chunk_a.mp4');
  const b = await load('chunk_b.mp4');
  const clips = [a, b].map(({ info }) => ({ info, start: 0, end: info.duration }));
  const sub = path.join(out, 'chunks');
  fs.mkdirSync(sub);
  const [file] = await engine.exportClips({ clips, mode: 'join', outDir: sub });
  assert.deepEqual(hashes(file), [...hashes(a.info.path), ...hashes(b.info.path)]);
});

// A flash and a beep happen together in the source. Decoding each clip shows
// whether they still line up, which is what a viewer actually experiences.
function syncOffsets(file) {
  const { stderr } = spawnSync(engine.FFMPEG, ['-hide_banner', '-nostats', '-i', file,
    '-af', 'silencedetect=noise=-30dB:d=0.03', '-vf', 'blackdetect=d=0.03:pix_th=0.2', '-f', 'null', '-'], { encoding: 'utf8' });
  const beeps = [...stderr.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  const flashes = [...stderr.matchAll(/black_end:([\d.]+)/g)].map((m) => Number(m[1]));
  return flashes.slice(0, -1).map((f) => Math.min(...beeps.map((b) => Math.abs(b - f))));
}

test('audio stays in sync with the picture in clips and joins', async () => {
  if (!fs.existsSync(fixture('sync.mp4'))) {
    ffmpeg('-f', 'lavfi', '-i', "color=black:s=320x180:r=30:d=12,format=yuv420p,geq=lum='if(lt(mod(T-0.5,1.5),0.1),235,16)':cb=128:cr=128",
      '-f', 'lavfi', '-i', "aevalsrc='if(lt(mod(t-0.5,1.5),0.1),sin(2*PI*1000*t),0)':s=48000:d=12",
      '-c:v', 'libx264', '-g', '30', '-keyint_min', '30', '-bf', '3', '-preset', 'veryfast', '-c:a', 'aac', '-b:a', '192k', fixture('sync.mp4'));
  }
  const { info, kf } = await load('sync.mp4');
  const sub = path.join(out, 'sync');
  fs.mkdirSync(sub);
  const clips = [{ info, start: 0, end: kf[4].time }, { info, start: kf[4].time, end: kf[9].time }, { info, start: kf[9].time, end: info.duration }];
  const files = await engine.exportClips({ clips, mode: 'separate', outDir: sub });
  const [joined] = await engine.exportClips({ clips: [clips[0], clips[2]], mode: 'join', outDir: sub });
  for (const file of [...files, joined]) {
    const offsets = syncOffsets(file);
    assert.ok(offsets.length > 0, `no flashes found in ${path.basename(file)}`);
    assert.ok(Math.max(...offsets) <= 0.01, `${path.basename(file)} is out of sync: ${offsets}`);
  }
});

test('camera data tracks do not block an export', async () => {
  if (!fs.existsSync(fixture('with_data.mov'))) {
    ffmpeg('-i', fixture('h264_audio.mp4'), '-map', '0', '-c', 'copy', '-timecode', '01:00:00:00', fixture('with_data.mov'));
  }
  const { info, kf } = await load('with_data.mov');
  assert.equal(info.droppedStreams, 1);
  const sub = path.join(out, 'data');
  fs.mkdirSync(sub);
  const [file] = await engine.exportClips({ clips: [{ info, start: kf[2].time, end: kf[5].time }], mode: 'separate', outDir: sub });
  assert.equal(path.extname(file), '.mov');
  assert.deepEqual(hashes(file), hashes(info.path).slice(60, 150));
});

test('incompatible files are refused with a reason', async () => {
  const a = await load('h264_audio.mp4');
  const b = await load('hevc_closed.mp4');
  assert.match(engine.joinProblem([a.info, b.info]), /Video codec differs/);
  assert.equal(engine.joinProblem([a.info, a.info]), null);
});

test('existing files are never overwritten', async () => {
  const { info } = await load('chunk_a.mp4');
  const sub = path.join(out, 'keep');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'chunk_a_cut01.mp4'), 'precious');
  const [file] = await engine.exportClips({ clips: [{ info, start: 0, end: info.duration }], mode: 'separate', outDir: sub });
  assert.equal(path.basename(file), 'chunk_a_cut01 (2).mp4');
  assert.equal(fs.readFileSync(path.join(sub, 'chunk_a_cut01.mp4'), 'utf8'), 'precious');
});

test('cancelling leaves nothing behind', async () => {
  const { info } = await load('h264_audio.mp4');
  const sub = path.join(out, 'cancel');
  fs.mkdirSync(sub);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    engine.exportClips({ clips: [{ info, start: 0, end: info.duration }], mode: 'separate', outDir: sub }, { signal: controller.signal }),
    engine.Cancelled,
  );
  assert.deepEqual(fs.readdirSync(sub), []);
});

// ---- Phase A2: frame index, one-pass join, thumbnails, cache ----

// Variants of the same footage that change how the container stores timing.
function makeVariants() {
  const src = fixture('h264_audio.mp4');
  const variants = {
    'no_editlist.mp4': ['-use_editlist', '0'],
    'faststart.mp4': ['-movflags', '+faststart'],
    'offset.mp4': ['-output_ts_offset', '5'],
    'fragmented.mp4': ['-movflags', '+frag_keyframe+empty_moov'],
    'remux.mkv': [],
  };
  for (const [name, flags] of Object.entries(variants)) {
    if (!fs.existsSync(fixture(name))) ffmpeg('-i', src, '-map', '0', '-c', 'copy', ...flags, fixture(name));
  }
}

test('the frame index matches a full ffprobe scan', async () => {
  makeVariants();
  for (const name of ['h264_audio.mp4', 'hevc_closed.mp4', 'hevc_open.mp4', 'sync.mp4', 'with_data.mov',
    'no_editlist.mp4', 'faststart.mp4', 'offset.mp4']) {
    const info = await engine.probe(fixture(name));
    const scanned = await engine.scanKeyframes(info);
    const indexed = await engine.keyframesFromContainer(info);
    assert.ok(indexed, `${name} was read from its index`);
    assert.equal(indexed.length, scanned.length, name);
    indexed.forEach((p, i) => {
      assert.ok(Math.abs(p.time - scanned[i].time) < 1e-5, `${name} time ${i}`);
      assert.ok(Math.abs(p.dts - scanned[i].dts) < 1e-5, `${name} dts ${i}`);
      assert.equal(p.clean, scanned[i].clean, `${name} clean ${i}`);
    });
  }
});

test('files without a usable index fall back to the full scan', async () => {
  makeVariants();
  for (const name of ['fragmented.mp4', 'remux.mkv']) {
    const info = await engine.probe(fixture(name));
    assert.equal(await engine.keyframesFromContainer(info), null, name);
    const points = await engine.keyframes(info);
    assert.equal(points.length, 12, name);
  }
});

test('joining reads each clip once and matches the two-pass join', async () => {
  const { info, kf } = await load('h264_audio.mp4');
  const clips = [{ info, start: 0, end: kf[2].time }, { info, start: kf[5].time, end: kf[8].time }, { info, start: kf[10].time, end: info.duration }];
  const one = path.join(out, 'onepass');
  const two = path.join(out, 'twopass');
  fs.mkdirSync(one);
  fs.mkdirSync(two);
  const stages = new Set();
  const [a] = await engine.exportClips({ clips, mode: 'join', outDir: one }, { onProgress: (p) => stages.add(p.stage) });
  const [b] = await engine.exportClips({ clips, mode: 'join', outDir: two, twoPass: true });
  assert.deepEqual([...stages], ['join'], 'no temporary parts were cut');
  assert.deepEqual(hashes(a), hashes(b));
  assert.deepEqual(hashes(a, 'a:0'), hashes(b, 'a:0'));
  assert.deepEqual(fs.readdirSync(one), [path.basename(a)]);
});

test('MKV files are cut and joined through the fallback path', async () => {
  makeVariants();
  const info = await engine.probe(fixture('remux.mkv'));
  const kf = await engine.keyframes(info);
  const sub = path.join(out, 'mkv');
  fs.mkdirSync(sub);
  const [file] = await engine.exportClips({ clips: [{ info, start: 0, end: kf[2].time }, { info, start: kf[8].time, end: info.duration }], mode: 'join', outDir: sub });
  const source = hashes(info.path);
  assert.deepEqual(hashes(file), [...source.slice(0, 60), ...source.slice(240)]);
});

test('thumbnails come from the keyframes, a quick spread first', async () => {
  const { info, kf } = await load('hevc_closed.mp4');
  info.keyPoints = kf;
  const got = [];
  await engine.thumbnails(info, { quick: 4, onThumb: (thumb) => got.push(thumb) });
  assert.equal(got.length, kf.length);
  assert.deepEqual(got.slice(0, 4).map((g) => g.time), [kf[0].time, kf[3].time, kf[6].time, kf[9].time]);
  assert.deepEqual(got.map((g) => g.time).sort((x, y) => x - y), kf.map((p) => p.time));
  assert.ok(got.every((g) => g.url.startsWith('data:image/jpeg;base64,/9j/')));
});

test('the cache returns stored fields and forgets a changed file', () => {
  const { Cache } = require('../src/main/cache');
  const dir = path.join(out, 'cache');
  const file = path.join(out, 'cache-source.bin');
  fs.writeFileSync(file, 'one');
  const cache = new Cache(dir);
  assert.equal(cache.get(file), null);
  cache.put(file, { keyPoints: [1, 2] });
  cache.put(file, { thumbs: ['a'] });
  assert.deepEqual(cache.get(file), { keyPoints: [1, 2], thumbs: ['a'] });
  fs.writeFileSync(file, 'changed');
  assert.equal(cache.get(file), null);
});

// Containers that seek by decode time (MKV, TS) used to land one keyframe
// early, adding a whole GOP to the start of every clip after the first.
for (const name of ['remux.mkv', 'remux.ts']) {
  test(`${name}: slices reassemble to exactly the source packets`, async () => {
    makeVariants();
    if (!fs.existsSync(fixture('remux.ts'))) ffmpeg('-i', fixture('h264_audio.mp4'), '-map', '0', '-c', 'copy', fixture('remux.ts'));
    const info = await engine.probe(fixture(name));
    const kf = await engine.keyframes(info);
    const cuts = [0, kf[3].time, kf[7].time, info.duration];
    const sub = path.join(out, `slices-${name}`);
    fs.mkdirSync(sub);
    const files = await engine.exportClips({ clips: cuts.slice(0, -1).map((start, i) => ({ info, start, end: cuts[i + 1] })), mode: 'separate', outDir: sub });
    assert.deepEqual(files.flatMap((f) => hashes(f)), hashes(info.path));
  });
}

for (const ext of ['mkv', 'ts']) test(`${ext.toUpperCase()} clips keep audio in sync`, async () => {
  const name = `sync.${ext}`;
  if (!fs.existsSync(fixture(name))) ffmpeg('-i', fixture('sync.mp4'), '-map', '0', '-c', 'copy', fixture(name));
  const info = await engine.probe(fixture(name));
  const kf = await engine.keyframes(info);
  const sub = path.join(out, `sync-${ext}`);
  fs.mkdirSync(sub);
  const files = await engine.exportClips({ clips: [{ info, start: kf[4].time, end: kf[9].time }, { info, start: kf[9].time, end: info.duration }], mode: 'separate', outDir: sub });
  for (const file of files) {
    const offsets = syncOffsets(file);
    assert.ok(offsets.length > 0 && Math.max(...offsets) <= 0.01, `${path.basename(file)} is out of sync: ${offsets}`);
  }
});

// ---- Phase A3: lossless export options, verification, autosave ----

const probeJson = (file, entries) => JSON.parse(execFileSync(engine.FFPROBE, ['-v', 'error', '-show_entries', entries, '-of', 'json', file]).toString());
const rotationOf = (file) => probeJson(file, 'stream_side_data=rotation').streams?.find((s) => s.side_data_list)?.side_data_list[0].rotation ?? 0;
const subdir = (name) => {
  const sub = path.join(out, name);
  fs.mkdirSync(sub, { recursive: true });
  return sub;
};

test('mute drops every audio track and leaves the video packets alone', async () => {
  const { info, kf } = await load('h264_audio.mp4');
  const sub = subdir('mute');
  const [clip] = await engine.exportClips({ clips: [{ info, start: kf[2].time, end: kf[6].time }], mode: 'separate', outDir: sub, mute: true });
  const [joined] = await engine.exportClips({ clips: [{ info, start: 0, end: kf[2].time }, { info, start: kf[8].time, end: info.duration }], mode: 'join', outDir: sub, mute: true });
  const source = hashes(info.path);
  for (const file of [clip, joined]) assert.equal((await engine.probe(file)).audio.length, 0, path.basename(file));
  assert.deepEqual(hashes(clip), source.slice(60, 180));
  assert.deepEqual(hashes(joined), [...source.slice(0, 60), ...source.slice(240)]);
  // Audio no longer has to match once it is dropped; video still does.
  const silent = await load('hevc_closed.mp4');
  const tagged = { ...silent.info, path: fixture('x.mp4'), name: 'x.mp4' };
  const withAudio = { ...tagged, audio: [{ codec: 'aac', sampleRate: '48000', channels: 2 }] };
  assert.match(engine.joinProblem([tagged, withAudio]), /Audio differs/);
  assert.equal(engine.joinProblem([tagged, withAudio], { mute: true }), null);
  assert.match(engine.joinProblem([info, silent.info], { mute: true }), /Video codec differs/);
});

test('rotation sets the display flag players read, picture untouched', async () => {
  const { info, kf } = await load('h264_audio.mp4');
  const sub = subdir('rotate');
  for (const rotation of [90, 180, 270]) {
    const [file] = await engine.exportClips({ clips: [{ info, start: 0, end: kf[3].time }], mode: 'separate', outDir: sub, rotation });
    // ffprobe reports counter-clockwise degrees: 90 clockwise shows as -90.
    assert.equal((360 - rotationOf(file)) % 360, rotation, `${rotation}`);
    assert.deepEqual(hashes(file), hashes(info.path).slice(0, 90));
  }
  const [joined] = await engine.exportClips({ clips: [{ info, start: 0, end: kf[2].time }, { info, start: kf[8].time, end: info.duration }], mode: 'join', outDir: sub, rotation: 90 });
  assert.equal(rotationOf(joined), -90);
  assert.deepEqual(hashes(joined), [...hashes(info.path).slice(0, 60), ...hashes(info.path).slice(240)]);
  // Setting 0 makes a rotated file upright again.
  const rotated = await engine.probe(joined);
  await engine.keyframes(rotated);
  const [upright] = await engine.exportClips({ clips: [{ info: rotated, start: 0, end: rotated.duration }], mode: 'separate', outDir: sub, rotation: 0 });
  assert.equal(rotationOf(upright), 0);
  await assert.rejects(engine.exportClips({ clips: [{ info, start: 0, end: kf[3].time }], mode: 'separate', outDir: sub, rotation: 90, container: 'mkv' }), /MP4 and MOV/);
});

test('joins get a chapter at each source file or each clip', async () => {
  const a = await load('chunk_a.mp4');
  const b = await load('chunk_b.mp4');
  const sub = subdir('chapters');
  const clips = [
    { info: a.info, start: 0, end: a.kf[2].time },
    { info: a.info, start: a.kf[3].time, end: a.info.duration },
    { info: b.info, start: 0, end: b.info.duration },
  ];
  const chaptersOf = (file) => probeJson(file, 'chapter=start_time,end_time:chapter_tags=title').chapters
    .map((c) => ({ start: Number(c.start_time), end: Number(c.end_time), title: c.tags?.title }));
  const [byFile] = await engine.exportClips({ clips, mode: 'join', outDir: sub, chapters: 'files' });
  const files = chaptersOf(byFile);
  assert.deepEqual(files.map((c) => c.title), ['chunk_a.mp4', 'chunk_b.mp4']);
  assert.ok(Math.abs(files[0].start) < 1e-3 && Math.abs(files[1].start - 5) < 0.01, JSON.stringify(files));
  const [byClip] = await engine.exportClips({ clips, mode: 'join', outDir: sub, chapters: 'clips' });
  const each = chaptersOf(byClip);
  assert.deepEqual(each.map((c) => Math.round(c.start * 100) / 100), [0, 2, 5]);
  assert.deepEqual(each.map((c) => c.title), ['chunk_a.mp4, clip 1', 'chunk_a.mp4, clip 2', 'chunk_b.mp4, clip 1']);
  const expected = [...hashes(a.info.path).slice(0, 60), ...hashes(a.info.path).slice(90), ...hashes(b.info.path)];
  assert.deepEqual(hashes(byFile), expected);
  assert.equal((await engine.probe(byFile)).audio.length, 1, 'the chapter track is not mistaken for audio');
  // MKV joins carry chapters too (two-pass path).
  const [mkv] = await engine.exportClips({ clips, mode: 'join', outDir: sub, chapters: 'files', container: 'mkv' });
  assert.equal(path.extname(mkv), '.mkv');
  assert.deepEqual(chaptersOf(mkv).map((c) => c.title), ['chunk_a.mp4', 'chunk_b.mp4']);
  assert.deepEqual(hashes(mkv), expected);
});

test('MP4 and MKV remux keeps every packet, unsupported codecs are refused', async () => {
  makeVariants();
  const sub = subdir('remux');
  const mp4 = await load('h264_audio.mp4');
  const [toMkv] = await engine.exportClips({ clips: [{ info: mp4.info, start: 0, end: mp4.info.duration }], mode: 'separate', outDir: sub, container: 'mkv' });
  assert.equal(path.extname(toMkv), '.mkv');
  assert.deepEqual(hashes(toMkv), hashes(mp4.info.path));
  assert.deepEqual(hashes(toMkv, 'a:0'), hashes(mp4.info.path, 'a:0'));

  const mkv = await engine.probe(fixture('remux.mkv'));
  const mkvKf = await engine.keyframes(mkv);
  const [toMp4] = await engine.exportClips({ clips: [{ info: mkv, start: mkvKf[2].time, end: mkvKf[6].time }], mode: 'separate', outDir: sub, container: 'mp4' });
  assert.equal(path.extname(toMp4), '.mp4');
  assert.deepEqual(hashes(toMp4), hashes(mkv.path).slice(60, 180));

  if (!fs.existsSync(fixture('hevc.mkv'))) ffmpeg('-i', fixture('hevc_closed.mp4'), '-c', 'copy', fixture('hevc.mkv'));
  const hevc = await engine.probe(fixture('hevc.mkv'));
  const [hevcMp4] = await engine.exportClips({ clips: [{ info: hevc, start: 0, end: hevc.duration }], mode: 'separate', outDir: sub, container: 'mp4' });
  assert.equal((await engine.probe(hevcMp4)).videoTag, 'hvc1');
  assert.deepEqual(hashes(hevcMp4), hashes(hevc.path));

  if (!fs.existsSync(fixture('pcm.mov'))) ffmpeg('-i', fixture('h264_audio.mp4'), '-map', '0', '-c:v', 'copy', '-c:a', 'pcm_s16le', fixture('pcm.mov'));
  const pcm = await engine.probe(fixture('pcm.mov'));
  assert.throws(() => engine.outputExt(pcm, { container: 'mp4' }), /pcm_s16le isn't supported/);
  assert.equal(engine.outputExt(pcm, { container: 'mp4', mute: true }), '.mp4');
  assert.equal(engine.outputExt(pcm, { container: 'mkv' }), '.mkv');
  const ts = await engine.probe(fixture('remux.ts'));
  assert.throws(() => engine.outputExt(ts, { container: 'mp4' }), /Only MP4, MOV and MKV/);
  assert.equal(engine.outputExt(ts, { container: 'keep' }), '.ts');
});

test('split by length or size keeps every part within the limit', async () => {
  makeVariants();
  const exportParts = async (info, cuts, name) => {
    const bounds = [0, ...cuts, info.duration];
    const dir = subdir(path.join('split', name));
    return engine.exportClips({ clips: bounds.slice(0, -1).map((start, i) => ({ info, start, end: bounds[i + 1] })), mode: 'separate', outDir: dir });
  };
  const { info, kf } = await load('h264_audio.mp4');
  info.keyPoints = kf;
  const bySeconds = engine.splitPoints(info, kf, [[0, info.duration]], { seconds: 2.5 });
  assert.deepEqual(bySeconds.cuts.map((c) => Math.round(c)), [2, 4, 6, 8, 10]);
  assert.equal(bySeconds.over, 0);
  for (const file of await exportParts(info, bySeconds.cuts, 'sec')) assert.ok((await engine.probe(file)).duration <= 2.5 + 0.05);

  const limit = Math.round(info.size / 3.2);
  const bySize = engine.splitPoints(info, kf, [[0, info.duration]], { bytes: limit });
  assert.ok(bySize.cuts.length >= 3, `${bySize.cuts.length} cuts`);
  assert.equal(bySize.estimated, false);
  const parts = await exportParts(info, bySize.cuts, 'size');
  const sizes = parts.map((f) => fs.statSync(f).size);
  sizes.forEach((size, i) => assert.ok(size <= limit, `part ${i + 1} is ${size} > ${limit}`));
  // Greedy: no two neighbouring parts would have fitted together.
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i - 1] + sizes[i] > limit * 0.9);

  // Only within the given ranges, and a GOP longer than the limit is reported.
  const ranged = engine.splitPoints(info, kf, [[kf[2].time, kf[8].time]], { seconds: 2 });
  assert.deepEqual(ranged.cuts.map((c) => Math.round(c)), [4, 6]);
  assert.equal(engine.splitPoints(info, kf, [[0, info.duration]], { seconds: 0.5 }).over, 12);

  // Without a frame index, sizes come from the bitrate.
  const mkv = await engine.probe(fixture('remux.mkv'));
  const mkvKf = await engine.keyframes(mkv);
  const est = engine.splitPoints(mkv, mkvKf, [[0, mkv.duration]], { bytes: limit, seconds: 4 });
  assert.equal(est.estimated, true);
  for (const file of await exportParts(mkv, est.cuts, 'mkv')) assert.ok((await engine.probe(file)).duration <= 4.05);
});

test('the verifier passes good exports and catches a tampered file', async () => {
  makeVariants();
  const sub = subdir('verify');
  const { info, kf } = await load('h264_audio.mp4');
  const clips = [{ info, start: 0, end: kf[3].time }, { info, start: kf[5].time, end: info.duration }];
  const progress = [];
  const files = await engine.exportClips({ clips, mode: 'separate', outDir: sub });
  const good = await engine.verifyExport({ clips, mode: 'separate', files }, { onProgress: (f) => progress.push(f) });
  assert.deepEqual(good, { frames: 300, identical: 300, reencoded: 0, headersAdded: 0, ok: true });
  assert.equal(progress.at(-1), 1);
  const joinedFiles = await engine.exportClips({ clips, mode: 'join', outDir: sub, container: 'mkv' });
  assert.equal((await engine.verifyExport({ clips, mode: 'join', files: joinedFiles })).ok, true);

  for (const name of ['remux.mkv', 'remux.ts']) {
    const src = await engine.probe(fixture(name));
    const points = await engine.keyframes(src);
    const parts = [{ info: src, start: points[1].time, end: points[4].time }, { info: src, start: points[9].time, end: src.duration }];
    const outFiles = await engine.exportClips({ clips: parts, mode: 'separate', outDir: sub });
    const result = await engine.verifyExport({ clips: parts, mode: 'separate', files: outFiles });
    assert.deepEqual(result, { frames: 180, identical: 180, reencoded: 0, headersAdded: 0, ok: true }, name);
  }

  // Files with different decoder headers: the join writes headers into the
  // keyframes, and the check still proves the picture data is identical.
  if (!fs.existsSync(fixture('chunk_refs.mp4'))) {
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=6',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30', '-bf', '3', '-x264-params', 'ref=1:chroma-qp-offset=2',
      '-preset', 'veryfast', '-c:a', 'aac', '-shortest', fixture('chunk_refs.mp4'));
  }
  const c = await load('chunk_a.mp4');
  const d = await load('chunk_refs.mp4');
  assert.notEqual(c.info.decoderHeaders, d.info.decoderHeaders);
  const mixed = [c, d].map(({ info: i }) => ({ info: i, start: 0, end: i.duration }));
  const mixedFiles = await engine.exportClips({ clips: mixed, mode: 'join', outDir: sub });
  const headed = await engine.verifyExport({ clips: mixed, mode: 'join', files: mixedFiles });
  assert.equal(headed.ok, true, JSON.stringify(headed));
  assert.ok(headed.headersAdded >= 6, JSON.stringify(headed));

  // Flip one byte inside the tenth video sample of the first clip.
  const { readIndex } = require('../src/main/mp4');
  const track = readIndex(files[0]).tracks.find((tr) => tr.handler === 'vide');
  const fd = fs.openSync(files[0], 'r+');
  const at = track.offsets[9] + Math.floor(track.sizes[9] / 2);
  const byte = Buffer.alloc(1);
  fs.readSync(fd, byte, 0, 1, at);
  byte[0] ^= 0xff;
  fs.writeSync(fd, byte, 0, 1, at);
  fs.closeSync(fd);
  const bad = await engine.verifyExport({ clips, mode: 'separate', files });
  assert.equal(bad.ok, false);
  assert.equal(bad.identical, 299);
  // The wrong file for a clip fails too.
  assert.equal((await engine.verifyExport({ clips: [clips[1]], mode: 'separate', files: [files[1]] })).ok, true);
  assert.equal((await engine.verifyExport({ clips: [clips[1]], mode: 'separate', files: [files[0]] })).ok, false);
});

test('session restore skips files that changed or are missing', () => {
  const { SessionStore } = require('../src/main/session');
  const dir = subdir('session');
  const make = (name, body) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    const { size, mtimeMs } = fs.statSync(file);
    return { path: file, size, mtimeMs, cuts: [2, 4], removed: [2] };
  };
  const files = [make('a.mp4', 'aaaa'), make('b.mp4', 'bbbb'), make('c.mp4', 'cccc')];
  const store = new SessionStore(path.join(dir, 'store'));
  assert.equal(store.pending(), null);
  store.save({ files, active: files[1].path, mode: 'join', outDir: null, lang: 'fr', options: { mute: true } });
  fs.writeFileSync(files[1].path, 'changed!');
  fs.rmSync(files[2].path);
  const offer = store.pending();
  assert.deepEqual(offer.files.map((f) => path.basename(f.path)), ['a.mp4']);
  assert.deepEqual(offer.files[0].cuts, [2, 4]);
  assert.deepEqual(offer.skipped.map((s) => [path.basename(s.path), s.reason]), [['b.mp4', 'changed'], ['c.mp4', 'missing']]);
  assert.equal(offer.mode, 'join');
  assert.equal(offer.lang, 'fr');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'store')), ['session.json'], 'no temporary file left');
  store.markClean();
  assert.equal(store.pending(), null, 'a clean close is not offered again');
  store.save({ files: files.slice(0, 1) });
  assert.ok(store.pending(), 'the next edit makes it pending again');
});

// ---- A4: motion map, waveform, suggested cuts ----

// 16 s, keyframe every second, no scene-cut keyframes. Black 2-4 s, silence
// 5.5-8.5 s (a 440 Hz tone at half scale elsewhere), frozen picture 10-14 s.
function makeSuggestFixture() {
  const file = fixture('suggest.mp4');
  if (!fs.existsSync(file)) {
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=16',
      '-f', 'lavfi', '-i', "aevalsrc='if(between(t,5.5,8.5),0,0.5*sin(2*PI*440*t))':s=48000:d=16",
      '-filter_complex', "[0:v]split[a][b];[a][b]freezeframes=first=300:last=419:replace=300,drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,2,3.99)'[v]",
      '-map', '[v]', '-map', '1:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30', '-bf', '3',
      '-sc_threshold', '0', '-preset', 'veryfast', '-c:a', 'aac', '-shortest', file);
  }
  const mkv = fixture('suggest.mkv');
  if (!fs.existsSync(mkv)) ffmpeg('-i', file, '-c', 'copy', mkv);
  return { file, mkv };
}

test('motion map matches the video packet sizes, from the index and from a scan', async () => {
  const { file, mkv } = makeSuggestFixture();
  const { info } = await load('suggest.mp4');
  assert.ok(info.track, 'MP4 uses the frame index');
  const fromIndex = await engine.motionMap(info);
  const raw = execFileSync(engine.FFPROBE, ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'packet=pts_time,size,flags', '-of', 'csv=p=0', file]).toString()
    .split(/\r?\n/).filter(Boolean).map((l) => l.split(','));
  const expected = engine.motionFromPackets(raw.map((r) => Number(r[0]) - info.startTime), raw.map((r) => Number(r[1])),
    raw.map((r) => (r[2].startsWith('K') ? 1 : 0)), info.duration);
  assert.equal(fromIndex.step, 0.1);
  assert.equal(fromIndex.values.length, 160);
  assert.deepEqual(fromIndex.values, expected.values);
  // A bucket by hand: mean size of the predicted packets shown in 0.5-0.6 s.
  const bucket = raw.filter((r) => !r[2].startsWith('K') && Number(r[0]) - info.startTime >= 0.5 && Number(r[0]) - info.startTime < 0.6);
  assert.equal(fromIndex.values[5], Math.round(bucket.reduce((s, r) => s + Number(r[1]), 0) / bucket.length));
  const mkvInfo = await engine.probe(mkv);
  assert.equal(mkvInfo.track, undefined);
  const fromScan = await engine.motionMap(mkvInfo);
  // The MKV runs a little longer (its duration includes audio), so it may have one more bucket.
  assert.deepEqual(fromScan.values.slice(0, fromIndex.values.length), fromIndex.values, 'the ffprobe scan gives the same map');
  // Frozen and black stretches are the quiet ones.
  assert.deepEqual(engine.lowActivity(fromIndex, { duration: info.duration }), [[10, 14]], 'only the freeze lasts 3 s');
  const still = engine.lowActivity(fromIndex, { duration: info.duration, minLength: 1.5 });
  assert.equal(still.length, 2);
  assert.ok(Math.abs(still[0][0] - 2) < 0.15 && Math.abs(still[0][1] - 4) < 0.15, `black is still: ${still[0]}`);
  assert.ok(Math.abs(still[1][0] - 10) < 0.15 && Math.abs(still[1][1] - 14) < 0.15, `freeze is still: ${still[1]}`);
});

test('black and silence detection find the known spans, suggestions snap to cut points', async () => {
  makeSuggestFixture();
  const { info, kf } = await load('suggest.mp4');
  const found = await engine.analyze(info);
  assert.equal(found.black.length, 1);
  assert.ok(Math.abs(found.black[0][0] - 2) < 0.05 && Math.abs(found.black[0][1] - 4) < 0.05, `black ${found.black[0]}`);
  assert.equal(found.silence.length, 1);
  assert.ok(Math.abs(found.silence[0][0] - 5.5) < 0.1 && Math.abs(found.silence[0][1] - 8.5) < 0.1, `silence ${found.silence[0]}`);

  const points = engine.cutPoints(kf).points.map((p) => p.time);
  const motion = await engine.motionMap(info);
  const still = engine.lowActivity(motion, { duration: info.duration });
  const suggestions = engine.suggestCuts({ points, duration: info.duration, ...found, still });
  const allowed = new Set([...points, info.duration]);
  for (const s of suggestions) {
    assert.ok(allowed.has(s.start) && allowed.has(s.end), `${s.start}-${s.end} on cut points`);
    assert.ok(s.start >= s.found[0] - 0.02 && s.end <= s.found[1] + 0.02, 'snapped inward');
  }
  assert.deepEqual(suggestions.map((s) => [s.start, s.end, s.kinds]), [
    [2, 4, ['black']],
    [6, 8, ['silence']],
    [10, 14, ['still']],
  ]);

  // A cancelled analysis stops.
  const abort = new AbortController();
  const running = engine.analyze(info, { signal: abort.signal });
  abort.abort();
  await assert.rejects(running, engine.Cancelled);
});

test('suggestCuts merges overlaps and drops spans without a whole section', () => {
  const points = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
  const result = engine.suggestCuts({
    points,
    duration: 10,
    black: [[1.5, 2.6]], // No two cut points inside.
    silence: [[3.2, 5.4], [8.7, 10]],
    still: [[4.9, 7.1]],
  });
  assert.deepEqual(result.map((s) => [s.start, s.end, s.kinds]), [
    [4, 7, ['silence', 'still']],
    [9, 10, ['silence']],
  ]);
});

test('waveform peaks follow a known tone and silence', async () => {
  makeSuggestFixture();
  const { info } = await load('suggest.mp4');
  const chunks = [];
  const wave = await engine.waveform(info, { onChunk: (offset, peaks) => chunks.push([offset, peaks.length]) });
  assert.equal(wave.step, 0.01);
  assert.equal(wave.count, Math.ceil(info.duration / 0.01));
  // Median over half a second: AAC adds short overshoots at frame edges.
  const at = (sec) => {
    const from = Math.floor((sec - 0.25) / wave.step);
    const window = [...wave.peaks.slice(from, from + Math.round(0.5 / wave.step))].sort((a, b) => a - b);
    return window[window.length >> 1];
  };
  for (const sec of [1, 3, 4.5, 9.5, 12, 15]) assert.ok(Math.abs(at(sec) - 127) <= 12, `tone at ${sec}s: ${at(sec)}`);
  for (const sec of [6, 6.5, 7, 7.5, 8]) assert.ok(at(sec) <= 3, `silence at ${sec}s: ${at(sec)}`);
  // Chunks cover every bucket once, in order.
  let next = 0;
  for (const [offset, length] of chunks) {
    assert.equal(offset, next);
    next += length;
  }
  assert.equal(next, wave.count);
  const { info: silent } = await load('hevc_closed.mp4');
  assert.equal(await engine.waveform(silent), null, 'no audio, no waveform');
});

// ---- Smart cut (A5) ----

// Per-frame PSNR of a file against source frames [from, from + n), decoded
// from the start of each file so the frames line up exactly. Identical
// frames give Infinity.
function framePsnr(file, source, from, n) {
  const stats = path.join(out, `psnr_${Date.now()}_${Math.random().toString(36).slice(2)}.txt`);
  execFileSync(engine.FFMPEG, ['-hide_banner', '-loglevel', 'error', '-i', file, '-i', source, '-filter_complex',
    `[0:v]trim=end_frame=${n},settb=1/30,setpts=N[o];[1:v]trim=start_frame=${from}:end_frame=${from + n},settb=1/30,setpts=N[r];[o][r]psnr=stats_file=${path.basename(stats)}`,
    '-f', 'null', '-'], { cwd: out });
  return fs.readFileSync(stats, 'utf8').trim().split(/\r?\n/).map((l) => {
    const v = /psnr_avg:(\S+)/.exec(l)[1];
    return v === 'inf' ? Infinity : Number(v);
  });
}

async function smartExport(clips, mode, sub, extra = {}) {
  const dirOut = path.join(out, sub);
  fs.mkdirSync(dirOut, { recursive: true });
  const files = await engine.exportClips({ clips, mode, outDir: dirOut, smart: true, ...extra });
  return files;
}

for (const name of ['h264_audio.mp4', 'hevc_closed.mp4', 'hevc_open.mp4']) {
  test(`${name}: a smart cut starts on the exact frame and copies everything it can`, async () => {
    const { info } = await load(name);
    const f = 1 / info.fps;
    const clip = { info, start: 41 * f, end: 199 * f };
    const [file] = await smartExport([clip], 'separate', `smart_${name}`);
    assert.equal(decodedFrames(file), 158, 'every requested frame, no more');
    assert.equal(hashes(file).length, 158);
    const psnr = framePsnr(file, info.path, 41, 158);
    assert.equal(psnr.length, 158);
    assert.ok(Math.min(...psnr) > 40, `re-encoded frames stay close to the source: min ${Math.min(...psnr).toFixed(1)} dB`);
    // The first frame is frame 41, not a neighbour: it matches 41 far better.
    const [neighbour] = framePsnr(file, info.path, 40, 1);
    assert.ok(psnr[0] - neighbour > 10, `first frame is the requested one (${psnr[0].toFixed(1)} vs ${neighbour.toFixed(1)} dB)`);
    // Copied frames decode to exactly the source pictures.
    const exact = psnr.filter((v) => v === Infinity).length;
    const { plan } = clip;
    assert.ok(plan.encoded > 0 && plan.encoded < 40, `only the frames around the cuts are re-encoded (${plan.encoded})`);
    assert.equal(exact, 158 - plan.encoded, 'every copied frame decodes identically');
    // Copied packets are the source packets: all but the lead-in keyframe
    // (which gains decoder headers) appear byte for byte in the source.
    const source = new Set(hashes(info.path));
    const copiedSame = hashes(file).filter((h) => source.has(h)).length;
    assert.ok(copiedSame >= 158 - plan.encoded - 1, `copied packets equal the source (${copiedSame})`);
    const result = await engine.verifyExport({ clips: [clip], mode: 'separate', files: [file] });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.frames, 158);
    assert.equal(result.reencoded, plan.encoded, 'the verifier counts re-encoded frames apart');
    assert.equal(result.identical, 158 - plan.encoded);
    const probed = await engine.probe(file);
    for (const key of ['videoCodec', 'profile', 'pixFmt', 'width', 'height', 'level']) assert.equal(probed[key], info[key], key);
    if (info.audio.length) assert.ok(Math.abs(probed.duration - 158 * f) < 0.1, `audio and video length ${probed.duration}`);
  });
}

test('smart cut keeps the frame an open-GOP keyframe slice loses', async () => {
  const { info, kf } = await load('hevc_open.mp4');
  const f = 1 / info.fps;
  const open = kf.filter((p, i) => i > 0 && !p.clean);
  assert.ok(open.length >= 3);
  // From one open keyframe to another: lossless cutting would lose the
  // frames shown just before the end keyframe.
  const clip = { info, start: open[0].time, end: open[2].time };
  const frames = Math.round((clip.end - clip.start) * info.fps);
  const [file] = await smartExport([clip], 'separate', 'smart_open');
  assert.equal(decodedFrames(file), frames, 'no frame lost');
  const psnr = framePsnr(file, info.path, Math.round(clip.start / f), frames);
  assert.ok(Math.min(...psnr) > 40, `min ${Math.min(...psnr).toFixed(1)} dB`);
  const result = await engine.verifyExport({ clips: [clip], mode: 'separate', files: [file] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.reencoded > 0 && result.reencoded < 5, `only the leading frames are re-encoded (${result.reencoded})`);
});

for (const name of ['h264_audio.mp4', 'hevc_closed.mp4', 'hevc_open.mp4']) {
  test(`${name}: joined smart-cut clips decode cleanly, one pass and two`, async () => {
    const { info } = await load(name);
    const f = 1 / info.fps;
    const make = () => [{ info, start: 13 * f, end: 77 * f }, { info, start: 150 * f, end: 151 * f }, { info, start: 200 * f, end: 333 * f }];
    const frames = 64 + 1 + 133;
    for (const twoPass of [false, true]) {
      const clips = make();
      const [file] = await smartExport(clips, 'join', `smart_join_${name}_${twoPass}`, { twoPass });
      assert.equal(decodedFrames(file), frames, `twoPass ${twoPass}`);
      const psnr = framePsnr(file, info.path, 13, 64);
      assert.ok(Math.min(...psnr) > 40, `first clip min ${Math.min(...psnr).toFixed(1)} dB`);
      const result = await engine.verifyExport({ clips, mode: 'join', files: [file] });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.frames, frames);
      assert.equal(result.reencoded, clips.reduce((sum, c) => sum + c.plan.encoded, 0));
    }
  });
}

test('smart cut joins clips from two files and keeps audio in step', async () => {
  const a = await engine.probe(fixture('chunk_a.mp4'));
  const b = await engine.probe(fixture('chunk_b.mp4'));
  const f = 1 / a.fps;
  const clips = [{ info: a, start: 7 * f, end: a.duration }, { info: b, start: 0, end: 95 * f }];
  const frames = Math.round(a.duration * a.fps) - 7 + 95;
  const [file] = await smartExport(clips, 'join', 'smart_two_files');
  assert.equal(decodedFrames(file), frames);
  const result = await engine.verifyExport({ clips, mode: 'join', files: [file] });
  assert.equal(result.ok, true, JSON.stringify(result));
  const probed = await engine.probe(file);
  assert.ok(Math.abs(probed.duration - frames * f) < 0.1, `duration ${probed.duration}`);
});

test('smart cut is refused with a reason where it cannot work', async () => {
  const info = await engine.probe(fixture('hevc.mkv'));
  await assert.rejects(
    engine.exportClips({ clips: [{ info, start: 0.5, end: 2 }], mode: 'separate', outDir: out, smart: true }),
    /MP4/,
  );
  const mp4Info = await engine.probe(fixture('h264_audio.mp4'));
  await engine.keyframes(mp4Info);
  assert.equal(engine.smartProblem(mp4Info), null);
});
