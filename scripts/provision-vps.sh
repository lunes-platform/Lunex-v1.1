#!/usr/bin/env bash
# =============================================================================
# Lunex DEX — VPS Provisioning Script (OVH Ubuntu 22.04)
#
# Usage (first-time, root):
#   curl -sL https://raw.githubusercontent.com/your-org/lunex/main/scripts/provision-vps.sh | bash
#
# Or clone first:
#   git clone https://github.com/your-org/lunex.git /opt/lunex
#   chmod +x /opt/lunex/scripts/provision-vps.sh && sudo /opt/lunex/scripts/provision-vps.sh
#
# What this script does:
#   1. System update + essential packages
#   2. Create unprivileged deploy user (lunex)
#   3. Harden SSH (disable root login, key-only auth)
#   4. Configure UFW firewall
#   5. Install Fail2ban
#   6. Install Docker + Docker Compose plugin
#   7. Install Node.js 18 (for scripts)
#   8. Setup app directories + permissions
#   9. Configure log rotation
#  10. Enable automatic security updates
#  11. Install monitoring tools (node_exporter)
#
# Modes (each runs on its own and exits):
#   --ci-deploy-wrapper-only   (root) install/refresh the CI deploy wrapper
#   --tls-bootstrap            (deploy user, needs the docker group) obtain the
#                              first certificates, see tls_bootstrap below
# =============================================================================
set -euo pipefail

# ── Colors ──────────────────────────────────────────────────────────────────
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
log()  { echo -e "${GREEN}[PROVISION]${NC} $1"; }
warn() { echo -e "${YELLOW}[WARN]${NC} $1"; }
err()  { echo -e "${RED}[ERROR]${NC} $1" >&2; exit 1; }

# ── Must run as root (the TLS bootstrap runs as the deploy user) ─────────────
if [[ "${1:-}" != "--tls-bootstrap" && "$EUID" -ne 0 ]]; then err "Run as root: sudo $0"; fi

# ── Variables (override via env) ──────────────────────────────────────────────
DEPLOY_USER="${DEPLOY_USER:-lunex}"
DEPLOY_HOME="/home/${DEPLOY_USER}"
APP_DIR="/opt/lunex"
LOG_DIR="/var/log/lunex"
SSH_PORT="${SSH_PORT:-22}"
DOMAIN="${DOMAIN:-lunex.lunes.io}"
DOMAIN_SANDBOX="${DOMAIN_SANDBOX:-lunex-sandbox.lunes.io}"
DOMAIN_TESTNET="${DOMAIN_TESTNET:-sandbox.lunes.io}"
GITHUB_ORG="${GITHUB_ORG:-your-org}"       # Replace with your GitHub org
# CI deploy identity (IN-08): separate from the human operator account, holds
# the GitHub Actions key, can only run /usr/local/bin/lunex-deploy.
CI_DEPLOY_USER="${CI_DEPLOY_USER:-lunex-ci}"
CI_DEPLOY_SSH_PUBKEY="${CI_DEPLOY_SSH_PUBKEY:-}"
# Image coordinates baked into /etc/lunex/deploy.env (root-owned).
IMAGE_REGISTRY="${IMAGE_REGISTRY:-ghcr.io}"
IMAGE_PREFIX="${IMAGE_PREFIX:-}"            # e.g. lunes-project/lunex (lowercase)

# ─────────────────────────────────────────────────────────────────────────────
# CI deploy wrapper (IN-08). Idempotent; also runnable alone on an existing
# VPS:  sudo IMAGE_PREFIX=org/repo CI_DEPLOY_SSH_PUBKEY='ssh-ed25519 …' \
#         ./scripts/provision-vps.sh --ci-deploy-wrapper-only
# ─────────────────────────────────────────────────────────────────────────────
install_ci_deploy_wrapper() {
    local src="${APP_DIR}/docker/deploy"
    [[ -f "${src}/lunex-deploy" && -f "${src}/lunex-deploy-ssh" ]] \
        || err "Wrapper sources not found in ${src} (clone the repo to ${APP_DIR} first)"
    [[ "${IMAGE_PREFIX}" =~ ^[a-z0-9._/-]+$ ]] \
        || err "Set IMAGE_PREFIX (lowercase registry path, e.g. lunes-project/lunex)"

    # Root-owned copies: the CI user (and the repo owner) cannot modify the
    # code that sudo runs as root.
    install -o root -g root -m 0755 "${src}/lunex-deploy"     /usr/local/bin/lunex-deploy
    install -o root -g root -m 0755 "${src}/lunex-deploy-ssh" /usr/local/bin/lunex-deploy-ssh

    install -d -o root -g root -m 0755 /etc/lunex
    cat > /etc/lunex/deploy.env <<EOF
# Managed by scripts/provision-vps.sh — read by /usr/local/bin/lunex-deploy
APP_DIR=/opt/lunex
REGISTRY=${IMAGE_REGISTRY}
IMAGE_PREFIX=${IMAGE_PREFIX}
# Host names the wrapper probes through nginx after a deploy.
PUBLIC_HOST=${DOMAIN}
SANDBOX_HOST=${DOMAIN_SANDBOX}
EOF
    chown root:root /etc/lunex/deploy.env
    chmod 0644 /etc/lunex/deploy.env

    # Migration names (one per line) that root has reviewed although they change
    # the schema in a way the previous image does not tolerate; read by the
    # migration gate of lunex-deploy. Created empty, never overwritten.
    if [[ ! -f /etc/lunex/contract-migrations.allow ]]; then
        install -o root -g root -m 0644 /dev/null /etc/lunex/contract-migrations.allow
    fi

    if ! id "${CI_DEPLOY_USER}" &>/dev/null; then
        useradd -m -s /bin/bash "${CI_DEPLOY_USER}"
        passwd -l "${CI_DEPLOY_USER}"
    fi
    # Never in the docker or sudo groups (both are root-equivalent).
    gpasswd -d "${CI_DEPLOY_USER}" docker &>/dev/null || true
    gpasswd -d "${CI_DEPLOY_USER}" sudo   &>/dev/null || true

    local ci_home
    ci_home="$(getent passwd "${CI_DEPLOY_USER}" | cut -d: -f6)"
    install -d -o "${CI_DEPLOY_USER}" -g "${CI_DEPLOY_USER}" -m 0700 "${ci_home}/.ssh"
    if [[ -n "${CI_DEPLOY_SSH_PUBKEY}" ]]; then
        # Forced command + restrict: the key can do nothing but call the wrapper.
        printf 'restrict,command="/usr/local/bin/lunex-deploy-ssh" %s\n' \
            "${CI_DEPLOY_SSH_PUBKEY}" > "${ci_home}/.ssh/authorized_keys"
        chown "${CI_DEPLOY_USER}:${CI_DEPLOY_USER}" "${ci_home}/.ssh/authorized_keys"
        chmod 0600 "${ci_home}/.ssh/authorized_keys"
    else
        warn "No CI_DEPLOY_SSH_PUBKEY — add the GitHub Actions key as:"
        warn "  restrict,command=\"/usr/local/bin/lunex-deploy-ssh\" ssh-ed25519 AAAA… >> ${ci_home}/.ssh/authorized_keys"
    fi

    local rule="/etc/sudoers.d/91-${CI_DEPLOY_USER}"
    printf '%s ALL=(root) NOPASSWD: /usr/local/bin/lunex-deploy\nDefaults:%s !requiretty, env_reset\n' \
        "${CI_DEPLOY_USER}" "${CI_DEPLOY_USER}" > "${rule}.tmp"
    visudo -cf "${rule}.tmp" >/dev/null || { rm -f "${rule}.tmp"; err "sudoers rule failed validation"; }
    install -o root -g root -m 0440 "${rule}.tmp" "${rule}"
    rm -f "${rule}.tmp"

    # sshd must admit the CI user (AllowUsers) — append if missing.
    if grep -q '^AllowUsers' /etc/ssh/sshd_config && \
       ! grep -Eq "^AllowUsers.*\b${CI_DEPLOY_USER}\b" /etc/ssh/sshd_config; then
        sed -i "s/^AllowUsers.*/& ${CI_DEPLOY_USER}/" /etc/ssh/sshd_config
        if sshd -t; then
            systemctl reload ssh 2>/dev/null || systemctl reload sshd
        else
            err "sshd_config invalid after adding ${CI_DEPLOY_USER} to AllowUsers"
        fi
    fi
    log "CI deploy wrapper installed (user ${CI_DEPLOY_USER} → sudo /usr/local/bin/lunex-deploy only)"
}

# ─────────────────────────────────────────────────────────────────────────────
# TLS bootstrap. Idempotent; run as the deploy user once the env files exist:
#   ACME_EMAIL=ops@example.org /opt/lunex/scripts/provision-vps.sh --tls-bootstrap
#
# nginx.prod.conf reads one certificate lineage per host from
# /etc/letsencrypt/live/<host>/ and refuses to start without them, so the first
# certificates are obtained before the stack exists:
#   1. a throw-away nginx serves only /.well-known/acme-challenge/ on port 80
#      from the same volume the real nginx and the certbot service share;
#   2. certbot issues ONE certificate per host (--cert-name <host>) with the
#      webroot authenticator, the same one `certbot renew` replays later;
#   3. the throw-away nginx is removed.
# Renewal then needs nothing manual: the certbot service renews every 12h and
# nginx reloads every 6h (both in docker-compose.prod.yml). LUNEX_ACME_STAGING=1
# uses the CA staging endpoint for a dry rehearsal.
# ─────────────────────────────────────────────────────────────────────────────
tls_bootstrap() {
    local email="${ACME_EMAIL:-}"
    [[ -n "${email}" ]] || err "Set ACME_EMAIL (contact address for the certificate authority)"
    [[ -f "${APP_DIR}/docker/.env.prod" ]] || err "Missing ${APP_DIR}/docker/.env.prod (copy docker/.env.prod.example first)"

    # compose renders the whole file; the images used here are never pulled.
    export IMAGE_TAG="${IMAGE_TAG:-bootstrap}"
    local compose=(docker compose -f "${APP_DIR}/docker/docker-compose.prod.yml" --env-file "${APP_DIR}/docker/.env.prod")
    local hosts=("${DOMAIN}" "${DOMAIN_SANDBOX}" "${DOMAIN_TESTNET}")
    local missing=() h
    for h in "${hosts[@]}"; do
        if ! "${compose[@]}" run --rm --no-deps -T --entrypoint sh certbot \
                -c "test -s /etc/letsencrypt/live/${h}/fullchain.pem" >/dev/null 2>&1; then
            missing+=("${h}")
        fi
    done
    if [[ "${#missing[@]}" -eq 0 ]]; then
        log "Certificates already present for: ${hosts[*]}"
        return 0
    fi

    local tmp name="lunex-acme-bootstrap"
    tmp="$(mktemp -d)"
    chmod 0755 "${tmp}"
    cat > "${tmp}/default.conf" <<'NGINX_BOOTSTRAP'
server {
    listen 80 default_server;
    server_name _;
    location /.well-known/acme-challenge/ { root /var/lib/letsencrypt; }
    location / { return 404; }
}
NGINX_BOOTSTRAP
    chmod 0644 "${tmp}/default.conf"
    docker rm -f "${name}" >/dev/null 2>&1 || true
    "${compose[@]}" run -d --no-deps -T --name "${name}" -p 80:80 \
        -v "${tmp}:/etc/nginx/conf.d:ro" --entrypoint nginx nginx -g 'daemon off;' >/dev/null \
        || { rm -rf "${tmp}"; err "Could not start the temporary ACME web server on port 80"; }

    local up=0 i
    for i in 1 2 3 4 5 6 7 8 9 10; do
        if [[ "$(docker inspect -f '{{.State.Running}}' "${name}" 2>/dev/null)" == "true" ]]; then up=1; break; fi
        sleep 1
    done
    if [[ "${up}" -ne 1 ]]; then
        docker rm -f "${name}" >/dev/null 2>&1 || true
        rm -rf "${tmp}"
        err "The temporary ACME web server did not stay up"
    fi

    local extra="" rc=0
    if [[ "${LUNEX_ACME_STAGING:-0}" == "1" ]]; then extra="--staging"; fi
    for h in "${missing[@]}"; do
        log "Requesting a certificate for ${h}"
        # shellcheck disable=SC2086
        "${compose[@]}" run --rm --no-deps -T --entrypoint certbot certbot certonly \
            --webroot -w /var/lib/letsencrypt \
            --cert-name "${h}" -d "${h}" \
            --email "${email}" --agree-tos --no-eff-email --non-interactive ${extra} \
            || { rc=1; break; }
    done

    docker rm -f "${name}" >/dev/null 2>&1 || true
    rm -rf "${tmp}"
    [[ "${rc}" -eq 0 ]] || err "Certificate issuance failed; nothing else was changed"
    log "Certificates issued for: ${missing[*]}"
}

if [[ "${1:-}" == "--ci-deploy-wrapper-only" ]]; then
    install_ci_deploy_wrapper
    exit 0
fi

if [[ "${1:-}" == "--tls-bootstrap" ]]; then
    tls_bootstrap
    exit 0
fi

log "============================================="
log " Lunex DEX — VPS Provisioning"
log " User: ${DEPLOY_USER} | Domains: ${DOMAIN}, ${DOMAIN_SANDBOX}, ${DOMAIN_TESTNET}"
log "============================================="

# ─────────────────────────────────────────────────────────────────────────────
# 1. SYSTEM UPDATE
# ─────────────────────────────────────────────────────────────────────────────
log "Step 1/11 — Updating system packages..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get upgrade -y -qq
apt-get install -y -qq \
    curl wget git unzip jq \
    ca-certificates gnupg lsb-release \
    htop iotop ncdu tree \
    software-properties-common \
    apt-transport-https \
    ufw fail2ban \
    logrotate \
    unattended-upgrades \
    net-tools

# ─────────────────────────────────────────────────────────────────────────────
# 2. CREATE DEPLOY USER
# ─────────────────────────────────────────────────────────────────────────────
log "Step 2/11 — Creating deploy user '${DEPLOY_USER}'..."
if ! id "${DEPLOY_USER}" &>/dev/null; then
    useradd -m -s /bin/bash -G sudo "${DEPLOY_USER}"
    # Lock password login — SSH key only
    passwd -l "${DEPLOY_USER}"
    log "User '${DEPLOY_USER}' created (password login disabled)"
else
    warn "User '${DEPLOY_USER}' already exists, skipping creation"
fi

# Setup .ssh directory
mkdir -p "${DEPLOY_HOME}/.ssh"
chmod 700 "${DEPLOY_HOME}/.ssh"

# If caller provides a public key via env, install it
if [[ -n "${DEPLOY_SSH_PUBKEY:-}" ]]; then
    echo "${DEPLOY_SSH_PUBKEY}" >> "${DEPLOY_HOME}/.ssh/authorized_keys"
    chmod 600 "${DEPLOY_HOME}/.ssh/authorized_keys"
    chown -R "${DEPLOY_USER}:${DEPLOY_USER}" "${DEPLOY_HOME}/.ssh"
    log "SSH public key installed for ${DEPLOY_USER}"
else
    warn "No DEPLOY_SSH_PUBKEY set — add your key manually:"
    warn "  echo 'ssh-ed25519 AAAA...' >> ${DEPLOY_HOME}/.ssh/authorized_keys"
fi

# IN-08: no more `NOPASSWD: /usr/bin/docker` — sudo docker is root-equivalent
# (`docker run -v /:/host …`). CI deploys use a dedicated, key-restricted user
# that can only run the fixed wrapper /usr/local/bin/lunex-deploy (see
# install_ci_deploy_wrapper below). Remove the legacy rule if present.
rm -f "/etc/sudoers.d/90-${DEPLOY_USER}"

# ─────────────────────────────────────────────────────────────────────────────
# 3. SSH HARDENING
# ─────────────────────────────────────────────────────────────────────────────
log "Step 3/11 — Hardening SSH..."
SSHD_CONFIG="/etc/ssh/sshd_config"

# Backup original
cp "${SSHD_CONFIG}" "${SSHD_CONFIG}.backup.$(date +%Y%m%d)"

cat > "${SSHD_CONFIG}" <<EOF
# =============================================================================
# Hardened SSH Configuration — Lunex DEX VPS
# Generated: $(date -u +"%Y-%m-%dT%H:%M:%SZ")
# =============================================================================

Port ${SSH_PORT}
AddressFamily inet
ListenAddress 0.0.0.0

# ── Protocol & Crypto ────────────────────────────────────────────────────────
Protocol 2
HostKey /etc/ssh/ssh_host_ed25519_key
HostKey /etc/ssh/ssh_host_rsa_key

KexAlgorithms curve25519-sha256,curve25519-sha256@libssh.org,diffie-hellman-group16-sha512
Ciphers chacha20-poly1305@openssh.com,aes256-gcm@openssh.com,aes128-gcm@openssh.com
MACs hmac-sha2-256-etm@openssh.com,hmac-sha2-512-etm@openssh.com

# ── Authentication ───────────────────────────────────────────────────────────
PermitRootLogin no
PasswordAuthentication no
ChallengeResponseAuthentication no
PubkeyAuthentication yes
AuthorizedKeysFile .ssh/authorized_keys

UsePAM yes
PermitEmptyPasswords no
MaxAuthTries 3
LoginGraceTime 30

AllowUsers ${DEPLOY_USER} ${CI_DEPLOY_USER}

# ── Hardening ────────────────────────────────────────────────────────────────
X11Forwarding no
AllowTcpForwarding no
AllowAgentForwarding no
PermitTunnel no
GatewayPorts no
PrintMotd no
PrintLastLog yes
Banner /etc/ssh/banner

# ── Timeouts & Limits ────────────────────────────────────────────────────────
ClientAliveInterval 300
ClientAliveCountMax 2
MaxSessions 5
MaxStartups 3:50:10

# ── SFTP ─────────────────────────────────────────────────────────────────────
Subsystem sftp /usr/lib/openssh/sftp-server -l INFO
EOF

# SSH banner
cat > /etc/ssh/banner <<'EOF'
=============================================================================
 LUNEX DEX — Authorized Access Only
 All activities are monitored and logged.
 Unauthorized access will be reported and prosecuted.
=============================================================================
EOF

# Validate and reload
sshd -t && systemctl reload sshd
log "SSH hardened (port ${SSH_PORT}, key-only, root login disabled)"

# ─────────────────────────────────────────────────────────────────────────────
# 4. UFW FIREWALL
# ─────────────────────────────────────────────────────────────────────────────
log "Step 4/11 — Configuring UFW firewall..."

ufw --force reset
ufw default deny incoming
ufw default allow outgoing

# SSH (custom port)
ufw allow "${SSH_PORT}/tcp" comment "SSH"

# HTTP/HTTPS (nginx)
ufw allow 80/tcp comment "HTTP"
ufw allow 443/tcp comment "HTTPS"

# Internal: monitoring only accessible from localhost (Prometheus/Grafana via nginx)
# PostgreSQL — NOT exposed externally (Docker internal network)
# Redis — NOT exposed externally

ufw --force enable
ufw status verbose
log "UFW enabled: SSH(${SSH_PORT}), HTTP(80), HTTPS(443) only"

# ─────────────────────────────────────────────────────────────────────────────
# 5. FAIL2BAN
# ─────────────────────────────────────────────────────────────────────────────
log "Step 5/11 — Configuring Fail2ban..."

cat > /etc/fail2ban/jail.local <<EOF
[DEFAULT]
bantime  = 3600
findtime = 600
maxretry = 5
backend = systemd
ignoreip = 127.0.0.1/8 ::1

[sshd]
enabled  = true
port     = ${SSH_PORT}
filter   = sshd
logpath  = /var/log/auth.log
maxretry = 3
bantime  = 86400
findtime = 600

[nginx-http-auth]
enabled  = true
port     = http,https
filter   = nginx-http-auth
logpath  = /var/log/nginx/error.log
maxretry = 5

[nginx-noscript]
enabled  = true
port     = http,https
filter   = nginx-noscript
logpath  = /var/log/nginx/access.log
maxretry = 6

[nginx-req-limit]
enabled  = true
port     = http,https
filter   = nginx-req-limit
logpath  = /var/log/nginx/error.log
maxretry = 10
EOF

systemctl enable fail2ban
systemctl restart fail2ban
log "Fail2ban configured (SSH: 3 retries → 24h ban, nginx: 5-10 retries → 1h ban)"

# ─────────────────────────────────────────────────────────────────────────────
# 6. DOCKER + DOCKER COMPOSE
# ─────────────────────────────────────────────────────────────────────────────
log "Step 6/11 — Installing Docker..."

if ! command -v docker &>/dev/null; then
    # Official Docker install
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
        | gpg --dearmor -o /etc/apt/keyrings/docker.gpg
    chmod a+r /etc/apt/keyrings/docker.gpg

    echo \
        "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
        https://download.docker.com/linux/ubuntu \
        $(lsb_release -cs) stable" \
        > /etc/apt/sources.list.d/docker.list

    apt-get update -qq
    apt-get install -y -qq \
        docker-ce docker-ce-cli containerd.io \
        docker-buildx-plugin docker-compose-plugin

    # Enable + start
    systemctl enable docker
    systemctl start docker

    # Add deploy user to docker group
    usermod -aG docker "${DEPLOY_USER}"
    log "Docker $(docker --version) installed"
else
    warn "Docker already installed: $(docker --version)"
fi

# Docker daemon hardening
cat > /etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": {
    "max-size": "50m",
    "max-file": "5"
  },
  "live-restore": true,
  "userland-proxy": false,
  "no-new-privileges": true,
  "default-ulimits": {
    "nofile": {
      "Name": "nofile",
      "Hard": 65536,
      "Soft": 65536
    }
  },
  "storage-driver": "overlay2"
}
EOF

systemctl reload docker

# ─────────────────────────────────────────────────────────────────────────────
# 7. NODE.JS 18 (for deployment scripts)
# ─────────────────────────────────────────────────────────────────────────────
log "Step 7/11 — Installing Node.js 18..."
if ! command -v node &>/dev/null; then
    curl -fsSL https://deb.nodesource.com/setup_18.x | bash -
    apt-get install -y -qq nodejs
    log "Node.js $(node --version) installed"
else
    warn "Node.js already installed: $(node --version)"
fi

# ─────────────────────────────────────────────────────────────────────────────
# 8. DIRECTORY STRUCTURE + PERMISSIONS
# ─────────────────────────────────────────────────────────────────────────────
log "Step 8/11 — Setting up app directories..."

# App + log directories
mkdir -p "${APP_DIR}"
mkdir -p "${LOG_DIR}"
mkdir -p "${APP_DIR}/backups"
mkdir -p "${APP_DIR}/certs"

# Ownership
chown -R "${DEPLOY_USER}:${DEPLOY_USER}" "${APP_DIR}"
chown -R "${DEPLOY_USER}:${DEPLOY_USER}" "${LOG_DIR}"

# Clone repo if not already present
if [[ ! -d "${APP_DIR}/.git" ]]; then
    log "Cloning Lunex repository..."
    sudo -u "${DEPLOY_USER}" git clone \
        "https://github.com/${GITHUB_ORG}/lunex.git" \
        "${APP_DIR}" || warn "Could not clone — will need manual setup"
fi

# CI deploy wrapper (IN-08) — needs the repo checkout for its sources.
if [[ -n "${IMAGE_PREFIX}" && -f "${APP_DIR}/docker/deploy/lunex-deploy" ]]; then
    install_ci_deploy_wrapper
else
    warn "CI deploy wrapper NOT installed (set IMAGE_PREFIX and clone the repo, then run:"
    warn "  sudo IMAGE_PREFIX=org/repo CI_DEPLOY_SSH_PUBKEY='ssh-ed25519 …' $0 --ci-deploy-wrapper-only)"
fi

# ─────────────────────────────────────────────────────────────────────────────
# 9. LOG ROTATION
# ─────────────────────────────────────────────────────────────────────────────
log "Step 9/11 — Configuring log rotation..."

cat > /etc/logrotate.d/lunex <<EOF
${LOG_DIR}/*.log {
    daily
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    create 0640 ${DEPLOY_USER} ${DEPLOY_USER}
    sharedscripts
    postrotate
        docker compose -f ${APP_DIR}/docker/docker-compose.prod.yml \
            exec api kill -USR1 1 2>/dev/null || true
    endscript
}
EOF

# ─────────────────────────────────────────────────────────────────────────────
# 10. AUTOMATIC SECURITY UPDATES
# ─────────────────────────────────────────────────────────────────────────────
log "Step 10/11 — Enabling automatic security updates..."

cat > /etc/apt/apt.conf.d/50unattended-upgrades <<'EOF'
Unattended-Upgrade::Allowed-Origins {
    "${distro_id}:${distro_codename}-security";
};
Unattended-Upgrade::AutoFixInterruptedDpkg "true";
Unattended-Upgrade::MinimalSteps "true";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-New-Unused-Dependencies "true";
Unattended-Upgrade::Automatic-Reboot "false";
Unattended-Upgrade::Mail "root";
EOF

cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Download-Upgradeable-Packages "1";
APT::Periodic::AutocleanInterval "7";
APT::Periodic::Unattended-Upgrade "1";
EOF

systemctl enable unattended-upgrades

# ─────────────────────────────────────────────────────────────────────────────
# 11. NODE EXPORTER (system metrics for Prometheus)
# ─────────────────────────────────────────────────────────────────────────────
log "Step 11/11 — Installing Node Exporter..."

NODE_EXPORTER_VER="1.7.0"
NODE_EXPORTER_URL="https://github.com/prometheus/node_exporter/releases/download/v${NODE_EXPORTER_VER}/node_exporter-${NODE_EXPORTER_VER}.linux-amd64.tar.gz"

if ! command -v node_exporter &>/dev/null; then
    wget -qO /tmp/node_exporter.tar.gz "${NODE_EXPORTER_URL}"
    tar xzf /tmp/node_exporter.tar.gz -C /tmp
    mv "/tmp/node_exporter-${NODE_EXPORTER_VER}.linux-amd64/node_exporter" /usr/local/bin/
    rm -rf /tmp/node_exporter*

    # systemd service (binds only to localhost)
    cat > /etc/systemd/system/node_exporter.service <<'EOF'
[Unit]
Description=Prometheus Node Exporter
After=network.target

[Service]
Type=simple
User=nobody
ExecStart=/usr/local/bin/node_exporter \
    --web.listen-address="127.0.0.1:9100" \
    --collector.disable-defaults \
    --collector.cpu \
    --collector.diskstats \
    --collector.filesystem \
    --collector.loadavg \
    --collector.meminfo \
    --collector.netdev \
    --collector.netstat \
    --collector.systemd \
    --collector.uname
Restart=on-failure

[Install]
WantedBy=multi-user.target
EOF

    systemctl daemon-reload
    systemctl enable node_exporter
    systemctl start node_exporter
    log "Node Exporter installed (localhost:9100)"
fi

# ─────────────────────────────────────────────────────────────────────────────
# FINALIZE
# ─────────────────────────────────────────────────────────────────────────────
log ""
log "============================================="
log " ✅ Provisioning Complete!"
log "============================================="
log ""
log " NEXT STEPS:"
log ""
log " 1. Add SSH public key for deploy user:"
log "    echo 'ssh-ed25519 AAAA...' >> ${DEPLOY_HOME}/.ssh/authorized_keys"
log ""
log " 2. Copy production .env files to VPS:"
log "    scp docker/.env.prod.example ${DEPLOY_USER}@${DOMAIN}:${APP_DIR}/docker/.env.prod"
log "    scp docker/.env.sandbox.example ${DEPLOY_USER}@${DOMAIN}:${APP_DIR}/docker/.env.sandbox"
log "    # Then edit them: nano ${APP_DIR}/docker/.env.prod"
log ""
log " 3. Initial SSL certificates (run as ${DEPLOY_USER}, after step 2):"
log "    ACME_EMAIL=ops@your-domain ${APP_DIR}/scripts/provision-vps.sh --tls-bootstrap"
log "    # one certificate per host (${DOMAIN}, ${DOMAIN_SANDBOX}, ${DOMAIN_TESTNET}),"
log "    # issued before the stack starts; renewal and nginx reload are automatic."
log ""
log " 4. Start all services (prod + sandbox):"
log "    cd ${APP_DIR}"
log "    docker compose -f docker/docker-compose.prod.yml \\"
log "      -f docker/docker-compose.sandbox.yml \\"
log "      --env-file docker/.env.prod --env-file docker/.env.sandbox up -d"
log ""
log " 5. Run initial DB migrations:"
log "    docker compose -f docker/docker-compose.prod.yml exec api npx prisma migrate deploy"
log "    docker compose -f docker/docker-compose.prod.yml -f docker/docker-compose.sandbox.yml \\"
log "      --env-file docker/.env.prod --env-file docker/.env.sandbox \\"
log "      exec sandbox-api npx prisma migrate deploy"
log ""
log " 6. Add GitHub Actions secrets:"
log "    VPS_HOST    = $(hostname -I | awk '{print $1}')"
log "    VPS_CI_USER = ${CI_DEPLOY_USER}"
log "    VPS_SSH_KEY = (private key matching CI_DEPLOY_SSH_PUBKEY)"
log "    plus the PROD_/SANDBOX_ frontend variables listed in .github/workflows/deploy.yml"
log ""
log " Domains:"
log "    Production : https://${DOMAIN}"
log "    Sandbox    : https://${DOMAIN_SANDBOX}"
log "    Testnet RPC: https://${DOMAIN_TESTNET}"
log ""
log " Server info:"
log "    IP: $(hostname -I | awk '{print $1}')"
log "    UFW status: $(ufw status | head -1)"
log "    Docker: $(docker --version 2>/dev/null || echo 'not found')"
log ""

