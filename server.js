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
const COOKIES_FILE = path.join(ROOT, 'cookies.txt');

if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
if (!fs.existsSync(PUBLIC_DIR)) fs.mkdirSync(PUBLIC_DIR, { recursive: true });
if (process.env.YOUTUBE_COOKIES && !fs.existsSync(COOKIES_FILE)) {
  fs.writeFileSync(COOKIES_FILE, process.env.YOUTUBE_COOKIES, 'utf8');
}

function getLibraryFile(user) {
  const safe = String(user || 'maria').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!safe || safe === 'maria') return DATA_FILE;
  return path.join(ROOT, `library_${safe}.json`);
}

function loadLibrary(user) {
  const file = getLibraryFile(user);
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {}
  return { tracks: [], playlists: [{ id: 'fav', name: 'Favoritas (Viajes)', trackIds: [] }] };
}

function saveLibrary(lib, user) {
  fs.writeFileSync(getLibraryFile(user), JSON.stringify(lib, null, 2), 'utf8');
}

function loadJsonFile(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {}
  return fallback;
}

function saveJsonFile(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

function getAuthUser(req, urlObj) {
  const auth = req.headers['authorization'] || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : (urlObj.searchParams.get('token') || '');
  if (!token) return null;
  const sessions = loadJsonFile(SESSIONS_FILE, {});
  const userId = sessions[token];
  if (!userId) return null;
  const users = loadJsonFile(USERS_FILE, []);
  return users.find((u) => u.id === userId) || null;
}

function getLocalIP() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return '127.0.0.1';
}

function runYtDlp(args) {
  return new Promise((resolve, reject) => {
    const baseArgs = ['--js-runtimes', 'node', ...args];
    if (process.env.PROXY_URL) baseArgs.unshift('--proxy', process.env.PROXY_URL);
    const finalArgs = fs.existsSync(COOKIES_FILE) ? ['--cookies', COOKIES_FILE, ...baseArgs] : baseArgs;
    const p = spawn('yt-dlp', finalArgs, { windowsHide: true });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { err += d.toString(); });
    p.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(err || `yt-dlp exit ${code}`));
    });
    p.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(obj));
}

function fetchHttpsJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'MiSpotifyApp/1.0' } }, (r) => {
      let data = '';
      r.on('data', (c) => { data += c; });
      r.on('end', () => {
        try { resolve(JSON.parse(data || 'null')); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function cleanQueryText(str) {
  return String(str || '')
    .replace(/\((official|video|audio|lyrics|lyric|visualizer|hd|4k|en vivo|live).*?\)/gi, '')
    .replace(/\[(official|video|audio|lyrics|lyric|visualizer|hd|4k).*?\]/gi, '')
    .replace(/\b(ft\.?|feat\.?|official video|official audio|video oficial|letra)\b/gi, '')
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
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Content-Type': mimeType,
    });
    fs.createReadStream(filePath).pipe(res);
  }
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
    return sendJson(res, 200, { ok: true, cloud: Boolean(process.env.PORT) });
  }

  // 0) Auth & Perfiles estilo Spotify
  if (pathname === '/api/auth/profiles' && req.method === 'GET') {
    const users = loadJsonFile(USERS_FILE, []);
    return sendJson(res, 200, {
      profiles: users.map((u) => ({ id: u.id, username: u.username, displayName: u.displayName, color: u.color }))
    });
  }

  if (pathname === '/api/auth/me' && req.method === 'GET') {
    if (!authUser) return sendJson(res, 200, { authenticated: false });
    return sendJson(res, 200, {
      authenticated: true,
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
    if (users.some((u) => u.username === username || u.id === username)) {
      return sendJson(res, 400, { error: 'Ese usuario ya existe. Inicia sesión.' });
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
    const token = crypto.randomBytes(24).toString('hex');
    const sessions = loadJsonFile(SESSIONS_FILE, {});
    sessions[token] = newUser.id;
    saveJsonFile(SESSIONS_FILE, sessions);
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
    const token = crypto.randomBytes(24).toString('hex');
    const sessions = loadJsonFile(SESSIONS_FILE, {});
    sessions[token] = found.id;
    saveJsonFile(SESSIONS_FILE, sessions);
    return sendJson(res, 200, {
      ok: true,
      token,
      user: { id: found.id, username: found.username, displayName: found.displayName, color: found.color },
      library: loadLibrary(found.id)
    });
  }

  // 1) Info del servidor (para conectar iPhone en el mismo WiFi)
  if (pathname === '/api/info' && req.method === 'GET') {
    return sendJson(res, 200, { ip: getLocalIP(), port: PORT, user: reqUser, library: loadLibrary(reqUser) });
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

  // 1d-b) Migrar Playlist o Álbum público de Spotify (1 clic, sin API key)
  if (pathname === '/api/import-spotify' && req.method === 'POST') {
    const body = await readBody(req);
    const rawUrl = String(body.url || '').trim();
    const match = /open\.spotify\.com\/(?:intl-[a-z-]+\/)?(playlist|album)\/([a-zA-Z0-9]+)/i.exec(rawUrl);
    if (!match) {
      return sendJson(res, 400, { error: 'Pega un enlace válido de playlist o álbum de Spotify.' });
    }
    const [, spType, spId] = match;
    try {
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

      const lib = loadLibrary(reqUser);
      const plId = 'sp_pl_' + Date.now();
      const pl = { id: plId, name: `${entity.name || 'Playlist Spotify'}`, trackIds: [] };

      for (const item of entity.trackList) {
        const title = item.title || 'Sin título';
        const artist = item.subtitle || 'Artista';
        const trackId = 'sp_' + (item.uid || Buffer.from(title + artist).toString('hex').slice(0, 12));
        if (!lib.tracks.some((t) => t.trackId === trackId)) {
          lib.tracks.push({
            trackId,
            id: 'sp',
            mode: 'audio',
            title,
            artist,
            thumbnail: '',
            sizeMB: 'Stream',
            mediaUrl: `/api/stream?id=sp&q=${encodeURIComponent(title + ' ' + artist)}`,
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

  // 1e) Stream directo sin descargar (YouTube -> fallback automático SoundCloud si falta cookies.txt)
  if (pathname === '/api/stream' && req.method === 'GET') {
    const id = String(urlObj.searchParams.get('id') || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const fallbackQ = cleanQueryText(urlObj.searchParams.get('q') || '');
    if (!id) return sendJson(res, 400, { error: 'ID inválido' });
    try {
      let directUrl = '';
      const ytTarget = id === 'sp' && fallbackQ ? `ytsearch1:${fallbackQ}` : `https://www.youtube.com/watch?v=${id}`;
      try {
        directUrl = (await runYtDlp([
          '-f', 'bestaudio[ext=m4a]/bestaudio',
          '-g',
          '--no-warnings',
          ytTarget
        ])).trim().split(/\r?\n/)[0];
      } catch (ytErr) {
        if (fallbackQ) {
          directUrl = (await runYtDlp([
            '-f', 'bestaudio',
            '-g',
            '--no-warnings',
            `scsearch1:${fallbackQ}`
          ])).trim().split(/\r?\n/)[0];
        } else {
          throw ytErr;
        }
      }
      if (!directUrl) throw new Error('No se obtuvo stream');
      const headers = {};
      if (req.headers.range) headers['Range'] = req.headers.range;
      return https.get(directUrl, { headers }, (upstream) => {
        res.writeHead(upstream.statusCode || 200, {
          'Content-Type': upstream.headers['content-type'] || 'audio/mp4',
          'Accept-Ranges': 'bytes',
          ...(upstream.headers['content-length'] ? { 'Content-Length': upstream.headers['content-length'] } : {}),
          ...(upstream.headers['content-range'] ? { 'Content-Range': upstream.headers['content-range'] } : {}),
        });
        upstream.pipe(res);
      }).on('error', (e) => sendJson(res, 500, { error: e.message }));
    } catch (err) {
      const msg = /not a bot|cookies/i.test(err.message)
        ? 'YouTube pidió verificación de sesión: agrega cookies.txt en la carpeta mi-spotify-app.'
        : err.message;
      console.error('[Stream error]', msg);
      return sendJson(res, 500, { error: msg });
    }
  }

  // 2) Buscar en YouTube / YouTube Music (0 anuncios)
  if (pathname === '/api/search' && req.method === 'GET') {
    const q = (urlObj.searchParams.get('q') || '').trim();
    if (!q) return sendJson(res, 400, { error: 'Falta búsqueda' });
    const target = /^https?:\/\//i.test(q) ? q : `ytsearch10:${q}`;
    try {
      const out = await runYtDlp([
        '--dump-json',
        '--flat-playlist',
        '--no-warnings',
        target,
      ]);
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
            };
          } catch (_) { return null; }
        })
        .filter(Boolean);
      return sendJson(res, 200, { items });
    } catch (err) {
      const msg = /not a bot|cookies/i.test(err.message)
        ? 'YouTube pidió verificación de sesión: agrega cookies.txt en la carpeta mi-spotify-app.'
        : err.message;
      console.error('[Stream error]', msg);
      return sendJson(res, 500, { error: msg });
    }
  }

  // 3) Descargar ultra-ligero (audio .m4a 72kbps ~1.8MB o video .mp4 480p)
  if (pathname === '/api/download' && req.method === 'POST') {
    const body = await readBody(req);
    const id = String(body.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const mode = body.mode === 'video' ? 'video' : 'audio';
    const title = String(body.title || id);
    const artist = String(body.artist || 'YouTube');
    const thumbnail = String(body.thumbnail || '');
    const videoUrl = body.url || `https://www.youtube.com/watch?v=${id}`;

    if (!id) return sendJson(res, 400, { error: 'ID inválido' });

    const ext = mode === 'video' ? 'mp4' : 'm4a';
    const fileName = `${id}_${mode}.${ext}`;
    const outPath = path.join(MEDIA_DIR, fileName);

    try {
      if (!fs.existsSync(outPath)) {
        if (mode === 'audio') {
          await runYtDlp([
            '-f', 'bestaudio[ext=m4a]/bestaudio',
            '-x', '--audio-format', 'm4a',
            '--postprocessor-args', 'ffmpeg:-b:a 72k -ac 2',
            '-o', outPath,
            '--no-playlist', '--no-warnings',
            videoUrl,
          ]);
        } else {
          await runYtDlp([
            '-f', 'bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/best[height<=480][ext=mp4]/best[height<=480]',
            '--merge-output-format', 'mp4',
            '-o', outPath,
            '--no-playlist', '--no-warnings',
            videoUrl,
          ]);
        }
      }

      const sizeBytes = fs.existsSync(outPath) ? fs.statSync(outPath).size : 0;
      const lib = loadLibrary(reqUser);
      const trackId = `${id}_${mode}`;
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
      lib.playlists.push(pl);
      saveLibrary(lib, reqUser);
    } else if (body.action === 'addTrack' && body.playlistId && body.trackId) {
      const pl = lib.playlists.find((p) => p.id === body.playlistId);
      if (pl && !pl.trackIds.includes(body.trackId)) {
        pl.trackIds.push(body.trackId);
        saveLibrary(lib, reqUser);
      }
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
