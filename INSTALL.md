# CDRisk — установка и эксплуатация

Веб-статистика Asterisk CDR/CEL: дашборд, список звонков с карточкой вызова,
отчёты по операторам и очередям, прослушивание и удаление записей с
разграничением прав.

Поддерживаемые системы:

| Система | Node.js | Веб-сервер | Примечание |
|---|---|---|---|
| FreePBX 13–17 (SNG7 / CentOS 7) | 16.x | Apache (httpd) | glibc 2.17 — новее Node туда не встаёт |
| CentOS / RHEL / Rocky / AlmaLinux 8–9 | 22.x | Apache или nginx | |
| Debian 10–12 | 22.x | nginx или Apache | |
| Ubuntu 18.04 | 16.x | nginx или Apache | glibc 2.27 |
| Ubuntu 20.04–24.04 | 22.x | nginx или Apache | |

Ветка Node.js выбирается по glibc: `>= 2.28` — 22.x (LTS), иначе 16.x.
Задать вручную — `--node-version N`.

Требуется: MariaDB/MySQL с базой CDR Asterisk (обычно `asteriskcdrdb`),
systemd, 200 МБ на диске. Оперативной памяти — около 80 МБ на процесс.

---

## 1. Быстрая установка

```bash
# на самой АТС (FreePBX / Asterisk)
tar -xzf cdrisk-1.0.0.tar.gz
cd cdrisk-1.0.0
sudo ./install.sh
```

Скрипт сам:

1. определяет дистрибутив и ставит Node.js нужной ветки (22.x, а на системах
   с glibc < 2.28 — 16.x); если Node уже стоит, но ветка снята с поддержки,
   печатает предупреждение, ничего не переустанавливая;
2. берёт доступ к MariaDB из конфигов АТС — `/etc/freepbx.conf`,
   `/etc/amportal.conf` (старые сборки), настройка `CDRDBNAME` в
   `freepbx_settings`, а если CDR пишется мимо FreePBX —
   `/etc/asterisk/cdr_mysql.conf` или DSN из `/etc/odbc.ini`;
3. создаёт отдельного пользователя БД с минимальными правами (чтение `cdr`,
   `cel`, `queuelog` + полные права только на свои таблицы);
4. копирует приложение в `/opt/cdrisk`, пишет `config.json` (права `640`);
5. ставит `cdrisk.service` и таймер пересчёта сводки каждые 5 минут;
6. настраивает обратный прокси в Apache или nginx (что работает на машине),
   включая SELinux-флаг `httpd_can_network_connect` на CentOS;
7. строит сводку по имеющимся звонкам и запускает сервис;
8. печатает логин и пароль первого администратора.

После установки — `https://<адрес-АТС>/cdrisk/`.

Обновление уже установленной копии — конфиг, база и учётные записи остаются
на месте, обновляются только файлы приложения, unit-ы и схема сводки:

```bash
sudo ./install.sh --upgrade                      # в /opt/cdrisk
sudo ./install.sh --prefix /opt/cdrisk2 --name cdrisk2 --upgrade
```

Проверить готовность машины (доступ к БД, таблицы, Node.js, порт, веб-сервер)
и посмотреть, что будет сделано, ничего при этом не меняя:

```bash
sudo ./install.sh --check      # отчёт о готовности
sudo ./install.sh --dry-run    # список команд установки
```

Если порт 3010 занят (например, уже стоит другая копия), установщик молча
возьмёт следующий свободный — задать жёстко можно флагом `--port`.

---

## 2. Параметры установки

```
--prefix DIR         каталог установки (по умолчанию /opt/cdrisk)
--name NAME          имя systemd-сервиса (cdrisk) — можно поставить несколько копий
--port N             порт приложения (3010)
--bind ADDR          адрес прослушивания (127.0.0.1); 0.0.0.0 — работа без прокси
--path /cdrisk       префикс URL за прокси; "/" — если отдаёте на отдельном домене
--server-name HOST   имя сайта для конфигурации веб-сервера
--webserver TYPE     auto | nginx | apache | none

--db-name NAME       база CDR (по умолчанию из FreePBX, иначе asteriskcdrdb)
--db-host / --db-port / --db-user / --db-pass
--db-root-user / --db-root-pass    доступ для создания пользователя БД

--user USER          от кого запускать (по умолчанию asterisk, иначе root)
--recordings DIR     каталог записей (по умолчанию /var/spool/asterisk/monitor)
--timezone TZ        часовой пояс АТС (по умолчанию системный)

--skip-etl           не строить сводку при установке
--skip-deps          не ставить пакеты (Node.js уже стоит)
--upgrade            обновить установленную копию (файлы, unit-ы, миграции)
--check              проверить готовность системы и выйти
--dry-run            только показать действия
-y, --yes            без вопросов
```

Примеры:

```bash
# FreePBX, отдать на отдельном поддомене через nginx
sudo ./install.sh --path / --server-name stats.example.com --webserver nginx

# статистика на отдельном сервере, база CDR — на АТС
sudo ./install.sh --db-host 10.0.0.5 --db-root-user root --db-root-pass secret \
                  --recordings /mnt/pbx-recordings

# вторая копия рядом с первой (например, для другой АТС)
sudo ./install.sh --name cdrisk2 --prefix /opt/cdrisk2 --port 3011 \
                  --path /cdrisk2 --db-name asteriskcdrdb2
```

---

## 3. Установка на машине без интернета

На машине с интернетом (или на этом сервере):

```bash
./bin/package.sh          # cdrisk-1.0.0.tar.gz вместе с node_modules
```

Архив содержит `vendor/node_modules.tar.gz`, поэтому `npm` на АТС не нужен —
нужен только Node.js. Если Node.js в системе нет и интернета тоже, поставьте его
заранее из пакета дистрибутива (`dnf install nodejs`, `apt install nodejs`) или
скачайте официальный tarball с nodejs.org и распакуйте в `/usr/local`.

---

## 4. Ручная установка (что делает скрипт)

<details>
<summary>Пошагово, если ставите руками</summary>

```bash
# 1. Node.js (пример для CentOS 7 / FreePBX)
curl -fsSL https://rpm.nodesource.com/setup_16.x | sudo bash -
sudo yum install -y nodejs

# Debian/Ubuntu
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo bash -
sudo apt install -y nodejs

# 2. файлы
sudo mkdir -p /opt/cdrisk && sudo cp -r . /opt/cdrisk && cd /opt/cdrisk
sudo npm install --omit=dev        # или распакуйте vendor/node_modules.tar.gz

# 3. пользователь БД
mysql -u root <<'SQL'
CREATE USER 'cdrisk'@'localhost' IDENTIFIED BY 'СЛОЖНЫЙ_ПАРОЛЬ';
GRANT SELECT ON asteriskcdrdb.* TO 'cdrisk'@'localhost';
GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,DROP,INDEX,ALTER
  ON asteriskcdrdb.cdr_calls TO 'cdrisk'@'localhost';
GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,DROP,INDEX,ALTER
  ON asteriskcdrdb.cdr_calls_state TO 'cdrisk'@'localhost';
GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,DROP,INDEX,ALTER
  ON asteriskcdrdb.cdr_conferences TO 'cdrisk'@'localhost';
GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,DROP,INDEX,ALTER
  ON asteriskcdrdb.cdr_conf_members TO 'cdrisk'@'localhost';
GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,DROP,INDEX,ALTER
  ON asteriskcdrdb.cdrisk_users TO 'cdrisk'@'localhost';
GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,DROP,INDEX,ALTER
  ON asteriskcdrdb.cdrisk_sessions TO 'cdrisk'@'localhost';
GRANT SELECT,INSERT,UPDATE,DELETE,CREATE,DROP,INDEX,ALTER
  ON asteriskcdrdb.cdrisk_audit TO 'cdrisk'@'localhost';
GRANT INDEX,ALTER,UPDATE,DELETE ON asteriskcdrdb.cdr TO 'cdrisk'@'localhost';
GRANT INDEX,ALTER,DELETE ON asteriskcdrdb.cel TO 'cdrisk'@'localhost';
GRANT SELECT,INSERT,UPDATE,DELETE ON asteriskcdrdb.queuelog TO 'cdrisk'@'localhost';
FLUSH PRIVILEGES;
SQL

# 4. конфигурация
sudo cp config.example.json config.json && sudo chmod 640 config.json
sudo $EDITOR config.json          # db.password, recordings.root, data.pbxTimezone

# 5. сводка и запуск
sudo -u asterisk node bin/etl.js --full
sudo cp systemd/cdrisk.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now cdrisk
```

</details>

---

## 5. Веб-сервер

### FreePBX / CentOS (Apache)

`/etc/httpd/conf.d/cdrisk.conf`:

```apache
<IfModule mod_proxy.c>
    ProxyPreserveHost On
    ProxyPass        /cdrisk/ http://127.0.0.1:3010/cdrisk/
    ProxyPassReverse /cdrisk/ http://127.0.0.1:3010/cdrisk/
    RedirectMatch ^/cdrisk$ /cdrisk/
</IfModule>
```

```bash
sudo setsebool -P httpd_can_network_connect 1   # если включён SELinux
sudo apachectl configtest && sudo systemctl reload httpd
```

Ограничить доступ по IP (в дополнение к входу по паролю):

```apache
<Location /cdrisk/>
    Require ip 192.168.0.0/16 10.0.0.0/8
</Location>
```

### nginx

```nginx
location /cdrisk/ {
    proxy_pass http://127.0.0.1:3010;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 300s;
}
location = /cdrisk { return 301 /cdrisk/; }
```

HTTPS обязателен, если статистика доступна из интернета: пароли и записи
разговоров ходят по этому каналу. `certbot --nginx` / `certbot --apache`.

---

## 5a. Особенности реальных FreePBX (проверено на боевой АТС)

Установка проверялась на Sangoma Linux 7 / FreePBX 15 / Asterisk 16 с базой в
21,5 млн строк CDR. Что там встретилось и как это обрабатывается автоматически:

| Что на АТС | Как решается |
|---|---|
| **MariaDB 5.5** — нет оконных функций, `REGEXP_REPLACE`, `JSON_VALUE` | весь SQL написан в переносимом виде, работает и на 5.5, и на 10.x |
| **Нет таблицы `cel`** (CEL не включён) | хронология звонка строится по плечам CDR, ожидание — из `queue_log`; разделы не ломаются |
| **`queue_log` в базе** (12 млн строк) | точное время ожидания, отказы и RINGNOANSWER берутся оттуда |
| **В `cdr` нет колонки `id`** (стандартная схема FreePBX) | порядок плеч определяется по `sequence`, определяется автоматически |
| **Нет индекса по `linkedid`** | все запросы к сырой `cdr` дополнительно ограничены окном по `calldate` (индекс есть всегда) — карточка звонка открывается за 0,05 с вместо минут |
| **Очереди идут через `from-internal`, а не только `ext-queues`** | очередь определяется ещё и по `lastapp='Queue'` |
| **Двойная кодировка имён** (Asterisk пишет UTF-8 в latin1-соединение) | `bin/detect-charset.js` определяет это при установке и включает починку; иврит/кириллица читаются корректно |
| **Node.js 8 в системе, 16 только у root через nvm** | установщик находит подходящий интерпретатор и, если он недоступен сервисному пользователю, копирует среду в `/opt/cdrisk/runtime` — системные пакеты не трогаются |
| **MySQL root недоступен, у `freepbxuser` нет CREATE USER** | приложение настраивается на учётную запись FreePBX; отдельный пользователь БД создаётся, только если есть права (`--db-root-pass`) |

Что установка **не** делает на боевой АТС: не ставит пакеты (с `--skip-deps`),
не меняет схему `cdr`/`cel`, не создаёт индексы без явного `--create-indexes`,
не трогает конфигурацию FreePBX и Asterisk. Добавляются только каталог
`/opt/cdrisk`, юниты systemd, файл `/etc/httpd/conf.d/cdrisk.conf` и собственные
таблицы (`cdr_calls`, `cdr_calls_state`, `cdrisk_*`) — около 15 МБ на 15 тыс.
звонков.

Рекомендация для больших баз: сначала считать сводку за небольшой период
(`--etl-days 7`, по умолчанию 30), а историю догонять ночью:

```bash
/opt/cdrisk/runtime/bin/node /opt/cdrisk/bin/etl.js --since 2026-01-01
```

Индекс по `linkedid` ускоряет инкрементальный пересчёт, но на 13 ГБ таблице
`ALTER TABLE` блокирует запись CDR — делайте это только в окно простоя:

```bash
node bin/etl.js --create-indexes
```

---

## 6. После установки

```bash
systemctl status cdrisk            # сервис
journalctl -u cdrisk -f            # журнал
systemctl list-timers cdrisk-etl   # пересчёт сводки
```

Первый вход — логин `admin`, пароль из `/opt/cdrisk/.initial-admin-password`
(он же печатается установщиком). Смените его: меню пользователя → «Сменить
пароль», после чего удалите файл.

Пользователи и права — вкладка «Администрирование» либо консоль:

```bash
cd /opt/cdrisk
node bin/user.js list
node bin/user.js add supervisor1 --password 'secret123' --role supervisor \
     --scope 151,152,153 --queues 1003,1004 --play --no-download --restrict
node bin/user.js passwd admin --password 'newsecret'
```

Записи разговоров: «Администрирование» → «Настройки записей разговоров» —
поле CDR с именем файла, каталоги и шаблоны путей, кнопка «Проверить»
показывает, где именно приложение ищет файл для конкретного звонка.

Пропущенные звонки: страница «Пропущенные» показывает входящие без ответа и
сама убирает из списка те номера, по которым уже был разговор. Окно поиска
перезвона и точность сравнения номеров — в `config.json`:

```json
"etl": { "callbackHours": 72, "numberTailDigits": 9 }
```

После изменения нужен пересчёт затронутого периода:
`node bin/etl.js --days 30`.

Импорт текстовых `queue_log` (для точных метрик очередей):

```bash
node bin/import-queuelog.js /var/log/asterisk/queue_log*
```

---

## 7. Обновление

```bash
cd /opt/cdrisk && sudo systemctl stop cdrisk
sudo tar -xzf ~/cdrisk-1.1.0.tar.gz -C /tmp
sudo ./install.sh --prefix /opt/cdrisk --skip-etl -y   # из распакованного каталога
```

`config.json` не перезаписывается: новая версия кладётся рядом как
`config.json.new`. После обновления схема таблиц догоняется автоматически при
первом запуске и при `node bin/etl.js`.

---

## 8. Удаление

```bash
sudo ./uninstall.sh                 # сервис, файлы, таблицы cdrisk_* и cdr_calls
sudo ./uninstall.sh --keep-data     # оставить таблицы приложения
```

Сырые `cdr`, `cel`, `queuelog` не трогаются никогда.

---

## 9. Диагностика

| Симптом | Что смотреть |
|---|---|
| Сервис не стартует | `journalctl -u cdrisk -n 50`; чаще всего — доступ к БД в `config.json` |
| «Ошибка: auth required» / бесконечный вход | не проходят cookie — проверьте, что прокси отдаёт HTTPS и не режет `Cookie` |
| Пустая статистика | `node bin/etl.js --full`; проверьте, что в `cdr` есть строки за период |
| Нет записей разговоров | «Настройки записей» → «Проверить»: покажет все проверенные пути; проверьте права на каталог у пользователя сервиса |
| 503 в Apache на CentOS | `setsebool -P httpd_can_network_connect 1` |
| Время звонков смещено | `config.json` → `data.pbxTimezone` (если БД перенесена с АТС в другом поясе) |
| Медленно на больших объёмах | считайте сводку окнами (`--days`, `--since`), а не `--full`; при простое добавьте индекс `--create-indexes` |
| Кракозябры вместо имён | `node bin/detect-charset.js --write` и перезапуск сервиса |

Проверка интерфейса без браузера (после изменений в коде):

```bash
npm test        # node test/ui-smoke.js
```

---

## 10. Что где лежит

```
/opt/cdrisk/
  server.js            HTTP-сервис (Express)
  config.json          настройки: БД, порт, записи, часовой пояс   (chmod 640)
  lib/                 API, права, поиск записей, фильтры
  bin/etl.js           сводка cdr+cel → cdr_calls
  bin/user.js          управление учётными записями из консоли
  bin/import-queuelog.js  импорт текстовых queue_log
  bin/package.sh       сборка дистрибутива
  public/              интерфейс (без внешних библиотек и CDN)
  sql/                 схема таблиц приложения
  test/ui-smoke.js     смоук-тест интерфейса
/etc/systemd/system/cdrisk.service, cdrisk-etl.{service,timer}
```

Таблицы, которые создаёт приложение: `cdr_calls`, `cdr_calls_state`,
`cdr_conferences`, `cdr_conf_members`, `cdrisk_users`, `cdrisk_sessions`,
`cdrisk_audit`. Всё остальное — только чтение.
