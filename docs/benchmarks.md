# Замеры

Два замера: как быстро сервис обрабатывает поток событий и как быстро отвечает лидерборд на турнире с миллионом игроков. Таблицы ниже заполняют сами скрипты, текст вокруг написан вручную.

## Вывод

- Топ-100 отвечает быстрее 1 мс при любом размере турнира: это чтение 100 строк по индексу.
- Место игрока считается подсчётом по тому же индексу, поэтому время растёт с номером места. Для последнего игрока p50 равен 0,7 мс на 10 тысячах, 4,5 мс на 100 тысячах и 41 мс на миллионе игроков. Для турниров до сотен тысяч игроков Postgres хватает; если на миллионе 40 мс много, следующий шаг описан в DECISIONS.md, раздел 8 (Redis ZSET).
- Потребитель обрабатывает 1100–1600 событий/с (четыре прогона по 100 тысяч событий). Продюсер публикует в 20–40 раз быстрее (33–42 тысячи событий/с), поэтому при полной скорости задержка до записи равна времени ожидания в очереди и считается десятками секунд.
- При 1000 событий/с очередь не копится: p50 38 мс, p95 75 мс, итоговые очки игроков совпали с эталоном.
- Во всех прогонах очки каждого игрока совпали с независимым расчётом продюсера. В прогоне на 100 тысяч событий Postgres занимал около 1,4–1,5 ядра из 7, процесс приложения около 0,4 ядра, RabbitMQ около 0,2–0,3; причину потолка скорости я не искал.

Замеры сняты на ноутбуке, где параллельно шли другие задачи (load average 8–13), поэтому это порядок величин, а не гарантия. Разброс между прогонами виден по четырём результатам потребителя выше.

## Как запустить

Нужны Postgres и RabbitMQ (`docker compose up -d postgres rabbitmq`) и запущенное приложение с ролями `api,consumer` и курсами `RATES_TO_USD='{"USD":1,"EUR":1.08}'` (подойдёт и `docker compose up`).

```bash
# проверка корректности: фиксированный набор событий, код выхода 0 или 1
npm run produce -- scenario --api http://localhost:3000 --admin-key $ADMIN_API_KEY

# турнир и нагрузка
npm run produce -- tournament --api http://localhost:3000 --admin-key $ADMIN_API_KEY
npm run produce -- load --api http://localhost:3000 --tournament <id> --count 100000 --players 10000 \
  --database-url postgres://tournament:tournament@localhost:5432/tournament --report docs/benchmarks.md
# то же с ограничением скорости: --rate 1000

# лидерборд на 10 тысяч, 100 тысяч и 1 миллион игроков (создаёт и удаляет отдельную базу)
DATABASE_URL=postgres://tournament:tournament@localhost:5432/tournament npm run bench:leaderboard -- --report docs/benchmarks.md
```

Что измеряет `load`: скорость публикации с подтверждениями брокера (пачками), сквозную скорость до итогового состояния в базе, задержку от публикации до строки в `bets` по выборке (около 2000 ставок) и совпадение очков каждого игрока с расчётом на целочисленной арифметике. Задержка берётся из `bets.created_at` (начало транзакции записи) за вычетом разницы часов базы и ноутбука. В потоке есть дубли и откаты, в том числе откат раньше расчёта. Конфликтные дубли и мусорные сообщения проверяет `scenario`: у них результат зависит от порядка доставки.

<!-- section:load:start -->
## Нагрузка: продюсер публикует без ограничения скорости

Запуск 2026-12-09. Железо: Apple M4 Pro, 14 ядер, 24 ГиБ, Node v24.12.0. Postgres и RabbitMQ в Docker на той же машине, один процесс приложения с ролями `api,consumer`.

| Параметр | Значение |
|---|---|
| Событий | 100000 (90993 разных betId, 4500 откатов) |
| Игроков | 10000 |
| Доля дублей / откатов | 0.05 / 0.05 |
| Валюты | USD, EUR |
| Seed | 1 |
| Пачка публикации (подтверждения ждём после каждой пачки) | 1000 |

| Результат | Значение |
|---|---|
| Скорость публикации | 41824 событий/с |
| Сквозная скорость (от первой публикации до итогового состояния) | 1110 событий/с, 90.1 с |
| Задержка от публикации до строки в bets, p50 / p95 / p99 | 43785 / 83284 / 86600 мс (1820 замеров) |
| Очки игроков против эталона | совпали; игроков с очками 9779, сумма 20209810 (ожидали 20209810) |
<!-- section:load:end -->

<!-- section:load-paced:start -->
## Нагрузка: продюсер держит 1000 событий/с

Запуск 2026-12-09. Железо: Apple M4 Pro, 14 ядер, 24 ГиБ, Node v24.12.0. Postgres и RabbitMQ в Docker на той же машине, один процесс приложения с ролями `api,consumer`.

| Параметр | Значение |
|---|---|
| Событий | 30000 (27293 разных betId, 1340 откатов) |
| Игроков | 10000 |
| Доля дублей / откатов | 0.05 / 0.05 |
| Валюты | USD, EUR |
| Seed | 1 |
| Пачка публикации (подтверждения ждём после каждой пачки) | 100, не быстрее 1000 событий/с |

| Результат | Значение |
|---|---|
| Скорость публикации | 1000 событий/с |
| Сквозная скорость (от первой публикации до итогового состояния) | 998 событий/с, 30.0 с |
| Задержка от публикации до строки в bets, p50 / p95 / p99 | 37.9 / 75.3 / 85.2 мс (1820 замеров) |
| Очки игроков против эталона | совпали; игроков с очками 6854, сумма 6113930 (ожидали 6113930) |
<!-- section:load-paced:end -->

<!-- section:leaderboard:start -->
## Запросы лидерборда (`npm run bench:leaderboard`)

Запуск 2026-12-09. Железо: Apple M4 Pro, 14 ядер, 24 ГиБ, Node v24.12.0. Postgres 18.7 в Docker (7 CPUs, 4 GiB), настройки по умолчанию (shared_buffers 128 МБ), доступ через localhost. Скрипт создаёт отдельную базу `bench_leaderboard` по настоящим миграциям и удаляет её в конце.

Данные: один турнир, `points = 1 + floor(2000 * random()^4)`, `reached_at` равномерно в пределах часа. Большинство игроков делят несколько низких результатов, то есть ничьих очень много. Каждый запрос выполняется 200 раз подряд на одном соединении после 20 прогревочных; время в миллисекундах, считается на клиенте вместе с обращением к базе. SQL скопирован из `LeaderboardService`.

| Игроков | Разных результатов | Самая большая ничья | Таблица / индекс |
|---|---|---|---|
| 10 000 | 1 741 | 1 464 | 752 kB / 848 kB |
| 100 000 | 2 000 | 14 878 | 7480 kB / 8568 kB |
| 1 000 000 | 2 000 | 149 480 | 73 MB / 85 MB |

| Игроков | Запрос | p50, мс | p95, мс | p99, мс |
|---|---|---|---|---|
| 10 000 | топ-100 | 0.31 | 0.45 | 0.53 |
| 10 000 | место: первый (1-е) | 0.32 | 0.44 | 0.60 |
| 10 000 | место: средний (5 001-е) | 0.53 | 0.76 | 1.00 |
| 10 000 | место: последний (10 000-е) | 0.72 | 0.89 | 1.50 |
| 10 000 | весь запрос для последнего игрока (транзакция: проверка турнира, топ-100, место) | 1.80 | 2.21 | 3.91 |
| 100 000 | топ-100 | 0.40 | 0.64 | 1.21 |
| 100 000 | место: первый (1-е) | 0.36 | 0.61 | 1.45 |
| 100 000 | место: средний (50 001-е) | 2.11 | 2.50 | 3.03 |
| 100 000 | место: последний (100 000-е) | 4.52 | 4.99 | 5.35 |
| 100 000 | весь запрос для последнего игрока (транзакция: проверка турнира, топ-100, место) | 6.10 | 7.31 | 7.90 |
| 1 000 000 | топ-100 | 0.39 | 0.56 | 1.02 |
| 1 000 000 | место: первый (1-е) | 0.33 | 0.43 | 0.52 |
| 1 000 000 | место: средний (500 001-е) | 19.8 | 21.8 | 24.5 |
| 1 000 000 | место: последний (1 000 000-е) | 40.9 | 44.1 | 48.0 |
| 1 000 000 | весь запрос для последнего игрока (транзакция: проверка турнира, топ-100, место) | 42.3 | 44.7 | 49.1 |

Запрос места сверен с `ORDER BY ... OFFSET`: во всех строках выше он вернул ровно то место, которое ожидалось.

<details><summary>EXPLAIN (ANALYZE, BUFFERS), место последнего игрока, 10 000 игроков</summary>

```
Index Scan using tournament_scores_tournament_id_player_id_pk on tournament_scores m  (cost=0.29..231.94 rows=1 width=16) (actual time=0.709..0.710 rows=1.00 loops=1)
  Index Cond: ((tournament_id = '18e2278b-8e7d-4256-bb38-485832a59165'::uuid) AND (player_id = 'player-5831'::text))
  Index Searches: 1
  Buffers: shared hit=111
  SubPlan 1
    ->  Aggregate  (cost=219.28..219.29 rows=1 width=8) (actual time=0.593..0.593 rows=1.00 loops=1)
          Buffers: shared hit=88
          ->  Index Only Scan using tournament_scores_rank_idx on tournament_scores s  (cost=0.29..210.95 rows=3333 width=0) (actual time=0.008..0.375 rows=8536.00 loops=1)
                Index Cond: ((tournament_id = m.tournament_id) AND (points > m.points))
                Heap Fetches: 0
                Index Searches: 1
                Buffers: shared hit=88
  SubPlan 2
    ->  Aggregate  (cost=4.33..4.34 rows=1 width=8) (actual time=0.111..0.111 rows=1.00 loops=1)
          Buffers: shared hit=20
          ->  Index Only Scan using tournament_scores_rank_idx on tournament_scores s_1  (cost=0.29..4.33 rows=2 width=0) (actual time=0.007..0.075 rows=1463.00 loops=1)
                Index Cond: ((tournament_id = m.tournament_id) AND (points = m.points) AND (ROW(reached_at, player_id) < ROW(m.reached_at, m.player_id)))
                Heap Fetches: 0
                Index Searches: 1
                Buffers: shared hit=20
Planning Time: 0.034 ms
Execution Time: 0.733 ms
```

</details>

<details><summary>EXPLAIN (ANALYZE, BUFFERS), место последнего игрока, 100 000 игроков</summary>

```
Index Scan using tournament_scores_tournament_id_player_id_pk on tournament_scores m  (cost=0.42..2191.72 rows=1 width=16) (actual time=7.245..7.246 rows=1.00 loops=1)
  Index Cond: ((tournament_id = '80b5cfd3-4749-44ed-9f3c-f2bf13f36aa6'::uuid) AND (player_id = 'player-58894'::text))
  Index Searches: 1
  Buffers: shared hit=1072
  SubPlan 1
    ->  Aggregate  (cost=2178.41..2178.42 rows=1 width=8) (actual time=6.045..6.045 rows=1.00 loops=1)
          Buffers: shared hit=916
          ->  Index Only Scan using tournament_scores_rank_idx on tournament_scores s  (cost=0.42..2095.08 rows=33333 width=0) (actual time=0.008..3.842 rows=85122.00 loops=1)
                Index Cond: ((tournament_id = m.tournament_id) AND (points > m.points))
                Heap Fetches: 0
                Index Searches: 1
                Buffers: shared hit=916
  SubPlan 2
    ->  Aggregate  (cost=4.84..4.85 rows=1 width=8) (actual time=1.191..1.191 rows=1.00 loops=1)
          Buffers: shared hit=152
          ->  Index Only Scan using tournament_scores_rank_idx on tournament_scores s_1  (cost=0.42..4.80 rows=17 width=0) (actual time=0.013..0.814 rows=14877.00 loops=1)
                Index Cond: ((tournament_id = m.tournament_id) AND (points = m.points) AND (ROW(reached_at, player_id) < ROW(m.reached_at, m.player_id)))
                Heap Fetches: 0
                Index Searches: 1
                Buffers: shared hit=152
Planning Time: 0.043 ms
Execution Time: 7.271 ms
```

</details>

<details><summary>EXPLAIN (ANALYZE, BUFFERS), место последнего игрока, 1 000 000 игроков</summary>

```
Index Scan using tournament_scores_tournament_id_player_id_pk on tournament_scores m  (cost=0.42..21949.49 rows=1 width=16) (actual time=74.892..74.893 rows=1.00 loops=1)
  Index Cond: ((tournament_id = 'eb66a48c-4daf-4717-85da-b95361c18dad'::uuid) AND (player_id = 'player-715744'::text))
  Index Searches: 1
  Buffers: shared hit=10744
  SubPlan 1
    ->  Aggregate  (cost=21928.42..21928.43 rows=1 width=8) (actual time=63.205..63.205 rows=1.00 loops=1)
          Buffers: shared hit=9146
          ->  Index Only Scan using tournament_scores_rank_idx on tournament_scores s  (cost=0.42..21095.09 rows=333333 width=0) (actual time=0.019..41.283 rows=850520.00 loops=1)
                Index Cond: ((tournament_id = m.tournament_id) AND (points > m.points))
                Heap Fetches: 0
                Index Searches: 1
                Buffers: shared hit=9146
  SubPlan 2
    ->  Aggregate  (cost=12.60..12.61 rows=1 width=8) (actual time=11.671..11.671 rows=1.00 loops=1)
          Buffers: shared hit=1594
          ->  Index Only Scan using tournament_scores_rank_idx on tournament_scores s_1  (cost=0.42..12.18 rows=167 width=0) (actual time=0.027..7.880 rows=149479.00 loops=1)
                Index Cond: ((tournament_id = m.tournament_id) AND (points = m.points) AND (ROW(reached_at, player_id) < ROW(m.reached_at, m.player_id)))
                Heap Fetches: 0
                Index Searches: 1
                Buffers: shared hit=1594
Planning Time: 0.058 ms
Execution Time: 74.925 ms
```

</details>
<!-- section:leaderboard:end -->
