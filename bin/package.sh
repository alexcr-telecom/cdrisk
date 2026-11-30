#!/usr/bin/env bash
#
# Собирает дистрибутив CDRisk для переноса на АТС — в том числе на машину без
# доступа в интернет (зависимости кладутся внутрь архива).
#
# Изданий два, и в архив кладётся только одно: свой установщик и своя
# инструкция, чтобы на АТС не приходилось выбирать.
#
#   ./bin/package.sh                        → оба архива
#   ./bin/package.sh --edition freepbx      → только cdrisk-freepbx-<версия>.tar.gz
#   ./bin/package.sh --edition asterisk     → только cdrisk-asterisk-<версия>.tar.gz
#   ./bin/package.sh --out /tmp             → каталог назначения
#   ./bin/package.sh --no-deps              → без node_modules (нужен npm на АТС)
#
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$PWD"
WITH_DEPS="yes"
EDITIONS=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT="$2"; shift 2;;
    --edition) EDITIONS="$2"; shift 2;;
    --no-deps) WITH_DEPS="no"; shift;;
    -h|--help) echo "использование: $0 [--edition freepbx|asterisk] [--out DIR] [--no-deps]"; exit 0;;
    *) echo "неизвестный параметр: $1" >&2; exit 2;;
  esac
done
[[ -n "$EDITIONS" ]] || EDITIONS="freepbx asterisk"

VERSION=$(node -pe "require('${SRC}/package.json').version" 2>/dev/null || echo "1.0.0")

# общее для обоих изданий
COMMON=(server.js package.json config.example.json lib bin public sql systemd test
        README.md uninstall.sh)

build_edition() {
  local edition="$1"
  local name="cdrisk-${edition}-${VERSION}"
  local tmp; tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" RETURN

  mkdir -p "${tmp}/${name}"
  for item in "${COMMON[@]}"; do
    [[ -e "${SRC}/${item}" ]] && cp -r "${SRC}/${item}" "${tmp}/${name}/"
  done

  # установщик и инструкция — только свои
  cp "${SRC}/install-${edition}.sh" "${tmp}/${name}/"
  mkdir -p "${tmp}/${name}/docs"
  cp "${SRC}/docs/INSTALL-$(echo "$edition" | tr '[:lower:]' '[:upper:]').md" "${tmp}/${name}/INSTALL.md"
  rm -rf "${tmp}/${name}/docs"

  chmod +x "${tmp}/${name}/install-${edition}.sh" "${tmp}/${name}/uninstall.sh" \
           "${tmp}/${name}"/bin/*.sh 2>/dev/null || true

  # конфигурация не переносится: пароли БД у каждой установки свои
  rm -f "${tmp}/${name}/config.json" "${tmp}/${name}/.initial-admin-password"

  if [[ "$WITH_DEPS" == "yes" && -d "${SRC}/node_modules" ]]; then
    mkdir -p "${tmp}/${name}/vendor"
    tar -czf "${tmp}/${name}/vendor/node_modules.tar.gz" -C "${SRC}" node_modules
  fi

  mkdir -p "$OUT"
  tar -czf "${OUT}/${name}.tar.gz" -C "$tmp" "$name"
  echo "✓ ${OUT}/${name}.tar.gz ($(du -h "${OUT}/${name}.tar.gz" | cut -f1))"
  echo "    tar -xzf ${name}.tar.gz && cd ${name} && sudo ./install-${edition}.sh"
}

for e in $EDITIONS; do
  case "$e" in
    freepbx|asterisk) build_edition "$e";;
    *) echo "неизвестное издание: $e (freepbx | asterisk)" >&2; exit 2;;
  esac
done
