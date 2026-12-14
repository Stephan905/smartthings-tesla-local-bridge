# Architecture, Security & Troubleshooting Guide

## 1. How It Stays Sleep-Safe & Within Tesla's Free $10/Month Credit

Two things drain either a Tesla's battery or your monthly Tesla Fleet API developer credit:
1. Calling `/wake_up` on a sleeping car during background status polling.
2. Polling `vehicle_data` every few seconds around the clock.

`smartthings-tesla-local-bridge` prevents both by design:

- **Two-step sleep check (`VehicleManager.getVehicleState`):**
  On routine SmartThings polls (default every `300s` / 5 minutes, cached for `60s`), the bridge checks `/api/1/vehicles/:vin` first.
  - If the car reports `state: "asleep"` or `"offline"`, the bridge **stops immediately** — it does **not** call `/wake_up` and does **not** call `/vehicle_data`. Instead, it returns the last cached telemetry marked with `asleep: true, stale: true`.
  - The SmartThings Edge driver keeps the device marked **online** in SmartThings even while the car sleeps, so morning routines or *"Alexa, turn on Model Y"* remain clickable/triggerable at any hour.
- **Explicit wake on user command (`VehicleManager.executeCommand`):**
  Only when you actively press a button, run a SmartThings routine, or trigger a voice command does the bridge call `ensureAwake(vin)`, send the signed command via `tesla-http-proxy`, emit an immediate optimistic update back to SmartThings, and run **one** confirmation poll `15s` later (`POST_COMMAND_POLL_SECONDS=15`).

---

## 2. Security Architecture

- **Loopback-only Command Signing (`tesla-proxy`):**
  Upstream `teslamotors/vehicle-command` (`tesla-http-proxy`) requires TLS and refuses to start if its TLS certificate reuses your P-256 vehicle command key.
  - `./scripts/setup.sh` generates a separate `secp384r1` TLS cert/key in `proxy-certs/`.
  - `docker-compose.yml` binds `tesla-proxy` strictly to **`127.0.0.1:4443:4443`**, so the signing proxy is never exposed to your LAN or the internet.
  - `tesla-bridge` verifies `tesla-proxy`'s certificate using `TESLA_PROXY_CA_FILE`.
- **Atomic `0600` Token Storage (`TokenStore`):**
  OAuth access & refresh tokens are stored in `bridge/data/tokens.json` via atomic temp-file writes (`chmod 0600` + `rename`) with a 120-second expiry buffer and in-flight refresh promise deduplication.
- **Optional LAN Bearer Authentication (`BRIDGE_API_TOKEN`):**
  If you share your home LAN with untrusted VLANs/devices, set `BRIDGE_API_TOKEN` in `.env` and paste the same token into the device's **Bridge API Token** setting in the SmartThings mobile app. All `/api/*` endpoints enforce constant-time SHA-256 `crypto.timingSafeEqual` verification.

---

## 3. Troubleshooting Common Issues

### A. `The 'redirect_uri' supplied is not registered for this 'client_id'`
- `TESLA_REDIRECT_URI` in `.env` must match **Allowed Redirect URI(s)** in [developer.tesla.com](https://developer.tesla.com) character-for-character (including `http://` vs `https://` and trailing slashes).
- Recommended value in both places: `http://localhost:8080/callback`.

### B. `unauthorized_client` during `npm run register` or `npm run auth`
1. Check `developer.tesla.com` → your app → **Client Details** and ensure **both** `client-credentials` (Machine-to-Machine) and `authorization-code` OAuth grant types are enabled.
2. Check `.env` for `$` or `!` characters in `TESLA_CLIENT_SECRET`. Always wrap the secret in **single quotes**:
   ```ini
   TESLA_CLIENT_SECRET='your-secret-with-$pecial-chars'
   ```

### C. GitHub Pages returns `404` for `com.tesla.3p.public-key.pem`
- GitHub Pages runs Jekyll by default, which ignores directories starting with a dot (`.well-known/`).
- Add an empty `.nojekyll` file at the root of your `<username>.github.io` repository, push to `main`, wait ~60 seconds, and test `curl -I https://<username>.github.io/.well-known/appspecific/com.tesla.3p.public-key.pem`.

### D. SmartThings "Scan for nearby devices" doesn't find the vehicle
1. Confirm your SmartThings Hub and Docker server are on the **same LAN subnet** (no Double NAT / guest Wi-Fi isolation) and UDP port `1900` + TCP port `8787` are allowed by `ufw`/firewall:
   ```bash
   sudo ufw allow from 192.168.0.0/16 to any port 8787 proto tcp
   sudo ufw allow proto udp from any to any port 1900
   ```
   *(Adjust `192.168.0.0/16` to `10.0.0.0/24` or `172.16.0.0/12` for your LAN subnet.)*
2. Verify `BRIDGE_ADVERTISE_HOST` in `.env` is your server's actual LAN IPv4 address:
   ```bash
   curl -fsS http://127.0.0.1:8787/health
   ```
3. Stream live logs from your SmartThings Hub using the SmartThings CLI:
   ```bash
   smartthings edge:drivers:logcat
   ```

### E. Status updates work, but commands (Climate / Lock) fail with `403` or `missing key`
- Your virtual key hasn't been paired to that vehicle yet. Select the vehicle in the Tesla mobile app, open `https://tesla.com/_ak/<YOUR_TESLA_DOMAIN>` on your phone, and approve the virtual key.

### F. Windows PowerShell says `smartthings.ps1 cannot be loaded because running scripts is disabled`
- Run `smartthings.cmd` instead of `smartthings` (e.g., `smartthings.cmd edge:drivers:package .\edge-driver -I`).
