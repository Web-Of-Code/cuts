const $ = (id) => document.getElementById(id);
const video = $('video');
const { t } = i18n;

const LOAD_WORKERS = 3;

const state = {
  files: [],
  active: null,
  outDir: null,
  undo: [],
  redo: [],
  busy: false,
  options: { container: 'keep', rotation: null, chapters: 'none', mute: false, smart: false },
  speed: 1, // The chosen playback speed; L shuttles above it.
  analyzing: false,
};

const timeline = new Timeline($('timeline'), {
  getState: () => {
    const file = state.active;
    if (!file) return null;
    const time = video.currentTime || 0;
    const segments = segmentsOf(file);
    return {
      duration: file.duration,
      keyframes: file.keyframes,
      cuts: file.cuts,
      segments,
      current: segments.find((s) => time >= s.start && time < s.end) || segments[segments.length - 1],
      time,
      snap: file.keyframes.length ? snapPoint(file, time) : time,
      suggestions: file.visibleSuggestions,
      suggestion: file.visibleSuggestions.find((s) => time >= s.start && time < s.end) ?? null,
      marks: file.marks,
    };
  },
  getDuration: () => state.active?.duration ?? 0,
  onSeek: (time) => seek(time),
  emptyText: () => t('timeline.empty'),
});

// ---- Language ----

const LANG_KEY = 'cuts-lang';
const readStoredLang = () => {
  try { return i18n.resolve(localStorage.getItem(LANG_KEY)); } catch { return null; }
};

// Fills every element tagged with data-i18n* from the current language.
function applyStaticText() {
  document.documentElement.lang = i18n.getLang();
  document.querySelectorAll('[data-i18n]').forEach((n) => { n.textContent = t(n.dataset.i18n); });
  document.querySelectorAll('[data-i18n-html]').forEach((n) => { n.innerHTML = t(n.dataset.i18nHtml); });
  document.querySelectorAll('[data-i18n-title]').forEach((n) => { n.title = t(n.dataset.i18nTitle); });
  document.querySelectorAll('[data-i18n-aria]').forEach((n) => n.setAttribute('aria-label', t(n.dataset.i18nAria)));
}

async function setLanguage(code, { save = true } = {}) {
  const lang = i18n.setLang(code);
  await window.cuts.setLanguage(lang);
  $('lang').value = lang;
  if (save) {
    try { localStorage.setItem(LANG_KEY, lang); } catch { /* storage unavailable */ }
  }
  applyStaticText();
  renderSpeedOptions();
  renderNote();
  // A flashed message is in the old language; drop it.
  clearTimeout(snapTimer);
  snapTimer = null;
  joinCache.clear(); // Its reasons are worded in the old language.
  render();
  timeline.invalidate();
}

// The note over the video is stored as a key so it can be redrawn in another language.
let note = null;
function setNote(key, params) {
  note = key ? { key, params } : null;
  renderNote();
}
function renderNote() {
  $('stage-note').hidden = !note;
  $('stage-note').textContent = note ? t(note.key, note.params) : '';
}

// ---- Edit model ----

function segmentsOf(file) {
  const points = [0, ...file.cuts, file.duration];
  return points.slice(0, -1).map((start, i) => ({
    start,
    end: points[i + 1],
    removed: file.removed.has(start),
  }));
}

function currentSegment(file = state.active) {
  const time = video.currentTime || 0;
  const segments = segmentsOf(file);
  return segments.find((s) => time >= s.start && time < s.end) || segments[segments.length - 1];
}

function nearestKeyframe(file, time) {
  const keys = file.keyframes;
  let lo = 0;
  let hi = keys.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (keys[mid] < time) lo = mid + 1;
    else hi = mid;
  }
  const after = keys[lo];
  const before = keys[Math.max(0, lo - 1)];
  return time - before <= after - time ? before : after;
}

// ---- Frame-accurate slices (smart cut) ----
// With the option on, slices and marks land on the frame under the playhead
// instead of the nearest keyframe, in files the engine can smart cut.

const smartOn = (file) => !!(state.options.smart && file?.smart);

function frameTime(file, time) {
  const frame = Math.round(time * file.fps) / file.fps;
  return file.duration - frame < 0.5 / file.fps ? file.duration : Math.max(0, frame);
}

function snapPoint(file, time) {
  return smartOn(file) ? frameTime(file, time) : nearestKeyframe(file, time);
}

const onKeyframe = (file, time) => time <= EPS || time >= file.duration - 1e-3
  || Math.abs(nearestKeyframe(file, time) - time) < 1e-3;

// Frames from a slice to the next keyframe: the most that slice re-encodes.
function framesToKeyframe(file, time) {
  if (onKeyframe(file, time)) return 0;
  const next = file.keyframes.find((k) => k > time) ?? file.duration;
  return Math.round((next - time) * file.fps);
}

// Slices and marks that only a smart cut can export.
function offKeyframeCount() {
  let count = 0;
  for (const file of state.files) {
    if (!file.keyframes.length) continue;
    for (const time of [...file.cuts, file.marks.in, file.marks.out]) {
      if (time !== null && time !== undefined && !onKeyframe(file, time)) count++;
    }
  }
  return count;
}

// Moves every slice and mark to its nearest keyframe, one undo step per file.
function snapToKeyframes() {
  let moved = 0;
  for (const file of state.files) {
    if (!file.keyframes.length) continue;
    const off = (time) => time !== null && !onKeyframe(file, time);
    if (!file.cuts.some(off) && !off(file.marks.in) && !off(file.marks.out)) continue;
    record(file);
    const snap = (time) => (off(time) ? nearestKeyframe(file, time) : time);
    moved += [...file.cuts, file.marks.in, file.marks.out].filter(off).length;
    const removed = new Set([...file.removed].map(snap));
    file.cuts = [...new Set(file.cuts.map(snap))].filter((c) => c > EPS && c < file.duration - 1e-3).sort((a, b) => a - b);
    file.removed = new Set([...removed].filter((r) => r <= EPS || file.cuts.includes(r)));
    file.marks = { in: file.marks.in === null ? null : snap(file.marks.in), out: file.marks.out === null ? null : snap(file.marks.out) };
  }
  flashSnap(t('smart.snapped', { count: moved }));
  render();
}

function snapshot(file) {
  return { file, cuts: [...file.cuts], removed: [...file.removed], marks: { ...file.marks } };
}

function record(file) {
  state.undo.push(snapshot(file));
  if (state.undo.length > 200) state.undo.shift();
  state.redo.length = 0;
}

function restore(from, to) {
  const entry = from.pop();
  if (!entry) return;
  to.push(snapshot(entry.file));
  entry.file.cuts = entry.cuts;
  entry.file.removed = new Set(entry.removed);
  entry.file.marks = { ...entry.marks };
  if (entry.file !== state.active) activate(entry.file);
  render();
}

function slice() {
  const file = state.active;
  if (!file) return;
  if (!file.keyframes.length) {
    flashSnap(t('scan.progress', { percent: Math.round((file.scanFraction || 0) * 100) }));
    return;
  }
  const point = snapPoint(file, video.currentTime);
  if (point <= 0 || point >= file.duration || file.cuts.includes(point)) {
    flashSnap(point <= 0 ? t('tool.snapStart') : t('tool.snapAlready'));
    return;
  }
  record(file);
  const parent = segmentsOf(file).find((s) => point > s.start && point < s.end);
  file.cuts = [...file.cuts, point].sort((a, b) => a - b);
  if (parent?.removed) file.removed.add(point);
  render();
}

function mergeNearest() {
  const file = state.active;
  if (!file?.cuts.length) return;
  const time = video.currentTime;
  const nearest = file.cuts.reduce((best, c) => (Math.abs(c - time) < Math.abs(best - time) ? c : best));
  record(file);
  file.cuts = file.cuts.filter((c) => c !== nearest);
  file.removed.delete(nearest);
  render();
}

function toggleCurrent() {
  const file = state.active;
  if (!file) return;
  const seg = currentSegment(file);
  record(file);
  if (seg.removed) file.removed.delete(seg.start);
  else file.removed.add(seg.start);
  render();
}

function allClips() {
  return state.files.flatMap((file) => segmentsOf(file)
    .filter((s) => !s.removed)
    .map((s) => ({ file, start: s.start, end: s.end })));
}

// Adds slices at the given times (keyframes, or the ends of the file) and
// returns the segments between from and to. The caller has already called
// record(), so a whole operation is one undo step.
function sliceAt(file, ...times) {
  for (const time of times) {
    if (time <= 0 || time >= file.duration || file.cuts.includes(time)) continue;
    const parent = segmentsOf(file).find((seg) => time > seg.start && time < seg.end);
    file.cuts = [...file.cuts, time].sort((a, b) => a - b);
    if (parent?.removed) file.removed.add(time);
  }
}

const EPS = 1e-6;
const within = (seg, from, to) => seg.start >= from - EPS && seg.end <= to + EPS;

// ---- Suggested cuts ----

const suggestionKey = (s) => s.key ?? `${s.start}-${s.end}`;

// In smart mode a suggestion covers the detected span itself, on whole
// frames inside it, instead of the keyframes inside it.
function suggestionFor(file, s) {
  if (!smartOn(file) || !s.found) return s;
  const [a, b] = s.found;
  const start = Math.ceil(a * file.fps - 1e-6) / file.fps;
  const end = b >= file.duration - 0.5 / file.fps ? file.duration : Math.floor(b * file.fps + 1e-6) / file.fps;
  return end - start < 0.05 ? null : { ...s, start: Math.max(0, start), end, key: suggestionKey(s) };
}

// Suggestions not dismissed and not already removed.
function refreshSuggestions(file) {
  const segments = segmentsOf(file);
  file.visibleSuggestions = (file.suggestions || []).map((s) => suggestionFor(file, s)).filter((s) => s && (() => {
    if (file.dismissed.has(suggestionKey(s))) return false;
    const inside = segments.filter((seg) => within(seg, s.start, s.end));
    const covered = inside.reduce((sum, seg) => sum + (seg.end - seg.start), 0) >= s.end - s.start - EPS;
    return !(covered && inside.every((seg) => seg.removed));
  })());
}

function removeRange(file, from, to) {
  sliceAt(file, from, to);
  for (const seg of segmentsOf(file)) if (within(seg, from, to)) file.removed.add(seg.start);
}

function acceptSuggestions(file, list) {
  if (!list.length) return;
  record(file);
  for (const s of list) removeRange(file, s.start, s.end);
  if (list.length === 1) flashSnap(t('suggest.accepted', { from: formatTime(list[0].start), to: formatTime(list[0].end) }));
  render();
}

function dismissSuggestion(file, s) {
  file.dismissed.add(suggestionKey(s));
  render();
}

async function findSuggestions() {
  const file = state.active;
  if (!file || state.busy || state.analyzing) return;
  if (!file.keyframes.length) {
    flashSnap(t('scan.progress', { percent: Math.round((file.scanFraction || 0) * 100) }));
    return;
  }
  video.pause();
  stopReverse();
  state.analyzing = true;
  showModal({
    title: t('suggest.title'),
    detail: t('suggest.detail'),
    progress: 0,
    secondary: { label: t('common.cancel'), action: () => window.cuts.cancelAnalyze() },
  });
  const result = await window.cuts.analyze(file.id);
  state.analyzing = false;
  if (result.cancelled) {
    hideModal();
    return;
  }
  if (!result.ok) {
    showModal({ title: t('suggest.failed'), detail: result.error, primary: { label: t('common.ok'), action: hideModal } });
    return;
  }
  hideModal();
  file.suggestions = result.suggestions;
  file.analyzed = true;
  render();
  flashSnap(file.visibleSuggestions.length ? t('suggest.found', { count: file.visibleSuggestions.length }) : t('suggest.none'));
}

window.cuts.onAnalyzeProgress(({ id, fraction }) => {
  if (state.analyzing && state.active?.id === id) $('modal-fill').style.width = `${fraction * 100}%`;
});

// ---- In and out marks ----
// I and O mark the nearest keyframe (the current frame with smart cut on). Once both are set, only the range
// between them is kept: one undo step that slices and removes the rest.

function markTimes(file, which) {
  // Out can also be the very end of the file.
  return which === 'out' ? [...file.keyframes, file.duration] : file.keyframes;
}

function nearestOf(times, time) {
  return times.reduce((best, k) => (Math.abs(k - time) < Math.abs(best - time) ? k : best), times[0]);
}

function setMark(which) {
  const file = state.active;
  if (!file) return;
  if (!file.keyframes.length) {
    flashSnap(t('scan.progress', { percent: Math.round((file.scanFraction || 0) * 100) }));
    return;
  }
  const point = smartOn(file) ? snapPoint(file, video.currentTime) : nearestOf(markTimes(file, which), video.currentTime);
  const previous = { ...file.marks };
  record(file);
  file.marks = { ...file.marks, [which]: point };
  const other = which === 'in' ? 'out' : 'in';
  if (file.marks.in !== null && file.marks.out !== null && file.marks.in >= file.marks.out) file.marks[other] = null;
  const { in: from, out: to } = file.marks;
  if (from !== null && to !== null) {
    keepRange(file, from, to, previous);
    flashSnap(t('mark.kept', { from: formatTime(from), to: formatTime(to) }));
  } else {
    flashSnap(t(which === 'in' ? 'mark.in' : 'mark.out', { time: formatTime(point) }));
  }
  render();
}

function keepRange(file, from, to, previous) {
  sliceAt(file, from, to);
  const before = previous.in !== null && previous.out !== null ? previous : null;
  for (const seg of segmentsOf(file)) {
    if (seg.end <= from + EPS || seg.start >= to - EPS) file.removed.add(seg.start);
    // Moving an edge outward brings back what the last keep removed.
    else if (before && !within(seg, before.in, before.out)) file.removed.delete(seg.start);
  }
}

function clearMarks() {
  const file = state.active;
  if (!file || (file.marks.in === null && file.marks.out === null)) return;
  record(file);
  file.marks = { in: null, out: null };
  flashSnap(t('mark.cleared'));
  render();
}

// ---- Loading files ----

async function openPaths(paths) {
  if (!paths.length || state.busy) return [];
  const known = new Set(state.files.map((f) => f.path));
  // DJI numbers split recordings in order, so name order is recording order.
  const fresh = paths.filter((p) => !known.has(p)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!fresh.length) return [];
  showModal({ title: t('load.title'), detail: t('load.finding'), progress: 0 });
  // Files load a few at a time, then join the list in name order.
  const results = new Array(fresh.length);
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < fresh.length) {
      const index = next++;
      results[index] = await window.cuts.loadFile(fresh[index]);
      done++;
      $('modal-fill').style.width = `${(done / fresh.length) * 100}%`;
      if (fresh.length > 1) $('modal-title').textContent = t('load.titleN', { index: done, total: fresh.length });
    }
  };
  await Promise.all(Array.from({ length: Math.min(LOAD_WORKERS, fresh.length) }, worker));
  const failures = [];
  const loaded = [];
  let firstLoaded = null;
  for (const result of results) {
    if (!result.ok) {
      failures.push(`${result.name}: ${result.error}`);
      continue;
    }
    const item = {
      ...result.file,
      cuts: [],
      removed: new Set(),
      thumbs: [],
      motion: null,
      wave: null,
      suggestions: null,
      visibleSuggestions: [],
      dismissed: new Set(),
      marks: { in: null, out: null },
    };
    state.files.push(item);
    loaded.push(item);
    firstLoaded ??= item;
  }
  hideModal();
  if (firstLoaded) activate(firstLoaded);
  render();
  if (failures.length) {
    showModal({ title: t('load.failedTitle'), detail: failures.join('\n'), primary: { label: t('common.ok'), action: hideModal } });
  }
  return loaded;
}

function fileNote(file) {
  if (file.scanError) return { key: 'scan.failed', params: { error: file.scanError } };
  if (state.options.smart && !file.smart && file.keyframes.length) return { key: 'smart.unsupported' };
  // A smart cut re-encodes the frames an open-GOP slice would lose.
  if (file.lossyCuts && !smartOn(file)) return { key: 'note.lossyCuts' };
  return null;
}

function activate(file) {
  state.active = file;
  video.pause();
  stopReverse();
  video.playbackRate = state.speed;
  timeline.reset();
  timeline.thumbs = file.thumbs;
  timeline.lanes = { motion: file.motion, wave: file.wave };
  loadLanes(file);
  const fnote = fileNote(file);
  setNote(fnote?.key ?? null, fnote?.params);
  if (file.proxySrc) showProxyNote();
  video.src = file.proxySrc || file.src;
  loadThumbs(file);
  render();
}

// Motion map and waveform for the timeline, streamed as events.
function loadLanes(file) {
  if (file.lanesStarted) return;
  file.lanesStarted = true;
  window.cuts.lanes(file.id);
}

window.cuts.onMotion(({ id, step, values }) => {
  const file = state.files.find((f) => f.id === id);
  if (!file) return;
  file.motion = { step, values };
  if (file === state.active) {
    timeline.lanes = { motion: file.motion, wave: file.wave };
    timeline.invalidate();
  }
});

function decodeBase64(data) {
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

window.cuts.onWave(({ id, step, count, offset, data, done }) => {
  const file = state.files.find((f) => f.id === id);
  if (!file) return;
  if (!file.wave || file.wave.count !== count) file.wave = { step, count, peaks: new Uint8Array(count), version: 0 };
  file.wave.peaks.set(decodeBase64(data).subarray(0, count - offset), offset);
  file.wave.version++;
  file.wave.done = done;
  if (file === state.active) {
    timeline.lanes = { motion: file.motion, wave: file.wave };
    timeline.invalidate();
  }
});

// The main process streams thumbnails back as 'thumb' events.
function loadThumbs(file) {
  if (file.thumbsStarted) return;
  file.thumbsStarted = true;
  window.cuts.thumbnails(file.id);
}

window.cuts.onThumb(async ({ id, time, url }) => {
  const file = state.files.find((f) => f.id === id);
  if (!file) return;
  const image = new Image();
  image.src = url;
  if (!(await image.decode().then(() => true, () => false))) return;
  file.thumbs.push({ time, image });
  if (file === state.active) timeline.invalidate();
});

// Background keyframe scan (formats without a frame index).
window.cuts.onLoadProgress(({ id, fraction }) => {
  const file = state.files.find((f) => f.id === id);
  if (!file) return;
  file.scanFraction = fraction;
  renderMedia();
  if (file === state.active) {
    shown.snap = undefined;
    updatePlayhead();
  }
});

window.cuts.onKeyframes((update) => {
  const file = state.files.find((f) => f.id === update.id);
  if (!file) return;
  file.scanning = false;
  if (update.error) file.scanError = update.error;
  else Object.assign(file, { keyframes: update.keyframes, lossyCuts: update.lossyCuts });
  if (file === state.active) {
    const fnote = fileNote(file);
    if (fnote || note?.key?.startsWith('scan.')) setNote(fnote?.key ?? null, fnote?.params);
  }
  render();
});

async function closeFile(file) {
  const index = state.files.indexOf(file);
  state.files.splice(index, 1);
  state.undo = state.undo.filter((e) => e.file !== file);
  state.redo = state.redo.filter((e) => e.file !== file);
  await window.cuts.closeFile(file.id);
  if (state.active === file) {
    const next = state.files[index] || state.files[index - 1];
    if (next) {
      activate(next);
    } else {
      state.active = null;
      video.removeAttribute('src');
      video.load();
    }
  }
  render();
}

function moveFile(file, delta) {
  const from = state.files.indexOf(file);
  const to = from + delta;
  if (to < 0 || to >= state.files.length) return;
  state.files.splice(from, 1);
  state.files.splice(to, 0, file);
  render();
}

// ---- Preview ----

// Some codecs, such as 10-bit H.265, don't decode on every PC. When that
// happens the preview falls back to a small stand-in. Exports still use the
// original file.
async function usePreviewProxy(file) {
  if (file.proxySrc || file.proxyFailed || file !== state.active || file.proxyBusy) return;
  file.proxyBusy = true;
  setNote('proxy.preparing');
  const result = await window.cuts.makeProxy(file.id);
  file.proxyBusy = false;
  if (!result.ok) {
    file.proxyFailed = true;
    if (file === state.active) setNote('proxy.unavailable');
    return;
  }
  file.proxySrc = result.src;
  if (file === state.active) {
    const time = video.currentTime;
    video.src = file.proxySrc;
    video.currentTime = time;
    showProxyNote();
  }
}

function showProxyNote() {
  setNote('proxy.lowRes');
}

window.cuts.onProxyProgress(({ id, fraction }) => {
  if (state.active?.id === id && !state.active.proxySrc) {
    setNote('proxy.preparingPct', { percent: Math.round(fraction * 100) });
  }
});

video.addEventListener('error', () => {
  if (state.active && video.getAttribute('src')) usePreviewProxy(state.active);
});
video.addEventListener('loadeddata', () => {
  // Some files report success but only their audio will actually play.
  if (state.active && !video.videoWidth) usePreviewProxy(state.active);
  timeline.invalidate();
});

function seek(time) {
  stopReverse();
  video.currentTime = Math.max(0, Math.min(time, state.active?.duration ?? 0));
  updatePlayhead();
}

function stepKeyframe(direction) {
  const file = state.active;
  if (!file) return;
  const time = video.currentTime;
  const keys = file.keyframes;
  const target = direction > 0
    ? keys.find((k) => k > time + 1e-3)
    : [...keys].reverse().find((k) => k < time - 1e-3);
  if (target !== undefined) seek(target);
}

function togglePlay() {
  if (!state.active) return;
  if (reverse) {
    stopReverse();
    return;
  }
  if (video.paused) {
    video.playbackRate = state.speed;
    video.play().catch(() => {});
  } else {
    video.pause();
  }
}

// ---- Shuttle (J, K, L) and speed ----
// <video> can't play backward, so J steps the playhead back in small seeks,
// each one waiting for the last to land, skipping removed sections.

const SPEEDS = [0.25, 0.5, 1, 1.5, 2, 4];
const SHUTTLE_MAX = 8;
let reverse = null; // { rate, last } while shuttling backward.

const speedText = (speed) => `${speed.toLocaleString(i18n.getLang())}×`;

function stopReverse() {
  reverse = null;
}

function shuttleForward() {
  if (!state.active) return;
  if (reverse || video.paused) {
    stopReverse();
    video.playbackRate = state.speed;
    video.play().catch(() => {});
  } else {
    video.playbackRate = Math.min(SHUTTLE_MAX, Math.max(1, video.playbackRate) * 2);
  }
  flashSnap(t('shuttle.speed', { speed: speedText(video.playbackRate) }));
}

function shuttleStop() {
  if (!state.active) return;
  stopReverse();
  video.pause();
  video.playbackRate = state.speed;
}

function shuttleBack() {
  if (!state.active) return;
  if (!video.paused) video.pause();
  reverse = reverse
    ? { ...reverse, rate: Math.min(SHUTTLE_MAX, reverse.rate * 2) }
    : { rate: Math.max(1, state.speed), last: performance.now() };
  flashSnap(t('shuttle.reverse', { speed: speedText(reverse.rate) }));
}

function reverseTick(now) {
  const file = state.active;
  if (!reverse || !file) return;
  const dt = Math.min(0.25, (now - reverse.last) / 1000);
  if (video.seeking) return; // Let the last seek land; time keeps accruing.
  reverse.last = now;
  let target = video.currentTime - dt * reverse.rate;
  const segments = segmentsOf(file);
  const seg = segments.find((s) => target >= s.start && target < s.end);
  if (seg?.removed) {
    const prev = [...segments].reverse().find((s) => s.end <= seg.start + EPS && !s.removed);
    if (!prev) {
      // Nothing kept before this: stop on the first kept frame.
      video.currentTime = seg.end;
      stopReverse();
      updatePlayhead();
      return;
    }
    target = prev.end - 1 / file.fps;
  }
  if (target <= 0) {
    video.currentTime = 0;
    stopReverse();
  } else {
    video.currentTime = target;
  }
  updatePlayhead();
  timeline.follow(video.currentTime);
}

function setSpeed(speed) {
  state.speed = speed;
  video.playbackRate = speed;
  $('speed').value = String(speed);
}

function renderSpeedOptions() {
  $('speed').replaceChildren(...SPEEDS.map((speed) => {
    const option = el('option', '', speedText(speed));
    option.value = String(speed);
    return option;
  }));
  $('speed').value = String(state.speed);
}

// Playback skips removed sections, so you watch what the export will contain.
function playbackTick(now) {
  const file = state.active;
  if (reverse) reverseTick(now);
  if (file && !video.paused) {
    const seg = currentSegment(file);
    if (seg.removed) {
      const next = segmentsOf(file).find((s) => s.start >= seg.end && !s.removed);
      if (next) video.currentTime = next.start;
      else video.pause();
    }
    updatePlayhead();
    timeline.follow(video.currentTime);
  }
  requestAnimationFrame(playbackTick);
}
requestAnimationFrame(playbackTick);

video.addEventListener('play', renderPlayIcon);
video.addEventListener('pause', renderPlayIcon);
video.addEventListener('seeked', updatePlayhead);
video.addEventListener('timeupdate', updatePlayhead);

function renderPlayIcon() {
  $('play-icon').innerHTML = video.paused
    ? '<path d="M4 2l10 6-10 6z"/>'
    : '<path d="M3 2h4v12H3zM9 2h4v12H9z"/>';
}

// ---- Rendering ----

function formatTime(seconds) {
  const safe = Math.max(0, seconds || 0);
  const h = Math.floor(safe / 3600);
  const m = Math.floor(safe / 60) % 60;
  const s = Math.floor(safe) % 60;
  const hundredths = Math.floor((safe % 1) * 100);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(hundredths)}`;
}

function formatLength(seconds) {
  const safe = Math.round(seconds);
  const h = Math.floor(safe / 3600);
  const m = Math.floor(safe / 60) % 60;
  const s = safe % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function formatSize(bytes) {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Runs every animation frame during playback, so the DOM is only touched when
// what it shows has changed. render() clears the cache to force a refresh.
let shown = {};
function updatePlayhead() {
  const file = state.active;
  const time = formatTime(video.currentTime);
  if (shown.time !== time) $('time').textContent = time;
  shown.time = time;
  if (file) {
    const seg = currentSegment(file);
    const snap = snapPoint(file, video.currentTime);
    const segKey = `${file.id}:${seg.start}:${seg.removed}`;
    if (shown.segKey !== segKey) {
      $('toggle-label').textContent = seg.removed ? t('tool.restore') : t('tool.remove');
      document.querySelectorAll('.clip-item').forEach((node) => {
        node.classList.toggle('current', node.dataset.id === file.id && Number(node.dataset.start) === seg.start);
      });
      shown.segKey = segKey;
    }
    const current = file.visibleSuggestions.find((s) => video.currentTime >= s.start && video.currentTime < s.end);
    const suggestKey = current ? String(current.start) : '';
    if (shown.suggestKey !== suggestKey) {
      document.querySelectorAll('.suggest-item').forEach((node) => node.classList.toggle('current', node.dataset.start === suggestKey));
      shown.suggestKey = suggestKey;
    }
    const reencoded = smartOn(file) && file.keyframes.length ? framesToKeyframe(file, snap) : 0;
    const snapKey = `${snap}:${reencoded}`;
    if (shown.snap !== snapKey && !snapTimer) {
      $('snap-note').textContent = !file.keyframes.length
        ? t('scan.progress', { percent: Math.round((file.scanFraction || 0) * 100) })
        : reencoded ? t('tool.sliceExact', { time: formatTime(snap), count: reencoded })
          : t('tool.sliceLands', { time: formatTime(snap) });
      shown.snap = snapKey;
    }
  }
  timeline.invalidate();
}

let snapTimer = null;
function flashSnap(message) {
  $('snap-note').textContent = message;
  clearTimeout(snapTimer);
  snapTimer = setTimeout(() => {
    snapTimer = null;
    shown.snap = undefined;
    updatePlayhead();
  }, 1800);
}

function renderMedia() {
  const list = $('media-list');
  list.replaceChildren(...state.files.map((file, index) => {
    const item = el('li', `media-item${file === state.active ? ' active' : ''}`);
    item.title = file.path;
    item.append(el('span', 'name', file.name));
    const codec = { h264: 'H.264', hevc: 'H.265' }[file.videoCodec] || file.videoCodec.toUpperCase();
    const scan = file.scanning ? ` · ${t('scan.short', { percent: Math.round((file.scanFraction || 0) * 100) })}` : '';
    item.append(el('span', 'sub', `${formatLength(file.duration)} · ${file.height}p · ${codec}${scan}`));
    const actions = el('span', 'media-actions');
    const action = (label, title, handler, disabled) => {
      const button = el('button', '', label);
      button.title = title;
      button.setAttribute('aria-label', title);
      button.disabled = !!disabled;
      button.addEventListener('click', (e) => {
        e.stopPropagation();
        handler();
      });
      actions.append(button);
    };
    action('↑', t('media.moveUp'), () => moveFile(file, -1), index === 0);
    action('↓', t('media.moveDown'), () => moveFile(file, 1), index === state.files.length - 1);
    action('×', t('media.close'), () => closeFile(file));
    item.append(actions);
    item.addEventListener('click', () => {
      if (file !== state.active) activate(file);
    });
    return item;
  }));
  $('media-empty').hidden = state.files.length > 0;
}

function renderClips() {
  const clips = allClips();
  const multi = state.files.length > 1;
  $('clip-count').textContent = clips.length ? String(clips.length) : '';
  $('clip-list').replaceChildren(...clips.map((clip, i) => {
    const item = el('li', 'clip-item');
    item.dataset.id = clip.file.id;
    item.dataset.start = String(clip.start);
    item.append(el('span', 'num', String(i + 1)));
    const range = el('span', 'range', `${formatTime(clip.start)} – ${formatTime(clip.end)}`);
    if (multi) range.append(el('span', 'source', clip.file.name));
    item.append(range);
    item.append(el('span', 'len', formatLength(clip.end - clip.start)));
    item.addEventListener('click', () => {
      if (clip.file !== state.active) activate(clip.file);
      seek(clip.start);
    });
    return item;
  }));
  const edited = state.files.some((f) => f.cuts.length || f.removed.size);
  $('clip-empty').hidden = edited || !state.files.length;
  $('export').disabled = !clips.length || !!$('join-problem').dataset.blocking;
  $('export').textContent = !clips.length ? t('export.button')
    : exportMode() === 'join' ? t('export.asOne')
      : clips.length === 1 ? t('export.oneClip') : t('export.nClips', { count: clips.length });
}

const exportMode = () => document.querySelector('input[name="mode"]:checked').value;

function renderSuggestions() {
  const file = state.active;
  for (const f of state.files) refreshSuggestions(f);
  const list = file?.visibleSuggestions ?? [];
  $('suggest-box').hidden = !list.length;
  $('suggest-count').textContent = list.length ? String(list.length) : '';
  $('suggest-list').replaceChildren(...list.map((s) => {
    const item = el('li', 'suggest-item');
    item.dataset.start = String(s.start);
    const label = el('span', 'label');
    label.append(el('span', 'kinds', s.kinds.map((k) => t(`suggest.kind.${k}`)).join(' · ')));
    label.append(el('span', 'range', `${formatTime(s.start)} – ${formatTime(s.end)} · ${formatLength(s.end - s.start)}`));
    item.append(label);
    const button = (text, cls, title, handler) => {
      const node = el('button', cls, text);
      node.title = title;
      node.setAttribute('aria-label', title);
      node.addEventListener('click', (e) => {
        e.stopPropagation();
        node.blur();
        handler();
      });
      item.append(node);
    };
    button('✓', 'accept', t('suggest.accept'), () => acceptSuggestions(file, [s]));
    button('×', 'dismiss', t('suggest.dismiss'), () => dismissSuggestion(file, s));
    item.addEventListener('click', () => seek(s.start));
    return item;
  }));
}

// ---- Export options ----

const MP4_FAMILY = /\.(mp4|mov|m4v|3gp)$/i;
const outputIsMp4 = (file) => {
  const { container } = state.options;
  return container === 'mp4' || (container === 'keep' && MP4_FAMILY.test(file.path));
};

// The options the engine gets: rotation only where it can be stored,
// chapters only for joins.
function exportOptions() {
  const { container, rotation, chapters, mute, smart } = state.options;
  const files = [...new Set(allClips().map((c) => c.file))];
  return {
    container,
    mute,
    smart,
    rotation: files.every(outputIsMp4) ? rotation : null,
    chapters: exportMode() === 'join' ? chapters : 'none',
  };
}

function renderOptions() {
  const { container, rotation, chapters, mute } = state.options;
  const files = [...new Set(allClips().map((c) => c.file))];
  const rotatable = !files.length || files.every(outputIsMp4);
  $('opt-container').value = container;
  $('opt-rotation').value = rotation === null ? '' : String(rotation);
  $('opt-rotation').disabled = !rotatable;
  $('opt-rotation-label').title = rotatable ? t('opts.rotationTip') : t('opts.rotationNeedsMp4');
  $('opt-chapters').value = chapters;
  $('opt-chapters').disabled = exportMode() !== 'join';
  $('opt-mute').checked = mute;
  $('opt-smart').checked = state.options.smart;
  const used = exportOptions();
  const active = [used.container !== 'keep', used.rotation !== null, used.chapters !== 'none', used.mute, used.smart].filter(Boolean).length;
  $('options-active').textContent = active ? t('opts.active', { count: active }) : '';
}

function readOptions() {
  const rotation = $('opt-rotation').value;
  state.options = {
    container: $('opt-container').value,
    rotation: rotation === '' ? null : Number(rotation),
    chapters: $('opt-chapters').value,
    mute: $('opt-mute').checked,
    smart: $('opt-smart').checked,
  };
  if (state.active) {
    const fnote = fileNote(state.active);
    if (fnote || ['smart.unsupported', 'note.lossyCuts'].includes(note?.key)) setNote(fnote?.key ?? null, fnote?.params);
  }
  render();
}

// Whether the export can run depends only on its files, mode and options, so
// the answer is cached per combination. A reply for a combination that is no
// longer current is ignored, so a slow reply can't leave Export wrong.
const joinCache = new Map();
let joinKey = '';
async function renderJoinState() {
  const problemBox = $('join-problem');
  const ids = [...new Set(allClips().map((c) => c.file.id))];
  const job = { ids, mode: exportMode(), options: exportOptions() };
  const key = JSON.stringify(job);
  joinKey = key;
  if (ids.length && !joinCache.has(key)) {
    const reply = await window.cuts.exportProblem(job);
    joinCache.set(key, reply);
    if (joinKey !== key) return;
  }
  let problem = ids.length ? joinCache.get(key) : null;
  const off = state.options.smart ? 0 : offKeyframeCount();
  if (off) problem = { reason: t('smart.offKeyframes', { count: off }), snap: true };
  const blocking = !!problem;
  problemBox.hidden = !blocking;
  problemBox.textContent = !blocking ? '' : problem.join ? t('clips.joinBlocked', { reason: problem.reason }) : problem.reason;
  if (problem?.snap) {
    const button = el('button', 'snap-button', t('smart.snap'));
    button.addEventListener('click', snapToKeyframes);
    problemBox.append(' ', button);
  }
  if (blocking) problemBox.dataset.blocking = '1';
  else delete problemBox.dataset.blocking;
  $('export').disabled = !allClips().length || blocking;
}

function renderHeader() {
  const file = state.active;
  $('file-meta').textContent = file
    ? `${file.width}×${file.height} · ${file.fps.toFixed(file.fps % 1 ? 2 : 0)} fps · ${file.pixFmt.includes('10') ? `${t('file.bitDepth')} · ` : ''}${file.bitRate ? `${Math.round(file.bitRate / 1e6)} Mbps · ` : ''}${formatSize(file.size)}`
    : '';
  $('duration').textContent = formatTime(file?.duration ?? 0);
  $('empty').hidden = state.files.length > 0;
  const has = !!file;
  for (const id of ['play', 'prev-key', 'next-key', 'slice', 'toggle', 'zoom-in', 'zoom-out', 'speed', 'suggest']) $(id).disabled = !has;
  $('merge').disabled = !file?.cuts.length;
  $('split').disabled = !has;
  $('undo').disabled = !state.undo.length;
  $('redo').disabled = !state.redo.length;
  if (!has) $('snap-note').textContent = '';
  const folder = state.outDir;
  $('folder-name').textContent = folder ? folder.split(/[\\/]/).filter(Boolean).pop() : t('clips.sameAsSource');
  $('folder').title = folder || t('clips.folderTip');
}

function render() {
  shown = {};
  renderSuggestions();
  renderMedia();
  renderClips();
  renderHeader();
  renderOptions();
  renderJoinState();
  updatePlayhead();
  scheduleSave();
}

// ---- Modal ----

let modalKeyHandler = null;

function showModal({ title, detail = '', progress, primary, secondary, files = [], badge = null, body = [] }) {
  $('modal').hidden = false;
  $('modal-title').textContent = title;
  $('modal-detail').textContent = detail;
  $('modal-detail').style.whiteSpace = 'pre-line';
  $('modal-detail').hidden = !detail;
  $('modal-badge').hidden = !badge;
  $('modal-badge').className = `badge ${badge?.kind ?? ''}`;
  $('modal-badge').replaceChildren(...(badge ? [badge.text, ...(badge.note ? [el('small', '', badge.note)] : [])] : []));
  $('modal-body').replaceChildren(...body);
  $('modal-bar').hidden = progress === undefined;
  if (progress !== undefined) $('modal-fill').style.width = `${progress * 100}%`;
  $('modal-files').replaceChildren(...files.map((f) => {
    const name = f.split(/[\\/]/).pop();
    const row = el('li', '', name);
    row.title = f;
    return row;
  }));
  const wire = (button, config) => {
    button.hidden = !config;
    button.onclick = config ? config.action : null;
    if (config) button.textContent = config.label;
  };
  wire($('modal-primary'), primary);
  wire($('modal-secondary'), secondary);
  modalKeyHandler = primary?.action ?? secondary?.action ?? null;
  (primary ? $('modal-primary') : $('modal-secondary')).focus?.();
}

function hideModal() {
  $('modal').hidden = true;
  modalKeyHandler = null;
}

window.cuts.onExportProgress(({ fraction, clip, clips, stage }) => {
  $('modal-fill').style.width = `${fraction * 100}%`;
  $('modal-detail').textContent = stage === 'verify' ? t('export.verifying')
    : stage === 'join' ? t('export.joining') : t('export.copying', { clip, clips });
});

// The result of the frame check, as shown in the export-done modal.
function verifyBadge(verified) {
  if (!verified || verified.skipped) return { kind: 'muted', text: t('verify.skipped') };
  if (verified.error) return { kind: 'warn', text: t('verify.failed', { error: verified.error }) };
  const counts = { identical: verified.identical, frames: verified.frames, reencoded: verified.reencoded };
  const smart = verified.reencoded > 0;
  if (!verified.ok) return { kind: 'warn', text: t(smart ? 'verify.mismatchSmart' : 'verify.mismatch', counts) };
  return {
    kind: 'ok',
    text: t(smart ? 'verify.okSmart' : 'verify.ok', counts),
    note: verified.headersAdded ? t('verify.headers', { count: verified.headersAdded }) : null,
  };
}

// ---- Export ----

function parentDir(file) {
  return file.replace(/[\\/][^\\/]*$/, '');
}

async function runExport() {
  const clips = allClips();
  if (!clips.length || state.busy || state.analyzing || $('export').disabled) return;
  video.pause();
  stopReverse();
  state.busy = true;
  const outDir = state.outDir || parentDir(clips[0].file.path);
  showModal({
    title: t('export.title'),
    detail: t('export.starting'),
    progress: 0,
    secondary: { label: t('common.cancel'), action: () => window.cuts.cancelExport() },
  });
  const result = await window.cuts.exportClips({
    clips: clips.map((c) => ({ id: c.file.id, start: c.start, end: c.end })),
    mode: exportMode(),
    outDir,
    options: exportOptions(),
  });
  state.busy = false;
  if (result.ok) {
    const count = result.files.length;
    const dropped = clips.some((c) => c.file.droppedStreams);
    // A smart cut re-encodes frames around off-keyframe cuts; say so unless
    // the verifier proved none were.
    const v = result.verified;
    const reencoded = v && !v.skipped && !v.error ? v.reencoded > 0 : exportOptions().smart;
    showModal({
      title: count === 1 ? t('export.readyOne') : t('export.readyN', { count }),
      detail: `${t(reencoded ? 'export.keptSmart' : 'export.kept')}${dropped ? `\n${t('export.telemetry')}` : ''}`,
      badge: verifyBadge(result.verified),
      files: result.files,
      primary: { label: t('export.show'), action: () => { window.cuts.reveal(result.files[0]); hideModal(); } },
      secondary: { label: t('common.close'), action: hideModal },
    });
  } else if (result.cancelled) {
    hideModal();
  } else {
    showModal({ title: t('export.failed'), detail: result.error, primary: { label: t('common.ok'), action: hideModal } });
  }
}

// ---- Split by length or size ----

const SPLIT_UNITS = { seconds: 1, minutes: 60, mb: 1e6, gb: 1e9 };
const SPLIT_PRESETS = [
  { value: 60, unit: 'seconds', label: () => t('split.presetSeconds', { n: 60 }) },
  { value: 4, unit: 'gb', label: () => t('split.presetGB', { n: 4 }) },
  { value: 25, unit: 'mb', label: () => t('split.presetMB', { n: 25 }) },
];
let lastSplit = { value: 60, unit: 'seconds' };

function openSplit() {
  const file = state.active;
  if (!file || state.busy) return;
  if (!file.keyframes.length) {
    flashSnap(t('scan.progress', { percent: Math.round((file.scanFraction || 0) * 100) }));
    return;
  }
  const amount = el('input');
  Object.assign(amount, { type: 'number', min: '0', step: 'any', id: 'split-amount', value: String(lastSplit.value) });
  const unit = el('select');
  unit.id = 'split-unit';
  unit.append(...[['seconds', 'split.unitSeconds'], ['minutes', 'split.unitMinutes'], ['mb', 'split.unitMB'], ['gb', 'split.unitGB']].map(([value, key]) => {
    const option = el('option', '', t(key));
    option.value = value;
    return option;
  }));
  unit.value = lastSplit.unit;
  const presets = el('div', 'presets');
  const mark = () => presets.querySelectorAll('button').forEach((b, i) => {
    b.classList.toggle('chosen', Number(amount.value) === SPLIT_PRESETS[i].value && unit.value === SPLIT_PRESETS[i].unit);
  });
  presets.append(...SPLIT_PRESETS.map((preset) => {
    const button = el('button', '', preset.label());
    button.type = 'button';
    button.addEventListener('click', () => {
      amount.value = String(preset.value);
      unit.value = preset.unit;
      mark();
    });
    return button;
  }));
  const custom = el('label', 'custom-limit');
  custom.append(el('span', '', t('split.custom')), amount, unit);
  amount.addEventListener('input', mark);
  unit.addEventListener('change', mark);
  mark();
  showModal({
    title: t('split.title'),
    detail: t('split.detail', { name: file.name }),
    body: [presets, custom],
    primary: { label: t('split.apply'), action: () => applySplit(file, Number(amount.value), unit.value) },
    secondary: { label: t('common.cancel'), action: hideModal },
  });
  amount.focus();
  amount.select();
}

async function applySplit(file, value, unit) {
  if (!(value > 0)) {
    $('modal-detail').textContent = t('split.invalid');
    return;
  }
  lastSplit = { value, unit };
  const amount = value * SPLIT_UNITS[unit];
  const limit = unit === 'seconds' || unit === 'minutes' ? { seconds: amount } : { bytes: amount };
  const ranges = segmentsOf(file).filter((s) => !s.removed).map((s) => [s.start, s.end]);
  const result = await window.cuts.splitPoints({ id: file.id, ranges, ...limit });
  if (!result.ok) {
    showModal({ title: t('split.title'), detail: result.error, primary: { label: t('common.ok'), action: hideModal } });
    return;
  }
  hideModal();
  const added = result.cuts.filter((c) => !file.cuts.includes(c));
  if (added.length) {
    record(file);
    file.cuts = [...file.cuts, ...added].sort((a, b) => a - b);
    render();
  }
  const message = added.length ? t('split.done', { count: added.length }) : t('split.none');
  const notes = [result.over ? t('split.over', { count: result.over }) : '', limit.bytes && result.estimated ? t('split.estimated') : ''].filter(Boolean);
  if (notes.length) showModal({ title: message, detail: notes.join('\n'), primary: { label: t('common.ok'), action: hideModal } });
  else flashSnap(message);
}

// ---- Autosave and crash recovery ----
// Every edit saves the session in the main process (debounced). Saving
// starts only once a pending session has been restored or declined, so the
// session from a crash is never overwritten by an empty one.

let sessionReady = false;
let saveTimer = null;
function scheduleSave() {
  if (!sessionReady) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    window.cuts.saveSession({
      files: state.files.map((f) => ({
        id: f.id, cuts: f.cuts, removed: [...f.removed], marks: f.marks, dismissed: [...f.dismissed], analyzed: !!f.analyzed,
      })),
      speed: state.speed,
      active: state.active?.id ?? null,
      mode: exportMode(),
      options: state.options,
      outDir: state.outDir,
      lang: i18n.getLang(),
    });
  }, 300);
}

const baseName = (p) => p.split(/[\\/]/).pop();

function offerRestore(pending) {
  return new Promise((resolve) => {
    const skipped = pending.skipped.map((s) => t(s.reason === 'missing' ? 'session.missing' : 'session.changed', { name: baseName(s.path) }));
    const done = () => {
      hideModal();
      resolve();
    };
    if (!pending.files.length) {
      showModal({ title: t('session.title'), detail: [t('session.nothing'), ...skipped].join('\n'), primary: { label: t('common.ok'), action: done } });
      return;
    }
    showModal({
      title: t('session.title'),
      detail: [t('session.detail'), ...(skipped.length ? ['', t('session.skipped'), ...skipped] : [])].join('\n'),
      files: pending.files.map((f) => f.path),
      primary: { label: t('session.restore'), action: () => { hideModal(); restoreSession(pending).finally(resolve); } },
      secondary: { label: t('session.discard'), action: done },
    });
  });
}

async function restoreSession(saved) {
  if (saved.lang && saved.lang !== i18n.getLang()) await setLanguage(saved.lang);
  const mode = document.querySelector(`input[name="mode"][value="${saved.mode}"]`);
  if (mode) mode.checked = true;
  if (saved.options) state.options = { ...state.options, ...saved.options };
  state.outDir = saved.outDir ?? null;
  await openPaths(saved.files.map((f) => f.path));
  const order = saved.files.map((f) => f.path);
  for (const item of saved.files) {
    const file = state.files.find((f) => f.path === item.path);
    if (!file) continue;
    file.cuts = [...item.cuts];
    file.removed = new Set(item.removed);
    if (item.marks) file.marks = { in: item.marks.in ?? null, out: item.marks.out ?? null };
    file.dismissed = new Set(item.dismissed || []);
    // Suggestions come back from the cached analysis, without decoding again.
    if (item.analyzed) {
      const suggestions = await window.cuts.cachedSuggestions(file.id);
      if (suggestions) Object.assign(file, { suggestions, analyzed: true });
    }
  }
  if (SPEEDS.includes(saved.speed)) setSpeed(saved.speed);
  state.files.sort((a, b) => order.indexOf(a.path) - order.indexOf(b.path));
  const active = state.files.find((f) => f.path === saved.active);
  if (active && active !== state.active) activate(active);
  render();
}

// ---- Input ----

async function chooseFiles() {
  openPaths(await window.cuts.openDialog());
}

$('open').addEventListener('click', chooseFiles);
$('open-empty').addEventListener('click', chooseFiles);
$('play').addEventListener('click', togglePlay);
$('prev-key').addEventListener('click', () => stepKeyframe(-1));
$('next-key').addEventListener('click', () => stepKeyframe(1));
$('slice').addEventListener('click', slice);
$('toggle').addEventListener('click', toggleCurrent);
$('merge').addEventListener('click', mergeNearest);
$('undo').addEventListener('click', () => restore(state.undo, state.redo));
$('redo').addEventListener('click', () => restore(state.redo, state.undo));
$('zoom-in').addEventListener('click', () => timeline.zoomBy(1.5, timeline.x(video.currentTime)));
$('zoom-out').addEventListener('click', () => timeline.zoomBy(1 / 1.5, timeline.x(video.currentTime)));
$('export').addEventListener('click', runExport);
$('about').addEventListener('click', async () => {
  if (state.busy) return;
  const { version, ffmpeg } = await window.cuts.about();
  showModal({
    title: t('about.title'),
    detail: t('about.detail', { version, ffmpeg }),
    primary: { label: t('common.close'), action: hideModal },
    secondary: { label: t('about.notices'), action: () => window.cuts.openNotices() },
  });
});
$('split').addEventListener('click', openSplit);
$('suggest').addEventListener('click', findSuggestions);
$('suggest-all').addEventListener('click', () => state.active && acceptSuggestions(state.active, state.active.visibleSuggestions));
$('speed').addEventListener('change', (e) => {
  setSpeed(Number(e.target.value));
  e.target.blur();
  scheduleSave();
});
for (const id of ['opt-container', 'opt-rotation', 'opt-chapters', 'opt-mute', 'opt-smart']) $(id).addEventListener('change', readOptions);
$('folder').addEventListener('click', async () => {
  const chosen = await window.cuts.pickFolder(state.outDir || (state.active && parentDir(state.active.path)) || undefined);
  if (chosen) {
    state.outDir = chosen;
    renderHeader();
    scheduleSave();
  }
});
document.querySelectorAll('input[name="mode"]').forEach((input) => input.addEventListener('change', render));

document.addEventListener('keydown', (e) => {
  if (!$('modal').hidden) {
    if (e.key === 'Enter' && modalKeyHandler && document.activeElement?.tagName !== 'BUTTON') modalKeyHandler();
    return;
  }
  const key = e.key.toLowerCase();
  if (e.ctrlKey) {
    if (key === 'o') chooseFiles();
    else if (key === 'e') runExport();
    else if (key === 'z' && !e.shiftKey) restore(state.undo, state.redo);
    else if (key === 'y' || (key === 'z' && e.shiftKey)) restore(state.redo, state.undo);
    else return;
    e.preventDefault();
    return;
  }
  const file = state.active;
  const frame = file ? 1 / file.fps : 0;
  const actions = {
    ' ': togglePlay,
    s: slice,
    x: toggleCurrent,
    delete: toggleCurrent,
    backspace: toggleCurrent,
    m: mergeNearest,
    j: shuttleBack,
    k: shuttleStop,
    l: shuttleForward,
    i: () => setMark('in'),
    o: () => setMark('out'),
    escape: clearMarks,
    arrowleft: () => file && seek(video.currentTime - (e.shiftKey ? 1 : frame)),
    arrowright: () => file && seek(video.currentTime + (e.shiftKey ? 1 : frame)),
    arrowup: () => stepKeyframe(-1),
    arrowdown: () => stepKeyframe(1),
    home: () => file && seek(0),
    end: () => file && seek(file.duration),
    '+': () => timeline.zoomBy(1.5, timeline.x(video.currentTime)),
    '=': () => timeline.zoomBy(1.5, timeline.x(video.currentTime)),
    '-': () => timeline.zoomBy(1 / 1.5, timeline.x(video.currentTime)),
  };
  if (!actions[key]) return;
  e.preventDefault();
  if (['BUTTON', 'SELECT'].includes(document.activeElement?.tagName)) document.activeElement.blur();
  actions[key]();
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  e.preventDefault();
  dragDepth++;
  $('drop-veil').hidden = false;
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $('drop-veil').hidden = true;
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('drop-veil').hidden = true;
  openPaths([...e.dataTransfer.files].map((f) => window.cuts.pathForFile(f)));
});

window.cuts.onOpenPaths(openPaths);

$('lang').replaceChildren(...i18n.LANGUAGES.map((code) => {
  const option = el('option', '', code.toUpperCase());
  option.value = code;
  option.title = (window.LOCALES[code] || {})['lang.name'] || code;
  return option;
}));
$('lang').addEventListener('change', (e) => setLanguage(e.target.value));

(async () => {
  const lang = readStoredLang() || (await window.cuts.systemLanguage()) || 'en';
  await setLanguage(lang, { save: false });
  const pending = await window.cuts.pendingSession();
  if (pending) await offerRestore(pending);
  sessionReady = true;
  scheduleSave();
})();
