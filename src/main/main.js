const { app, BrowserWindow, dialog, ipcMain, protocol, shell, Menu } = require('electron');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const engine = require('./engine');
const { Cache } = require('./cache');
const { SessionStore } = require('./session');
const i18n = require('../shared/i18n');
const { t } = i18n;

const VIDEO_EXTENSIONS = ['mp4', 'mov', 'm4v', 'mkv', 'avi', 'mts', 'm2ts', 'ts', 'webm'];

protocol.registerSchemesAsPrivileged([
  { scheme: 'cuts-media', privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true } },
]);

// id -> { info, cuts, playPath, abort, ready, scanning, thumbs }. The renderer
// only ever refers to files by id, and only files the user opened can be
// served or exported.
const library = new Map();
let cache = null;
let session = null;
let launchedWithFiles = false;
let rendererCrashed = false;
let win = null;
let exportAbort = null;
let exportRunning = null;
// Licence notices ship next to the app (extraResources) in a packaged build.
const noticesPath = () => path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname, '../..'), 'licenses', 'THIRD_PARTY_NOTICES.txt');
const proxyDir = () => path.join(app.getPath('temp'), `cuts-proxies-${process.pid}`);

// Launch flags for testing: --window=x,y,width,height places the window (for
// example on a second display), --profile=<dir> keeps settings, cache and the
// session in <dir> instead of the user's own.
const flag = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const windowBounds = (() => {
  const parts = (flag('window') || '').split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return {};
  const [x, y, width, height] = parts;
  return { x, y, width, height };
})();
if (flag('profile')) app.setPath('userData', path.resolve(flag('profile')));

function createWindow() {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    ...windowBounds,
    minWidth: 1040,
    minHeight: 680,
    show: false,
    backgroundColor: '#0b0b14',
    icon: path.join(__dirname, '../../assets/icon.ico'),
    title: 'Cuts',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0b0b14', symbolColor: '#b9b9cc', height: 44 },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.webContents.on('render-process-gone', () => { rendererCrashed = true; });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, '../renderer/index.html'));
}

function serveMedia(request) {
  const { hostname: id } = new URL(request.url);
  const entry = library.get(id);
  if (!entry) return new Response('Not found', { status: 404 });
  const file = entry.playPath;
  // The file can vanish while open, for example when a card is removed.
  let size;
  try {
    ({ size } = fs.statSync(file));
  } catch {
    return new Response('Not found', { status: 404 });
  }
  const headers = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes' };
  const range = /bytes=(\d*)-(\d*)/.exec(request.headers.get('range') || '');
  if (!range) {
    headers['Content-Length'] = String(size);
    return new Response(Readable.toWeb(fs.createReadStream(file)), { status: 200, headers });
  }
  const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
  const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
  if (start >= size) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
  headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  headers['Content-Length'] = String(end - start + 1);
  return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), { status: 206, headers });
}

// Progress events can arrive after the window has closed.
function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function publicFile(id, entry) {
  const { info, cuts } = entry;
  return {
    id,
    name: info.name,
    path: info.path,
    size: info.size,
    duration: info.duration,
    fps: info.fps,
    width: info.width,
    height: info.height,
    videoCodec: info.videoCodec,
    pixFmt: info.pixFmt,
    bitRate: info.bitRate,
    hasAudio: info.audio.length > 0,
    droppedStreams: info.droppedStreams,
    keyframes: cuts.points.map((p) => p.time),
    lossyCuts: cuts.lossyCuts,
    // Whether frame-accurate slices (smart cut) are possible for this file.
    smart: !engine.smartProblem(info),
    scanning: !!entry.scanning,
    src: `cuts-media://${id}/video`,
  };
}

// The frame index (info.track) is rebuilt on each open, never cached.
const storable = ({ track, keyPoints, ...info }) => info;

// Returns as soon as the file can be shown. Keyframes come from the cache or
// the container index in milliseconds. Other files (MKV, TS) are scanned in
// the background while the video already plays; the renderer gets a
// 'keyframes' event when the scan ends.
async function loadFile(file) {
  const id = crypto.randomBytes(8).toString('hex');
  const abort = new AbortController();
  const cached = cache?.get(file);
  const info = cached?.info ?? await engine.probe(file);
  let keyPoints = cached?.keyPoints ?? null;
  if (keyPoints) engine.attachIndex(info, keyPoints);
  else keyPoints = await engine.keyframesFromContainer(info, { signal: abort.signal });

  const { size, mtimeMs } = fs.statSync(file);
  const entry = { info, playPath: file, abort, thumbs: cached?.thumbs ?? null, stat: { size, mtimeMs } };
  const finish = (points) => {
    if (!points.length) throw new Error(t('err.noKeyframes'));
    info.keyPoints = points;
    entry.cuts = engine.cutPoints(points);
    if (!cached?.keyPoints) cache?.put(file, { info: storable(info), keyPoints: points });
  };

  if (keyPoints) {
    finish(keyPoints);
    entry.ready = Promise.resolve();
  } else {
    entry.cuts = { points: [], openGop: false, lossyCuts: false };
    entry.scanning = true;
    // The same scan feeds the motion map, so it never needs a second pass.
    const packets = { times: [], sizes: [], keys: [] };
    entry.ready = engine.scanKeyframes(info, {
      signal: abort.signal,
      onProgress: (fraction) => send('load-progress', { id, fraction }),
      onPacket(time, size, key) {
        packets.times.push(time);
        packets.sizes.push(size);
        packets.keys.push(key ? 1 : 0);
      },
    }).then((points) => {
      entry.motion = engine.motionFromPackets(packets.times, packets.sizes, packets.keys, info.duration);
      cache?.put(file, { motion: entry.motion });
      finish(points);
      entry.scanning = false;
      if (library.has(id)) send('keyframes', publicFile(id, entry));
    }).catch((error) => {
      entry.scanning = false;
      if (!(error instanceof engine.Cancelled) && library.has(id)) send('keyframes', { id, error: error.message });
      throw error;
    });
    entry.ready.catch(() => {});
  }
  library.set(id, entry);
  return publicFile(id, entry);
}

// The motion map, from the cache, the keyframe scan or the frame index. A
// failed or cancelled attempt is forgotten so the next request retries.
function motionOf(entry) {
  entry.motionJob ??= (async () => {
    const cached = cache?.get(entry.info.path)?.motion;
    if (cached) return cached;
    await entry.ready.catch(() => {});
    if (entry.motion) return entry.motion;
    const motion = await engine.motionMap(entry.info, { signal: entry.abort.signal });
    cache?.put(entry.info.path, { motion });
    return motion;
  })().catch((error) => {
    entry.motionJob = null;
    throw error;
  });
  return entry.motionJob;
}

const toBase64 = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length).toString('base64');

// Black and silence spans are the slow part (a full decode), so they are
// cached; the suggestions themselves are rebuilt from the file's cut points.
let analyzeAbort = null;
async function suggestionsFor(entry, id) {
  await entry.ready;
  let found = cache?.get(entry.info.path)?.analysis;
  if (!found) {
    analyzeAbort = new AbortController();
    try {
      found = await engine.analyze(entry.info, {
        signal: AbortSignal.any([analyzeAbort.signal, entry.abort.signal]),
        onProgress: (fraction) => send('analyze-progress', { id, fraction }),
      });
    } finally {
      analyzeAbort = null;
    }
    cache?.put(entry.info.path, { analysis: found });
  }
  const motion = await motionOf(entry);
  const still = engine.lowActivity(motion, { duration: entry.info.duration });
  const points = entry.cuts.points.map((p) => p.time);
  return engine.suggestCuts({ points, duration: entry.info.duration, ...found, still });
}

function registerIpc() {
  ipcMain.handle('open-dialog', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: t('dialog.openVideo'),
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: t('dialog.filterVideo'), extensions: VIDEO_EXTENSIONS },
        { name: t('dialog.filterAll'), extensions: ['*'] },
      ],
    });
    return canceled ? [] : filePaths;
  });

  ipcMain.handle('load-file', async (_, file) => {
    try {
      return { ok: true, file: await loadFile(file) };
    } catch (error) {
      return { ok: false, name: path.basename(file), error: error.message };
    }
  });

  ipcMain.handle('close-file', (_, id) => {
    library.get(id)?.abort.abort();
    return library.delete(id);
  });
  ipcMain.handle('set-language', (_, code) => i18n.setLang(code));
  ipcMain.handle('system-language', () => i18n.resolve(app.getLocale()));

  ipcMain.handle('pick-folder', async (_, current) => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: t('dialog.chooseFolder'),
      defaultPath: current,
      properties: ['openDirectory', 'createDirectory'],
    });
    return canceled ? null : filePaths[0];
  });

  // Streams the file's timeline thumbnails as 'thumb' events.
  ipcMain.handle('thumbnails', async (_, id) => {
    const entry = library.get(id);
    if (!entry) return;
    if (entry.thumbs) {
      for (const thumb of entry.thumbs) send('thumb', { id, ...thumb });
      return;
    }
    try {
      await entry.ready;
    } catch {
      // No keyframes: fall through to seek-based thumbnails.
    }
    if (!library.has(id)) return;
    const thumbs = [];
    try {
      await engine.thumbnails(entry.info, {
        signal: entry.abort.signal,
        onThumb: (thumb) => {
          thumbs.push(thumb);
          send('thumb', { id, ...thumb });
        },
      });
      entry.thumbs = thumbs;
      if (entry.info.keyPoints) cache?.put(entry.info.path, { thumbs });
    } catch {
      // Thumbnails are decoration; the timeline works without them.
    }
  });

  // Streams the motion map ('motion') and the audio waveform ('wave' chunks
  // of base64 peaks, the last one with done: true) for the timeline.
  ipcMain.handle('lanes', async (_, id) => {
    const entry = library.get(id);
    if (!entry) return;
    try {
      const motion = await motionOf(entry);
      if (library.has(id)) send('motion', { id, ...motion });
    } catch {
      // The motion map is a guide; the timeline works without it.
    }
    if (!library.has(id) || !entry.info.audio.length) return;
    const cached = cache?.get(entry.info.path)?.wave;
    if (cached) {
      send('wave', { id, step: cached.step, count: cached.count, offset: 0, data: cached.data, done: true });
      return;
    }
    if (entry.waveBusy) return;
    entry.waveBusy = true;
    try {
      const wave = await engine.waveform(entry.info, {
        signal: entry.abort.signal,
        onChunk: (offset, peaks, { step, count }) => send('wave', { id, step, count, offset, data: toBase64(peaks), done: false }),
      });
      const data = toBase64(wave.peaks);
      cache?.put(entry.info.path, { wave: { step: wave.step, count: wave.count, data } });
      send('wave', { id, step: wave.step, count: wave.count, offset: 0, data, done: true });
    } catch {
      // No waveform: the lane stays empty.
    } finally {
      entry.waveBusy = false;
    }
  });

  // Suggested cuts. Decoding never runs alongside an export.
  ipcMain.handle('analyze', async (_, id) => {
    const entry = library.get(id);
    if (!entry) return { ok: false, error: t('err.fileClosed') };
    if (exportRunning) return { ok: false, error: t('suggest.busy') };
    if (analyzeAbort) return { ok: false, error: t('suggest.running') };
    try {
      return { ok: true, suggestions: await suggestionsFor(entry, id) };
    } catch (error) {
      if (error instanceof engine.Cancelled) return { ok: false, cancelled: true };
      return { ok: false, error: error.message };
    }
  });
  ipcMain.handle('cancel-analyze', () => analyzeAbort?.abort());
  // Cached spans only, for restoring a session without decoding again.
  ipcMain.handle('cached-suggestions', async (_, id) => {
    const entry = library.get(id);
    if (!entry || !cache?.get(entry.info.path)?.analysis) return null;
    try {
      return await suggestionsFor(entry, id);
    } catch {
      return null;
    }
  });

  // Why the current export can't run, or null: a join of files that don't
  // match, or options the files can't take without converting.
  ipcMain.handle('export-problem', (_, { ids, mode, options = {} }) => {
    const infos = ids.map((id) => library.get(id)?.info).filter(Boolean);
    if (mode === 'join' && infos.length > 1) {
      const problem = engine.joinProblem(infos, { mute: options.mute });
      if (problem) return { reason: problem, join: true };
    }
    if (options.smart) {
      const reason = infos.map((info) => engine.smartProblem(info)).find(Boolean);
      if (reason) return { reason };
    }
    try {
      const exts = infos.map((info) => engine.outputExt(info, options));
      if (options.rotation !== null && options.rotation !== undefined && exts.some((ext) => !/.(mp4|mov|m4v|3gp)$/i.test(ext))) {
        return { reason: t('err.rotationContainer') };
      }
    } catch (error) {
      return { reason: error.message };
    }
    return null;
  });

  // Slice times that keep every part of the file within the limit.
  ipcMain.handle('split-points', async (_, { id, ranges, seconds, bytes }) => {
    const entry = library.get(id);
    if (!entry) return { ok: false, error: t('err.fileClosed') };
    try {
      await entry.ready;
      return { ok: true, ...engine.splitPoints(entry.info, entry.cuts.points, ranges, { seconds, bytes }) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  // The renderer sends the session on every edit (debounced); files are
  // stored by path with the size and modified time they had when opened.
  ipcMain.handle('session-save', (_, state) => {
    const files = state.files.map(({ id, ...edit }) => {
      const entry = library.get(id);
      return entry && { path: entry.info.path, ...entry.stat, ...edit };
    }).filter(Boolean);
    const active = library.get(state.active)?.info.path ?? null;
    session?.save({ ...state, files, active });
  });
  // Offered once, at launch, unless files were opened from the command line.
  ipcMain.handle('session-pending', () => (launchedWithFiles ? null : session?.pending() ?? null));

  ipcMain.handle('make-proxy', async (_, id) => {
    const entry = library.get(id);
    if (!entry) return { ok: false, error: t('err.fileClosed') };
    fs.mkdirSync(proxyDir(), { recursive: true });
    const output = path.join(proxyDir(), `${id}.mp4`);
    try {
      await engine.makeProxy(entry.info, output, {
        onProgress: (fraction) => send('proxy-progress', { id, fraction }),
      });
      entry.playPath = output;
      return { ok: true, src: `cuts-media://${id}/proxy` };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('export', async (_, { clips, mode, outDir, options = {} }) => {
    analyzeAbort?.abort(); // Suggestion analysis never runs during an export.
    exportAbort = new AbortController();
    let files = null;
    try {
      const resolved = clips.map(({ id, start, end }) => {
        const entry = library.get(id);
        if (!entry) throw new Error(t('err.sourceClosed'));
        return { info: entry.info, start, end };
      });
      exportRunning = engine.exportClips({ clips: resolved, mode, outDir, ...options }, {
        signal: exportAbort.signal,
        onProgress: (progress) => send('export-progress', progress),
      });
      files = await exportRunning;
      // The files are finished; cancelling now only skips the check.
      send('export-progress', { fraction: 0, stage: 'verify' });
      let verified;
      try {
        verified = await engine.verifyExport({ clips: resolved, mode, files }, {
          signal: exportAbort.signal,
          onProgress: (fraction) => send('export-progress', { fraction, stage: 'verify' }),
        });
      } catch (error) {
        verified = error instanceof engine.Cancelled ? { skipped: true } : { error: error.message };
      }
      return { ok: true, files, verified };
    } catch (error) {
      if (error instanceof engine.Cancelled) return { ok: false, cancelled: true };
      return { ok: false, error: error.message };
    } finally {
      exportAbort = null;
      exportRunning = null;
    }
  });

  ipcMain.handle('cancel-export', () => exportAbort?.abort());
  ipcMain.handle('reveal', (_, file) => shell.showItemInFolder(file));
  ipcMain.handle('about', () => ({ version: app.getVersion(), ffmpeg: '6.1.1' }));
  ipcMain.handle('open-notices', () => shell.openPath(noticesPath()));
}

const filesFromArgv = (argv) => argv.slice(1).filter((arg) => {
  if (arg.startsWith('-') || arg === '.') return false;
  return VIDEO_EXTENSIONS.includes(path.extname(arg).slice(1).toLowerCase()) && fs.existsSync(arg);
});

// Command-line mode (Cuts.exe --split 60s clip.mp4): no window, no single-
// instance lock, so it also runs while the app is open.
const cliArgs = process.argv.slice(process.defaultApp ? 2 : 1);
const cli = require('./cli');
if (cli.isCli(cliArgs)) {
  cli.run(cliArgs).then((code) => app.exit(code), (error) => {
    process.stderr.write(`cuts: ${error.message}\n`);
    app.exit(1);
  });
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Explorer starts one process per selected file ("Open with Cuts" on
  // several files). The extra ones hand their files over here, possibly
  // before the page has loaded, so files wait in a queue until it has.
  const queued = [];
  let pageReady = false;
  const openFiles = (files) => {
    if (!files.length) return;
    launchedWithFiles = true;
    if (pageReady) send('open-paths', files);
    else queued.push(...files);
  };
  app.on('second-instance', (_, argv) => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
    openFiles(filesFromArgv(argv));
  });

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null);
    cache = new Cache(path.join(app.getPath('userData'), 'index-cache'));
    session = new SessionStore(app.getPath('userData'));
    protocol.handle('cuts-media', serveMedia);
    registerIpc();
    createWindow();
    openFiles(filesFromArgv(process.argv));
    win.webContents.once('did-finish-load', () => {
      pageReady = true;
      if (queued.length) send('open-paths', queued.splice(0));
    });
  });

  app.on('window-all-closed', () => app.quit());
  // Quitting mid-export waits for the export to stop and clean up after itself,
  // so no half-written temporary file is left next to the footage.
  app.on('before-quit', async (event) => {
    if (!exportRunning) return;
    event.preventDefault();
    exportAbort?.abort();
    await exportRunning.catch(() => {});
    app.quit();
  });
  app.on('will-quit', () => {
    // A normal quit. After a renderer crash the session stays pending.
    if (!rendererCrashed) session?.markClean();
    fs.rmSync(proxyDir(), { recursive: true, force: true });
  });
}
