#!/usr/bin/env bash
# Deploy the Drop Route backend to corral-pi: container drop-route on :4820, data in volume drop_route_data.
# Normally the Pi runs this through pi-deployer (see README); this script is the older manual way.
# DR_TOKEN is generated on the Pi the first time and kept in ~/drop-route.env there (never in git).
set -euo pipefail
cd "$(dirname "$0")"
KEY="$HOME/.ssh/lighting_pi"; PI="${PI:?set PI=user@host}"
tar czf - Dockerfile .dockerignore package.json *.js | ssh -i "$KEY" "$PI" "rm -rf ~/drop-route && mkdir -p ~/drop-route && tar xzf - -C ~/drop-route"
ssh -i "$KEY" "$PI" 'set -e
  [ -f ~/drop-route.env ] || { echo "DR_TOKEN=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d " \n")" > ~/drop-route.env; chmod 600 ~/drop-route.env; }
  cd ~/drop-route && sudo docker build -q -t drop-route .
  sudo docker volume create drop_route_data >/dev/null
  sudo docker rm -f drop-route >/dev/null 2>&1 || true
  sudo docker run -d --name drop-route --restart unless-stopped -p 4820:8787 -v drop_route_data:/data --env-file ~/drop-route.env drop-route >/dev/null
  sleep 2; curl -fsS http://127.0.0.1:4820/health'
