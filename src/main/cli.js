// Command-line mode: split, cut and join without opening a window.
//   cuts --split 60s clip.mp4
//   cuts --cut 0:10-0:25,1:00-1:30 --join clip.mp4
// Runs inside the app (Cuts.exe --split ...), through cuts.cmd, or as
// `node src/main/cli.js` in development. Uses the same engine as the app, so
// exports are byte-identical and verified in the same way.
const fs = require('node:fs');
const path = require('node:path');
const engine = require('./engine');

const HELP = `Cuts - slice video without converting it.

Usage:
  cuts --split <limit>[,<limit>] [options] <file>...
  cuts --cut <start>-<end>[,<start>-<end>...] [options] <file>

  --split <limit>    Split into parts no longer or larger than the limit:
                     length (90, 90s, 2m, 1h) and/or size (700KB, 25MB, 4GB).
  --cut <ranges>     Keep these time ranges. Times: 90, 1:30, 1:02:03.5.
                     "end" means the end of the file.
  --join             Join the pieces into one file instead of one file each.
  --smart            Frame-accurate cuts: only frames around a cut are
                     re-encoded. Without it, cuts move to the nearest keyframe.
  --mute             Leave audio out.
  --container <c>    keep (default), mp4 or mkv.
  --out <folder>     Where to save. Default: next to each source file.
  --no-verify        Skip the frame-by-frame check after export.
  --help, --version

Exit codes: 0 done, 1 failed, 2 bad arguments, 3 verification found differences.`;

class UsageError extends Error {}

const CLI_FLAGS = ['--split', '--cut', '--help', '-h', '--version'];
const isCli = (args) => args.some((a) => CLI_FLAGS.includes(a.split('=')[0]));

// 90, 90s, 1:30, 1:02:03.5, 2m, 1h -> seconds.
function parseTime(text) {
  const s = String(text).trim().toLowerCase();
  let m = /^(\d+(?:\.\d+)?)(s|m|h)?$/.exec(s);
  if (m) return Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2] || 's'];
  m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s);
  if (m) return Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  throw new UsageError(`Not a time: "${text}"`);
}

// 700KB, 25MB, 4GB -> bytes. Decimal units (1 GB = 10^9 bytes), as in the
// app's Split dialog.
function parseSize(text) {
  const m = /^(\d+(?:\.\d+)?)\s*(kb|mb|gb)$/i.exec(String(text).trim());
  if (!m) return null;
  return Math.round(Number(m[1]) * { kb: 1e3, mb: 1e6, gb: 1e9 }[m[2].toLowerCase()]);
}

function parseLimits(text) {
  const limits = {};
  for (const part of String(text).split(',')) {
    const bytes = parseSize(part);
    if (bytes) limits.bytes = bytes;
    else limits.seconds = parseTime(part);
  }
  if ((limits.seconds !== undefined && !(limits.seconds > 0)) || (limits.bytes !== undefined && !(limits.bytes > 0))) {
    throw new UsageError(`Split limit must be above zero: "${text}"`);
  }
  return limits;
}

function parseRanges(text) {
  return String(text).split(',').map((part) => {
    const m = /^\s*([^-]+?)\s*-\s*([^-]+?)\s*$/.exec(part);
    if (!m) throw new UsageError(`Not a range: "${part}" (use start-end, for example 0:10-0:25)`);
    const start = parseTime(m[1]);
    const end = m[2].toLowerCase() === 'end' ? Infinity : parseTime(m[2]);
    if (!(end > start)) throw new UsageError(`Range ends before it starts: "${part}"`);
    return [start, end];
  });
}

function parseArgs(args) {
  const opts = { files: [], join: false, smart: false, mute: false, container: 'keep', out: null, verify: true };
  const value = (i, name) => {
    if (args[i].includes('=')) return [args[i].slice(args[i].indexOf('=') + 1), i];
    if (i + 1 >= args.length) throw new UsageError(`${name} needs a value`);
    return [args[i + 1], i + 1];
  };
  for (let i = 0; i < args.length; i++) {
    const name = args[i].split('=')[0];
    let v;
    switch (name) {
      case '--help': case '-h': opts.help = true; break;
      case '--version': opts.version = true; break;
      case '--split': [v, i] = value(i, name); opts.split = parseLimits(v); break;
      case '--cut': [v, i] = value(i, name); opts.ranges = parseRanges(v); break;
      case '--out': [v, i] = value(i, name); opts.out = path.resolve(v); break;
      case '--container':
        [v, i] = value(i, name);
        if (!['keep', 'mp4', 'mkv'].includes(v)) throw new UsageError(`--container must be keep, mp4 or mkv, not "${v}"`);
        opts.container = v;
        break;
      case '--join': opts.join = true; break;
      case '--smart': opts.smart = true; break;
      case '--mute': opts.mute = true; break;
      case '--no-verify': opts.verify = false; break;
      default:
        if (name.startsWith('-')) throw new UsageError(`Unknown option: ${name}`);
        opts.files.push(path.resolve(args[i]));
    }
  }
  if (opts.help || opts.version) return opts;
  if (!opts.split && !opts.ranges) throw new UsageError('Give --split or --cut.');
  if (!opts.files.length) throw new UsageError('Give at least one video file.');
  if (opts.ranges && opts.files.length > 1) throw new UsageError('--cut works on one file at a time.');
  for (const file of opts.files) if (!fs.existsSync(file)) throw new UsageError(`File not found: ${file}`);
  if (opts.out && !fs.existsSync(opts.out)) throw new UsageError(`Folder not found: ${opts.out}`);
  return opts;
}

const clock = (sec) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = (sec % 60).toFixed(2).padStart(5, '0');
  return `${h}:${String(m).padStart(2, '0')}:${s}`;
};

// Ranges in seconds -> clip bounds on the file's cut points. With smart cut,
// bounds land on the nearest whole frame instead.
function snapRanges(info, points, ranges, smart, log) {
  const times = points.map((p) => p.time);
  const nearest = (t) => times.reduce((best, k) => (Math.abs(k - t) < Math.abs(best - t) ? k : best), times[0]);
  const frame = (t) => Math.round(t * info.fps) / info.fps;
  const bound = (t) => {
    if (t >= info.duration - 0.5 / info.fps) return info.duration;
    return Math.max(0, smart ? frame(t) : nearest(t));
  };
  const out = [];
  for (const [a, b] of ranges) {
    const start = bound(Math.min(a, info.duration));
    const end = bound(Math.min(b, info.duration));
    if (!(end > start)) {
      log(`  skipped ${clock(a)}-${b === Infinity ? 'end' : clock(b)}: no ${smart ? 'frames' : 'keyframe span'} inside`);
      continue;
    }
    if (Math.abs(start - a) > 1e-3 || (b !== Infinity && Math.abs(end - b) > 1e-3)) {
      log(`  ${clock(a)}-${b === Infinity ? 'end' : clock(b)} -> ${clock(start)}-${clock(end)}${smart ? '' : ' (nearest keyframes)'}`);
    }
    out.push([start, end]);
  }
  return out;
}

// Returns the exit code. out/err are line writers (stdout/stderr).
async function run(args, { out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`), signal } = {}) {
  let opts;
  try {
    opts = parseArgs(args);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err(`cuts: ${error.message}`);
    err('Run "cuts --help" for usage.');
    return 2;
  }
  if (opts.help) {
    out(HELP);
    return 0;
  }
  if (opts.version) {
    out(`cuts ${require('../../package.json').version}`);
    return 0;
  }
  let mismatch = false;
  try {
    for (const file of opts.files) {
      err(`${path.basename(file)}`);
      const info = await engine.probe(file);
      info.keyPoints = await engine.keyframes(info, { signal });
      const { points, lossyCuts } = engine.cutPoints(info.keyPoints);
      if (lossyCuts && !opts.smart) err('  warning: this file only has open-GOP keyframes; a frame can be lost at each cut (use --smart)');
      if (opts.smart) {
        const problem = engine.smartProblem(info);
        if (problem) throw new Error(problem);
      }
      let ranges = opts.ranges ? snapRanges(info, points, opts.ranges, opts.smart, err) : [[0, info.duration]];
      if (!ranges.length) throw new Error('Nothing to export: every range was empty.');
      if (opts.split) {
        const pointsWithEnds = [{ time: 0, sample: 0 }, ...points.filter((p) => p.time > 1e-6)];
        const bounds = [];
        for (const range of ranges) {
          const { cuts, over } = engine.splitPoints(info, pointsWithEnds, [range], opts.split);
          if (over) err(`  warning: ${over} part(s) can't meet the limit (the keyframes are too far apart)`);
          const edges = [range[0], ...cuts, range[1]];
          for (let i = 1; i < edges.length; i++) bounds.push([edges[i - 1], edges[i]]);
        }
        ranges = bounds;
      }
      const clips = ranges.map(([start, end]) => ({ info, start, end }));
      const mode = opts.join && clips.length > 1 ? 'join' : 'separate';
      const outDir = opts.out || path.dirname(file);
      let shown = -1;
      const files = await engine.exportClips({ clips, mode, outDir, mute: opts.mute, container: opts.container, smart: opts.smart }, {
        signal,
        onProgress: ({ fraction }) => {
          const pct = Math.floor(fraction * 100);
          if (pct >= shown + 10) {
            shown = pct - (pct % 10);
            err(`  export ${shown}%`);
          }
        },
      });
      if (opts.verify) {
        const v = await engine.verifyExport({ clips, mode, files }, { signal });
        const extra = v.reencoded ? `, ${v.reencoded} re-encoded around cuts` : '';
        if (v.ok) err(`  verified: ${v.identical}/${v.frames} frames identical to the source${extra}`);
        else {
          mismatch = true;
          err(`  WARNING: only ${v.identical}/${v.frames} frames match the source${extra}`);
        }
      }
      for (const f of files) out(f);
    }
  } catch (error) {
    err(`cuts: ${error.message}`);
    return 1;
  }
  return mismatch ? 3 : 0;
}

module.exports = { isCli, parseArgs, parseTime, parseSize, parseRanges, run, UsageError, HELP };

if (require.main === module) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
