import express from 'express';
import multer from 'multer';
import { spawn } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN;
const CHAT_ID = process.env.CHAT_ID;
const UPLOAD_KEY = process.env.UPLOAD_KEY || '';
const MAX_INPUT_MB = Number(process.env.MAX_INPUT_MB || 200);
const MAX_NOTE_MB = Number(process.env.MAX_NOTE_MB || 12);
const MAX_SECONDS = Number(process.env.MAX_SECONDS || 60);

if (!BOT_TOKEN || !CHAT_ID) {
  console.error('Missing BOT_TOKEN or CHAT_ID');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1);
app.use(express.static('public'));

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, os.tmpdir()),
    filename: (req, file, cb) => cb(null, `in-${randomUUID()}`),
  }),
  limits: { fileSize: MAX_INPUT_MB * 1024 * 1024, files: 1 },
});

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0
        ? resolve({ out, err })
        : reject(new Error(`${cmd} exited ${code}: ${err.slice(-600)}`))
    );
  });
}

async function probeDuration(file) {
  const { out } = await run('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=nw=1:nk=1', file,
  ]);
  const d = parseFloat(out.trim());
  return Number.isFinite(d) ? d : 0;
}

// Square crop + H.264/AAC MP4 — the format Telegram expects for a video note.
async function encodeNote(input, output, { start, duration, size }) {
  const vf =
    `scale=${size}:${size}:force_original_aspect_ratio=increase,` +
    `crop=${size}:${size},fps=30,format=yuv420p`;

  const args = ['-y', '-hide_banner', '-loglevel', 'error'];
  if (start > 0) args.push('-ss', String(start));
  args.push('-i', input, '-t', String(duration));
  args.push('-vf', vf, '-map', '0:v:0', '-map', '0:a:0?');
  args.push(
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28',
    '-threads', '2',
    '-profile:v', 'baseline', '-level', '3.1', '-pix_fmt', 'yuv420p'
  );
  args.push('-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-ar', '44100');
  args.push('-movflags', '+faststart', '-max_muxing_queue_size', '1024', output);

  await run('ffmpeg', args);
}

async function sendVideoNote(filePath, duration, size) {
  const buf = await fs.readFile(filePath);
  const form = new FormData();
  form.append('chat_id', CHAT_ID);
  form.append('duration', String(Math.max(1, Math.round(duration))));
  form.append('length', String(size));
  form.append('video', new Blob([buf], { type: 'video/mp4' }), 'note.mp4');

  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendVideoNote`, {
    method: 'POST',
    body: form,
  });
  const data = await res.json();
  if (!data.ok) throw new Error(`Telegram: ${data.description || res.status}`);
  return data.result;
}

function checkKey(req) {
  if (!UPLOAD_KEY) return true;
  const a = Buffer.from(req.get('x-upload-key') || '');
  const b = Buffer.from(UPLOAD_KEY);
  return a.length === b.length && timingSafeEqual(a, b);
}

const hits = new Map();
function allow(ip, limit = 20, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  if (arr.length >= limit) { hits.set(ip, arr); return false; }
  arr.push(now);
  hits.set(ip, arr);
  return true;
}

app.get('/api/health', async (req, res) => {
  try {
    await run('ffmpeg', ['-version']);
    res.json({ ok: true, ffmpeg: true });
  } catch {
    res.status(500).json({ ok: false, ffmpeg: false });
  }
});

let busy = false;

app.post('/api/upload', upload.single('video'), async (req, res) => {
  if (busy) {
    await fs.rm(req.file?.path, { force: true }).catch(() => {});
    return res.status(429).json({ error: 'Another clip is encoding — try again in a moment.' });
  }
  busy = true;
  const out = path.join(os.tmpdir(), `note-${randomUUID()}.mp4`);
  try {
    if (!checkKey(req)) return res.status(401).json({ error: 'Bad or missing access key.' });
    if (!allow(req.ip)) return res.status(429).json({ error: 'Too many uploads, wait a few minutes.' });
    if (!req.file) return res.status(400).json({ error: 'No file in field "video".' });

    const total = await probeDuration(req.file.path);
    if (!total) return res.status(400).json({ error: 'Could not read that video.' });

    const start = clamp(parseFloat(req.body.start) || 0, 0, Math.max(0, total - 0.5));
    const wanted = parseFloat(req.body.duration) || total - start;
    const duration = clamp(wanted, 0.5, Math.min(MAX_SECONDS, total - start));

    let size = 480, stat;
    for (const s of [480, 360, 240]) {
      size = s;
      await encodeNote(req.file.path, out, { start, duration, size: s });
      stat = await fs.stat(out);
      if (stat.size <= MAX_NOTE_MB * 1024 * 1024) break;
    }
    if (stat.size > MAX_NOTE_MB * 1024 * 1024) {
      return res.status(413).json({
        error: `Still ${(stat.size / 1048576).toFixed(1)} MB after shrinking — trim it shorter.`,
      });
    }

    const msg = await sendVideoNote(out, duration, size);
    res.json({
      ok: true,
      duration: Math.round(duration),
      sizeMB: +(stat.size / 1048576).toFixed(2),
      messageId: msg.message_id,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Server error' });
  } finally {
    busy = false;
    await fs.rm(req.file?.path, { force: true }).catch(() => {});
    await fs.rm(out, { force: true }).catch(() => {});
  }
});

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ error: `Upload: ${err.message}` });
  }
  next(err);
});

app.listen(PORT, '0.0.0.0', () => console.log(`Listening on 0.0.0.0:${PORT}`));
