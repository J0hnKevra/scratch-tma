/**
 * Cloudflare Worker API для Telegram Mini App «Скрэтч-карта».
 * Чистый JS, без зависимостей. Хранилище — Cloudflare D1 (binding DB).
 *
 * Роуты:
 *   POST /api/scratch      — открыть карту: списать 1 энергию, выдать приз и сразу начислить его на баланс
 *   GET  /api/state        — текущее состояние игрока
 *   GET  /api/leaderboard  — топ-50 игроков по балансу
 *   POST /api/invoice      — создать ссылку на оплату Telegram Stars (XTR) для товара item
 *   POST /api/webhook      — вебхук Telegram: pre_checkout_query и successful_payment
 *   POST /api/referral     — активировать приглашение (реферальная система)
 *   GET  /api/stats        — метрики для админа (ADMIN_USER_ID)
 */

const MAX_ENERGY = 5;
const REGEN_SECONDS = 300;        // +1 энергия каждые 5 минут
const PITY_LIMIT = 8;             // 8 карт подряд < 200 → следующая гарантированно >= 200
const BIG_PRIZE = 200;
const INIT_DATA_MAX_AGE = 86400;  // initData валиден 24 часа (сек)
const STREAK_MIN_DAYS = 3;        // со стрика в 3 дня подряд — ежедневный бонус
const STREAK_BONUS_ENERGY = 2;    // +2 энергии за бонусный день

const PRIZE_TABLE = [
  { prize: 0,    weight: 35 },
  { prize: 10,   weight: 30 },
  { prize: 50,   weight: 20 },
  { prize: 200,  weight: 10 },
  { prize: 1000, weight: 4 },
  { prize: 5000, weight: 1 },
];
const BIG_PRIZE_TABLE = PRIZE_TABLE.filter((item) => item.prize >= BIG_PRIZE);

// Товары для оплаты Telegram Stars (валюта XTR, цены в звёздах)
const INVOICE_ITEMS = {
  gold_card: {
    title: 'Золотая скретч-карта',
    description: 'Гарантированный приз от 200 до 5000 монет',
    amount: 5,
  },
  energy_pack: {
    title: 'Полный запас энергии (+5)',
    description: 'Мгновенное восстановление 5 карт',
    amount: 3,
  },
};

function hasItem(key) {
  return typeof key === 'string' && Object.prototype.hasOwnProperty.call(INVOICE_ITEMS, key);
}

// Белый список Origin для CORS (Telegram Mini App открывается с этих доменов)
const ALLOWED_ORIGINS = [
  'https://j0hnkevra.github.io',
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
           current_prize = ?, card_active = ?,
           streak_days = ?, last_visit_date = ?, last_bonus_date = ?,
           updated_at = ?
       WHERE user_id = ?`
    )
    .bind(
      player.balance,
      player.energy,
      player.last_regen,
      player.pity_counter,
      player.current_prize,
      player.card_active,
      Math.max(0, Number(player.streak_days) || 0),
      player.last_visit_date || null,
      player.last_bonus_date || null,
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

/**
 * Ежедневный стрик по датам UTC (YYYY-MM-DD) и бонус энергии.
 * Первый визит за день: если вчера тоже заходил — стрик +1, иначе сброс на 1.
 * При стрике >= 3 дней и отсутствии бонуса сегодня: +2 энергии (до максимума),
 * при полном баке last_regen = now, чтобы таймер не тикал впустую.
 * Мутирует player. Возвращает { changed, bonusApplied }.
 */
function applyDailyStreak(player, now) {
  const today = new Date(now * 1000).toISOString().slice(0, 10);
  const yesterday = new Date((now - 86400) * 1000).toISOString().slice(0, 10);

  const prevStreak = Math.max(0, Number(player.streak_days) || 0);
  let changed = false;

  if (player.last_visit_date !== today) {
    player.streak_days = player.last_visit_date === yesterday ? prevStreak + 1 : 1;
    player.last_visit_date = today;
    changed = true;
  } else {
    player.streak_days = prevStreak;
  }

  let bonusApplied = false;
  if (player.streak_days >= STREAK_MIN_DAYS && player.last_bonus_date !== today) {
    player.energy = Math.min(MAX_ENERGY, player.energy + STREAK_BONUS_ENERGY);
    if (player.energy >= MAX_ENERGY) player.last_regen = now;
    player.last_bonus_date = today;
    bonusApplied = true;
    changed = true;
  }

  return { changed, bonusApplied };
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
 * Запись события аналитики в таблицу events.
 * Оборачивается в try/catch: сбой аналитики никогда не ломает основной запрос.
 */
async function trackEvent(db, userId, eventName, now) {
  try {
    if (!db) return;
    await db
      .prepare('INSERT INTO events (user_id, event, created_at) VALUES (?, ?, ?)')
      .bind(Number(userId) || 0, String(eventName), now)
      .run();
  } catch (err) { /* аналитика не критична */ }
}

/**
 * Вызов Telegram Bot API: POST https://api.telegram.org/bot<token>/<method>.
 * Возвращает распарсенный JSON ответа (или null, если тело не JSON).
 */
async function tgApi(env, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  try {
    return await res.json();
  } catch (err) {
    return null;
  }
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
  await trackEvent(env.DB, user.id, 'scratch', now);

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
  let dirty = regenEnergy(player, now);
  const streak = applyDailyStreak(player, now);
  if (streak.changed) dirty = true;
  if (dirty) await savePlayer(env.DB, player, now);
  await trackEvent(env.DB, user.id, 'open', now);

  return json({
    balance: player.balance,
    energy: player.energy,
    pity_counter: player.pity_counter,
    last_regen: player.last_regen,
    card_active: player.card_active,
    current_prize: player.current_prize,
    last_gold_prize: player.last_gold_prize == null ? null : player.last_gold_prize,
    streak_days: player.streak_days,
    bonus_applied: streak.bonusApplied,
    is_admin: Boolean(env.ADMIN_USER_ID && String(user.id) === String(env.ADMIN_USER_ID)),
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

// ===== Метрики удержания (только админ) =====
/**
 * GET /api/stats — DAU за сутки, всего игроков, скретчей и покупок.
 * Доступ: только пользователь с id === env.ADMIN_USER_ID, иначе 403.
 */
async function handleStats(request, env) {
  if (!envReady(env)) return json({ error: 'server_not_configured' }, 500, request);

  const initData = request.headers.get('X-Telegram-Init-Data') || '';
  const user = await verifyInitData(initData, env.BOT_TOKEN);
  if (!user) return json({ error: 'invalid_init_data' }, 401, request);

  if (!env.ADMIN_USER_ID || String(user.id) !== String(env.ADMIN_USER_ID)) {
    return json({ error: 'forbidden' }, 403, request);
  }

  const since = nowSec() - 86400;
  const dauRow = await env.DB
    .prepare('SELECT COUNT(DISTINCT user_id) AS c FROM events WHERE created_at >= ?')
    .bind(since)
    .first();
  const usersRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM players').first();
  const scratchesRow = await env.DB
    .prepare("SELECT COUNT(*) AS c FROM events WHERE event = 'scratch'")
    .first();
  const purchasesRow = await env.DB
    .prepare("SELECT COUNT(*) AS c FROM events WHERE event LIKE 'purchase:%'")
    .first();
  const referralsRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM referrals').first();
  // Сумма звёзд по успешным платежам: energy_pack = 3 ⭐, gold_card = 5 ⭐
  const starsRow = await env.DB
    .prepare(
      `SELECT COALESCE(SUM(CASE
         WHEN item = 'energy_pack' THEN 3
         WHEN item = 'gold_card' THEN 5
         ELSE 0
       END), 0) AS s
       FROM processed_payments`
    )
    .first();

  return json({
    dau: Number(dauRow && dauRow.c) || 0,
    total_users: Number(usersRow && usersRow.c) || 0,
    total_scratches: Number(scratchesRow && scratchesRow.c) || 0,
    total_purchases: Number(purchasesRow && purchasesRow.c) || 0,
    total_referrals: Number(referralsRow && referralsRow.c) || 0,
    total_stars: Number(starsRow && starsRow.s) || 0,
  }, 200, request);
}

// ===== Реферальная система =====
/**
 * POST /api/referral — приглашённый игрок активирует реферальную ссылку.
 * Тело: { initData, referrer_id }. Один игрок может быть приглашён только один раз.
 * Пригласивший получает +1 энергию (до максимума 5).
 */
async function handleReferral(request, env) {
  if (!envReady(env)) return json({ error: 'server_not_configured' }, 500, request);

  // Тело читаем один раз: initData и referrer_id приходят в одном JSON
  let body = null;
  try {
    const raw = await request.text();
    if (raw) body = JSON.parse(raw);
  } catch (err) { body = null; }
  if (!body || typeof body !== 'object') body = {};

  let initData = typeof body.initData === 'string' ? body.initData : '';
  if (!initData) initData = request.headers.get('X-Telegram-Init-Data') || '';

  const user = await verifyInitData(initData, env.BOT_TOKEN);
  if (!user) return json({ error: 'invalid_init_data' }, 401, request);

  const userId = Number(user.id);
  const referrerId = Number(body.referrer_id);
  if (!Number.isInteger(referrerId) || referrerId <= 0 || referrerId === userId) {
    return json({ error: 'invalid_referrer' }, 400, request);
  }

  const referrer = await env.DB
    .prepare('SELECT user_id FROM players WHERE user_id = ?')
    .bind(referrerId)
    .first();
  if (!referrer) return json({ error: 'referrer_not_found' }, 404, request);

  const now = nowSec();
  const inserted = await env.DB
    .prepare(
      `INSERT INTO referrals (user_id, referrer_id, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO NOTHING`
    )
    .bind(userId, referrerId, now)
    .run();
  const changes = Number(inserted && inserted.meta && inserted.meta.changes) || 0;
  if (changes === 0) return json({ error: 'already_referred' }, 400, request);

  // +1 энергия пригласившему; при достижении максимума сбрасываем таймер регена
  await env.DB
    .prepare(
      `UPDATE players
       SET energy = MIN(5, energy + 1),
           last_regen = CASE WHEN energy + 1 >= 5 THEN ? ELSE last_regen END
       WHERE user_id = ?`
    )
    .bind(now, referrerId)
    .run();

  await trackEvent(env.DB, userId, 'referral', now);
  return json({ ok: true }, 200, request);
}

// ===== Платежи Telegram Stars (XTR) =====
/**
 * POST /api/invoice — создать ссылку на оплату товара.
 * Из тела берутся ТОЛЬКО initData и item ("gold_card" | "energy_pack");
 * цены, title, amount и payload формируются на сервере.
 */
async function handleInvoice(request, env) {
  if (!envReady(env)) return json({ error: 'server_not_configured' }, 500, request);

  let body = null;
  try {
    body = await request.json();
  } catch (err) { body = null; }

  const initData = (body && typeof body.initData === 'string' && body.initData)
    || request.headers.get('X-Telegram-Init-Data') || '';
  const user = await verifyInitData(initData, env.BOT_TOKEN);
  if (!user) return json({ error: 'invalid_init_data' }, 401, request);

  const itemKey = body && typeof body.item === 'string' ? body.item : '';
  if (!hasItem(itemKey)) return json({ error: 'invalid_item' }, 400, request);

  const item = INVOICE_ITEMS[itemKey];
  const data = await tgApi(env, 'createInvoiceLink', {
    title: item.title,
    description: item.description,
    payload: JSON.stringify({ user_id: user.id, item: itemKey }),
    currency: 'XTR',
    provider_token: '',
    prices: [{ label: item.title, amount: item.amount }],
  });

  if (!data || !data.ok || !data.result) {
    return json({
      ok: false,
      error: 'telegram_error',
      description: (data && data.description) || 'createInvoiceLink failed',
    }, 502, request);
  }

  return json({ ok: true, invoice_link: data.result }, 200, request);
}

/**
 * Уведомление администратора в личку о successful_payment.
 * Текст без parse_mode (обычный текст), чтобы спецсимволы в имени не ломали отправку.
 * Любая ошибка отправки глотается: платёж уже начислен, вебхук должен ответить 200.
 */
async function notifyAdminPurchase(env, { userId, buyer, itemKey, prize }) {
  try {
    if (!env || !env.ADMIN_USER_ID || !env.BOT_TOKEN) return;
    const firstName = buyer && typeof buyer.first_name === 'string' ? buyer.first_name.trim() : '';
    const username = buyer && typeof buyer.username === 'string' ? buyer.username.trim() : '';
    let playerName = firstName || 'Игрок';
    if (username) playerName += ` (@${username})`;
    const lines = [
      '💰 Новая покупка Stars!',
      `👤 Игрок: ${playerName} (ID: ${userId})`,
      itemKey === 'gold_card'
        ? '🎁 Товар: Золотая карта (5 ⭐)'
        : '🎁 Товар: Полный запас энергии (+5) (3 ⭐)',
    ];
    if (itemKey === 'gold_card') lines.push(`🏆 Выпал приз: ${prize} монет`);
    await tgApi(env, 'sendMessage', { chat_id: env.ADMIN_USER_ID, text: lines.join('\n') });
  } catch (err) { /* сбой уведомления не должен ломать платёж */ }
}

/**
 * Начисление товара по successful_payment с идемпотентностью:
 * повторный вебхук с тем же telegram_payment_charge_id ничего не начисляет.
 * buyer — update.message.from (first_name/username) для уведомления админу.
 */
async function processSuccessfulPayment(env, payment, buyer) {
  if (!env || !env.DB) return { credited: false, error: 'server_not_configured' };

  const chargeId = typeof payment.telegram_payment_charge_id === 'string' ? payment.telegram_payment_charge_id : '';
  if (!chargeId) return { credited: false, error: 'no_charge_id' };

  let payload = null;
  try {
    payload = JSON.parse(payment.invoice_payload || '');
  } catch (err) { payload = null; }

  const userId = Number(payload && payload.user_id);
  const itemKey = payload && typeof payload.item === 'string' ? payload.item : '';
  if (!Number.isFinite(userId) || userId <= 0 || !hasItem(itemKey)) {
    return { credited: false, error: 'bad_payload' };
  }

  const now = nowSec();

  // Идемпотентность: charge_id — первичный ключ, дубль даёт changes = 0
  const inserted = await env.DB
    .prepare(
      `INSERT INTO processed_payments (charge_id, user_id, item, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(charge_id) DO NOTHING`
    )
    .bind(chargeId, userId, itemKey, now)
    .run();
  const changes = Number(inserted && inserted.meta && inserted.meta.changes) || 0;
  if (changes === 0) return { credited: false, duplicate: true };

  try {
    if (itemKey === 'energy_pack') {
      // Полный запас энергии; заодно создаёт игрока, если строки ещё нет
      await env.DB
        .prepare(
          `INSERT INTO players
             (user_id, first_name, balance, energy, last_regen, pity_counter, current_prize, card_active, created_at, updated_at)
           VALUES (?, ?, 0, ?, ?, 0, NULL, 0, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET
             energy = excluded.energy,
             last_regen = excluded.last_regen,
             updated_at = excluded.updated_at`
        )
        .bind(userId, 'Игрок', MAX_ENERGY, now, now, now)
        .run();
      await trackEvent(env.DB, userId, `purchase:${itemKey}`, now);
      await notifyAdminPurchase(env, { userId, buyer, itemKey, prize: null });
      return { credited: true, item: itemKey, energy: MAX_ENERGY };
    }

    // gold_card: приз как при сработавшем pity — гарантированно >= 200 (200 / 1000 / 5000)
    const prize = weightedPick(BIG_PRIZE_TABLE);
    // Баланс прибавляем атомарно; обычный pity_counter и энергию игрока не трогаем
    await env.DB
      .prepare(
        `INSERT INTO players
           (user_id, first_name, balance, energy, last_regen, pity_counter, current_prize, card_active, last_gold_prize, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, NULL, 0, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           balance = players.balance + excluded.balance,
           last_gold_prize = excluded.last_gold_prize,
           updated_at = excluded.updated_at`
      )
      .bind(userId, 'Игрок', prize, MAX_ENERGY, now, prize, now, now)
      .run();
    await trackEvent(env.DB, userId, `purchase:${itemKey}`, now);
    await notifyAdminPurchase(env, { userId, buyer, itemKey, prize });
    return { credited: true, item: itemKey, prize };
  } catch (err) {
    // Начисление не прошло — снимаем отметку, чтобы повтор вебхука мог доначислить
    try {
      await env.DB.prepare('DELETE FROM processed_payments WHERE charge_id = ?').bind(chargeId).run();
    } catch (e) { /* ignore */ }
    return { credited: false, error: 'credit_failed' };
  }
}

/**
 * POST /api/webhook — публичный вебхук Telegram (без initData).
 * Если задан env.WEBHOOK_SECRET — требует совпадения X-Telegram-Bot-Api-Secret-Token.
 * Отвечает 200 OK на любые апдейты, чтобы Telegram не повторял доставку.
 */
async function handleWebhook(request, env) {
  if (env && env.WEBHOOK_SECRET) {
    const secret = request.headers.get('X-Telegram-Bot-Api-Secret-Token') || '';
    if (!timingSafeEqual(secret, String(env.WEBHOOK_SECRET))) {
      return json({ error: 'forbidden' }, 403, request);
    }
  }

  let update = null;
  try {
    update = await request.json();
  } catch (err) { update = null; }
  if (!update || typeof update !== 'object') return json({ ok: true }, 200, request);

  try {
    if (update.pre_checkout_query && update.pre_checkout_query.id) {
      if (env && env.BOT_TOKEN) {
        await tgApi(env, 'answerPreCheckoutQuery', {
          pre_checkout_query_id: update.pre_checkout_query.id,
          ok: true,
        });
      }
      return json({ ok: true }, 200, request);
    }

    const payment = update.message && update.message.successful_payment;
    if (payment) {
      const buyer = (update.message && update.message.from) || null;
      const result = await processSuccessfulPayment(env, payment, buyer);
      return json({ ok: true, ...result }, 200, request);
    }
  } catch (err) {
    return json({ ok: true }, 200, request);
  }

  return json({ ok: true }, 200, request);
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
      if (path === '/api/invoice' && request.method === 'POST') return await handleInvoice(request, env);
      if (path === '/api/webhook' && request.method === 'POST') return await handleWebhook(request, env);
      if (path === '/api/referral' && request.method === 'POST') return await handleReferral(request, env);
      if (path === '/api/stats' && request.method === 'GET') return await handleStats(request, env);
      if (path === '/' && request.method === 'GET') return json({ ok: true, service: 'scratch-tma-api' }, 200, request);
      return json({ error: 'not_found' }, 404, request);
    } catch (err) {
      return json({ error: 'internal_error', message: String((err && err.message) || err) }, 500, request);
    }
  },
};
