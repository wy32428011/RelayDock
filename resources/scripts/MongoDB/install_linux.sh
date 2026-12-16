#!/bin/bash
set -euo pipefail

PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"
export PATH

export TERM=dumb
export DEBIAN_FRONTEND=noninteractive
export DEBCONF_NONINTERACTIVE_SEEN=true
export DEBCONF_FRONTEND=noninteractive
export APT_KEY_DONT_WARN_ON_DANGEROUS_USAGE=1

shopt -s nullglob

PACKAGE_PATH="${PACKAGE_PATH:-}"
VERSION="${VERSION:-${APP_VERSION:-7.0.14}}"
PORT="${PORT:-27017}"
ADMIN_PASSWORD="${ADMIN_PASSWORD:-}"
ALLOW_REMOTE_RAW="${ALLOW_REMOTE:-false}"
DATA_DIRECTORY="${DATA_DIRECTORY:-/var/lib/mongo}"
TARGET_ARCH="${TARGET_ARCH:-}"

LOG_FILE="install.log"
exec > >(tee -a "$LOG_FILE") 2>&1

WORK_DIR=""
cleanup() {
    if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
        rm -rf -- "$WORK_DIR"
    fi
}
trap cleanup EXIT

fail() {
    printf '[MongoDB][错误] %s\n' "$*" >&2
    printf 'STAGE:FAILED\n'
    exit 1
}

progress() {
    printf 'PROGRESS:%s:%s\n' "$1" "$2"
}

command_exists() {
    command -v "$1" >/dev/null 2>&1
}

to_lower() {
    printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]'
}

normalize_arch() {
    case "$(to_lower "${1:-}")" in
        x86_64|x64|amd64) printf '%s\n' "amd64" ;;
        aarch64|arm64) printf '%s\n' "arm64" ;;
        *) return 1 ;;
    esac
}

validate_port() {
    local val="$1"
    if ! [[ "$val" =~ ^[0-9]+$ ]] || [ "$val" -lt 1 ] || [ "$val" -gt 65535 ]; then
        fail "PORT 必须是 1-65535 之间的合法整数"
    fi
}

validate_boolean() {
    case "$(to_lower "$1")" in
        true|1|yes) printf '%s' "true" ;;
        false|0|no) printf '%s' "false" ;;
        *) fail "ALLOW_REMOTE 参数无效（仅支持 true 或 false）：$1" ;;
    esac
}

validate_safe_data_dir() {
    local p="$1"
    [ -n "$p" ] || fail "DATA_DIRECTORY 不能为空"
    case "$p" in
        /*) ;;
        *) fail "DATA_DIRECTORY 必须为绝对路径：$p" ;;
    esac
    if ! [[ "$p" =~ ^/[A-Za-z0-9._/-]+$ ]]; then
        fail "DATA_DIRECTORY 包含不允许的字符：$p"
    fi
    case "$p" in
        /|*/|*"//"*|*/.|*/./*|*/..|*/../*)
            fail "DATA_DIRECTORY 须为规范的绝对路径（不得包含重复斜杠、尾随斜杠或相对跳转）：$p"
            ;;
        /bin|/boot|/dev|/etc|/home|/lib|/lib64|/opt|/proc|/root|/run|/sbin|/sys|/tmp|/usr|/var|/var/lib)
            fail "DATA_DIRECTORY 不能指向系统关键根目录：$p"
            ;;
        /proc/*|/sys/*|/dev/*|/etc/*)
            fail "DATA_DIRECTORY 不能位于系统受保护目录内：$p"
            ;;
    esac
}

validate_password() {
    local pwd_val="$1"
    if [ -z "$pwd_val" ]; then
        fail "ADMIN_PASSWORD 不能为空"
    fi
    if [ "${#pwd_val}" -gt 256 ]; then
        fail "ADMIN_PASSWORD 长度不能超过 256 个字符"
    fi
    case "$pwd_val" in
        *$'\n'*|*$'\r'*)
            fail "ADMIN_PASSWORD 不能包含换行符"
            ;;
    esac
}

# 将密码安全转义为 JS 双引号字符串字面量（纯 bash 内置操作，防脚本注入且无命令行泄露）
js_string_literal() {
    local val="$1"
    val="${val//\\/\\\\}"
    val="${val//\"/\\\"}"
    val="${val//$'\t'/\\t}"
    printf '"%s"' "$val"
}

is_port_listening() {
    local port="$1"
    if command_exists ss; then
        ss -tln 2>/dev/null | grep -Eq ":${port}[[:space:]]|:${port}$"
    elif command_exists netstat; then
        netstat -tln 2>/dev/null | grep -Eq ":${port}[[:space:]]|:${port}$"
    else
        return 1
    fi
}

detect_os() {
    OS_ID=""
    if [ -r /etc/os-release ]; then
        OS_ID=$(awk -F= '$1 == "ID" { gsub(/^["'\'']|["'\'']$/, "", $2); print tolower($2); exit }' /etc/os-release 2>/dev/null || true)
    fi
    case "$OS_ID" in
        ubuntu|debian)
            OS_FAMILY="debian"
            ;;
        centos|rhel|rocky|almalinux|ol|fedora)
            OS_FAMILY="redhat"
            ;;
        *)
            if [ -f /etc/debian_version ]; then
                OS_FAMILY="debian"
            elif [ -f /etc/redhat-release ]; then
                OS_FAMILY="redhat"
            else
                fail "不支持的 Linux 发行版：${OS_ID:-未知}"
            fi
            ;;
    esac

    HOST_ARCH=$(normalize_arch "$(uname -m 2>/dev/null || true)" || true)
    if [ -z "$HOST_ARCH" ]; then
        fail "无法识别远端主机 CPU 架构：$(uname -m 2>/dev/null || echo 未知)"
    fi

    if [ -n "$TARGET_ARCH" ]; then
        local want_arch
        want_arch=$(normalize_arch "$TARGET_ARCH" || true)
        if [ -z "$want_arch" ] || [ "$want_arch" != "$HOST_ARCH" ]; then
            fail "CPU 架构不匹配：TARGET_ARCH=${TARGET_ARCH}，远端架构=${HOST_ARCH}（禁止跨架构回退）"
        fi
    fi
}

find_mongod_binary() {
    local candidate=""
    for candidate in /usr/bin/mongod /usr/sbin/mongod /usr/local/bin/mongod /opt/mongodb/bin/mongod; do
        if [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    command -v mongod 2>/dev/null || true
}

find_mongo_client_binary() {
    local candidate=""
    for candidate in /usr/bin/mongosh /usr/local/bin/mongosh /usr/bin/mongo /usr/local/bin/mongo /opt/mongodb/bin/mongosh; do
        if [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    command -v mongosh 2>/dev/null || command -v mongo 2>/dev/null || true
}

tarball_matches_arch() {
    local file_name
    file_name=$(to_lower "$(basename "$1")")
    case "$HOST_ARCH" in
        amd64)
            [[ "$file_name" == *"x86_64"* || "$file_name" == *"amd64"* || "$file_name" == *"x64"* ]]
            ;;
        arm64)
            [[ "$file_name" == *"aarch64"* || "$file_name" == *"arm64"* ]]
            ;;
        *)
            return 1
            ;;
    esac
}

verify_deb_arch_match() {
    local pkg_file="$1"
    local pkg_arch
    pkg_arch=$(dpkg-deb -f "$pkg_file" Architecture 2>/dev/null || true)
    [ -n "$pkg_arch" ] || return 0
    if [ "$pkg_arch" != "all" ] && [ "$pkg_arch" != "$HOST_ARCH" ]; then
        fail "检测到架构不匹配的离线 DEB 包：$(basename "$pkg_file")（包架构=${pkg_arch}，主机架构=${HOST_ARCH}）"
    fi
}

verify_rpm_arch_match() {
    local pkg_file="$1"
    local pkg_arch norm_pkg_arch
    pkg_arch=$(rpm -qp --qf '%{ARCH}' "$pkg_file" 2>/dev/null || true)
    [ -n "$pkg_arch" ] || return 0
    if [ "$pkg_arch" = "noarch" ]; then
        return 0
    fi
    norm_pkg_arch=$(normalize_arch "$pkg_arch" || true)
    if [ -z "$norm_pkg_arch" ] || [ "$norm_pkg_arch" != "$HOST_ARCH" ]; then
        fail "检测到架构不匹配的离线 RPM 包：$(basename "$pkg_file")（包架构=${pkg_arch}，主机架构=${HOST_ARCH}）"
    fi
}

install_from_tarball() {
    local tarball="$1"
    if ! tarball_matches_arch "$tarball"; then
        fail "离线二进制包架构与当前主机 (${HOST_ARCH}) 不匹配：$(basename "$tarball")"
    fi
    local extract_dir="${WORK_DIR}/tarball"
    mkdir -p "$extract_dir"
    tar -xzf "$tarball" -C "$extract_dir" || fail "解压 MongoDB 离线压缩包失败：$tarball"

    local mongod_src
    mongod_src=$(find "$extract_dir" -maxdepth 3 -type f -name mongod | head -n 1 || true)
    [ -n "$mongod_src" ] || fail "压缩包内未找到 mongod 可执行文件：$tarball"

    local src_bin_dir
    src_bin_dir=$(dirname "$mongod_src")
    local bin_file
    for bin_file in mongod mongos mongosh mongo; do
        if [ -f "${src_bin_dir}/${bin_file}" ]; then
            install -m 0755 "${src_bin_dir}/${bin_file}" "/usr/local/bin/${bin_file}"
        fi
    done
    echo "已完成 MongoDB 离线二进制安装：/usr/local/bin/mongod"
}

install_debian_offline() {
    local pkg_dir="$1"
    local -a deb_files=()
    local f has_server=false

    while IFS= read -r f; do
        [ -n "$f" ] || continue
        verify_deb_arch_match "$f"
        deb_files+=("$f")
        if [[ "$(basename "$f")" =~ ^mongodb-(org-)?server ]]; then
            has_server=true
        fi
    done < <(find "$pkg_dir" -maxdepth 2 -type f -name '*.deb' | sort)

    if [ ${#deb_files[@]} -eq 0 ]; then
        return 1
    fi
    if [ "$has_server" != true ]; then
        fail "离线目录中缺少 MongoDB 服务端主 DEB 包（mongodb-org-server*.deb）：$pkg_dir"
    fi

    if [ -f "${pkg_dir}/Packages" ] || [ -f "${pkg_dir}/Packages.gz" ]; then
        echo "检测到离线 APT 索引，使用纯离线本地源安装 MongoDB..."
        local apt_conf="${WORK_DIR}/apt.conf"
        local src_list="${WORK_DIR}/local.list"
        local lists_dir="${WORK_DIR}/lists"
        local archives_dir="${WORK_DIR}/archives"
        mkdir -p "${lists_dir}/partial" "${archives_dir}/partial"
        printf 'deb [trusted=yes] file:%s ./\n' "$pkg_dir" > "$src_list"
        cat > "$apt_conf" <<EOF
Dir::Etc::sourcelist "${src_list}";
Dir::Etc::sourceparts "-";
Dir::State::lists "${lists_dir}";
Dir::Cache::archives "${archives_dir}";
Acquire::Languages "none";
Acquire::Retries "0";
EOF
        APT_CONFIG="$apt_conf" apt-get update --allow-insecure-repositories || true
        if APT_CONFIG="$apt_conf" apt-get install -y --no-download --allow-unauthenticated mongodb-org 2>/dev/null; then
            return 0
        fi
        if APT_CONFIG="$apt_conf" apt-get install -y --no-download --allow-unauthenticated mongodb-org-server 2>/dev/null; then
            return 0
        fi
    fi

    echo "使用 dpkg 纯离线安装 MongoDB DEB 包（共 ${#deb_files[@]} 个）..."
    dpkg --force-confdef --force-confold -i "${deb_files[@]}" || \
        fail "MongoDB 离线 DEB 安装失败，请确认离线依赖包完整且与系统版本匹配"
    return 0
}

install_redhat_offline() {
    local pkg_dir="$1"
    local -a rpm_files=()
    local f has_server=false

    while IFS= read -r f; do
        [ -n "$f" ] || continue
        verify_rpm_arch_match "$f"
        rpm_files+=("$f")
        if [[ "$(basename "$f")" =~ ^mongodb-(org-)?server ]]; then
            has_server=true
        fi
    done < <(find "$pkg_dir" -maxdepth 2 -type f -name '*.rpm' | sort)

    if [ ${#rpm_files[@]} -eq 0 ]; then
        return 1
    fi
    if [ "$has_server" != true ]; then
        fail "离线目录中缺少 MongoDB 服务端主 RPM 包（mongodb-org-server*.rpm）：$pkg_dir"
    fi

    echo "使用离线 RPM 事务安装 MongoDB（已禁用所有外部仓库，共 ${#rpm_files[@]} 个）..."
    if command_exists dnf; then
        dnf --disablerepo='*' localinstall -y "${rpm_files[@]}" || \
            fail "MongoDB 离线 RPM 安装失败，请确认离线依赖包完整"
    elif command_exists yum; then
        yum --disablerepo='*' localinstall -y "${rpm_files[@]}" || \
            fail "MongoDB 离线 RPM 安装失败，请确认离线依赖包完整"
    else
        rpm -Uvh --replacepkgs "${rpm_files[@]}" || \
            fail "MongoDB 离线 RPM 安装失败，请确认离线依赖包完整"
    fi
    return 0
}

install_from_repo() {
    if [ "$OS_FAMILY" = "debian" ]; then
        echo "检查本地已配置 APT 仓库中的 MongoDB 软件包..."
        if apt-cache show mongodb-org >/dev/null 2>&1; then
            apt-get install -y mongodb-org || fail "通过 APT 安装 mongodb-org 失败"
        elif apt-cache show mongodb-org-server >/dev/null 2>&1; then
            apt-get install -y mongodb-org-server mongodb-mongosh 2>/dev/null || \
                apt-get install -y mongodb-org-server || fail "通过 APT 安装 mongodb-org-server 失败"
        else
            fail "当前系统仓库未找到 MongoDB 软件包，请提供离线资源目录 PACKAGE_PATH"
        fi
    else
        echo "检查本地已配置 YUM/DNF 仓库中的 MongoDB 软件包..."
        local pkg_mgr="yum"
        command_exists dnf && pkg_mgr="dnf"
        if "$pkg_mgr" list available mongodb-org >/dev/null 2>&1; then
            "$pkg_mgr" install -y mongodb-org || fail "通过 ${pkg_mgr} 安装 mongodb-org 失败"
        elif "$pkg_mgr" list available mongodb-org-server >/dev/null 2>&1; then
            "$pkg_mgr" install -y mongodb-org-server mongodb-mongosh 2>/dev/null || \
                "$pkg_mgr" install -y mongodb-org-server || fail "通过 ${pkg_mgr} 安装 mongodb-org-server 失败"
        else
            fail "当前系统仓库未找到 MongoDB 软件包，请提供离线资源目录 PACKAGE_PATH"
        fi
    fi
}

ensure_mongo_user() {
    if id mongod >/dev/null 2>&1; then
        MONGO_USER="mongod"
        MONGO_GROUP=$(id -gn mongod 2>/dev/null || echo "mongod")
    elif id mongodb >/dev/null 2>&1; then
        MONGO_USER="mongodb"
        MONGO_GROUP=$(id -gn mongodb 2>/dev/null || echo "mongodb")
    else
        useradd --system --home-dir "$DATA_DIRECTORY" --shell /usr/sbin/nologin mongod 2>/dev/null || \
            useradd --system --home-dir "$DATA_DIRECTORY" --shell /sbin/nologin mongod 2>/dev/null || true
        MONGO_USER="mongod"
        MONGO_GROUP=$(id -gn mongod 2>/dev/null || echo "mongod")
    fi
}

write_mongod_conf() {
    local conf_file="$1"
    local db_path="$2"
    local port="$3"
    local bind_ip="$4"
    local auth_mode="$5"

    [ -f "${conf_file}.bak" ] || { [ -f "$conf_file" ] && cp -p "$conf_file" "${conf_file}.bak" 2>/dev/null || true; }

    cat > "$conf_file" <<EOF
# RelayDock managed MongoDB configuration
storage:
  dbPath: "${db_path}"

systemLog:
  destination: file
  logAppend: true
  path: /var/log/mongodb/mongod.log

net:
  port: ${port}
  bindIp: "${bind_ip}"

processManagement:
  timeZoneInfo: /usr/share/zoneinfo

security:
  authorization: ${auth_mode}
EOF
    chmod 0644 "$conf_file"
}

detect_or_create_service() {
    local mongod_bin="$1"
    local conf_file="$2"
    local svc=""

    if command_exists systemctl; then
        for svc in mongod mongodb; do
            if systemctl list-unit-files --no-legend --no-pager "${svc}.service" 2>/dev/null | grep -q "^${svc}\.service"; then
                printf '%s' "$svc"
                return 0
            fi
        done

        svc="mongod"
        cat > "/etc/systemd/system/${svc}.service" <<EOF
[Unit]
Description=MongoDB Database Server
After=network-online.target
Wants=network-online.target

[Service]
User=${MONGO_USER}
Group=${MONGO_GROUP}
ExecStart=${mongod_bin} --config ${conf_file}
LimitFSIZE=infinity
LimitCPU=infinity
LimitAS=infinity
LimitNOFILE=64000
LimitNPROC=64000
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
        printf '%s' "$svc"
        return 0
    fi

    printf '%s' "mongod"
}

restart_and_wait() {
    local svc="$1"
    local port="$2"
    local i

    if command_exists systemctl && [ -d /run/systemd/system ]; then
        systemctl daemon-reload || true
        systemctl enable "$svc" >/dev/null 2>&1 || true
        systemctl restart "$svc" || fail "启动 MongoDB 服务失败：$svc"
    elif command_exists service; then
        service "$svc" restart || fail "启动 MongoDB 服务失败：$svc"
    else
        fail "未找到可用的服务管理工具（systemctl / service）"
    fi

    for i in $(seq 1 30); do
        if is_port_listening "$port"; then
            return 0
        fi
        sleep 2
    done

    if command_exists systemctl; then
        journalctl -u "$svc" -n 40 --no-pager 2>/dev/null || true
    fi
    fail "MongoDB 启动后端口 $port 未监听"
}

main() {
    progress "Initializing" 5
    echo "MongoDB 安装脚本开始..."
    echo "目标版本: $VERSION"
    echo "监听端口: $PORT"
    echo "数据目录: $DATA_DIRECTORY"
    echo "离线资源路径: ${PACKAGE_PATH:-<未指定>}"

    if [ "$(id -u)" -ne 0 ]; then
        fail "请使用 root 权限运行此脚本"
    fi

    validate_port "$PORT"
    ALLOW_REMOTE=$(validate_boolean "$ALLOW_REMOTE_RAW")
    validate_safe_data_dir "$DATA_DIRECTORY"
    validate_password "$ADMIN_PASSWORD"
    echo "允许远程连接: $ALLOW_REMOTE"

    detect_os
    WORK_DIR=$(mktemp -d "/tmp/relaydock-mongo-install.XXXXXX")
    chmod 0700 -- "$WORK_DIR"

    progress "Installing" 20
    local existing_bin
    existing_bin=$(find_mongod_binary)

    if [ -n "$PACKAGE_PATH" ]; then
        if [ -n "$existing_bin" ]; then
            echo "检测到本机已安装 MongoDB (${existing_bin})，跳过软件包安装步骤，继续完成配置"
        elif [ -f "$PACKAGE_PATH" ]; then
            case "$PACKAGE_PATH" in
                *.deb)
                    install_debian_offline "$(dirname "$PACKAGE_PATH")" || fail "离线 DEB 安装失败"
                    ;;
                *.rpm)
                    install_redhat_offline "$(dirname "$PACKAGE_PATH")" || fail "离线 RPM 安装失败"
                    ;;
                *.tgz|*.tar.gz)
                    install_from_tarball "$PACKAGE_PATH"
                    ;;
                *)
                    fail "不支持的 MongoDB 离线包格式：$PACKAGE_PATH"
                    ;;
            esac
        elif [ -d "$PACKAGE_PATH" ]; then
            if [ "$OS_FAMILY" = "debian" ] && install_debian_offline "$PACKAGE_PATH"; then
                :
            elif [ "$OS_FAMILY" = "redhat" ] && install_redhat_offline "$PACKAGE_PATH"; then
                :
            else
                local tarball
                tarball=$(find "$PACKAGE_PATH" -maxdepth 2 -type f \( -name 'mongodb-linux-*.tgz' -o -name 'mongodb-linux-*.tar.gz' \) | sort | while IFS= read -r cand; do
                    if tarball_matches_arch "$cand"; then
                        printf '%s\n' "$cand"
                    fi
                done | tail -n 1 || true)
                [ -n "$tarball" ] || fail "离线目录中未找到匹配当前架构 (${HOST_ARCH}) 的 MongoDB 软件包（.deb/.rpm/.tgz）：$PACKAGE_PATH"
                install_from_tarball "$tarball"
            fi
        else
            fail "PACKAGE_PATH 不存在：$PACKAGE_PATH"
        fi
    else
        if [ -n "$existing_bin" ]; then
            echo "检测到本机已安装 MongoDB (${existing_bin})，继续完成配置"
        else
            install_from_repo
        fi
    fi

    progress "Preparing" 50
    MONGOD_BIN=$(find_mongod_binary)
    [ -n "$MONGOD_BIN" ] || fail "安装后未找到 mongod 服务端二进制文件"
    MONGO_CLIENT_BIN=$(find_mongo_client_binary)
    [ -n "$MONGO_CLIENT_BIN" ] || fail "未找到 mongosh 或 mongo 客户端，无法完成管理员账户初始化"

    INSTALLED_VERSION=$("$MONGOD_BIN" --version 2>/dev/null | head -n 3 | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
    ensure_mongo_user

    mkdir -p "$DATA_DIRECTORY" /var/log/mongodb /run/mongodb
    chown -R "${MONGO_USER}:${MONGO_GROUP}" "$DATA_DIRECTORY" /var/log/mongodb /run/mongodb
    chmod 0750 "$DATA_DIRECTORY"

    local conf_file="/etc/mongod.conf"
    SERVICE_NAME=$(detect_or_create_service "$MONGOD_BIN" "$conf_file")

    # 阶段 1：仅监听 127.0.0.1 启动，通过 0600 stdin JS 初始化 admin 超级管理员（严禁暴露密码到命令行）
    progress "Configuring" 65
    write_mongod_conf "$conf_file" "$DATA_DIRECTORY" "$PORT" "127.0.0.1" "disabled"
    restart_and_wait "$SERVICE_NAME" "$PORT"

    local escaped_pwd_js
    escaped_pwd_js=$(js_string_literal "$ADMIN_PASSWORD")
    local init_js="${WORK_DIR}/init_admin.js"
    umask 077
    cat > "$init_js" <<EOF
const adminDb = db.getSiblingDB("admin");
const pwd = ${escaped_pwd_js};
const existing = adminDb.getUser("admin");
if (existing) {
  adminDb.updateUser("admin", { pwd: pwd, roles: [{ role: "root", db: "admin" }] });
} else {
  adminDb.createUser({ user: "admin", pwd: pwd, roles: [{ role: "root", db: "admin" }] });
}
EOF
    chmod 0600 "$init_js"

    if ! timeout 15s "$MONGO_CLIENT_BIN" --quiet --norc --host 127.0.0.1 --port "$PORT" admin < "$init_js" >/dev/null 2>&1; then
        rm -f "$init_js"
        fail "初始化 MongoDB admin 管理员账户失败"
    fi
    rm -f "$init_js"

    # 阶段 2：写入最终配置（强制开启 security.authorization: enabled），并按 ALLOW_REMOTE 配置 bindIp
    progress "Securing" 82
    local final_bind="127.0.0.1"
    if [ "$ALLOW_REMOTE" = "true" ]; then
        final_bind="0.0.0.0"
    fi

    write_mongod_conf "$conf_file" "$DATA_DIRECTORY" "$PORT" "$final_bind" "enabled"
    restart_and_wait "$SERVICE_NAME" "$PORT"

    local verify_js="${WORK_DIR}/verify_admin.js"
    umask 077
    cat > "$verify_js" <<EOF
const adminDb = db.getSiblingDB("admin");
const pwd = ${escaped_pwd_js};
if (!adminDb.auth("admin", pwd)) {
  quit(2);
}
const res = adminDb.runCommand({ ping: 1 });
if (!res || res.ok !== 1) {
  quit(3);
}
EOF
    chmod 0600 "$verify_js"

    if ! timeout 15s "$MONGO_CLIENT_BIN" --quiet --norc --host 127.0.0.1 --port "$PORT" admin < "$verify_js" >/dev/null 2>&1; then
        rm -f "$verify_js"
        fail "启用认证后 MongoDB 管理员连通性校验失败"
    fi
    rm -f "$verify_js"

    if [ "$ALLOW_REMOTE" = "true" ]; then
        if command_exists firewall-cmd; then
            firewall-cmd --permanent --add-port="${PORT}/tcp" >/dev/null 2>&1 || true
            firewall-cmd --reload >/dev/null 2>&1 || true
        fi
        if command_exists ufw; then
            ufw allow "${PORT}/tcp" >/dev/null 2>&1 || true
        fi
    fi

    progress "Complete" 100
    echo "MongoDB 安装与配置完成！"
    echo "连接信息: Host=${final_bind}, Port=${PORT}, User=admin, AuthDB=admin, Password=<已隐藏>"
    echo ""
    echo "--- MACHINE READABLE ---"
    echo "INSTALLED: true"
    echo "VERSION: ${INSTALLED_VERSION:-$VERSION}"
    echo "RUNNING: true"
    echo "PORT: ${PORT}"
    echo "SERVICE_NAME: ${SERVICE_NAME:-unknown}"
    echo "CONFIG_PATH: ${conf_file}"
    echo "BIND_ADDRESS: ${final_bind}"
    echo "ALLOW_REMOTE_EFFECTIVE: ${ALLOW_REMOTE}"
    echo "READY: true"
    echo "STAGE:SUCCESS"
    echo "------------------------"
}

main "$@"
