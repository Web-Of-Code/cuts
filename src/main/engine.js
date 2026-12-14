// The lossless engine. Nothing here re-encodes footage on export: video and
// audio packets are copied byte for byte into new containers. The only encoding
// in this file is makeProxy and thumbnail, which never reach an exported file.
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { t } = require('../shared/i18n');
const mp4 = require('./mp4');

const unpacked = (p) => p.replace('app.asar', 'app.asar.unpacked');
const FFMPEG = unpacked(require('ffmpeg-static'));
const FFPROBE = unpacked(path.join(__dirname, '../../vendor/ffprobe.exe'));

// Seeking lands on the keyframe at or before the target. This nudge stops
// float rounding from pushing the target just before the keyframe we want.
const SEEK_NUDGE = 0.001;

class Cancelled extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'Cancelled';
  }
}

// feed, when given, writes the child's stdin: async (write) => {...}, where
// write(buffer) resolves once the pipe can take more.
// onStderr gets stderr as text, for filters that report through the log.
function run(bin, args, { onStdout, onStderr, signal, binary = false, feed } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Cancelled());
    const child = spawn(bin, args, { windowsHide: true, stdio: [feed ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    if (feed) {
      child.stdin.on('error', () => {}); // The child may exit before reading everything.
      const write = (chunk) => new Promise((done) => {
        if (child.stdin.destroyed) return done();
        if (child.stdin.write(chunk)) return done();
        const finish = () => {
          child.stdin.off('drain', finish).off('close', finish);
          done();
        };
        child.stdin.on('drain', finish).on('close', finish);
      });
      feed(write).catch(() => {}).finally(() => child.stdin.end());
    }
    const out = [];
    let err = '';
    const abort = () => child.kill();
    signal?.addEventListener('abort', abort, { once: true });
    if (!binary) child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => (onStdout ? onStdout(d) : out.push(d)));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      onStderr?.(d);
      err = (err + d).slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return reject(new Cancelled());
      if (code !== 0) return reject(new Error(err.trim() || t('err.exitCode', { bin: path.basename(bin), code })));
      resolve(binary ? Buffer.concat(out) : out.join(''));
    });
  });
}

function parseRate(rate) {
  const [n, d] = String(rate || '0/1').split('/').map(Number);
  return d ? n / d : n || 0;
}

async function probe(file) {
  const raw = await run(FFPROBE, ['-v', 'error', '-show_format', '-show_streams', '-show_data', '-of', 'json', file]);
  const { format = {}, streams = [] } = JSON.parse(raw);
  const video = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!video) throw new Error(t('err.noVideoTrack'));
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const startTime = Number(video.start_time ?? format.start_time ?? 0) || 0;
  const formatStart = Number(format.start_time) || 0;
  const duration = Number(video.duration) || Number(format.duration) || 0;
  const stat = fs.statSync(file);
  const matrix = (video.side_data_list || []).find((d) => d.side_data_type === 'Display Matrix');
  return {
    path: file,
    name: path.basename(file),
    size: stat.size,
    duration,
    startTime,
    formatStart,
    fps: parseRate(video.avg_frame_rate) || parseRate(video.r_frame_rate) || 30,
    frameRate: video.r_frame_rate,
    videoIndex: video.index,
    videoCodec: video.codec_name,
    videoTag: video.codec_tag_string,
    decoderHeaders: video.extradata || '',
    profile: video.profile,
    pixFmt: video.pix_fmt,
    width: video.width,
    height: video.height,
    bitRate: Number(format.bit_rate) || 0,
    // What a smart cut needs to encode frames the source's decoder accepts.
    level: Number(video.level) || 0,
    videoBitRate: Number(video.bit_rate) || 0,
    colorRange: video.color_range || null,
    colorSpace: video.color_space || null,
    colorTransfer: video.color_transfer || null,
    colorPrimaries: video.color_primaries || null,
    chromaLocation: video.chroma_location || null,
    fieldOrder: video.field_order || null,
    rotation: matrix ? Number(matrix.rotation) || 0 : 0,
    audio: audio.map((a) => ({ codec: a.codec_name, sampleRate: a.sample_rate, channels: a.channels })),
    droppedStreams: streams.filter((s) => s.codec_type === 'data').length,
  };
}

// Fields that must match for packets from two files to sit in one stream.
function joinFields(info) {
  return {
    videoCodec: info.videoCodec,
    profile: info.profile,
    resolution: `${info.width}x${info.height}`,
    pixelFormat: info.pixFmt,
    frameRate: info.frameRate,
    audio: info.audio.map((a) => `${a.codec} ${a.sampleRate}Hz ${a.channels}ch`).join(', ') || t('join.none'),
  };
}

// Returns the reason a set of files can't be joined, or null when they can.
// mute: the audio is dropped, so it doesn't have to match.
function joinProblem(infos, { mute = false } = {}) {
  const [first, ...rest] = infos;
  if (!first) return null;
  const base = joinFields(first);
  const baseExt = path.extname(first.path).toLowerCase();
  for (const info of rest) {
    if (path.extname(info.path).toLowerCase() !== baseExt) {
      return t('join.fileTypes', { a: first.name, b: info.name });
    }
    const fields = joinFields(info);
    for (const key of Object.keys(base)) {
      if (mute && key === 'audio') continue;
      if (base[key] !== fields[key]) {
        return t('join.differs', {
          field: t(`join.field.${key}`), a: first.name, aValue: base[key], b: info.name, bValue: fields[key],
        });
      }
    }
  }
  return null;
}

// Keyframe positions on the video's own timeline, starting from zero, along
// with their decode timestamps, which is what the end of a cut is judged on.
//
// A keyframe is clean when no frame after it in decode order is shown before
// it. In open-GOP video (common with H.265) the frames right after a keyframe
// can still depend on the previous section. A clip that starts there plays
// one or more frames short, so only clean keyframes are safe to slice on.
// The first keyframe is always clean: the source itself starts there.
async function keyframes(info, options = {}) {
  const fromIndex = await keyframesFromContainer(info, options);
  return fromIndex || scanKeyframes(info, options);
}

// MP4 and MOV keep a frame index, read in milliseconds by mp4.js. The first
// few packets are checked against ffprobe so a file the index reader gets
// wrong falls back to the full scan instead of producing bad cut points.
async function keyframesFromContainer(info, { signal } = {}) {
  if (!/\.(mp4|mov|m4v|3gp)$/i.test(info.path)) return null;
  const index = mp4.readIndex(info.path);
  const track = index?.tracks.find((tr) => tr.handler === 'vide' && tr.count > 0);
  if (!track || track.descriptions !== 1) return null;
  const points = mp4.keyframesFromIndex(track, info.startTime);
  if (!points?.length) return null;
  const raw = await run(FFPROBE, ['-v', 'error', '-select_streams', String(info.videoIndex), '-read_intervals', '%+#8',
    '-show_entries', 'packet=pts_time,dts_time', '-of', 'csv=p=0', info.path], { signal });
  const sec = (v) => (v - track.shift) / track.timescale;
  const packets = raw.split(/\r?\n/).filter(Boolean).map((l) => l.split(',').map(Number));
  if (!packets.length) return null;
  for (const [i, [pts, dts]] of packets.entries()) {
    if (i >= track.count) return null;
    if (Number.isFinite(pts) && Math.abs(pts - sec(track.pts[i])) > 2e-6) return null;
    if (Number.isFinite(dts) && Math.abs(dts - sec(track.dts[i])) > 2e-6) return null;
  }
  info.track = track;
  return points;
}

// Re-attaches the frame index to a file whose keyframes came from the cache,
// so one-pass joins and fast thumbnails still work. Only when those
// keyframes were themselves read from the index (they carry sample numbers).
function attachIndex(info, points) {
  if (points[0]?.sample === undefined || !/\.(mp4|mov|m4v|3gp)$/i.test(info.path)) return;
  const track = mp4.readIndex(info.path)?.tracks.find((tr) => tr.handler === 'vide' && tr.count > 0);
  if (track?.descriptions === 1 && points.every((p) => p.sample < track.count)) info.track = track;
}

// onPacket(time, size, key), when given, sees every video packet, so one scan
// can also feed the motion map.
async function scanKeyframes(info, { signal, onProgress, onPacket } = {}) {
  const points = [];
  let tail = '';
  let open = null;
  await run(
    FFPROBE,
    // ffprobe prints fields in its own order: pts, dts, size, flags.
    ['-v', 'error', '-select_streams', String(info.videoIndex),
      '-show_entries', 'packet=pts_time,dts_time,size,flags', '-of', 'csv=p=0', info.path],
    {
      signal,
      onStdout(chunk) {
        const lines = (tail + chunk).split(/\r?\n/);
        tail = lines.pop();
        for (const line of lines) {
          const [pts, dts, size, flags] = line.split(',');
          if (onPacket && pts !== 'N/A') onPacket(Number(pts) - info.startTime, Number(size), !!flags?.startsWith('K'));
          if (flags?.startsWith('K')) {
            const time = Number(pts) - info.startTime;
            open = { time, dts: Number(dts), pts: Number(pts), clean: true };
            points.push(open);
            if (info.duration) onProgress?.(Math.min(1, time / info.duration));
          } else if (open && points.length > 1 && Number(pts) < open.pts) {
            open.clean = false;
          }
        }
      },
    },
  );
  points.sort((a, b) => a.time - b.time);
  return points.filter((p, i) => i === 0 || p.time !== points[i - 1].time);
}

// The keyframes a slice may land on. Files with open GOPs offer only their
// clean keyframes. When a file has no clean keyframe past the start, every
// keyframe stays available so it can still be cut, and lossyCuts is true so
// the app can warn that each slice may drop a frame.
function cutPoints(points) {
  const clean = points.filter((p, i) => i === 0 || p.clean);
  const lossyCuts = clean.length <= 1 && points.length > 1;
  return { points: lossyCuts ? points : clean, openGop: clean.length < points.length, lossyCuts };
}

function muxArgs(info, ext) {
  const args = ['-c', 'copy', '-map_metadata', '0'];
  if (MP4_FAMILY.test(ext)) {
    args.push('-movflags', 'use_metadata_tags');
    // Without this, HEVC can be retagged and stop playing in some apps. HEVC
    // coming from MKV has no MP4 tag yet; hvc1 is the one Apple players need.
    if (info.videoTag === 'hvc1' || info.videoTag === 'hev1') args.push('-tag:v', info.videoTag);
    else if (info.videoCodec === 'hevc') args.push('-tag:v', 'hvc1');
  }
  return args;
}

// ---- Export options: container, rotation, mute, chapters ----
// All of them change only the container around the packets.

const MP4_FAMILY = /\.(mp4|mov|m4v|3gp)$/i;
const MKV_FAMILY = /\.(mkv|webm)$/i;
const CONTAINERS = { mp4: '.mp4', mkv: '.mkv' };
const CODECS = {
  '.mp4': {
    video: ['h264', 'hevc', 'av1', 'vp9', 'mpeg4'],
    audio: ['aac', 'mp3', 'ac3', 'eac3', 'opus', 'flac', 'alac'],
  },
  '.mkv': {
    video: ['h264', 'hevc', 'av1', 'vp9', 'vp8', 'mpeg4', 'mpeg2video', 'prores', 'mjpeg'],
    audio: ['aac', 'mp3', 'ac3', 'eac3', 'opus', 'flac', 'alac', 'vorbis', 'dts', 'truehd',
      'pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_s16be', 'pcm_s24be', 'pcm_u8'],
  },
};

// The extension a clip from this source is written with. container is
// 'keep' (or missing), 'mp4' or 'mkv'. Throws with a reason when the packets
// can't be carried into the requested container as they are.
function outputExt(info, { container = 'keep', mute = false } = {}) {
  const source = path.extname(info.path);
  const target = CONTAINERS[container];
  if (!target || target.toLowerCase() === source.toLowerCase()) return source;
  if (!MP4_FAMILY.test(source) && !MKV_FAMILY.test(source)) {
    throw new Error(t('err.containerSource', { name: info.name }));
  }
  const allowed = CODECS[target];
  const label = container.toUpperCase();
  if (!allowed.video.includes(info.videoCodec)) {
    throw new Error(t('err.containerCodec', { name: info.name, container: label, codec: info.videoCodec }));
  }
  const audio = mute ? [] : info.audio.map((a) => a.codec);
  const bad = audio.find((codec) => !allowed.audio.includes(codec));
  if (bad) throw new Error(t('err.containerCodec', { name: info.name, container: label, codec: bad }));
  return target;
}

// Players read rotation from the display matrix; the picture is untouched.
// rotation is clockwise degrees; FFmpeg's flag counts counter-clockwise.
function rotationArgs(rotation) {
  return rotation === null || rotation === undefined ? [] : ['-display_rotation', String((360 - rotation) % 360)];
}

// Chapters for a join, as an ffmetadata file: one per run of clips from the
// same source file, or one per clip. Times follow the clips in the output.
function chapterList(clips, mode) {
  const chapters = [];
  let at = 0;
  const counts = new Map();
  clips.forEach((clip, i) => {
    const length = clip.end - clip.start;
    const n = (counts.get(clip.info.path) || 0) + 1;
    counts.set(clip.info.path, n);
    const sameFile = i > 0 && clips[i - 1].info.path === clip.info.path;
    if (mode === 'clips' || !sameFile) {
      chapters.push({ start: at, end: at + length, title: mode === 'clips' ? t('chapter.clip', { name: clip.info.name, n }) : clip.info.name });
    } else {
      chapters[chapters.length - 1].end = at + length;
    }
    at += length;
  });
  return chapters;
}

function chapterFile(chapters, output) {
  const escape = (s) => s.replace(/([=;#\\\n])/g, '\\$1');
  const body = [';FFMETADATA1', ...chapters.flatMap((c) => ['[CHAPTER]', 'TIMEBASE=1/1000',
    `START=${Math.round(c.start * 1000)}`, `END=${Math.round(c.end * 1000)}`, `title=${escape(c.title)}`])].join('\n');
  const file = `${output}.chapters.txt`;
  fs.writeFileSync(file, `${body}\n`);
  return file;
}

// Extra input and mapping for chapters, given how many inputs come before.
const chapterArgs = (file) => (file ? ['-f', 'ffmetadata', '-i', file] : []);
const chapterMap = (file, index) => (file ? ['-map_chapters', String(index)] : []);

// relative: measure from the first reported time, for outputs whose
// timestamps don't start at zero.
function watchProgress(duration, onProgress, { relative = false } = {}) {
  let tail = '';
  let base = null;
  return (chunk) => {
    const lines = (tail + chunk).split(/\r?\n/);
    tail = lines.pop();
    for (const line of lines) {
      const m = /^out_time_us=(\d+)/.exec(line);
      if (!m || duration <= 0) continue;
      const time = Number(m[1]) / 1e6;
      base ??= relative ? time : 0;
      onProgress?.(Math.max(0, Math.min(1, (time - base) / duration)));
    }
  };
}

// start must be a keyframe time. end is either a later keyframe or the end of
// the file, and is never crossed, so adjacent clips share no frames.
//
// FFmpeg ends a stream copy by decode time, which runs ahead of display time
// when a video has B-frames. A limit based on display time would let the first
// frames of the next section through, so video stops just before the end
// keyframe's decode time. Audio has no such lag and needs its own limit, which
// is why the file is opened twice: once for each.
//
// MP4 and MOV seek exactly by display time. Other containers don't: MKV
// seeks land a keyframe early when the video has B-frames, and TS seeks are
// approximate. Those files use cutByTimestamp instead.
const SEEKS_EXACTLY = /\.(mp4|mov|m4v|3gp)$/i;

async function cutClip({ info, start, end }, output, { signal, onProgress, mute = false, rotation = null } = {}) {
  info.keyPoints ??= await keyframes(info, { signal });
  if (!SEEKS_EXACTLY.test(info.path)) {
    return cutByTimestamp({ info, start, end }, output, { signal, onProgress, mute, rotation });
  }
  const ext = path.extname(output);
  const atEnd = !info.duration || end >= info.duration - 1e-3;
  const seek = start + info.startTime - info.formatStart + SEEK_NUDGE;
  const input = (limit, extra = []) => [
    ...extra,
    '-ss', seek.toFixed(6),
    ...(atEnd ? [] : ['-t', limit.toFixed(6)]),
    '-i', info.path,
  ];

  let videoLimit = end - start;
  if (!atEnd) {
    const point = info.keyPoints.find((p) => Math.abs(p.time - end) < 1e-3);
    if (!point) throw new Error(t('err.notOnKeyframe', { end: end.toFixed(3) }));
    videoLimit = point.dts - info.formatStart - seek - 0.5 / info.fps;
  }

  const args = ['-hide_banner', '-nostdin', '-y', ...input(videoLimit, rotationArgs(rotation))];
  if (info.audio.length && !mute) args.push(...input(end - start), '-map', `0:${info.videoIndex}`, '-map', '1:a');
  else args.push('-map', `0:${info.videoIndex}`);
  args.push(...muxArgs(info, ext), '-avoid_negative_ts', 'make_zero', '-progress', 'pipe:1', '-nostats', output);
  await run(FFMPEG, args, { signal, onStdout: watchProgress(end - start, onProgress) });
}

// Cuts by display time, independent of where the seek lands. The seek starts
// a few seconds early, then each packet is kept only if it is shown inside
// the clip. When start and end are clean keyframes this is exact: every frame
// decoded after a clean keyframe is shown after it, and every frame before it
// is shown before it. Audio packets are kept by their midpoint. Timestamps
// stay as in the source (-copyts) so the limits can be absolute.
const PREROLL = 5;

// The part of the source read for a clip, and the display-time limits a
// video packet must fall in. Shared with the verifier so both agree.
function timestampWindow(info, start, end) {
  const atEnd = !info.duration || end >= info.duration - 1e-3;
  const startPts = start + info.startTime;
  const endPts = end + info.startTime;
  const half = 0.5 / info.fps;
  const seek = Math.max(0, start + info.startTime - info.formatStart - PREROLL);
  const window = atEnd ? [] : ['-t', (endPts - info.formatStart - seek + 2).toFixed(6)];
  return { atEnd, startPts, endPts, half, seek, window };
}

async function cutByTimestamp({ info, start, end }, output, { signal, onProgress, mute = false, rotation = null } = {}) {
  const { atEnd, startPts, endPts, half, seek, window } = timestampWindow(info, start, end);
  // Commas inside a bitstream filter option must be escaped.
  const keep = (time, from, to) => {
    const expr = [`lt(${time}\\,${from.toFixed(6)})`];
    if (!atEnd) expr.push(`gte(${time}\\,${to.toFixed(6)})`);
    return `noise=drop=${expr.join('+')}`;
  };
  const args = ['-hide_banner', '-nostdin', '-y', '-copyts', ...rotationArgs(rotation),
    '-ss', seek.toFixed(6), ...window, '-i', info.path,
    '-map', `0:${info.videoIndex}`, '-bsf:v', keep('pts*tb', startPts - half, endPts - half)];
  if (info.audio.length && !mute) args.push('-map', '0:a', '-bsf:a', keep('(pts+d/2)*tb', startPts, endPts));
  args.push(...muxArgs(info, path.extname(output)), '-avoid_negative_ts', 'make_zero',
    '-progress', 'pipe:1', '-nostats', output);
  await run(FFMPEG, args, { signal, onStdout: watchProgress(end - start, onProgress, { relative: true }) });
}

// When every source shares the same decoder headers, the single copy in the
// container covers them all and packets stay byte-identical. If they differ,
// FFmpeg must write headers into the keyframes so each section still decodes.
// That adds a few bytes per keyframe and doesn't touch the picture data.
async function concat(parts, infos, output, { signal, onProgress, duration, mute = false, rotation = null, chapters = null, smart = false } = {}) {
  const info = infos[0];
  const sameHeaders = infos.every((i) => i.decoderHeaders === info.decoderHeaders);
  const list = `${output}.txt`;
  const body = parts.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
  fs.writeFileSync(list, body);
  try {
    const args = ['-hide_banner', '-nostdin', '-y', ...rotationArgs(rotation), '-f', 'concat', '-safe', '0',
      ...(sameHeaders ? ['-auto_convert', '0'] : []), '-i', list, ...chapterArgs(chapters),
      '-map', '0:v:0', ...(mute ? [] : ['-map', '0:a?']), ...chapterMap(chapters, 1), ...muxArgs(info, path.extname(output)),
      // Smart-cut parts carry decoder headers in their keyframes.
      ...(smart && info.videoCodec === 'hevc' && MP4_FAMILY.test(output) ? ['-tag:v', 'hev1'] : []),
      '-progress', 'pipe:1', '-nostats', output];
    await run(FFMPEG, args, { signal, onStdout: watchProgress(duration, onProgress) });
  } finally {
    fs.rmSync(list, { force: true });
  }
}

// Joins clips in one pass: every clip is read straight from its source into
// the joined file, with no temporary parts, so the export writes each byte
// once. Like cutClip, video and audio need different end limits, so the clip
// list is given to FFmpeg twice: once ending each clip by video decode time,
// once by audio time. Both lists give each clip the same start and duration,
// which keeps the two streams aligned across every join.
async function joinClips(clips, output, { signal, onProgress, total, mute = false, rotation = null, chapters = null } = {}) {
  const infos = [...new Set(clips.map((c) => c.info))];
  for (const info of infos) info.keyPoints ??= await keyframes(info, { signal });
  const info = infos[0];
  const sameHeaders = infos.every((i) => i.decoderHeaders === info.decoderHeaders);
  const quote = (p) => `'${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
  const list = (limit) => clips.map((clip) => {
    const lines = [`file ${quote(clip.info.path)}`,
      `inpoint ${(clip.start + clip.info.startTime + SEEK_NUDGE).toFixed(6)}`,
      `duration ${(clip.end - clip.start).toFixed(6)}`];
    const out = limit(clip);
    if (out !== null) lines.push(`outpoint ${out.toFixed(6)}`);
    return lines.join('\n');
  }).join('\n');
  const endPoint = (clip) => {
    if (!clip.info.duration || clip.end >= clip.info.duration - 1e-3) return null;
    const point = clip.info.keyPoints.find((p) => Math.abs(p.time - clip.end) < 1e-3);
    if (!point) throw new Error(t('err.notOnKeyframe', { end: clip.end.toFixed(3) }));
    return point;
  };
  const videoList = `${output}.v.txt`;
  const audioList = `${output}.a.txt`;
  fs.writeFileSync(videoList, list((c) => {
    const p = endPoint(c);
    return p ? p.dts - 0.5 / c.info.fps : null;
  }));
  const withAudio = info.audio.length > 0 && !mute;
  if (withAudio) fs.writeFileSync(audioList, list((c) => (endPoint(c) ? c.end + c.info.startTime : null)));
  try {
    const concatInput = (file, auto) => ['-f', 'concat', '-safe', '0', ...(auto ? [] : ['-auto_convert', '0']), '-i', file];
    const args = ['-hide_banner', '-nostdin', '-y', ...rotationArgs(rotation), ...concatInput(videoList, !sameHeaders),
      ...(withAudio ? concatInput(audioList, true) : []), ...chapterArgs(chapters),
      '-map', '0:v:0', ...(withAudio ? ['-map', '1:a'] : []), ...chapterMap(chapters, withAudio ? 2 : 1),
      ...muxArgs(info, path.extname(output)),
      '-progress', 'pipe:1', '-nostats', output];
    await run(FFMPEG, args, { signal, onStdout: watchProgress(total, onProgress) });
  } finally {
    fs.rmSync(videoList, { force: true });
    fs.rmSync(audioList, { force: true });
  }
}

function freePath(dir, stem, ext) {
  let candidate = path.join(dir, `${stem}${ext}`);
  for (let n = 2; fs.existsSync(candidate); n++) candidate = path.join(dir, `${stem} (${n})${ext}`);
  return candidate;
}

// Writes to a temporary name first, so a failed or cancelled export never
// leaves a broken file that looks finished.
function tempPath(output) {
  const ext = path.extname(output);
  return `${output.slice(0, -ext.length)}.cuts-tmp-${crypto.randomBytes(3).toString('hex')}${ext}`;
}

// A one-pass join is kept only if the result holds exactly the video frames
// the clips cover in the source index, and audio of the right length. Read
// from the output's own index, so the check costs milliseconds.
function joinLooksRight(clips, output, { mute = false } = {}) {
  const index = mp4.readIndex(output);
  const video = index?.tracks.find((tr) => tr.handler === 'vide');
  if (!video) return false;
  let expected = 0;
  for (const { info, start, end, plan } of clips) {
    if (plan) {
      expected += plan.frames;
      continue;
    }
    const first = info.keyPoints.find((p) => Math.abs(p.time - start) < 1e-3);
    const last = info.keyPoints.find((p) => Math.abs(p.time - end) < 1e-3);
    if (first?.sample === undefined) return false;
    expected += (last?.sample ?? info.track.count) - first.sample;
  }
  if (video.count !== expected) return false;
  if (!clips[0].info.audio.length || mute) return !index.tracks.some((tr) => tr.handler === 'soun');
  const audio = index.tracks.find((tr) => tr.handler === 'soun');
  if (!audio?.count) return false;
  const length = (audio.dts[audio.count - 1] - audio.dts[0]) / audio.timescale;
  const total = clips.reduce((sum, c) => sum + (c.end - c.start), 0);
  return Math.abs(length - total) < 0.1 + 0.03 * clips.length;
}

// ---- Smart cut ----
// Frame-accurate clips. A stream copy can only start on a keyframe, and only
// stop where every frame decoded so far is shown before every frame still to
// come. A smart cut re-encodes just the frames between the requested cut and
// such a point, with settings that match the source, and copies everything in
// between byte for byte. The pieces are joined by FFmpeg's concat demuxer.
//
// Three details keep the joined stream valid:
// - Re-encoded pieces carry their own decoder headers in every keyframe, and
//   the first copied keyframe after one gets the source's headers written in
//   (a short "lead-in" file holding the first copied GOP), so each piece
//   decodes with its own headers.
// - Re-encoded pieces have no B-frames, and their decode times run behind
//   their display times by a delay picked from their neighbours (see
//   pieceDelays), so decode times keep rising across every join.
// - A copy that starts on an open-GOP keyframe drops the frames that depend
//   on the previous GOP (the lead-in filters them by display time); they sit
//   before the keyframe on screen, so the re-encoded head covers them.
// MP4 and MOV only (planning needs the frame index), H.264 and H.265 only.

const SMART_ENCODERS = { h264: 'libx264', hevc: 'libx265' };
const H264_PROFILES = {
  Baseline: 'baseline', 'Constrained Baseline': 'baseline', Main: 'main', High: 'high',
  'High 10': 'high10', 'High 4:2:2': 'high422', 'High 4:4:4 Predictive': 'high444',
};
const HEVC_PROFILES = {
  Main: 'main', 'Main 10': 'main10', 'Main Still Picture': 'mainstillpicture',
  yuv422p10le: 'main422-10', yuv444p: 'main444-8', yuv444p10le: 'main444-10', yuv420p12le: 'main12',
};

// Why a file can't be smart cut, or null.
function smartProblem(info) {
  if (!MP4_FAMILY.test(info.path)) return t('smart.notMp4', { name: info.name });
  if (!SMART_ENCODERS[info.videoCodec]) return t('smart.codec', { name: info.name, codec: info.videoCodec });
  if (info.fieldOrder && !['progressive', 'unknown'].includes(info.fieldOrder)) return t('smart.interlaced', { name: info.name });
  if (!info.track) return t('smart.noIndex', { name: info.name });
  return null;
}

const lowerBound = (arr, x) => {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

// Frame times in seconds on the file's timeline (as pts_time), built once.
function smartIndex(info) {
  if (info.smartIndex?.track === info.track) return info.smartIndex;
  const tr = info.track;
  const sec = (v) => (v - tr.shift) / tr.timescale;
  const pts = Float64Array.from(tr.pts, sec);
  const dts = Float64Array.from(tr.dts, sec);
  const sorted = Float64Array.from(pts).sort();
  const sync = [...tr.sync].filter((i) => i < tr.count).sort((a, b) => a - b);
  // Suffix minimum of display times: the first frame shown among those not yet decoded.
  const after = new Float64Array(tr.count + 1);
  after[tr.count] = Infinity;
  for (let i = tr.count - 1; i >= 0; i--) after[i] = Math.min(pts[i], after[i + 1]);
  let lag = 0;
  for (const i of sync) lag = Math.max(lag, pts[i] - dts[i]);
  info.smartIndex = { track: tr, count: tr.count, pts, dts, sorted, sync, after, lag };
  return info.smartIndex;
}

// The pieces of one clip: [{ type: 'encode', from, frames } | { type: 'copy',
// first, end, x, drop }], in output order. first/end are decode positions of
// the copied samples, x the display time where the copy stops, drop whether
// samples shown before the first keyframe must be filtered out.
function smartPlan(info, start, end) {
  const ix = smartIndex(info);
  const { pts, dts, sorted, sync, after, count } = ix;
  const half = 0.5 / info.fps;
  const atEnd = !info.duration || end >= info.duration - 1e-3;
  const a = lowerBound(sorted, start + info.startTime - half);
  const b = atEnd ? count : lowerBound(sorted, end + info.startTime - half);
  if (b <= a) throw new Error(t('err.smartEmpty'));
  const first = sorted[a];
  const limit = b < count ? sorted[b] : Infinity;
  const eps = 1e-6;

  // The latest stop point for a copy starting at keyframe k, or null.
  const stopFor = (k) => {
    const k0 = pts[k];
    let top = count;
    while (top > k + 1 && after[top] > limit + eps) top--;
    if (top <= k) return null;
    const maxKept = new Float64Array(top - k + 1);
    maxKept[0] = -Infinity;
    let kept = 0;
    const keptBefore = new Uint32Array(top - k + 1);
    let drop = false;
    for (let j = k; j < top; j++) {
      const keep = pts[j] >= k0 - eps;
      if (!keep) drop = true;
      if (keep) kept++;
      maxKept[j - k + 1] = keep ? Math.max(maxKept[j - k], pts[j]) : maxKept[j - k];
      keptBefore[j - k + 1] = kept;
    }
    for (let p = top; p > k; p--) {
      const x = after[p];
      if (x > limit + eps) continue;
      if (!(maxKept[p - k] < x - eps)) continue;
      // A re-encoded tail starts decoding after the last copied sample.
      if (p < count && !(x > dts[p - 1] + 1e-4)) continue;
      // Every frame shown in [k0, x) must be among the copied ones.
      const shown = (x === Infinity ? count : lowerBound(sorted, x - eps)) - lowerBound(sorted, k0 - eps);
      if (shown !== keptBefore[p - k]) continue;
      let dropHere = false;
      if (drop) for (let j = k; j < p && !dropHere; j++) if (pts[j] < k0 - eps) dropHere = true;
      return { end: p, x, drop: dropHere };
    }
    return null;
  };

  const segments = [];
  const candidates = sync.filter((i) => pts[i] >= first - eps && pts[i] < limit - eps).sort((i, j) => pts[i] - pts[j]);
  let copy = null;
  for (const k of candidates.slice(0, 4)) {
    const stop = stopFor(k);
    if (stop) {
      copy = { type: 'copy', first: k, ...stop };
      break;
    }
  }
  if (!copy) {
    segments.push({ type: 'encode', from: first, frames: b - a });
  } else {
    const head = lowerBound(sorted, pts[copy.first] - eps) - a;
    if (head > 0) segments.push({ type: 'encode', from: first, frames: head });
    segments.push(copy);
    if (copy.x !== Infinity) {
      const tail = b - lowerBound(sorted, copy.x - eps);
      if (tail > 0) segments.push({ type: 'encode', from: copy.x, frames: tail });
    }
  }
  const encoded = segments.reduce((sum, s) => sum + (s.type === 'encode' ? s.frames : 0), 0);
  return { segments, frames: b - a, encoded, startPts: first };
}

// Encoder settings that give a stream the source's decoder takes as its own:
// same codec, profile, level, pixel format and colour description. Quality is
// high (CRF 16 for H.264, 18 for H.265), with peaks capped near the source
// bitrate. No B-frames (see smartJoin).
function smartEncoderArgs(info, gop) {
  const args = ['-c:v', SMART_ENCODERS[info.videoCodec], '-pix_fmt', info.pixFmt, '-preset', 'medium'];
  if (info.videoCodec === 'h264') {
    const profile = H264_PROFILES[info.profile];
    args.push('-bf', '0', '-g', String(gop), '-crf', '16');
    if (profile) args.push('-profile:v', profile);
    if (info.level) args.push('-level', (info.level / 10).toFixed(1));
  } else {
    const profile = HEVC_PROFILES[info.profile] || HEVC_PROFILES[info.pixFmt];
    const params = ['bframes=0', `keyint=${gop}`, 'log-level=error'];
    if (info.level) params.push(`level-idc=${(info.level / 30).toFixed(1)}`);
    args.push('-crf', '18', '-x265-params', params.join(':'));
    if (profile) args.push('-profile:v', profile);
  }
  const rate = info.videoBitRate || info.bitRate;
  if (rate) args.push('-maxrate', String(Math.round(rate * 1.5)), '-bufsize', String(Math.round(rate * 3)));
  const known = (v) => v && v !== 'unknown' && v !== 'unspecified';
  if (known(info.colorRange)) args.push('-color_range', info.colorRange);
  if (known(info.colorSpace)) args.push('-colorspace', info.colorSpace);
  if (known(info.colorTransfer)) args.push('-color_trc', info.colorTransfer);
  if (known(info.colorPrimaries)) args.push('-color_primaries', info.colorPrimaries);
  if (known(info.chromaLocation)) args.push('-chroma_sample_location', info.chromaLocation);
  return args;
}

// Re-encodes `frames` frames shown from `from` (seconds, file timeline).
async function encodeSegment(info, { from, frames }, output, { delay, signal, onProgress }) {
  const ix = smartIndex(info);
  const gap = Math.min(0.5 / info.fps, (from - (ix.sorted[lowerBound(ix.sorted, from - 1e-6) - 1] ?? -Infinity)) / 2);
  const seek = Math.max(0, from - info.formatStart - gap);
  const gop = Math.max(1, Math.round(ix.count / Math.max(1, ix.sync.length)));
  const bsf = ['dump_extra=freq=keyframe'];
  if (delay > 0) bsf.push(`setts=dts=DTS-${delay.toFixed(6)}/TB`);
  await run(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-noautorotate', '-ss', seek.toFixed(6), '-i', info.path,
    '-map', `0:${info.videoIndex}`, '-an', '-sn', '-dn', '-map_metadata', '-1', '-frames:v', String(frames),
    '-fps_mode', 'passthrough', '-enc_time_base', '-1', ...smartEncoderArgs(info, gop),
    '-bsf:v', bsf.join(','), '-video_track_timescale', String(ix.track.timescale),
    '-progress', 'pipe:1', '-nostats', output], { signal, onStdout: watchProgress(frames / info.fps, onProgress) });
  const made = mp4.readIndex(output)?.tracks.find((tr) => tr.handler === 'vide');
  if (made?.count !== frames) throw new Error(t('err.smartFrames', { name: info.name }));
}

// The first GOP of a copy, from keyframe `first` to the next keyframe (or
// `end`), with the source's decoder headers written into the keyframe and,
// when drop is set, without the frames shown before the keyframe.
async function leadIn(info, first, end, drop, output, { signal }) {
  const ix = smartIndex(info);
  const seek = ix.pts[first] - info.formatStart + SEEK_NUDGE;
  // Ends by packet count: a time limit would be judged on decode times,
  // which run behind the keyframe's display time.
  let kept = 0;
  for (let j = first; j < end; j++) if (!drop || ix.pts[j] >= ix.pts[first] - 1e-6) kept++;
  const bsf = [info.videoCodec === 'h264' ? 'h264_mp4toannexb,dump_extra=freq=keyframe' : 'hevc_mp4toannexb'];
  if (drop) bsf.push(`noise=drop=lt(pts*tb\\,${(-SEEK_NUDGE - 0.5 / info.fps).toFixed(6)})`);
  await run(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-ss', seek.toFixed(6), '-i', info.path,
    '-map', `0:${info.videoIndex}`, '-c', 'copy', '-map_metadata', '-1', '-bsf:v', bsf.join(','), '-frames:v', String(kept),
    '-video_track_timescale', String(ix.track.timescale), '-avoid_negative_ts', 'make_zero', output], { signal });
  const made = mp4.readIndex(output)?.tracks.find((tr) => tr.handler === 'vide');
  if (made?.count !== kept) throw new Error(t('err.smartFrames', { name: info.name }));
}

// How far each re-encoded piece's decode times run behind its display times.
// The first decode time of every piece must come after the last of the piece
// before it: after a copy that ends at sample p, a piece must start decoding
// after p - 1; before a copy that starts at keyframe k, it must finish before
// k; between two re-encoded pieces the later one may lag less only by the gap
// between them. Times are on the output timeline. Returns Map(segment -> s).
function pieceDelays(clips) {
  const pieces = [];
  let at = 0;
  for (const { info, start, end, plan } of clips) {
    const ix = smartIndex(info);
    const map = (time) => at + (time - (start + info.startTime));
    for (const seg of plan.segments) {
      if (seg.type === 'encode') {
        const i = lowerBound(ix.sorted, seg.from - 1e-6);
        pieces.push({ seg, first: map(ix.sorted[i]), last: map(ix.sorted[i + seg.frames - 1]), fps: info.fps });
      } else {
        pieces.push({ firstDts: map(ix.dts[seg.first]), lastDts: map(ix.dts[seg.end - 1]), lag: ix.lag });
      }
    }
    at += end - start;
  }
  const delays = new Map();
  pieces.forEach((piece, i) => {
    if (!piece.seg) return;
    const prev = pieces[i - 1];
    const next = pieces[i + 1];
    let lo = 0;
    let hi = Infinity;
    if (prev?.seg) hi = delays.get(prev.seg) + (piece.first - prev.last);
    else if (prev) hi = piece.first - prev.lastDts;
    if (next && !next.seg) lo = piece.last - next.firstDts;
    if (!(hi > lo)) throw new Error(t('err.smartTiming'));
    const step = Math.min(0.25 / piece.fps, (hi - lo) / 2);
    const lag = Math.max(0, ...pieces.filter((p) => !p.seg).map((p) => p.lag));
    delays.set(piece.seg, hi === Infinity ? Math.max(lo + step, lag) : hi - step);
  });
  return delays;
}

// Writes clips (each with a smart plan) into one output, video through a
// concat list of pieces, audio straight from the sources by display time.
// clips get .plan; temps collects the temporary files it makes.
async function smartJoin(clips, output, { signal, onProgress, mute = false, rotation = null, chapters = null, temps }) {
  for (const clip of clips) clip.plan = smartPlan(clip.info, clip.start, clip.end);
  const delays = pieceDelays(clips);
  const encodeFrames = clips.reduce((sum, c) => sum + c.plan.encoded, 0);
  const share = encodeFrames ? 0.4 : 0;
  let encodedSoFar = 0;
  const entries = [];
  let at = 0;
  let previous = null; // the info of the last copied piece, or 'encoded'
  let part = 0;
  const piece = (ext) => {
    const file = `${output}.smart${part++}${ext}`;
    temps.add(file);
    return file;
  };
  for (const clip of clips) {
    const { info, plan } = clip;
    const ix = smartIndex(info);
    const startPts = clip.start + info.startTime;
    const place = (time) => at + (time - startPts);
    for (const seg of plan.segments) {
      if (seg.type === 'encode') {
        const file = piece(path.extname(info.path));
        await encodeSegment(info, seg, file, {
          delay: delays.get(seg),
          signal,
          onProgress: (f) => onProgress?.(((encodedSoFar + f * seg.frames) / encodeFrames) * share),
        });
        encodedSoFar += seg.frames;
        entries.push({ file, start: place(seg.from) });
        previous = 'encoded';
        continue;
      }
      const sameHeaders = previous && previous !== 'encoded' && previous.decoderHeaders === info.decoderHeaders;
      let from = seg.first;
      // A copy read straight from the source ends by decode time (outpoint),
      // which must fall after its inpoint. A copy too short for that goes
      // through the lead-in, which ends by packet count.
      const endsInTime = (k) => seg.end >= ix.count || (ix.dts[seg.end - 1] + ix.dts[seg.end]) / 2 > ix.pts[k] + SEEK_NUDGE;
      if (seg.drop || (previous && !sameHeaders) || !endsInTime(seg.first)) {
        const next = ix.sync.find((i) => i > seg.first) ?? ix.count;
        const stop = next < seg.end && endsInTime(next) ? next : seg.end;
        const file = piece(path.extname(info.path));
        await leadIn(info, seg.first, stop, seg.drop, file, { signal });
        entries.push({ file, start: place(ix.pts[seg.first]) });
        from = stop;
      }
      if (from < seg.end) {
        const entry = { file: info.path, start: place(ix.pts[from]) + SEEK_NUDGE, inpoint: ix.pts[from] + SEEK_NUDGE };
        if (seg.end < ix.count) entry.outpoint = (ix.dts[seg.end - 1] + ix.dts[seg.end]) / 2;
        entries.push(entry);
      }
      previous = info;
    }
    at += clip.end - clip.start;
  }
  const total = at;
  const quote = (p) => `'${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`;
  const base = entries[0].start;
  const videoList = `${output}.v.txt`;
  const audioList = `${output}.a.txt`;
  temps.add(videoList);
  temps.add(audioList);
  fs.writeFileSync(videoList, entries.map((e, i) => {
    const next = i + 1 < entries.length ? entries[i + 1].start : total + base;
    const lines = [`file ${quote(e.file)}`];
    if (e.inpoint !== undefined) lines.push(`inpoint ${e.inpoint.toFixed(6)}`);
    if (e.outpoint !== undefined) lines.push(`outpoint ${e.outpoint.toFixed(6)}`);
    lines.push(`duration ${(next - e.start).toFixed(6)}`);
    return lines.join('\n');
  }).join('\n'));
  const info = clips[0].info;
  const withAudio = info.audio.length > 0 && !mute;
  if (withAudio) {
    // The concat demuxer seeks a source to the video keyframe before an
    // inpoint and keeps the audio from there, so audio is first copied per
    // clip by an exact seek. A stream copy keeps the packets before the seek
    // with negative times, hidden only by the MP4 edit list, and the concat
    // demuxer would play them, so they are dropped here by packet midpoint
    // (as cutByTimestamp does). Audio is small; this costs little.
    const parts = [];
    for (const clip of clips) {
      const file = piece(path.extname(clip.info.path));
      const atEnd = !clip.info.duration || clip.end >= clip.info.duration - 1e-3;
      await run(FFMPEG, ['-hide_banner', '-nostdin', '-y',
        '-ss', (clip.start + clip.info.startTime - clip.info.formatStart + SEEK_NUDGE).toFixed(6),
        ...(atEnd ? [] : ['-t', (clip.end - clip.start).toFixed(6)]), '-i', clip.info.path,
        '-map', '0:a', '-c', 'copy', '-bsf:a', `noise=drop=lt((pts+d/2)*tb\\,${(-SEEK_NUDGE).toFixed(6)})`,
        '-map_metadata', '-1', file], { signal });
      parts.push(`file ${quote(file)}\nduration ${(clip.end - clip.start).toFixed(6)}`);
    }
    fs.writeFileSync(audioList, parts.join('\n'));
  }
  const ext = path.extname(output);
  const inBand = clips.some((c) => c.plan.segments.some((s) => s.type === 'encode')) || entries.some((e) => e.inpoint === undefined);
  const concatInput = (file) => ['-f', 'concat', '-safe', '0', '-auto_convert', '0', '-i', file];
  // Re-encoded pieces start from unrotated pixels; the source's display
  // rotation is set again on the output unless the user picked one.
  let rotate = rotationArgs(rotation);
  if (!rotate.length && info.rotation) rotate = ['-display_rotation', String(info.rotation)];
  const metaIndex = withAudio ? 2 : 1;
  const args = ['-hide_banner', '-nostdin', '-y', ...rotate, ...concatInput(videoList),
    ...(withAudio ? concatInput(audioList) : []), '-t', '0.001', '-i', info.path, ...chapterArgs(chapters),
    '-map', '0:v:0', ...(withAudio ? ['-map', '1:a'] : []), ...chapterMap(chapters, metaIndex + 1),
    ...muxArgs(info, ext)];
  args[args.lastIndexOf('-map_metadata') + 1] = String(metaIndex);
  if (MP4_FAMILY.test(ext)) {
    args.push('-video_track_timescale', String(smartIndex(info).track.timescale));
    if (inBand && info.videoCodec === 'hevc') args.push('-tag:v', 'hev1');
  }
  args.push('-avoid_negative_ts', 'make_zero', '-progress', 'pipe:1', '-nostats', output);
  await run(FFMPEG, args, { signal, onStdout: watchProgress(total, (f) => onProgress?.(share + f * (1 - share))) });
}

// clips: [{ info, start, end }], in output order. Options, all lossless:
//   mute      drop every audio track
//   rotation  null to keep, or clockwise degrees (0, 90, 180, 270) for the
//             display flag; MP4 and MOV only
//   chapters  'none', 'files' (one per source file) or 'clips'; joins only
//   container 'keep', 'mp4' or 'mkv'
//   twoPass   force the join through temporary parts (used by tests)
async function exportClips({ clips, mode, outDir, mute = false, rotation = null, chapters = 'none', container = 'keep', twoPass = false, smart = false },
  { signal, onProgress } = {}) {
  if (!clips.length) throw new Error(t('err.noClips'));
  const infos = [...new Set(clips.map((c) => c.info))];
  if (smart) {
    for (const info of infos) {
      info.keyPoints ??= await keyframes(info, { signal });
      const problem = smartProblem(info);
      if (problem) throw new Error(problem);
    }
  }
  const exts = new Map(infos.map((info) => [info, outputExt(info, { container, mute })]));
  if (rotation !== null && rotation !== undefined && [...exts.values()].some((ext) => !MP4_FAMILY.test(ext))) {
    throw new Error(t('err.rotationContainer'));
  }
  const total = clips.reduce((sum, c) => sum + (c.end - c.start), 0) || 1;
  // Joining copies everything twice, so each pass counts for half the bar.
  const cutShare = mode === 'join' && clips.length > 1 ? 0.5 : 1;
  const temps = new Set();
  let done = 0;
  const cutAll = async (nameFor, extra) => {
    const outputs = [];
    for (let i = 0; i < clips.length; i++) {
      const clip = clips[i];
      const output = nameFor(clip, i);
      temps.add(output);
      onProgress?.({ fraction: (done / total) * cutShare, clip: i + 1, clips: clips.length, stage: 'cut' });
      await (smart ? (c, o, opts) => smartJoin([c], o, { ...opts, temps }) : cutClip)(clip, output, {
        signal,
        ...extra,
        onProgress: (f) => onProgress?.({
          fraction: ((done + f * (clip.end - clip.start)) / total) * cutShare,
          clip: i + 1,
          clips: clips.length,
          stage: 'cut',
        }),
      });
      done += clip.end - clip.start;
      outputs.push(output);
    }
    return outputs;
  };

  try {
    if (mode === 'join' && clips.length > 1) {
      const problem = joinProblem(infos, { mute });
      if (problem) throw new Error(problem);
      const first = clips[0].info;
      const sourceExt = path.extname(first.path);
      const ext = exts.get(first);
      const final = freePath(outDir, `${path.parse(first.path).name}_joined`, ext);
      const joined = tempPath(final);
      temps.add(joined);
      const chapterPath = chapters === 'files' || chapters === 'clips' ? chapterFile(chapterList(clips, chapters), joined) : null;
      if (chapterPath) temps.add(chapterPath);
      const report = (fraction) => onProgress?.({ fraction, clip: clips.length, clips: clips.length, stage: 'join' });
      const indexed = !twoPass && MP4_FAMILY.test(ext) && clips.every((c) => c.info.track);
      if (indexed) {
        report(0);
        const join = smart ? (c, o, opts) => smartJoin(c, o, { ...opts, temps }) : joinClips;
        await join(clips, joined, { signal, total, onProgress: report, mute, rotation, chapters: chapterPath });
      }
      if (!indexed || !joinLooksRight(clips, joined, { mute })) {
        // Copy each clip to a temporary part in the source format, then join
        // the parts into the final container.
        const parts = await cutAll((_, i) => tempPath(path.join(outDir, `part${i}${sourceExt}`)), { mute });
        report(0.5);
        await concat(parts, infos, joined, {
          signal,
          duration: total,
          onProgress: (f) => report(0.5 + f * 0.5),
          mute,
          rotation,
          chapters: chapterPath,
          smart,
        });
      }
      fs.renameSync(joined, final);
      temps.delete(joined);
      return [final];
    }

    const counters = new Map();
    const finals = clips.map((clip) => {
      const { name } = path.parse(clip.info.path);
      const n = (counters.get(clip.info.path) || 0) + 1;
      counters.set(clip.info.path, n);
      const stem = `${name}_cut${String(n).padStart(2, '0')}`;
      return freePath(outDir, stem, exts.get(clip.info));
    });
    const parts = await cutAll((_, i) => tempPath(finals[i]), { mute, rotation });
    parts.forEach((part, i) => {
      fs.renameSync(part, finals[i]);
      temps.delete(part);
    });
    return finals;
  } finally {
    for (const temp of temps) fs.rmSync(temp, { force: true });
  }
}

// ---- Verification ----
// After an export, every video packet in the output is compared with the
// source packets the clips cover. MP4 and MOV packets are read straight from
// the frame index and hashed here; other containers are hashed by FFmpeg's
// framemd5 with stream copy. Nothing is decoded.

// SHA-1 is about 2.5 times faster than MD5 here, so it is used whenever
// both sides are hashed in this file. MD5 only when FFmpeg's framemd5
// hashes one side.
const digest = (algorithm, buf) => crypto.createHash(algorithm).update(buf).digest('hex');

// NAL types that carry decoder headers or access unit delimiters. A join of
// files with different headers writes them into keyframes (see concat); the
// picture data around them is still identical, which this lets us prove.
const HEADER_NALS = {
  h264: (b) => [7, 8, 9, 13].includes(b & 0x1f),
  // HEVC decoder configs can also hold prefix SEI (39), which hevc_mp4toannexb
  // writes into keyframes along with the headers. SEI carries no picture data.
  hevc: (b) => [32, 33, 34, 35, 39].includes((b >> 1) & 0x3f),
};

function withoutHeaders(sample, lengthSize, isHeader, algorithm) {
  const kept = [];
  for (let at = 0; at + lengthSize <= sample.length;) {
    const size = sample.readUIntBE(at, lengthSize);
    const nal = sample.subarray(at + lengthSize, at + lengthSize + size);
    if (nal.length && !isHeader(nal[0])) kept.push(nal);
    at += lengthSize + size;
  }
  return digest(algorithm, Buffer.concat(kept));
}

// Hashes samples [from, to) of an indexed video track. Keyframes also get a
// hash with decoder headers left out (norm).
async function hashSamples(file, track, from, to, { signal, onBytes, algorithm = 'md5' } = {}) {
  const codec = { avcC: 'h264', hvcC: 'hevc' }[track.config?.type] || null;
  const lengthSize = codec ? mp4.annexB(track.config)?.lengthSize : null;
  const isHeader = lengthSize ? HEADER_NALS[codec] : null;
  const sync = new Set(track.sync);
  const out = [];
  const handle = await fs.promises.open(file, 'r');
  try {
    for (let i = from; i < to;) {
      if (signal?.aborted) throw new Cancelled();
      // One read covers a run of samples stored back to back, up to 16 MB.
      let j = i + 1;
      let length = track.sizes[i];
      while (j < to && track.offsets[j] === track.offsets[j - 1] + track.sizes[j - 1] && length + track.sizes[j] <= 16 << 20) {
        length += track.sizes[j++];
      }
      const buf = Buffer.alloc(length);
      await handle.read(buf, 0, length, track.offsets[i]);
      let at = 0;
      for (let k = i; k < j; k++) {
        const sample = buf.subarray(at, at + track.sizes[k]);
        at += track.sizes[k];
        out.push({
          raw: digest(algorithm, sample),
          norm: isHeader && sync.has(k) ? withoutHeaders(sample, lengthSize, isHeader, algorithm) : undefined,
        });
      }
      onBytes?.(length);
      i = j;
    }
  } finally {
    await handle.close();
  }
  return out;
}

// framemd5 lines: stream, dts, pts, duration, size, hash, then side data in
// some containers (TS). The time base comes from the header.
async function framemd5(file, stream, inputArgs = [], { signal } = {}) {
  const text = await run(FFMPEG, ['-hide_banner', '-nostdin', ...inputArgs, '-i', file, '-map', `0:${stream}`,
    '-c', 'copy', '-f', 'framemd5', 'pipe:1'], { signal });
  const tb = /^#tb 0: (\d+)\/(\d+)/m.exec(text);
  const scale = tb ? Number(tb[1]) / Number(tb[2]) : 1;
  return text.split(/\r?\n/).filter((l) => l && !l.startsWith('#')).map((l) => {
    const cols = l.split(',').map((c) => c.trim());
    return { pts: Number(cols[2]) * scale, raw: cols[5] };
  });
}

function indexedVideo(info) {
  return info.track && MP4_FAMILY.test(info.path) && info.keyPoints?.[0]?.sample !== undefined ? info.track : null;
}

// The samples [from, to) a clip covers in its source's frame index, or null
// when the source has no usable index.
function clipSamples({ info, start, end }) {
  const track = indexedVideo(info);
  if (!track) return null;
  const at = (time) => info.keyPoints.find((p) => Math.abs(p.time - time) < 1e-3);
  const from = at(start)?.sample;
  const atEnd = !info.duration || end >= info.duration - 1e-3;
  const to = atEnd ? track.count : at(end)?.sample;
  return from !== undefined && to !== undefined ? { track, from, to } : null;
}

// The packets a smart-cut clip should hold, in decode order: copied source
// samples as hashes, re-encoded frames as placeholders that are counted but
// never called identical.
async function expectedSmart({ info, plan }, { signal, onBytes, algorithm }) {
  const ix = smartIndex(info);
  const out = [];
  for (const seg of plan.segments) {
    if (seg.type === 'encode') {
      for (let i = 0; i < seg.frames; i++) out.push({ encoded: true });
      continue;
    }
    const hashed = await hashSamples(info.path, info.track, seg.first, seg.end, { signal, onBytes, algorithm });
    const k0 = ix.pts[seg.first];
    hashed.forEach((h, i) => {
      if (ix.pts[seg.first + i] >= k0 - 1e-6) out.push(h);
    });
  }
  return out;
}

// The source packets a clip should hold, in decode order.
async function expectedPackets(clip, { signal, onBytes, algorithm }) {
  if (clip.plan) return expectedSmart(clip, { signal, onBytes, algorithm });
  const { info, start, end } = clip;
  const range = clipSamples(clip);
  if (range) return hashSamples(info.path, range.track, range.from, range.to, { signal, onBytes, algorithm });
  const { atEnd, startPts, endPts, half, seek, window } = timestampWindow(info, start, end);
  const packets = await framemd5(info.path, info.videoIndex, ['-copyts', '-ss', seek.toFixed(6), ...window], { signal });
  onBytes?.(info.size * ((end - start) / (info.duration || 1)));
  return packets.filter((p) => p.pts >= startPts - half - 1e-6 && (atEnd || p.pts < endPts - half - 1e-6));
}

function outputTrack(file) {
  return MP4_FAMILY.test(file) ? mp4.readIndex(file)?.tracks.find((tr) => tr.handler === 'vide' && tr.count > 0) ?? null : null;
}

async function outputPackets(file, track, { signal, onBytes, algorithm }) {
  if (track) return hashSamples(file, track, 0, track.count, { signal, onBytes, algorithm });
  const packets = await framemd5(file, 'v:0', [], { signal });
  onBytes?.(fs.statSync(file).size);
  return packets;
}

// Returns { frames, identical, reencoded, headersAdded, ok }. frames counts
// the larger of the expected and actual packet lists, so lost or extra frames
// fail. Frames a smart cut re-encoded count as reencoded, never identical.
async function verifyExport({ clips, mode, files }, { signal, onProgress } = {}) {
  const groups = mode === 'join' && clips.length > 1
    ? [{ file: files[0], clips }]
    : files.map((file, i) => ({ file, clips: [clips[i]] }));
  const estimate = (c) => c.info.size * ((c.end - c.start) / (c.info.duration || 1));
  const totalBytes = 2 * clips.reduce((sum, c) => sum + estimate(c), 0) || 1;
  let doneBytes = 0;
  const onBytes = (n) => {
    doneBytes += n;
    onProgress?.(Math.min(1, doneBytes / totalBytes));
  };
  const result = { frames: 0, identical: 0, reencoded: 0, headersAdded: 0 };
  for (const group of groups) {
    for (const clip of group.clips) clip.info.keyPoints ??= await keyframes(clip.info, { signal });
    const track = outputTrack(group.file);
    const algorithm = track && group.clips.every((c) => c.plan || clipSamples(c)) ? 'sha1' : 'md5';
    const expected = [];
    for (const clip of group.clips) expected.push(...await expectedPackets(clip, { signal, onBytes, algorithm }));
    const actual = await outputPackets(group.file, track, { signal, onBytes, algorithm });
    result.frames += Math.max(expected.length, actual.length);
    const n = Math.min(expected.length, actual.length);
    for (let i = 0; i < n; i++) {
      const a = expected[i];
      const b = actual[i];
      if (a.encoded) {
        result.reencoded++;
      } else if (a.raw === b.raw) {
        result.identical++;
      } else if (a.norm && a.norm === b.norm) {
        result.identical++;
        result.headersAdded++;
      }
    }
  }
  onProgress?.(1);
  result.ok = result.frames > 0 && result.identical + result.reencoded === result.frames;
  return result;
}

// ---- Split by length or size ----

// Estimates the bytes a part from keyframe a to keyframe b (or the end) takes
// once exported. With a frame index it adds up the real video and audio
// sample sizes plus a little container overhead; otherwise it uses the
// average bitrate with a 2% margin.
function sizeEstimator(info) {
  const OVERHEAD = 32 * 1024;
  const track = indexedVideo(info);
  if (!track) {
    const rate = (info.bitRate || (info.size * 8) / (info.duration || 1)) / 8;
    return (a, b) => rate * (b.time - a.time) * 1.02 + OVERHEAD;
  }
  const prefix = (sizes) => {
    const sums = new Float64Array(sizes.length + 1);
    for (let i = 0; i < sizes.length; i++) sums[i + 1] = sums[i] + sizes[i];
    return sums;
  };
  const video = prefix(track.sizes);
  const audio = (mp4.readIndex(info.path)?.tracks || []).filter((tr) => tr.handler === 'soun' && tr.count > 0).map((tr) => ({
    times: Float64Array.from(tr.dts, (d) => (d - tr.shift) / tr.timescale - info.startTime),
    sums: prefix(tr.sizes),
  }));
  const lowerBound = (arr, x) => {
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return (a, b) => {
    const from = a.sample;
    const to = b.sample ?? track.count;
    let bytes = video[to] - video[from];
    let samples = to - from;
    for (const tr of audio) {
      const i = lowerBound(tr.times, a.time);
      const j = b.sample === undefined ? tr.times.length : lowerBound(tr.times, b.time);
      bytes += tr.sums[j] - tr.sums[i];
      samples += j - i;
    }
    return bytes + samples * 12 + OVERHEAD;
  };
}

// New slice times so every part is at most `seconds` long and `bytes` big
// (either may be omitted). points: the keyframes a slice may land on.
// ranges: [[start, end]] sections to split, usually the current segments.
// over counts parts that can't meet the limit because two keyframes are too
// far apart; such a part still ends at the next keyframe.
function splitPoints(info, points, ranges, { seconds, bytes } = {}) {
  const estimate = bytes ? sizeEstimator(info) : null;
  const fits = (a, b) => (!seconds || b.time - a.time <= seconds + 1e-6) && (!estimate || estimate(a, b) <= bytes);
  const cuts = [];
  let over = 0;
  for (const [start, end] of ranges) {
    const inside = points.filter((p) => p.time > start + 1e-6 && p.time < end - 1e-6);
    let from = points.find((p) => Math.abs(p.time - start) < 1e-3) || { time: start, sample: 0 };
    const last = points.find((p) => Math.abs(p.time - end) < 1e-3) || { time: end };
    let i = 0;
    while (!fits(from, last)) {
      let best = -1;
      for (let k = i; k < inside.length && fits(from, inside[k]); k++) best = k;
      if (best === -1) {
        over++;
        if (i >= inside.length) break;
        best = i;
      }
      cuts.push(inside[best].time);
      from = inside[best];
      i = best + 1;
    }
  }
  return { cuts, over, estimated: !!estimate && !indexedVideo(info) };
}

// ---- Editing aids: motion map, waveform, suggested cuts ----
// None of this touches an exported file. The motion map reads packet sizes
// only; the waveform and black/silence analysis decode, so they run on demand
// or in the background and can always be cancelled.

const MOTION_BUCKETS = 6000;
const motionStep = (duration) => Math.max(0.1, duration / MOTION_BUCKETS);

// Average size of the predicted (non-key) video packets per time bucket.
// Encoders spend bytes where the picture changes, so big packets mean motion
// or detail, small ones a still picture. Keyframes are left out because their
// size reflects detail, not change, except in intra-only video. Buckets with
// no packet repeat their neighbour.
function motionFromPackets(times, sizes, keys, duration) {
  const step = motionStep(duration);
  const count = Math.max(1, Math.ceil(duration / step));
  const sum = new Float64Array(count);
  const n = new Uint32Array(count);
  let anyInter = false;
  for (let i = 0; i < keys.length; i++) if (!keys[i]) anyInter = true;
  for (let i = 0; i < times.length; i++) {
    if (anyInter && keys[i]) continue;
    const b = Math.min(count - 1, Math.max(0, Math.floor(times[i] / step + 1e-9)));
    sum[b] += sizes[i];
    n[b]++;
  }
  const values = new Array(count).fill(null);
  for (let b = 0; b < count; b++) if (n[b]) values[b] = Math.round(sum[b] / n[b]);
  const first = values.find((v) => v !== null) ?? 0;
  let last = first;
  for (let b = 0; b < count; b++) {
    if (values[b] === null) values[b] = last;
    else last = values[b];
  }
  return { step, values };
}

// Packet times, sizes and key flags from the frame index, or from an ffprobe
// scan for files without one.
async function videoPackets(info, { signal, onProgress } = {}) {
  const track = info.track;
  if (track) {
    const times = new Float64Array(track.count);
    const keys = new Uint8Array(track.count);
    for (let i = 0; i < track.count; i++) times[i] = (track.pts[i] - track.shift) / track.timescale - info.startTime;
    for (const i of track.sync) if (i < track.count) keys[i] = 1;
    return { times, sizes: track.sizes, keys };
  }
  const times = [];
  const sizes = [];
  const keys = [];
  await scanKeyframes(info, {
    signal,
    onProgress,
    onPacket(time, size, key) {
      times.push(time);
      sizes.push(size);
      keys.push(key ? 1 : 0);
    },
  });
  return { times, sizes, keys };
}

async function motionMap(info, options = {}) {
  const { times, sizes, keys } = await videoPackets(info, options);
  return motionFromPackets(times, sizes, keys, info.duration);
}

// The audio as a peak envelope: the loudest sample per bucket, 0-255, packed
// in a Uint8Array. Decoded to mono at WAVE_RATE, which keeps speech and
// music shapes while staying tiny. onChunk(offset, peaks, { step, count })
// streams buckets as they finish. Files without audio give null.
const WAVE_RATE = 4000;
const WAVE_BUCKETS = 50000;
const waveStep = (duration) => Math.max(0.01, duration / WAVE_BUCKETS);

async function waveform(info, { signal, onChunk } = {}) {
  if (!info.audio.length) return null;
  const step = waveStep(info.duration);
  const count = Math.max(1, Math.ceil(info.duration / step));
  const peaks = new Uint8Array(count);
  const perBucket = step * WAVE_RATE;
  let sample = 0;
  let leftover = null;
  let sent = 0;
  let lastSend = Date.now();
  const flush = (upTo) => {
    if (upTo > sent) onChunk?.(sent, peaks.slice(sent, upTo), { step, count });
    sent = upTo;
  };
  await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', info.path, '-map', '0:a:0', '-vn', '-sn', '-dn',
    '-ac', '1', '-ar', String(WAVE_RATE), '-f', 's16le', '-c:a', 'pcm_s16le', 'pipe:1'], {
    signal,
    binary: true,
    onStdout(chunk) {
      const data = leftover ? Buffer.concat([leftover, chunk]) : chunk;
      const whole = data.length & ~1;
      for (let i = 0; i < whole; i += 2) {
        const b = Math.floor(sample / perBucket);
        sample++;
        if (b >= count) continue;
        const level = Math.min(255, Math.round((Math.abs(data.readInt16LE(i)) / 32768) * 255));
        if (level > peaks[b]) peaks[b] = level;
      }
      leftover = whole < data.length ? data.subarray(whole) : null;
      if (Date.now() - lastSend > 250) {
        lastSend = Date.now();
        flush(Math.min(count, Math.floor(sample / perBucket)));
      }
    },
  });
  flush(count);
  return { step, count, peaks };
}

// Black stretches (blackdetect) and silent stretches (silencedetect), in
// seconds on the video's timeline. One decode pass; progress from 0 to 1.
async function analyze(info, { signal, onProgress, minLength = 1 } = {}) {
  const black = [];
  const silence = [];
  let open = null;
  let tail = '';
  const offset = info.startTime;
  const args = ['-hide_banner', '-nostdin', '-nostats', '-i', info.path,
    '-map', `0:${info.videoIndex}`, '-vf', `scale=320:-2,blackdetect=d=${minLength}:pix_th=0.10`];
  if (info.audio.length) args.push('-map', '0:a:0', '-af', `silencedetect=noise=-50dB:d=${minLength}`);
  args.push('-sn', '-dn', '-progress', 'pipe:1', '-f', 'null', '-');
  await run(FFMPEG, args, {
    signal,
    onStdout: watchProgress(info.duration, onProgress),
    onStderr(chunk) {
      const lines = (tail + chunk).split(/\r?\n/);
      tail = lines.pop();
      for (const line of lines) {
        let m = /black_start:\s*([\d.]+)\s+black_end:\s*([\d.]+)/.exec(line);
        if (m) black.push([Number(m[1]) - offset, Number(m[2]) - offset]);
        m = /silence_start:\s*(-?[\d.]+)/.exec(line);
        if (m) open = Math.max(0, Number(m[1]) - offset);
        m = /silence_end:\s*([\d.]+)/.exec(line);
        if (m && open !== null) {
          silence.push([open, Number(m[1]) - offset]);
          open = null;
        }
      }
    },
  });
  // Silence running to the end of the file never gets a silence_end line.
  if (open !== null && info.duration - open >= minLength) silence.push([open, info.duration]);
  const clamp = ([a, b]) => [Math.max(0, a), Math.min(info.duration, b)];
  return { black: black.map(clamp), silence: silence.map(clamp) };
}

// Stretches of at least minLength seconds where the motion map stays below
// `ratio` of the file's median.
function lowActivity(motion, { ratio = 0.15, minLength = 3, duration } = {}) {
  if (!motion?.values.length) return [];
  const sorted = [...motion.values].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  if (!median) return [];
  const limit = median * ratio;
  const spans = [];
  let start = null;
  const end = duration ?? motion.values.length * motion.step;
  motion.values.forEach((v, b) => {
    if (v < limit) start ??= b * motion.step;
    else if (start !== null) {
      spans.push([start, b * motion.step]);
      start = null;
    }
  });
  if (start !== null) spans.push([start, end]);
  return spans.filter(([a, b]) => b - a >= minLength);
}

// Cut suggestions from the detected spans, snapped inward to cut points so
// accepting one only removes what was detected. Overlapping spans merge and
// keep every kind that found them. Spans too short to hold a whole section
// between two cut points are dropped.
function suggestCuts({ points, duration, black = [], silence = [], still = [] }) {
  const spans = [
    ...black.map(([a, b]) => ({ a, b, kinds: ['black'] })),
    ...silence.map(([a, b]) => ({ a, b, kinds: ['silence'] })),
    ...still.map(([a, b]) => ({ a, b, kinds: ['still'] })),
  ].sort((x, y) => x.a - y.a);
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.a <= last.b) {
      last.b = Math.max(last.b, span.b);
      for (const k of span.kinds) if (!last.kinds.includes(k)) last.kinds.push(k);
    } else {
      merged.push({ ...span, kinds: [...span.kinds] });
    }
  }
  const times = [...points, duration].sort((x, y) => x - y);
  const eps = 0.02;
  const out = [];
  for (const { a, b, kinds } of merged) {
    const start = times.find((tm) => tm >= a - eps);
    const end = b >= duration - eps ? duration : [...times].reverse().find((tm) => tm <= b + eps);
    if (start === undefined || end === undefined || end - start < 0.05) continue;
    out.push({ start, end, kinds: ['black', 'silence', 'still'].filter((k) => kinds.includes(k)), found: [a, b] });
  }
  return out;
}

// A small stand-in the preview can decode when the original won't play.
// Never used for export.
async function makeProxy(info, output, { signal, onProgress } = {}) {
  const temp = tempPath(output);
  try {
    await run(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-i', info.path,
      '-map', `0:${info.videoIndex}`, '-map', '0:a:0?',
      '-vf', 'scale=-2:540,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-g', '15',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart',
      '-progress', 'pipe:1', '-nostats', temp],
    { signal, onStdout: watchProgress(info.duration, onProgress) });
    fs.renameSync(temp, output);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// Thumbnails for the timeline, streamed to onThumb({ time, url }) as they
// decode. With a frame index, only the keyframe bytes are read from the
// source and fed to one decoder as a raw stream, in two passes: a quick even
// spread so the whole strip fills at once, then the rest up to `count`.
// Without an index, falls back to one seek per thumbnail.
async function thumbnails(info, { count = 300, quick = 24, signal, onThumb } = {}) {
  const track = info.track;
  const headers = track && /^(avc1|avc3|hvc1|hev1)$/.test(track.codec) ? mp4.annexB(track.config) : null;
  const points = info.keyPoints || [];
  if (!headers || !points.length) {
    const times = Array.from({ length: quick }, (_, i) => ((i + 0.5) * info.duration) / quick);
    const worker = async () => {
      while (times.length) {
        if (signal?.aborted) throw new Cancelled();
        const time = times.shift();
        const url = await thumbnail(info, time).catch(() => null);
        if (url) onThumb?.({ time, url });
      }
    };
    await Promise.all([worker(), worker()]);
    return;
  }

  const spread = (n) => {
    if (points.length <= n) return points;
    const step = info.duration / n;
    const picked = [];
    let next = -Infinity;
    for (const p of points) {
      if (p.time >= next) {
        picked.push(p);
        next = p.time + step;
      }
    }
    return picked;
  };
  const first = spread(quick);
  const firstSet = new Set(first);
  const rest = spread(count).filter((p) => !firstSet.has(p));

  const fd = fs.openSync(info.path, 'r');
  try {
    for (const batch of [first, rest]) {
      if (!batch.length) continue;
      let pending = Buffer.alloc(0);
      let index = 0;
      await run(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', headers.format, '-i', 'pipe:0',
        '-vf', 'scale=-2:96', '-fps_mode', 'passthrough', '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '6', 'pipe:1'], {
        signal,
        binary: true,
        // JPEG data never contains FF D9 except as the end marker.
        onStdout(chunk) {
          pending = Buffer.concat([pending, chunk]);
          let end;
          while ((end = pending.indexOf(Buffer.from([0xff, 0xd9]))) !== -1) {
            const jpeg = pending.subarray(0, end + 2);
            pending = pending.subarray(end + 2);
            const point = batch[index++];
            if (point) onThumb?.({ time: point.time, url: `data:image/jpeg;base64,${jpeg.toString('base64')}` });
          }
        },
        async feed(write) {
          for (const p of batch) {
            const sample = mp4.readAt(fd, track.offsets[p.sample], track.sizes[p.sample]);
            await write(Buffer.concat([headers.headers, mp4.sampleToAnnexB(sample, headers.lengthSize)]));
          }
        },
      });
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function thumbnail(info, time) {
  const jpeg = await run(FFMPEG, ['-hide_banner', '-nostdin', '-skip_frame', 'nokey', '-ss', time.toFixed(3),
    '-i', info.path, '-map', `0:${info.videoIndex}`, '-frames:v', '1', '-vf', 'scale=-2:96',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-q:v', '6', 'pipe:1'], { binary: true });
  return `data:image/jpeg;base64,${jpeg.toString('base64')}`;
}

module.exports = {
  Cancelled, FFMPEG, FFPROBE, probe, keyframes, scanKeyframes, keyframesFromContainer, attachIndex, cutPoints,
  joinFields, joinProblem, outputExt, smartProblem, smartPlan, chapterList, exportClips, verifyExport, splitPoints, makeProxy, thumbnail, thumbnails,
  motionFromPackets, motionMap, waveform, analyze, lowActivity, suggestCuts,
};
