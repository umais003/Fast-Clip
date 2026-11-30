// FastClip — local clip cutter server (no npm dependencies)
// Uses bin/yt-dlp.exe to resolve stream URLs and bin/ffmpeg.exe to cut only the selected part.
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = __dirname;
const BIN = path.join(ROOT, 'bin');
const PUB = path.join(ROOT, 'public');
const TEMP = path.join(ROOT, 'temp');
const UPLOADS = path.join(TEMP, 'uploads');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const exe = (n) => path.join(BIN, process.platform === 'win32' ? n + '.exe' : n);
const YTDLP = exe('yt-dlp');
const FFMPEG = exe('ffmpeg');
const FFPROBE = exe('ffprobe');

let config = { port: 5177, clipsDir: path.join(ROOT, 'clips'), maxParallel: 2 };
try { Object.assign(config, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'))); } catch {}
if (process.env.FASTCLIP_PORT) config.port = +process.env.FASTCLIP_PORT;
const saveConfig =() => fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
[config.clipsDir, TEMP, UPLOADS].forEach((d) => fs.mkdirSync(d, { recursive: true }));

// clean old temp uploads (> 24h)
for (const f of fs.readdirSync(UPLOADS)) {
  try { const p = path.join(UPLOADS, f); if (Date.now() - fs.statSync(p).mtimeMs > 864e5) fs.unlinkSync(p); } catch {}
}

const AUDIO_FORMATS = ['mp3', 'm4a', 'ogg', 'opus'];
const VIDEO_FORMATS = ['mp4', 'webm'];

// ---------- helpers ----------
function run(cmd, args, { onStdout, onStderr, track } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true });
    if (track) track(p);
    let out = '', err = '';
    p.stdout.on('data', (d) => { const s = d.toString(); out += s; onStdout && onStdout(s); });
    p.stderr.on('data', (d) => { const s = d.toString(); err += s; if (err.length > 200000) err = err.slice(-100000); onStderr && onStderr(s); });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code === 0) return resolve({ out, err });
      const lines = err.split(/\r?\n/).filter((l) => l.trim() && !/^\s*(frame=|size=)/.test(l));
      const e = new Error((lines.filter((l) => /error|unable|not available|private|sign in|denied|invalid/i.test(l)).slice(-2).join(' ') || lines.slice(-3).join(' ') || `exit code ${code}`).trim());
      e.code = code; reject(e);
    });
  });
}
const ytBase = () => ['--no-playlist', '--no-warnings', '--js-runtimes', `node:${process.execPath}`, '--ffmpeg-location', BIN];

function readBody(req, limit = 1e6) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', (d) => { b += d; if (b.length > limit) { reject(new Error('Body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(new Error('Invalid JSON')); } });
    req.on('error', reject);
  });
}
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const safeName = (s) => (s || 'clip').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 90) || 'clip';
function tLabel(sec) {
  sec = Math.max(0, sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  const ms = Math.round((sec % 1) * 10);
  return (h ? h + 'h' : '') + (h || m ? String(m).padStart(h ? 2 : 1, '0') + 'm' : '') + String(s).padStart(h || m ? 2 : 1, '0') + (ms ? '.' + ms : '') + 's';
}
function uniquePath(dir, base, ext) {
  let p = path.join(dir, `${base}.${ext}`), i = 2;
  while (fs.existsSync(p)) p = path.join(dir, `${base} (${i++}).${ext}`);
  return p;
}
function moveFile(src, dst) {
  try { fs.renameSync(src, dst); } catch { fs.copyFileSync(src, dst); fs.unlinkSync(src); }
}
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.opus': 'audio/ogg',
  '.mkv': 'video/x-matroska', '.mov': 'video/quicktime',
};
function serveFile(req, res, file, download) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
    if (download) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(file))}`;
    const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
    if (range) {
      let start = range[1] ? +range[1] : st.size - +range[2];
      let end = range[1] && range[2] ? +range[2] : st.size - 1;
      if (!range[1]) end = st.size - 1;
      if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end(); }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      fs.createReadStream(file, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { ...headers, 'Content-Length': st.size });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    }
  });
}

// ---------- caches ----------
const infoCache = new Map(); // url -> {t, data}
const resolveCache = new Map(); // key -> {t, data}
const CACHE_MS = 30 * 60 * 1000;
function cacheGet(m, k) { const v = m.get(k); if (v && Date.now() - v.t < CACHE_MS) return v.data; m.delete(k); }

async function getInfo(url) {
  const c = cacheGet(infoCache, url); if (c) return c;
  const { out } = await run(YTDLP, [...ytBase(), '-J', url]);
  const j = JSON.parse(out);
  const fmts = j.formats || [];
  const heights = [...new Set(fmts.filter((f) => f.vcodec && f.vcodec !== 'none' && f.height).map((f) => f.height))].sort((a, b) => b - a);
  let previewUrl = null;
  const prog = fmts.filter((f) => f.vcodec !== 'none' && f.acodec !== 'none' && f.ext === 'mp4' && /^https?$/.test(f.protocol || '')).sort((a, b) => (b.height || 0) - (a.height || 0));
  if (prog[0]) previewUrl = prog[0].url;
  const data = {
    id: j.id, title: j.title, duration: j.duration, thumbnail: j.thumbnail, uploader: j.uploader || j.channel,
    extractor: j.extractor_key, isLive: !!j.is_live, webpage_url: j.webpage_url || url, heights, maxHeight: heights[0] || null,
    youtubeId: /youtube/i.test(j.extractor_key || '') ? j.id : null, previewUrl,
  };
  infoCache.set(url, { t: Date.now(), data });
  return data;
}

async function resolveStreams(url, fsel, sort) {
  const key = `${url}|${fsel}|${sort}`;
  const c = cacheGet(resolveCache, key); if (c) return c;
  const { out } = await run(YTDLP, [...ytBase(), '-J', '-f', fsel, '-S', sort, url]);
  const j = JSON.parse(out);
  resolveCache.set(key, { t: Date.now(), data: j });
  return j;
}

function probe(file) {
  return run(FFPROBE, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,height,width:format=duration', '-of', 'json', file]).then(({ out }) => {
    const j = JSON.parse(out); const s = j.streams || [];
    const v = s.find((x) => x.codec_type === 'video' && x.codec_name !== 'mjpeg' && x.codec_name !== 'png');
    const a = s.find((x) => x.codec_type === 'audio');
    return { vcodec: v ? v.codec_name : null, acodec: a ? a.codec_name : null, height: v ? v.height : null, width: v ? v.width : null, duration: +((j.format || {}).duration || 0) };
  });
}

// ---------- codec decision ----------
const norm = (c) => (c || '').toLowerCase();
const isH264 = (c) => /^(avc|h264)/.test(norm(c));
const isMp4Video = (c) => /^(avc|h264|hevc|h265|hvc1|hev1|av01|av1|vp09|vp9)/.test(norm(c));
const isWebmVideo = (c) => /^(vp8|vp9|vp09|av01|av1)/.test(norm(c));
const isAac = (c) => /^(mp4a|aac)/.test(norm(c));
const isOpus = (c) => /^opus/.test(norm(c));
const isMp4Audio = (c) => isAac(c) || /^(mp3|opus|ac-3|ac3|eac3)/.test(norm(c));
const isWebmAudio = (c) => isOpus(c) || /^vorbis/.test(norm(c));

function codecArgs({ format, mode, vcodec, acodec, height, quality, hasVideo, hasAudio }) {
  const args = []; let reencodedVideo = false;
  if (AUDIO_FORMATS.includes(format)) {
    args.push('-vn');
    if (format === 'mp3') args.push('-c:a', 'libmp3lame', '-q:a', '0');
    else if (format === 'm4a') args.push(...(mode === 'fast' && isAac(acodec) ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '256k']));
    else if (format === 'ogg') args.push('-c:a', 'libvorbis', '-q:a', '7');
    else if (format === 'opus') args.push(...(mode === 'fast' && isOpus(acodec) ? ['-c:a', 'copy'] : ['-c:a', 'libopus', '-b:a', '192k']));
    return { args, reencodedVideo };
  }
  const q = +quality || 0;
  const needScale = hasVideo && q && height && height > q;
  const webm = format === 'webm';
  const copyVideo = hasVideo && mode === 'fast' && !needScale && (webm ? isWebmVideo(vcodec) : isMp4Video(vcodec));
  if (hasVideo) {
    if (copyVideo) args.push('-c:v', 'copy');
    else {
      reencodedVideo = true;
      if (needScale) args.push('-vf', `scale=-2:${q}:flags=lanczos`);
      if (webm) args.push('-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-row-mt', '1', '-crf', '30', '-b:v', '0');
      else args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p');
    }
  }
  if (hasAudio) {
    const copyAudio = copyVideo && (webm ? isWebmAudio(acodec) : isMp4Audio(acodec));
    if (copyAudio) args.push('-c:a', 'copy');
    else args.push(...(webm ? ['-c:a', 'libopus', '-b:a', '160k'] : ['-c:a', 'aac', '-b:a', '192k']));
  }
  if (!webm) args.push('-movflags', '+faststart');
  if (copyVideo) args.push('-avoid_negative_ts', 'make_zero');
  return { args, reencodedVideo };
}

function inputArgs(f, start) {
  const a = [];
  if (f.url && /^https?:/.test(f.url)) {
    const h = f.http_headers || {};
    if (h['User-Agent']) a.push('-user_agent', h['User-Agent']);
    const extra = Object.entries(h).filter(([k]) => k !== 'User-Agent').map(([k, v]) => `${k}: ${v}`).join('\r\n');
    if (extra) a.push('-headers', extra + '\r\n');
    if (!/m3u8|dash/.test(f.protocol || '')) a.push('-reconnect', '1', '-reconnect_on_network_error', '1', '-reconnect_delay_max', '5');
  }
  a.push('-ss', String(start), '-i', f.url || f.path);
  return a;
}

// ---------- jobs ----------
const jobs = new Map();
const queue = [];
let running = 0;
function newJob(type, opts, title) {
  const id = crypto.randomBytes(6).toString('hex');
  const job = { id, type, opts, title: title || 'Clip', status: 'queued', progress: 0, stage: 'Waiting in queue', created: Date.now(), file: null, error: null, procs: [] };
  jobs.set(id, job); queue.push(job); pump();
  return job;
}
const publicJob = (j) => ({ id: j.id, type: j.type, title: j.title, status: j.status, progress: j.progress, stage: j.stage, created: j.created, finished: j.finished, file: j.file ? path.basename(j.file) : null, size: j.size, error: j.error, opts: { start: j.opts.start, end: j.opts.end, format: j.opts.format, quality: j.opts.quality, mode: j.opts.mode }, note: j.note, elapsed: j.elapsed });
function pump() {
  while (running < config.maxParallel && queue.length) {
    const job = queue.shift(); if (job.status !== 'queued') continue;
    running++; job.status = 'running'; const t0 = Date.now();
    (job.type === 'youtube' ? ytJob(job) : localJob(job))
      .then(() => { job.status = 'done'; job.progress = 1; job.stage = 'Ready'; })
      .catch((e) => { if (job.status !== 'cancelled') { job.status = 'error'; job.error = e.message; job.stage = 'Failed'; } })
      .finally(() => { job.elapsed = (Date.now() - t0) / 1000; job.finished = Date.now(); job.procs = []; running--; pump(); });
  }
}

async function ffmpegCut(job, inputs, maps, cArgs, outFile) {
  const dur = job.opts.end - job.opts.start;
  const args = ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats'];
  for (const i of inputs) args.push(...i);
  args.push('-t', dur.toFixed(3), ...maps, ...cArgs, '-map_metadata', '-1', outFile);
  let buf = '';
  await run(FFMPEG, args, {
    track: (p) => job.procs.push(p),
    onStdout: (s) => {
      buf += s; const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(l);
        if (m) job.progress = Math.min(0.99, Math.max(job.progress, (+m[1] / 1e6) / dur));
      }
    },
  });
}

function finalize(job, tmpOut, ext) {
  const base = `${safeName(job.title)} (${tLabel(job.opts.start)}-${tLabel(job.opts.end)})`;
  const dst = uniquePath(config.clipsDir, base, ext);
  moveFile(tmpOut, dst);
  job.file = dst; job.size = fs.statSync(dst).size;
}

async function ytJob(job) {
  const { url, start, end, format, quality } = job.opts;
  const isAudio = AUDIO_FORMATS.includes(format);
  job.stage = 'Reading video info';
  try { const info = await getInfo(url); job.title = info.title || job.title; } catch {}
  job.stage = 'Finding best streams';
  let fsel, sort;
  if (isAudio) { fsel = 'ba/b'; sort = /opus|ogg/.test(format) ? 'acodec:opus' : 'acodec:m4a'; }
  else if (format === 'webm') { fsel = 'bv*+ba/b'; sort = `res:${quality},vcodec:vp9,acodec:opus`; }
  else { fsel = 'bv*+ba/b'; sort = `res:${quality},vcodec:h264,acodec:m4a`; }
  const j = await resolveStreams(url, fsel, sort);
  const fmts = j.requested_formats || [j];
  const v = isAudio ? null : fmts.find((f) => f.vcodec && f.vcodec !== 'none');
  let a = fmts.find((f) => f !== v && f.acodec && f.acodec !== 'none');
  const combined = v && !a && v.acodec && v.acodec !== 'none';
  if (isAudio && !a) a = fmts[0];
  if (!isAudio && !v) throw new Error('No video stream found for this link');
  job.note = v ? `${v.height || '?'}p ${(v.vcodec || '').split('.')[0]}${a ? ' + ' + (a.acodec || '').split('.')[0] : ''}` : `${(a.acodec || '').split('.')[0]} audio`;
  const { args: cArgs, reencodedVideo } = codecArgs({
    format, mode: job.opts.mode, vcodec: v && v.vcodec, acodec: a ? a.acodec : v && v.acodec,
    height: v && v.height, quality, hasVideo: !!v, hasAudio: !!(a || combined),
  });
  if (reencodedVideo && job.opts.mode === 'fast') job.note += ' · re-encoded (codec/size change)';
  const inputs = [], maps = [];
  if (v) { inputs.push(inputArgs(v, start)); maps.push('-map', '0:v:0'); }
  if (a) { inputs.push(inputArgs(a, start)); maps.push('-map', `${v ? 1 : 0}:a:0`); }
  else if (combined) maps.push('-map', '0:a:0?');
  job.stage = reencodedVideo ? 'Downloading & encoding selection' : 'Downloading selection';
  const tmp = path.join(TEMP, `${job.id}.${format}`);
  try { await ffmpegCut(job, inputs, maps, cArgs, tmp); finalize(job, tmp, format); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}

async function localJob(job) {
  const { fileId, start, end, format, quality } = job.opts;
  const src = path.join(UPLOADS, path.basename(fileId));
  if (!fs.existsSync(src)) throw new Error('Uploaded file not found — please select it again');
  job.stage = 'Analyzing file';
  const p = await probe(src);
  const isAudio = AUDIO_FORMATS.includes(format);
  if (isAudio && !p.acodec) throw new Error('This file has no audio track');
  const hasVideo = !isAudio && !!p.vcodec;
  const { args: cArgs, reencodedVideo } = codecArgs({ format, mode: job.opts.mode, vcodec: p.vcodec, acodec: p.acodec, height: p.height, quality, hasVideo, hasAudio: !!p.acodec });
  job.note = `${p.height ? p.height + 'p ' : ''}${p.vcodec || ''}${p.acodec ? ' + ' + p.acodec : ''}${reencodedVideo && job.opts.mode === 'fast' ? ' · re-encoded (codec/size change)' : ''}`;
  const maps = [];
  if (hasVideo) maps.push('-map', '0:v:0');
  if (p.acodec) maps.push('-map', '0:a:0');
  job.stage = reencodedVideo ? 'Encoding selection' : 'Cutting (no re-encode)';
  const tmp = path.join(TEMP, `${job.id}.${format}`);
  try { await ffmpegCut(job, [['-ss', String(start), '-i', src]], maps, cArgs, tmp); finalize(job, tmp, format); }
  finally { try { fs.unlinkSync(tmp); } catch {} }
}

function validateClipOpts(b) {
  const start = +b.start, end = +b.end;
  if (!isFinite(start) || !isFinite(end) || start < 0 || end <= start) throw new Error('End time must be after start time');
  if (end - start > 6 * 3600) throw new Error('Clip is too long');
  const format = String(b.format || 'mp4').toLowerCase();
  if (![...VIDEO_FORMATS, ...AUDIO_FORMATS].includes(format)) throw new Error('Unsupported format');
  const quality = [4320, 2160, 1440, 1080, 720, 480, 360, 240].includes(+b.quality) ? +b.quality : 1080;
  const mode = b.mode === 'precise' ? 'precise' : 'fast';
  return { start, end, format, quality, mode };
}

// ---------- uploads ----------
function uploadId(name, size, mtime) {
  const ext = (path.extname(name || '') || '.mp4').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 8);
  return crypto.createHash('sha1').update(`${name}|${size}|${mtime}`).digest('hex').slice(0, 20) + ext;
}

// ---------- clips library ----------
function listClips() {
  let files = [];
  try { files = fs.readdirSync(config.clipsDir); } catch {}
  return files.filter((f) => /\.(mp4|webm|mp3|m4a|ogg|opus|mkv|mov)$/i.test(f)).map((f) => {
    const st = fs.statSync(path.join(config.clipsDir, f));
    return { name: f, size: st.size, mtime: st.mtimeMs };
  }).sort((a, b) => b.mtime - a.mtime);
}
function openInExplorer(file) {
  const p = process.platform === 'win32'
    ? spawn('explorer.exe', file ? [`/select,${file}`] : [config.clipsDir], { detached: true, stdio: 'ignore' })
    : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [file ? path.dirname(file) : config.clipsDir], { detached: true, stdio: 'ignore' });
  p.on('error', () => {}); p.unref();
}

// ---------- remote mode (Colab / public link) ----------
// FASTCLIP_REMOTE=1 hides PC-only features; FASTCLIP_PASSWORD locks the site with a password.
const REMOTE = !!process.env.FASTCLIP_REMOTE;
const PASSWORD = process.env.FASTCLIP_PASSWORD || '';
function authorized(req) {
  if (!PASSWORD) return true;
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return false;
  const pass = Buffer.from(m[1], 'base64').toString().split(':').slice(1).join(':');
  const a = Buffer.from(pass), b = Buffer.from(PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(u.pathname);
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="FastClip", charset="UTF-8"', 'Content-Type': 'text/plain' });
    return res.end('Password required. Use any username and the FastClip password.');
  }
  if (REMOTE && (p === '/api/open' || (p === '/api/settings' && req.method === 'POST'))) return json(res, 403, { error: 'Not available on the online version' });
  try {
    if (p === '/api/info' && req.method === 'GET') {
      const url = (u.searchParams.get('url') || '').trim();
      if (!/^https?:\/\//i.test(url)) return json(res, 400, { error: 'Please paste a valid video link (https://...)' });
      const info = await getInfo(url);
      if (info.isLive) return json(res, 400, { error: 'Live streams cannot be clipped. Wait until the stream has ended.' });
      if (!info.duration) return json(res, 400, { error: 'Could not read the video length.' });
      // warm the 1080p mp4 stream resolution in the background so "Cut" is instant
      resolveStreams(url, 'bv*+ba/b', 'res:1080,vcodec:h264,acodec:m4a').catch(() => {});
      return json(res, 200, info);
    }
    if (p === '/api/clip' && req.method === 'POST') {
      const b = await readBody(req);
      const opts = validateClipOpts(b);
      const url = String(b.url || '').trim();
      if (!/^https?:\/\//i.test(url)) throw new Error('Invalid link');
      const job = newJob('youtube', { ...opts, url }, b.title);
      return json(res, 200, publicJob(job));
    }
    if (p === '/api/clip-local' && req.method === 'POST') {
      const b = await readBody(req);
      const opts = validateClipOpts(b);
      const job = newJob('local', { ...opts, fileId: String(b.fileId || '') }, (b.title || 'clip').replace(/\.[^.]+$/, ''));
      return json(res, 200, publicJob(job));
    }
    if (p === '/api/upload/check' && req.method === 'POST') {
      const b = await readBody(req);
      const id = uploadId(b.name, b.size, b.mtime);
      const f = path.join(UPLOADS, id);
      const exists = fs.existsSync(f) && fs.statSync(f).size === +b.size;
      return json(res, 200, { id, exists });
    }
    if (p === '/api/upload' && req.method === 'POST') {
      const id = path.basename(u.searchParams.get('id') || '');
      if (!/^[a-f0-9]{20}\.[a-z0-9]+$/.test(id)) return json(res, 400, { error: 'bad id' });
      const final = path.join(UPLOADS, id), part = final + '.part';
      const ws = fs.createWriteStream(part);
      req.pipe(ws);
      ws.on('finish', () => { fs.renameSync(part, final); json(res, 200, { id }); });
      ws.on('error', (e) => json(res, 500, { error: e.message }));
      req.on('aborted', () => { ws.destroy(); try { fs.unlinkSync(part); } catch {} });
      return;
    }
    if (p === '/api/probe' && req.method === 'GET') {
      const f = path.join(UPLOADS, path.basename(u.searchParams.get('id') || ''));
      if (!fs.existsSync(f)) return json(res, 404, { error: 'not found' });
      return json(res, 200, await probe(f));
    }
    if (p === '/api/jobs' && req.method === 'GET') return json(res, 200, [...jobs.values()].sort((a, b) => b.created - a.created).map(publicJob));
    let m;
    if ((m = /^\/api\/jobs\/([a-f0-9]+)$/.exec(p))) {
      const job = jobs.get(m[1]); if (!job) return json(res, 404, { error: 'Job not found' });
      if (req.method === 'DELETE') {
        if (job.status === 'running' || job.status === 'queued') { job.status = 'cancelled'; job.stage = 'Cancelled'; job.procs.forEach((x) => { try { x.kill(); } catch {} }); }
        else jobs.delete(job.id);
        return json(res, 200, { ok: true });
      }
      return json(res, 200, publicJob(job));
    }
    if (p === '/api/clips' && req.method === 'GET') return json(res, 200, { dir: REMOTE ? '' : config.clipsDir, clips: listClips(), remote: REMOTE });
    if ((m = /^\/api\/clips\/(.+)$/.exec(p)) && req.method === 'DELETE') {
      const f = path.join(config.clipsDir, path.basename(m[1]));
      fs.unlinkSync(f); return json(res, 200, { ok: true });
    }
    if (p === '/api/open' && req.method === 'POST') {
      const b = await readBody(req);
      openInExplorer(b.name ? path.join(config.clipsDir, path.basename(b.name)) : null);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/settings') {
      if (req.method === 'POST') {
        const b = await readBody(req);
        if (b.clipsDir) { const d = path.resolve(String(b.clipsDir)); fs.mkdirSync(d, { recursive: true }); config.clipsDir = d; }
        if (b.maxParallel) config.maxParallel = Math.min(6, Math.max(1, +b.maxParallel | 0));
        saveConfig();
      }
      return json(res, 200, { clipsDir: config.clipsDir, maxParallel: config.maxParallel });
    }
    if (p === '/api/update-engine' && req.method === 'POST') {
      try { const { out } = await run(YTDLP, ['-U']); infoCache.clear(); resolveCache.clear(); return json(res, 200, { ok: true, output: out.trim() }); }
      catch (e) { return json(res, 200, { ok: false, output: e.message }); }
    }
    if (p.startsWith('/clips/')) return serveFile(req, res, path.join(config.clipsDir, path.basename(p.slice(7))), u.searchParams.has('dl'));
    // static
    const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const file = path.join(PUB, path.normalize(rel));
    if (!file.startsWith(PUB)) { res.writeHead(403); return res.end(); }
    return serveFile(req, res, file, false);
  } catch (e) {
    return json(res, 400, { error: e.message || String(e) });
  }
});
server.requestTimeout = 0;
server.listen(config.port, '127.0.0.1', () => {
  const url = `http://localhost:${config.port}`;
  console.log(`\n  FastClip is running at ${url}\n  Clips are saved to: ${config.clipsDir}\n  Keep this window open while you use the app. Close it to stop.\n`);
  if (process.argv.includes('--open')) spawn(process.platform === 'win32' ? 'cmd' : 'xdg-open', process.platform === 'win32' ? ['/c', 'start', '', url] : [url], { detached: true, stdio: 'ignore' }).unref();
});
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`FastClip already running on port ${config.port} — opening it.`);
    if (process.argv.includes('--open')) spawn('cmd', ['/c', 'start', '', `http://localhost:${config.port}`], { detached: true, stdio: 'ignore' }).unref();
    setTimeout(() => process.exit(0), 500);
  } else throw e;
});
