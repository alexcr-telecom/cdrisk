#!/usr/bin/env bash
#
# CDRisk — установка на «чистый» Asterisk (без FreePBX).
#
# Отличие от издания FreePBX: здесь некому было настроить запись CDR и CEL в
# базу, поэтому установщик умеет сделать это сам — через ODBC, как это принято
# в Asterisk: res_odbc + cdr_adaptive_odbc + cel_odbc. Отдельного модуля
# cel_mysql в Asterisk нет, поэтому через ODBC идут обе таблицы.
#
# Что он пишет в /etc/asterisk (каждый файл — с резервной копией, секции
# добавляются только если их там ещё нет):
#   res_odbc.conf          соединение с базой
#   cdr_adaptive_odbc.conf запись CDR в таблицу cdr
#   cel.conf, cel_odbc.conf  включение CEL и запись в таблицу cel
#
#   sudo ./install-asterisk.sh                 установка + настройка CDR/CEL
#   sudo ./install-asterisk.sh --no-setup-cdr  только CDRisk, АТС не трогать
#   sudo ./install-asterisk.sh --check         проверить готовность
#   sudo ./install-asterisk.sh --help          все параметры
#
EDITION="asterisk"
EDITION_TITLE="чистый Asterisk"
INSTALLER="install-asterisk.sh"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/install-common.sh
. "${HERE}/lib/install-common.sh"

# ---------------------------------------------------------------- параметры
SETUP_CDR="auto"               # auto | yes | no — настраивать ли запись CDR/CEL
AST_ETC="/etc/asterisk"
ODBC_DSN="asterisk-cdrisk"
ODBC_INI="/etc/odbc.ini"
AST_DB_USER="asteriskcdr"      # учётка, от которой пишет сама АТС
AST_DB_PASS=""
FORCE_AST_CONF="no"
AST_RELOAD="yes"
CDR_READY="unknown"            # выяснится в edition_detect

# Пользователь сервиса выбирается общей частью: asterisk, если он есть в
# системе, иначе root. Здесь ничего не навязываем — иначе на машине без
# пользователя asterisk установка падает на chown.
edition_defaults() { :; }

edition_usage() {
  printf '%s\n' \
    '' \
    '  Издание «чистый Asterisk»:' \
    '    --setup-cdr          настроить запись CDR/CEL в MySQL (по умолчанию —' \
    '                         только если она ещё не настроена)' \
    '    --no-setup-cdr       не трогать конфигурацию Asterisk' \
    '    --asterisk-etc DIR   каталог конфигов Asterisk (/etc/asterisk)' \
    '    --odbc-dsn NAME      имя DSN в odbc.ini (asterisk-cdrisk)' \
    '    --odbc-ini FILE      файл odbc.ini (/etc/odbc.ini)' \
    '    --ast-db-user USER   учётная запись БД, от которой пишет АТС (asteriskcdr)' \
    '    --ast-db-pass PASS   её пароль (по умолчанию генерируется)' \
    '    --force-asterisk-config  переписать уже существующие секции' \
    '    --no-reload          не перезагружать модули Asterisk'
}

edition_parse_arg() {
  case "$1" in
    --setup-cdr)        SETUP_CDR="yes"; EDITION_ARGS_TAKEN=1;;
    --no-setup-cdr)     SETUP_CDR="no";  EDITION_ARGS_TAKEN=1;;
    --asterisk-etc)     AST_ETC="$2";    EDITION_ARGS_TAKEN=2;;
    --odbc-dsn)         ODBC_DSN="$2";   EDITION_ARGS_TAKEN=2;;
    --odbc-ini)         ODBC_INI="$2";   EDITION_ARGS_TAKEN=2;;
    --ast-db-user)      AST_DB_USER="$2"; EDITION_ARGS_TAKEN=2;;
    --ast-db-pass)      AST_DB_PASS="$2"; EDITION_ARGS_TAKEN=2;;
    --force-asterisk-config) FORCE_AST_CONF="yes"; EDITION_ARGS_TAKEN=1;;
    --no-reload)        AST_RELOAD="no"; EDITION_ARGS_TAKEN=1;;
    *) return 1;;
  esac
  return 0
}

# --------------------------------------------------------------- состояние
asterisk_cli() { command -v asterisk >/dev/null 2>&1 && asterisk -rx "$1" 2>/dev/null; }

# есть ли в секции ini-файла такой заголовок
has_section() { [[ -r "$1" ]] && grep -qE "^\[$2\]" "$1"; }

# Пишет ли АТС CDR в базу: смотрим и конфиги, и саму базу.
cdr_pipeline_state() {
  local reasons=()
  has_section "${AST_ETC}/cdr_adaptive_odbc.conf" '.*' && reasons+=("cdr_adaptive_odbc.conf")
  [[ -r "${AST_ETC}/cdr_mysql.conf" ]] && grep -qE '^[[:space:]]*dbname' "${AST_ETC}/cdr_mysql.conf" \
    && reasons+=("cdr_mysql.conf")
  [[ -r "${AST_ETC}/cel_odbc.conf" ]] && reasons+=("cel_odbc.conf")
  printf '%s' "${reasons[*]:-}"
}

edition_detect() {
  if [[ "$FREEPBX" == "yes" ]]; then
    c_warn "на машине обнаружен FreePBX — для него есть своё издание: sudo ./install-freepbx.sh"
    c_warn "это издание пишет конфигурацию Asterisk напрямую, FreePBX может её перезаписать"
    if [[ "$ASSUME_YES" != "yes" && "$CHECK_ONLY" != "yes" && "$DRY_RUN" != "yes" ]]; then
      read -r -p "Всё равно продолжить в режиме чистого Asterisk? [y/N] " a
      [[ "$a" == "y" || "$a" == "Y" ]] || die "установка прервана"
    fi
  fi

  local via; via=$(cdr_pipeline_state)
  if [[ -n "$via" ]]; then
    CDR_READY="yes"
    c_ok "запись CDR/CEL уже настроена (${via})"
  else
    CDR_READY="no"
    c_info "запись CDR/CEL в базу не настроена"
  fi
  [[ "$SETUP_CDR" == "auto" ]] && { [[ "$CDR_READY" == "yes" ]] && SETUP_CDR="no" || SETUP_CDR="yes"; }
}

edition_preflight() {
  if [[ "$CDR_READY" == "yes" ]]; then
    c_ok "CDR/CEL пишутся в базу — установщик конфигурацию Asterisk не меняет"
  elif [[ "$SETUP_CDR" == "yes" ]]; then
    c_info "CDR/CEL будут настроены: ${AST_ETC}/{res_odbc,cdr_adaptive_odbc,cel,cel_odbc}.conf (с резервными копиями)"
  else
    c_warn "CDR/CEL в базу не пишутся, а настройка отключена (--no-setup-cdr) — статистике нечего будет считать"
  fi
  command -v asterisk >/dev/null 2>&1 \
    && c_ok "asterisk: $(asterisk -V 2>/dev/null || echo 'найден')" \
    || c_warn "команда asterisk не найдена — конфиги запишу, перезагрузить модули придётся вручную"
}

# ------------------------------------------------- настройка CDR/CEL в MySQL

# ODBC-драйвер MySQL/MariaDB: имя секции берём из уже зарегистрированных.
odbc_driver_name() {
  local f=/etc/odbcinst.ini name
  if [[ -r "$f" ]]; then
    name=$(grep -oE '^\[[^]]+\]' "$f" | tr -d '[]' \
           | grep -iE 'maria|mysql' | head -1 || true)
    [[ -n "$name" ]] && { printf '%s' "$name"; return; }
  fi
  printf ''
}

install_odbc_packages() {
  [[ "$DO_DEPS" == "yes" ]] || { c_warn "установка пакетов отключена — ODBC-драйвер должен быть уже установлен"; return; }
  if [[ "$OS_FAMILY" == "rhel" ]]; then
    run "$PKG -y install unixODBC mariadb-connector-odbc" || \
      run "$PKG -y install unixODBC mysql-connector-odbc" || true
  else
    run "DEBIAN_FRONTEND=noninteractive $PKG install -y unixodbc odbc-mariadb" || \
      run "DEBIAN_FRONTEND=noninteractive $PKG install -y unixodbc libmyodbc" || true
  fi
}

# Добавляет секцию в ini-файл, если её там ещё нет. Файл всегда копируется.
add_ini_section() {
  local file="$1" section="$2" body="$3"
  if [[ "$DRY_RUN" == "yes" ]]; then
    printf '   $ записать секцию [%s] в %s\n' "$section" "$file"
    return 0
  fi
  mkdir -p "$(dirname "$file")"
  if has_section "$file" "$section"; then
    if [[ "$FORCE_AST_CONF" != "yes" ]]; then
      c_warn "секция [${section}] уже есть в ${file} — оставляю как есть (--force-asterisk-config перепишет)"
      return 0
    fi
    cp -a "$file" "${file}.cdrisk-bak-$(date +%Y%m%d%H%M%S)"
    # вырезаем старую секцию целиком: от её заголовка до следующего
    awk -v s="[$section]" '
      $0 == s { skip = 1; next }
      /^\[/   { skip = 0 }
      !skip   { print }
    ' "$file" > "${file}.cdrisk-tmp" && mv "${file}.cdrisk-tmp" "$file"
  elif [[ -f "$file" ]]; then
    cp -a "$file" "${file}.cdrisk-bak-$(date +%Y%m%d%H%M%S)"
  fi
  # пометка внутри секции, а не перед ней: при перезаписи она уходит вместе с
  # секцией и не остаётся сиротой в файле
  {
    printf '\n[%s]\n; добавлено CDRisk %s\n%s\n' "$section" "$(date +%F)" "$body"
  } >> "$file"
  c_ok "${file}: секция [${section}]"
}

setup_cdr_pipeline() {
  [[ "$SETUP_CDR" == "yes" ]] || return 0

  c_info "настраиваю запись CDR и CEL в MySQL (ODBC)"

  # edition_prepare вызывается до setup_database, поэтому доступ к БД
  # выясняем здесь же
  if [[ "$DRY_RUN" == "no" && -z "${ADMIN_MODE:-}" ]]; then
    detect_db_admin
    [[ -n "$ADMIN_MODE" ]] || die "нет доступа к MariaDB/MySQL — укажите --db-root-user/--db-root-pass"
  fi
  install_odbc_packages

  local driver; driver=$(odbc_driver_name)
  if [[ -z "$driver" ]]; then
    c_warn "ODBC-драйвер MySQL/MariaDB не зарегистрирован в /etc/odbcinst.ini"
    c_warn "поставьте его (apt install odbc-mariadb / dnf install mariadb-connector-odbc) и повторите"
    return 1
  fi
  c_ok "ODBC-драйвер: ${driver}"

  [[ -n "$AST_DB_PASS" ]] || AST_DB_PASS="$(head -c 18 /dev/urandom | base64 | tr -d '/+=' | head -c 20)"

  # 1. база и таблицы, в которые будет писать АТС
  if [[ "$DRY_RUN" == "yes" ]]; then
    printf '   $ mysql < (база %s, таблицы cdr и cel, учётка %s)\n' "$DB_NAME" "$AST_DB_USER"
  else
    mysql_admin <<SQL || die "не удалось создать таблицы CDR/CEL в ${DB_NAME}"
CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE \`${DB_NAME}\`;
-- Раскладка под cdr_adaptive_odbc: имена колонок = имена переменных CDR.
CREATE TABLE IF NOT EXISTS cdr (
  id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  start datetime NOT NULL DEFAULT '1000-01-01 00:00:00',
  answer datetime DEFAULT NULL,
  \`end\` datetime DEFAULT NULL,
  clid varchar(80) NOT NULL DEFAULT '',
  src varchar(80) NOT NULL DEFAULT '',
  dst varchar(80) NOT NULL DEFAULT '',
  dcontext varchar(80) NOT NULL DEFAULT '',
  channel varchar(80) NOT NULL DEFAULT '',
  dstchannel varchar(80) NOT NULL DEFAULT '',
  lastapp varchar(80) NOT NULL DEFAULT '',
  lastdata varchar(255) NOT NULL DEFAULT '',
  duration int(11) NOT NULL DEFAULT 0,
  billsec int(11) NOT NULL DEFAULT 0,
  disposition varchar(45) NOT NULL DEFAULT '',
  amaflags int(11) NOT NULL DEFAULT 0,
  accountcode varchar(20) NOT NULL DEFAULT '',
  peeraccount varchar(20) NOT NULL DEFAULT '',
  uniqueid varchar(32) NOT NULL DEFAULT '',
  linkedid varchar(32) NOT NULL DEFAULT '',
  userfield varchar(255) NOT NULL DEFAULT '',
  sequence int(11) NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY start (start), KEY linkedid (linkedid), KEY uniqueid (uniqueid),
  KEY src (src), KEY dst (dst)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS cel (
  id bigint(20) unsigned NOT NULL AUTO_INCREMENT,
  eventtype varchar(30) NOT NULL DEFAULT '',
  eventtime datetime NOT NULL DEFAULT '1000-01-01 00:00:00',
  cid_name varchar(80) NOT NULL DEFAULT '',
  cid_num varchar(80) NOT NULL DEFAULT '',
  cid_ani varchar(80) NOT NULL DEFAULT '',
  cid_rdnis varchar(80) NOT NULL DEFAULT '',
  cid_dnid varchar(80) NOT NULL DEFAULT '',
  exten varchar(80) NOT NULL DEFAULT '',
  context varchar(80) NOT NULL DEFAULT '',
  channame varchar(80) NOT NULL DEFAULT '',
  appname varchar(80) NOT NULL DEFAULT '',
  appdata varchar(512) NOT NULL DEFAULT '',
  amaflags int(11) NOT NULL DEFAULT 0,
  accountcode varchar(20) NOT NULL DEFAULT '',
  peeraccount varchar(20) NOT NULL DEFAULT '',
  uniqueid varchar(32) NOT NULL DEFAULT '',
  linkedid varchar(32) NOT NULL DEFAULT '',
  userfield varchar(255) NOT NULL DEFAULT '',
  peer varchar(80) NOT NULL DEFAULT '',
  userdeftype varchar(255) NOT NULL DEFAULT '',
  extra varchar(512) NOT NULL DEFAULT '',
  PRIMARY KEY (id),
  KEY eventtime (eventtime), KEY linkedid (linkedid), KEY uniqueid (uniqueid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
SQL
    c_ok "таблицы cdr и cel в ${DB_NAME}"

    # учётка, от которой пишет АТС: только вставка в эти две таблицы
    if can_create_user; then
      local ver major minor
      ver=$(mysql_admin -N -e "SELECT VERSION()" 2>/dev/null | head -1 || true)
      major=$(echo "$ver" | cut -d. -f1); minor=$(echo "$ver" | cut -d. -f2)
      # MariaDB 5.5 не знает CREATE USER IF NOT EXISTS / ALTER USER
      if [[ "${major:-0}" -ge 10 && "${minor:-0}" -ge 1 ]] || [[ "${major:-0}" -ge 11 ]]; then
        mysql_admin -e "CREATE USER IF NOT EXISTS '${AST_DB_USER}'@'localhost' IDENTIFIED BY '${AST_DB_PASS}';
                        ALTER USER '${AST_DB_USER}'@'localhost' IDENTIFIED BY '${AST_DB_PASS}';" \
          || c_warn "не удалось создать учётную запись ${AST_DB_USER}"
      else
        mysql_admin -e "GRANT USAGE ON *.* TO '${AST_DB_USER}'@'localhost' IDENTIFIED BY '${AST_DB_PASS}';" \
          || c_warn "не удалось создать учётную запись ${AST_DB_USER}"
      fi
      mysql_admin -e "GRANT SELECT, INSERT ON \`${DB_NAME}\`.cdr TO '${AST_DB_USER}'@'localhost';
                      GRANT SELECT, INSERT ON \`${DB_NAME}\`.cel TO '${AST_DB_USER}'@'localhost';
                      FLUSH PRIVILEGES;" || c_warn "не удалось выдать права ${AST_DB_USER}"
      c_ok "учётная запись АТС: ${AST_DB_USER}@localhost"
    else
      c_warn "нет прав CREATE USER — пропишите в ${AST_ETC}/res_odbc.conf существующую учётку"
    fi
  fi

  # 2. DSN
  add_ini_section "$ODBC_INI" "$ODBC_DSN" "$(printf 'Description = CDRisk\nDriver = %s\nServer = %s\nPort = %s\nDatabase = %s\nCharset = utf8mb4' \
    "$driver" "$DB_HOST" "$DB_PORT" "$DB_NAME")"

  # 3. соединение и запись CDR/CEL
  add_ini_section "${AST_ETC}/res_odbc.conf" "$ODBC_DSN" "$(printf 'enabled => yes\ndsn => %s\nusername => %s\npassword => %s\npre-connect => yes\nsanitysql => select 1' \
    "$ODBC_DSN" "$AST_DB_USER" "$AST_DB_PASS")"
  add_ini_section "${AST_ETC}/cdr_adaptive_odbc.conf" "cdr" "$(printf 'connection=%s\ntable=cdr' "$ODBC_DSN")"
  add_ini_section "${AST_ETC}/cel_odbc.conf" "cel" "$(printf 'connection=%s\ntable=cel' "$ODBC_DSN")"

  # CEL по умолчанию выключен — без него не будет ни хронологии, ни причин отбоя
  if ! grep -qE '^[[:space:]]*enable[[:space:]]*=[[:space:]]*yes' "${AST_ETC}/cel.conf" 2>/dev/null; then
    add_ini_section "${AST_ETC}/cel.conf" "general" \
      "$(printf 'enable=yes\napps=dial,park,queue,confbridge\nevents=ALL\ndateformat=%%F %%T')"
  else
    c_ok "${AST_ETC}/cel.conf: CEL уже включён"
  fi

  if [[ "$DRY_RUN" == "no" ]]; then
    chmod 640 "${AST_ETC}/res_odbc.conf" 2>/dev/null || true
    id asterisk >/dev/null 2>&1 && chown asterisk:asterisk "${AST_ETC}/res_odbc.conf" 2>/dev/null || true
  fi

  # 4. перезагрузка модулей и проверка
  if [[ "$AST_RELOAD" == "yes" && "$DRY_RUN" == "no" ]] && command -v asterisk >/dev/null 2>&1; then
    asterisk_cli "module reload res_odbc" >/dev/null || true
    asterisk_cli "module load cdr_adaptive_odbc" >/dev/null || true
    asterisk_cli "module load cel_odbc" >/dev/null || true
    asterisk_cli "module reload cdr" >/dev/null || true
    asterisk_cli "module reload cel" >/dev/null || true
    local odbc; odbc=$(asterisk_cli "odbc show" || true)
    if grep -q "$ODBC_DSN" <<<"${odbc:-}"; then
      if grep -qiE 'connected:[[:space:]]*yes|number of active connections: [1-9]' <<<"$odbc"; then
        c_ok "Asterisk подключился к базе по DSN ${ODBC_DSN}"
      else
        c_warn "DSN ${ODBC_DSN} виден, но соединение не поднялось — проверьте: asterisk -rx 'odbc show'"
      fi
    else
      c_warn "Asterisk не видит DSN ${ODBC_DSN} — проверьте: asterisk -rx 'odbc show all'"
    fi
  elif [[ "$DRY_RUN" == "no" ]]; then
    c_warn "перезагрузите модули вручную: asterisk -rx 'module reload res_odbc'"
  fi
}

# вызывается общей частью до настройки БД приложения
edition_prepare() { setup_cdr_pipeline || true; }

edition_summary() {
  echo "  издание:      чистый Asterisk"
  if [[ "$SETUP_CDR" == "yes" ]]; then
    echo "  запись CDR:   ODBC, DSN ${ODBC_DSN} → ${DB_NAME}.cdr / .cel"
    echo "  конфиги АТС:  ${AST_ETC}/{res_odbc,cdr_adaptive_odbc,cel,cel_odbc}.conf (копии рядом)"
  else
    echo "  запись CDR:   настроена ранее, не изменялась"
  fi
}

parse_args "$@"
edition_defaults
cdrisk_main
