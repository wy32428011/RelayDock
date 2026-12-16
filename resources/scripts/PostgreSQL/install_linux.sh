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
VERSION="${VERSION:-${APP_VERSION:-16.4}}"
PORT="${PORT:-5432}"
POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-}"
ALLOW_REMOTE_RAW="${ALLOW_REMOTE:-false}"
DATA_DIRECTORY="${DATA_DIRECTORY:-/var/lib/postgresql}"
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
    printf '[PostgreSQL][错误] %s\n' "$*" >&2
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
    if [ -z "$p" ]; then
        fail "DATA_DIRECTORY 不能为空"
    fi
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
    esac
    case "$p" in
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
        fail "POSTGRES_PASSWORD 不能为空"
    fi
    if [ "${#pwd_val}" -gt 256 ]; then
        fail "POSTGRES_PASSWORD 长度不能超过 256 个字符"
    fi
    case "$pwd_val" in
        *$'\n'*|*$'\r'*)
            fail "POSTGRES_PASSWORD 不能包含换行符"
            ;;
    esac
}

# 将密码转义为 PostgreSQL standard_conforming_strings=on 下的安全单引号字面量（纯 bash 内置操作，无子进程命令行泄露）
pg_sql_literal() {
    local val="$1"
    val="${val//\'/\'\'}"
    printf "'%s'" "$val"
}

# 将字段转义为 .pgpass 安全条目（转义 \ 和 :）
pgpass_escape() {
    local val="$1"
    val="${val//\\/\\\\}"
    val="${val//:/\\:}"
    printf '%s' "$val"
}

run_as_postgres() {
    if command_exists runuser; then
        runuser -u postgres -- "$@"
    else
        su -s /bin/sh postgres -c '"$@"' -- _ "$@"
    fi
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

find_postgres_bin_dir() {
    local preferred_major="$1"
    local candidate

    for candidate in \
        "/usr/lib/postgresql/${preferred_major}/bin" \
        "/usr/pgsql-${preferred_major}/bin"; do
        if [ -x "${candidate}/postgres" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    for candidate in \
        $(find /usr/lib/postgresql /usr/pgsql-* /usr/local/pgsql -maxdepth 2 -type d -name bin 2>/dev/null | sort -Vr) \
        /usr/bin \
        /usr/sbin \
        /usr/local/bin; do
        if [ -x "${candidate}/postgres" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    return 1
}

is_postgres_installed() {
    local bin_dir
    bin_dir=$(find_postgres_bin_dir "$PG_MAJOR" || true)
    [ -n "$bin_dir" ] && [ -x "${bin_dir}/postgres" ]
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

install_debian_offline() {
    local pkg_dir="$1"
    local -a deb_files=()
    local f has_server=false

    while IFS= read -r f; do
        [ -n "$f" ] || continue
        verify_deb_arch_match "$f"
        deb_files+=("$f")
        if [[ "$(basename "$f")" =~ ^postgresql(-[0-9]+)?_ ]]; then
            has_server=true
        fi
    done < <(find "$pkg_dir" -maxdepth 2 -type f -name '*.deb' | sort)

    if [ ${#deb_files[@]} -eq 0 ]; then
        fail "离线目录中未找到 .deb 软件包：$pkg_dir"
    fi
    if [ "$has_server" != true ]; then
        fail "离线目录中缺少 PostgreSQL 服务端主 DEB 包（postgresql-*.deb）：$pkg_dir"
    fi

    if [ -f "${pkg_dir}/Packages" ] || [ -f "${pkg_dir}/Packages.gz" ]; then
        echo "检测到离线 APT 索引，使用纯离线本地源安装 PostgreSQL..."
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
        if APT_CONFIG="$apt_conf" apt-get install -y --no-download --allow-unauthenticated "postgresql-${PG_MAJOR}" 2>/dev/null; then
            return 0
        fi
        if APT_CONFIG="$apt_conf" apt-get install -y --no-download --allow-unauthenticated postgresql 2>/dev/null; then
            return 0
        fi
    fi

    echo "使用 dpkg 纯离线安装 PostgreSQL DEB 包（共 ${#deb_files[@]} 个）..."
    dpkg --force-confdef --force-confold -i "${deb_files[@]}" || \
        fail "PostgreSQL 离线 DEB 安装失败，请确认离线目录依赖包完整且与系统版本匹配"
}

install_redhat_offline() {
    local pkg_dir="$1"
    local -a rpm_files=()
    local f has_server=false

    while IFS= read -r f; do
        [ -n "$f" ] || continue
        verify_rpm_arch_match "$f"
        rpm_files+=("$f")
        if [[ "$(basename "$f")" =~ ^postgresql([0-9]+)?-server- ]]; then
            has_server=true
        fi
    done < <(find "$pkg_dir" -maxdepth 2 -type f -name '*.rpm' | sort)

    if [ ${#rpm_files[@]} -eq 0 ]; then
        fail "离线目录中未找到 .rpm 软件包：$pkg_dir"
    fi
    if [ "$has_server" != true ]; then
        fail "离线目录中缺少 PostgreSQL 服务端主 RPM 包（postgresql*-server-*.rpm）：$pkg_dir"
    fi

    echo "使用离线 RPM 事务安装 PostgreSQL（已禁用所有外部仓库，共 ${#rpm_files[@]} 个）..."
    if command_exists dnf; then
        dnf --disablerepo='*' localinstall -y "${rpm_files[@]}" || \
            fail "PostgreSQL 离线 RPM 安装失败，请确认离线依赖包完整"
    elif command_exists yum; then
        yum --disablerepo='*' localinstall -y "${rpm_files[@]}" || \
            fail "PostgreSQL 离线 RPM 安装失败，请确认离线依赖包完整"
    else
        rpm -Uvh --replacepkgs "${rpm_files[@]}" || \
            fail "PostgreSQL 离线 RPM 安装失败，请确认离线依赖包完整"
    fi
}

install_from_repo() {
    if [ "$OS_FAMILY" = "debian" ]; then
        echo "检查本地已配置 APT 仓库中的 PostgreSQL 软件包..."
        if apt-cache show "postgresql-${PG_MAJOR}" >/dev/null 2>&1; then
            apt-get install -y "postgresql-${PG_MAJOR}" || fail "通过 APT 安装 postgresql-${PG_MAJOR} 失败"
        elif apt-cache show postgresql >/dev/null 2>&1; then
            apt-get install -y postgresql || fail "通过 APT 安装 postgresql 失败"
        else
            fail "当前系统仓库未找到 PostgreSQL 软件包，请提供离线资源目录 PACKAGE_PATH"
        fi
    else
        echo "检查本地已配置 YUM/DNF 仓库中的 PostgreSQL 软件包..."
        local pkg_mgr="yum"
        command_exists dnf && pkg_mgr="dnf"
        if "$pkg_mgr" list available "postgresql${PG_MAJOR}-server" >/dev/null 2>&1; then
            "$pkg_mgr" install -y "postgresql${PG_MAJOR}-server" "postgresql${PG_MAJOR}" || \
                fail "通过 ${pkg_mgr} 安装 postgresql${PG_MAJOR}-server 失败"
        elif "$pkg_mgr" list available postgresql-server >/dev/null 2>&1; then
            "$pkg_mgr" install -y postgresql-server postgresql || \
                fail "通过 ${pkg_mgr} 安装 postgresql-server 失败"
        else
            fail "当前系统仓库未找到 PostgreSQL 软件包，请提供离线资源目录 PACKAGE_PATH"
        fi
    fi
}

ensure_managed_pg_conf() {
    local conf_file="$1"
    local listen_addr="$2"
    local pg_port="$3"
    local tmp_file="${WORK_DIR}/postgresql.conf.new"

    [ -f "${conf_file}.bak" ] || cp -p "$conf_file" "${conf_file}.bak" 2>/dev/null || true

    awk '
        BEGIN { skip = 0 }
        /^# BEGIN RELAYDOCK MANAGED$/ { skip = 1; next }
        /^# END RELAYDOCK MANAGED$/ { skip = 0; next }
        skip == 0 { print }
    ' "$conf_file" > "$tmp_file"

    cat >> "$tmp_file" <<EOF
# BEGIN RELAYDOCK MANAGED
listen_addresses = '${listen_addr}'
port = ${pg_port}
password_encryption = 'scram-sha-256'
# END RELAYDOCK MANAGED
EOF

    cat "$tmp_file" > "$conf_file"
    chown postgres:postgres "$conf_file" 2>/dev/null || true
    chmod 0640 "$conf_file" 2>/dev/null || true
}

ensure_managed_pg_hba() {
    local hba_file="$1"
    local allow_remote="$2"
    local tmp_file="${WORK_DIR}/pg_hba.conf.new"

    [ -f "${hba_file}.bak" ] || cp -p "$hba_file" "${hba_file}.bak" 2>/dev/null || true

    awk '
        BEGIN { skip = 0 }
        /^# BEGIN RELAYDOCK MANAGED$/ { skip = 1; next }
        /^# END RELAYDOCK MANAGED$/ { skip = 0; next }
        skip == 0 { print }
    ' "$hba_file" > "$tmp_file"

    {
        echo "# BEGIN RELAYDOCK MANAGED"
        echo "local   all             postgres                                peer"
        echo "host    all             all             127.0.0.1/32            scram-sha-256"
        echo "host    all             all             ::1/128                 scram-sha-256"
        if [ "$allow_remote" = "true" ]; then
            echo "host    all             all             0.0.0.0/0               scram-sha-256"
            echo "host    all             all             ::/0                    scram-sha-256"
        fi
        echo "# END RELAYDOCK MANAGED"
        cat "$tmp_file"
    } > "${tmp_file}.ordered"

    cat "${tmp_file}.ordered" > "$hba_file"
    chown postgres:postgres "$hba_file" 2>/dev/null || true
    chmod 0640 "$hba_file" 2>/dev/null || true
}

detect_or_create_service() {
    local pg_bin_dir="$1"
    local pgdata="$2"
    local conf_dir="$3"
    local detected_major="$4"
    local svc=""

    if command_exists systemctl; then
        for svc in \
            "postgresql@${detected_major}-main" \
            "postgresql-${detected_major}" \
            "postgresql"; do
            if systemctl list-unit-files --no-legend --no-pager "${svc}.service" 2>/dev/null | grep -q "^${svc}\.service"; then
                if [ "$OS_FAMILY" = "redhat" ]; then
                    mkdir -p "/etc/systemd/system/${svc}.service.d"
                    cat > "/etc/systemd/system/${svc}.service.d/override.conf" <<EOF
[Service]
Environment=PGDATA=${pgdata}
EOF
                fi
                printf '%s' "$svc"
                return 0
            fi
        done

        # 若包未提供标准 unit，则创建规范的 systemd 服务定义
        svc="postgresql"
        cat > "/etc/systemd/system/${svc}.service" <<EOF
[Unit]
Description=PostgreSQL database server
After=network-online.target
Wants=network-online.target

[Service]
Type=notify
User=postgres
Group=postgres
Environment=PGDATA=${pgdata}
ExecStart=${pg_bin_dir}/postgres -D ${pgdata} -c config_file=${conf_dir}/postgresql.conf
ExecReload=/bin/kill -HUP \$MAINPID
KillMode=mixed
KillSignal=SIGINT
TimeoutSec=infinity

[Install]
WantedBy=multi-user.target
EOF
        printf '%s' "$svc"
        return 0
    fi

    printf '%s' "postgresql"
}

main() {
    progress "Initializing" 5
    echo "PostgreSQL 安装脚本开始..."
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
    validate_password "$POSTGRES_PASSWORD"
    echo "允许远程连接: $ALLOW_REMOTE"

    PG_MAJOR=$(printf '%s' "$VERSION" | grep -oE '^[0-9]+' || true)
    if [ -z "$PG_MAJOR" ]; then
        fail "VERSION 格式无效：$VERSION"
    fi

    detect_os
    WORK_DIR=$(mktemp -d "/tmp/relaydock-pg-install.XXXXXX")
    chmod 0700 -- "$WORK_DIR"

    progress "Installing" 20
    if [ -n "$PACKAGE_PATH" ]; then
        local resolved_pkg_dir=""
        if [ -d "$PACKAGE_PATH" ]; then
            resolved_pkg_dir="$PACKAGE_PATH"
        elif [ -f "$PACKAGE_PATH" ]; then
            case "$PACKAGE_PATH" in
                *.deb|*.rpm)
                    resolved_pkg_dir="$(dirname "$PACKAGE_PATH")"
                    ;;
                *.tar.gz|*.tgz)
                    resolved_pkg_dir="${WORK_DIR}/extracted"
                    mkdir -p "$resolved_pkg_dir"
                    tar -xzf "$PACKAGE_PATH" -C "$resolved_pkg_dir" || fail "解压离线安装包失败：$PACKAGE_PATH"
                    ;;
                *)
                    fail "不支持的离线安装包格式：$PACKAGE_PATH"
                    ;;
            esac
        else
            fail "PACKAGE_PATH 不存在：$PACKAGE_PATH"
        fi

        if is_postgres_installed; then
            echo "检测到本机已安装 PostgreSQL，跳过软件包安装步骤，继续完成配置"
        elif [ "$OS_FAMILY" = "debian" ]; then
            install_debian_offline "$resolved_pkg_dir"
        else
            install_redhat_offline "$resolved_pkg_dir"
        fi
    else
        if is_postgres_installed; then
            echo "检测到本机已安装 PostgreSQL，继续完成配置"
        else
            install_from_repo
        fi
    fi

    progress "Preparing" 50
    PG_BIN_DIR=$(find_postgres_bin_dir "$PG_MAJOR" || true)
    if [ -z "$PG_BIN_DIR" ] || [ ! -x "${PG_BIN_DIR}/postgres" ]; then
        fail "安装后未找到 postgres 服务端二进制文件"
    fi

    POSTGRES_BIN="${PG_BIN_DIR}/postgres"
    INITDB_BIN="${PG_BIN_DIR}/initdb"
    PSQL_BIN="${PG_BIN_DIR}/psql"
    [ -x "$PSQL_BIN" ] || PSQL_BIN=$(command -v psql 2>/dev/null || true)
    PG_ISREADY_BIN="${PG_BIN_DIR}/pg_isready"
    [ -x "$PG_ISREADY_BIN" ] || PG_ISREADY_BIN=$(command -v pg_isready 2>/dev/null || true)

    INSTALLED_VERSION=$("$POSTGRES_BIN" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n 1 || true)
    DETECTED_MAJOR=$(printf '%s' "${INSTALLED_VERSION:-$PG_MAJOR}" | grep -oE '^[0-9]+' || echo "$PG_MAJOR")

    if ! id postgres >/dev/null 2>&1; then
        useradd --system --home-dir /var/lib/postgresql --shell /bin/bash postgres 2>/dev/null || true
    fi

    local effective_pgdata=""
    local config_dir=""
    if [ "$OS_FAMILY" = "debian" ]; then
        if [ "$DATA_DIRECTORY" = "/var/lib/postgresql" ]; then
            effective_pgdata="/var/lib/postgresql/${DETECTED_MAJOR}/main"
            config_dir="/etc/postgresql/${DETECTED_MAJOR}/main"
        else
            effective_pgdata="$DATA_DIRECTORY"
            config_dir="/etc/postgresql/${DETECTED_MAJOR}/main"
        fi
    else
        if [ "$DATA_DIRECTORY" = "/var/lib/postgresql" ]; then
            if [ -f "/var/lib/pgsql/${DETECTED_MAJOR}/data/PG_VERSION" ]; then
                effective_pgdata="/var/lib/pgsql/${DETECTED_MAJOR}/data"
            elif [ -f "/var/lib/pgsql/data/PG_VERSION" ]; then
                effective_pgdata="/var/lib/pgsql/data"
            else
                effective_pgdata="/var/lib/postgresql/${DETECTED_MAJOR}/data"
            fi
        else
            effective_pgdata="$DATA_DIRECTORY"
        fi
        config_dir="$effective_pgdata"
    fi

    mkdir -p "$effective_pgdata" /run/postgresql
    chown -R postgres:postgres "$effective_pgdata" /run/postgresql
    chmod 0700 "$effective_pgdata"

    if [ ! -f "${effective_pgdata}/PG_VERSION" ]; then
        if [ "$OS_FAMILY" = "debian" ] && command_exists pg_createcluster && [ "$DATA_DIRECTORY" = "/var/lib/postgresql" ]; then
            pg_createcluster "$DETECTED_MAJOR" main --datadir="$effective_pgdata" --port="$PORT" >/dev/null 2>&1 || true
        fi
        if [ ! -f "${effective_pgdata}/PG_VERSION" ]; then
            [ -x "$INITDB_BIN" ] || fail "缺少 initdb 工具，无法初始化 PostgreSQL 数据目录"
            echo "初始化 PostgreSQL 数据目录: $effective_pgdata"
            run_as_postgres "$INITDB_BIN" -D "$effective_pgdata" --encoding=UTF8 --auth-local=peer --auth-host=scram-sha-256 >/dev/null
        fi
    fi

    local pg_conf="${config_dir}/postgresql.conf"
    local pg_hba="${config_dir}/pg_hba.conf"
    if [ ! -f "$pg_conf" ] && [ -f "${effective_pgdata}/postgresql.conf" ]; then
        config_dir="$effective_pgdata"
        pg_conf="${effective_pgdata}/postgresql.conf"
        pg_hba="${effective_pgdata}/pg_hba.conf"
    fi
    [ -f "$pg_conf" ] || fail "未找到 postgresql.conf：$pg_conf"
    [ -f "$pg_hba" ] || fail "未找到 pg_hba.conf：$pg_hba"

    # 若 Debian 集群使用了自定义数据目录，确保 postgresql.conf 中的 data_directory 与之一致
    if [ "$OS_FAMILY" = "debian" ] && [ "$config_dir" != "$effective_pgdata" ]; then
        if grep -Eq '^[[:space:]]*data_directory[[:space:]]*=' "$pg_conf"; then
            sed -i -E "s|^[[:space:]]*data_directory[[:space:]]*=.*|data_directory = '${effective_pgdata}'|" "$pg_conf"
        else
            printf "\ndata_directory = '%s'\n" "$effective_pgdata" >> "$pg_conf"
        fi
    fi

    progress "Configuring" 65
    local listen_addr="127.0.0.1"
    if [ "$ALLOW_REMOTE" = "true" ]; then
        listen_addr="0.0.0.0"
    fi

    ensure_managed_pg_conf "$pg_conf" "$listen_addr" "$PORT"
    ensure_managed_pg_hba "$pg_hba" "$ALLOW_REMOTE"

    SERVICE_NAME=$(detect_or_create_service "$PG_BIN_DIR" "$effective_pgdata" "$config_dir" "$DETECTED_MAJOR")

    progress "Starting" 75
    if command_exists systemctl && [ -d /run/systemd/system ]; then
        systemctl daemon-reload || true
        systemctl enable "$SERVICE_NAME" >/dev/null 2>&1 || true
        systemctl restart "$SERVICE_NAME" || fail "启动 PostgreSQL 服务失败：$SERVICE_NAME"
    elif command_exists service; then
        service "$SERVICE_NAME" restart || fail "启动 PostgreSQL 服务失败：$SERVICE_NAME"
    else
        fail "未找到可用的服务管理工具（systemctl / service）"
    fi

    local ready=false i
    for i in $(seq 1 30); do
        if is_port_listening "$PORT"; then
            if [ -n "$PG_ISREADY_BIN" ]; then
                if timeout 5s "$PG_ISREADY_BIN" -h 127.0.0.1 -p "$PORT" -t 3 >/dev/null 2>&1; then
                    ready=true
                    break
                fi
            else
                ready=true
                break
            fi
        fi
        sleep 2
    done

    if [ "$ready" != true ]; then
        if command_exists systemctl; then
            journalctl -u "$SERVICE_NAME" -n 40 --no-pager 2>/dev/null || true
        fi
        fail "PostgreSQL 启动后在端口 $PORT 未就绪"
    fi

    progress "Securing" 88
    [ -n "$PSQL_BIN" ] || fail "未找到 psql 客户端，无法初始化 postgres 超级用户密码"

    # 通过 stdin 管道设置密码，严禁将明文密码暴露于命令行参数或日志输出
    local escaped_pwd_sql
    escaped_pwd_sql=$(pg_sql_literal "$POSTGRES_PASSWORD")
    if ! printf '%s\n' \
        "SET log_statement = 'none';" \
        "SET standard_conforming_strings = on;" \
        "ALTER ROLE postgres WITH PASSWORD ${escaped_pwd_sql};" | \
        run_as_postgres "$PSQL_BIN" --no-psqlrc -v ON_ERROR_STOP=1 -p "$PORT" -d postgres >/dev/null 2>&1; then
        fail "初始化 postgres 超级用户密码失败"
    fi

    # 使用 0600 临时 PGPASSFILE 验证 TCP 凭据可用性（进程命令行与环境变量均不含明文密码）
    local pgpass_file="${WORK_DIR}/.pgpass"
    local escaped_pgpass
    escaped_pgpass=$(pgpass_escape "$POSTGRES_PASSWORD")
    umask 077
    printf '127.0.0.1:%s:postgres:postgres:%s\n' "$PORT" "$escaped_pgpass" > "$pgpass_file"
    chmod 0600 "$pgpass_file"

    if ! PGPASSFILE="$pgpass_file" timeout 10s "$PSQL_BIN" --no-psqlrc -h 127.0.0.1 -p "$PORT" -U postgres -d postgres -w -tAc "SELECT 1;" >/dev/null 2>&1; then
        rm -f "$pgpass_file"
        fail "PostgreSQL TCP 认证连通性校验失败"
    fi
    rm -f "$pgpass_file"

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
    echo "PostgreSQL 安装与配置完成！"
    echo "连接信息: Host=${listen_addr}, Port=${PORT}, User=postgres, Password=<已隐藏>"
    echo ""
    echo "--- MACHINE READABLE ---"
    echo "INSTALLED: true"
    echo "VERSION: ${INSTALLED_VERSION:-$VERSION}"
    echo "RUNNING: true"
    echo "PORT: ${PORT}"
    echo "SERVICE_NAME: ${SERVICE_NAME:-unknown}"
    echo "CONFIG_PATH: ${pg_conf:-unknown}"
    echo "BIND_ADDRESS: ${listen_addr}"
    echo "ALLOW_REMOTE_EFFECTIVE: ${ALLOW_REMOTE}"
    echo "READY: true"
    echo "STAGE:SUCCESS"
    echo "------------------------"
}

main "$@"
