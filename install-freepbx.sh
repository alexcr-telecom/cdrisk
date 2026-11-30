#!/usr/bin/env bash
#
# CDRisk — установка рядом с FreePBX.
#
# Доступ к базе CDR берётся из конфигов FreePBX, конфигурация самой АТС не
# трогается: ни диалплан, ни cdr_*, ни cel_* — FreePBX настроил запись CDR сам,
# и переписывать её из установщика нельзя.
#
#   sudo ./install-freepbx.sh            установка со значениями по умолчанию
#   sudo ./install-freepbx.sh --check    проверить готовность, ничего не меняя
#   sudo ./install-freepbx.sh --upgrade  обновить установленную копию
#   sudo ./install-freepbx.sh --help     все параметры
#
EDITION="freepbx"
EDITION_TITLE="FreePBX"
INSTALLER="install-freepbx.sh"

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/install-common.sh
. "${HERE}/lib/install-common.sh"

# На FreePBX сервис логично крутить от пользователя asterisk, а записи лежат
# там, где их оставляет FreePBX.
# Пользователь сервиса выбирается общей частью: asterisk, если он есть в
# системе, иначе root. Здесь ничего не навязываем — иначе на машине без
# пользователя asterisk установка падает на chown.
edition_defaults() { :; }

edition_usage() {
  printf '%s\n' \
    '' \
    '  Издание FreePBX:' \
    '    доступ к БД читается из /etc/freepbx.conf, /etc/amportal.conf и' \
    '    настройки CDRDBNAME; конфигурация Asterisk и FreePBX не изменяется.'
}

# FreePBX обязателен: если его нет, человек почти наверняка взял не тот скрипт.
edition_detect() {
  if [[ "$FREEPBX" != "yes" ]]; then
    c_warn "FreePBX на этой машине не обнаружен (нет /etc/freepbx.conf и /etc/amportal.conf)"
    c_warn "для чистого Asterisk есть отдельный установщик: sudo ./install-asterisk.sh"
    if [[ "$ASSUME_YES" != "yes" && "$CHECK_ONLY" != "yes" && "$DRY_RUN" != "yes" ]]; then
      read -r -p "Всё равно продолжить установку в режиме FreePBX? [y/N] " a
      [[ "$a" == "y" || "$a" == "Y" ]] || die "установка прервана"
    fi
  fi
}

edition_preflight() {
  if [[ "$FREEPBX" == "yes" ]]; then
    c_ok "конфигурация Asterisk/FreePBX не изменяется — только своя база и сервис"
  else
    c_warn "это издание рассчитано на FreePBX; для чистого Asterisk — install-asterisk.sh"
  fi
}

edition_summary() {
  echo "  издание:      FreePBX (конфигурация АТС не изменялась)"
}

parse_args "$@"
edition_defaults
cdrisk_main
