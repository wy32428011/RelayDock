#!/bin/bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

OS_ID=""
if [ -r /etc/os-release ]; then
    OS_ID="$(awk -F= '$1 == "ID" { gsub(/^["'\'']|["'\'']$/, "", $2); print tolower($2); exit }' /etc/os-release 2>/dev/null || true)"
fi

case "$OS_ID" in
    ubuntu)
        if [ ! -f "$SCRIPT_DIR/install_ubuntu.sh" ]; then
            printf '[Docker][错误] 缺少 Ubuntu 安装脚本：%s/install_ubuntu.sh\n' "$SCRIPT_DIR" >&2
            printf 'STAGE:FAILED\n'
            exit 1
        fi
        exec bash "$SCRIPT_DIR/install_ubuntu.sh" "$@"
        ;;
    centos|rhel)
        if [ ! -f "$SCRIPT_DIR/install_centos.sh" ]; then
            printf '[Docker][错误] 缺少 CentOS 安装脚本：%s/install_centos.sh\n' "$SCRIPT_DIR" >&2
            printf 'STAGE:FAILED\n'
            exit 1
        fi
        exec bash "$SCRIPT_DIR/install_centos.sh" "$@"
        ;;
esac

if [ -f /etc/redhat-release ]; then
    if [ ! -f "$SCRIPT_DIR/install_centos.sh" ]; then
        printf '[Docker][错误] 缺少 CentOS 安装脚本：%s/install_centos.sh\n' "$SCRIPT_DIR" >&2
        printf 'STAGE:FAILED\n'
        exit 1
    fi
    exec bash "$SCRIPT_DIR/install_centos.sh" "$@"
fi

printf '[Docker][错误] 当前 Linux 发行版暂不支持 Docker 离线安装：%s\n' "${OS_ID:-未知}" >&2
printf 'STAGE:FAILED\n'
exit 1
