# Турнир на ставках

Сервис начисляет очки в турнирах по событиям `bet.settled` и `bet.rollback` из RabbitMQ и отдаёт лидерборд: топ-100 и позицию игрока из заголовка `X-Player-Id`.

Стек: NestJS 12, PostgreSQL 18, RabbitMQ 4.3, Drizzle ORM, TypeScript.

Демо в Telegram: [@testtapapp_bot](https://t.me/testtapapp_bot), кнопка «Играть» (Mini App: https://94-241-172-162.sslip.io/app/). Там игра «BTC вверх или вниз» на живом свечном графике с демо-балансом $1000, которая порождает настоящие ставки, свёрнутый блок «Проверка ядра» с откатом последней ставки и залпом событий и вкладка «Лидерборд» со своей позицией. Локально тот же экран открывается без Telegram: http://localhost:3000/app/?dev=имя.

## Запуск

```bash
docker compose up --build
```

Поднимутся Postgres, RabbitMQ (панель: http://localhost:15672, guest/guest) и сервис на http://localhost:3000. Миграции применяются при старте. Демо-игра сама создаёт турнир на неделю; боты игры — обычные игроки и получают очки во всех идущих турнирах. Роль игры требует демо-режима: `TELEGRAM_BOT_TOKEN` для Mini App или `DEMO_DEV_AUTH=true` при `NODE_ENV=development` для входа без Telegram. Compose запускает локальный профиль с входом без Telegram, без этих настроек сервис с ролью игры не стартует. Все переменные окружения с пояснениями — в [.env.example](.env.example); если рядом лежит `.env`, compose берёт значения из него.

Проверить всё сквозным сценарием на запущенном стеке:

```bash
npm ci
npm run produce -- scenario --api http://localhost:3000 --admin-key local-admin-key-change-me
```

Ключ администратора по умолчанию — `local-admin-key-change-me`; если в `.env` задан `ADMIN_API_KEY`, нужен он.

Сценарий создаёт турнир и публикует неудобные случаи: дубли, конфликт, откат до и после расчёта, неизвестную валюту, битый JSON. Потом сверяет лидерборд и DLQ с заранее посчитанной таблицей.

## Правила начисления

- Очки = чистый выигрыш в USD, округлённый вниз: `floor((winAmount − stake) × курс)`. Выплата не больше ставки — 0 очков.
- Курсы валют — в `RATES_TO_USD`. Курс фиксируется в момент начисления.
- Ставка идёт во все турниры, в чьё окно `[startsAt, endsAt)` попадает её `settledAt`.
- `bet.rollback` окончательный и работает в любом порядке с `bet.settled`.
- При равных очках выше тот, кто набрал их раньше.

Почему именно так и какие были альтернативы — в [DECISIONS.md](DECISIONS.md).

## API

```bash
# создать турнир (нужен ключ администратора)
curl -X POST localhost:3000/tournaments -H 'content-type: application/json' -H 'x-admin-key: <ADMIN_API_KEY>' \
  -d '{"name":"Декабрь","startsAt":"2026-12-10T00:00:00Z","endsAt":"2027-01-01T00:00:00Z"}'

# продлить идущий турнир
curl -X PATCH localhost:3000/tournaments/<id> -H 'content-type: application/json' -H 'x-admin-key: <ADMIN_API_KEY>' \
  -d '{"endsAt":"2027-01-08T00:00:00Z"}'

# список и лидерборд
curl localhost:3000/tournaments
curl localhost:3000/tournaments/<id>/leaderboard -H 'X-Player-Id: alice'
```

Ответ лидерборда:

```json
{
  "tournamentId": "…",
  "top": [{ "rank": 1, "playerId": "ann", "points": "50" }, { "rank": 2, "playerId": "bob", "points": "50" }],
  "me": { "playerId": "alice", "points": "12", "rank": 109 }
}
```

Без заголовка `me` равен `null`. У игрока без очков `rank: null`.

## События

Exchange `bets` (topic), ключи `bet.settled` и `bet.rollback`, очередь `tournament.bets` (quorum), DLQ `tournament.bets.dlq`.

```json
{ "betId": "b-1", "playerId": "alice", "currency": "EUR", "stake": "100", "winAmount": "150.5", "settledAt": "2026-12-09T12:00:00Z" }
{ "betId": "b-1" }
```

Суммы — десятичные строки или JSON-числа (не больше 12 цифр до точки и 8 после). Событие с ошибкой данных лежит в DLQ с заголовком `x-reject-reason`. Событие, которое не удалось обработать за 10 доставок, брокер переносит в DLQ сам, причина — в заголовке `x-death`.

## Тесты

```bash
npm run test:unit   # формула очков, валидация событий, подпись Telegram, выплаты игры
npm run test:e2e    # Postgres и RabbitMQ в Testcontainers, нужен Docker
```

E2E покрывают начисление по окнам, идемпотентность, конфликт, откат в обоих порядках, параллельную обработку с дублями и откатами, ранг и ничьи, путь через брокер до HTTP, DLQ с причинами и правила API турниров.

## Выкат

Продакшен — тот же compose с файлом `deploy/compose.prod.yml` поверх: Caddy выпускает сертификат и проксирует HTTPS, Postgres, RabbitMQ и сервис наружу не открыты, вход без Telegram выключен. Секреты лежат в `deploy/.env.prod` на сервере (в git не попадает):

```bash
# deploy/.env.prod: DOMAIN, POSTGRES_PASSWORD, RABBITMQ_PASSWORD, ADMIN_API_KEY, TELEGRAM_BOT_TOKEN
# пароли — только hex (openssl rand -hex 24): они подставляются в URL подключения
deploy/compose.sh up -d --build --wait
```

Все команды на сервере идут через `deploy/compose.sh` (`logs app`, `ps`, `down`): обычный `docker compose` поднимет локальный профиль. Пароли Postgres и RabbitMQ применяются при первом создании томов, смена пароля потом — через `ALTER USER` и `rabbitmqctl change_password`.

API ограничивает частоту запросов с одного IP (подробно в DECISIONS §17). Mini App открывается по адресу `https://<домен>/app/`, его же надо указать кнопкой меню бота в BotFather.

## Производительность

Замеры пропускной способности и скорости лидерборда на 10 тыс., 100 тыс. и 1 млн игроков — в [docs/benchmarks.md](docs/benchmarks.md).

## Устройство

Один процесс с ролями (по умолчанию `ROLES=api,consumer`, демо-игра включается ролью `game`): HTTP, обработка событий и демо-игра масштабируются отдельно. Как работать с кодом и какие инварианты нельзя ломать — в [AGENTS.md](AGENTS.md).
