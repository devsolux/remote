#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"
case "${1:-check}" in
  check) [ "$#" -le 1 ] || exit 2; exec npm run check ;;
  build) [ "$#" -eq 1 ] || exit 2; exec npm run build ;;
  doctor) [ "$#" -eq 1 ] || exit 2; exec node scripts/doctor.mjs ;;
  pack) [ "$#" -eq 1 ] || exit 2; exec npm run pack:release ;;
  *) printf '%s\n' 'Usage: ./remote.sh check|build|doctor|pack' >&2; exit 2 ;;
esac
