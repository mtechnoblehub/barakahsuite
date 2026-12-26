#!/usr/bin/env bash
# One-time preparation of a new Lightsail server (Ubuntu 24.04 LTS, x86). Run as the default "ubuntu" user:
#   sudo bash setup.sh
# Safe to run again: each step checks whether it was already done.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Run with sudo"; exit 1; }
USER_NAME=${SUDO_USER:-ubuntu}
DIR=/opt/barakah

echo "1. 4 GB of swap, so a burst of memory slows the server down instead of killing a service"
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 4G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
echo 'vm.swappiness=10' > /etc/sysctl.d/99-barakah.conf
sysctl -q --system

echo "2. Docker"
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi
usermod -aG docker "$USER_NAME"

echo "3. Security updates install themselves"
apt-get install -y -q unattended-upgrades >/dev/null
dpkg-reconfigure -f noninteractive unattended-upgrades

echo "4. The platform's folder"
mkdir -p "$DIR/backups" "$DIR/scripts"
chown -R "$USER_NAME:$USER_NAME" "$DIR"

echo "5. The nightly database backup, at 02:00 UTC"
cat > /etc/cron.d/barakah-backup <<EOF
0 2 * * * $USER_NAME $DIR/scripts/backup.sh >> $DIR/backups/backup.log 2>&1
EOF

echo "6. A monthly restore drill, on the 1st at 04:00 UTC: proves the newest backup really restores"
cat > /etc/cron.d/barakah-restore-drill <<EOF
0 4 1 * * $USER_NAME $DIR/scripts/restore-drill.sh >> $DIR/backups/restore-drill.log 2>&1
EOF

echo "7. An hourly read-only check of the live platform, signed in as the demo account (needs $DIR/check.env)"
cat > /etc/cron.d/barakah-production-check <<EOF
17 * * * * $USER_NAME $DIR/scripts/production-check.sh >> $DIR/backups/production-check.log 2>&1
EOF

echo
echo "Done. Sign out and back in (so the docker group applies), then put .env and api.env in $DIR (docs/deploy-aws.md, step 5)."
