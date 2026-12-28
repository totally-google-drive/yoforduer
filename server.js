require('dotenv').config();
const express = require('express');
const { Client, GatewayIntentBits, ChannelType, REST, Routes } = require('discord.js');
const path = require('path');
// Retired 2026-12-03: Minecraft status replaced by the Valheim feed (/api/valheim-status).
// Original MC code kept commented out below; full original in git history.
// const util = require('minecraft-server-util');
// Live again 2026-12-27: Minecraft server is back up on box (Crafty/NeoForge 1.21.1).
const util = require('minecraft-server-util');
const fs = require('fs');

// Helper function to escape HTML entities
function escapeHtml(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Sanitize MOTD html: escape everything, then re-allow simple color spans / <br>
function sanitizeMotdHtml(str) {
  if (typeof str !== 'string') return '';
  let out = escapeHtml(str);
  out = out.replace(/&lt;span class=&quot;([A-Za-z0-9_\- ]+)&quot;&gt;/g, '<span class="$1">');
  out = out.replace(/&lt;\/span&gt;/g, '</span>');
  out = out.replace(/&lt;br\s*\/?&gt;/gi, '<br>');
  return out;
}

const app = express();
// trust proxy stays enabled for Express's own req.ip, but every rate-limit /
// visit / like key below goes through getClientIp(), which only honours
// forwarding headers when the TCP peer is the local reverse proxy (pentest P-11).
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3000;

// Simple lock for file writes (Node.js is single-threaded so this is safe)
let writeLock = false;
function acquireWriteLock() {
  if (writeLock) return false;
  writeLock = true;
  return true;
}
function releaseWriteLock() {
  writeLock = false;
}

// Atomic file write helper (prevents race conditions)
function writeFileAtomic(filePath, data) {
  if (!acquireWriteLock()) {
    throw new Error('Server busy, try again');
  }
  try {
    const tempFile = filePath + '.tmp.' + Date.now() + Math.random();
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2));
    fs.renameSync(tempFile, filePath);
    if (filePath === GUESTBOOK_FILE) {
      // Keep the parsed cache in sync with what was just persisted (P-04).
      try {
        guestbookCache = { mtimeMs: fs.statSync(GUESTBOOK_FILE).mtimeMs, entries: data };
      } catch (e) {
        invalidateGuestbookCache();
      }
    }
  } catch (error) {
    if (filePath === GUESTBOOK_FILE) {
      invalidateGuestbookCache();
    }
    throw error;
  } finally {
    releaseWriteLock();
  }
}

// Read with retry (handles concurrent writes)
function readFileSafe(filePath, defaultValue) {
  for (let i = 0; i < 3; i++) {
    try {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      // File might be mid-write, retry
    }
  }
  return defaultValue;
}

// Trusted-proxy-aware client IP (pentest P-11).
// The app listens on 127.0.0.1:3000 behind npmplus (nginx on loopback), which
// is itself fed by the Cloudflare tunnel. Only when the TCP peer is that local
// proxy do we read forwarding headers; any other peer is keyed on its socket
// address. npmplus runs nginx real_ip on X-Forwarded-For and then appends the
// client it saw ($proxy_add_x_forwarded_for), so the RIGHTMOST XFF entry is the
// real client and client-supplied entries further left must never be trusted.
const TRUSTED_PROXY_PEERS = new Set(['127.0.0.1', '::1']);

function normalizeIp(ip) {
  if (!ip) return '';
  let value = String(ip).trim();
  // Strip IPv6 brackets / port if present
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    if (end !== -1) value = value.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(value)) {
    value = value.split(':')[0];
  }
  // IPv4-mapped IPv6 (::ffff:1.2.3.4) -> 1.2.3.4
  if (value.startsWith('::ffff:') && /^\d{1,3}(\.\d{1,3}){3}$/.test(value.slice(7))) {
    value = value.slice(7);
  }
  return value.toLowerCase();
}

function getClientIp(req) {
  const rawPeer = (req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress) || '';
  const peer = normalizeIp(rawPeer);
  if (!TRUSTED_PROXY_PEERS.has(peer)) {
    return peer || 'unknown';
  }
  const xffHeader = req.headers['x-forwarded-for'];
  const xff = Array.isArray(xffHeader) ? xffHeader.join(',') : String(xffHeader || '');
  const chain = xff.split(',').map(normalizeIp).filter(Boolean);
  if (chain.length > 0) return chain[chain.length - 1];
  const cfIp = normalizeIp(req.headers['cf-connecting-ip'] || '');
  if (cfIp) return cfIp;
  return peer || 'unknown';
}

// Coerce a query param to a plain string (pentest P-16: ?search[]=a made qs
// produce an array, which threw and silently returned an empty guestbook).
function queryParamString(value) {
  return typeof value === 'string' ? value : '';
}

// Server start time for "Last updated" feature
const SERVER_START_TIME = new Date();

// JSON body parser for guestbook
app.use(express.json({ limit: '100kb' }));

// Security headers (reverse proxy friendly)
app.use((req, res, next) => {
  res.removeHeader('X-Powered-By');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Pentest P-03: Content-Security-Policy + Permissions-Policy.
  // 'unsafe-inline' for scripts/styles is required: every page ships inline
  // <script> blocks, onclick="" handlers and style="" attributes (Win98 pages).
  // Images/media: Discord CDN attachments/avatars + data: (MC favicon).
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' https://cdn.discordapp.com https://media.discordapp.net data:",
    "media-src 'self' https://cdn.discordapp.com https://media.discordapp.net",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; '));
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

// Guestbook data file
const GUESTBOOK_FILE = path.join(__dirname, 'data', 'guestbook.json');
// Valheim status feed, written every minute by /mnt/hdd/Hermes/scripts/valheim-status-check.sh
const VALHEIM_STATUS_FILE = path.join(__dirname, 'data', 'valheim-status.json');
const VISITS_FILE = path.join(__dirname, 'data', 'visits.json');

// Ensure data directory exists
if (!fs.existsSync(path.join(__dirname, 'data'))) {
  fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
}

// Initialize guestbook file if it doesn't exist
if (!fs.existsSync(GUESTBOOK_FILE)) {
  fs.writeFileSync(GUESTBOOK_FILE, JSON.stringify([], null, 2));
}

// Guestbook read cache (pentest P-04): parse guestbook.json once per mtime
// change instead of on every request; cap stored entries so the file can't
// grow without bound (oldest evicted first). Existing entries are left as they
// were stored (older ones may still contain HTML entities from the old
// write-time escapeHtml; new entries are stored raw - pentest P-02).
const MAX_GUESTBOOK_ENTRIES = 1000;
const GUESTBOOK_READ_LIMIT = 60; // GET /api/guestbook per minute per IP
let guestbookCache = { mtimeMs: -1, entries: null };

function readGuestbook() {
  const stat = fs.statSync(GUESTBOOK_FILE);
  if (guestbookCache.entries && guestbookCache.mtimeMs === stat.mtimeMs) {
    return guestbookCache.entries;
  }
  const parsed = JSON.parse(fs.readFileSync(GUESTBOOK_FILE, 'utf8'));
  const entries = Array.isArray(parsed) ? parsed : [];
  guestbookCache = { mtimeMs: stat.mtimeMs, entries };
  return entries;
}

function invalidateGuestbookCache() {
  guestbookCache = { mtimeMs: -1, entries: null };
}

// Keep the newest MAX_GUESTBOOK_ENTRIES entries (evict oldest from the front).
function trimGuestbookEntries(messages) {
  if (messages.length > MAX_GUESTBOOK_ENTRIES) {
    messages.splice(0, messages.length - MAX_GUESTBOOK_ENTRIES);
  }
  return messages;
}

// Initialize visits counter if it doesn't exist
if (!fs.existsSync(VISITS_FILE)) {
  fs.writeFileSync(VISITS_FILE, JSON.stringify({ count: 0 }));
}

// Load persistent visit count
let persistentVisitCount = 0;
try {
  const data = JSON.parse(fs.readFileSync(VISITS_FILE, 'utf8'));
  persistentVisitCount = data.count || 0;
} catch (error) {
  console.error('[Visits] Error loading count:', error.message);
}

// Function to save visit count to file (atomic)
function saveVisitCount() {
  if (!acquireWriteLock()) return;
  try {
    const tempFile = VISITS_FILE + '.tmp.' + Date.now() + Math.random();
    fs.writeFileSync(tempFile, JSON.stringify({ count: persistentVisitCount }, null, 2));
    fs.renameSync(tempFile, VISITS_FILE);
  } catch (error) {
    console.error('[Visits] Error saving count:', error.message);
  } finally {
    releaseWriteLock();
  }
}

// Like tracking storage (sessionId -> { likes: Set, expires: timestamp })
const likedMessages = new Map();
const MAX_PHOTOS = 500;
const MAX_CLIPS = 500;
const MAX_LIKED_MESSAGES = 5000;
const MAX_RATE_LIMIT = 5000;
const MAX_VISITS = 5000;
const LIKES_EXPIRE_MS = 24 * 60 * 60 * 1000; // 24 hours

// Clean up expired likedMessages entries every hour
setInterval(() => {
  const now = Date.now();
  let removed = 0;
  for (const [key, data] of likedMessages.entries()) {
    if (removed >= MAX_LIKED_MESSAGES) break;
    if (now > data.expires) {
      likedMessages.delete(key);
      removed++;
    }
  }
  // Also enforce max size
  if (likedMessages.size > MAX_LIKED_MESSAGES) {
    for (const [key] of likedMessages.entries()) {
      likedMessages.delete(key);
      if (likedMessages.size <= MAX_LIKED_MESSAGES) break;
    }
  }
}, 3600000);

// Rate limiting storage
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW_MS = 60000; // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 10;

// Clean up expired entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  let removed = 0;
  for (const [key, value] of rateLimitMap.entries()) {
    if (removed >= MAX_RATE_LIMIT) break;
    if (now > value.resetTime) {
      rateLimitMap.delete(key);
      removed++;
    }
  }
  // Also enforce max size
  if (rateLimitMap.size > MAX_RATE_LIMIT) {
    for (const [key] of rateLimitMap.entries()) {
      rateLimitMap.delete(key);
      if (rateLimitMap.size <= MAX_RATE_LIMIT) break;
    }
  }
}, 300000);

// Check if IP has exceeded rate limit
function checkRateLimit(ip, endpoint, maxRequests, windowMs) {
  const key = `${ip}:${endpoint}`;
  const now = Date.now();
  const entry = rateLimitMap.get(key);

  if (!entry || now > entry.resetTime) {
    rateLimitMap.set(key, { count: 1, resetTime: now + windowMs });
    return { allowed: true };
  }

  if (entry.count >= maxRequests) {
    return { allowed: false, remainingTime: Math.ceil((entry.resetTime - now) / 1000) };
  }

  entry.count++;
  return { allowed: true };
}

// Visits tracking (3 per day per IP)
const visitsMap = new Map();
const VISITS_PER_DAY = 3;
const VISITS_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours

// Clean up expired visits entries every hour
setInterval(() => {
  const now = Date.now();
  let removed = 0;
  for (const [ip, entry] of visitsMap.entries()) {
    if (removed >= MAX_VISITS) break;
    if (now > entry.resetTime) {
      visitsMap.delete(ip);
      removed++;
    }
  }
  // Also enforce max size
  if (visitsMap.size > MAX_VISITS) {
    for (const [ip] of visitsMap.entries()) {
      visitsMap.delete(ip);
      if (visitsMap.size <= MAX_VISITS) break;
    }
  }
}, 3600000);

// Track visits for an IP
function trackVisit(ip) {
  const key = ip;
  const now = Date.now();
  const entry = visitsMap.get(key);

  if (!entry || now > entry.resetTime) {
    visitsMap.set(key, { count: 1, resetTime: now + VISITS_WINDOW_MS });
    // Increment persistent count
    persistentVisitCount++;
    saveVisitCount();
    return { counted: true, count: 1 };
  }

  if (entry.count >= VISITS_PER_DAY) {
    return { counted: false, count: entry.count };
  }

  entry.count++;
  // Increment persistent count
  persistentVisitCount++;
  saveVisitCount();
  return { counted: true, count: entry.count };
}

// Discord bot setup
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

const CONFIG = {
  guildId: process.env.DISCORD_GUILD_ID,
  channelId: process.env.DISCORD_CHANNEL_ID,
  scanIntervalMs: 60000, // 1 minute
  // Retired 2026-12-03 with the Minecraft status backend (see git history):
  // mcServer: process.env.MC_SERVER || 'yoforduer.org',
  // mcPort: parseInt(process.env.MC_PORT) || 25565
  // Restored 2026-12-27: MC server runs on box (LAN IP; the old playit tunnel host is gone).
  mcServer: process.env.MC_SERVER || '192.168.0.55',
  mcPort: parseInt(process.env.MC_PORT) || 25565
};

// Store cached photos and clips
let cachedPhotos = [];
let cachedClips = [];

// Media classification by file extension (contentType can be missing or wrong)
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'tif', 'tiff']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'm4v', 'mkv', 'avi', 'wmv', 'flv', '3gp']);

function classifyAttachment(attachment) {
  const name = (attachment.name || '').toLowerCase();
  const dotIndex = name.lastIndexOf('.');
  const ext = dotIndex === -1 ? '' : name.slice(dotIndex + 1);
  const ct = attachment.contentType || '';
  const isImage = (ct.startsWith('image/') || IMAGE_EXTS.has(ext)) && !VIDEO_EXTS.has(ext);
  const isVideo = ct.startsWith('video/') || VIDEO_EXTS.has(ext);
  return { isImage, isVideo };
}

app.use(express.static(path.join(__dirname, 'public')));

// Server info API (for "Last updated" feature)
app.get('/api/server-info', (req, res) => {
  res.json({
    startTime: SERVER_START_TIME.toISOString(),
    uptime: Math.floor((Date.now() - SERVER_START_TIME.getTime()) / 1000)
  });
});

// Random emoji favicon API
const EMOJIS_DIR = path.join(__dirname, 'public', 'emojis');

app.get('/api/random-emoji', (req, res) => {
  try {
    const files = fs.readdirSync(EMOJIS_DIR).filter(f => f.endsWith('.svg'));
    if (files.length === 0) {
      return res.status(404).json({ error: 'No emojis found' });
    }
    const randomFile = files[Math.floor(Math.random() * files.length)];
    res.json({ emoji: `/emojis/${randomFile}` });
  } catch (error) {
    console.error('[Emoji] Error:', error.message);
    res.status(500).json({ error: 'Could not get emoji' });
  }
});

// Middleware to track visits (pentest P-12: single server-side counter, one
// increment per page view; /guestbook now counts too)
app.use((req, res, next) => {
  if (req.method === 'GET' && (req.path === '/' || req.path === '/gallery' || req.path === '/clips' || req.path === '/guestbook')) {
    try {
      const clientIp = getClientIp(req);
      trackVisit(clientIp);
    } catch (e) {
      // Don't fail request if tracking fails
    }
  }
  next();
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/gallery', (req, res) => {
  res.sendFile(path.join(__dirname, 'gallery.html'));
});

app.get('/clips', (req, res) => {
  res.sendFile(path.join(__dirname, 'clips.html'));
});

app.get('/guestbook', (req, res) => {
  res.sendFile(path.join(__dirname, 'guestbook.html'));
});


app.get('/api/photos', async (req, res) => {
  // Rate limit photos API: 60 requests per minute per IP
  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'photos', 60, RATE_LIMIT_WINDOW_MS);
  if (!rateCheck.allowed) {
    return res.status(429).json({ error: `Too many requests, try again in ${rateCheck.remainingTime} seconds` });
  }
  res.json(cachedPhotos);
});

app.get('/api/clips', async (req, res) => {
  // Rate limit clips API: 60 requests per minute per IP
  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'clips', 60, RATE_LIMIT_WINDOW_MS);
  if (!rateCheck.allowed) {
    return res.status(429).json({ error: `Too many requests, try again in ${rateCheck.remainingTime} seconds` });
  }
  res.json(cachedClips);
});

// Retired 2026-12-03: Minecraft status endpoint replaced by /api/valheim-status below.
// Original block kept commented out (full original in git history):
// app.get('/api/mc-status', async (req, res) => {
//   // Rate limit: each request triggers an outbound MC ping (10s timeout)
//   const clientIp = req.ip || req.connection.remoteAddress || 'unknown';
//   const rateCheck = checkRateLimit(clientIp, 'mc-status', 15, RATE_LIMIT_WINDOW_MS);
//   if (!rateCheck.allowed) {
//     return res.status(429).json({ error: `Too many requests, try again in ${rateCheck.remainingTime} seconds` });
//   }
//   try {
//     const result = await util.status(CONFIG.mcServer, CONFIG.mcPort, { timeout: 10000 });
//     res.json({
//       online: true,
//       version: result.version.name,
//       players: result.players.online,
//       maxPlayers: result.players.max,
//       ping: result.roundTripLatency || 0,
//       motd: sanitizeMotdHtml(result.motd?.html || result.motd?.clean || 'A Minecraft Server'),
//       favicon: result.favicon || null,
//       samplePlayers: result.players.sample || []
//     });
//   } catch (error) {
//     console.error('[MC] Error:', error.message);
//     res.json({
//       online: false,
//       players: 0,
//       maxPlayers: 0,
//       ping: 0,
//       version: null,
//       motd: null,
//       samplePlayers: []
//     });
//   }
// });

// Live again 2026-12-27: Minecraft status endpoint restored for the Cubism window.
// The server runs on box at 192.168.0.55:25565 (Crafty, NeoForge 1.21.1) and the
// Pi / website-live container can reach it directly, so this pings it live.
// Same response shape as the original commented block above, rate limit kept.
app.get('/api/mc-status', async (req, res) => {
  // Rate limit: each request triggers an outbound MC ping (10s timeout)
  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'mc-status', 15, RATE_LIMIT_WINDOW_MS);
  if (!rateCheck.allowed) {
    return res.status(429).json({ error: `Too many requests, try again in ${rateCheck.remainingTime} seconds` });
  }
  try {
    const result = await util.status(CONFIG.mcServer, CONFIG.mcPort, { timeout: 10000 });
    res.json({
      online: true,
      version: result.version.name,
      players: result.players.online,
      maxPlayers: result.players.max,
      ping: result.roundTripLatency || 0,
      // motd.clean is plain text (motd.html carries inline color styles the
      // sanitiser strips), so use clean and keep the escape/sanitiser pass.
      motd: sanitizeMotdHtml(result.motd?.clean || 'A Minecraft Server'),
      favicon: result.favicon || null,
      samplePlayers: result.players.sample || []
    });
  } catch (error) {
    console.error('[MC] Error:', error.message);
    res.json({
      online: false,
      players: 0,
      maxPlayers: 0,
      ping: 0,
      version: null,
      motd: null,
      favicon: null,
      samplePlayers: []
    });
  }
});

// Valheim status feed: reads data/valheim-status.json, written every minute by
// /mnt/hdd/Hermes/scripts/valheim-status-check.sh (SSHes to the Valheim host).
// File read only — no outbound network calls from this endpoint.
app.get('/api/valheim-status', (req, res) => {
  // Rate limit: 30 requests per minute per IP
  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'valheim-status', 30, RATE_LIMIT_WINDOW_MS);
  if (!rateCheck.allowed) {
    return res.status(429).json({ error: `Too many requests, try again in ${rateCheck.remainingTime} seconds` });
  }
  let status;
  try {
    status = JSON.parse(fs.readFileSync(VALHEIM_STATUS_FILE, 'utf8'));
  } catch (error) {
    // Feed file missing/unreadable
    return res.json({ online: false, name: null, players: 0, maxPlayers: 10, joinCode: null, updatedAt: null });
  }
  // Feed older than 5 minutes (or missing/invalid timestamp) is stale: force offline.
  const updatedMs = status.updatedAt ? Date.parse(status.updatedAt) : NaN;
  const stale = !Number.isFinite(updatedMs) || (Date.now() - updatedMs > 5 * 60 * 1000);
  res.json({
    online: stale ? false : Boolean(status.online),
    name: status.name ?? null,
    players: Number.isFinite(status.players) ? status.players : 0,
    maxPlayers: 10,
    joinCode: status.joinCode ?? null,
    updatedAt: status.updatedAt ?? null
  });
});

// Shared guestbook input validation (pentest P-02, P-10, P-16a).
// Stores RAW text: every client renders with textContent, so escaping at write
// time only made users see &amp;/&lt; literally. Length limits apply to the raw
// trimmed string.
function validateGuestbookInput(name, message) {
  if (!name || !message || typeof name !== 'string' || typeof message !== 'string') {
    return { error: 'Invalid input' };
  }

  const trimmedName = name.trim();
  const trimmedMessage = message.trim();

  // Strict length limits with trimming
  if (trimmedName.length === 0 || trimmedName.length > 50 || trimmedMessage.length === 0 || trimmedMessage.length > 500) {
    return { error: 'Invalid input' };
  }

  // Block common XSS/HTML injection patterns.
  // Pentest P-10: dropped the legacy /data:/, /expression\s*\(/ and /\$\(/
  // patterns - they rejected ordinary text ("I use data: URLs", "cost $(5)")
  // and are redundant now that every sink renders with textContent.
  const dangerousPatterns = [
    /<script/i,
    /javascript:/i,
    /on\w+\s*=/i,
    /vbscript:/i,
    /<\s*iframe/i,
    /<\s*object/i,
    /<\s*embed/i,
    /<\s*link/i,
    /<\s*style/i,
    /\$\{/,
    /\{user\.|\{client\./
  ];

  for (const pattern of dangerousPatterns) {
    if (pattern.test(trimmedName) || pattern.test(trimmedMessage)) {
      console.log('[Guestbook] Blocked suspicious input:', pattern);
      return { error: 'Message contains disallowed content' };
    }
  }

  // Block URLs (prevent link spam) in both name and message (P-16a)
  const urlPattern = /https?:\/\/[^\s]+/i;
  if (urlPattern.test(trimmedName) || urlPattern.test(trimmedMessage)) {
    return { error: 'No URLs allowed' };
  }

  // Block excessive whitespace/blocking characters
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(trimmedName) || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(trimmedMessage)) {
    return { error: 'Invalid input' };
  }

  return { ok: true, trimmedName, trimmedMessage };
}

// Guestbook API with pagination and search
app.get('/api/guestbook', (req, res) => {
  // Rate limit reads: 60 requests per minute per IP (pentest P-04)
  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'guestbook-read', GUESTBOOK_READ_LIMIT, RATE_LIMIT_WINDOW_MS);
  if (!rateCheck.allowed) {
    return res.status(429).json({ error: `Too many requests, try again in ${rateCheck.remainingTime} seconds` });
  }

  try {
    // Cached read: guestbook.json is only re-parsed when its mtime changes (P-04)
    const messages = readGuestbook();

    // Get params with bounds validation (P-16: coerce to string; array params -> '')
    const page = Math.max(1, parseInt(queryParamString(req.query.page)) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(queryParamString(req.query.limit)) || 10));
    const search = queryParamString(req.query.search);

    // Pentest P-13: like identity is derived server-side from the trusted
    // client IP; the client-supplied X-Session-Id header is ignored.
    const sessionId = 'ip:' + clientIp;
    const sessionData = likedMessages.get(sessionId);
    const sessionLikes = sessionData ? sessionData.likes : null;

    // Filter by search query (case-insensitive)
    let filtered = messages;
    if (search) {
      const searchLower = search.toLowerCase();
      filtered = messages.filter(msg =>
        msg.name.toLowerCase().includes(searchLower) ||
        msg.message.toLowerCase().includes(searchLower)
      );
    }

    // Get total count (before pagination)
    const total = filtered.length;

    // Calculate pagination - newest messages first
    const reversed = [...filtered].reverse();
    const startIndex = (page - 1) * limit;
    const endIndex = startIndex + limit;
    // Build a map for quick parent lookups
    const parentMap = {};
    reversed.forEach(msg => { parentMap[msg.id] = msg.name; });
    const paginatedMessages = reversed.slice(startIndex, endIndex).map(msg => ({
      ...msg,
      parentName: msg.parentId ? parentMap[msg.parentId] : null,
      liked: sessionLikes ? sessionLikes.has(msg.id) : false
    }));

    // Return result
    res.json({
      messages: paginatedMessages,
      total: total,
      page: page,
      hasMore: endIndex < total
    });
  } catch (error) {
    console.error('[Guestbook] Error reading:', error.message);
    res.status(500).json({ error: 'Could not read guestbook' });
  }
});

// Reply to a guestbook message
app.post('/api/guestbook/:id/reply', (req, res) => {
  try {
    // Check rate limit
    const clientIp = getClientIp(req);
    const rateCheck = checkRateLimit(clientIp, 'guestbook', RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MS);
    if (!rateCheck.allowed) {
      return res.status(429).json({ error: `Too many requests, try again in ${rateCheck.remainingTime} seconds` });
    }

    const parentId = req.params.id;
    const { name, message } = req.body || {};

    // Enhanced input validation (shared with main post; raw text stored - P-02)
    const validation = validateGuestbookInput(name, message);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }
    const trimmedName = validation.trimmedName;
    const trimmedMessage = validation.trimmedMessage;

    const messages = readGuestbook().slice();

    // Verify parent message exists
    const parentMessage = messages.find(m => m.id === parentId);
    if (!parentMessage) {
      return res.status(404).json({ error: 'Parent message not found' });
    }

    // Create reply entry (raw text; clients render with textContent)
    const newEntry = {
      id: Buffer.from(Date.now().toString() + Math.random().toString(36)).toString('base64'),
      parentId: parentId,
      name: trimmedName,
      message: trimmedMessage,
      timestamp: new Date().toISOString()
    };

    messages.push(newEntry);
    trimGuestbookEntries(messages);
    writeFileAtomic(GUESTBOOK_FILE, messages);

    res.json(newEntry);
  } catch (error) {
    console.error('[Guestbook] Error writing reply:', error.message);
    res.status(500).json({ error: 'Could not save reply' });
  }
});

// Like a guestbook message

app.post('/api/guestbook/:id/like', (req, res) => {
  try {
    // Rate limit: 30 likes per minute per IP (softened)
    const clientIp = getClientIp(req);
    const rateCheck = checkRateLimit(clientIp, 'guestbook-like', 30, 60000);
    if (!rateCheck.allowed) {
      return res.status(429).json({ error: `Too many likes, try again in ${rateCheck.remainingTime} seconds` });
    }

    const messageId = req.params.id;
    // Pentest P-13: server-side like identity (trusted client IP), not the
    // client-chosen X-Session-Id header.
    const sessionId = 'ip:' + clientIp;

    // Cached read + cloned entries so a failed write can't poison the cache (P-04)
    const messages = readGuestbook().map(m => ({ ...m }));

    // Find the message
    const messageIndex = messages.findIndex(m => m.id === messageId);
    if (messageIndex === -1) {
      return res.status(404).json({ error: 'Message not found' });
    }

    // Check if this session already liked this message
    if (!likedMessages.has(sessionId)) {
      likedMessages.set(sessionId, { likes: new Set(), expires: Date.now() + LIKES_EXPIRE_MS });
    } else {
      // Refresh expiration on activity
      likedMessages.get(sessionId).expires = Date.now() + LIKES_EXPIRE_MS;
    }
    const sessionData = likedMessages.get(sessionId);
    const sessionLikes = sessionData.likes;

    if (sessionLikes.has(messageId)) {
      // Unlike (remove like)
      sessionLikes.delete(messageId);
      messages[messageIndex].likes = (messages[messageIndex].likes || 1) - 1;
      if (messages[messageIndex].likes < 0) messages[messageIndex].likes = 0;
    } else {
      // Like (add like)
      sessionLikes.add(messageId);
      messages[messageIndex].likes = (messages[messageIndex].likes || 0) + 1;
    }

    writeFileAtomic(GUESTBOOK_FILE, messages);

    res.json({
      likes: messages[messageIndex].likes,
      liked: sessionLikes.has(messageId)
    });
  } catch (error) {
    console.error('[Guestbook] Error liking:', error.message);
    res.status(500).json({ error: 'Could not like message' });
  }
});

app.post('/api/guestbook', (req, res) => {
  try {
    // Check rate limit
    const clientIp = getClientIp(req);
    const rateCheck = checkRateLimit(clientIp, 'guestbook', RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MS);
    if (!rateCheck.allowed) {
      return res.status(429).json({ error: `Too many requests, try again in ${rateCheck.remainingTime} seconds` });
    }

    const { name, message } = req.body || {};

    // Enhanced input validation (shared; raw text stored - P-02)
    const validation = validateGuestbookInput(name, message);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }
    const trimmedName = validation.trimmedName;
    const trimmedMessage = validation.trimmedMessage;

    const messages = readGuestbook().slice();

    // Generate a more secure unique ID
    const newEntry = {
      id: Buffer.from(Date.now().toString() + Math.random().toString(36)).toString('base64'),
      // Raw text; clients render with textContent (P-02)
      name: trimmedName,
      message: trimmedMessage,
      timestamp: new Date().toISOString()
    };

    messages.push(newEntry);
    trimGuestbookEntries(messages);
    writeFileAtomic(GUESTBOOK_FILE, messages);

    res.json(newEntry);
  } catch (error) {
    console.error('[Guestbook] Error writing:', error.message);
    res.status(500).json({ error: 'Could not save message' });
  }
});

// Visits API (rate limited: 10 requests per minute per IP)
// Pentest P-12: page views are counted once by the server-side middleware above.
// Old cached clients still POST here; this no longer increments the counter so
// it can't double-count a page view (it just reports the current per-IP tally).
app.post('/api/visits', (req, res) => {
  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'visits', RATE_LIMIT_MAX_REQUESTS, RATE_LIMIT_WINDOW_MS);
  if (!rateCheck.allowed) {
    return res.status(429).json({ error: `Too many requests, try again in ${rateCheck.remainingTime} seconds` });
  }
  const entry = visitsMap.get(clientIp);
  const count = entry && Date.now() <= entry.resetTime ? entry.count : 0;
  res.json({ counted: false, count: count });
});

app.get('/api/messages', (req, res) => {
  // Rate limit messages API: 60 requests per minute per IP
  const clientIp = getClientIp(req);
  const rateCheck = checkRateLimit(clientIp, 'messages', 60, RATE_LIMIT_WINDOW_MS);
  if (!rateCheck.allowed) {
    return res.status(429).json({ error: `Too many requests, try again in ${rateCheck.remainingTime} seconds` });
  }
  try {
    const messages = readGuestbook();
    res.json({ count: Array.isArray(messages) ? messages.length : 0 });
  } catch (error) {
    console.error('[Messages] Error reading guestbook:', error.message);
    res.status(500).json({ error: 'Could not read guestbook' });
  }
});

app.get('/api/visits', (req, res) => {
  // Return persistent count from file
  res.json({ count: persistentVisitCount });
});


async function fetchPhotosFromChannel() {
  try {
    if (!CONFIG.guildId || !CONFIG.channelId) {
      console.log('[Discord] Missing GUILD_ID or CHANNEL_ID in .env');
      return;
    }

    const guild = await client.guilds.fetch(CONFIG.guildId);
    if (!guild) {
      console.log('[Discord] Guild not found');
      return;
    }

    const channel = await guild.channels.fetch(CONFIG.channelId);
    if (!channel) {
      console.log('[Discord] Channel not found');
      return;
    }

    const messages = await channel.messages.fetch({ limit: 100 });
    const photos = [];
    const clips = [];

    for (const [messageId, message] of messages) {

      if (message.author.bot && message.attachments.size === 0) continue;

      for (const attachment of message.attachments.values()) {
        const { isImage, isVideo } = classifyAttachment(attachment);
        if (isImage) {
          photos.push({
            id: messageId,
            imageUrl: attachment.url,
            thumbnailUrl: attachment.url, 
            username: message.author.username,
            displayName: message.author.displayName || message.author.username,
            avatarUrl: message.author.displayAvatarURL({ format: 'png', size: 128 }),
            timestamp: message.createdAt.toISOString()
          });
        } else if (isVideo) {
          clips.push({
            id: messageId,
            videoUrl: attachment.url,
            thumbnailUrl: attachment.url,
            username: message.author.username,
            displayName: message.author.displayName || message.author.username,
            avatarUrl: message.author.displayAvatarURL({ format: 'png', size: 128 }),
            timestamp: message.createdAt.toISOString()
          });
        }
      }
    }

    cachedPhotos = photos;
    cachedClips = clips.slice(0, MAX_CLIPS);
    console.log(`[Discord] Found ${photos.length} photos, ${cachedClips.length} clips in channel`);
  } catch (error) {
    console.error('[Discord] Error fetching photos:', error.message);
  }
}

// Discord client event handlers
client.on('ready', async () => {
  console.log(`[Discord] Bot logged in as ${client.user.tag}`);

  await fetchPhotosFromChannel();

  setInterval(fetchPhotosFromChannel, CONFIG.scanIntervalMs);
});

client.on('messageCreate', async (message) => {
  if (message.guildId === CONFIG.guildId &&
      message.channelId === CONFIG.channelId &&
      message.attachments.size > 0) {

    for (const attachment of message.attachments.values()) {
      const { isImage, isVideo } = classifyAttachment(attachment);
      if (isImage) {
        const newPhoto = {
          id: message.id,
          imageUrl: attachment.url,
          thumbnailUrl: attachment.url,
          username: message.author.username,
          displayName: message.author.displayName || message.author.username,
          avatarUrl: message.author.displayAvatarURL({ format: 'png', size: 128 }),
          timestamp: message.createdAt.toISOString()
        };

        cachedPhotos.unshift(newPhoto);
        if (cachedPhotos.length > MAX_PHOTOS) {
          cachedPhotos = cachedPhotos.slice(0, MAX_PHOTOS);
        }
        console.log(`[Discord] New photo added by ${message.author.username}`);
      } else if (isVideo) {
        const newClip = {
          id: message.id,
          videoUrl: attachment.url,
          thumbnailUrl: attachment.url,
          username: message.author.username,
          displayName: message.author.displayName || message.author.username,
          avatarUrl: message.author.displayAvatarURL({ format: 'png', size: 128 }),
          timestamp: message.createdAt.toISOString()
        };

        cachedClips.unshift(newClip);
        if (cachedClips.length > MAX_CLIPS) {
          cachedClips = cachedClips.slice(0, MAX_CLIPS);
        }
        console.log(`[Discord] New clip added by ${message.author.username}`);
      }
    }
  }
});

// Unknown /api/* routes return JSON, not express's HTML 404 page (pentest P-14)
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// JSON error responses for /api/* (pentest P-14): malformed JSON bodies (400)
// and oversize bodies (413) used to come back as finalhandler HTML pages.
app.use((err, req, res, next) => {
  if (!req.path.startsWith('/api/') || res.headersSent) {
    return next(err);
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Payload too large' });
  }
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  const status = Number(err.status || err.statusCode) || 500;
  if (status >= 500) {
    console.error('[API] Unhandled error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
  return res.status(status).json({ error: err.type || 'Bad request' });
});

// Start server
app.listen(PORT, () => {
  console.log(`[Server] Running on http://localhost:${PORT}`);
  // Retired 2026-12-03 with the Minecraft status backend (see git history):
  // console.log('[Server] Minecraft server set to ping: ' + CONFIG.mcServer + ':' + CONFIG.mcPort);

  // Login to Discord
  if (process.env.DISCORD_BOT_TOKEN) {
    client.login(process.env.DISCORD_BOT_TOKEN).catch(err => {
      console.error('[Discord] Login failed:', err.message);
    });
  } else {
    console.log('[Server] Warning: DISCORD_BOT_TOKEN not set in .env');
  }
});