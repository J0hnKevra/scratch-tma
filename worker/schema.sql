-- Схема Cloudflare D1 для Telegram Mini App «Скрэтч-карта»
-- Применить: wrangler d1 execute scratch-tma --file=./schema.sql --remote

CREATE TABLE IF NOT EXISTS players (
  user_id INTEGER PRIMARY KEY,
  first_name TEXT NOT NULL DEFAULT 'Игрок',
  balance INTEGER NOT NULL DEFAULT 0,
  energy INTEGER NOT NULL DEFAULT 5,
  last_regen INTEGER NOT NULL,
  pity_counter INTEGER NOT NULL DEFAULT 0,
  current_prize INTEGER,
  card_active INTEGER NOT NULL DEFAULT 0,
  last_gold_prize INTEGER,
  streak_days INTEGER NOT NULL DEFAULT 0,
  last_visit_date TEXT,
  last_bonus_date TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Если таблица players уже была создана без колонки last_gold_prize (платежи Stars),
-- выполни один раз вручную:
--   ALTER TABLE players ADD COLUMN last_gold_prize INTEGER;

-- Ускоряет лидерборд (ORDER BY balance DESC)
CREATE INDEX IF NOT EXISTS idx_players_balance ON players (balance DESC);

-- Обработанные платежи Telegram Stars: идемпотентность вебхука
-- (повторный successful_payment с тем же charge_id не начисляется)
CREATE TABLE IF NOT EXISTS processed_payments (
  charge_id TEXT PRIMARY KEY,
  user_id INTEGER,
  item TEXT,
  created_at INTEGER
);

-- Если таблица players уже создана без колонок стрика (ежедневный стрик-бонус),
-- выполни один раз вручную (даты — UTC YYYY-MM-DD):
--   ALTER TABLE players ADD COLUMN streak_days INTEGER NOT NULL DEFAULT 0;
--   ALTER TABLE players ADD COLUMN last_visit_date TEXT;
--   ALTER TABLE players ADD COLUMN last_bonus_date TEXT;

-- События для метрик удержания: 'open', 'scratch', 'purchase:<item>', 'referral'
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  event TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_event_created ON events(event, created_at);

-- Реферальная система: user_id — приглашённый игрок (одна активация на игрока),
-- referrer_id — кто его пригласил
CREATE TABLE IF NOT EXISTS referrals (
  user_id INTEGER PRIMARY KEY,
  referrer_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- Миграция существующей базы (метрики и рефералы), выполни один раз вручную:
--   wrangler d1 execute scratch-tma --remote --command "CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, event TEXT NOT NULL, created_at INTEGER NOT NULL)"
--   wrangler d1 execute scratch-tma --remote --command "CREATE INDEX IF NOT EXISTS idx_events_event_created ON events(event, created_at)"
--   wrangler d1 execute scratch-tma --remote --command "CREATE TABLE IF NOT EXISTS referrals (user_id INTEGER PRIMARY KEY, referrer_id INTEGER NOT NULL, created_at INTEGER NOT NULL)"
