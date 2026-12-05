#!/usr/bin/env bash
set -euo pipefail
python3 - <<'PY'
import pathlib,secrets,os
runner=pathlib.Path('/etc/to-linux-runner.env')
if not runner.exists():
 api=secrets.token_hex(32)
 ticket=secrets.token_hex(32)
 mapping=secrets.token_hex(32)
 env={'NODE_ENV':'production','PORT':'8090','LINUX_RUNNER_PUBLIC_URL':'https://linux-lab.to-analytics.com','FRONTEND_ORIGINS':'https://to-analytics.com,https://www.to-analytics.com','LINUX_RUNNER_SECRET':api,'LINUX_TICKET_SECRET':ticket,'LINUX_SANDBOX_RUNTIME':'runsc','LINUX_WORKSPACE_IMAGE':'to-linux-workspace:local','LINUX_STORAGE_MOUNT':'/srv/to-linux-storage','LINUX_HOME_MB':'512','LINUX_MAX_HOMES':'10','LINUX_MAX_RUNNING':'2','LINUX_IDLE_MINUTES':'10'}
 runner.write_text(''.join(k+'='+v+'\n' for k,v in env.items()))
 os.chmod(runner,0o600)
 backend=pathlib.Path('/root/to-linux-backend.env')
 backend.write_text('LINUX_RUNNER_URL=https://linux-lab.to-analytics.com\nLINUX_RUNNER_SECRET='+api+'\nLINUX_WORKSPACE_SECRET='+mapping+'\n')
 os.chmod(backend,0o600)
PY
cat > /etc/systemd/system/to-linux-runner.service <<'SERVICE'
[Unit]
Description=T.O. Analytics isolated Linux workspace runner
After=docker.service network-online.target
Requires=docker.service
RequiresMountsFor=/srv/to-linux-storage
[Service]
Type=simple
User=root
WorkingDirectory=/opt/to-backendapi-v1
EnvironmentFile=/etc/to-linux-runner.env
ExecStart=/usr/local/bin/node linux-runner/server.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true
UMask=0077
[Install]
WantedBy=multi-user.target
SERVICE
cat > /etc/caddy/Caddyfile <<'CADDY'
linux-lab.to-analytics.com {
    reverse_proxy 127.0.0.1:8090
    header {
        Strict-Transport-Security "max-age=31536000"
        X-Content-Type-Options "nosniff"
    }
}
CADDY
systemctl daemon-reload
systemctl enable --now to-linux-runner
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw --force enable
caddy validate --config /etc/caddy/Caddyfile
sleep 2
curl --fail --silent http://127.0.0.1:8090/health
systemctl is-active to-linux-runner
