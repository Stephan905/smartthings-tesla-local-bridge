#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
DRIVER_DIR="${REPO_ROOT}/edge-driver"
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "${STAGE_DIR}"' EXIT

die() { printf '[deploy-edge] ERROR: %s\n' "$*" >&2; exit 1; }

command -v smartthings >/dev/null 2>&1 || die "SmartThings CLI ('smartthings') not found on PATH. Install from https://github.com/SmartThingsCommunity/smartthings-cli"

cp "${DRIVER_DIR}/config.yml" "${STAGE_DIR}/"
cp -r "${DRIVER_DIR}/profiles" "${DRIVER_DIR}/src" "${STAGE_DIR}/"

CHANNEL_ID="${SMARTTHINGS_CHANNEL_ID:-${1:-}}"
HUB_ID="${SMARTTHINGS_HUB_ID:-${2:-}}"

if [[ -n "${CHANNEL_ID}" && -n "${HUB_ID}" ]]; then
  DRIVER_ID="$(smartthings edge:drivers:package "${STAGE_DIR}" --json | node -e "const d = JSON.parse(require('fs').readFileSync(0,'utf8')); console.log(d.driverId)")"
  echo "[deploy-edge] Packaged driverId=${DRIVER_ID}"
  smartthings edge:channels:assign "${DRIVER_ID}" --channel "${CHANNEL_ID}"
  smartthings edge:drivers:install "${DRIVER_ID}" --channel "${CHANNEL_ID}" --hub "${HUB_ID}"
else
  echo "[deploy-edge] Launching interactive SmartThings Edge packager..."
  smartthings edge:drivers:package "${STAGE_DIR}" -I
fi
