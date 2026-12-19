/**
 * Cloudflare Worker API для Telegram Mini App «Скрэтч-карта».
 * Чистый JS, без зависимостей. Хранилище — Cloudflare D1 (binding DB).
 *
 * Роуты:
 *   POST /api/scratch      — открыть карту: списать 1 энергию, выдать приз и сразу начислить его на баланс
 *   GET  /api/state        — текущее состояние игрока
 *   GET  /api/leaderboard  — топ-50 игроков по балансу
 */

const MAX_ENERGY = 5;
const REGEN_SECONDS = 300;        // +1 энергия каждые 5 минут
const PITY_LIMIT = 8;             // 8 карт подряд < 200 → следующая гарантированно >= 200
const BIG_PRIZE = 200;
const INIT_DATA_MAX_AGE = 86400;  // initData валиден 24 часа (сек)

const PRIZE_TABLE = [
  { prize: 0,    weight: 35 },
  { prize: 10,   weight: 30 },
  { prize: 50,   weight: 20 },
  { prize: 200,  weight: 10 },
  { prize: 1000, weight: 4 },
  { prize: 5000, weight: 1 },
];
const BIG_PRIZE_TABLE = PRIZE_TABLE.filter((item) => item.prize >= BIG_PRIZE);

// Белый список Origin для CORS (Telegram Mini App открывается с этих доменов)
const ALLOWED_ORIGINS = [
  'https://j0hnkevra.github.io/scratch-tma',
  'http://localhost:8000',
  'http://127.0.0.1:5500',
];

// Значение HTTP-заголовка должно быть ASCII (ByteString): Origin с кириллицей в заголовок не отдать
const ASCII_ORIGIN_RE = /^https?:\/\/[\x21-\x7E]+$/;

function sanitizeOrigin(origin) {
  return typeof origin === 'string' && ASCII_ORIGIN_RE.test(origin) ? origin : null;
}

/**
 * CORS-заголовки под конкретный запрос.
 * Origin из белого списка возвращается как есть, иначе — первый валидный (ASCII) домен из списка.
 * Плейсхолдер с кириллицей («https://ВАШ_НИК.github.io») будет проигнорирован, пока его не заменят.
 */
function corsHeaders(request) {
  const origin = request && request.headers ? request.headers.get('Origin') : null;
  let allowed = origin && ALLOWED_ORIGINS.includes(origin) ? sanitizeOrigin(origin) : null;
  if (!allowed) {
    for (const item of ALLOWED_ORIGINS) {
      allowed = sanitizeOrigin(item);
      if (allowed) break;
    }
  }
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Telegram-Init-Data',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
  if (allowed) headers['Access-Control-Allow-Origin'] = allowed;
  return headers;
}

function json(data, status = 200, request = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(request),
    },
  });
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

// ===== Крипто (Web Crypto) =====
async function hmacSha256(keyBytes, messageBytes) {
  const key = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, messageBytes);
  return new Uint8Array(signature);
}

function toHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Проверка Telegram WebApp initData.
 * Возвращает объект user или null, если подпись/срок недействительны.
 */
async function verifyInitData(initData, botToken) {
  if (!initData || typeof initData !== 'string' || !botToken) return null;

  let params;
  try {
    params = new URLSearchParams(initData);
  } catch (err) {
    return null;
  }

  const hash = params.get('hash');
  const authDateRaw = params.get('auth_date');
  if (!hash || !authDateRaw) return null;

  const authDate = Number(authDateRaw);
  if (!Number.isFinite(authDate)) return null;

  const now = nowSec();
  if (now - authDate > INIT_DATA_MAX_AGE) return null;  // протух
  if (authDate - now > 300) return null;                // из будущего (допуск на рассинхрон часов)

  // data_check_string: все поля кроме hash, отсортированные по ключу
  const pairs = [];
  for (const [key, value] of params.entries()) {
    if (key === 'hash') continue;
    pairs.push([key, value]);
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dataCheckString = pairs.map(([key, value]) => `${key}=${value}`).join('\n');

  // secret_key = HMAC_SHA256(key="WebAppData", msg=botToken)
  // hash = HMAC_SHA256(key=secret_key, msg=data_check_string)
  const encoder = new TextEncoder();
  const secretKey = await hmacSha256(encoder.encode('WebAppData'), encoder.encode(botToken));
  const signature = await hmacSha256(secretKey, encoder.encode(dataCheckString));
  const computed = toHex(signature);

  if (!timingSafeEqual(computed, String(hash).toLowerCase())) return null;

  const userRaw = params.get('user');
  if (!userRaw) return null;
  try {
    const user = JSON.parse(userRaw);
    if (!user || typeof user.id !== 'number') return null;
    return user;
  } catch (err) {
    return null;
  }
}

// ===== Игроки (D1) =====
function sanitizeName(name) {
  const clean = String(name || '').trim().slice(0, 64);
  return clean || 'Игрок';
}

/**
 * Достаёт игрока из D1 или создаёт нового.
 * Возвращает объект строки таблицы players.
 */
async function getOrCreatePlayer(db, user) {
  const userId = Number(user.id);
  const firstName = sanitizeName(user.first_name);

  const existing = await db
    .prepare('SELECT * FROM players WHERE user_id = ?')
    .bind(userId)
    .first();
  if (existing) return existing;

  const now = nowSec();
  await db
    .prepare(
      `INSERT INTO players
         (user_id, first_name, balance, energy, last_regen, pity_counter, current_prize, card_active, created_at, updated_at)
       VALUES (?, ?, 0, ?, ?, 0, NULL, 0, ?, ?)
       ON CONFLICT(user_id) DO NOTHING`
    )
    .bind(userId, firstName, MAX_ENERGY, now, now, now)
    .run();

  return db.prepare('SELECT * FROM players WHERE user_id = ?').bind(userId).first();
}

async function savePlayer(db, player, now) {
  await db
    .prepare(
      `UPDATE players
       SET balance = ?, energy = ?, last_regen = ?, pity_counter = ?,
           current_prize = ?, card_active = ?, updated_at = ?
       WHERE user_id = ?`
    )
    .bind(
      player.balance,
      player.energy,
      player.last_regen,
      player.pity_counter,
      player.current_prize,
      player.card_active,
      now,
      player.user_id
    )
    .run();
}

/**
 * Восстановление энергии: min(5, energy + floor((now - last_regen) / 300)),
 * last_regen сдвигается на число восстановленных единиц.
 * Мутирует player. Возвращает true, если что-то изменилось.
 */
function regenEnergy(player, now) {
  let changed = false;

  if (player.energy >= MAX_ENERGY) {
    // На максимуме таймер не копим: при следующей трате отсчёт начнётся с текущего момента
    if (player.last_regen !== now) {
      player.last_regen = now;
      changed = true;
    }
    return changed;
  }

  const elapsed = now - player.last_regen;
  if (elapsed < 0) { // защита от перевода часов назад
    player.last_regen = now;
    return true;
  }

  const gained = Math.floor(elapsed / REGEN_SECONDS);
  if (gained > 0) {
    player.energy = Math.min(MAX_ENERGY, player.energy + gained);
    if (player.energy >= MAX_ENERGY) {
      player.last_regen = now;
    } else {
      player.last_regen += gained * REGEN_SECONDS;
    }
    changed = true;
  }

  return changed;
}

// ===== Призы =====
function weightedPick(table) {
  const total = table.reduce((sum, item) => sum + item.weight, 0);
  let roll = Math.random() * total;
  for (const item of table) {
    roll -= item.weight;
    if (roll < 0) return item.prize;
  }
  return table[table.length - 1].prize;
}

/**
 * Взвешенный рандом + pity-система.
 * pityCounter >= 8 → гарантированно приз >= 200 и сброс счётчика;
 * иначе +1 к счётчику, если приз < 200, и 0, если приз >= 200.
 */
function pickPrize(pityCounter) {
  const pity = Math.max(0, Number(pityCounter) || 0);
  const guaranteed = pity >= PITY_LIMIT;
  const prize = weightedPick(guaranteed ? BIG_PRIZE_TABLE : PRIZE_TABLE);

  let nextPity;
  if (prize >= BIG_PRIZE) nextPity = 0;
  else nextPity = Math.min(PITY_LIMIT, pity + 1);

  return { prize, pityCounter: nextPity, guaranteed };
}

// ===== Обработчики =====
/**
 * initData для POST-роутов: из JSON-тела { initData } или из заголовка X-Telegram-Init-Data.
 */
async function readInitData(request, fromBody) {
  let initData = '';
  if (fromBody) {
    try {
      const raw = await request.text();
      if (raw) {
        const body = JSON.parse(raw);
        if (body && typeof body.initData === 'string') initData = body.initData;
      }
    } catch (err) { /* не JSON или пустое тело — пробуем заголовок */ }
  }
  if (!initData) initData = request.headers.get('X-Telegram-Init-Data') || '';
  return initData;
}

function envReady(env) {
  return Boolean(env && env.DB && env.BOT_TOKEN);
}

/**
 * POST /api/scratch — открыть карту.
 * Из тела запроса берётся ТОЛЬКО initData, любые другие поля (balance, prize, energy…) игнорируются.
 * Приз выбирается на сервере и сразу начисляется на баланс в D1; карта считается закрытой
 * (card_active = 0, current_prize = null).
 */
async function handleScratch(request, env) {
  if (!envReady(env)) return json({ error: 'server_not_configured' }, 500, request);

  const initData = await readInitData(request, true);
  const user = await verifyInitData(initData, env.BOT_TOKEN);
  if (!user) return json({ error: 'invalid_init_data' }, 401, request);

  const player = await getOrCreatePlayer(env.DB, user);
  const now = nowSec();
  let dirty = regenEnergy(player, now);

  if (player.energy <= 0) {
    if (dirty) await savePlayer(env.DB, player, now);
    return json({ error: 'no_energy' }, 400, request);
  }

  // Списываем 1 энергию, выдаём приз и сразу зачисляем его на баланс
  player.energy -= 1;
  const { prize, pityCounter } = pickPrize(player.pity_counter);
  player.balance += prize;
  player.pity_counter = pityCounter;
  player.card_active = 0;
  player.current_prize = null;
  await savePlayer(env.DB, player, now);

  return json({
    prize,
    energy: player.energy,
    pity_counter: player.pity_counter,
    balance: player.balance,
  }, 200, request);
}

/**
 * GET /api/state — текущее состояние игрока (initData в заголовке X-Telegram-Init-Data).
 */
async function handleState(request, env) {
  if (!envReady(env)) return json({ error: 'server_not_configured' }, 500, request);

  const initData = request.headers.get('X-Telegram-Init-Data') || '';
  const user = await verifyInitData(initData, env.BOT_TOKEN);
  if (!user) return json({ error: 'invalid_init_data' }, 401, request);

  const player = await getOrCreatePlayer(env.DB, user);
  const now = nowSec();
  const dirty = regenEnergy(player, now);
  if (dirty) await savePlayer(env.DB, player, now);

  return json({
    balance: player.balance,
    energy: player.energy,
    pity_counter: player.pity_counter,
    last_regen: player.last_regen,
    card_active: player.card_active,
    current_prize: player.current_prize,
  }, 200, request);
}

/**
 * GET /api/leaderboard — топ-50 игроков по балансу.
 */
async function handleLeaderboard(request, env) {
  if (!env || !env.DB) return json({ error: 'server_not_configured' }, 500, request);

  const { results } = await env.DB
    .prepare('SELECT user_id, first_name, balance FROM players ORDER BY balance DESC, user_id ASC LIMIT 50')
    .all();

  return json({ leaderboard: results || [] }, 200, request);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // CORS preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    try {
      if (path === '/api/scratch' && request.method === 'POST') return await handleScratch(request, env);
      if (path === '/api/state' && request.method === 'GET') return await handleState(request, env);
      if (path === '/api/leaderboard' && request.method === 'GET') return await handleLeaderboard(request, env);
      if (path === '/' && request.method === 'GET') return json({ ok: true, service: 'scratch-tma-api' }, 200, request);
      return json({ error: 'not_found' }, 404, request);
    } catch (err) {
      return json({ error: 'internal_error', message: String((err && err.message) || err) }, 500, request);
    }
  },
};
