// Remembers what was learned about a file (probe, keyframes, thumbnails,
// motion map, waveform, black and silence spans) so reopening it is instant.
// Entries are keyed by path, size and modified time, so an edited or replaced
// file is never served stale data.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Bump when the stored shape or the way keyframes are found changes.
const VERSION = 3;
// Entries with thumbnails run to about 1.5 MB, so only recent files are kept.
const KEEP = 100;

class Cache {
  constructor(dir) {
    this.dir = dir;
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.prune();
    } catch {
      this.dir = null; // Caching is a convenience; never fail a load over it.
    }
  }

  key(file) {
    const { size, mtimeMs } = fs.statSync(file);
    return crypto.createHash('sha1').update(`${VERSION}|${path.resolve(file)}|${size}|${mtimeMs}`).digest('hex');
  }

  get(file) {
    if (!this.dir) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, `${this.key(file)}.json`), 'utf8'));
    } catch {
      return null;
    }
  }

  // Merges fields into the file's entry.
  put(file, fields) {
    if (!this.dir) return;
    try {
      const target = path.join(this.dir, `${this.key(file)}.json`);
      const temp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify({ ...this.get(file), ...fields }));
      fs.renameSync(temp, target);
    } catch {
      // Ignore: a missing cache entry only costs a slower reopen.
    }
  }

  prune() {
    const entries = fs.readdirSync(this.dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => ({ name, time: fs.statSync(path.join(this.dir, name)).mtimeMs }))
      .sort((a, b) => b.time - a.time);
    for (const { name } of entries.slice(KEEP)) fs.rmSync(path.join(this.dir, name), { force: true });
  }
}

module.exports = { Cache, VERSION };
