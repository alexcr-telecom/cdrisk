#!/usr/bin/env bash
#
# Собирает дистрибутив CDRisk для переноса на АТС — в том числе на машину без
# доступа в интернет (зависимости кладутся внутрь архива).
#
#   ./bin/package.sh                 → cdrisk-<версия>.tar.gz в текущем каталоге
#   ./bin/package.sh --out /tmp      → каталог назначения
#   ./bin/package.sh --no-deps       → без node_modules (нужен npm на целевой машине)
#
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$PWD"
WITH_DEPS="yes"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT="$2"; shift 2;;
    --no-deps) WITH_DEPS="no"; shift;;
    -h|--help) echo "использование: $0 [--out DIR] [--no-deps]"; exit 0;;
    *) echo "неизвестный параметр: $1" >&2; exit 2;;
  esac
done

VERSION=$(node -pe "require('${SRC}/package.json').version" 2>/dev/null || echo "1.0.0")
NAME="cdrisk-${VERSION}"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "${TMP}/${NAME}"
for item in server.js package.json config.example.json lib bin public sql systemd test \
             README.md INSTALL.md install.sh uninstall.sh; do
  [[ -e "${SRC}/${item}" ]] && cp -r "${SRC}/${item}" "${TMP}/${NAME}/"
done
chmod +x "${TMP}/${NAME}"/{install.sh,uninstall.sh} "${TMP}/${NAME}"/bin/*.sh 2>/dev/null || true

# конфигурация не переносится: пароли БД у каждой установки свои
rm -f "${TMP}/${NAME}/config.json" "${TMP}/${NAME}/.initial-admin-password"

if [[ "$WITH_DEPS" == "yes" && -d "${SRC}/node_modules" ]]; then
  mkdir -p "${TMP}/${NAME}/vendor"
  tar -czf "${TMP}/${NAME}/vendor/node_modules.tar.gz" -C "${SRC}" node_modules
  echo "• зависимости упакованы ($(du -h "${TMP}/${NAME}/vendor/node_modules.tar.gz" | cut -f1))"
fi

mkdir -p "$OUT"
tar -czf "${OUT}/${NAME}.tar.gz" -C "$TMP" "$NAME"
echo "✓ ${OUT}/${NAME}.tar.gz ($(du -h "${OUT}/${NAME}.tar.gz" | cut -f1))"
echo
echo "На целевой машине:"
echo "  tar -xzf ${NAME}.tar.gz && cd ${NAME} && sudo ./install.sh"
