# CDRisk на чистом Asterisk — установка и эксплуатация

Веб-статистика Asterisk CDR/CEL для АТС без FreePBX: дашборд, список звонков с
карточкой вызова, пропущенные с отслеживанием перезвона, отчёты по операторам и
очередям, конференции ConfBridge, прослушивание и удаление записей с
разграничением прав.

Отличие от издания для FreePBX в одном: на чистом Asterisk некому было
настроить запись CDR и CEL в базу, поэтому установщик умеет сделать это сам —
через ODBC, как это принято в Asterisk. Если запись уже настроена, он её не
трогает.

> Если на машине стоит FreePBX, берите второе издание —
> [INSTALL-FREEPBX.md](INSTALL-FREEPBX.md): оно читает доступ из конфигов
> FreePBX и ничего не пишет в `/etc/asterisk`.

Поддерживаемые системы:

| Система | Node.js | Веб-сервер | Примечание |
|---|---|---|---|
| Debian 10–12 | 22.x | nginx или Apache | |
| Ubuntu 20.04–24.04 | 22.x | nginx или Apache | |
| Ubuntu 18.04 | 16.x | nginx или Apache | glibc 2.27 |
| CentOS / RHEL / Rocky / AlmaLinux 8–9 | 22.x | Apache или nginx | |
| CentOS 7 | 16.x | Apache | glibc 2.17 |

Ветка Node.js выбирается по glibc: `>= 2.28` — 22.x (LTS), иначе 16.x.

Требуется: Asterisk 12 и новее (есть `linkedid`), MariaDB/MySQL, systemd,
200 МБ на диске, около 80 МБ оперативной памяти на процесс. На Asterisk 1.8/11
статистика тоже работает: звонок там группируется по `uniqueid`.

---

## 1. Быстрая установка

```bash
# на самой АТС
tar -xzf cdrisk-asterisk-1.0.0.tar.gz
cd cdrisk-asterisk-1.0.0
sudo ./install-asterisk.sh
```

Скрипт сам:

1. определяет дистрибутив и ставит Node.js нужной ветки;
2. смотрит, пишутся ли CDR и CEL в базу (`cdr_adaptive_odbc.conf`,
   `cdr_mysql.conf`, `cel_odbc.conf`). **Если нет — настраивает это сам**:
   создаёт базу и таблицы, ODBC-источник и секции в конфигах Asterisk
   (подробности в разделе 2);
3. создаёт отдельного пользователя БД для самой статистики с минимальными
   правами (чтение `cdr`, `cel`, `queuelog` + полные права только на свои таблицы);
4. копирует приложение в `/opt/cdrisk`, пишет `config.json` (права `640`);
5. ставит `cdrisk.service` и таймер пересчёта сводки каждые 5 минут;
6. настраивает обратный прокси в nginx или Apache;
7. строит сводку по имеющимся звонкам и запускает сервис;
8. печатает логин и пароль первого администратора.

Проверить готовность, ничего не меняя:

```bash
sudo ./install-asterisk.sh --check
sudo ./install-asterisk.sh --dry-run
```

Если запись CDR настраивать не нужно:

```bash
sudo ./install-asterisk.sh --no-setup-cdr
```

---

### Что ставится на чистой машине

Установщик рассчитан на пустой Debian/Ubuntu, где кроме самого Asterisk ничего
нет. Чего не хватает — ставит из репозиториев, уже установленное не трогает:

| Что | Debian / Ubuntu | CentOS / RHEL / Rocky / Alma |
|---|---|---|
| Node.js | NodeSource `setup_22.x` → `nodejs` (сейчас 22.23.x LTS) | NodeSource `setup_22.x`, на 8–9 сначала пробуется модуль `nodejs:22` |
| Сервер БД, если его нет | `mariadb-server` + `systemctl enable --now mariadb` | `mariadb-server` |
| Клиент БД | `mariadb-client` | `mariadb` |
| ODBC для записи CDR/CEL | `unixodbc`, `odbc-mariadb` | `unixODBC`, `mariadb-connector-odbc` |
| Веб-сервер, если его нет | `nginx` | `nginx` |
| Мелочи | `curl`, `tar` | `curl`, `tar` |

Версия Node.js берётся не из дистрибутива (там она обычно старая), а из
NodeSource — ветка 22.x, LTS с поддержкой до апреля 2027. На системах с
glibc < 2.28 (CentOS 7, Ubuntu 18.04) Node 22 физически не запускается, туда
ставится 16.x. Задать ветку вручную — `--node-version 24`.

Что можно отключить:

```
--skip-deps        вообще ничего не ставить (всё уже есть)
--no-db-server     не ставить MariaDB (база на другой машине: --db-host)
--webserver none   не настраивать и не ставить веб-сервер
--no-setup-cdr     не трогать конфигурацию Asterisk
```

Если база на отдельной машине, укажите `--db-host` — тогда MariaDB локально не
ставится, а в `odbc.ini` пропишется тот же адрес.

---

## 2. Запись CDR и CEL в MySQL

Эту часть делает только это издание и только если запись ещё не настроена
(либо если попросить явно: `--setup-cdr`).

### Почему ODBC

Отдельного модуля `cel_mysql` в Asterisk нет: CEL кладут в базу через
`cel_odbc`. Чтобы CDR и CEL ходили одним путём, оба настраиваются через
`res_odbc` — это стандартная схема, её же использует FreePBX.

### Что именно создаётся

В базе (по умолчанию `asteriskcdrdb`):

| объект | назначение |
|---|---|
| таблица `cdr` | раскладка под `cdr_adaptive_odbc`: имена колонок = имена переменных CDR (`start`, `answer`, `end`, `linkedid`, …) |
| таблица `cel` | колонки под `cel_odbc` (`eventtype`, `eventtime`, `channame`, `extra`, …) |
| учётка `asteriskcdr` | от неё пишет сама АТС; права — только `SELECT, INSERT` на эти две таблицы |

В конфигах — только добавляемые секции, каждый файл перед правкой копируется
рядом (`*.cdrisk-bak-<дата>`):

```ini
# /etc/odbc.ini
[asterisk-cdrisk]
Driver   = MariaDB          ; берётся из /etc/odbcinst.ini
Server   = 127.0.0.1
Database = asteriskcdrdb

# /etc/asterisk/res_odbc.conf
[asterisk-cdrisk]
enabled => yes
dsn => asterisk-cdrisk
username => asteriskcdr
password => <сгенерированный>
pre-connect => yes

# /etc/asterisk/cdr_adaptive_odbc.conf
[cdr]
connection=asterisk-cdrisk
table=cdr

# /etc/asterisk/cel_odbc.conf
[cel]
connection=asterisk-cdrisk
table=cel

# /etc/asterisk/cel.conf  — CEL по умолчанию выключен
[general]
enable=yes
apps=dial,park,queue,confbridge
events=ALL
```

Если секция с таким именем уже есть, установщик её **не** переписывает и
говорит об этом; перезаписать принудительно — `--force-asterisk-config`.

### Проверка

```bash
asterisk -rx "odbc show"                  # соединение поднялось?
asterisk -rx "cdr show status"            # backend adaptive odbc в списке
asterisk -rx "cel show status"            # CEL включён
mysql asteriskcdrdb -e "SELECT COUNT(*) FROM cdr; SELECT COUNT(*) FROM cel;"
```

Позвоните на любой внутренний номер — в `cdr` должна появиться строка. После
этого пересчитайте сводку: `node /opt/cdrisk/bin/etl.js --days 1`.

### Откат

```bash
# вернуть конфиги из копий
cd /etc/asterisk
for f in res_odbc cdr_adaptive_odbc cel_odbc cel; do
  ls -t ${f}.conf.cdrisk-bak-* 2>/dev/null | head -1 | xargs -r -I{} cp {} ${f}.conf
done
asterisk -rx "module reload res_odbc"
```

### Полезные флаги

```
--setup-cdr              настроить запись, даже если что-то уже настроено
--no-setup-cdr           не трогать конфигурацию Asterisk
--asterisk-etc DIR       каталог конфигов Asterisk (по умолчанию /etc/asterisk)
--odbc-ini FILE          файл odbc.ini (по умолчанию /etc/odbc.ini)
--odbc-dsn NAME          имя DSN (asterisk-cdrisk)
--ast-db-user USER       учётка, от которой пишет АТС (asteriskcdr)
--ast-db-pass PASS       её пароль (по умолчанию генерируется)
--force-asterisk-config  переписать существующие секции
--no-reload              не перезагружать модули Asterisk
```

---
## 3. Параметры установки

```
--prefix DIR         каталог установки (по умолчанию /opt/cdrisk)
--name NAME          имя systemd-сервиса (cdrisk) — можно поставить несколько копий
--port N             порт приложения (3010)
--bind ADDR          адрес прослушивания (127.0.0.1); 0.0.0.0 — работа без прокси
--path /cdrisk       префикс URL за прокси; "/" — если отдаёте на отдельном домене
--server-name HOST   имя сайта для конфигурации веб-сервера
--webserver TYPE     auto | nginx | apache | none

--db-name NAME       база CDR (по умолчанию asteriskcdrdb)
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

Флаги, которые есть только у этого издания (настройка записи CDR/CEL), —
в конце раздела 2.

Примеры:

```bash
# отдать на отдельном поддомене через nginx
sudo ./install-asterisk.sh --path / --server-name stats.example.com --webserver nginx

# статистика на отдельном сервере, база CDR — на АТС
sudo ./install-asterisk.sh --db-host 10.0.0.5 --db-root-user root --db-root-pass secret \
                  --recordings /mnt/pbx-recordings

# вторая копия рядом с первой (например, для другой АТС)
sudo ./install-asterisk.sh --name cdrisk2 --prefix /opt/cdrisk2 --port 3011 \
                  --path /cdrisk2 --db-name asteriskcdrdb2
```

---

## 4. Установка на машине без интернета

На машине с интернетом (или на этом сервере):

```bash
./bin/package.sh          # cdrisk-1.0.0.tar.gz вместе с node_modules
```

Архив содержит `vendor/node_modules.tar.gz`, поэтому `npm` на АТС не нужен —
нужен только Node.js. Если Node.js в системе нет и интернета тоже, поставьте его
заранее из пакета дистрибутива (`dnf install nodejs`, `apt install nodejs`) или
скачайте официальный tarball с nodejs.org и распакуйте в `/usr/local`.

---

## 5. Ручная настройка записи CDR/CEL (что делает скрипт)

<details>
<summary>Пошагово, если настраиваете руками</summary>

```bash
# 1. ODBC-драйвер
sudo apt install -y unixodbc odbc-mariadb        # Debian/Ubuntu
sudo dnf install -y unixODBC mariadb-connector-odbc   # RHEL/Rocky/Alma

# 2. база, таблицы и учётка для АТС
mysql -u root <<'SQL'
CREATE DATABASE IF NOT EXISTS asteriskcdrdb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'asteriskcdr'@'localhost' IDENTIFIED BY 'СЛОЖНЫЙ_ПАРОЛЬ';
GRANT SELECT, INSERT ON asteriskcdrdb.cdr TO 'asteriskcdr'@'localhost';
GRANT SELECT, INSERT ON asteriskcdrdb.cel TO 'asteriskcdr'@'localhost';
FLUSH PRIVILEGES;
SQL
# таблицы cdr и cel — см. install-asterisk.sh, функция setup_cdr_pipeline

# 3. DSN и конфиги Asterisk — секции из раздела 2

# 4. применить
asterisk -rx "module reload res_odbc"
asterisk -rx "module load cdr_adaptive_odbc"
asterisk -rx "module load cel_odbc"
asterisk -rx "odbc show"
```

</details>

---

## 6. Веб-сервер

### CentOS / RHEL (Apache)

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

## 7. После установки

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

Конференции: раздел наполняется сам, как только в CDR появляются вызовы
`ConfBridge`/`MeetMe`. Запись включается в диалплане, и её имя в CDR не
попадает:

```
exten => 555,1,Set(CONFBRIDGE(bridge,record_conference)=yes)
 same => n,Set(CONFBRIDGE(bridge,record_file)=/var/spool/asterisk/monitor/room_555_${CALLERID(num)})
 same => n,ConfBridge(room101)
```

Файл ищется по шаблонам «Администрирование» → «Записи разговоров» →
«Шаблоны записей конференций» (`{root} {room} {exten} {Y} {m} {d}` и `*`).
Пауза, после которой вход в комнату считается новой сессией, —
`etl.conferenceGapSeconds` (60 с).

Причина отбоя (Q.850) берётся из события `HANGUP` в `cel` — настраивать
ничего не нужно. Если CEL на АТС выключен, пишите причину в CDR из диалплана:

```
[from-internal-custom]
exten => _X.,1,Set(CHANNEL(hangup_handler_push)=sub-cdr-cause,s,1)
 same => n,Return()

[sub-cdr-cause]
exten => s,1,NoOp(Причина отбоя: ${HANGUPCAUSE})
 same => n,Set(CDR(userfield)=cause=${HANGUPCAUSE})
 same => n,Return()
```

и укажите колонку в `config.json`:

```json
"dialplan": { "hangupCauseField": "userfield" }
```

Принимается `16`, `cause=16` и `cause=16;прочее`. Значение из CDR берётся
только там, где нет события CEL. После правки — `node bin/etl.js --days 7`.

> Внимание: если в `userfield` у вас уже лежит имя файла записи
> (`recordings.field = userfield`), возьмите под причину другую колонку —
> например `accountcode`.

Импорт текстовых `queue_log` (для точных метрик очередей):

```bash
node bin/import-queuelog.js /var/log/asterisk/queue_log*
```

---

## 8. Обновление

```bash
tar -xzf ~/cdrisk-<новая-версия>.tar.gz && cd cdrisk-<новая-версия>
sudo ./install-asterisk.sh --upgrade                      # копия в /opt/cdrisk
sudo ./install-asterisk.sh --prefix /opt/cdrisk2 --name cdrisk2 --upgrade
```

`--upgrade` обновляет только файлы приложения, юниты systemd и схему
собственных таблиц, после чего перезапускает сервис. Не трогает `config.json`,
базу, учётные записи и сессии — переустанавливать пользователя БД не нужно.

Если в новой версии появились параметры конфигурации, рядом кладётся
`config.json.new` — сравните и перенесите нужное вручную.

Проверить готовность перед обновлением (доступ к БД, раскладка `cdr`, версия
Node.js, порт, веб-сервер):

```bash
sudo ./install-asterisk.sh --check
```

---

## 9. Удаление

```bash
sudo ./uninstall.sh                 # сервис, файлы, таблицы cdrisk_* и cdr_calls
sudo ./uninstall-asterisk.sh --keep-data     # оставить таблицы приложения
```

Сырые `cdr`, `cel`, `queuelog` не трогаются никогда.

---

## 10. Диагностика

| Симптом | Что смотреть |
|---|---|
| Сервис не стартует | `journalctl -u cdrisk -n 50`; чаще всего — доступ к БД в `config.json` |
| «Ошибка: auth required» / бесконечный вход | не проходят cookie — проверьте, что прокси отдаёт HTTPS и не режет `Cookie` |
| Пустая статистика | `node bin/etl.js --full`; проверьте, что в `cdr` есть строки за период |
| Нет записей разговоров | «Настройки записей» → «Проверить»: покажет все проверенные пути; проверьте права на каталог у пользователя сервиса |
| 503 в Apache на CentOS | `setsebool -P httpd_can_network_connect 1` |
| Время звонков смещено | `config.json` → `data.pbxTimezone` (если БД перенесена с АТС в другом поясе) |
| Медленно на больших объёмах | считайте сводку окнами (`--days`, `--since`), а не `--full`; при простое добавьте индекс `--create-indexes` |
| В `cdr` ничего не появляется | `asterisk -rx "odbc show"` — соединение; `asterisk -rx "cdr show status"` — включён ли backend; права учётки АТС на таблицу |
| `odbc show` пишет «Disconnected» | неверный пароль в `res_odbc.conf` либо DSN в `/etc/odbc.ini` смотрит не на ту базу |
| Пустая хронология звонка | CEL выключен: `asterisk -rx "cel show status"`, секция `[general] enable=yes` в `cel.conf` |
| Кракозябры вместо имён | `node bin/detect-charset.js --write` и перезапуск сервиса |
| Причина отбоя везде 0 | CEL выключен — либо включите `cel_odbc`/`cel_mysql`, либо пишите причину в CDR из диалплана (см. §6) и укажите `dialplan.hangupCauseField` |
| Пустой экран, хотя звонки есть | период не пересекается с данными — над фильтрами появится подсказка с кнопкой «Показать последние данные» |
| `другой пересчёт уже идёт` в журнале | нормальная ситуация: ETL берёт блокировку в БД, чтобы ручной запуск и таймер не пересеклись |
| Пустой раздел «Конференции» | в `cdr` нет строк с `lastapp = ConfBridge`; проверьте `SELECT COUNT(*) FROM cdr WHERE lastapp IN ('ConfBridge','MeetMe')` |
| Конференция есть, записи нет | шаблоны в «Записях разговоров»: имя файла задаёт диалплан, а `record_file_timestamp` дописывает метку времени — шаблон должен заканчиваться `*` |
| Предупреждение про EOL-ветку Node.js | `curl -fsSL https://deb.nodesource.com/setup_22.x \| bash - && apt install -y nodejs`, затем `systemctl restart cdrisk` |

Проверка интерфейса без браузера (после изменений в коде):

```bash
npm test        # node test/ui-smoke.js
```

---

## 11. Что где лежит

```
/opt/cdrisk/
  server.js            HTTP-сервис (Express)
  config.json          настройки: БД, порт, записи, часовой пояс   (chmod 640)
  lib/                 API, права, поиск записей, фильтры
  bin/etl.js           сводка cdr+cel → cdr_calls и конференции
  bin/user.js          управление учётными записями из консоли
  bin/import-queuelog.js  импорт текстовых queue_log
  bin/detect-charset.js   определение двойной кодировки имён
  bin/package.sh       сборка дистрибутива
  public/              интерфейс (без внешних библиотек и CDN)
  sql/                 схема таблиц приложения
  test/ui-smoke.js     смоук-тест интерфейса
/etc/systemd/system/cdrisk.service, cdrisk-etl.{service,timer}
```

Таблицы, которые создаёт приложение: `cdr_calls`, `cdr_calls_state`,
`cdr_conferences`, `cdr_conf_members`, `cdrisk_users`, `cdrisk_sessions`,
`cdrisk_audit`. Всё остальное — только чтение.
