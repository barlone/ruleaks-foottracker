#!/bin/bash

# Перед остановкой открытые вкладки предупреждаются за 15 секунд (tools/announce-stop.ts).
#   ./service-restart.sh [секунд]   — другой срок
#   ./service-restart.sh now        — сразу, без предупреждения
# Ctrl+C во время отсчёта отменяет и предупреждение, и остановку.

cd "$(dirname "$(readlink -f "$0")")" || exit 1

if [ "${1:-}" != now ]; then
  node --import tsx apps/server/src/tools/announce-stop.ts "${1:-15}"
  # Не удалось предупредить (сервис уже стоит, старая версия) — причина напечатана, остановке это не мешает.
  [ $? -eq 130 ] && exit 130
fi

systemctl restart foottracker
