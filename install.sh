#!/usr/bin/env bash
#
# CDRisk — выбор издания.
#
# Начиная с версии 1.1 установщиков два, под разные АТС:
#   install-freepbx.sh   рядом с FreePBX: доступ к БД берётся из его конфигов,
#                        конфигурация АТС не трогается
#   install-asterisk.sh  чистый Asterisk: при необходимости сам настраивает
#                        запись CDR и CEL в MySQL через ODBC
#
# Этот файл оставлен для совместимости: он определяет систему и запускает
# нужное издание, передав ему все аргументы.
#
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

freepbx_present() {
  [[ -r /etc/freepbx.conf || -r /etc/amportal.conf ]]
}

if freepbx_present; then
  EDITION_SCRIPT="install-freepbx.sh"
  echo "• обнаружен FreePBX → ${EDITION_SCRIPT}"
else
  EDITION_SCRIPT="install-asterisk.sh"
  echo "• FreePBX не обнаружен → ${EDITION_SCRIPT} (чистый Asterisk)"
fi
echo "  запускайте издание напрямую, если определение неверно:"
echo "  sudo ./install-freepbx.sh | sudo ./install-asterisk.sh"
echo

[[ -x "${HERE}/${EDITION_SCRIPT}" ]] || chmod +x "${HERE}/${EDITION_SCRIPT}" 2>/dev/null || true
exec "${HERE}/${EDITION_SCRIPT}" "$@"
