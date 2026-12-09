#!/bin/bash
set -euo pipefail

PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"
export PATH

DATA_DIR_EXPLICIT="${DATA_DIR:-}"
EFFECTIVE_DATA_DIR="${DATA_DIR:-/var/lib/docker}"
CONFIG_FILE="/etc/docker/daemon.json"
SERVICE_NAME="docker"

INSTALLED="false"
RUNNING="false"
VERSION="未知"
PACKAGE_INSTALLED="false"
BINARY_FOUND="false"
SERVICE_FOUND="false"
SERVICE_ACTIVE="false"
SERVICE_STATUS="not-found"
CONTAINERD_STATUS="not-found"
PROCESS_FOUND="false"
CONFIG_FOUND="false"
SERVICE_ONLY_STALE="false"
CONFIG_ONLY_RESIDUE="false"
RESIDUE="false"
DEB_CONFIG_RESIDUE="false"
DOCKERD_BIN=""
DOCKER_BIN=""
PKG_VERSION=""
COMPOSE_VERSION=""
BUILDX_VERSION=""

command_exists() {
    command -v "$1" >/dev/null 2>&1
}

find_binary() {
    local name="$1"
    shift
    local candidate
    if candidate="$(command -v "$name" 2>/dev/null || true)" && [ -n "$candidate" ] && [ -x "$candidate" ]; then
        printf '%s\n' "$candidate"
        return 0
    fi
    for candidate in "$@"; do
        if [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}

has_dockerd_process() {
    if command_exists pgrep; then
        if pgrep -x dockerd >/dev/null 2>&1; then
            return 0
        fi
        return 1
    fi
    if command_exists pidof; then
        if pidof dockerd >/dev/null 2>&1; then
            return 0
        fi
        return 1
    fi
    local comm_file comm_name
    for comm_file in /proc/[0-9]*/comm; do
        [ -r "$comm_file" ] || continue
        read -r comm_name < "$comm_file" 2>/dev/null || continue
        if [ "$comm_name" = "dockerd" ]; then
            return 0
        fi
    done
    return 1
}

extract_numeric_version() {
    local raw="${1:-}"
    raw="${raw#*:}"
    printf '%s\n' "$raw" | grep -oE '[0-9]+(\.[0-9]+)+' | head -n 1 || true
}

unit_file_exists() {
    local unit="$1"
    if [ -f "/etc/systemd/system/${unit}" ] || [ -f "/lib/systemd/system/${unit}" ] || [ -f "/usr/lib/systemd/system/${unit}" ]; then
        return 0
    fi
    if command_exists systemctl; then
        local unit_list=""
        unit_list="$(systemctl list-unit-files --no-legend --no-pager "$unit" 2>/dev/null || true)"
        if grep -Eq "^${unit}[[:space:]]" <<< "$unit_list"; then
            return 0
        fi
    fi
    return 1
}

extract_configured_data_root() {
    local file="$1"
    [ -r "$file" ] || return 0
    sed -nE 's/.*"data-root"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$file" 2>/dev/null | head -n 1 || true
}

echo "========================================"
echo "      Docker 状态检测脚本"
echo "========================================"

# 1. 检测 docker-ce 软件包状态（只读）
if command_exists dpkg-query; then
    deb_query_out="$(dpkg-query -W -f='${Status}\t${Version}\n' docker-ce 2>/dev/null || true)"
    if [ -n "$deb_query_out" ]; then
        deb_status="${deb_query_out%%$'\t'*}"
        deb_ver="${deb_query_out#*$'\t'}"
        if [ "$deb_status" = "install ok installed" ]; then
            PACKAGE_INSTALLED="true"
            PKG_VERSION="$(extract_numeric_version "$deb_ver")"
        else
            DEB_CONFIG_RESIDUE="true"
        fi
    fi
elif command_exists rpm; then
    if rpm -q docker-ce >/dev/null 2>&1; then
        PACKAGE_INSTALLED="true"
        rpm_ver="$(rpm -q --queryformat '%{VERSION}\n' docker-ce 2>/dev/null | head -n 1 || true)"
        PKG_VERSION="$(extract_numeric_version "$rpm_ver")"
    fi
fi

# 2. 检测二进制（dockerd / docker）
DOCKERD_BIN="$(find_binary dockerd /usr/bin/dockerd /usr/local/bin/dockerd /usr/sbin/dockerd || true)"
DOCKER_BIN="$(find_binary docker /usr/bin/docker /usr/local/bin/docker || true)"
if [ -n "$DOCKERD_BIN" ] || [ -n "$DOCKER_BIN" ]; then
    BINARY_FOUND="true"
fi

# 3. 检测 systemd 服务（docker.service / containerd.service）
if unit_file_exists "docker.service"; then
    SERVICE_FOUND="true"
fi

if command_exists systemctl && [ -d /run/systemd/system ]; then
    if systemctl is-active --quiet docker.service 2>/dev/null; then
        SERVICE_FOUND="true"
        SERVICE_ACTIVE="true"
        SERVICE_STATUS="active"
    elif [ "$SERVICE_FOUND" = "true" ]; then
        raw_status="$(systemctl is-active docker.service 2>/dev/null || true)"
        case "$raw_status" in
            active|activating|inactive|failed|deactivating|reloading|dead)
                SERVICE_STATUS="$raw_status"
                ;;
            *)
                SERVICE_STATUS="inactive"
                ;;
        esac
    fi

    if systemctl is-active --quiet containerd.service 2>/dev/null; then
        CONTAINERD_STATUS="active"
    elif unit_file_exists "containerd.service"; then
        raw_ctrd="$(systemctl is-active containerd.service 2>/dev/null || true)"
        CONTAINERD_STATUS="${raw_ctrd:-inactive}"
    fi
else
    if [ "$SERVICE_FOUND" = "true" ]; then
        SERVICE_STATUS="inactive"
    fi
    if unit_file_exists "containerd.service"; then
        CONTAINERD_STATUS="inactive"
    fi
fi

# 4. 检测 dockerd 进程
if has_dockerd_process; then
    PROCESS_FOUND="true"
fi

# 5. 检测配置文件与数据目录
if [ -f "$CONFIG_FILE" ]; then
    CONFIG_FOUND="true"
    if [ -z "$DATA_DIR_EXPLICIT" ] || { [ "$DATA_DIR_EXPLICIT" = "/var/lib/docker" ] && [ ! -d "/var/lib/docker" ]; }; then
        cfg_data_root="$(extract_configured_data_root "$CONFIG_FILE")"
        if [ -n "$cfg_data_root" ]; then
            EFFECTIVE_DATA_DIR="$cfg_data_root"
        fi
    fi
fi

# 6. 汇总安装与运行判定
if [ "$PACKAGE_INSTALLED" = "true" ] || [ "$BINARY_FOUND" = "true" ]; then
    INSTALLED="true"
fi

if [ "$SERVICE_ACTIVE" = "true" ] || [ "$PROCESS_FOUND" = "true" ]; then
    RUNNING="true"
    INSTALLED="true"
fi

# 7. 提取版本号与插件信息（只读）
if [ "$INSTALLED" = "true" ]; then
    extracted=""
    if [ -n "$DOCKERD_BIN" ]; then
        raw_v="$("$DOCKERD_BIN" --version 2>/dev/null | head -n 1 || true)"
        extracted="$(extract_numeric_version "$raw_v")"
    fi
    if [ -z "$extracted" ] && [ -n "$DOCKER_BIN" ]; then
        raw_v="$("$DOCKER_BIN" --version 2>/dev/null | head -n 1 || true)"
        extracted="$(extract_numeric_version "$raw_v")"
    fi
    if [ -z "$extracted" ] && [ -n "$PKG_VERSION" ]; then
        extracted="$PKG_VERSION"
    fi
    VERSION="${extracted:-未知}"

    if [ -n "$DOCKER_BIN" ]; then
        COMPOSE_VERSION="$("$DOCKER_BIN" compose version --short 2>/dev/null | head -n 1 || "$DOCKER_BIN" compose version 2>/dev/null | head -n 1 || true)"
        BUILDX_VERSION="$("$DOCKER_BIN" buildx version 2>/dev/null | head -n 1 || true)"
    fi
fi

# 8. 残留判定（未安装时仅有服务定义、配置、数据目录或 dpkg config-files）
if [ "$SERVICE_FOUND" = "true" ] && [ "$INSTALLED" = "false" ] && [ "$RUNNING" = "false" ]; then
    SERVICE_ONLY_STALE="true"
fi

if [ "$CONFIG_FOUND" = "true" ] && [ "$INSTALLED" = "false" ] && [ "$RUNNING" = "false" ]; then
    CONFIG_ONLY_RESIDUE="true"
fi

if [ "$INSTALLED" = "false" ]; then
    if [ "$SERVICE_ONLY_STALE" = "true" ] || [ "$CONFIG_ONLY_RESIDUE" = "true" ] || [ "$DEB_CONFIG_RESIDUE" = "true" ] || [ -d /etc/docker ] || [ -d "$EFFECTIVE_DATA_DIR" ]; then
        RESIDUE="true"
    fi
fi

echo "软件包 (docker-ce)：$PACKAGE_INSTALLED"
echo "二进制 (dockerd/docker)：${DOCKERD_BIN:-无} / ${DOCKER_BIN:-无}"
echo "服务状态 (docker.service)：$SERVICE_STATUS"
echo "服务状态 (containerd.service)：$CONTAINERD_STATUS"
echo "进程状态 (dockerd)：$PROCESS_FOUND"
echo "配置文件 ($CONFIG_FILE)：$CONFIG_FOUND"
echo "数据目录 ($EFFECTIVE_DATA_DIR)：$(if [ -d "$EFFECTIVE_DATA_DIR" ]; then echo "存在"; else echo "不存在"; fi)"
if [ -n "$COMPOSE_VERSION" ]; then
    echo "Docker Compose 版本：$COMPOSE_VERSION"
fi
if [ -n "$BUILDX_VERSION" ]; then
    echo "Docker Buildx 版本：$BUILDX_VERSION"
fi

echo ""
echo "--- MACHINE READABLE ---"
echo "INSTALLED:${INSTALLED}"
echo "RUNNING:${RUNNING}"
echo "VERSION:${VERSION}"
echo "PACKAGE_INSTALLED:${PACKAGE_INSTALLED}"
echo "BINARY_FOUND:${BINARY_FOUND}"
echo "SERVICE_FOUND:${SERVICE_FOUND}"
echo "SERVICE_ACTIVE:${SERVICE_ACTIVE}"
echo "SERVICE_STATUS:${SERVICE_STATUS}"
echo "SERVICE_NAME:${SERVICE_NAME}"
echo "PROCESS_FOUND:${PROCESS_FOUND}"
echo "CONFIG_FOUND:${CONFIG_FOUND}"
echo "SERVICE_ONLY_STALE:${SERVICE_ONLY_STALE}"
echo "CONFIG_ONLY_RESIDUE:${CONFIG_ONLY_RESIDUE}"
echo "RESIDUE:${RESIDUE}"
echo "STAGE:SUCCESS"
echo "------------------------"

exit 0
