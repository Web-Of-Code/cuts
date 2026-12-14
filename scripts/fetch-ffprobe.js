// ffmpeg-static only installs ffmpeg. This fetches the ffprobe published in the
// same release, so the two tools always match.
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const RELEASE = require('../node_modules/ffmpeg-static/package.json')['ffmpeg-static']['binary-release-tag'];
const URL = `https://github.com/eugeneware/ffmpeg-static/releases/download/${RELEASE}/ffprobe-win32-x64`;
const target = path.join(__dirname, '..', 'vendor', 'ffprobe.exe');

(async () => {
  if (fs.existsSync(target)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const response = await fetch(URL);
  if (!response.ok) throw new Error(`Could not download ffprobe: ${response.status} ${URL}`);
  const temp = `${target}.download`;
  await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(temp));
  fs.renameSync(temp, target);
  console.log(`ffprobe ${RELEASE} saved to ${target}`);
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
