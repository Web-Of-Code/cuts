// Keeps the editing session on disk so a crash or power cut loses nothing.
// The session is written after every edit (the renderer debounces), always
// to a temporary file first and then renamed over the old one, so a crash
// mid-write leaves the previous session intact. A clean close sets `clean`;
// a session left without it is offered back on the next launch.
const fs = require('node:fs');
const path = require('node:path');

const VERSION = 1;

class SessionStore {
  constructor(dir) {
    this.file = path.join(dir, 'session.json');
    this.dir = dir;
  }

  write(data) {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const temp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(data));
      fs.renameSync(temp, this.file);
    } catch {
      // Autosave is a safety net; never break editing over it.
    }
  }

  read() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return data?.version === VERSION ? data : null;
    } catch {
      return null;
    }
  }

  // files: [{ path, size, mtimeMs, cuts, removed, marks, dismissed, analyzed }].
  // The rest (active path, export mode and options, output folder, language,
  // speed) is stored as given.
  save(session) {
    this.write({ ...session, version: VERSION, clean: false, savedAt: Date.now() });
  }

  markClean() {
    const data = this.read();
    if (data && !data.clean) this.write({ ...data, clean: true });
  }

  // The session to offer after an unclean close, or null. Files that are
  // gone or no longer match the size and modified time they had are listed
  // in `skipped` with the reason, and left out of `files`.
  pending() {
    const data = this.read();
    if (!data || data.clean || !data.files?.length) return null;
    return { ...data, ...checkFiles(data.files) };
  }
}

function checkFiles(files) {
  const ok = [];
  const skipped = [];
  for (const file of files) {
    let stat = null;
    try {
      stat = fs.statSync(file.path);
    } catch {
      skipped.push({ path: file.path, reason: 'missing' });
      continue;
    }
    if (stat.size !== file.size || stat.mtimeMs !== file.mtimeMs) skipped.push({ path: file.path, reason: 'changed' });
    else ok.push(file);
  }
  return { files: ok, skipped };
}

module.exports = { SessionStore, checkFiles };
