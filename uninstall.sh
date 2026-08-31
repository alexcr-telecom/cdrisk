#!/usr/bin/env bash
#
# CDRisk — удаление
#
#   ./uninstall.sh                 остановить и удалить сервис и файлы
#   ./uninstall.sh --keep-data     не трогать таблицы cdrisk_* и cdr_calls
#   ./uninstall.sh --prefix DIR --name NAME
#
set -euo pipefail

PREFIX="/opt/cdrisk"
SERVICE="cdrisk"
KEEP_DATA="no"
DB_ROOT_USER="root"
DB_ROOT_PASS=""
ASSUME_YES="no"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2;;
    --name) SERVICE="$2"; shift 2;;
    --keep-data) KEEP_DATA="yes"; shift;;
    --db-root-user) DB_ROOT_USER="$2"; shift 2;;
    --db-root-pass) DB_ROOT_PASS="$2"; shift 2;;
    -y|--yes) ASSUME_YES="yes"; shift;;
    -h|--help)
      echo "использование: $0 [--prefix DIR] [--name NAME] [--keep-data] [-y]"; exit 0;;
    *) echo "неизвестный параметр: $1" >&2; exit 2;;
  esac
done

[[ "$(id -u)" == "0" ]] || { echo "запустите от root" >&2; exit 1; }

if [[ "$ASSUME_YES" != "yes" ]]; then
  read -r -p "Удалить CDRisk (${SERVICE}, ${PREFIX})? [y/N] " a
  [[ "$a" =~ ^[Yy]$ ]] || exit 0
fi

for unit in "${SERVICE}.service" "${SERVICE}-etl.timer" "${SERVICE}-etl.service"; do
  systemctl stop "$unit" 2>/dev/null || true
  systemctl disable "$unit" 2>/dev/null || true
  rm -f "/etc/systemd/system/${unit}"
done
systemctl daemon-reload
echo "✓ сервисы удалены"

rm -f "/etc/nginx/conf.d/${SERVICE}.conf" \
      "/etc/httpd/conf.d/${SERVICE}.conf" \
      "/etc/apache2/conf-available/${SERVICE}.conf" \
      "/etc/apache2/conf-enabled/${SERVICE}.conf"
systemctl reload nginx 2>/dev/null || true
systemctl reload httpd 2>/dev/null || systemctl reload apache2 2>/dev/null || true
echo "✓ конфигурация веб-сервера удалена"

# данные приложения (сырые cdr/cel никогда не трогаем)
if [[ "$KEEP_DATA" == "no" && -f "${PREFIX}/config.json" ]]; then
  DB=$(node -pe "JSON.parse(require('fs').readFileSync('${PREFIX}/config.json','utf8')).db.database" 2>/dev/null || echo "")
  USER=$(node -pe "JSON.parse(require('fs').readFileSync('${PREFIX}/config.json','utf8')).db.user" 2>/dev/null || echo "")
  if [[ -n "$DB" ]]; then
    mysql_cmd=(mysql -u "$DB_ROOT_USER")
    [[ -n "$DB_ROOT_PASS" ]] && mysql_cmd=(mysql -u "$DB_ROOT_USER" -p"$DB_ROOT_PASS")
    "${mysql_cmd[@]}" "$DB" <<SQL 2>/dev/null && echo "✓ таблицы cdrisk_* и cdr_calls удалены из ${DB}" || \
      echo "! не удалось удалить таблицы — сделайте вручную"
DROP TABLE IF EXISTS cdrisk_sessions, cdrisk_audit, cdrisk_users, cdr_conf_members,
                     cdr_conferences, cdr_calls, cdr_calls_state;
SQL
    # DROP USER IF EXISTS нет в MariaDB 5.5 — просто игнорируем ошибку
    if [[ -n "$USER" ]]; then
      "${mysql_cmd[@]}" -e "DROP USER '${USER}'@'localhost';" 2>/dev/null || true
      "${mysql_cmd[@]}" -e "DROP USER '${USER}'@'127.0.0.1';" 2>/dev/null || true
      echo "✓ пользователь БД ${USER} удалён (если существовал)"
    fi
  fi
fi

rm -rf "$PREFIX"
echo "✓ каталог ${PREFIX} удалён"
echo
echo "Сырые таблицы cdr / cel / queuelog не тронуты."
