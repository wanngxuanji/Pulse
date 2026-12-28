#!/usr/bin/env bash
set -euo pipefail

# Deploys the built Pulse Premiere Pro CEP extension bundle on macOS.
# Supports:
#   --symlink            Symlink dist/cep instead of copying
#   --enable-debug-mode  Enable PlayerDebugMode=1 for com.adobe.CSXS.11 & 12
#   --skip-build         Skip 'pnpm --filter @pulse/premiere-cep-plugin build'

SYMLINK=0
ENABLE_DEBUG_MODE=0
SKIP_BUILD=0

usage() {
  cat <<'EOF'
Usage: dev-deploy-mac.sh [--symlink] [--enable-debug-mode] [--skip-build]

Options:
  --symlink            Symlink dist/cep into Adobe CEP extensions instead of copying
  --enable-debug-mode  Run 'defaults write' for com.adobe.CSXS.11 and com.adobe.CSXS.12 PlayerDebugMode 1
  --skip-build         Deploy the existing dist/cep bundle without running pnpm build
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --symlink)
      SYMLINK=1
      shift
      ;;
    --enable-debug-mode)
      ENABLE_DEBUG_MODE=1
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ -z "${HOME:-}" ]]; then
  echo "HOME environment variable is not set." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
REPO_ROOT="$(cd "${APP_DIR}/../.." && pwd)"

if [[ "${SKIP_BUILD}" -eq 0 ]]; then
  echo "Building @pulse/premiere-cep-plugin..."
  (
    cd "${REPO_ROOT}"
    pnpm --filter @pulse/premiere-cep-plugin build
  )
fi

SOURCE_DIR="${APP_DIR}/cep-plugin/dist/cep"
MANIFEST_PATH="${SOURCE_DIR}/CSXS/manifest.xml"
HOST_JSX_PATH="${SOURCE_DIR}/host/pulse-premiere-host.jsx"
RUNTIME_BUNDLE_PATH="${SOURCE_DIR}/panel-runtime.cjs"

if [[ ! -d "${SOURCE_DIR}" ]]; then
  echo "Built CEP bundle not found at '${SOURCE_DIR}'. Run 'pnpm --filter @pulse/premiere-cep-plugin build' first or omit --skip-build." >&2
  exit 1
fi
if [[ ! -f "${MANIFEST_PATH}" ]]; then
  echo "CEP manifest missing at '${MANIFEST_PATH}'. Run 'pnpm --filter @pulse/premiere-cep-plugin build' first." >&2
  exit 1
fi
if [[ ! -f "${HOST_JSX_PATH}" ]]; then
  echo "Premiere ES3 host bundle missing at '${HOST_JSX_PATH}'. Run 'pnpm --filter @pulse/premiere-cep-plugin build' first." >&2
  exit 1
fi
if [[ ! -f "${RUNTIME_BUNDLE_PATH}" ]]; then
  echo "CEP Node runtime bundle missing at '${RUNTIME_BUNDLE_PATH}'. Run 'pnpm --filter @pulse/premiere-cep-plugin build' first." >&2
  exit 1
fi

EXTENSIONS_ROOT="${HOME}/Library/Application Support/Adobe/CEP/extensions"
DEST_DIR="${EXTENSIONS_ROOT}/com.pulse.premiere"

mkdir -p "${EXTENSIONS_ROOT}"

if [[ -L "${DEST_DIR}" ]]; then
  rm "${DEST_DIR}"
elif [[ -e "${DEST_DIR}" ]]; then
  rm -rf "${DEST_DIR}"
fi

if [[ "${SYMLINK}" -eq 1 ]]; then
  ln -s "${SOURCE_DIR}" "${DEST_DIR}"
  echo "Symlinked '${DEST_DIR}' -> '${SOURCE_DIR}'"
else
  mkdir -p "${DEST_DIR}"
  cp -R "${SOURCE_DIR}/." "${DEST_DIR}/"
  echo "Copied '${SOURCE_DIR}' -> '${DEST_DIR}'"
fi

if [[ "${ENABLE_DEBUG_MODE}" -eq 1 ]]; then
  defaults write com.adobe.CSXS.11 PlayerDebugMode 1
  defaults write com.adobe.CSXS.12 PlayerDebugMode 1
  echo "Enabled PlayerDebugMode=1 for com.adobe.CSXS.11 and com.adobe.CSXS.12"
fi

echo ""
echo "Next steps:"
echo "  1. Restart Adobe Premiere Pro 2025 if it is already running."
echo "  2. Open Window > Extensions > Pulse — Premiere Pro."
echo "  3. Pair your MCP client from the Security tab (loopback 127.0.0.1:19421)."
