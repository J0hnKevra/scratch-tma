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
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Ускоряет лидерборд (ORDER BY balance DESC)
CREATE INDEX IF NOT EXISTS idx_players_balance ON players (balance DESC);
