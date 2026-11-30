# CDRisk — общая часть установщиков.
#
# Сам по себе не запускается: его подключают install-freepbx.sh (установка
# рядом с FreePBX) и install-asterisk.sh (чистый Asterisk, настройка CDR/CEL
# своими руками). Здесь всё, что у них одинаково: Node.js, пользователь БД,
# файлы, systemd, веб-сервер, проверка готовности и обновление.
#
# Издание подключается через необязательные хуки — если издание их не
# определило, работают пустые заглушки ниже:
#   edition_defaults   свои значения по умолчанию (до разбора аргументов)
#   edition_usage      свои строки в --help
#   edition_parse_arg  свои флаги (вернуть 2, если аргумент со значением)
#   edition_detect     своё определение окружения (после detect_os)
#   edition_prepare    своя подготовка АТС (перед настройкой БД)
#   edition_preflight  свои строки в --check
#   edition_summary    свои строки в итоговой сводке
#
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EDITION="${EDITION:-generic}"
EDITION_TITLE="${EDITION_TITLE:-}"
INSTALLER="${INSTALLER:-install.sh}"
# единственный источник версии — package.json (его же читает bin/package.sh)
VERSION=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' \
            "${SRC_DIR}/package.json" 2>/dev/null | head -1)
VERSION="${VERSION:-1.0.0}"

# ------------------------------------------------------------------ defaults
PREFIX="/opt/cdrisk"
SERVICE="cdrisk"
PORT="3010"
BIND="127.0.0.1"
BASE_PATH="/cdrisk"
DB_HOST="127.0.0.1"
DB_PORT="3306"
DB_NAME=""
DB_USER="cdrisk"
DB_PASS=""
DB_ROOT_USER="root"
DB_ROOT_PASS=""
RUN_USER=""
WEBSERVER="auto"        # auto | nginx | apache | none
SERVER_NAME="_"
REC_ROOT=""
PBX_TZ=""
DO_ETL="yes"
ETL_DAYS="30"
DO_DEPS="yes"
DRY_RUN="no"
ASSUME_YES="no"
CHECK_ONLY="no"
PORT_EXPLICIT="no"
UPGRADE="no"
NODE_WANT=""            # ветка Node.js; пусто — выбирается автоматически
DO_DB_SERVER="yes"      # ставить MariaDB, если сервера БД на машине нет

# Ветки Node.js: минимальная, на которой работает приложение, и та, что ставим
# по умолчанию. NODE_EOL — ветки, снятые с поддержки (обновляйте при релизе).
NODE_MIN=16
NODE_DEFAULT=22         # LTS, поддержка до апреля 2027
NODE_LEGACY=16          # последняя ветка для glibc < 2.28 (CentOS 7, Ubuntu 18.04)
NODE_EOL="16 17 18 19 20 21 23"

# то, что вычитывается из конфигов АТС (см. detect_freepbx)
FREEPBX="no"
FPBX_DB_USER=""; FPBX_DB_PASS=""; FPBX_DB_HOST=""; FPBX_DB_NAME=""
FPBX_CDR_NAME=""; FPBX_SOURCE=""
CDR_DB_NAME=""; CDR_DB_USER=""; CDR_DB_PASS=""; CDR_DB_HOST=""; CDR_SOURCE=""

usage() {
  cat <<EOF
CDRisk ${VERSION} — установка${EDITION_TITLE:+ (${EDITION_TITLE})}

  ${INSTALLER} [параметры]

  --prefix DIR         каталог установки (по умолчанию ${PREFIX})
  --name NAME          имя systemd-сервиса (${SERVICE})
  --port N             порт приложения (${PORT})
  --bind ADDR          адрес прослушивания (${BIND}); 0.0.0.0 — без прокси
  --path /cdrisk       префикс URL за прокси (${BASE_PATH}); "/" — отдельный домен
  --server-name HOST   имя сайта для конфигурации веб-сервера
  --webserver TYPE     auto | nginx | apache | none (${WEBSERVER})

  --db-name NAME       база CDR (по умолчанию определяется: asteriskcdrdb)
  --db-host HOST       (${DB_HOST})      --db-port N        (${DB_PORT})
  --db-user USER       пользователь приложения (${DB_USER})
  --db-pass PASS       пароль (по умолчанию генерируется)
  --db-root-user USER  административный пользователь БД (${DB_ROOT_USER})
  --db-root-pass PASS  его пароль (по умолчанию — вход по сокету/из /etc/freepbx.conf)

  --user USER          от кого запускать сервис (по умолчанию asterisk, иначе root)
  --recordings DIR     каталог записей разговоров
  --timezone TZ        часовой пояс АТС (по умолчанию системный)

  --etl-days N         сколько дней истории посчитать при установке (${ETL_DAYS};
                       0 — всю историю; на больших базах это долго)
  --skip-etl           не строить сводку при установке
  --skip-deps          не ставить пакеты (Node.js уже есть)
  --node-version N     ветка Node.js для установки (по умолчанию ${NODE_DEFAULT},
                       для систем с glibc < 2.28 — ${NODE_LEGACY})
  --no-db-server       не ставить MariaDB, даже если сервера БД нет
  --upgrade            обновить уже установленную копию: только файлы, unit-ы
                       и миграции схемы; config.json, БД и пользователи не трогаются
  --check              проверить готовность системы и выйти (ничего не менять)
  --dry-run            только показать команды
  -y, --yes            не задавать вопросов
  -h, --help           эта справка
EOF
  edition_usage
}

parse_args() {
  while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2;;
    --name) SERVICE="$2"; shift 2;;
    --port) PORT="$2"; PORT_EXPLICIT="yes"; shift 2;;
    --bind) BIND="$2"; shift 2;;
    --path) BASE_PATH="$2"; shift 2;;
    --server-name) SERVER_NAME="$2"; shift 2;;
    --webserver) WEBSERVER="$2"; shift 2;;
    --db-name) DB_NAME="$2"; shift 2;;
    --db-host) DB_HOST="$2"; shift 2;;
    --db-port) DB_PORT="$2"; shift 2;;
    --db-user) DB_USER="$2"; shift 2;;
    --db-pass) DB_PASS="$2"; shift 2;;
    --db-root-user) DB_ROOT_USER="$2"; shift 2;;
    --db-root-pass) DB_ROOT_PASS="$2"; shift 2;;
    --user) RUN_USER="$2"; shift 2;;
    --recordings) REC_ROOT="$2"; shift 2;;
    --timezone) PBX_TZ="$2"; shift 2;;
    --etl-days) ETL_DAYS="$2"; shift 2;;
    --skip-etl) DO_ETL="no"; shift;;
    --skip-deps) DO_DEPS="no"; shift;;
    --node-version) NODE_WANT="$2"; shift 2;;
    --no-db-server) DO_DB_SERVER="no"; shift;;
    --upgrade) UPGRADE="yes"; shift;;
    --check) CHECK_ONLY="yes"; shift;;
    --dry-run) DRY_RUN="yes"; shift;;
    -y|--yes) ASSUME_YES="yes"; shift;;
    -h|--help) usage; exit 0;;
    *)
      # флаг издания: хук возвращает, сколько аргументов он забрал
      if edition_parse_arg "$@"; then shift "${EDITION_ARGS_TAKEN:-1}"; continue; fi
      echo "неизвестный параметр: $1" >&2; usage; exit 2;;
  esac
  done
}

# ------------------------------------------------------------------- helpers
c_ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
c_info() { printf '\033[34m•\033[0m %s\n' "$*"; }
c_warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
c_err()  { printf '\033[31m✗\033[0m %s\n' "$*" >&2; }
die()    { c_err "$*"; exit 1; }

run() {
  if [[ "$DRY_RUN" == "yes" ]]; then printf '   $ %s\n' "$*"; else eval "$@"; fi
}

need_root() { [[ "$(id -u)" == "0" ]] || die "запустите от root (sudo ./${INSTALLER})"; }

# заглушки хуков — издание переопределяет те, что ему нужны
edition_defaults()  { :; }
edition_usage()     { :; }
edition_parse_arg() { return 1; }
edition_detect()    { :; }
edition_prepare()   { :; }
edition_preflight() { :; }
edition_summary()   { :; }

# ------------------------------------------------------------ OS detection
detect_os() {
  [[ -r /etc/os-release ]] || die "не найден /etc/os-release — неизвестный дистрибутив"
  . /etc/os-release
  OS_ID="${ID:-unknown}"
  OS_VER="${VERSION_ID:-0}"
  OS_MAJOR="${OS_VER%%.*}"
  case "$OS_ID" in
    centos|rhel|almalinux|rocky|ol|sangoma|fedora) OS_FAMILY="rhel";;
    debian|ubuntu|raspbian|linuxmint) OS_FAMILY="debian";;
    *) OS_FAMILY="${ID_LIKE:-unknown}";
       [[ "$OS_FAMILY" == *rhel* ]] && OS_FAMILY="rhel"
       [[ "$OS_FAMILY" == *debian* ]] && OS_FAMILY="debian";;
  esac
  [[ "$OS_FAMILY" == "rhel" || "$OS_FAMILY" == "debian" ]] || \
    die "неподдерживаемый дистрибутив: $OS_ID $OS_VER"
  if [[ "$OS_FAMILY" == "rhel" ]]; then
    PKG=$(command -v dnf >/dev/null 2>&1 && echo dnf || echo yum)
    NODESOURCE="rpm"
  else
    PKG="apt-get"
    NODESOURCE="deb"
  fi
  c_ok "система: $OS_ID $OS_VER (${OS_FAMILY}, $PKG)"
}

# ----------------------------------------------------------- FreePBX detect
# Доступ к БД берём из конфигов АТС, чтобы установка не требовала ручного ввода:
#   /etc/freepbx.conf            AMPDBUSER/PASS/HOST/NAME, иногда CDRDBNAME
#   /etc/amportal.conf           то же самое в старых сборках (FreePBX <= 12, SNG7)
#   freepbx_settings             самое надёжное место для имени базы CDR
#   /etc/asterisk/cdr_mysql.conf отдельная учётка, если CDR пишется напрямую
#   /etc/odbc.ini                имя базы, если CDR пишется через ODBC

# «ключ = значение» из ini/conf без секций (amportal.conf, cdr_mysql.conf)
ini_get() {
  local file="$1" key="$2"
  [[ -r "$file" ]] || return 0
  sed -n "s/^[[:space:]]*${key}[[:space:]]*=>\{0,1\}[[:space:]]*//Ip" "$file" \
    | head -1 | sed 's/[";]*$//; s/^"//; s/[[:space:]]*$//'
}

read_freepbx_conf() {
  local f=/etc/freepbx.conf u p h db cdr
  [[ -r "$f" ]] || return 1
  if command -v php >/dev/null 2>&1; then
    local dump
    dump=$(php -r "include '$f';
      foreach (['AMPDBUSER','AMPDBPASS','AMPDBHOST','AMPDBNAME','CDRDBNAME'] as \$k)
        echo \$k, '=', isset(\$amp_conf[\$k]) ? \$amp_conf[\$k] : '', \"\n\";" 2>/dev/null)
    u=$(sed -n 's/^AMPDBUSER=//p' <<<"$dump")
    p=$(sed -n 's/^AMPDBPASS=//p' <<<"$dump")
    h=$(sed -n 's/^AMPDBHOST=//p' <<<"$dump")
    db=$(sed -n 's/^AMPDBNAME=//p' <<<"$dump")
    cdr=$(sed -n 's/^CDRDBNAME=//p' <<<"$dump")
  else
    u=$(grep -o "AMPDBUSER'\][^;]*" "$f" | head -1 | cut -d"'" -f3)
    p=$(grep -o "AMPDBPASS'\][^;]*" "$f" | head -1 | cut -d"'" -f3)
    h=$(grep -o "AMPDBHOST'\][^;]*" "$f" | head -1 | cut -d"'" -f3)
    db=$(grep -o "AMPDBNAME'\][^;]*" "$f" | head -1 | cut -d"'" -f3)
    cdr=$(grep -o "CDRDBNAME'\][^;]*" "$f" | head -1 | cut -d"'" -f3)
  fi
  [[ -n "$u" ]] && FPBX_DB_USER="$u"
  [[ -n "$p" ]] && FPBX_DB_PASS="$p"
  [[ -n "$h" ]] && FPBX_DB_HOST="$h"
  [[ -n "$db" ]] && FPBX_DB_NAME="$db"
  [[ -n "$cdr" ]] && FPBX_CDR_NAME="$cdr"
  FPBX_SOURCE="/etc/freepbx.conf"
  return 0
}

read_amportal_conf() {
  local f=/etc/amportal.conf u p h db cdr
  [[ -r "$f" ]] || return 0
  u=$(ini_get "$f" AMPDBUSER); p=$(ini_get "$f" AMPDBPASS)
  h=$(ini_get "$f" AMPDBHOST); db=$(ini_get "$f" AMPDBNAME); cdr=$(ini_get "$f" CDRDBNAME)
  [[ -z "$FPBX_DB_USER" && -n "$u" ]] && FPBX_DB_USER="$u"
  [[ -z "$FPBX_DB_PASS" && -n "$p" ]] && FPBX_DB_PASS="$p"
  [[ -z "$FPBX_DB_HOST" && -n "$h" ]] && FPBX_DB_HOST="$h"
  [[ -z "$FPBX_DB_NAME" && -n "$db" ]] && FPBX_DB_NAME="$db"
  [[ -z "$FPBX_CDR_NAME" && -n "$cdr" ]] && FPBX_CDR_NAME="$cdr"
  [[ -n "$u$p$db" ]] && FPBX_SOURCE="${FPBX_SOURCE:-/etc/amportal.conf}"
  return 0
}

# CDR может писаться мимо FreePBX — своей учёткой (cdr_mysql.conf) или через ODBC
read_cdr_backend_conf() {
  local f=/etc/asterisk/cdr_mysql.conf db
  if [[ -r "$f" ]]; then
    db=$(ini_get "$f" dbname)
    [[ -n "$db" ]] && CDR_DB_NAME="$db"
    CDR_DB_USER=$(ini_get "$f" user)
    CDR_DB_PASS=$(ini_get "$f" password)
    local h; h=$(ini_get "$f" hostname)
    [[ -n "$h" ]] && CDR_DB_HOST="$h"
    [[ -n "$db" ]] && CDR_SOURCE="$f"
  fi
  # ODBC: cdr_adaptive_odbc.conf -> connection=DSN -> /etc/odbc.ini -> Database=
  local a=/etc/asterisk/cdr_adaptive_odbc.conf dsn
  if [[ -z "$CDR_DB_NAME" && -r "$a" ]]; then
    dsn=$(ini_get "$a" connection)
    if [[ -n "$dsn" && -r /etc/odbc.ini ]]; then
      db=$(sed -n "/^\[$dsn\]/,/^\[/p" /etc/odbc.ini | sed -n 's/^[[:space:]]*Database[[:space:]]*=[[:space:]]*//Ip' | head -1)
      [[ -n "$db" ]] && { CDR_DB_NAME="$db"; CDR_SOURCE="/etc/odbc.ini (DSN ${dsn})"; }
    fi
  fi
}

# имя базы CDR, записанное в настройках FreePBX (самый достоверный источник)
read_cdrdbname_from_settings() {
  [[ -n "$FPBX_DB_USER" && -n "$FPBX_DB_NAME" ]] || return 0
  local v
  v=$(mysql -h "${FPBX_DB_HOST:-localhost}" -u "$FPBX_DB_USER" -p"$FPBX_DB_PASS" -N -B \
        -e "SELECT value FROM \`${FPBX_DB_NAME}\`.freepbx_settings WHERE keyword='CDRDBNAME' LIMIT 1" 2>/dev/null | head -1)
  [[ -n "$v" && "$v" != "NULL" ]] && FPBX_CDR_NAME="$v"
  return 0
}

detect_freepbx() {
  FREEPBX="no"
  read_freepbx_conf && FREEPBX="yes" || true
  read_amportal_conf || true
  [[ -n "$FPBX_DB_USER" ]] && FREEPBX="yes" || true
  read_cdr_backend_conf || true
  [[ -n "$FPBX_CDR_NAME" ]] || read_cdrdbname_from_settings || true

  if [[ "$FREEPBX" == "yes" ]]; then
    [[ -n "$FPBX_DB_HOST" && "$DB_HOST" == "127.0.0.1" ]] && DB_HOST="${FPBX_DB_HOST/localhost/127.0.0.1}"
    # приоритет: --db-name → CDRDBNAME → cdr_mysql/ODBC → asteriskcdrdb
    [[ -z "$DB_NAME" && -n "$FPBX_CDR_NAME" ]] && DB_NAME="$FPBX_CDR_NAME"
    [[ -z "$DB_NAME" && -n "$CDR_DB_NAME" ]] && DB_NAME="$CDR_DB_NAME"
    c_ok "обнаружен FreePBX (${FPBX_SOURCE:-конфиг АТС}), база CDR: ${DB_NAME:-asteriskcdrdb}"
  elif [[ -n "$CDR_DB_NAME" ]]; then
    [[ -z "$DB_NAME" ]] && DB_NAME="$CDR_DB_NAME"
    [[ -n "$CDR_DB_HOST" && "$DB_HOST" == "127.0.0.1" ]] && DB_HOST="${CDR_DB_HOST/localhost/127.0.0.1}"
    c_ok "база CDR определена по ${CDR_SOURCE}: ${DB_NAME}"
  fi
  [[ -z "$DB_NAME" ]] && DB_NAME="asteriskcdrdb"
  if [[ -z "$REC_ROOT" ]]; then
    for d in /var/spool/asterisk/monitor /var/spool/asterisk/recordings; do
      [[ -d "$d" ]] && { REC_ROOT="$d"; break; }
    done
    REC_ROOT="${REC_ROOT:-/var/spool/asterisk/monitor}"
  fi
  if [[ -z "$RUN_USER" ]]; then
    id asterisk >/dev/null 2>&1 && RUN_USER="asterisk" || RUN_USER="root"
  fi
  if [[ -z "$PBX_TZ" ]]; then
    # каждая попытка может отсутствовать в старых системах — "|| true" обязателен,
    # иначе set -e прибивает установщик на первой же неудаче
    PBX_TZ=$(timedatectl show -p Timezone --value 2>/dev/null || true)
    [[ -z "$PBX_TZ" ]] && PBX_TZ=$(readlink -f /etc/localtime 2>/dev/null | sed 's|.*/zoneinfo/||' || true)
    [[ -z "$PBX_TZ" ]] && PBX_TZ=$(timedatectl 2>/dev/null | sed -n 's/.*[Tt]ime zone: *\([^ ]*\).*/\1/p' | head -1 || true)
    [[ -z "$PBX_TZ" ]] && PBX_TZ=$(cat /etc/timezone 2>/dev/null || true)
    [[ -z "$PBX_TZ" ]] && PBX_TZ=UTC
    true
  fi
}

# ------------------------------------------------------------------ Node.js
NODE_BIN=""

node_major_of() { "$1" -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0; }

# Node 18+ требует glibc >= 2.28: на CentOS 7 (2.17) и Ubuntu 18.04 (2.27)
# ставится только ветка ${NODE_LEGACY}, свежие туда физически не устанавливаются.
glibc_ver() { ldd --version 2>/dev/null | head -1 | grep -oE '[0-9]+\.[0-9]+' | head -1; }
glibc_at_least_228() {
  local v; v=$(glibc_ver)
  [[ -z "$v" ]] && return 0                      # не определили — считаем современной
  local maj="${v%%.*}" min="${v##*.}"
  (( maj > 2 || (maj == 2 && min >= 28) ))
}

# Ветка, которую ставим: --node-version → glibc → значение по умолчанию
node_branch() {
  if [[ -n "$NODE_WANT" ]]; then echo "$NODE_WANT"; return; fi
  if glibc_at_least_228; then echo "$NODE_DEFAULT"; else echo "$NODE_LEGACY"; fi
}

node_branch_eol() {
  local m="$1" e
  for e in $NODE_EOL; do [[ "$m" == "$e" ]] && return 0; done
  return 1
}
usable_by_run_user() { sudo -u "$RUN_USER" test -x "$1" 2>/dev/null; }

# Node в PATH у root и у сервисного пользователя может быть разным (nvm, SCL,
# старый /usr/bin/node из пакетов FreePBX). Ищем интерпретатор >= NODE_MIN, который
# реально сможет запустить сервис; если такой есть, но лежит в /root — копируем
# его в ${PREFIX}/runtime, ничего не меняя в системе.
resolve_node() {
  local cands=() n dist
  command -v node >/dev/null 2>&1 && cands+=("$(command -v node)")
  cands+=(/usr/local/bin/node /usr/bin/node "${PREFIX}/runtime/bin/node")
  for n in /root/.nvm/versions/node/*/bin/node /usr/local/n/versions/node/*/bin/node \
           /opt/rh/rh-nodejs*/root/usr/bin/node; do
    [[ -x "$n" ]] && cands+=("$n")
  done

  for n in "${cands[@]}"; do
    [[ -x "$n" ]] || continue
    [[ "$(node_major_of "$n")" -ge "$NODE_MIN" ]] || continue
    if usable_by_run_user "$n"; then
      NODE_BIN="$n"
      c_ok "Node.js $("$n" -v) → ${NODE_BIN}"
      return
    fi
  done

  for n in "${cands[@]}"; do
    [[ -x "$n" ]] || continue
    [[ "$(node_major_of "$n")" -ge "$NODE_MIN" ]] || continue
    dist="$(dirname "$(dirname "$n")")"
    c_info "Node.js $("$n" -v) недоступен пользователю ${RUN_USER} — копирую среду в ${PREFIX}/runtime"
    run "mkdir -p '${PREFIX}/runtime'"
    run "cp -a '${dist}/.' '${PREFIX}/runtime/'"
    NODE_BIN="${PREFIX}/runtime/bin/node"
    c_ok "Node.js → ${NODE_BIN}"
    return
  done

  die "не найден Node.js >= ${NODE_MIN}, доступный пользователю ${RUN_USER}"
}

node_major() { command -v node >/dev/null 2>&1 && node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0; }

install_node() {
  local have; have=$(node_major)
  local sysver=0
  [[ -x /usr/bin/node ]] && sysver=$(node_major_of /usr/bin/node) || true
  local best="$have"; [[ "$sysver" -gt "$best" ]] && best="$sysver"
  if [[ "$best" -ge "$NODE_MIN" ]]; then
    c_ok "Node.js $( [[ "$have" -ge "$NODE_MIN" ]] && node -v || /usr/bin/node -v ) уже установлен"
    # приложение работает, но ветка без обновлений безопасности — предупреждаем,
    # ничего не переустанавливая: обновление Node на боевой АТС решает владелец
    if node_branch_eol "$best"; then
      c_warn "ветка Node.js ${best}.x снята с поддержки — обновите до ${NODE_DEFAULT}.x:"
      c_warn "  curl -fsSL https://${NODESOURCE}.nodesource.com/setup_${NODE_DEFAULT}.x | bash - && ${PKG} install -y nodejs"
    fi
    return
  fi
  [[ "$DO_DEPS" == "yes" ]] || die "нужен Node.js >= ${NODE_MIN} (установка пакетов отключена)"

  local want; want=$(node_branch)
  if ! glibc_at_least_228 && [[ "$want" != "$NODE_LEGACY" ]]; then
    c_warn "glibc $(glibc_ver) < 2.28 — Node ${want}.x здесь не запустится, ставим ${NODE_LEGACY}.x"
    want="$NODE_LEGACY"
  fi
  c_info "ставим Node.js ${want}.x"
  node_branch_eol "$want" && \
    c_warn "ветка ${want}.x уже без обновлений безопасности — новее эта система не поддерживает"

  if [[ "$OS_FAMILY" == "rhel" ]]; then
    if [[ "$OS_MAJOR" -ge 8 ]] && $PKG -y module reset nodejs >/dev/null 2>&1; then
      run "$PKG -y module enable nodejs:${want}" || true
      run "$PKG -y install nodejs" || true
    fi
    if [[ "$(node_major)" -lt "$NODE_MIN" ]]; then
      run "curl -fsSL https://rpm.nodesource.com/setup_${want}.x | bash -"
      run "$PKG -y install nodejs"
    fi
  else
    run "$PKG update -qq" || true
    if [[ "$(node_major)" -lt "$NODE_MIN" ]]; then
      run "curl -fsSL https://deb.nodesource.com/setup_${want}.x | bash -"
      run "DEBIAN_FRONTEND=noninteractive $PKG install -y nodejs"
    fi
  fi
  [[ "$DRY_RUN" == "yes" ]] && return
  [[ "$(node_major)" -ge "$NODE_MIN" ]] || die "не удалось установить Node.js >= ${NODE_MIN}"
  c_ok "Node.js $(node -v)"
}

# Сервер БД: на чистой машине (Asterisk собран из исходников, FreePBX нет) его
# может не быть вовсе — тогда ставим MariaDB из репозитория дистрибутива.
db_server_installed() {
  command -v mysqld >/dev/null 2>&1 || command -v mariadbd >/dev/null 2>&1 \
    || systemctl list-unit-files 2>/dev/null | grep -qE '^(mariadb|mysql|mysqld)\.service'
}

db_server_running() {
  systemctl is-active --quiet mariadb 2>/dev/null \
    || systemctl is-active --quiet mysql 2>/dev/null \
    || systemctl is-active --quiet mysqld 2>/dev/null \
    || mysqladmin ping >/dev/null 2>&1
}

ensure_db_server() {
  # внешняя база — не наше дело
  [[ "$DB_HOST" == "127.0.0.1" || "$DB_HOST" == "localhost" ]] || return 0
  db_server_running && return 0

  if db_server_installed; then
    c_info "сервер БД установлен, но не запущен — запускаю"
    run "systemctl enable --now mariadb" || run "systemctl enable --now mysql" || true
  else
    if [[ "$DO_DB_SERVER" != "yes" || "$DO_DEPS" != "yes" ]]; then
      c_warn "сервера MariaDB/MySQL на машине нет, установка отключена — база должна быть внешней"
      return 0
    fi
    c_info "сервера БД нет — ставлю MariaDB"
    if [[ "$OS_FAMILY" == "rhel" ]]; then
      run "$PKG -y install mariadb-server"
    else
      run "DEBIAN_FRONTEND=noninteractive $PKG install -y mariadb-server"
    fi
    run "systemctl enable --now mariadb" || run "systemctl enable --now mysql" || true
  fi

  [[ "$DRY_RUN" == "yes" ]] && return 0
  local i
  for i in 1 2 3 4 5 6 7 8 9 10; do db_server_running && break; sleep 1; done
  if db_server_running; then
    c_ok "сервер БД: $(mysql -N -e 'SELECT VERSION()' 2>/dev/null | head -1 || echo 'запущен')"
  else
    c_warn "сервер БД не поднялся — проверьте: systemctl status mariadb"
  fi
}

install_prereqs() {
  [[ "$DO_DEPS" == "yes" ]] || return 0
  local pkgs=(curl tar)
  if [[ "$OS_FAMILY" == "rhel" ]]; then
    command -v mysql >/dev/null 2>&1 || pkgs+=(mariadb)
    run "$PKG -y install ${pkgs[*]}" || true
  else
    command -v mysql >/dev/null 2>&1 || pkgs+=(mariadb-client)
    run "DEBIAN_FRONTEND=noninteractive $PKG install -y ${pkgs[*]}" || true
  fi
}

# ---------------------------------------------------------------- database
ADMIN_MODE=""

mysql_admin() {
  case "$ADMIN_MODE" in
    root)    mysql -h "$DB_HOST" -P "$DB_PORT" -u "$DB_ROOT_USER" -p"$DB_ROOT_PASS" "$@";;
    socket)  mysql -u "$DB_ROOT_USER" "$@";;
    freepbx) mysql -h "$DB_HOST" -P "$DB_PORT" -u "$FPBX_DB_USER" -p"$FPBX_DB_PASS" "$@";;
    cdr)     mysql -h "$DB_HOST" -P "$DB_PORT" -u "$CDR_DB_USER" -p"$CDR_DB_PASS" "$@";;
    *)       return 1;;
  esac
}

# порядок: явный --db-root-* → root по сокету → учётка FreePBX
detect_db_admin() {
  if [[ -n "$DB_ROOT_PASS" ]]; then
    ADMIN_MODE=root
    mysql_admin -e "SELECT 1" >/dev/null 2>&1 && { c_ok "БД: доступ под ${DB_ROOT_USER}"; return; }
  fi
  ADMIN_MODE=socket
  mysql_admin -e "SELECT 1" >/dev/null 2>&1 && { c_ok "БД: доступ под ${DB_ROOT_USER} (сокет)"; return; }
  if [[ -n "${FPBX_DB_USER:-}" ]]; then
    ADMIN_MODE=freepbx
    mysql_admin -e "SELECT 1" >/dev/null 2>&1 && { c_ok "БД: доступ под учёткой FreePBX (${FPBX_DB_USER})"; return; }
  fi
  if [[ -n "${CDR_DB_USER:-}" ]]; then
    ADMIN_MODE=cdr
    mysql_admin -e "SELECT 1" >/dev/null 2>&1 && { c_ok "БД: доступ под учёткой CDR (${CDR_DB_USER})"; return; }
  fi
  ADMIN_MODE=""
}

# есть ли право создать отдельного пользователя БД
can_create_user() {
  mysql_admin -N -e "SHOW GRANTS FOR CURRENT_USER()" 2>/dev/null \
    | grep -qE "ALL PRIVILEGES ON \*\.\*|CREATE USER"
}

db_has_table() {
  mysql_admin -N -e "SELECT COUNT(*) FROM information_schema.tables
                     WHERE table_schema='${DB_NAME}' AND table_name='$1'" 2>/dev/null | grep -q '^1$'
}

setup_database() {
  [[ -n "$DB_PASS" ]] || DB_PASS="$(head -c 18 /dev/urandom | base64 | tr -d '/+=' | head -c 20)"

  if [[ "$DRY_RUN" == "yes" ]]; then
    printf '   $ mysql < (создание таблиц приложения, пользователя %s и прав на %s)\n' "$DB_USER" "$DB_NAME"
    return
  fi

  detect_db_admin
  [[ -n "$ADMIN_MODE" ]] || die \
    "нет доступа к MariaDB/MySQL. Укажите --db-root-user/--db-root-pass"

  DB_VERSION=$(mysql_admin -N -e "SELECT VERSION()" 2>/dev/null | head -1 || true)
  c_ok "сервер БД: ${DB_VERSION}"

  mysql_admin -e "SHOW DATABASES LIKE '${DB_NAME}'" | grep -q "$DB_NAME" || {
    c_warn "база ${DB_NAME} не найдена — создаю (пустая статистика до первых звонков)"
    mysql_admin -e "CREATE DATABASE IF NOT EXISTS \`${DB_NAME}\`
                    CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"
  }

  # Таблицы приложения создаёт администратор — тогда сервисному пользователю
  # хватит прав только на них, без DDL на всю базу.
  mysql_admin "$DB_NAME" < "${PREFIX}/sql/schema.sql"
  mysql_admin "$DB_NAME" < "${PREFIX}/sql/auth.sql"
  c_ok "таблицы приложения созданы"

  if ! can_create_user; then
    [[ -n "${FPBX_DB_USER:-}" ]] || die \
      "нет прав на создание пользователя БД. Запустите с --db-root-user/--db-root-pass"
    c_warn "нет права CREATE USER — приложение будет использовать учётную запись FreePBX (${FPBX_DB_USER})"
    c_warn "если нужен отдельный пользователь БД, переустановите с --db-root-pass"
    DB_USER="$FPBX_DB_USER"
    DB_PASS="$FPBX_DB_PASS"
    c_ok "БД настроена (учётная запись FreePBX)"
    return
  fi

  local host_part="'${DB_USER}'@'localhost'"
  [[ "$DB_HOST" != "localhost" && "$DB_HOST" != "127.0.0.1" ]] && host_part="'${DB_USER}'@'%'"

  # MariaDB 5.5 (FreePBX/SNG7) не знает CREATE USER IF NOT EXISTS / ALTER USER
  local major minor
  major=$(echo "$DB_VERSION" | cut -d. -f1); minor=$(echo "$DB_VERSION" | cut -d. -f2)
  if [[ "$major" -ge 10 && "$minor" -ge 1 ]] || [[ "$major" -ge 11 ]]; then
    mysql_admin -e "CREATE USER IF NOT EXISTS ${host_part} IDENTIFIED BY '${DB_PASS}';
                    ALTER USER ${host_part} IDENTIFIED BY '${DB_PASS}';"
  else
    mysql_admin -e "GRANT USAGE ON *.* TO ${host_part} IDENTIFIED BY '${DB_PASS}';"
  fi

  local own="cdr_calls cdr_calls_state cdr_conferences cdr_conf_members cdrisk_users cdrisk_sessions cdrisk_audit"
  {
    echo "GRANT SELECT ON \`${DB_NAME}\`.* TO ${host_part};"
    for t in $own; do
      echo "GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, DROP, INDEX, ALTER ON \`${DB_NAME}\`.\`${t}\` TO ${host_part};"
    done
    # права на сырые таблицы — только те, что реально есть
    db_has_table cdr      && echo "GRANT UPDATE, DELETE, INDEX, ALTER ON \`${DB_NAME}\`.\`cdr\` TO ${host_part};"
    db_has_table cel      && echo "GRANT DELETE, INDEX, ALTER ON \`${DB_NAME}\`.\`cel\` TO ${host_part};"
    db_has_table queuelog && echo "GRANT SELECT, INSERT, UPDATE, DELETE ON \`${DB_NAME}\`.\`queuelog\` TO ${host_part};"
    echo "FLUSH PRIVILEGES;"
  } | mysql_admin

  c_ok "пользователь БД ${DB_USER} создан, права выданы на ${DB_NAME}"
}

# ------------------------------------------------------------------- files
install_files() {
  run "mkdir -p '${PREFIX}'"
  local items=(server.js package.json config.example.json lib bin public sql systemd README.md INSTALL.md)
  for i in "${items[@]}"; do
    [[ -e "${SRC_DIR}/${i}" ]] && run "cp -r '${SRC_DIR}/${i}' '${PREFIX}/'"
  done
  [[ -d "${SRC_DIR}/test" ]] && run "cp -r '${SRC_DIR}/test' '${PREFIX}/'"

  # зависимости: локальные → офлайн-архив → npm
  if [[ -d "${SRC_DIR}/node_modules" ]]; then
    run "cp -r '${SRC_DIR}/node_modules' '${PREFIX}/'"
    c_ok "зависимости скопированы из дистрибутива"
  elif [[ -f "${SRC_DIR}/vendor/node_modules.tar.gz" ]]; then
    run "tar -xzf '${SRC_DIR}/vendor/node_modules.tar.gz' -C '${PREFIX}'"
    c_ok "зависимости распакованы из vendor/node_modules.tar.gz"
  else
    c_info "npm install (нужен доступ в интернет)"
    run "cd '${PREFIX}' && npm install --omit=dev --no-audit --no-fund"
  fi
}

write_config() {
  local cfg="${PREFIX}/config.json"
  if [[ -f "$cfg" ]]; then
    c_warn "config.json уже есть — оставляю как есть (новый: ${cfg}.new)"
    cfg="${cfg}.new"
  fi
  if [[ "$DRY_RUN" == "yes" ]]; then printf '   $ создать %s\n' "$cfg"; return; fi
  cat > "$cfg" <<JSON
{
  "http": { "host": "${BIND}", "port": ${PORT}, "basePath": "${BASE_PATH%/}" },
  "db": {
    "host": "${DB_HOST}", "port": ${DB_PORT},
    "user": "${DB_USER}", "password": "${DB_PASS}",
    "database": "${DB_NAME}", "connectionLimit": 8
  },
  "auth": { "sessionDays": 7 },
  "recordings": {
    "field": "recordingfile",
    "root": "${REC_ROOT}",
    "extraRoots": [],
    "paths": ["{root}/{Y}/{m}/{d}/{file}", "{root}/{file}"],
    "altExtensions": [".wav", ".mp3", ".WAV", ".gsm", ".ogg"]
  },
  "admin": { "maxPurge": 50000 },
  "ui": { "defaultLang": "ru", "defaultRange": "7d", "pageSize": 50, "title": "CDRisk" },
  "etl": { "overlapDays": 2 },
  "data": { "pbxTimezone": "${PBX_TZ}" },
  "dialplan": {
    "queueContexts": ["ext-queues"],
    "internalExtensionPattern": "^[0-9]{2,6}$",
    "localPrefixes": ["FMGL", "FMPR", "SIPTRANSFER"]
  }
}
JSON
  chmod 640 "$cfg"
  c_ok "конфигурация: $cfg"
}

set_permissions() {
  run "chown -R ${RUN_USER}:${RUN_USER} '${PREFIX}'"
  run "chmod 750 '${PREFIX}'"
  [[ -f "${PREFIX}/config.json" ]] && run "chmod 640 '${PREFIX}/config.json'"
}

# Как этот Asterisk хранит нелатинские имена (двойная кодировка встречается
# на большинстве FreePBX) — пишем результат в config.json.
detect_charset() {
  [[ "$DRY_RUN" == "yes" ]] && { printf '   $ определение кодировки БД\n'; return; }
  [[ -x "$NODE_BIN" ]] || return 0
  local cfg="${PREFIX}/config.json"
  [[ -f "$cfg" ]] || return 0
  ( cd "$PREFIX" && "$NODE_BIN" bin/detect-charset.js --write 2>&1 | sed 's/^/   /' ) || \
    c_warn "не удалось определить кодировку — при кракозябрах в именах см. INSTALL.md"
}

# ----------------------------------------------------------------- systemd
install_systemd() {
  local unit="/etc/systemd/system/${SERVICE}.service"
  local etl="/etc/systemd/system/${SERVICE}-etl"
  if [[ "$DRY_RUN" == "yes" ]]; then
    printf '   $ создать %s, %s.service, %s.timer\n' "$unit" "$etl" "$etl"; return
  fi
  cat > "$unit" <<UNIT
[Unit]
Description=CDRisk — Asterisk CDR/CEL web statistics
After=network.target mariadb.service mysqld.service
Wants=mariadb.service

[Service]
Type=simple
User=${RUN_USER}
Group=${RUN_USER}
WorkingDirectory=${PREFIX}
ExecStart=${NODE_BIN} server.js
Restart=on-failure
RestartSec=3
Environment=NODE_ENV=production
SyslogIdentifier=${SERVICE}
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=${PREFIX} ${REC_ROOT}

[Install]
WantedBy=multi-user.target
UNIT

  cat > "${etl}.service" <<UNIT
[Unit]
Description=CDRisk — пересчёт сводки звонков
After=mariadb.service mysqld.service

[Service]
Type=oneshot
User=${RUN_USER}
WorkingDirectory=${PREFIX}
ExecStart=${NODE_BIN} bin/etl.js
SyslogIdentifier=${SERVICE}-etl
UNIT

  cat > "${etl}.timer" <<UNIT
[Unit]
Description=Пересчёт сводки CDRisk каждые 5 минут

[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
AccuracySec=30s
Unit=${SERVICE}-etl.service

[Install]
WantedBy=timers.target
UNIT

  systemctl daemon-reload
  systemctl enable "${SERVICE}.service" >/dev/null 2>&1 || true
  systemctl enable "${SERVICE}-etl.timer" >/dev/null 2>&1 || true
  c_ok "systemd: ${SERVICE}.service + ${SERVICE}-etl.timer"
}

# --------------------------------------------------------------- webserver
pick_webserver() {
  [[ "$WEBSERVER" != "auto" ]] && return
  if systemctl is-active --quiet httpd 2>/dev/null || systemctl is-active --quiet apache2 2>/dev/null; then
    WEBSERVER="apache"
  elif systemctl is-active --quiet nginx 2>/dev/null; then
    WEBSERVER="nginx"
  elif command -v nginx >/dev/null 2>&1; then
    run "systemctl enable --now nginx" || true
    WEBSERVER="nginx"
  elif command -v httpd >/dev/null 2>&1 || command -v apache2 >/dev/null 2>&1; then
    run "systemctl enable --now httpd" || run "systemctl enable --now apache2" || true
    WEBSERVER="apache"
  elif [[ "$DO_DEPS" == "yes" && "$CHECK_ONLY" != "yes" ]]; then
    # на чистой машине веб-сервера нет вовсе — ставим nginx, иначе статистика
    # останется доступной только на 127.0.0.1
    c_info "веб-сервер не найден — ставлю nginx"
    if [[ "$OS_FAMILY" == "rhel" ]]; then
      run "$PKG -y install nginx" && WEBSERVER="nginx" || WEBSERVER="none"
    else
      run "DEBIAN_FRONTEND=noninteractive $PKG install -y nginx" && WEBSERVER="nginx" || WEBSERVER="none"
    fi
    [[ "$WEBSERVER" == "nginx" ]] && run "systemctl enable --now nginx" || true
  else
    WEBSERVER="none"
  fi
}

setup_nginx() {
  local snippet="/etc/nginx/conf.d/${SERVICE}.conf"
  if [[ "$DRY_RUN" == "yes" ]]; then printf '   $ создать %s\n' "$snippet"; return; fi
  cat > "$snippet" <<CONF
# CDRisk — статистика звонков. Подключите этот location в нужный server{}
# или используйте отдельный server-блок ниже.
server {
    listen 80;
    server_name ${SERVER_NAME};

    location ${BASE_PATH%/}/ {
        proxy_pass http://${BIND}:${PORT};
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 300s;
        client_max_body_size 2m;
    }
    location = ${BASE_PATH%/} { return 301 ${BASE_PATH%/}/; }
}
CONF
  nginx -t >/dev/null 2>&1 && systemctl reload nginx && c_ok "nginx: ${snippet}" || \
    c_warn "nginx: проверьте ${snippet} (nginx -t не прошёл или порт 80 занят)"
}

setup_apache() {
  local dir svc
  if [[ -d /etc/httpd/conf.d ]]; then dir=/etc/httpd/conf.d; svc=httpd
  else dir=/etc/apache2/conf-available; svc=apache2; fi
  local snippet="${dir}/${SERVICE}.conf"
  if [[ "$DRY_RUN" == "yes" ]]; then printf '   $ создать %s\n' "$snippet"; return; fi

  cat > "$snippet" <<CONF
# CDRisk — статистика звонков (обратный прокси на Node.js)
<IfModule mod_proxy.c>
    ProxyPreserveHost On
    ProxyPass        ${BASE_PATH%/}/ http://${BIND}:${PORT}${BASE_PATH%/}/
    ProxyPassReverse ${BASE_PATH%/}/ http://${BIND}:${PORT}${BASE_PATH%/}/
    RedirectMatch ^${BASE_PATH%/}\$ ${BASE_PATH%/}/
</IfModule>
CONF

  if [[ "$svc" == "apache2" ]]; then
    a2enmod proxy proxy_http >/dev/null 2>&1 || true
    a2enconf "${SERVICE}" >/dev/null 2>&1 || true
  fi
  # SELinux: разрешить httpd ходить в сеть (CentOS/FreePBX)
  if command -v getenforce >/dev/null 2>&1 && [[ "$(getenforce)" != "Disabled" ]]; then
    setsebool -P httpd_can_network_connect 1 >/dev/null 2>&1 || \
      c_warn "не удалось выставить SELinux httpd_can_network_connect"
  fi
  if apachectl configtest >/dev/null 2>&1; then
    systemctl reload "$svc" && c_ok "apache: ${snippet}"
  else
    c_warn "apache: проверьте ${snippet} (configtest не прошёл)"
  fi
}

# ---------------------------------------------------------------- preflight
# Занятый порт — самая частая мелочь, из-за которой установка ломается уже
# после копирования файлов. Если порт не задан явно, берём следующий свободный.
port_busy() {
  local p="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${p}\$"
  elif command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]${p}\$"
  else
    return 1
  fi
}

pick_port() {
  port_busy "$PORT" || return 0
  if [[ "$PORT_EXPLICIT" == "yes" ]]; then
    c_warn "порт ${PORT} занят — сервис может не запуститься"
    return 0
  fi
  local p
  for p in $(seq $((PORT + 1)) $((PORT + 20))); do
    if ! port_busy "$p"; then
      c_warn "порт ${PORT} занят, берём ${p}"
      PORT="$p"
      return 0
    fi
  done
  c_warn "свободный порт рядом с ${PORT} не найден"
}

# «Что мешает установке» одной командой: --check ничего не меняет в системе
preflight_report() {
  echo
  echo "─── проверка готовности ─────────────────────────────────────"
  if [[ "$FREEPBX" == "yes" ]]; then
    c_ok "FreePBX: доступ к БД из ${FPBX_SOURCE:-конфига АТС} (пользователь ${FPBX_DB_USER:-?})"
  else
    c_warn "FreePBX не обнаружен — доступ к БД определяется автоматически или задаётся флагами"
  fi

  detect_db_admin || true
  if [[ -z "$ADMIN_MODE" ]]; then
    if ! db_server_installed && [[ "$DO_DB_SERVER" == "yes" && "$DO_DEPS" == "yes" ]]; then
      c_info "сервера MariaDB/MySQL нет — установщик поставит mariadb-server"
    elif db_server_installed && ! db_server_running; then
      c_info "сервер БД установлен, но остановлен — установщик его запустит"
    else
      c_err "нет доступа к MariaDB/MySQL — укажите --db-root-user/--db-root-pass"
    fi
  else
    c_ok "БД ${DB_NAME} на ${DB_HOST}:${DB_PORT}, режим доступа: ${ADMIN_MODE}"
    local ver; ver=$(mysql_admin -N -e "SELECT VERSION()" 2>/dev/null | head -1 || true)
    [[ -n "$ver" ]] && c_info "версия сервера: ${ver}"
    # раскладка cdr: FreePBX и голый Asterisk отличаются именами колонок
    local cols
    cols=$(mysql_admin -N -B -e "SELECT GROUP_CONCAT(column_name) FROM information_schema.columns
           WHERE table_schema='${DB_NAME}' AND table_name='cdr'" 2>/dev/null | head -1 || true)
    if [[ -n "$cols" && "$cols" != "NULL" ]]; then
      local has_start has_call has_rec
      [[ ",$cols," == *",calldate,"* ]] && has_start=calldate || has_start=start
      [[ ",$cols," == *",linkedid,"* ]] && has_call=linkedid || has_call="uniqueid (Asterisk < 12)"
      if   [[ ",$cols," == *",recordingfile,"* ]]; then has_rec=recordingfile
      elif [[ ",$cols," == *",userfield,"*     ]]; then has_rec="userfield"
      else has_rec="нет колонки — записи недоступны"; fi
      c_ok "раскладка cdr: начало=${has_start}, звонок=${has_call}, запись=${has_rec}"
    fi
    local t
    for t in cdr cel queuelog cdr_calls; do
      if db_has_table "$t"; then
        local n
        n=$(mysql_admin -N -e "SELECT table_rows FROM information_schema.tables
             WHERE table_schema='${DB_NAME}' AND table_name='${t}'" 2>/dev/null | head -1 || true)
        c_ok "таблица ${t}: есть (~${n:-?} строк)"
      elif [[ "$t" == "cdr" ]]; then
        c_err "таблица cdr не найдена в ${DB_NAME} — проверьте --db-name"
      elif [[ "$t" == "cdr_calls" ]]; then
        c_info "сводка cdr_calls будет создана при установке"
      else
        c_warn "таблица ${t}: нет (раздел работает в урезанном виде)"
      fi
    done
  fi

  resolve_node >/dev/null 2>&1 || true
  if [[ -n "${NODE_BIN:-}" ]]; then
    local nmaj; nmaj=$(node_major_of "$NODE_BIN")
    if node_branch_eol "$nmaj"; then
      c_warn "Node.js $("$NODE_BIN" -v 2>/dev/null) — ветка снята с поддержки, рекомендуется ${NODE_DEFAULT}.x"
    else
      c_ok "Node.js: ${NODE_BIN} ($("$NODE_BIN" -v 2>/dev/null))"
    fi
  else
    c_warn "подходящего Node.js (>= ${NODE_MIN}) нет — установщик поставит $(node_branch).x"
  fi
  glibc_at_least_228 || c_info "glibc $(glibc_ver) — доступна только ветка Node ${NODE_LEGACY}.x"

  [[ -d "$REC_ROOT" ]] && c_ok "записи разговоров: ${REC_ROOT}" \
                       || c_warn "каталог записей ${REC_ROOT} не найден — прослушивание будет недоступно"
  port_busy "$PORT" && c_warn "порт ${PORT} занят (будет выбран следующий свободный)" \
                    || c_ok "порт ${PORT} свободен"
  pick_webserver
  if [[ "$WEBSERVER" == "none" ]]; then
    c_info "веб-сервера на машине нет — установщик поставит nginx"
  else
    c_ok "веб-сервер: ${WEBSERVER}"
  fi
  c_info "часовой пояс АТС: ${PBX_TZ}"
  edition_preflight
  echo "─────────────────────────────────────────────────────────────"
}

# -------------------------------------------------------------------- main
cdrisk_main() {
need_root
c_info "CDRisk ${VERSION}${EDITION_TITLE:+ · ${EDITION_TITLE}} — установка в ${PREFIX}"
detect_os
detect_freepbx
edition_detect

if [[ "$CHECK_ONLY" == "yes" ]]; then
  preflight_report
  exit 0
fi

if [[ "$UPGRADE" == "yes" ]]; then
  CFG="${PREFIX}/config.json"
  [[ -f "$CFG" ]] || die "не найден ${CFG} — это не обновление; запустите обычную установку"
  c_info "обновление ${PREFIX} (config.json, БД и учётные записи не трогаем)"

  install_files
  resolve_node
  set_permissions
  install_systemd

  # ALTER-миграции сводки живут в bin/etl.js — короткий прогон их применит
  if [[ "$DRY_RUN" == "no" ]]; then
    sudo -u "$RUN_USER" env HOME=/tmp "$NODE_BIN" "${PREFIX}/bin/etl.js" --days 1 --quiet \
      || c_warn "миграции/ETL завершились с ошибкой — запустите вручную: ${NODE_BIN} ${PREFIX}/bin/etl.js --days 1"
    systemctl daemon-reload
    systemctl restart "${SERVICE}.service"
    sleep 2
    if systemctl is-active --quiet "${SERVICE}.service"; then
      c_ok "сервис ${SERVICE} перезапущен — обновление завершено"
    else
      c_err "сервис не запустился — журнал: journalctl -u ${SERVICE} -n 50"
      exit 1
    fi
    [[ -f "${PREFIX}/config.json.new" ]] && \
      c_warn "появились новые параметры конфигурации: сравните ${PREFIX}/config.json.new"
  else
    c_ok "dry-run обновления завершён"
  fi
  exit 0
fi

pick_port
install_prereqs
ensure_db_server
install_node
install_files
resolve_node
edition_prepare
setup_database
write_config
detect_charset
set_permissions
install_systemd

pick_webserver
case "$WEBSERVER" in
  nginx) setup_nginx;;
  apache) setup_apache;;
  none) c_warn "веб-сервер не настроен — приложение доступно на ${BIND}:${PORT}";;
  *) die "неизвестный тип веб-сервера: ${WEBSERVER}";;
esac

if [[ "$DO_ETL" == "yes" && "$DRY_RUN" == "no" ]]; then
  if [[ "$ETL_DAYS" == "0" ]]; then
    c_info "строим сводку по всей истории — это может занять долго…"
    ETL_ARGS="--full"
  else
    c_info "строим сводку за последние ${ETL_DAYS} дн…"
    ETL_ARGS="--days ${ETL_DAYS}"
  fi
  # shellcheck disable=SC2086
  sudo -u "$RUN_USER" env HOME=/tmp "$NODE_BIN" "${PREFIX}/bin/etl.js" $ETL_ARGS || \
    c_warn "ETL завершился с ошибкой — запустите вручную: ${NODE_BIN} ${PREFIX}/bin/etl.js --days 7"
  [[ "$ETL_DAYS" != "0" ]] && c_info "чтобы досчитать более старые звонки: ${NODE_BIN} ${PREFIX}/bin/etl.js --since ГГГГ-ММ-ДД"
fi

if [[ "$DRY_RUN" == "yes" ]]; then
  c_ok "dry-run завершён"
  exit 0
fi

systemctl restart "${SERVICE}.service"
systemctl start "${SERVICE}-etl.timer" || true
sleep 2

if systemctl is-active --quiet "${SERVICE}.service"; then
  c_ok "сервис ${SERVICE} запущен"
else
  c_err "сервис не запустился — журнал: journalctl -u ${SERVICE} -n 50"
fi

ADMIN_FILE="${PREFIX}/.initial-admin-password"
echo
echo "─────────────────────────────────────────────────────────────"
c_ok "CDRisk установлен"
echo "  каталог:      ${PREFIX}"
echo "  сервис:       systemctl status ${SERVICE}"
echo "  база:         ${DB_NAME} (пользователь ${DB_USER})"
echo "  записи:       ${REC_ROOT}"
echo "  часовой пояс: ${PBX_TZ}"
if [[ "$WEBSERVER" == "none" ]]; then
  echo "  адрес:        http://${BIND}:${PORT}${BASE_PATH%/}/"
else
  echo "  адрес:        http(s)://<ваш-хост>${BASE_PATH%/}/"
fi
edition_summary
if [[ -f "$ADMIN_FILE" ]]; then
  echo
  echo "  первый вход:"
  sed 's/^/    /' "$ADMIN_FILE"
  echo "    (смените пароль после входа)"
fi
echo "─────────────────────────────────────────────────────────────"
}

