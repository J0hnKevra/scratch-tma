# Бэкенд «Скрэтч-карты» — Cloudflare Worker + D1

## Состав

- `worker/wrangler.toml` — конфиг воркера и привязка D1 (`binding = "DB"`)
- `worker/schema.sql` — таблицы `players` (+ индекс под лидерборд) и `processed_payments` (идемпотентность платежей)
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
| GET | `/api/state` | `{ balance, energy, pity_counter, last_regen, card_active, current_prize, last_gold_prize, streak_days, bonus_applied, is_admin }` — `is_admin: true` только если `user.id === env.ADMIN_USER_ID` (по нему фронтенд показывает кнопку «📊») |
| GET | `/api/leaderboard` | `{ leaderboard: [{ user_id, first_name, balance }] }` — топ-50 по `balance DESC` |
| POST | `/api/invoice` | `{ ok: true, invoice_link }` — ссылка на оплату Telegram Stars; тело `{ initData, item }`, `item` ∈ `gold_card` \| `energy_pack` |
| POST | `/api/webhook` | `200 { ok: true, credited, ... }` — вебхук Telegram (без `initData`, проверяется `X-Telegram-Bot-Api-Secret-Token`) |
| POST | `/api/referral` | `{ ok: true }` — активация приглашения; тело `{ initData, referrer_id }`; рефереру +1 энергия (до 5); ошибки: `400 invalid_referrer`, `404 referrer_not_found`, `400 already_referred` |
| GET | `/api/stats` | `{ dau, total_users, total_scratches, total_purchases, total_referrals, total_stars }` — метрики (`total_stars` = 3×`energy_pack` + 5×`gold_card` из `processed_payments`); только для `env.ADMIN_USER_ID`, иначе `403 { error: "forbidden" }` |

Ошибки: `401 { error: "invalid_init_data" }`, `400 { error: "no_energy" }`, `400 { error: "invalid_item" }`,
`403 { error: "forbidden" }` (неверный секрет вебхука), `502 { ok: false, error: "telegram_error", description }`,
`500 { error: "server_not_configured" }` (не заданы `BOT_TOKEN`/`DB`), `404 { error: "not_found" }`.

Из тела `POST /api/scratch` берётся ТОЛЬКО `initData`; любые другие поля (`balance`, `prize`, `energy`…)
игнорируются — все расчёты идут на сервере.

Игровая логика на сервере:
- энергия: максимум 5, +1 каждые 5 минут (300 сек), на максимуме таймер не копится;
- призы: 0 (35%), 10 (30%), 50 (20%), 200 (10%), 1000 (4%), 5000 (1%);
- pity: 8 карт подряд с призом < 200 → следующая гарантированно ≥ 200 и счётчик сбрасывается;
- баланс увеличивается в `/api/scratch` строго на выпавший приз; `card_active` и `current_prize` всегда сбрасываются в 0/NULL.

## Платежи Telegram Stars (XTR)

Товары заданы в `INVOICE_ITEMS` в начале `worker/src/index.js`:

| `item` | Название | Цена (XTR) | Что даёт |
|---|---|---|---|
| `gold_card` | Золотая скретч-карта | 5 | приз 200 / 1000 / 5000 (как при сработавшем pity) сразу на баланс; обычный `pity_counter` и энергия не меняются, приз пишется в `players.last_gold_prize` |
| `energy_pack` | Полный запас энергии (+5) | 3 | `energy = 5`, `last_regen = now` |

Поток оплаты:
1. Фронтенд вызывает `POST /api/invoice` с `{ initData, item }` → `{ ok: true, invoice_link }`.
   Воркер сам формирует `createInvoiceLink` (`currency: "XTR"`, `provider_token: ""`,
   `payload: JSON.stringify({ user_id, item })`, `prices: [{ label, amount }]`); любые другие поля тела игнорируются.
2. Telegram присылает на `POST /api/webhook` `pre_checkout_query` → воркер отвечает
   `answerPreCheckoutQuery { pre_checkout_query_id, ok: true }`.
3. После оплаты Telegram присылает `message.successful_payment` → воркер начисляет товар и отвечает `200 OK`.
   Начисление идемпотентно: `telegram_payment_charge_id` пишется в `processed_payments` (`PRIMARY KEY`),
   повтор вебхука с тем же charge_id возвращает `200 { ok: true, credited: false, duplicate: true }` и ничего не начисляет.
   Если запись в `players` не удалась — отметка в `processed_payments` снимается, чтобы повтор вебхука мог доначислить.
   После успешного начисления (и только не для дубликата) воркер шлёт админу (`env.ADMIN_USER_ID`) личное
   уведомление через `sendMessage` (простой текст без `parse_mode`: товар, сумма в ⭐, имя/ID покупателя, для
   `gold_card` — выпавший приз). Ошибка `sendMessage` (403, сеть) глотается и не влияет на ответ вебхуку `200 OK`.

### Миграция существующей БД

Схема в `worker/schema.sql` уже содержит `players.last_gold_prize`, `processed_payments`,
а также колонки стрик-бонуса `players.streak_days`, `players.last_visit_date`, `players.last_bonus_date`.
Для базы, созданной до появления платежей и стрика, выполни один раз:

```powershell
cd worker
wrangler d1 execute scratch-tma --remote --command "ALTER TABLE players ADD COLUMN last_gold_prize INTEGER"
wrangler d1 execute scratch-tma --remote --command "CREATE TABLE IF NOT EXISTS processed_payments (charge_id TEXT PRIMARY KEY, user_id INTEGER, item TEXT, created_at INTEGER)"
wrangler d1 execute scratch-tma --remote --command "ALTER TABLE players ADD COLUMN streak_days INTEGER NOT NULL DEFAULT 0"
wrangler d1 execute scratch-tma --remote --command "ALTER TABLE players ADD COLUMN last_visit_date TEXT"
wrangler d1 execute scratch-tma --remote --command "ALTER TABLE players ADD COLUMN last_bonus_date TEXT"
wrangler d1 execute scratch-tma --remote --command "CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, event TEXT NOT NULL, created_at INTEGER NOT NULL)"
wrangler d1 execute scratch-tma --remote --command "CREATE INDEX IF NOT EXISTS idx_events_event_created ON events(event, created_at)"
wrangler d1 execute scratch-tma --remote --command "CREATE TABLE IF NOT EXISTS referrals (user_id INTEGER PRIMARY KEY, referrer_id INTEGER NOT NULL, created_at INTEGER NOT NULL)"
```

Миграцию стрика нужно выполнить **до** деплоя воркера с новой логикой: `GET /api/state` обновляет эти колонки.
Таблицы `events` и `referrals` (аналитика и рефералы) тоже нужно создать **до** деплоя: события пишутся
в `GET /api/state` (`open`), `POST /api/scratch` (`scratch`), `processSuccessfulPayment` (`purchase:<item>`),
`POST /api/referral` (`referral`); запись события обёрнута в try/catch и не ломает основной запрос.

### Метрики и рефералы

- `GET /api/stats` — для админа (`wrangler secret put ADMIN_USER_ID` или `[vars]` в `wrangler.toml`):
  `dau` (уникальные `user_id` из `events` за 24 ч), `total_users`, `total_scratches`, `total_purchases`,
  `total_referrals`, `total_stars`. В приложении скрытая кнопка «📊» в топбаре появляется только когда
  `GET /api/state` вернул `is_admin: true`, и открывает шторку с 6 карточками метрик и кнопкой «Обновить».
- `POST /api/referral` — приглашённый открывает `https://t.me/<bot>/<app>?startapp=ref_<id>`;
  фронтенд после успешной загрузки состояния отправляет `referrer_id` один раз (флаг `localStorage 'scratch_referred'`).
  Пригласивший получает +1 энергию (максимум 5), повторная активация → `400 { error: "already_referred" }`,
  самореферал → `400 { error: "invalid_referrer" }`.

### Секрет вебхука и регистрация вебхука

```powershell
cd worker
# Сгенерировать случайную hex-строку (48 символов). Windows PowerShell 5.1:
$b = New-Object byte[] 24; [void](New-Object Security.Cryptography.RNGCryptoServiceProvider).GetBytes($b); [System.BitConverter]::ToString($b).Replace('-','').ToLower()
# Альтернатива через Node (если установлен): node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
# Короткая форма GetBytes(24) работает только в PowerShell 7+ (.NET Core), в 5.1 её нет.
# Поставить секрет: в приглашении вставить выведенную hex-строку (48 символов)
wrangler secret put WEBHOOK_SECRET
wrangler deploy
```

Важно: `secret_token` Telegram допускает только `A-Z a-z 0-9 _ -` (1–256 символов).
Секрет в воркере и в `setWebhook` должен совпадать символ в символ — один и тот же hex-хэш без пробелов.
Проверка: `POST /api/webhook` с заголовком `X-Telegram-Bot-Api-Secret-Token: <секрет>` и телом `{}`
должен вернуть `200 {"ok":true}`, с неверным заголовком — `403 {"error":"forbidden"}`.

Затем зарегистрировать вебхук в Telegram (в браузере), передав тот же секрет:

```
https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://scratch-tma-api.kevraivan03.workers.dev/api/webhook&secret_token=<WEBHOOK_SECRET>&allowed_updates=["pre_checkout_query","message"]
```

Если `WEBHOOK_SECRET` задан, при несовпадении заголовка `X-Telegram-Bot-Api-Secret-Token` возвращается `403 { error: "forbidden" }`.
Если не задан — вебхук принимает запросы без проверки (удобно для отладки, но небезопасно: любой может прислать
фейковый `successful_payment`, поэтому на продакшене секрет обязателен).

Ротация секрета (если старый где-то засветился):
1. Сгенерировать новую строку командой выше.
2. `wrangler secret put WEBHOOK_SECRET` (вставить новую строку) → `wrangler deploy`.
3. Заново открыть ссылку `setWebhook` с новым `secret_token=` (старый секрет сразу перестаёт действовать).
4. Проверить `getWebhookInfo` (`url`, `pending_update_count: 0`, без `last_error_message`).

## Подключение фронтенда (`index.html`)

Фронтенд уже подключён к воркеру:

```js
const API_BASE = 'https://scratch-tma-api.kevraivan03.workers.dev';
```

Как это работает:
- если `window.Telegram?.WebApp?.initData` не пуст (запуск в Telegram) — режим сервера, иначе запасной локальный `mockScratchApi()`;
- при загрузке: `GET /api/state` с заголовком `X-Telegram-Init-Data: initData` → баланс, энергия (таймер от `last_regen`), pity-бар;
- `POST /api/scratch` с `{ initData }` → `{ prize, energy, pity_counter, balance }`; энергия обновляется сразу, а `balance` и `pity_counter` применяются только в момент открытия карты (стёрто ≥ 55% слоя), чтобы не спойлерить приз; отдельного `/api/claim` нет;
- `401` → toast «Ошибка авторизации», `400` с `error: "no_energy"` → toast «Недостаточно энергии».
