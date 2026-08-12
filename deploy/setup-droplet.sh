#!/usr/bin/env bash
#
# One-shot droplet setup for the Robinhood tape miner.
#
# Run this AS THE NON-ROOT USER that will own the miner, from inside the
# cloned project directory, on a fresh Ubuntu 22.04/24.04 droplet:
#
#   cd ~/robinhood-agentic
#   bash deploy/setup-droplet.sh
#
# Prerequisite: you have already copied your authorized .rh-auth.json into
# this directory via scp (see the deploy notes). That file is your live
# brokerage token — keep it 0600 and never commit it.

set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_USER="$(whoami)"

echo "==> Project: $PROJECT_DIR"
echo "==> User:    $RUN_USER"

# 1. Node.js 22 LTS via NodeSource (system-wide /usr/bin/node + /usr/bin/npm).
if ! command -v node >/dev/null 2>&1; then
  echo "==> Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
echo "==> Node: $(node --version), npm: $(npm --version)"

# 2. Install dependencies (includes tsx, a devDependency needed to run the daemon).
echo "==> Installing npm dependencies..."
npm install

# 3. Verify the auth token is present and locked down.
if [ ! -f "$PROJECT_DIR/.rh-auth.json" ]; then
  echo "ERROR: $PROJECT_DIR/.rh-auth.json is missing."
  echo "       scp your authorized token here first, then re-run this script."
  exit 1
fi
chmod 600 "$PROJECT_DIR/.rh-auth.json"
echo "==> .rh-auth.json present and set to 0600."

# 4. Install and enable the systemd service (start on boot, restart on crash).
echo "==> Installing systemd service..."
TMP_UNIT="$(mktemp)"
sed -e "s|__USER__|$RUN_USER|g" -e "s|__WORKDIR__|$PROJECT_DIR|g" \
  "$PROJECT_DIR/deploy/robinhood-miner.service" > "$TMP_UNIT"
sudo cp "$TMP_UNIT" /etc/systemd/system/robinhood-miner.service
rm -f "$TMP_UNIT"
sudo systemctl daemon-reload
sudo systemctl enable --now robinhood-miner

echo "==> Done. Service status:"
sudo systemctl status robinhood-miner --no-pager || true
echo
echo "Follow live logs with:  journalctl -u robinhood-miner -f"
echo "Or tail the file:       tail -f $PROJECT_DIR/miner.log"
