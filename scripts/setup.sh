#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

log() { printf '[setup] %s\n' "$*"; }
warn() { printf '[setup] WARNING: %s\n' "$*" >&2; }
die() { printf '[setup] ERROR: %s\n' "$*" >&2; exit 1; }

for cmd in docker openssl curl; do
  command -v "${cmd}" >/dev/null 2>&1 || die "Missing required command: ${cmd}"
done
docker compose version >/dev/null 2>&1 || die "Docker Compose plugin is required ('docker compose')."

mkdir -p bridge/keys bridge/data proxy-certs
chmod 700 bridge/keys bridge/data

if [[ ! -f .env ]]; then
  cp .env.example .env
  chmod 600 .env
  log "Created .env from .env.example"
fi

USER_UID="$(id -u)"
USER_GID="$(id -g)"
sed -i "s/^PUID=.*/PUID=${USER_UID}/" .env
sed -i "s/^PGID=.*/PGID=${USER_GID}/" .env

# Auto-detect host timezone if .env still uses UTC placeholder
if grep -q '^TZ=UTC$' .env && [[ -f /etc/timezone ]]; then
  HOST_TZ="$(tr -d '[:space:]' < /etc/timezone)"
  if [[ -n "${HOST_TZ}" ]]; then
    sed -i "s|^TZ=.*|TZ=${HOST_TZ}|" .env
  fi
fi

# Auto-detect primary LAN IPv4 if .env still uses 192.168.1.100 placeholder
if grep -q '^BRIDGE_ADVERTISE_HOST=192\.168\.1\.100$' .env; then
  DETECTED_IP=""
  if command -v ip >/dev/null 2>&1; then
    DETECTED_IP="$(ip route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="src") {print $(i+1); exit}}' || true)"
  fi
  if [[ -z "${DETECTED_IP}" ]] && command -v hostname >/dev/null 2>&1; then
    DETECTED_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  fi
  if [[ -n "${DETECTED_IP}" ]]; then
    sed -i "s/^BRIDGE_ADVERTISE_HOST=.*/BRIDGE_ADVERTISE_HOST=${DETECTED_IP}/" .env
    log "Auto-detected LAN IPv4: BRIDGE_ADVERTISE_HOST=${DETECTED_IP}"
  fi
fi

# 1. Generate local TLS keypair for tesla-http-proxy (secp384r1, distinct from P-256 command key)
if [[ ! -f proxy-certs/tls-key.pem || ! -f proxy-certs/tls-cert.pem ]]; then
  log "Generating secp384r1 TLS keypair for local tesla-http-proxy..."
  openssl req -x509 -nodes -newkey ec \
    -pkeyopt ec_paramgen_curve:secp384r1 \
    -pkeyopt ec_param_enc:named_curve \
    -subj '/CN=localhost' \
    -keyout proxy-certs/tls-key.pem \
    -out proxy-certs/tls-cert.pem \
    -sha256 -days 3650 \
    -addext 'subjectAltName = DNS:localhost, DNS:tesla-proxy, IP:127.0.0.1' \
    -addext 'extendedKeyUsage = serverAuth' \
    -addext 'keyUsage = digitalSignature, keyCertSign, keyAgreement' \
    >/dev/null 2>&1
  chmod 600 proxy-certs/tls-key.pem
  chmod 644 proxy-certs/tls-cert.pem
  log "Generated proxy-certs/tls-key.pem and proxy-certs/tls-cert.pem"
else
  chmod 600 proxy-certs/tls-key.pem
  chmod 644 proxy-certs/tls-cert.pem
  log "Existing proxy TLS certificates found in proxy-certs/"
fi

# 2. Generate Tesla EC P-256 virtual key pair if not present yet
if [[ ! -f bridge/keys/private-key.pem ]]; then
  log "Generating fresh Tesla EC P-256 (prime256v1) key pair in bridge/keys/..."
  openssl ecparam -name prime256v1 -genkey -noout -out bridge/keys/private-key.pem
  chmod 600 bridge/keys/private-key.pem
  openssl ec -in bridge/keys/private-key.pem -pubout -out bridge/keys/com.tesla.3p.public-key.pem >/dev/null 2>&1
  chmod 644 bridge/keys/com.tesla.3p.public-key.pem
  log "Generated bridge/keys/private-key.pem and bridge/keys/com.tesla.3p.public-key.pem"
else
  chmod 600 bridge/keys/private-key.pem
  if [[ ! -f bridge/keys/com.tesla.3p.public-key.pem ]]; then
    openssl ec -in bridge/keys/private-key.pem -pubout -out bridge/keys/com.tesla.3p.public-key.pem >/dev/null 2>&1
    chmod 644 bridge/keys/com.tesla.3p.public-key.pem
  fi
  log "Existing Tesla EC P-256 private key found at bridge/keys/private-key.pem"
fi

# shellcheck disable=SC1091
set -a
source .env
set +a

KEY_LIVE=false
if [[ -n "${TESLA_DOMAIN:-}" && "${TESLA_DOMAIN}" != "your-username.github.io" && "${TESLA_DOMAIN}" != "example.github.io" ]]; then
  PUBLIC_KEY_URL="https://${TESLA_DOMAIN}/.well-known/appspecific/com.tesla.3p.public-key.pem"
  DERIVED_PUB="$(openssl ec -in bridge/keys/private-key.pem -pubout 2>/dev/null || true)"
  LIVE_PUB="$(curl -fsS "${PUBLIC_KEY_URL}" 2>/dev/null || true)"
  if [[ -n "${LIVE_PUB}" ]]; then
    if diff -u <(printf '%s\n' "${DERIVED_PUB}") <(printf '%s\n' "${LIVE_PUB}") >/dev/null 2>&1; then
      KEY_LIVE=true
      log "Verified live public key matches ${PUBLIC_KEY_URL}"
    else
      warn "Public key at ${PUBLIC_KEY_URL} does NOT match bridge/keys/private-key.pem!"
    fi
  else
    warn "Public key not reachable yet at ${PUBLIC_KEY_URL}"
  fi
fi

CREDS_OK=true
if [[ -z "${TESLA_CLIENT_ID:-}" || -z "${TESLA_CLIENT_SECRET:-}" ]]; then
  CREDS_OK=false
fi

echo
log "Public key to publish at https://<TESLA_DOMAIN>/.well-known/appspecific/com.tesla.3p.public-key.pem:"
echo "----------------------------------------------------------------"
cat bridge/keys/com.tesla.3p.public-key.pem
echo "----------------------------------------------------------------"
echo "(Remember to include an empty .nojekyll file at the root if hosting on GitHub Pages!)"
echo
log "Configuration summary:"
echo "  LAN bridge URL:     http://${BRIDGE_ADVERTISE_HOST:-127.0.0.1}:${BRIDGE_PORT:-8787}"
echo "  TESLA_DOMAIN:       ${TESLA_DOMAIN:-unset} (live match: ${KEY_LIVE})"
echo "  Tesla credentials:  ${CREDS_OK}"
echo
cat <<'EOF'
Next steps:
  1. Edit .env and set TESLA_DOMAIN, TESLA_CLIENT_ID, TESLA_CLIENT_SECRET, and TESLA_REDIRECT_URI
     (wrap TESLA_CLIENT_SECRET in single quotes '...' if it contains '$' or '!').
  2. Publish bridge/keys/com.tesla.3p.public-key.pem to your domain and re-run ./scripts/setup.sh to verify.
  3. Build and register your domain with Tesla (one-time):
       docker compose build
       docker compose run --rm --no-deps tesla-bridge npm run register
  4. Sign in with Tesla OAuth (one-time) and start the stack:
       docker compose run --rm --no-deps -it tesla-bridge npm run auth
       docker compose up -d
  5. Pair your virtual key on your phone:
       https://tesla.com/_ak/<YOUR_TESLA_DOMAIN>
EOF
