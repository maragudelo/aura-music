const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 8899;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const MEDIA_DIR = path.join(ROOT, 'downloads');
const DATA_FILE = path.join(ROOT, 'library.json');
const USERS_FILE = path.join(ROOT, 'users.json');
const SESSIONS_FILE = path.join(ROOT, 'sessions.json');
const AUTH_CFG_FILE = path.join(ROOT, 'auth_config.json');
const COOKIES_FILE = path.join(ROOT, 'cookies.txt');

if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
if (!fs.existsSync(PUBLIC_DIR)) fs.mkdirSync(PUBLIC_DIR, { recursive: true });
if (process.env.YOUTUBE_COOKIES && !fs.existsSync(COOKIES_FILE)) {
  fs.writeFileSync(COOKIES_FILE, process.env.YOUTUBE_COOKIES, 'utf8');
} else if (fs.existsSync('/etc/secrets/cookies.txt') && !fs.existsSync(COOKIES_FILE)) {
  fs.copyFileSync('/etc/secrets/cookies.txt', COOKIES_FILE);
}

function getLibraryFile(user) {
  const safe = String(user || 'maria').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!safe || safe === 'maria') return DATA_FILE;
  return path.join(ROOT, `library_${safe}.json`);
}

function loadLibrary(user) {
  const file = getLibraryFile(user);
  try {
    if (fs.existsSync(file)) {
      const lib = JSON.parse(fs.readFileSync(file, 'utf8'));
      const fav = (lib.playlists || []).find((p) => p.id === 'fav' && p.name === 'Favoritas (Viajes)');
      if (fav) {
        fav.name = 'Favoritas';
        saveLibrary(lib, user);
      }
      return lib;
    }
  } catch (_) {}
  return { tracks: [], playlists: [{ id: 'fav', name: 'Favoritas', trackIds: [] }] };
}

const HOME_BRIDGE_URL = (process.env.HOME_BRIDGE_URL || (process.env.RENDER ? 'https://aura-music.tail764cd6.ts.net' : '')).replace(/\/+$/, '');
let bridgeState = { checkedAt: 0, online: false, localUrl: '' };

async function isHomeBridgeOnline() {
  if (!HOME_BRIDGE_URL) return false;
  const now = Date.now();
  if (now - bridgeState.checkedAt < 25000) return bridgeState.online;
  bridgeState.checkedAt = now;
  try {
    const r = await fetch(`${HOME_BRIDGE_URL}/api/health`, { signal: AbortSignal.timeout(1200) });
    const d = await r.json().catch(() => null);
    bridgeState.online = !!(r.ok && d && d.ok && !d.cloud);
    if (d && d.localUrl) bridgeState.localUrl = d.localUrl;
  } catch (_) {
    bridgeState.online = false;
  }
  return bridgeState.online;
}

const UPSTASH_CFG_FILE = path.join(ROOT, 'upstash_config.json');
let localUpstashCfg = {};
try { if (fs.existsSync(UPSTASH_CFG_FILE)) localUpstashCfg = JSON.parse(fs.readFileSync(UPSTASH_CFG_FILE, 'utf8')); } catch (_) {}
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || localUpstashCfg.url || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || localUpstashCfg.token || '';

async function upstashCmd(cmdArr) {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return null;
  try {
    const r = await fetch(UPSTASH_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmdArr)
    });
    return await r.json();
  } catch (_) { return null; }
}

async function hydrateFromUpstash() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  try {
    const res = await upstashCmd(['HGETALL', 'aura:files']);
    const arr = res && Array.isArray(res.result) ? res.result : [];
    for (let i = 0; i < arr.length; i += 2) {
      const name = path.basename(String(arr[i] || ''));
      const val = arr[i + 1];
      if (name && val && name.endsWith('.json')) {
        fs.writeFileSync(path.join(ROOT, name), val, 'utf8');
      }
    }
    if (arr.length) console.log(`[AURA] Restaurados ${arr.length / 2} archivos desde Upstash Cloud.`);
  } catch (_) {}
}
hydrateFromUpstash();

function syncFileToUpstash(filePath, jsonStr) {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  const name = path.basename(filePath);
  if (name === 'sessions.json' || name === 'auth_config.json') return;
  upstashCmd(['HSET', 'aura:files', name, jsonStr]).catch(() => {});
}

function saveLibrary(lib, user) {
  const file = getLibraryFile(user);
  const jsonStr = JSON.stringify(lib, null, 2);
  fs.writeFileSync(file, jsonStr, 'utf8');
  syncFileToUpstash(file, jsonStr);
}

function loadJsonFile(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {}
  return fallback;
}

function saveJsonFile(file, obj) {
  const jsonStr = JSON.stringify(obj, null, 2);
  fs.writeFileSync(file, jsonStr, 'utf8');
  syncFileToUpstash(file, jsonStr);
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

const AUTH_HMAC_SECRET = process.env.AUTH_SECRET || ('aura-hmac-' + (process.env.GOOGLE_CLIENT_ID || 'local-dev'));

function makeAuthToken(userObj) {
  const payload = Buffer.from(JSON.stringify({
    id: userObj.id,
    username: userObj.username,
    displayName: userObj.displayName,
    color: userObj.color || '#D4AF6A',
    iat: Date.now()
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_HMAC_SECRET).update(payload).digest('base64url');
  return `v2.${payload}.${sig}`;
}

function extractToken(req, urlObj) {
  const auth = req.headers['authorization'] || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const qTok = urlObj.searchParams.get('token') || '';
  if (qTok) return qTok;
  const cookieHdr = req.headers['cookie'] || '';
  const m = /(?:^|;\s*)aura_token=([^;]+)/.exec(cookieHdr);
  return m ? decodeURIComponent(m[1]) : '';
}

function setAuthCookie(res, token) {
  res.setHeader('Set-Cookie', `aura_token=${encodeURIComponent(token)}; Path=/; Max-Age=31536000; SameSite=Lax`);
}

function getAuthUser(req, urlObj) {
  const token = extractToken(req, urlObj);
  if (!token) return null;
  if (token.startsWith('v2.')) {
    const parts = token.split('.');
    if (parts.length === 3) {
      const expected = crypto.createHmac('sha256', AUTH_HMAC_SECRET).update(parts[1]).digest('base64url');
      if (parts[2] === expected) {
        try {
          const parsed = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
          if (parsed && parsed.id) {
            const users = loadJsonFile(USERS_FILE, []);
            let found = users.find((u) => u.id === parsed.id);
            if (!found) {
              found = {
                id: parsed.id,
                username: parsed.username || parsed.id,
                displayName: parsed.displayName || parsed.username || parsed.id,
                salt: 'restored',
                passwordHash: '',
                color: parsed.color || '#D4AF6A',
                createdAt: new Date().toISOString()
              };
              users.push(found);
              saveJsonFile(USERS_FILE, users);
            }
            return found;
          }
        } catch (_) {}
      }
    }
  }
  const sessions = loadJsonFile(SESSIONS_FILE, {});
  const userId = sessions[token];
  if (!userId) return null;
  const users = loadJsonFile(USERS_FILE, []);
  return users.find((u) => u.id === userId) || null;
}

function getLocalIP() {
  const nets = os.networkInterfaces();
  let fallback = '';
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(net.address)) return net.address;
        if (!fallback && !net.address.startsWith('100.')) fallback = net.address;
      }
    }
  }
  return fallback || '127.0.0.1';
}

function spawnYtDlpRaw(finalArgs, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const p = spawn('yt-dlp', finalArgs, { windowsHide: true });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { p.kill('SIGKILL'); } catch (_) {}
      reject(new Error('yt-dlp timeout'));
    }, timeoutMs);
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0 || code === 101) resolve(out);
      else reject(new Error(err || `yt-dlp exit ${code}`));
    });
    p.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
  });
}

let lastCookieRefreshAt = 0;
let cookieRefreshPromise = null;
async function autoRefreshYouTubeCookies() {
  if (process.platform !== 'win32') return false;
  const now = Date.now();
  if (now - lastCookieRefreshAt < 10 * 60 * 1000) return false;
  if (cookieRefreshPromise) return cookieRefreshPromise;
  lastCookieRefreshAt = now;
  cookieRefreshPromise = (async () => {
    const browsers = process.platform === 'win32'
      ? ['edge', 'firefox', 'brave', 'chrome']
      : ['firefox', 'chrome', 'chromium'];
    for (const b of browsers) {
      try {
        await spawnYtDlpRaw([
          '--cookies-from-browser', b,
          '--cookies', COOKIES_FILE,
          '--skip-download',
          '--no-warnings',
          'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
        ]);
        if (fs.existsSync(COOKIES_FILE) && fs.statSync(COOKIES_FILE).size > 200) {
          console.log(`[AURA] Cookies de YouTube actualizadas automáticamente desde ${b}.`);
          return true;
        }
      } catch (_) {}
    }
    return false;
  })();
  try {
    return await cookieRefreshPromise;
  } finally {
    cookieRefreshPromise = null;
  }
}

async function runYtDlp(args, timeoutMs = 12000) {
  const baseArgs = ['--js-runtimes', 'node', '--concurrent-fragments', '4', ...args];
  if (process.env.PROXY_URL) baseArgs.unshift('--proxy', process.env.PROXY_URL);
  const withCookies = fs.existsSync(COOKIES_FILE)
    ? ['--cookies', COOKIES_FILE, ...baseArgs]
    : baseArgs;
  try {
    return await spawnYtDlpRaw(withCookies, timeoutMs);
  } catch (err) {
    if (!/not a bot|cookies|sign in|confirm you|403|available|blocked|age|timeout/i.test(err.message || '')) {
      throw err;
    }
    const refreshed = await autoRefreshYouTubeCookies();
    if (refreshed && fs.existsSync(COOKIES_FILE)) {
      try {
        return await spawnYtDlpRaw(['--cookies', COOKIES_FILE, ...baseArgs], timeoutMs);
      } catch (_) {}
    }
    return await spawnYtDlpRaw(['--extractor-args', 'youtube:player_client=tv,web_embedded,mweb', ...baseArgs], timeoutMs);
  }
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(obj));
}

function fetchHttpsJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'MiSpotifyApp/1.0' } }, (r) => {
      let data = '';
      r.on('data', (c) => { data += c; });
      r.on('end', () => {
        try { resolve(JSON.parse(data || 'null')); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error('Timeout')); });
    req.on('error', reject);
  });
}

async function fetchOfficialCover(title, artist) {
  const cleanTitle = cleanQueryText(title)
    .replace(/\s*-\s*(remastered|deluxe|bonus|live|acoustic|radio edit).*$/i, '')
    .trim();
  const primaryArtist = String(artist || '').split(/[,;&]/)[0].trim();
  const q1 = cleanQueryText(`${cleanTitle} ${primaryArtist}`);
  if (!q1) return '';
  try {
    const data = await fetchHttpsJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q1)}&entity=song&limit=1`, 1800);
    const art = data && Array.isArray(data.results) && data.results[0] && data.results[0].artworkUrl100;
    if (art) return String(art).replace('100x100bb', '600x600bb');
  } catch (_) {}
  try {
    const dz = await fetchHttpsJson(`https://api.deezer.com/search?q=${encodeURIComponent(q1)}&limit=1`, 1800);
    const dArt = dz && Array.isArray(dz.data) && dz.data[0] && dz.data[0].album && (dz.data[0].album.cover_big || dz.data[0].album.cover_medium);
    if (dArt) return dArt;
  } catch (_) {}
  if (cleanTitle && cleanTitle !== q1) {
    try {
      const dz2 = await fetchHttpsJson(`https://api.deezer.com/search?q=${encodeURIComponent(cleanTitle)}&limit=1`, 1500);
      const dArt2 = dz2 && Array.isArray(dz2.data) && dz2.data[0] && dz2.data[0].album && (dz2.data[0].album.cover_big || dz2.data[0].album.cover_medium);
      if (dArt2) return dArt2;
    } catch (_) {}
  }
  return '';
}

function cleanQueryText(str) {
  return String(str || '')
    .replace(/\((official|video|audio|lyrics|lyric|visualizer|hd|4k|en vivo|live|bonus|deluxe|remaster|with|feat).*?\)/gi, '')
    .replace(/\[(official|video|audio|lyrics|lyric|visualizer|hd|4k|bonus|deluxe).*?\]/gi, '')
    .replace(/\s*-\s*(remastered|deluxe|bonus|live|acoustic|radio edit|version).*$/i, '')
    .replace(/\b(ft\.?|feat\.?|official video|official audio|video oficial|letra)\b/gi, '')
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch (_) { resolve({}); }
    });
  });
}

function serveFileWithRange(req, res, filePath, mimeType) {
  if (!fs.existsSync(filePath)) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : total - 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': (end - start) + 1,
      'Content-Type': mimeType,
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Content-Type': mimeType,
      'Access-Control-Allow-Origin': '*',
    });
    fs.createReadStream(filePath).pipe(res);
  }
}

const streamLocks = new Map();

const jamRooms = new Map();

function downloadStreamWithFfmpeg(audioUrl, outPath) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-i', audioUrl,
      '-vn', '-c:a', 'aac', '-b:a', '256k',
      '-movflags', '+faststart',
      outPath
    ], { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('close', (code) => {
      if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 10000) resolve(outPath);
      else reject(new Error(err || `ffmpeg exit ${code}`));
    });
    p.on('error', reject);
  });
}

async function tryPipedOrInvidiousAudio(ytId, outPath) {
  if (!ytId || ytId.length !== 11) return false;
  const candidates = [
    { type: 'piped', url: `https://pipedapi.kavin.rocks/streams/${ytId}` },
    { type: 'piped', url: `https://pipedapi.adminforge.de/streams/${ytId}` },
    { type: 'inv', url: `https://inv.nadeko.net/api/v1/videos/${ytId}` },
    { type: 'inv', url: `https://invidious.nerdvpn.de/api/v1/videos/${ytId}` }
  ];
  try {
    const audioUrl = await Promise.any(candidates.map(async (c) => {
      const data = await fetchHttpsJson(c.url, 3500);
      if (c.type === 'piped') {
        const streams = (data && Array.isArray(data.audioStreams)) ? data.audioStreams : [];
        const best = streams.find((s) => s.mimeType && s.mimeType.includes('mp4') && s.url) || streams.find((s) => s.url);
        if (best && best.url) return best.url;
      } else {
        const fmts = (data && Array.isArray(data.adaptiveFormats)) ? data.adaptiveFormats : [];
        const best = fmts.find((f) => f.type && f.type.includes('audio/mp4') && f.url) || fmts.find((f) => f.type && f.type.startsWith('audio/') && f.url);
        if (best && best.url) return best.url;
      }
      throw new Error('No audio stream');
    }));
    await downloadStreamWithFfmpeg(audioUrl, outPath);
    return true;
  } catch (_) {
    return false;
  }
}

function findCachedStreamFile(cacheKey) {
  for (const ext of ['m4a', 'mp3', 'aac', 'webm', 'ogg']) {
    const fp = path.join(MEDIA_DIR, `stream_${cacheKey}.${ext}`);
    if (fs.existsSync(fp) && fs.statSync(fp).size > 10000) return fp;
  }
  return null;
}

async function fastSearchYouTube(q, limit = 40) {
  const r = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(4000)
  });
  const html = await r.text();
  const marker = 'var ytInitialData = ';
  const idx = html.indexOf(marker);
  if (idx < 0) return [];
  const start = idx + marker.length;
  const end = html.indexOf(';</script>', start);
  if (end < 0) return [];
  const data = JSON.parse(html.slice(start, end));
  const items = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object' || items.length >= limit) return;
    if (node.videoRenderer && node.videoRenderer.videoId) {
      const v = node.videoRenderer;
      const title = (v.title && v.title.runs && v.title.runs[0] && v.title.runs[0].text) || 'Sin título';
      const artist = (v.ownerText && v.ownerText.runs && v.ownerText.runs[0] && v.ownerText.runs[0].text) || 'YouTube';
      const durTxt = (v.lengthText && v.lengthText.simpleText) || '';
      const parts = durTxt.split(':').map(Number);
      const duration = parts.length === 2 ? parts[0] * 60 + parts[1] : (parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : 0);
      items.push({
        id: v.videoId,
        title,
        artist,
        duration,
        thumbnail: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
        url: `https://www.youtube.com/watch?v=${v.videoId}`,
        source: 'YouTube'
      });
      return;
    }
    if (Array.isArray(node)) node.forEach(walk);
    else Object.values(node).forEach(walk);
  };
  walk(data);
  return items;
}

async function fastResolveYouTubeId(q) {
  if (!q) return '';
  try {
    const r = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(q)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(2500)
    });
    const html = await r.text();
    const m = /"videoId":"([a-zA-Z0-9_-]{11})"/.exec(html);
    return m ? m[1] : '';
  } catch (_) {
    return '';
  }
}

function makeStreamCacheKey(id, ytTarget, fallbackQ) {
  const isSc = String(id || '').startsWith('sc_') || /soundcloud\.com|^scsearch/i.test(String(ytTarget || ''));
  if (id === 'sp' || isSc) {
    return crypto.createHash('md5').update(String(fallbackQ || ytTarget || id)).digest('hex').slice(0, 12);
  }
  return id;
}

let __scCid = { val: '', exp: 0 };
async function getScClientId() {
  if (__scCid.val && __scCid.exp > Date.now()) return __scCid.val;
  try {
    const html = await (await fetch('https://soundcloud.com', { signal: AbortSignal.timeout(3000) })).text();
    const scripts = [...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"'\s]+\.js/g)].map((m) => m[0]);
    for (const s of scripts.slice(-5).reverse()) {
      const js = await (await fetch(s, { signal: AbortSignal.timeout(3000) })).text();
      const m = /client_id\s*:\s*["']([a-zA-Z0-9]{20,40})["']/.exec(js);
      if (m) {
        __scCid = { val: m[1], exp: Date.now() + 6 * 3600 * 1000 };
        return m[1];
      }
    }
  } catch (_) {}
  return '';
}
setTimeout(() => { getScClientId().catch(() => {}); }, 400);

async function scFastDirect(cleanQ, wantsRemix) {
  const cid = await getScClientId();
  if (!cid) throw new Error('No SC cid');
  const data = await fetchHttpsJson(`https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(cleanQ)}&client_id=${cid}&limit=6`, 2500);
  const col = (data && Array.isArray(data.collection)) ? data.collection : [];
  const isRemixTitle = (t) => /\b(remix|slowed|sped up|nightcore|cover|karaoke|8d|reverb|mashup)\b/i.test(String(t || ''));
  const candidates = col.map((tr) => {
    if (!tr || tr.streamable === false || tr.policy === 'SNIP') return null;
    const trans = (tr.media && Array.isArray(tr.media.transcodings)) ? tr.media.transcodings : [];
    const prog = trans.find((t) => t.format && t.format.protocol === 'progressive' && !t.snipped && t.url && !t.url.includes('/preview'));
    const dur = Math.round((tr.duration || 0) / 1000);
    return (prog && dur > 45) ? { progUrl: prog.url, dur, isRemix: isRemixTitle(tr.title), policy: tr.policy } : null;
  }).filter(Boolean);
  const picked =
    (!wantsRemix && candidates.find((c) => !c.isRemix)) ||
    candidates[0];
  if (!picked) throw new Error('No full SC track');
  const sep = picked.progUrl.includes('?') ? '&' : '?';
  const res = await fetchHttpsJson(`${picked.progUrl}${sep}client_id=${cid}`, 2000);
  if (res && res.url && !res.url.includes('/preview')) return res.url;
  throw new Error('No full SC stream url');
}

async function scSearchFast(q, limit = 6) {
  try {
    const cid = await getScClientId();
    if (!cid) return [];
    const data = await fetchHttpsJson(`https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(q)}&client_id=${cid}&limit=10`, 2500);
    const col = (data && Array.isArray(data.collection)) ? data.collection : [];
    const all = col.map((tr) => {
      if (!tr || tr.streamable === false || tr.policy === 'SNIP') return null;
      const trans = (tr.media && Array.isArray(tr.media.transcodings)) ? tr.media.transcodings : [];
      const hasFull = trans.some((t) => !t.snipped && t.url && !t.url.includes('/preview'));
      if (!hasFull) return null;
      const thumb = tr.artwork_url ? String(tr.artwork_url).replace('-large', '-t500x500') : '';
      return {
        id: 'sc_' + (tr.id || crypto.createHash('md5').update(tr.permalink_url || tr.title || '').digest('hex').slice(0, 8)),
        title: tr.title || 'Sin título',
        artist: (tr.user && tr.user.username) || 'SoundCloud',
        duration: Math.round((tr.duration || 0) / 1000),
        thumbnail: thumb,
        url: tr.permalink_url || '',
        source: 'SoundCloud'
      };
    }).filter(Boolean);
    const full = all.filter((x) => x.duration > 45);
    return (full.length ? full : all).slice(0, limit);
  } catch (_) {
    return [];
  }
}

const streamUrlCache = new Map();

async function resolveDirectStreamUrl(cacheKey, targetUrl, fallbackQ) {
  const cached = streamUrlCache.get(cacheKey);
  if (cached && cached.exp > Date.now() && cached.url) return cached.url;

  const ytMatch = /(?:v=|\/)([a-zA-Z0-9_-]{11})(?:[&?]|$)/.exec(String(targetUrl || ''));
  let ytId = ytMatch ? ytMatch[1] : (cacheKey && cacheKey.length === 11 ? cacheKey : '');
  const cleanQ = [...new Set(String(fallbackQ || '').split(/\s+/).filter(Boolean))].join(' ');
  const isScDirect = /soundcloud\.com|^scsearch/i.test(String(targetUrl || ''));

  // Resolver YouTube ID en <0.4s si venía de búsqueda rápida/Spotify (id=sp)
  if (!ytId && !isScDirect && cleanQ) {
    ytId = await fastResolveYouTubeId(cleanQ);
  }

  // En PC local (IP residencial), competir yt-dlp en paralelo con scFastDirect/Piped (<1.5s en vez de esperar 8s)
  const localYtPromise = (!process.env.RENDER)
    ? (async () => {
        const ytTarget = isScDirect ? targetUrl : (ytId ? `https://www.youtube.com/watch?v=${ytId}` : (cleanQ ? `ytsearch1:${cleanQ}` : ''));
        if (!ytTarget) throw new Error('No ytTarget');
        const out = await spawnYtDlpRaw([
          '--js-runtimes', 'node',
          '--force-ipv4',
          '-f', 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=mp3]/bestaudio[ext!=webm]',
          '-g',
          '--no-playlist',
          '--no-warnings',
          ytTarget
        ], 15000);
        const urlLine = out.trim().split(/\r?\n/).find((l) => /^https?:\/\//i.test(l) && !l.includes('.m3u8'));
        if (urlLine) return urlLine.trim();
        throw new Error('No yt url');
      })()
    : Promise.reject(new Error('Cloud'));

  const pipedRace = ytId
    ? Promise.any([
        { type: 'piped', url: `https://pipedapi.kavin.rocks/streams/${ytId}` },
        { type: 'piped', url: `https://pipedapi.adminforge.de/streams/${ytId}` },
        { type: 'inv', url: `https://inv.nadeko.net/api/v1/videos/${ytId}` },
        { type: 'inv', url: `https://invidious.nerdvpn.de/api/v1/videos/${ytId}` }
      ].map(async (c) => {
        const data = await fetchHttpsJson(c.url, 3000);
        if (c.type === 'piped') {
          const streams = (data && Array.isArray(data.audioStreams)) ? data.audioStreams : [];
          const best = streams.find((s) => s.mimeType && (s.mimeType.includes('mp4') || s.mimeType.includes('mpeg')) && s.url);
          if (best && best.url && !best.url.includes('.m3u8')) return best.url;
        } else {
          const fmts = (data && Array.isArray(data.adaptiveFormats)) ? data.adaptiveFormats : [];
          const best = fmts.find((f) => f.type && (f.type.includes('audio/mp4') || f.type.includes('audio/mpeg')) && f.url);
          if (best && best.url && !best.url.includes('.m3u8')) return best.url;
        }
        throw new Error('No audio');
      }))
    : Promise.reject(new Error('No ytId'));

  const ytInnertubeRace = ytId
    ? (async () => {
        const r = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'com.google.android.apps.youtube.vr.oculus/1.57.29 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip' },
          body: JSON.stringify({
            videoId: ytId,
            context: { client: { clientName: 'ANDROID_VR', clientVersion: '1.57.29', androidSdkVersion: 32 } }
          }),
          signal: AbortSignal.timeout(2500)
        });
        const d = await r.json();
        const fmts = (d && d.streamingData && Array.isArray(d.streamingData.adaptiveFormats)) ? d.streamingData.adaptiveFormats : [];
        const best = fmts.find((f) => f.mimeType && (f.mimeType.includes('audio/mp4') || f.mimeType.includes('audio/mpeg')) && f.url);
        if (best && best.url) return best.url;
        throw new Error('No innertube audio');
      })()
    : Promise.reject(new Error('No ytId'));

  const scFastRace = cleanQ
    ? scFastDirect(cleanQ, /\b(remix|slowed|sped up|nightcore|cover|karaoke)\b/i.test(cleanQ))
    : Promise.reject(new Error('No query'));

  try {
    const fastWinner = await Promise.any([localYtPromise, ytInnertubeRace, scFastRace, pipedRace]);
    if (fastWinner) {
      streamUrlCache.set(cacheKey, { url: fastWinner, exp: Date.now() + 15 * 60 * 1000 });
      return fastWinner;
    }
  } catch (_) {}

  // Solo usar yt-dlp scsearch5 como último respaldo si fallaron scFastDirect y Piped/Invidious
  if (!cleanQ) return '';
  try {
    const wantsRemix = /\b(remix|slowed|sped up|nightcore|cover|karaoke)\b/i.test(cleanQ);
    const out = await spawnYtDlpRaw([
      '-f', 'bestaudio[protocol^=http][ext=m4a]/bestaudio[protocol^=http][ext=mp3]/bestaudio[protocol^=http]',
      '--print', '%(duration)s %(title)s ||| %(url)s',
      '--no-warnings',
      '--ignore-errors',
      '--playlist-end', '5',
      `scsearch5:${cleanQ}`
    ], 14000);
    const candidates = out.trim().split(/\r?\n/).map((l) => {
      const sep = l.indexOf(' ||| ');
      if (sep < 0) return null;
      const left = l.slice(0, sep).trim();
      const sp = left.indexOf(' ');
      const dur = sp > 0 ? (Number(left.slice(0, sp)) || 0) : 0;
      const titleTxt = sp > 0 ? left.slice(sp + 1) : left;
      const u = l.slice(sep + 5).trim();
      const isRemix = /\b(remix|slowed|sped up|nightcore|cover|karaoke|8d|reverb|mashup)\b/i.test(titleTxt);
      return (/^https?:\/\//i.test(u) && !u.includes('.m3u8')) ? { dur, isRemix, url: u } : null;
    }).filter(Boolean);
    const picked =
      (!wantsRemix && candidates.find((c) => c.dur > 45 && !c.isRemix)) ||
      candidates.find((c) => c.dur > 45) ||
      (!wantsRemix && candidates.find((c) => !c.isRemix)) ||
      candidates[0];
    if (picked && picked.url) {
      streamUrlCache.set(cacheKey, { url: picked.url, exp: Date.now() + 15 * 60 * 1000 });
      return picked.url;
    }
  } catch (_) {}
  return '';
}

function proxyRemoteAudio(req, res, remoteUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(remoteUrl);
    const mod = u.protocol === 'http:' ? require('http') : https;
    const headers = { 'User-Agent': 'Mozilla/5.0' };
    if (req.headers.range) headers['Range'] = req.headers.range;
    const up = mod.get(remoteUrl, { headers }, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
        r.resume();
        return proxyRemoteAudio(req, res, r.headers.location).then(resolve, reject);
      }
      if (r.statusCode >= 400) {
        r.resume();
        return reject(new Error(`Upstream HTTP ${r.statusCode}`));
      }
      const outHeaders = {
        'Content-Type': r.headers['content-type'] || 'audio/mpeg',
        'Accept-Ranges': r.headers['accept-ranges'] || 'bytes',
        'Access-Control-Allow-Origin': '*'
      };
      if (r.headers['content-length']) outHeaders['Content-Length'] = r.headers['content-length'];
      if (r.headers['content-range']) outHeaders['Content-Range'] = r.headers['content-range'];
      res.writeHead(r.statusCode || 200, outHeaders);
      r.pipe(res);
      r.on('end', resolve);
      r.on('error', reject);
    });
    up.setTimeout(30000, () => up.destroy(new Error('Upstream timeout')));
    up.on('error', reject);
  });
}

function ensureStreamCached(cacheKey, targetUrl, fallbackQ) {
  const outPath = path.join(MEDIA_DIR, `stream_${cacheKey}.m4a`);
  const existing0 = findCachedStreamFile(cacheKey);
  if (existing0) return Promise.resolve(existing0);
  if (streamLocks.has(cacheKey)) return streamLocks.get(cacheKey);
  const cleanPartial = () => {
    for (const ext of ['m4a', 'mp3', 'aac', 'webm', 'ogg', 'part']) {
      try {
        const fp = path.join(MEDIA_DIR, `stream_${cacheKey}.${ext}`);
        if (fs.existsSync(fp) && fs.statSync(fp).size <= 10000) fs.unlinkSync(fp);
      } catch (_) {}
    }
  };
  const p = (async () => {
    const isSpSearch = String(targetUrl || '').startsWith('ytsearch');
    const skipBlockedYt = Boolean(process.env.RENDER && !process.env.PROXY_URL);
    if (!isSpSearch && !skipBlockedYt) {
      try {
        await runYtDlp([
          '-f', 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=mp3]/bestaudio[ext!=webm]',
          '--no-playlist',
          '--no-warnings',
          '-o', outPath,
          targetUrl
        ], process.env.RENDER ? 5000 : 12000);
        const hit1 = findCachedStreamFile(cacheKey);
        if (hit1) return hit1;
      } catch (e1) { console.error('[Capa1]', e1.message); }
      cleanPartial();

      // Capa 2: Piped / Invidious (sin cookies en servidores en la nube)
      const ytMatch = /(?:v=|\/)([a-zA-Z0-9_-]{11})(?:[&?]|$)/.exec(String(targetUrl || ''));
      const ytId = ytMatch ? ytMatch[1] : (cacheKey && cacheKey.length === 11 ? cacheKey : '');
      if (ytId) {
        const okPiped = await tryPipedOrInvidiousAudio(ytId, outPath);
        const hit2 = okPiped ? findCachedStreamFile(cacheKey) : null;
        if (hit2) return hit2;
        cleanPartial();
      }
    }

    // Capa 3: Versión alternativa en YouTube / YouTube Music (solo si no está bloqueado en nube sin proxy)
    const cleanQ = [...new Set(String(fallbackQ || '').split(/\s+/).filter(Boolean))].join(' ');
    if (cleanQ) {
      if (!skipBlockedYt) {
        try {
          await spawnYtDlpRaw([
            '--js-runtimes', 'node',
            '--extractor-args', 'youtube:player_client=tv,web_embedded,mweb',
            '-f', 'bestaudio[ext=m4a]/bestaudio[acodec^=mp4a]/bestaudio[ext=mp3]/bestaudio[ext!=webm]',
            '--max-downloads', '1',
            '--ignore-errors',
            '--no-warnings',
            '-o', outPath,
            `ytsearch2:${cleanQ} official audio`
          ], 10000);
          const hit3 = findCachedStreamFile(cacheKey);
          if (hit3) return hit3;
        } catch (e3) { console.error('[Capa3]', e3.message); }
        cleanPartial();
      }

      // Capa 4: Respaldo rápido en la nube (scsearch3 sin match-filter lento)
      try {
        await spawnYtDlpRaw([
          '-f', 'bestaudio',
          '--extract-audio',
          '--audio-format', 'm4a',
          '--max-downloads', '1',
          '--ignore-errors',
          '--no-warnings',
          '-o', outPath,
          `scsearch3:${cleanQ}`
        ], 45000);
      } catch (e4) { console.error('[Capa4]', e4.message); }
      const hit4 = findCachedStreamFile(cacheKey);
      if (hit4) return hit4;
    }
    throw new Error('No se pudo obtener el audio de esta pista.');
  })().finally(() => {
    streamLocks.delete(cacheKey);
  });
  streamLocks.set(cacheKey, p);
  return p;
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = urlObj.pathname;
  const authUser = getAuthUser(req, urlObj);
  const reqUser = authUser ? authUser.id : (urlObj.searchParams.get('user') || req.headers['x-user'] || 'maria');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,Authorization,x-user',
    });
    return res.end();
  }

  if (pathname === '/api/health') {
    const isCloud = Boolean(process.env.PORT);
    return sendJson(res, 200, { ok: true, cloud: isCloud, localUrl: isCloud ? '' : `http://${getLocalIP()}:${PORT}` });
  }

  // 0b) Pre-cargar siguiente canción para que suene sin demora
  if (pathname === '/api/prefetch' && req.method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const fallbackQ = cleanQueryText(body.q || '');
    if (id) {
      const ytTarget = id === 'sp' && fallbackQ ? `ytsearch1:${fallbackQ}` : `https://www.youtube.com/watch?v=${id}`;
      const cacheKey = makeStreamCacheKey(id, ytTarget, fallbackQ);
      resolveDirectStreamUrl(cacheKey, ytTarget, fallbackQ).catch(() => {});
      ensureStreamCached(cacheKey, ytTarget, fallbackQ).catch(() => {});
    }
    return sendJson(res, 200, { ok: true });
  }

  // 0b-bis) Social: Amigos / Contactos
  const loadFriends = (uid) => loadJsonFile(path.join(ROOT, `friends_${uid}.json`), []);
  const saveFriends = (uid, list) => saveJsonFile(path.join(ROOT, `friends_${uid}.json`), [...new Set(list)]);

  if (pathname === '/api/social/friends' && req.method === 'GET') {
    const users = loadJsonFile(USERS_FILE, []);
    const me = users.find((u) => u.id === reqUser);
    const friendIds = loadFriends(reqUser).filter((id) => id !== reqUser);
    const friends = friendIds
      .map((id) => users.find((u) => u.id === id))
      .filter(Boolean)
      .map((u) => ({ id: u.id, username: u.username, displayName: u.displayName, color: u.color }));
    return sendJson(res, 200, {
      myId: reqUser,
      myUsername: me ? me.username : reqUser,
      myDisplayName: me ? me.displayName : reqUser,
      friends
    });
  }

  if (pathname === '/api/social/friends' && req.method === 'POST') {
    const body = await readBody(req);
    const q = String(body.query || '').trim().toLowerCase();
    if (!q) return sendJson(res, 400, { error: 'Escribe el correo o nombre de usuario de tu amigo.' });
    const users = loadJsonFile(USERS_FILE, []);
    const target = users.find((u) =>
      u.id !== reqUser && (
        String(u.username || '').toLowerCase() === q ||
        String(u.id || '').toLowerCase() === q ||
        String(u.displayName || '').toLowerCase() === q
      )
    ) || users.find((u) =>
      u.id !== reqUser && (
        String(u.username || '').toLowerCase().includes(q) ||
        String(u.displayName || '').toLowerCase().includes(q)
      )
    );
    if (!target) {
      return sendJson(res, 404, {
        error: 'No encontramos esa cuenta todavía. Pídele que inicie sesión una vez en AURA con Google o usuario y vuelve a intentar.'
      });
    }
    const myFriends = loadFriends(reqUser);
    if (!myFriends.includes(target.id)) myFriends.push(target.id);
    saveFriends(reqUser, myFriends);
    const theirFriends = loadFriends(target.id);
    if (!theirFriends.includes(reqUser)) theirFriends.push(reqUser);
    saveFriends(target.id, theirFriends);
    const friend = { id: target.id, username: target.username, displayName: target.displayName, color: target.color };
    return sendJson(res, 200, { ok: true, friend });
  }

  if (pathname === '/api/social/friends/remove' && req.method === 'POST') {
    const body = await readBody(req);
    const friendId = String(body.friendId || '').trim();
    const myFriends = loadFriends(reqUser).filter((id) => id !== friendId);
    saveFriends(reqUser, myFriends);
    return sendJson(res, 200, { ok: true });
  }

  // 0c) Social: Enviar música, Blend, Playlists Colaborativas y Jam en vivo
  if (pathname === '/api/social/inbox' && req.method === 'GET') {
    const inboxFile = path.join(ROOT, `inbox_${reqUser}.json`);
    return sendJson(res, 200, { items: loadJsonFile(inboxFile, []) });
  }

  if (pathname === '/api/social/send' && req.method === 'POST') {
    const body = await readBody(req);
    const toUser = String(body.toUser || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!toUser || !body.track) return sendJson(res, 400, { error: 'Falta destinatario o canción.' });
    const inboxFile = path.join(ROOT, `inbox_${toUser}.json`);
    const items = loadJsonFile(inboxFile, []);
    const senderName = authUser ? authUser.displayName : reqUser;
    items.unshift({ ...body.track, sentBy: senderName, sentAt: new Date().toISOString() });
    saveJsonFile(inboxFile, items.slice(0, 50));
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/social/blend' && req.method === 'POST') {
    const body = await readBody(req);
    const withUser = String(body.withUser || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!withUser) return sendJson(res, 400, { error: 'Elige con quién hacer el Blend.' });
    const myLib = loadLibrary(reqUser);
    const otherLib = loadLibrary(withUser);
    const mixed = [];
    const maxLen = Math.max(myLib.tracks.length, otherLib.tracks.length, 1);
    for (let i = 0; i < Math.min(maxLen, 20); i++) {
      if (myLib.tracks[i]) mixed.push(myLib.tracks[i]);
      if (otherLib.tracks[i]) mixed.push(otherLib.tracks[i]);
    }
    const users = loadJsonFile(USERS_FILE, []);
    const myName = (users.find((u) => u.id === reqUser)?.displayName) || reqUser;
    const otherName = (users.find((u) => u.id === withUser)?.displayName) || withUser;
    const plName = `Blend: ${myName} + ${otherName}`;
    const plId = 'blend_' + Date.now();
    for (const [targetId, targetLib] of [[reqUser, myLib], [withUser, otherLib]]) {
      const ids = [];
      for (const t of mixed) {
        if (!targetLib.tracks.some((x) => x.trackId === t.trackId)) targetLib.tracks.unshift(t);
        if (!ids.includes(t.trackId)) ids.push(t.trackId);
      }
      targetLib.playlists.unshift({ id: plId, name: plName, trackIds: ids, collabWith: [reqUser, withUser] });
      saveLibrary(targetLib, targetId);
    }
    return sendJson(res, 200, { ok: true, playlistName: plName, count: mixed.length, library: myLib });
  }

  if (pathname === '/api/social/collab' && req.method === 'POST') {
    const body = await readBody(req);
    const withUser = String(body.withUser || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const playlistId = String(body.playlistId || '');
    if (!withUser || !playlistId) return sendJson(res, 400, { error: 'Falta playlist o usuario.' });
    const myLib = loadLibrary(reqUser);
    const otherLib = loadLibrary(withUser);
    const pl = myLib.playlists.find((p) => p.id === playlistId);
    if (!pl) return sendJson(res, 404, { error: 'Playlist no encontrada.' });
    pl.collabWith = [...new Set([...(pl.collabWith || []), reqUser, withUser])];
    saveLibrary(myLib, reqUser);
    const tracksToCopy = pl.trackIds.map((id) => myLib.tracks.find((t) => t.trackId === id)).filter(Boolean);
    for (const t of tracksToCopy) {
      if (!otherLib.tracks.some((x) => x.trackId === t.trackId)) otherLib.tracks.unshift(t);
    }
    if (!otherLib.playlists.some((p) => p.id === pl.id)) {
      otherLib.playlists.unshift({ ...pl, name: `${pl.name} (Colaborativa)` });
      saveLibrary(otherLib, withUser);
    }
    return sendJson(res, 200, { ok: true, library: myLib });
  }

  if (pathname === '/api/social/jam' && req.method === 'GET') {
    const room = String(urlObj.searchParams.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    return sendJson(res, 200, { room, state: jamRooms.get(room) || null });
  }

  if (pathname === '/api/social/jam' && req.method === 'POST') {
    const body = await readBody(req);
    const room = String(body.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!room) return sendJson(res, 400, { error: 'Falta código de sala.' });
    const hostName = authUser ? authUser.displayName : reqUser;
    const jamState = {
      room,
      host: hostName,
      track: body.track || null,
      playing: !!body.playing,
      position: Number(body.position || 0),
      updatedAt: Date.now()
    };
    jamRooms.set(room, jamState);
    return sendJson(res, 200, { ok: true, state: jamState });
  }

  if (pathname === '/privacy') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!DOCTYPE html><html lang="es"><body style="font-family:sans-serif;background:#0A0809;color:#F7F3EE;padding:40px;max-width:640px;margin:auto;"><h2>Política de Privacidad · AURA Music</h2><p>AURA Music únicamente utiliza tu nombre y correo de Google para crear y separar tu perfil de música y listas de reproducción personales. No compartimos ni vendemos datos a terceros.</p></body></html>');
  }

  // 0) Auth & Perfiles estilo Spotify
  if (pathname === '/api/auth/profiles' && req.method === 'GET') {
    const users = loadJsonFile(USERS_FILE, []);
    return sendJson(res, 200, {
      profiles: users.map((u) => ({ id: u.id, username: u.username, displayName: u.displayName, color: u.color }))
    });
  }

  if (pathname === '/api/auth/config' && req.method === 'GET') {
    const cfg = loadJsonFile(AUTH_CFG_FILE, {});
    return sendJson(res, 200, { googleClientId: process.env.GOOGLE_CLIENT_ID || cfg.googleClientId || '' });
  }

  if (pathname === '/api/auth/config' && req.method === 'POST') {
    const body = await readBody(req);
    const clientId = String(body.googleClientId || '').trim();
    saveJsonFile(AUTH_CFG_FILE, { googleClientId: clientId });
    return sendJson(res, 200, { ok: true, googleClientId: clientId });
  }

  if (pathname === '/api/auth/google' && req.method === 'POST') {
    const body = await readBody(req);
    const credential = String(body.credential || '').trim();
    const cfg = loadJsonFile(AUTH_CFG_FILE, {});
    const expectedAud = process.env.GOOGLE_CLIENT_ID || cfg.googleClientId || '';
    if (!credential || !expectedAud) {
      return sendJson(res, 400, { error: 'Falta Google Client ID en ⚙️ Ajustes.' });
    }
    try {
      const info = await fetchHttpsJson(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
      if (!info || info.aud !== expectedAud || !info.sub) {
        return sendJson(res, 401, { error: 'Token de Google inválido.' });
      }
      const userId = 'g_' + String(info.sub).replace(/[^a-zA-Z0-9_-]/g, '');
      const users = loadJsonFile(USERS_FILE, []);
      let found = users.find((u) => u.id === userId);
      if (!found) {
        const colors = ['#D4AF6A', '#A83B4A', '#34D399', '#8B5CF6', '#EC4899'];
        found = {
          id: userId,
          username: String(info.email || userId).toLowerCase(),
          displayName: info.name || info.email || 'Usuario Google',
          salt: 'google-oauth',
          passwordHash: '',
          color: colors[users.length % colors.length],
          createdAt: new Date().toISOString()
        };
        users.push(found);
        saveJsonFile(USERS_FILE, users);
      }
      const token = makeAuthToken(found);
      setAuthCookie(res, token);
      return sendJson(res, 200, {
        ok: true,
        token,
        user: { id: found.id, username: found.username, displayName: found.displayName, color: found.color },
        library: loadLibrary(found.id)
      });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  if (pathname === '/api/auth/update-name' && req.method === 'POST') {
    if (!authUser) return sendJson(res, 401, { error: 'Inicia sesión primero.' });
    const body = await readBody(req);
    const displayName = String(body.displayName || '').trim();
    if (!displayName) return sendJson(res, 400, { error: 'Escribe un nombre válido.' });
    const users = loadJsonFile(USERS_FILE, []);
    const taken = users.some((x) => x.id !== authUser.id && (
      String(x.displayName || '').toLowerCase() === displayName.toLowerCase() ||
      String(x.username || '').toLowerCase() === displayName.toLowerCase()
    ));
    if (taken) return sendJson(res, 400, { error: 'Ese nombre de usuario ya está en uso. Elige otro.' });
    const u = users.find((x) => x.id === authUser.id);
    if (u) {
      u.displayName = displayName;
      saveJsonFile(USERS_FILE, users);
      const userOut = { id: u.id, username: u.username, displayName: u.displayName, color: u.color };
      const newTok = makeAuthToken(userOut);
      setAuthCookie(res, newTok);
      return sendJson(res, 200, { ok: true, token: newTok, user: userOut });
    }
    return sendJson(res, 404, { error: 'Usuario no encontrado.' });
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    res.setHeader('Set-Cookie', 'aura_token=; Path=/; Max-Age=0; SameSite=Lax');
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === '/api/auth/me' && req.method === 'GET') {
    if (!authUser) return sendJson(res, 200, { authenticated: false });
    const tok = extractToken(req, urlObj) || makeAuthToken(authUser);
    return sendJson(res, 200, {
      authenticated: true,
      token: tok,
      user: { id: authUser.id, username: authUser.username, displayName: authUser.displayName, color: authUser.color }
    });
  }

  if (pathname === '/api/auth/register' && req.method === 'POST') {
    const body = await readBody(req);
    const username = String(body.username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const displayName = String(body.displayName || username).trim();
    const password = String(body.password || '');
    if (!username || password.length < 3) {
      return sendJson(res, 400, { error: 'Usuario válido y contraseña de al menos 3 caracteres.' });
    }
    const users = loadJsonFile(USERS_FILE, []);
    if (users.some((u) =>
      u.username === username ||
      u.id === username ||
      String(u.displayName || '').toLowerCase() === displayName.toLowerCase()
    )) {
      return sendJson(res, 400, { error: 'Ese nombre de usuario ya está en uso. Elige otro.' });
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const colors = ['#D4AF6A', '#A83B4A', '#34D399', '#8B5CF6', '#EC4899'];
    const newUser = {
      id: username,
      username,
      displayName: displayName || username,
      salt,
      passwordHash: hashPassword(password, salt),
      color: colors[users.length % colors.length],
      createdAt: new Date().toISOString()
    };
    users.push(newUser);
    saveJsonFile(USERS_FILE, users);
    const token = makeAuthToken(newUser);
    setAuthCookie(res, token);
    return sendJson(res, 200, {
      ok: true,
      token,
      user: { id: newUser.id, username: newUser.username, displayName: newUser.displayName, color: newUser.color },
      library: loadLibrary(newUser.id)
    });
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    const body = await readBody(req);
    const username = String(body.username || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const password = String(body.password || '');
    const users = loadJsonFile(USERS_FILE, []);
    const found = users.find((u) => u.username === username || u.id === username);
    if (!found || hashPassword(password, found.salt) !== found.passwordHash) {
      return sendJson(res, 401, { error: 'Usuario o contraseña incorrectos.' });
    }
    const token = makeAuthToken(found);
    setAuthCookie(res, token);
    return sendJson(res, 200, {
      ok: true,
      token,
      user: { id: found.id, username: found.username, displayName: found.displayName, color: found.color },
      library: loadLibrary(found.id)
    });
  }

  // 1) Info del servidor (para conectar iPhone en el mismo WiFi)
  if (pathname === '/api/info' && req.method === 'GET') {
    const bridgeOnline = await isHomeBridgeOnline();
    return sendJson(res, 200, {
      ip: getLocalIP(),
      port: PORT,
      user: reqUser,
      bridgeUrl: bridgeOnline ? HOME_BRIDGE_URL : '',
      localUrl: process.env.PORT ? (bridgeState.localUrl || '') : `http://${getLocalIP()}:${PORT}`,
      library: loadLibrary(reqUser)
    });
  }

  // 1b) Widget JSON para Scriptable (iPhone)
  if (pathname === '/api/widget' && req.method === 'GET') {
    const lib = loadLibrary(reqUser);
    return sendJson(res, 200, {
      tracks: (lib.tracks || []).slice(0, 5),
      playlists: (lib.playlists || []).slice(0, 4)
    });
  }

  // 1c) Letras sincronizadas en vivo sin descargar (via LRCLIB)
  if (pathname === '/api/lyrics' && req.method === 'GET') {
    const rawTitle = cleanQueryText(urlObj.searchParams.get('title') || '');
    const rawArtist = cleanQueryText(urlObj.searchParams.get('artist') || '');
    if (!rawTitle) return sendJson(res, 400, { found: false });
    try {
      const qFull = encodeURIComponent(`${rawTitle} ${rawArtist}`.trim());
      let results = await fetchHttpsJson(`https://lrclib.net/api/search?q=${qFull}`);
      if (!Array.isArray(results) || !results.length) {
        results = await fetchHttpsJson(`https://lrclib.net/api/search?q=${encodeURIComponent(rawTitle)}`);
      }
      if (Array.isArray(results) && results.length) {
        const best = results.find((r) => r.syncedLyrics) || results[0];
        return sendJson(res, 200, {
          found: true,
          trackName: best.trackName,
          artistName: best.artistName,
          albumName: best.albumName || '',
          syncedLyrics: best.syncedLyrics || '',
          plainLyrics: best.plainLyrics || ''
        });
      }
      return sendJson(res, 200, { found: false });
    } catch (err) {
      return sendJson(res, 200, { found: false, error: err.message });
    }
  }

  // 1d) Subir cookies.txt desde la app (1 clic)
  if (pathname === '/api/cookies' && req.method === 'POST') {
    const body = await readBody(req);
    const content = String(body.content || '').trim();
    if (!content || !content.includes('youtube.com')) {
      return sendJson(res, 400, { error: 'Archivo cookies.txt no parece contener cookies de youtube.com.' });
    }
    fs.writeFileSync(COOKIES_FILE, content, 'utf8');
    return sendJson(res, 200, { ok: true, message: 'cookies.txt guardado correctamente. YouTube desbloqueado.' });
  }

  // 1d-b) Migrar Playlist o Álbum público de Spotify, Deezer o YouTube (1 clic)
  if ((pathname === '/api/import-spotify' || pathname === '/api/import-playlist') && req.method === 'POST') {
    const body = await readBody(req);
    const rawUrl = String(body.url || '').trim();
    const spMatch = /open\.spotify\.com\/(?:intl-[a-z-]+\/)?(playlist|album)\/([a-zA-Z0-9]+)/i.exec(rawUrl);
    const dzMatch = /deezer\.com\/(?:[a-z-]+\/)?(playlist|album)\/(\d+)/i.exec(rawUrl);
    const ytMatch = /(?:youtube\.com|youtu\.be)\/.*[?&]list=([a-zA-Z0-9_-]+)/i.exec(rawUrl);
    if (!spMatch && !dzMatch && !ytMatch) {
      return sendJson(res, 400, { error: 'Pega un enlace válido de Spotify, Deezer o YouTube.' });
    }
    try {
      let plTitle = 'Playlist Migrada';
      let importedItems = [];

      if (dzMatch) {
        const [, dzType, dzId] = dzMatch;
        const dz = await fetchHttpsJson(`https://api.deezer.com/${dzType}/${dzId}`);
        if (!dz || !dz.tracks || !Array.isArray(dz.tracks.data)) throw new Error('No se pudo leer esa playlist de Deezer.');
        plTitle = dz.title || 'Playlist Deezer';
        importedItems = dz.tracks.data.map((t) => ({
          id: 'sp',
          title: t.title || 'Sin título',
          artist: (t.artist && t.artist.name) || 'Deezer',
          thumbnail: (t.album && (t.album.cover_medium || t.album.cover)) || '',
        }));
      } else if (ytMatch) {
        const out = await runYtDlp(['--dump-json', '--flat-playlist', '--no-warnings', rawUrl]);
        const rows = out.trim().split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
        plTitle = (rows[0] && rows[0].playlist_title) || 'Playlist YouTube';
        importedItems = rows.map((j) => ({
          id: j.id || 'sp',
          title: j.title || 'Sin título',
          artist: j.uploader || j.channel || 'YouTube',
          thumbnail: `https://i.ytimg.com/vi/${j.id}/hqdefault.jpg`,
          mediaUrl: `/api/stream?id=${encodeURIComponent(j.id)}&q=${encodeURIComponent((j.title || '') + ' ' + (j.uploader || ''))}`
        }));
      } else {
        const [, spType, spId] = spMatch;
        const html = await new Promise((resolve, reject) => {
          https.get(`https://open.spotify.com/embed/${spType}/${spId}`, {
            headers: { 'User-Agent': 'Mozilla/5.0' }
          }, (r) => {
            let d = '';
            r.on('data', (c) => d += c);
            r.on('end', () => resolve(d));
          }).on('error', reject);
        });
        const idx = html.indexOf('__NEXT_DATA__');
        if (idx < 0) throw new Error('No se pudo leer la playlist. Asegúrate de que sea pública en Spotify.');
        const s = html.indexOf('>', idx) + 1;
        const e = html.indexOf('</script>', s);
        const json = JSON.parse(html.slice(s, e));
        const entity = json.props?.pageProps?.state?.data?.entity;
        if (!entity || !Array.isArray(entity.trackList)) {
          throw new Error('La playlist está vacía o es privada.');
        }
        plTitle = entity.name || 'Playlist Spotify';
        importedItems = entity.trackList.map((item) => ({
          id: 'sp',
          uid: item.uid,
          title: item.title || 'Sin título',
          artist: item.subtitle || 'Artista',
          thumbnail: ''
        }));
      }

      const lib = loadLibrary(reqUser);
      const plId = 'imp_pl_' + Date.now();
      const pl = { id: plId, name: plTitle, trackIds: [] };

      for (const item of importedItems) {
        const title = item.title;
        const artist = item.artist;
        const trackId = item.id !== 'sp'
          ? ('yt_' + item.id)
          : ('sp_' + (item.uid || crypto.createHash('md5').update(title + artist).digest('hex').slice(0, 12)));
        if (!lib.tracks.some((t) => t.trackId === trackId)) {
          lib.tracks.push({
            trackId,
            id: item.id,
            mode: 'audio',
            title,
            artist,
            thumbnail: item.thumbnail || '',
            sizeMB: 'Stream',
            mediaUrl: item.mediaUrl || `/api/stream?id=sp&q=${encodeURIComponent(title + ' ' + artist)}`,
            isStream: true,
            addedAt: new Date().toISOString()
          });
        }
        if (!pl.trackIds.includes(trackId)) pl.trackIds.push(trackId);
      }

      lib.playlists.unshift(pl);
      saveLibrary(lib, reqUser);
      return sendJson(res, 200, { ok: true, playlistName: pl.name, count: pl.trackIds.length, library: lib });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  // 1d-c) Importar Likes de Spotify desde texto pegado, enlaces o CSV (Exportify)
  if ((pathname === '/api/import-spotify-csv' || pathname === '/api/import-spotify-likes') && req.method === 'POST') {
    const body = await readBody(req);
    const csvText = String(body.csvText || '');
    const rawText = String(body.text || '');
    const targetPlId = String(body.targetPlaylistId || '').trim();
    const itemsToAdd = [];

    if (csvText.trim()) {
      const parseCsvRow = (line) => {
        const out = [];
        let cur = '';
        let inQ = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') {
            if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
            else inQ = !inQ;
          } else if (ch === ',' && !inQ) {
            out.push(cur.trim());
            cur = '';
          } else {
            cur += ch;
          }
        }
        out.push(cur.trim());
        return out;
      };
      const lines = csvText.split(/\r?\n/).filter((l) => l.trim());
      if (lines.length < 2) return sendJson(res, 400, { error: 'Archivo CSV vacío.' });
      const headers = parseCsvRow(lines[0]).map((h) => h.toLowerCase());
      const idxTitle = headers.findIndex((h) => h.includes('track name') || h === 'name' || h === 'title' || h.includes('canción'));
      const idxArtist = headers.findIndex((h) => h.includes('artist') || h.includes('artista'));
      if (idxTitle < 0) return sendJson(res, 400, { error: 'No se encontró columna Track Name en el CSV.' });
      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvRow(lines[i]);
        const title = String(cols[idxTitle] || '').trim();
        const artist = idxArtist >= 0 ? String(cols[idxArtist] || '').trim() : 'Spotify';
        if (title) itemsToAdd.push({ title, artist: artist || 'Spotify' });
      }
    } else if (rawText.trim()) {
      const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const spTrackIds = [];
      const plainLines = [];
      for (const line of lines) {
        const m = /open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/([a-zA-Z0-9]+)/i.exec(line);
        if (m) spTrackIds.push(m[1]);
        else plainLines.push(line);
      }
      // Resolver enlaces de canciones de Spotify en lotes paralelos de 8
      for (let i = 0; i < spTrackIds.length; i += 8) {
        const batch = spTrackIds.slice(i, i + 8);
        const resolved = await Promise.all(batch.map(async (tid) => {
          try {
            const html = await new Promise((resolve, reject) => {
              https.get(`https://open.spotify.com/embed/track/${tid}`, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (r) => {
                let d = ''; r.on('data', (c) => d += c); r.on('end', () => resolve(d));
              }).on('error', reject);
            });
            const idx = html.indexOf('__NEXT_DATA__');
            if (idx >= 0) {
              const s = html.indexOf('>', idx) + 1;
              const e = html.indexOf('</script>', s);
              const json = JSON.parse(html.slice(s, e));
              const entity = json.props?.pageProps?.state?.data?.entity;
              if (entity?.name) {
                const artist = (entity.artists || []).map((a) => a.name).filter(Boolean).join(', ') || entity.subtitle || 'Spotify';
                return { title: entity.name, artist };
              }
            }
          } catch (_) {}
          return null;
        }));
        for (const r of resolved) if (r) itemsToAdd.push(r);
      }
      for (const line of plainLines) {
        if (/^https?:\/\//i.test(line)) continue;
        const parts = line.split(/\s+[-–—]\s+/);
        if (parts.length >= 2) itemsToAdd.push({ title: parts[0].trim(), artist: parts.slice(1).join(' - ').trim() });
        else itemsToAdd.push({ title: line, artist: 'Spotify' });
      }
    }

    if (!itemsToAdd.length) {
      return sendJson(res, 400, { error: 'No se detectaron canciones válidas. Pega enlaces o nombres de canciones, o sube tu CSV.' });
    }

    const lib = loadLibrary(reqUser);
    let pl = targetPlId ? lib.playlists.find((p) => p.id === targetPlId) : null;
    if (!pl) {
      pl = { id: 'sp_likes_' + Date.now(), name: String(body.playlistName || 'Me Gusta (Spotify)'), trackIds: [] };
      lib.playlists.unshift(pl);
    }

    for (const item of itemsToAdd) {
      const trackId = 'sp_' + crypto.createHash('md5').update(item.title + item.artist).digest('hex').slice(0, 12);
      const ex = lib.tracks.find((t) => t.trackId === trackId);
      if (!ex) {
        lib.tracks.push({
          trackId, id: 'sp', mode: 'audio', title: item.title, artist: item.artist, thumbnail: '',
          sizeMB: 'Stream', mediaUrl: `/api/stream?id=sp&q=${encodeURIComponent(item.title + ' ' + item.artist)}`,
          isStream: true, addedAt: new Date().toISOString()
        });
      }
      if (!pl.trackIds.includes(trackId)) pl.trackIds.push(trackId);
    }
    saveLibrary(lib, reqUser);
    return sendJson(res, 200, { ok: true, playlistName: pl.name, count: itemsToAdd.length, library: lib });
  }

  // 1d-d) Rellenar carátulas oficiales faltantes en la biblioteca del usuario
  if (pathname === '/api/covers/enrich' && req.method === 'POST') {
    const lib = loadLibrary(reqUser);
    const body = await readBody(req);
    const offset = Math.max(0, Number(body.offset || 0));
    const allMissing = (lib.tracks || []).filter((t) => !t.thumbnail && !t.isLocalFile);
    const batch = allMissing.slice(offset, offset + 45);
    let updated = 0;
    await Promise.all(batch.map(async (t) => {
      const art = await fetchOfficialCover(t.title, t.artist);
      if (art) { t.thumbnail = art; updated++; }
    }));
    if (updated > 0) saveLibrary(lib, reqUser);
    const nextOffset = offset + (batch.length - updated);
    const remaining = (lib.tracks || []).filter((t) => !t.thumbnail && !t.isLocalFile).length;
    const hasMore = nextOffset < remaining && batch.length > 0;
    return sendJson(res, 200, { ok: true, updated, remaining, nextOffset, hasMore, library: lib });
  }

  // 1e) Stream directo compatible 100% con iPhone Safari (Range 206 sin 403)
  if (pathname === '/api/stream' && req.method === 'GET') {
    const id = String(urlObj.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const fallbackQ = cleanQueryText(urlObj.searchParams.get('q') || '');
    if (!id) return sendJson(res, 400, { error: 'ID inválido' });
    try {
      const urlParam = String(urlObj.searchParams.get('url') || '');
      const isSc = id.startsWith('sc_') || /soundcloud\.com/i.test(urlParam);
      const ytTarget = isSc
        ? (urlParam || `scsearch1:${fallbackQ}`)
        : (id === 'sp' && fallbackQ ? `ytsearch1:${fallbackQ}` : `https://www.youtube.com/watch?v=${id}`);
      const cacheKey = makeStreamCacheKey(id, ytTarget, fallbackQ);
      const diskHit = findCachedStreamFile(cacheKey);
      if (diskHit) {
        const mime = diskHit.endsWith('.mp3') ? 'audio/mpeg' : (diskHit.endsWith('.ogg') ? 'audio/ogg' : (diskHit.endsWith('.webm') ? 'audio/webm' : 'audio/mp4'));
        return serveFileWithRange(req, res, diskHit, mime);
      }
      // Si el PC de casa está encendido, delegar directo al PC para YouTube 100% real y rápido
      if (req.headers['x-from-bridge'] !== '1' && await isHomeBridgeOnline()) {
        try {
          const bridgeUrl = `${HOME_BRIDGE_URL}/api/stream?id=${encodeURIComponent(id)}&q=${encodeURIComponent(fallbackQ)}&user=${encodeURIComponent(reqUser)}`;
          await proxyRemoteAudio(req, res, bridgeUrl);
          return;
        } catch (_) {
          bridgeState.online = false;
        }
      }
      // Streaming directo en tiempo real (sin esperar descarga completa ni ffmpeg en CPU)
      const directUrl = await resolveDirectStreamUrl(cacheKey, ytTarget, fallbackQ);
      if (directUrl) {
        try {
          await proxyRemoteAudio(req, res, directUrl);
          return;
        } catch (_) {
          streamUrlCache.delete(cacheKey);
        }
      }
      if (process.env.RENDER) {
        return sendJson(res, 404, { error: 'Pista no disponible rápido en la nube' });
      }
      const filePath = await ensureStreamCached(cacheKey, ytTarget, fallbackQ);
      const mime = filePath.endsWith('.mp3') ? 'audio/mpeg' : (filePath.endsWith('.ogg') ? 'audio/ogg' : (filePath.endsWith('.webm') ? 'audio/webm' : 'audio/mp4'));
      return serveFileWithRange(req, res, filePath, mime);
    } catch (err) {
      const msg = /not a bot|cookies/i.test(err.message)
        ? 'YouTube pidió verificación de sesión: agrega cookies.txt en ⚙️ Ajustes.'
        : err.message;
      console.error('[Stream error]', msg);
      return sendJson(res, 500, { error: msg });
    }
  }

  // 2) Buscar rápido (<300ms en catálogo oficial + YouTube para enlaces)
  if (pathname === '/api/search' && req.method === 'GET') {
    const q = (urlObj.searchParams.get('q') || '').trim();
    const offset = Math.max(0, Number(urlObj.searchParams.get('offset') || 0));
    const limit = Math.min(60, Math.max(10, Number(urlObj.searchParams.get('limit') || 40)));
    if (!q) return sendJson(res, 400, { error: 'Falta búsqueda' });
    const isUrl = /^https?:\/\//i.test(q);
    if (!global.__searchCache) global.__searchCache = new Map();
    const sCacheKey = `${q.toLowerCase()}|${offset}|${limit}`;
    const sHit = global.__searchCache.get(sCacheKey);
    if (sHit && sHit.exp > Date.now()) return sendJson(res, 200, { items: sHit.items });

    const scPromise = (!isUrl && offset === 0)
      ? Promise.race([scSearchFast(q, 6), new Promise((r) => setTimeout(() => r([]), 2500))])
      : Promise.resolve([]);

    // En PC local o Render: búsqueda YouTube nativa + Deezer/iTunes en paralelo (<0.5s) y caché 10 min
    if (!isUrl && offset === 0) {
      try {
        const [mainRows, scRows] = await Promise.all([
          Promise.any([
            fastSearchYouTube(q, limit).then((arr) => {
              if (!arr.length) throw new Error('empty');
              Promise.all(arr.slice(0, 10).map(async (it) => {
                const off = await fetchOfficialCover(it.title, it.artist);
                if (off) it.thumbnail = off;
              })).catch(() => {});
              return arr;
            }),
            fetchHttpsJson(`https://api.deezer.com/search?q=${encodeURIComponent(q)}&limit=${limit}&index=${offset}`, 2500).then((dz) => {
              const arr = (dz && Array.isArray(dz.data) ? dz.data : []).map((r) => ({
                id: 'sp',
                title: r.title || 'Sin título',
                artist: (r.artist && r.artist.name) || 'Artista',
                duration: r.duration || 0,
                thumbnail: (r.album && (r.album.cover_big || r.album.cover_medium)) || '',
                url: '',
                source: 'YouTube'
              }));
              if (!arr.length) throw new Error('empty');
              return arr;
            }),
            fetchHttpsJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=song&limit=${limit}&offset=${offset}`, 2500).then((itunes) => {
              const arr = (itunes && Array.isArray(itunes.results) ? itunes.results : []).map((r) => ({
                id: 'sp',
                title: r.trackName || 'Sin título',
                artist: r.artistName || 'Artista',
                duration: Math.round((r.trackTimeMillis || 0) / 1000),
                thumbnail: r.artworkUrl100 ? String(r.artworkUrl100).replace('100x100bb', '600x600bb') : '',
                url: '',
                source: 'YouTube'
              }));
              if (!arr.length) throw new Error('empty');
              return arr;
            })
          ]),
          Promise.race([scPromise, new Promise((r) => setTimeout(() => r([]), process.env.RENDER ? 2500 : 1500))])
        ]);
        const merged = [...(mainRows || []).slice(0, 6), ...(scRows || []), ...(mainRows || []).slice(6)];
        const wantsRemixSearch = /\b(remix|slowed|sped up|nightcore|cover|karaoke|8d)\b/i.test(q);
        if (!wantsRemixSearch) {
          const isRemixTitle = (t) => /\b(remix|slowed|sped up|nightcore|cover|karaoke|8d|reverb|mashup)\b/i.test(String(t || ''));
          merged.sort((a, b) => Number(isRemixTitle(a.title)) - Number(isRemixTitle(b.title)));
        }
        if (merged.length) {
          global.__searchCache.set(sCacheKey, { exp: Date.now() + 10 * 60 * 1000, items: merged });
          return sendJson(res, 200, { items: merged });
        }
      } catch (_) {}
    }
    const searchWindow = offset + limit <= 40 ? 40 : Math.min(200, offset + limit + 20);
    const target = isUrl ? q : `ytsearch${searchWindow}:${q}`;
    try {
      const args = [
        '--dump-json',
        '--flat-playlist',
        '--no-warnings',
      ];
      if (!isUrl) {
        args.push('--playlist-start', String(offset + 1), '--playlist-end', String(offset + limit));
      }
      args.push(target);
      const out = await spawnYtDlpRaw(args, 18000);
      const items = out
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          try {
            const j = JSON.parse(line);
            const id = j.id || '';
            return {
              id,
              title: j.title || 'Sin título',
              artist: j.uploader || j.channel || 'YouTube',
              duration: j.duration || 0,
              thumbnail: (j.thumbnails && j.thumbnails.length) ? j.thumbnails[j.thumbnails.length - 1].url : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
              url: j.webpage_url || `https://www.youtube.com/watch?v=${id}`,
              source: 'YouTube'
            };
          } catch (_) { return null; }
        })
        .filter(Boolean);
      // Enriquecer primeras 12 carátulas con carátula oficial cuadrada (Apple/iTunes) en paralelo
      await Promise.all(items.slice(0, 12).map(async (it) => {
        const off = await fetchOfficialCover(it.title, it.artist);
        if (off) it.thumbnail = off;
      }));
      const scRows = await scPromise;
      const merged = [...items.slice(0, 6), ...(scRows || []), ...items.slice(6)];
      if (merged.length) return sendJson(res, 200, { items: merged });
      throw new Error('Sin resultados en yt-dlp');
    } catch (err) {
      // Respaldo instantáneo (<300ms) para que el buscador NUNCA se quede sin cargar
      if (!isUrl) {
        try {
          const itunes = await fetchHttpsJson(`https://itunes.apple.com/search?term=${encodeURIComponent(q)}&entity=song&limit=${limit}&offset=${offset}`, 4000);
          const rows = (itunes && Array.isArray(itunes.results) ? itunes.results : []).map((r) => ({
            id: 'sp',
            title: r.trackName || 'Sin título',
            artist: r.artistName || 'Artista',
            duration: Math.round((r.trackTimeMillis || 0) / 1000),
            thumbnail: r.artworkUrl100 ? String(r.artworkUrl100).replace('100x100bb', '600x600bb') : '',
            url: ''
          }));
          if (rows.length) return sendJson(res, 200, { items: rows });
        } catch (_) {}
      }
      const msg = /not a bot|cookies/i.test(err.message)
        ? 'YouTube pidió verificación de sesión: agrega cookies.txt en la carpeta mi-spotify-app.'
        : err.message;
      console.error('[Stream error]', msg);
      return sendJson(res, 500, { error: msg });
    }
  }

  // 2a-bis) Autocompletado en vivo estilo Spotify/YouTube (5 sugerencias + artista/playlists)
  if (pathname === '/api/suggest' && req.method === 'GET') {
    const q = (urlObj.searchParams.get('q') || '').trim();
    if (!q || q.length < 2) return sendJson(res, 200, { queries: [], items: [] });
    if (!global.__suggestCache) global.__suggestCache = new Map();
    const cKey = q.toLowerCase();
    const hit = global.__suggestCache.get(cKey);
    if (hit && hit.exp > Date.now()) return sendJson(res, 200, hit.data);
    try {
      const raw = await new Promise((resolve, reject) => {
        const u = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(q)}`;
        const r = https.get(u, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (resp) => {
          let d = ''; resp.on('data', (c) => d += c); resp.on('end', () => resolve(d));
        });
        r.setTimeout(1500, () => r.destroy(new Error('Timeout')));
        r.on('error', reject);
      });
      const parsed = JSON.parse(raw || '[]');
      const list = Array.isArray(parsed[1]) ? parsed[1].map((x) => String(x || '').trim()).filter(Boolean) : [];
      const queries = list.slice(0, 5);
      const lead = queries[0] || q;
      const items = [
        { kind: 'Artista', label: lead, q: `${lead} top songs` },
        { kind: 'Playlist', label: `Mix: ${lead}`, q: `${lead} playlist mix` },
        { kind: 'Playlist', label: `Lo mejor de ${q}`, q: `${q} mejores exitos playlist` }
      ];
      const out = { queries, items };
      global.__suggestCache.set(cKey, { exp: Date.now() + 10 * 60 * 1000, data: out });
      return sendJson(res, 200, out);
    } catch (_) {
      return sendJson(res, 200, { queries: [], items: [] });
    }
  }

  // 2b) Radio de Canción (Mix oficial de YouTube RD<id> estilo Spotify Radio)
  if (pathname === '/api/radio' && req.method === 'GET') {
    let id = String(urlObj.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const q = cleanQueryText(urlObj.searchParams.get('q') || '');
    try {
      if ((!id || id === 'sp') && q) {
        const firstJson = (await runYtDlp([
          '--dump-json', '--flat-playlist', '--no-warnings', `ytsearch1:${q}`
        ])).trim().split(/\r?\n/)[0];
        if (firstJson) id = JSON.parse(firstJson).id || '';
      }
      if (!id) return sendJson(res, 400, { error: 'No se pudo iniciar la radio.' });
      const out = await runYtDlp([
        '--dump-json', '--flat-playlist', '--playlist-end', '50', '--no-warnings',
        `https://www.youtube.com/watch?v=${id}&list=RD${id}`
      ]);
      const items = out.trim().split(/\r?\n/).filter(Boolean).map((line) => {
        try {
          const j = JSON.parse(line);
          const vid = j.id || '';
          return {
            id: vid,
            title: j.title || 'Sin título',
            artist: j.uploader || j.channel || 'YouTube',
            duration: j.duration || 0,
            thumbnail: (j.thumbnails && j.thumbnails.length) ? j.thumbnails[j.thumbnails.length - 1].url : `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`,
            url: j.webpage_url || `https://www.youtube.com/watch?v=${vid}`,
          };
        } catch (_) { return null; }
      }).filter(Boolean);
      return sendJson(res, 200, { items });
    } catch (err) {
      return sendJson(res, 500, { error: err.message });
    }
  }

  // 3) Descargar ultra-ligero (audio .m4a 72kbps ~1.8MB o video .mp4 480p)
  if (pathname === '/api/download' && req.method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const mode = body.mode === 'video' ? 'video' : 'audio';
    const quality = body.quality === 'eco' ? 'eco' : 'hi';
    const title = String(body.title || id);
    const artist = String(body.artist || 'YouTube');
    const officialArt = await fetchOfficialCover(title, artist);
    const thumbnail = officialArt || String(body.thumbnail || '');
    const fallbackQ = cleanQueryText(`${title} ${artist}`);
    const cacheKey = id === 'sp' ? crypto.createHash('md5').update(fallbackQ || title).digest('hex').slice(0, 12) : id;
    const ytTarget = body.url || (id === 'sp' ? `ytsearch1:${fallbackQ}` : `https://www.youtube.com/watch?v=${id}`);

    if (!id) return sendJson(res, 400, { error: 'ID inválido' });

    const ext = mode === 'video' ? 'mp4' : 'm4a';
    const fileName = mode === 'audio' && quality === 'eco' ? `${cacheKey}_eco.m4a` : `${cacheKey}_${mode}.${ext}`;
    const outPath = path.join(MEDIA_DIR, fileName);

    try {
      if (!fs.existsSync(outPath)) {
        if (mode === 'audio') {
          const bitrate = quality === 'eco' ? '64k' : '256k';
          let srcFile = null;
          if (req.headers['x-from-bridge'] !== '1' && await isHomeBridgeOnline()) {
            try {
              const bUrl = `${HOME_BRIDGE_URL}/api/stream?id=${encodeURIComponent(id)}&q=${encodeURIComponent(fallbackQ)}&user=${encodeURIComponent(reqUser)}`;
              const r = await fetch(bUrl, { headers: { 'x-from-bridge': '1' }, signal: AbortSignal.timeout(35000) });
              if (r.ok) {
                const tmpSrc = path.join(MEDIA_DIR, `bridge_${cacheKey}.m4a`);
                fs.writeFileSync(tmpSrc, Buffer.from(await r.arrayBuffer()));
                if (fs.statSync(tmpSrc).size > 10000) srcFile = tmpSrc;
              }
            } catch (_) {}
          }
          if (!srcFile) srcFile = findCachedStreamFile(cacheKey);
          if (!srcFile) {
            const directUrl = await resolveDirectStreamUrl(cacheKey, ytTarget, fallbackQ);
            if (directUrl) {
              try {
                const r = await fetch(directUrl, { signal: AbortSignal.timeout(20000) });
                if (r.ok) {
                  const extGuess = directUrl.includes('.mp3') ? 'mp3' : 'm4a';
                  const tmpSrc = path.join(MEDIA_DIR, `stream_${cacheKey}.${extGuess}`);
                  fs.writeFileSync(tmpSrc, Buffer.from(await r.arrayBuffer()));
                  if (fs.statSync(tmpSrc).size > 10000) srcFile = tmpSrc;
                }
              } catch (_) {}
            }
          }
          if (!srcFile) srcFile = await ensureStreamCached(cacheKey, ytTarget, fallbackQ);
          if (quality === 'hi' && srcFile.endsWith('.m4a')) {
            fs.copyFileSync(srcFile, outPath);
          } else {
            await new Promise((resolve, reject) => {
              const p = spawn('ffmpeg', [
                '-y', '-loglevel', 'error',
                '-i', srcFile,
                '-vn', '-c:a', 'aac', '-b:a', bitrate, '-ar', '44100', '-ac', '2',
                '-movflags', '+faststart',
                outPath
              ], { windowsHide: true });
              let err = '';
              p.stderr.on('data', (d) => { err += d.toString(); });
              p.on('close', (code) => {
                if (code === 0 && fs.existsSync(outPath)) resolve();
                else reject(new Error(err || `ffmpeg exit ${code}`));
              });
              p.on('error', reject);
            });
          }
        } else {
          await runYtDlp([
            '-f', 'bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]/best[height<=480]',
            '--merge-output-format', 'mp4',
            '-o', outPath,
            '--no-playlist', '--no-warnings',
            ytTarget,
          ], 45000);
        }
      }

      const sizeBytes = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
      const lib = loadLibrary(reqUser);
      const trackId = `${cacheKey}_${mode}`;
      const existing = lib.tracks.find((t) => t.trackId === trackId);
      const track = {
        trackId,
        id,
        mode,
        title,
        artist,
        thumbnail,
        fileName,
        sizeMB: Number((sizeBytes / (1024 * 1024)).toFixed(2)),
        mediaUrl: `/media/${fileName}`,
        addedAt: new Date().toISOString(),
      };
      if (!existing) lib.tracks.unshift(track);
      if (body.playlistId) {
        const pl = lib.playlists.find((p) => p.id === body.playlistId);
        if (pl && !pl.trackIds.includes(trackId)) pl.trackIds.push(trackId);
      }
      saveLibrary(lib, reqUser);
      return sendJson(res, 200, { ok: true, track, library: lib });
    } catch (err) {
      const msg = /not a bot|cookies/i.test(err.message)
        ? 'YouTube pidió verificación de sesión: agrega cookies.txt en la carpeta mi-spotify-app.'
        : err.message;
      console.error('[Stream error]', msg);
      return sendJson(res, 500, { error: msg });
    }
  }

  // 4) Playlists CRUD
  if (pathname === '/api/playlists' && req.method === 'POST') {
    const body = await readBody(req);
    const lib = loadLibrary(reqUser);
    if (body.action === 'create' && body.name) {
      const pl = { id: 'pl_' + Date.now(), name: String(body.name).trim(), trackIds: [] };
      if (body.track && body.track.trackId) {
        if (!lib.tracks.some((t) => t.trackId === body.track.trackId)) lib.tracks.unshift(body.track);
        pl.trackIds.push(body.track.trackId);
      }
      lib.playlists.unshift(pl);
      saveLibrary(lib, reqUser);
    } else if (body.action === 'addTrack' && body.playlistId && body.trackId) {
      if (body.track && body.track.trackId && !lib.tracks.some((t) => t.trackId === body.track.trackId)) {
        lib.tracks.unshift(body.track);
      }
      const pl = lib.playlists.find((p) => p.id === body.playlistId);
      if (pl && !pl.trackIds.includes(body.trackId)) {
        pl.trackIds.push(body.trackId);
        saveLibrary(lib, reqUser);
      }
    } else if (body.action === 'toggleFavorite' && body.trackId) {
      if (body.track && body.track.trackId && !lib.tracks.some((t) => t.trackId === body.track.trackId)) {
        lib.tracks.unshift(body.track);
      }
      let fav = lib.playlists.find((p) => p.id === 'fav') || lib.playlists[0];
      if (!fav) {
        fav = { id: 'fav', name: 'Favoritas', trackIds: [] };
        lib.playlists.unshift(fav);
      }
      const i = fav.trackIds.indexOf(body.trackId);
      if (i >= 0) fav.trackIds.splice(i, 1);
      else fav.trackIds.unshift(body.trackId);
      saveLibrary(lib, reqUser);
    } else if (body.action === 'removeTrack' && body.playlistId && body.trackId) {
      const pl = lib.playlists.find((p) => p.id === body.playlistId);
      if (pl) {
        pl.trackIds = pl.trackIds.filter((id) => id !== body.trackId);
        saveLibrary(lib, reqUser);
      }
    } else if (body.action === 'deletePlaylist' && body.playlistId && body.playlistId !== 'fav') {
      lib.playlists = lib.playlists.filter((p) => p.id !== body.playlistId);
      saveLibrary(lib, reqUser);
    } else if (body.action === 'sync' && body.library && Array.isArray(body.library.playlists)) {
      const inc = body.library;
      const mergedTracks = [...(lib.tracks || [])];
      for (const t of (inc.tracks || [])) {
        if (t && t.trackId && !mergedTracks.some((x) => x.trackId === t.trackId)) mergedTracks.push(t);
      }
      const mergedPlaylists = [...(lib.playlists || [])];
      for (const p of inc.playlists) {
        if (!p || !p.id) continue;
        const ex = mergedPlaylists.find((x) => x.id === p.id);
        if (ex) {
          ex.trackIds = [...new Set([...(ex.trackIds || []), ...(p.trackIds || [])])];
        } else {
          mergedPlaylists.push(p);
        }
      }
      lib.tracks = mergedTracks;
      lib.playlists = mergedPlaylists;
      saveLibrary(lib, reqUser);
    }
    return sendJson(res, 200, { ok: true, library: lib });
  }

  // 4b) Eliminar pista
  if (pathname === '/api/tracks/delete' && req.method === 'POST') {
    const body = await readBody(req);
    const lib = loadLibrary(reqUser);
    const idx = lib.tracks.findIndex((t) => t.trackId === body.trackId);
    if (idx !== -1) {
      const [removed] = lib.tracks.splice(idx, 1);
      lib.playlists.forEach((p) => {
        p.trackIds = p.trackIds.filter((id) => id !== body.trackId);
      });
      saveLibrary(lib, reqUser);
      if (removed && removed.fileName) {
        const fp = path.join(MEDIA_DIR, path.basename(removed.fileName));
        if (fs.existsSync(fp)) fs.unlinkSync(fp);
      }
    }
    return sendJson(res, 200, { ok: true, library: lib });
  }

  // 5) Servir archivos descargados (con Range para iPhone Safari!)
  if (pathname.startsWith('/media/')) {
    const safeName = path.basename(pathname);
    const filePath = path.join(MEDIA_DIR, safeName);
    const mime = safeName.endsWith('.mp4') ? 'video/mp4' : 'audio/mp4';
    return serveFileWithRange(req, res, filePath, mime);
  }

  // 6) Archivos estáticos PWA
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const staticPath = path.join(PUBLIC_DIR, rel);
  if (fs.existsSync(staticPath) && fs.statSync(staticPath).isFile()) {
    const mimeMap = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.webmanifest': 'application/manifest+json; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.png': 'image/png',
    };
    const ext = path.extname(staticPath);
    res.writeHead(200, { 'Content-Type': mimeMap[ext] || 'application/octet-stream' });
    return fs.createReadStream(staticPath).pipe(res);
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🎵 MI SPOTIFY (0 Anuncios) corriendo en:`);
  console.log(`   💻 PC:     http://127.0.0.1:${PORT}`);
  console.log(`   📱 iPhone: http://${getLocalIP()}:${PORT}\n`);
});
