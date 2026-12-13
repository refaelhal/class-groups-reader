#!/bin/bash
# Sets up the always-on WhatsApp reader on a free Oracle Cloud server (Ubuntu 22.04/24.04, ARM or x86).
# Run once as root by cloud-init. The app key comes from /etc/wa-reader.env (written by cloud-init, never in this repo).
set -euxo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y ca-certificates curl git python3-venv
if ! command -v node >/dev/null || [ "$(node -v | cut -c2- | cut -d. -f1)" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
id wa >/dev/null 2>&1 || useradd --system --create-home --shell /usr/sbin/nologin wa
mkdir -p /var/lib/wa-reader && chown wa:wa /var/lib/wa-reader && chmod 700 /var/lib/wa-reader
if [ ! -d /opt/wa-reader/.git ]; then git clone https://github.com/refaelhal/class-groups-reader.git /opt/wa-reader; fi
cd /opt/wa-reader && git pull -q
npm ci --no-audit --no-fund
python3 -m venv .venv && .venv/bin/pip install -q -r requirements.txt
chown -R wa:wa /opt/wa-reader
chmod 600 /etc/wa-reader.env && chown wa:wa /etc/wa-reader.env
# 1 GB servers: add swap so voice-note transcription can't run out of memory
if [ ! -f /swapfile ]; then fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab; fi
cat > /etc/systemd/system/wa-reader.service <<'U'
[Unit]
Description=Read-only WhatsApp reader for school class groups (always on)
After=network-online.target
Wants=network-online.target
[Service]
User=wa
WorkingDirectory=/opt/wa-reader
EnvironmentFile=/etc/wa-reader.env
Environment=MODE=run WA_DIR=/var/lib/wa-reader RUN_MINUTES=360 PATH=/opt/wa-reader/.venv/bin:/usr/bin:/bin
ExecStart=/usr/bin/node reader.mjs
Restart=always
RestartSec=60
[Install]
WantedBy=multi-user.target
U
# Self-update every 10 minutes: git pull; only if main changed -> npm ci + restart (new fixes go live by themselves)
cat > /etc/systemd/system/wa-reader-update.service <<'U'
[Unit]
Description=Update the WhatsApp reader from GitHub
[Service]
Type=oneshot
ExecStart=/bin/bash -c 'cd /opt/wa-reader && old=$(git rev-parse HEAD) && runuser -u wa -- git pull -q && [ "$old" != "$(git rev-parse HEAD)" ] && runuser -u wa -- npm ci --no-audit --no-fund && systemctl restart wa-reader || true'
U
cat > /etc/systemd/system/wa-reader-update.timer <<'U'
[Unit]
Description=Update the WhatsApp reader every 10 minutes (his rule 13 Dec 13:47: a merged fix goes live by itself, no restart card)
[Timer]
OnBootSec=5min
OnUnitActiveSec=10min
Persistent=true
[Install]
WantedBy=timers.target
U
# Oracle reclaims an Always Free server that looks idle for 7 days (CPU, network AND memory all under 20%).
# Hold ~25% of the memory (and touch it every 10 min) so the server never counts as idle (A1 counts memory).
# The x86 micro server counts only CPU + network: reader.mjs keeps the CPU busy ~8 min/hour at the lowest priority.
cat > /usr/local/bin/keep-active.py <<'P'
import os, time
m = os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES')
b = bytearray(int(m * 0.25))
while True:
    for i in range(0, len(b), 4096):
        b[i] = (b[i] + 1) % 256
    time.sleep(600)
P
cat > /etc/systemd/system/keep-active.service <<'U'
[Unit]
Description=Keep the free server from being reclaimed as idle
[Service]
ExecStart=/usr/bin/python3 /usr/local/bin/keep-active.py
Restart=always
Nice=19
[Install]
WantedBy=multi-user.target
U
git config --system --add safe.directory /opt/wa-reader
systemctl daemon-reload
systemctl enable --now wa-reader-update.timer
systemctl enable --now keep-active.service
systemctl enable --now wa-reader.service
