# SmartThings Tesla Local Bridge

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933.svg)](bridge/package.json)
[![SmartThings Edge](https://img.shields.io/badge/SmartThings-Edge%20LAN%20Driver-15bfff.svg)](edge-driver/)

Control and monitor your **Tesla** locally from **Samsung SmartThings** (and **Alexa** / **Google Home** via SmartThings) with **zero monthly subscription fees** and **zero vampire battery drain**.

Now that Tesla retired the legacy Owner API and requires cryptographically signed **Vehicle Command Protocol** messages over the official **Tesla Fleet API**, cloud-only SmartApps either charge recurring fees or can't sign commands locally. This project runs two tiny Docker containers on your home server (or Raspberry Pi / NAS) alongside a native **SmartThings Edge LAN Driver** on your SmartThings Hub:

- **$0/month recurring cost:** Uses Tesla's official Fleet API personal developer tier (covered by Tesla's free $10/month developer credit) and local LAN communication with your SmartThings Hub — no Nabu Casa, no Cloudflare tunnels, no open router ports.
- **Zero unintended wakes (no phantom drain):** Background polls check vehicle online status first and **never** call `wake_up` or `vehicle_data` while your car is asleep.
- **Zero-dependency Node.js 22 ESM bridge:** Built entirely on Node's native `http`, `https`, `crypto`, and `dgram` (SSDP) modules — no `npm install` supply-chain bloat.
- **1-click SmartThings Edge Driver install (or build from source):** Auto-discovers your LAN bridge via SSDP multicast and supports multi-vehicle Tesla accounts out of the box.

---

## Supported Controls & Telemetry

Every discovered vehicle exposes standard SmartThings capabilities (so SmartThings Routines and Alexa/Google Home work immediately without custom capability workarounds):

| Component | SmartThings Capability | Tesla Fleet / Command Action | Voice / Routine Example |
| --- | --- | --- | --- |
| `main` | **Switch** (`on` / `off`) | Cabin Preconditioning (`auto_conditioning_start` / `stop`) | *"Alexa, turn on Model Y"* |
| `main` | **Temperature Measurement** | Cabin interior temperature (°C / °F in app) | Trigger routines on cabin temp |
| `main` | **Heating Setpoint** | Target cabin temp (`set_temps`, 15–28 °C; °F auto-converted) | Set preconditioning temp |
| `main` | **Lock** (`lock` / `unlock`) | `door_lock` / `door_unlock` | Lock car in "Goodnight" routine |
| `main` | **Battery** | Battery State of Charge (%) | Alert if unplugged & `< 40%` at 9 PM |
| `main` | **Refresh** | Sleep-safe status refresh (`wake=false`) | Manual pull-to-refresh |
| `defrost` | **Switch** (`on` / `off`) | Max Defrost (`set_preconditioning_max`) | Winter morning routine |
| `charging` | **Switch** + **Level** | `charge_start` / `charge_stop` + `set_charge_limit` (50–100%) | Off-peak utility charging routine |
| `sentry` | **Switch** (`on` / `off`) | Sentry Mode (`set_sentry_mode`) | Turn on Sentry when away |

---

## Architecture

```
SmartThings App / Routines / Alexa
              │
              ▼
   SmartThings Hub (Local LAN)
     └── Edge LAN Driver (Lua)
           │  SSDP UDP 239.255.255.250:1900 (auto-discovers bridge IP)
           │  HTTP REST http://<SERVER_LAN_IP>:8787/api/...
           ▼
   tesla-bridge (Node.js 22 ESM, network_mode: host)
     ├── Sleep-safe reads & wake checks ──► Tesla Fleet API (HTTPS)
     └── Signed vehicle commands        ──► tesla-proxy (https://127.0.0.1:4443)
                                              └── teslamotors/vehicle-command v0.4.1
                                                  Signs commands with private-key.pem
```

> Deep dive on security boundaries, sleep-state caching, and troubleshooting: see **[docs/ARCHITECTURE_AND_TROUBLESHOOTING.md](docs/ARCHITECTURE_AND_TROUBLESHOOTING.md)**.

---

## Prerequisites

1. **A Samsung SmartThings Hub** (v2, v3, Aeotec Hub, SmartThings Station, or Samsung TV/Soundbar Hub) on the **same flat LAN subnet** as your Docker host.
2. **A Linux server / Raspberry Pi / NAS** running **Docker** with the **Docker Compose** plugin (`docker compose`), `openssl`, and `curl`.
3. **A free public HTTPS URL to host a 4-line EC P-256 public key file** at:
   `https://<YOUR_DOMAIN>/.well-known/appspecific/com.tesla.3p.public-key.pem`
   *(A free **GitHub Pages** repo `<username>.github.io` takes 2 minutes and costs $0 — instructions below!)*

---

## Step-by-Step Setup Guide

### Step 1: Clone & Generate Your Keys

SSH into your Linux home server and run:

```bash
git clone https://github.com/Stephan905/smartthings-tesla-local-bridge.git ~/smartthings-tesla-local-bridge
cd ~/smartthings-tesla-local-bridge
./scripts/setup.sh
```

`./scripts/setup.sh` automatically:
- Creates `.env` with your user's `PUID`/`PGID`, timezone, and auto-detected LAN IP (`BRIDGE_ADVERTISE_HOST`).
- Generates a dedicated `secp384r1` TLS certificate for loopback communication with `tesla-http-proxy`.
- Generates your Tesla EC P-256 (`prime256v1`) virtual key pair (`bridge/keys/private-key.pem` + `bridge/keys/com.tesla.3p.public-key.pem`) and prints the public key to your terminal.

---

### Step 2: Host Your Public Key (Free via GitHub Pages)

Tesla verifies ownership of your developer domain by fetching `/.well-known/appspecific/com.tesla.3p.public-key.pem` over HTTPS.

If you use **GitHub Pages** (`https://<your-github-username>.github.io`):
1. Create a public GitHub repository named `<your-github-username>.github.io` (if you don't already have one).
2. Add two files to the `main` branch:
   - `.nojekyll` *(an empty file at the repo root — **required** so GitHub Pages serves dot-prefixed folders like `.well-known/`!)*
   - `.well-known/appspecific/com.tesla.3p.public-key.pem` *(paste the exact contents printed by `./scripts/setup.sh`)*
3. Wait ~60 seconds for GitHub Pages to build, then verify it returns HTTP 200:
   ```bash
   curl -fsSL https://<your-github-username>.github.io/.well-known/appspecific/com.tesla.3p.public-key.pem
   ```

---

### Step 3: Create Your Free Tesla Developer Application

1. Go to **[https://developer.tesla.com](https://developer.tesla.com)** and sign in with your Tesla account (MFA must be enabled).
2. Click **Create New Application**:
   - **Registration Type:** Personal / Just for me
   - **Application Name:** Any name **not** containing the word `"Tesla"` (e.g., `Home SmartThings Bridge`)
   - **OAuth Grant Types:** Check **both** `Authorization Code` (`authorization-code`) **and** `Machine-to-Machine` (`client-credentials`)
   - **Allowed Origin URL(s):** `https://<your-github-username>.github.io`
   - **Allowed Redirect URI(s):** `http://localhost:8080/callback`
   - **Scopes:** Select:
     - Profile Information (`openid`)
     - Vehicle Information (`vehicle_device_data`)
     - Vehicle Commands (`vehicle_cmds`)
     - Vehicle Charging Management (`vehicle_charging_cmds`)
3. Copy your **Client ID** and **Client Secret**.

---

### Step 4: Configure `.env`, Register Domain, Authenticate & Start

1. Open `.env` on your server:
   ```bash
   nano .env
   ```
   Fill in your domain and credentials (**tip:** wrap `TESLA_CLIENT_SECRET` in **single quotes** `'...'` in case it contains `$` or `!` characters):
   ```ini
   TESLA_CLIENT_ID=your-client-id-uuid
   TESLA_CLIENT_SECRET='your-client-secret'
   TESLA_DOMAIN=your-github-username.github.io
   TESLA_REDIRECT_URI=http://localhost:8080/callback
   TESLA_REGION=na
   ```
   *(Use `na` for North America & Asia-Pacific excl. China, `eu` for Europe/Middle East/Africa, or `cn` for China.)*

2. Re-run `./scripts/setup.sh` to verify your local `private-key.pem` matches your live HTTPS public key byte-for-byte:
   ```bash
   ./scripts/setup.sh
   ```

3. Build the containers, register your partner domain once, complete the one-time OAuth login, and launch:
   ```bash
   docker compose build

   # One-time partner domain registration (POST /api/1/partner_accounts):
   docker compose run --rm --no-deps tesla-bridge npm run register

   # One-time user OAuth login:
   docker compose run --rm --no-deps -it tesla-bridge npm run auth
   ```
   > **During `npm run auth`:** Open the printed `https://auth.tesla.com/...` URL in any browser, approve permissions, and Tesla will redirect your browser to `http://localhost:8080/callback?code=...&state=...`. Your browser will show a *"This site can't be reached"* page — **that is expected!** Copy the full URL from your browser's address bar and paste it back into the terminal prompt.

4. Start both containers in the background and verify health:
   ```bash
   docker compose up -d
   docker compose ps
   curl -fsS http://127.0.0.1:8787/health
   ```

---

### Step 5: Pair Your Virtual Key with Your Tesla

Modern Teslas require your virtual public key to be enrolled on the vehicle's keychain before accepting signed commands:

1. Open the **Tesla mobile app** on your phone and select your vehicle.
2. Open this link on your phone:
   ```
   https://tesla.com/_ak/<your-github-username>.github.io
   ```
3. Tap **Approve** in the Tesla app and tap your NFC key card inside the car if prompted. *(If you have multiple Teslas, select the second vehicle in the Tesla app and open the link again.)*

---

### Step 6: Install the SmartThings Edge Driver & Discover Your Car

#### Option A: 1-Click SmartThings Channel Invite (Easiest — No CLI Needed)
<!-- Replace URL below once your public SmartThings Channel invite URL is generated -->
1. Open the **SmartThings Driver Channel Invite Link** *(see Github Releases / Discussions or package yourself below via Option B)*.
2. Sign in with your Samsung account → click **Accept** → click **Available Drivers** → click **Install** next to **Tesla Local Bridge**.

#### Option B: Package & Install Yourself with SmartThings CLI
If you prefer building and installing the Lua driver from source using the [SmartThings CLI](https://github.com/SmartThingsCommunity/smartthings-cli):

```bash
./scripts/deploy-edge-driver.sh
```
*(On Windows PowerShell, copy `edge-driver/` excluding `edge-driver/test/` and run `smartthings.cmd edge:drivers:package .\edge-driver -I`.)*

#### Discover Your Vehicle(s)
1. Open the **SmartThings** mobile app.
2. Tap **`+` → Add device → Scan for nearby devices**.
3. Within a few seconds, every Tesla on your account appears as a local LAN device! Rename it (e.g., **"Model Y"** or **"Model 3"**) — if SmartThings is linked to Alexa, you can immediately say *"Alexa, turn on Model Y"* to start cabin preconditioning.

---

## Running Tests Locally

Both the Node.js bridge and the Lua SmartThings Edge driver include unit & integration test suites:

```bash
# Node.js 22+ bridge tests (OAuth refresh deduplication, TLS proxy client, sleep protection, REST & SSDP)
npm --prefix bridge test

# SmartThings Edge driver Lua 5.4 unit tests
lua5.4 edge-driver/test/run_tests.lua
```

---

## License

Released under the [MIT License](LICENSE). Not affiliated with or endorsed by Tesla, Inc. or Samsung SmartThings.
