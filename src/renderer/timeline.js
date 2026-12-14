// Draws one file's timeline and turns pointer input into seeks. It holds only
// view state (zoom and scroll). The app owns the edit and passes it in.
class Timeline {
  static RULER = 22;
  static STRIP_TOP = 28;
  static STRIP_BOTTOM = 10;
  // Under the filmstrip: motion map, then audio waveform.
  static MOTION_H = 6;
  static WAVE_H = 26;
  static LANES = 3 + Timeline.MOTION_H + 3 + Timeline.WAVE_H + 2;
  static PAD = 12;
  static MAX_PX_PER_SEC = 400;

  // getState builds the full edit view and runs once per draw. getDuration is
  // cheap and backs every coordinate conversion.
  constructor(canvas, { onSeek, getState, getDuration, emptyText = () => '' }) {
    this.emptyText = emptyText;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onSeek = onSeek;
    this.getState = getState;
    this.getDuration = getDuration;
    this.zoom = 1;
    this.scroll = 0;
    this.thumbs = [];
    // { motion: { step, values }, wave: { step, count, peaks, version } } for the
    // active file. Drawn into an offscreen canvas that is only redrawn when the
    // view or the data changes, so playback just copies it.
    this.lanes = {};
    this.laneCanvas = document.createElement('canvas');
    this.laneKey = '';
    this.dirty = true;

    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener('pointerdown', (e) => {
      if (!this.getDuration()) return;
      canvas.setPointerCapture(e.pointerId);
      this.onSeek(this.timeAt(e.offsetX));
    });
    canvas.addEventListener('pointermove', (e) => {
      if (canvas.hasPointerCapture(e.pointerId)) this.onSeek(this.timeAt(e.offsetX));
    });
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.ctrlKey) this.zoomBy(e.deltaY < 0 ? 1.25 : 0.8, e.offsetX);
      else this.scrollBy(e.deltaX || e.deltaY);
    }, { passive: false });

    const frame = () => {
      if (this.dirty) this.draw();
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }

  invalidate() { this.dirty = true; }

  resize() {
    const ratio = window.devicePixelRatio || 1;
    this.width = this.canvas.clientWidth;
    this.height = this.canvas.clientHeight;
    this.canvas.width = Math.round(this.width * ratio);
    this.canvas.height = Math.round(this.height * ratio);
    this.ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    this.clampScroll();
    this.invalidate();
  }

  reset() {
    this.zoom = 1;
    this.scroll = 0;
    this.invalidate();
  }

  get inner() { return Math.max(1, this.width - Timeline.PAD * 2); }

  pxPerSec() {
    const duration = this.getDuration();
    return duration ? (this.inner / duration) * this.zoom : 1;
  }

  x(time) { return Timeline.PAD + time * this.pxPerSec() - this.scroll; }

  timeAt(x) {
    const time = (x - Timeline.PAD + this.scroll) / this.pxPerSec();
    return Math.min(this.getDuration(), Math.max(0, time));
  }

  clampScroll() {
    const max = Math.max(0, this.inner * this.zoom - this.inner);
    this.scroll = Math.min(max, Math.max(0, this.scroll));
  }

  scrollBy(dx) {
    this.scroll += dx;
    this.clampScroll();
    this.invalidate();
  }

  zoomBy(factor, anchorX = this.width / 2) {
    const duration = this.getDuration();
    if (!duration) return;
    const anchor = this.timeAt(anchorX);
    const maxZoom = Math.max(1, (Timeline.MAX_PX_PER_SEC * duration) / this.inner);
    this.zoom = Math.min(maxZoom, Math.max(1, this.zoom * factor));
    this.scroll = Timeline.PAD + anchor * this.pxPerSec() - anchorX;
    this.clampScroll();
    this.invalidate();
  }

  // Keeps the playhead in view as it moves.
  follow(time) {
    const x = this.x(time);
    if (x < Timeline.PAD || x > this.width - Timeline.PAD) {
      this.scroll += x - this.width * 0.25;
      this.clampScroll();
    }
  }

  draw() {
    this.dirty = false;
    const { ctx, width, height } = this;
    if (!width) return;
    ctx.clearRect(0, 0, width, height);
    const state = this.getState();
    if (!state) {
      ctx.fillStyle = '#a1a1b8';
      ctx.font = '13px "Segoe UI", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(this.emptyText(), width / 2, height / 2 + 4);
      return;
    }
    const top = Timeline.STRIP_TOP;
    const fullHeight = height - top - Timeline.STRIP_BOTTOM;
    const stripHeight = fullHeight - Timeline.LANES;
    this.drawRuler(state);
    this.drawStrip(state, top, stripHeight);
    this.drawLanes(state, top + stripHeight);
    this.drawKeyframes(state);
    this.drawSuggestions(state, top, stripHeight);
    this.drawSegments(state, top, fullHeight);
    this.drawMarks(state, top, fullHeight);
    this.drawPlayhead(state, top, fullHeight);
  }

  drawRuler(state) {
    const { ctx } = this;
    const steps = [0.1, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
    const pps = this.pxPerSec();
    const step = steps.find((s) => s * pps >= 80) || 7200;
    const first = Math.floor(this.timeAt(0) / step) * step;
    ctx.font = '11px "Segoe UI", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let t = first; t <= state.duration; t += step) {
      const x = this.x(t);
      if (x > this.width) break;
      ctx.fillStyle = '#3a3a55';
      ctx.fillRect(Math.round(x), 8, 1, 10);
      ctx.fillStyle = '#a1a1b8';
      ctx.fillText(formatRuler(t, step), Math.round(x) + 5, 12);
    }
  }

  drawStrip(state, top, h) {
    const { ctx } = this;
    const x0 = Math.max(0, this.x(0));
    const x1 = Math.min(this.width, this.x(state.duration));
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(this.x(0), top, state.duration * this.pxPerSec(), h, 6);
    ctx.clip();
    ctx.fillStyle = '#1b1b2b';
    ctx.fillRect(x0, top, x1 - x0, h);

    const loaded = this.thumbs.filter((t) => t.image);
    if (loaded.length) {
      const aspect = loaded[0].image.naturalWidth / loaded[0].image.naturalHeight || 16 / 9;
      const tileWidth = h * aspect;
      for (let x = this.x(0); x < x1; x += tileWidth) {
        if (x + tileWidth < 0) continue;
        const time = this.timeAt(Math.max(x + tileWidth / 2, 0));
        const image = nearestThumb(loaded, time);
        ctx.drawImage(image, x, top, tileWidth, h);
      }
    }
    ctx.restore();
  }

  // The lanes go through the offscreen canvas; see the constructor.
  drawLanes(state, y) {
    const ratio = window.devicePixelRatio || 1;
    const { motion, wave } = this.lanes;
    const key = [this.width, ratio, this.zoom, this.scroll, state.duration, motion?.values.length, wave?.version].join('|');
    if (key !== this.laneKey) {
      this.laneKey = key;
      this.renderLanes(ratio);
    }
    this.ctx.drawImage(this.laneCanvas, 0, y, this.width, Timeline.LANES);
  }

  renderLanes(ratio) {
    const canvas = this.laneCanvas;
    canvas.width = Math.round(this.width * ratio);
    canvas.height = Math.round(Timeline.LANES * ratio);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, this.width, Timeline.LANES);
    const x0 = Math.max(0, Math.floor(this.x(0)));
    const x1 = Math.min(this.width, Math.ceil(this.x(this.getDuration())));
    const motionY = 3;
    const waveY = motionY + Timeline.MOTION_H + 3;
    ctx.fillStyle = '#1b1b2b';
    ctx.fillRect(x0, motionY, x1 - x0, Timeline.MOTION_H);
    ctx.fillRect(x0, waveY, x1 - x0, Timeline.WAVE_H);
    const { motion, wave } = this.lanes;
    if (motion?.values.length) {
      motion.scale ??= percentile(motion.values, 0.95) || 1;
      const columns = this.columns(motion.values, motion.step, x0, x1);
      for (let x = x0; x < x1; x++) {
        const v = columns[x - x0];
        if (v < 0) continue;
        ctx.fillStyle = MOTION_COLORS[Math.min(MOTION_COLORS.length - 1, Math.floor((v / motion.scale) * (MOTION_COLORS.length - 1)))];
        ctx.fillRect(x, motionY, 1, Timeline.MOTION_H);
      }
    }
    if (wave?.peaks) {
      const columns = this.columns(wave.peaks, wave.step, x0, x1);
      const mid = waveY + Timeline.WAVE_H / 2;
      const half = Timeline.WAVE_H / 2 - 1;
      ctx.fillStyle = 'rgba(90, 209, 255, .75)';
      for (let x = x0; x < x1; x++) {
        const v = columns[x - x0];
        if (v <= 0) continue;
        // Decibel scale over 42 dB, so quiet speech still shows.
        const level = Math.max(0, Math.min(1, (20 * Math.log10(v / 255) + 42) / 42));
        const hh = Math.max(0.5, level * half);
        ctx.fillRect(x, mid - hh, 1, hh * 2);
      }
    }
  }

  // The largest bucket value under each pixel column from x0 to x1, or -1
  // where the column has no bucket.
  columns(values, step, x0, x1) {
    const out = new Float32Array(Math.max(0, x1 - x0)).fill(-1);
    const pps = this.pxPerSec();
    for (let x = x0; x < x1; x++) {
      const t0 = (x - Timeline.PAD + this.scroll) / pps;
      const t1 = (x + 1 - Timeline.PAD + this.scroll) / pps;
      const i0 = Math.max(0, Math.floor(t0 / step));
      const i1 = Math.min(values.length, Math.max(i0 + 1, Math.ceil(t1 / step)));
      let best = -1;
      for (let i = i0; i < i1; i++) if (values[i] > best) best = values[i];
      out[x - x0] = best;
    }
    return out;
  }

  // Suggested cuts: amber bands over the filmstrip.
  drawSuggestions(state, top, h) {
    const { ctx } = this;
    for (const s of state.suggestions || []) {
      const x = this.x(s.start);
      const w = this.x(s.end) - x;
      if (x > this.width || x + w < 0) continue;
      ctx.fillStyle = s === state.suggestion ? 'rgba(255, 184, 0, .42)' : 'rgba(255, 184, 0, .26)';
      ctx.fillRect(x, top, w, h);
      ctx.fillStyle = '#ffb800';
      ctx.fillRect(x, top, w, 4);
      ctx.strokeStyle = 'rgba(255, 184, 0, .8)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(x + 0.5, top + 0.5, Math.max(0, w - 1), h - 1);
      ctx.setLineDash([]);
    }
  }

  // In and out marks: green brackets.
  drawMarks(state, top, h) {
    const { ctx } = this;
    const marks = state.marks || {};
    ctx.fillStyle = '#3ddc97';
    for (const [time, dir] of [[marks.in, 1], [marks.out, -1]]) {
      if (time === null || time === undefined) continue;
      const x = Math.round(this.x(time));
      if (x < -8 || x > this.width + 8) continue;
      ctx.fillRect(x - 1, top - 4, 2, h + 8);
      ctx.fillRect(dir > 0 ? x : x - 7, top - 4, 8, 2);
      ctx.fillRect(dir > 0 ? x : x - 7, top + h + 2, 8, 2);
    }
  }

  drawSegments(state, top, h) {
    const { ctx } = this;
    for (const seg of state.segments) {
      const x = this.x(seg.start);
      const w = this.x(seg.end) - x;
      if (x > this.width || x + w < 0) continue;
      if (seg.removed) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x, top, w, h);
        ctx.clip();
        ctx.fillStyle = 'rgba(6, 6, 12, .86)';
        ctx.fillRect(x, top, w, h);
        ctx.strokeStyle = 'rgba(255, 107, 107, .5)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let d = -h; d < w; d += 12) {
          ctx.moveTo(x + d, top + h);
          ctx.lineTo(x + d + h, top);
        }
        ctx.stroke();
        ctx.restore();
      }
      if (seg === state.current) {
        ctx.strokeStyle = seg.removed ? '#ff6b6b' : '#ff2bd6';
        ctx.lineWidth = 2;
        ctx.strokeRect(x + 1, top + 1, Math.max(0, w - 2), h - 2);
      }
    }
    // Keyframe slices are solid white. Frame-accurate slices (smart cut) are
    // dashed amber, with a light band over the frames up to the next keyframe:
    // the most that slice re-encodes.
    const keys = state.keyframes;
    for (const cut of state.cuts) {
      const i = lowerBound(keys, cut - 1e-3);
      const exact = !(i < keys.length && Math.abs(keys[i] - cut) < 1e-3);
      const x = Math.round(this.x(cut));
      if (exact) {
        const next = i < keys.length ? keys[i] : state.duration;
        const bandEnd = Math.min(this.width, this.x(next));
        if (bandEnd > 0 && x < this.width) {
          ctx.fillStyle = 'rgba(255, 159, 28, .2)';
          ctx.fillRect(Math.max(0, x), top, bandEnd - Math.max(0, x), h);
        }
      }
      if (x < 0 || x > this.width) continue;
      if (exact) {
        ctx.strokeStyle = '#ff9f1c';
        ctx.lineWidth = 2;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        ctx.moveTo(x, top - 3);
        ctx.lineTo(x, top + h + 3);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = '#ff9f1c';
      } else {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(x - 1, top - 3, 2, h + 6);
      }
      ctx.beginPath();
      ctx.moveTo(x - 5, top - 5);
      ctx.lineTo(x + 5, top - 5);
      ctx.lineTo(x, top + 1);
      ctx.fill();
    }
  }

  drawKeyframes(state) {
    const { ctx, height } = this;
    const y = height - Timeline.STRIP_BOTTOM + 3;
    let lastX = -10;
    ctx.fillStyle = '#ffd60a';
    const keys = state.keyframes;
    const pps = this.pxPerSec();
    for (let i = lowerBound(keys, this.timeAt(0)); i < keys.length; i++) {
      const x = Math.round(Timeline.PAD + keys[i] * pps - this.scroll);
      if (x < 0) continue;
      if (x > this.width) break;
      if (x - lastX < 3) continue; // Keeps long files from turning into a solid bar.
      ctx.fillRect(x, y, 1.5, 5);
      lastX = x;
    }
  }

  drawPlayhead(state, top, h) {
    const { ctx } = this;
    const snapX = Math.round(this.x(state.snap));
    const x = Math.round(this.x(state.time));
    if (snapX !== x) {
      ctx.strokeStyle = '#ffd60a';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(snapX + 0.5, top);
      ctx.lineTo(snapX + 0.5, top + h);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (x < 0 || x > this.width) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x - 1, 4, 2, this.height - 8);
    ctx.beginPath();
    ctx.arc(x, 7, 5, 0, Math.PI * 2);
    ctx.fill();
  }
}

// Dark to bright: still picture to lots of motion or detail.
const MOTION_COLORS = Array.from({ length: 16 }, (_, i) => {
  const f = i / 15;
  const r = Math.round(40 + f * 215);
  const g = Math.round(40 + f * f * 170);
  const b = Math.round(90 + f * 40);
  return `rgb(${r}, ${g}, ${b})`;
});

function percentile(values, p) {
  const sorted = Array.from(values).sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

// Index of the first sorted value at or after target.
function lowerBound(values, target) {
  let lo = 0;
  let hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function nearestThumb(thumbs, time) {
  let best = thumbs[0];
  for (const thumb of thumbs) {
    if (Math.abs(thumb.time - time) < Math.abs(best.time - time)) best = thumb;
  }
  return best.image;
}

function formatRuler(seconds, step) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor(seconds / 60) % 60;
  const s = seconds % 60;
  const sec = step < 1 ? s.toFixed(1).padStart(4, '0') : String(Math.round(s)).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

window.Timeline = Timeline;
