// Reads the sample index an MP4 or MOV file keeps in its moov box. This gives
// every frame's timing, size and position without reading the media data, so
// keyframes come back in milliseconds instead of a full pass over the file.
// Returns null for anything it doesn't fully understand (fragmented files,
// missing tables), and the caller falls back to ffprobe.
const fs = require('node:fs');

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);

function readAt(fd, position, length) {
  const buffer = Buffer.alloc(length);
  const read = fs.readSync(fd, buffer, 0, length, position);
  return read === length ? buffer : buffer.subarray(0, read);
}

// Finds a top-level box by walking box headers only.
function findTopLevel(fd, fileSize) {
  let pos = 0;
  let moov = null;
  let fragmented = false;
  while (pos + 8 <= fileSize) {
    const head = readAt(fd, pos, 16);
    if (head.length < 8) break;
    let size = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    let header = 8;
    if (size === 1) {
      if (head.length < 16) break;
      size = Number(head.readBigUInt64BE(8));
      header = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (size < header) return null;
    if (type === 'moov') moov = { start: pos + header, end: pos + size };
    if (type === 'moof') fragmented = true;
    pos += size;
  }
  return moov && !fragmented ? moov : null;
}

// Child boxes of buf[start, end) as { type, start, end } with start past the header.
function children(buf, start, end) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    let header = 8;
    if (size === 1) {
      size = Number(buf.readBigUInt64BE(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) break;
    out.push({ type, start: pos + header, end: pos + size });
    pos += size;
  }
  return out;
}

function tree(buf, start, end) {
  const node = {};
  for (const box of children(buf, start, end)) {
    const entry = CONTAINERS.has(box.type) ? { ...box, kids: tree(buf, box.start, box.end) } : box;
    (node[box.type] ??= []).push(entry);
  }
  return node;
}

function parseTrack(buf, trak, movieTimescale) {
  const mdia = trak.kids.mdia?.[0]?.kids;
  const stbl = mdia?.minf?.[0]?.kids.stbl?.[0]?.kids;
  if (!mdia?.mdhd || !mdia.hdlr || !stbl) return null;

  const mdhd = mdia.mdhd[0].start;
  const timescale = buf[mdhd] === 1 ? buf.readUInt32BE(mdhd + 20) : buf.readUInt32BE(mdhd + 12);
  const handler = buf.toString('latin1', mdia.hdlr[0].start + 8, mdia.hdlr[0].start + 12);
  const tkhd = trak.kids.tkhd?.[0]?.start;
  const id = tkhd === undefined ? 0 : buf.readUInt32BE(tkhd + (buf[tkhd] === 1 ? 20 : 12));

  // Sample description: codec fourcc and decoder headers (avcC or hvcC).
  const stsd = stbl.stsd?.[0];
  if (!stsd) return null;
  const descriptions = buf.readUInt32BE(stsd.start + 4);
  const entryStart = stsd.start + 8;
  const codec = buf.toString('latin1', entryStart + 4, entryStart + 8);
  let config = null;
  if (handler === 'vide') {
    const entryEnd = entryStart + buf.readUInt32BE(entryStart);
    const box = children(buf, entryStart + 8 + 78, entryEnd).find((b) => b.type === 'avcC' || b.type === 'hvcC');
    if (box) config = { type: box.type, data: buf.subarray(box.start, box.end) };
  }

  // Decode times from stts.
  const stts = stbl.stts?.[0];
  const stsz = stbl.stsz?.[0];
  if (!stts || !stsz) return null;
  const fixedSize = buf.readUInt32BE(stsz.start + 4);
  const count = buf.readUInt32BE(stsz.start + 8);
  const sizes = new Uint32Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixedSize || buf.readUInt32BE(stsz.start + 12 + i * 4);

  const dts = new Float64Array(count);
  let n = 0;
  let t = 0;
  const sttsCount = buf.readUInt32BE(stts.start + 4);
  for (let e = 0; e < sttsCount && n < count; e++) {
    const samples = buf.readUInt32BE(stts.start + 8 + e * 8);
    const delta = buf.readUInt32BE(stts.start + 12 + e * 8);
    for (let k = 0; k < samples && n < count; k++, n++) {
      dts[n] = t;
      t += delta;
    }
  }
  if (n !== count) return null;

  // Presentation offsets from ctts (signed in practice, whatever the version).
  const pts = Float64Array.from(dts);
  const ctts = stbl.ctts?.[0];
  if (ctts) {
    const entries = buf.readUInt32BE(ctts.start + 4);
    n = 0;
    for (let e = 0; e < entries && n < count; e++) {
      const samples = buf.readUInt32BE(ctts.start + 8 + e * 8);
      const offset = buf.readInt32BE(ctts.start + 12 + e * 8);
      for (let k = 0; k < samples && n < count; k++, n++) pts[n] += offset;
    }
  }

  // Sync samples. No stss means every sample is a keyframe.
  const stss = stbl.stss?.[0];
  let sync;
  if (stss) {
    const entries = buf.readUInt32BE(stss.start + 4);
    sync = new Uint32Array(entries);
    for (let e = 0; e < entries; e++) sync[e] = buf.readUInt32BE(stss.start + 8 + e * 4) - 1;
  } else {
    sync = Uint32Array.from({ length: count }, (_, i) => i);
  }

  // File offsets from stsc (samples per chunk) and stco/co64 (chunk offsets).
  const stsc = stbl.stsc?.[0];
  const stco = stbl.stco?.[0] || stbl.co64?.[0];
  if (!stsc || !stco) return null;
  const wide = !stbl.stco;
  const chunks = buf.readUInt32BE(stco.start + 4);
  const chunkOffset = (c) => (wide ? Number(buf.readBigUInt64BE(stco.start + 8 + c * 8)) : buf.readUInt32BE(stco.start + 8 + c * 4));
  const stscCount = buf.readUInt32BE(stsc.start + 4);
  const offsets = new Float64Array(count);
  n = 0;
  for (let e = 0; e < stscCount; e++) {
    const first = buf.readUInt32BE(stsc.start + 8 + e * 12) - 1;
    const perChunk = buf.readUInt32BE(stsc.start + 12 + e * 12);
    const last = e + 1 < stscCount ? buf.readUInt32BE(stsc.start + 8 + (e + 1) * 12) - 1 : chunks;
    for (let c = first; c < last && n < count; c++) {
      let pos = chunkOffset(c);
      for (let k = 0; k < perChunk && n < count; k++, n++) {
        offsets[n] = pos;
        pos += sizes[n];
      }
    }
  }
  if (n !== count) return null;

  // Edit list: an empty edit delays the track, media_time skips into it.
  let shift = 0;
  const elst = trak.kids.edts?.[0]?.kids.elst?.[0];
  if (elst) {
    const version = buf[elst.start];
    const entries = buf.readUInt32BE(elst.start + 4);
    const size = version === 1 ? 20 : 12;
    for (let e = 0; e < entries; e++) {
      const at = elst.start + 8 + e * size;
      const duration = version === 1 ? Number(buf.readBigUInt64BE(at)) : buf.readUInt32BE(at);
      const mediaTime = version === 1 ? Number(buf.readBigInt64BE(at + 8)) : buf.readInt32BE(at + 4);
      if (mediaTime === -1) {
        shift -= (duration / movieTimescale) * timescale;
      } else {
        shift += mediaTime;
        break;
      }
    }
  }

  return { id, handler, codec, descriptions, config, timescale, count, sizes, offsets, dts, pts, sync, shift };
}

function readIndex(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    const moov = findTopLevel(fd, size);
    if (!moov) return null;
    const buf = readAt(fd, moov.start, moov.end - moov.start);
    const root = tree(buf, 0, buf.length);
    const mvhd = root.mvhd?.[0]?.start;
    if (mvhd === undefined) return null;
    const movieTimescale = buf[mvhd] === 1 ? buf.readUInt32BE(mvhd + 20) : buf.readUInt32BE(mvhd + 12);
    const tracks = (root.trak || []).map((trak) => parseTrack(buf, trak, movieTimescale)).filter(Boolean);
    return { tracks };
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

// Keyframes in the same shape engine.keyframes() returns, in seconds on the
// file's own timeline: { time, dts, pts, clean }. time is relative to
// startTime. Also returns the per-frame sizes and times for later use.
function keyframesFromIndex(track, startTime) {
  const { timescale, shift, dts, pts, sync, count } = track;
  const sec = (v) => (v - shift) / timescale;
  const points = [];
  for (let s = 0; s < sync.length; s++) {
    const i = sync[s];
    if (i >= count) return null;
    const next = s + 1 < sync.length ? sync[s + 1] : count;
    let clean = true;
    if (s > 0) {
      for (let j = i + 1; j < next; j++) {
        if (pts[j] < pts[i]) {
          clean = false;
          break;
        }
      }
    }
    points.push({ time: sec(pts[i]) - startTime, dts: sec(dts[i]), pts: sec(pts[i]), clean, sample: i });
  }
  points.sort((a, b) => a.time - b.time);
  return points.filter((p, i) => i === 0 || p.time !== points[i - 1].time);
}

// The decoder headers as Annex B (start-code) NAL units, and the length-prefix
// size the samples use. Lets keyframe samples be decoded as a raw stream.
function annexB(config) {
  if (!config) return null;
  const { type, data } = config;
  const start = Buffer.from([0, 0, 0, 1]);
  const units = [];
  let lengthSize;
  let pos;
  if (type === 'avcC') {
    lengthSize = (data[4] & 3) + 1;
    const sps = data[5] & 31;
    pos = 6;
    for (let k = 0; k < sps; k++) {
      const len = data.readUInt16BE(pos);
      units.push(data.subarray(pos + 2, pos + 2 + len));
      pos += 2 + len;
    }
    const pps = data[pos++];
    for (let k = 0; k < pps; k++) {
      const len = data.readUInt16BE(pos);
      units.push(data.subarray(pos + 2, pos + 2 + len));
      pos += 2 + len;
    }
  } else {
    lengthSize = (data[21] & 3) + 1;
    const arrays = data[22];
    pos = 23;
    for (let a = 0; a < arrays; a++) {
      const nalus = data.readUInt16BE(pos + 1);
      pos += 3;
      for (let k = 0; k < nalus; k++) {
        const len = data.readUInt16BE(pos);
        units.push(data.subarray(pos + 2, pos + 2 + len));
        pos += 2 + len;
      }
    }
  }
  return { headers: Buffer.concat(units.flatMap((u) => [start, u])), lengthSize, format: type === 'avcC' ? 'h264' : 'hevc' };
}

// Rewrites one length-prefixed sample as start-code NAL units.
function sampleToAnnexB(sample, lengthSize) {
  const parts = [];
  const start = Buffer.from([0, 0, 0, 1]);
  let pos = 0;
  while (pos + lengthSize <= sample.length) {
    const len = sample.readUIntBE(pos, lengthSize);
    pos += lengthSize;
    if (pos + len > sample.length) break;
    parts.push(start, sample.subarray(pos, pos + len));
    pos += len;
  }
  return Buffer.concat(parts);
}

module.exports = { readIndex, keyframesFromIndex, annexB, sampleToAnnexB, readAt };
