# Бэкенд «Скрэтч-карты» — Cloudflare Worker + D1

## Состав

- `worker/wrangler.toml` — конфиг воркера и привязка D1 (`binding = "DB"`)
- `worker/schema.sql` — таблица `players` (+ индекс под лидерборд)
- `worker/src/index.js` — API на чистом JS, без зависимостей (Web Crypto, D1)

## Требования

- Node.js 18+
- Аккаунт Cloudflare
- Токен бота от @BotFather (нужен для проверки `initData`)

## 0. Установка Wrangler и логин

```powershell
npm install -g wrangler
wrangler login
```

## 1. Создать базу D1

```powershell
cd worker
wrangler d1 create scratch-tma
```

В выводе будет `database_id` — вставь его в `wrangler.toml` вместо `ЗАМЕНИТЬ_ПОСЛЕ_СОЗДАНИЯ`.

## 2. Применить схему

```powershell
# локально (для wrangler dev)
wrangler d1 execute scratch-tma --file=./schema.sql --local

# на продакшене
wrangler d1 execute scratch-tma --file=./schema.sql --remote
```

## 3. Секрет с токеном бота

```powershell
wrangler secret put BOT_TOKEN
# вставить токен вида 123456789:AAE... и нажать Enter
```

## 4. Деплой

```powershell
wrangler deploy
```

После деплоя Wrangler выведет URL вида
`https://scratch-tma-api.<твой-сабдомен>.workers.dev`.

## 5. Локальная разработка

```powershell
wrangler dev
```

## Проверка

```powershell
curl https://scratch-tma-api.<subdomain>.workers.dev/
curl https://scratch-tma-api.<subdomain>.workers.dev/api/leaderboard
```

## API

Все ответы — JSON. CORS по белому списку `ALLOWED_ORIGINS` (константа в начале `worker/src/index.js`):
если `Origin` запроса входит в список — он возвращается в `Access-Control-Allow-Origin`, иначе отдаётся
первый валидный (ASCII) домен из списка. Обязательно замените плейсхолдер `https://ВАШ_НИК.github.io`
на реальный адрес (латиница) — кириллическое значение в HTTP-заголовок не попадает и игнорируется.
Разрешены заголовки `Content-Type`, `X-Telegram-Init-Data`, `Vary: Origin`,
preflight `OPTIONS` обрабатывается (204).

`initData` передаётся:
- для `POST` — в JSON-теле `{ "initData": "..." }` (или в заголовке `X-Telegram-Init-Data`);
- для `GET /api/state` — в заголовке `X-Telegram-Init-Data`.

| Метод | Путь | Ответ |
|---|---|---|
| POST | `/api/scratch` | `{ prize, energy, pity_counter, balance }` — списывает 1 энергию, выбирает приз и сразу начисляет его на баланс; при 0 энергии — `400 { error: "no_energy" }` |
| GET | `/api/state` | `{ balance, energy, pity_counter, last_regen, card_active, current_prize }` |
| GET | `/api/leaderboard` | `{ leaderboard: [{ user_id, first_name, balance }] }` — топ-50 по `balance DESC` |

Ошибки: `401 { error: "invalid_init_data" }`, `400 { error: "no_energy" }`,
`500 { error: "server_not_configured" }` (не заданы `BOT_TOKEN`/`DB`), `404 { error: "not_found" }`.

Из тела `POST /api/scratch` берётся ТОЛЬКО `initData`; любые другие поля (`balance`, `prize`, `energy`…)
игнорируются — все расчёты идут на сервере.

Игровая логика на сервере:
- энергия: максимум 5, +1 каждые 5 минут (300 сек), на максимуме таймер не копится;
- призы: 0 (35%), 10 (30%), 50 (20%), 200 (10%), 1000 (4%), 5000 (1%);
- pity: 8 карт подряд с призом < 200 → следующая гарантированно ≥ 200 и счётчик сбрасывается;
- баланс увеличивается в `/api/scratch` строго на выпавший приз; `card_active` и `current_prize` всегда сбрасываются в 0/NULL.

## Подключение фронтенда (`index.html`)

Фронтенд уже подключён к воркеру. Осталось только заменить плейсхолдер в константе:

```js
const API_BASE = 'https://scratch-tma-api.ВАШ_САБДОМЕН.workers.dev'; // → свой subdomain
```

Как это работает:
- если `window.Telegram?.WebApp?.initData` не пуст (запуск в Telegram) — режим сервера, иначе запасной локальный `mockScratchApi()`;
- при загрузке: `GET /api/state` с заголовком `X-Telegram-Init-Data: initData` → баланс, энергия (таймер от `last_regen`), pity-бар;
- `POST /api/scratch` с `{ initData }` → `{ prize, energy, pity_counter, balance }`; энергия обновляется сразу, а `balance` и `pity_counter` применяются только в момент открытия карты (стёрто ≥ 55% слоя), чтобы не спойлерить приз; отдельного `/api/claim` нет;
- `401` → toast «Ошибка авторизации», `400` с `error: "no_energy"` → toast «Недостаточно энергии».
