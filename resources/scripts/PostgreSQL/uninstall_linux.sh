#!/bin/bash
set -euo pipefail

PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"
export PATH

export TERM=dumb
export DEBIAN_FRONTEND=noninteractive
export DEBCONF_NONINTERACTIVE_SEEN=true
export DEBCONF_FRONTEND=noninteractive

KEEP_DATA_RAW="${KEEP_DATA:-true}"
DATA_DIRECTORY="${DATA_DIRECTORY:-/var/lib/postgresql}"
TARGET_ARCH="${TARGET_ARCH:-}"

for arg in "$@"; do
    case "$arg" in
        --keep-data)
            KEEP_DATA_RAW="true"
            ;;
        --purge-data)
            KEEP_DATA_RAW="false"
            ;;
    esac
done

LOG_FILE="uninstall.log"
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
            fail "DATA_DIRECTORY 须为规范的绝对路径：$p"
            ;;
        /bin|/boot|/dev|/etc|/home|/lib|/lib64|/opt|/proc|/root|/run|/sbin|/sys|/tmp|/usr|/var|/var/lib)
            fail "DATA_DIRECTORY 不能指向系统关键根目录：$p"
            ;;
        /proc/*|/sys/*|/dev/*|/etc/*)
            fail "DATA_DIRECTORY 不能位于系统受保护目录内：$p"
            ;;
    esac
}

detect_distro() {
    OS_ID=""
    if [ -r /etc/os-release ]; then
        OS_ID=$(awk -F= '$1 == "ID" { gsub(/^["'\'']|["'\'']$/, "", $2); print tolower($2); exit }' /etc/os-release 2>/dev/null || true)
    fi
    case "$OS_ID" in
        ubuntu|debian)
            DISTRO_FAMILY="debian"
            ;;
        centos|rhel|rocky|almalinux|ol|fedora)
            DISTRO_FAMILY="redhat"
            ;;
        *)
            if command_exists dpkg-query; then
                DISTRO_FAMILY="debian"
            elif command_exists rpm; then
                DISTRO_FAMILY="redhat"
            else
                fail "无法识别操作系统包管理器：${OS_ID:-未知}"
            fi
            ;;
    esac

    if [ -n "$TARGET_ARCH" ]; then
        local host_arch want_arch
        host_arch=$(normalize_arch "$(uname -m 2>/dev/null || true)" || true)
        want_arch=$(normalize_arch "$TARGET_ARCH" || true)
        if [ -z "$host_arch" ] || [ -z "$want_arch" ] || [ "$host_arch" != "$want_arch" ]; then
            fail "CPU 架构不匹配：TARGET_ARCH=${TARGET_ARCH}，远端架构=${host_arch:-未知}"
        fi
    fi
}

detect_pg_port() {
    local conf port
    for conf in \
        $(find /etc/postgresql /var/lib/pgsql /var/lib/postgresql -maxdepth 3 -type f -name 'postgresql.conf' 2>/dev/null | sort -Vr); do
        [ -r "$conf" ] || continue
        port=$(awk '
            /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
            match($0, /^[[:space:]]*port[[:space:]]*=[[:space:]]*/) {
                val = substr($0, RLENGTH + 1)
                sub(/[[:space:]]*#.*$/, "", val)
                gsub(/[\047"[:space:]\r]/, "", val)
                if (val ~ /^[0-9]+$/) p = val
            }
            END { if (p != "") print p }
        ' "$conf" 2>/dev/null || true)
        if [ -n "$port" ]; then
            printf '%s' "$port"
            return 0
        fi
    done
    printf '%s' "5432"
}

has_pg_process() {
    if command_exists pgrep; then
        pgrep -x postgres >/dev/null 2>&1 || pgrep -x postmaster >/dev/null 2>&1
        return $?
    fi
    local comm_file comm_name
    for comm_file in /proc/[0-9]*/comm; do
        [ -r "$comm_file" ] || continue
        read -r comm_name < "$comm_file" 2>/dev/null || continue
        if [ "$comm_name" = "postgres" ] || [ "$comm_name" = "postmaster" ]; then
            return 0
        fi
    done
    return 1
}

stop_pg_processes() {
    if ! has_pg_process; then
        return 0
    fi
    if command_exists pkill; then
        pkill -15 -x postgres 2>/dev/null || true
        pkill -15 -x postmaster 2>/dev/null || true
    fi
    local i
    for i in $(seq 1 5); do
        if ! has_pg_process; then
            return 0
        fi
        sleep 1
    done
    if has_pg_process && command_exists pkill; then
        pkill -9 -x postgres 2>/dev/null || true
        pkill -9 -x postmaster 2>/dev/null || true
        sleep 1
    fi
}

snapshot_non_target_packages() {
    if [ "$DISTRO_FAMILY" = "debian" ]; then
        dpkg-query -W -f='${Package}:${Architecture}\t${db:Status-Status}\t${Version}\n' 2>/dev/null |
            awk -F '\t' '$2 == "installed" && $1 !~ /^postgresql(-[0-9]+|-client(-[0-9]+|-common)?|-common|-contrib(-[0-9]+)?|-doc(-[0-9]+)?|-pl[a-z0-9-]+)?:/' |
            LC_ALL=C sort | sha256sum | awk '{print $1}'
    else
        rpm -qa --qf '%{NAME}\t%{EPOCH}:%{VERSION}-%{RELEASE}.%{ARCH}\n' 2>/dev/null |
            awk -F '\t' '$1 !~ /^postgresql([0-9]+)?(-server|-contrib|-docs|-plpython|-plperl|-pltcl)?$/' |
            LC_ALL=C sort | sha256sum | awk '{print $1}'
    fi
}

snapshot_non_target_services() {
    local out_file="$1"
    : > "$out_file"
    if [ -d /run/systemd/system ] && command_exists systemctl; then
        systemctl list-units --type=service --state=active --no-pager --no-legend --plain 2>/dev/null |
            awk '$1 !~ /^postgresql/ && NF > 0 { print $1 }' |
            LC_ALL=C sort -u > "$out_file" || true
    fi
}

snapshot_data_state() {
    local d has_dir="false" inode="" entries_hash=""
    for d in "$DATA_DIRECTORY" /var/lib/pgsql; do
        if [ -d "$d" ] && [ ! -L "$d" ]; then
            has_dir="true"
            inode=$(stat -c '%d:%i' -- "$d" 2>/dev/null || true)
            entries_hash=$(find "$d" -mindepth 1 -maxdepth 2 -printf '%P\t%y\n' 2>/dev/null | LC_ALL=C sort | sha256sum | awk '{print $1}')
            printf 'DIR=%s|HAS=%s|INODE=%s|HASH=%s\n' "$d" "$has_dir" "$inode" "$entries_hash"
        else
            printf 'DIR=%s|HAS=false\n' "$d"
        fi
    done
}

main() {
    progress "Initializing" 5
    echo "PostgreSQL 卸载脚本开始..."

    if [ "$(id -u)" -ne 0 ]; then
        fail "卸载操作需要 root 权限"
    fi

    case "$(to_lower "$KEEP_DATA_RAW")" in
        true|1|yes) KEEP_DATA_MODE="true" ;;
        false|0|no) KEEP_DATA_MODE="false" ;;
        *) fail "KEEP_DATA 参数无效（须为 true 或 false）：$KEEP_DATA_RAW" ;;
    esac

    validate_safe_data_dir "$DATA_DIRECTORY"
    detect_distro
    PG_PORT=$(detect_pg_port)

    WORK_DIR=$(mktemp -d "/tmp/relaydock-pg-uninstall.XXXXXX")
    chmod 0700 -- "$WORK_DIR"

    echo "保留数据模式: $KEEP_DATA_MODE"
    echo "数据目录: $DATA_DIRECTORY"

    progress "Snapshotting" 15
    local before_pkgs before_svcs after_svcs before_data after_data
    before_svcs="${WORK_DIR}/svcs.before"
    after_svcs="${WORK_DIR}/svcs.after"
    before_data="${WORK_DIR}/data.before"
    after_data="${WORK_DIR}/data.after"

    before_pkgs=$(snapshot_non_target_packages)
    snapshot_non_target_services "$before_svcs"

    progress "Stopping" 30
    if [ -d /run/systemd/system ] && command_exists systemctl; then
        local unit
        while IFS= read -r unit; do
            [ -n "$unit" ] || continue
            systemctl stop "$unit" >/dev/null 2>&1 || true
            systemctl disable "$unit" >/dev/null 2>&1 || true
        done < <(
            {
                systemctl list-units --type=service --all --no-legend --plain 'postgresql*' 2>/dev/null | awk '{print $1}'
                systemctl list-unit-files --no-legend --no-pager 'postgresql*.service' 2>/dev/null | awk '{print $1}'
            } | sort -u || true
        )
    fi
    stop_pg_processes

    snapshot_data_state > "$before_data"

    progress "Uninstalling" 55
    local remove_rc=0
    local -a installed_pkgs=()
    local pkg

    if [ "$DISTRO_FAMILY" = "debian" ]; then
        while IFS= read -r pkg; do
            [ -n "$pkg" ] && installed_pkgs+=("$pkg")
        done < <(dpkg-query -W -f='${Package}\t${db:Status-Status}\n' 2>/dev/null |
            awk -F '\t' '$2 == "installed" && $1 ~ /^postgresql(-[0-9]+|-client(-[0-9]+|-common)?|-common|-contrib(-[0-9]+)?|-doc(-[0-9]+)?|-pl[a-z0-9-]+)?$/ { print $1 }' | sort -u || true)

        if [ ${#installed_pkgs[@]} -gt 0 ]; then
            echo "准备离线卸载 PostgreSQL DEB 软件包：${installed_pkgs[*]}"
            if ! dpkg --no-act --remove "${installed_pkgs[@]}" >/dev/null 2>&1; then
                fail "存在依赖 PostgreSQL 的非目标软件包，已拒绝卸载以保护系统完整性"
            fi

            local empty_list="${WORK_DIR}/empty.list"
            local empty_parts="${WORK_DIR}/empty.d"
            local lists_dir="${WORK_DIR}/lists"
            local archives_dir="${WORK_DIR}/archives"
            local apt_conf="${WORK_DIR}/apt.conf"
            : > "$empty_list"
            mkdir -p "$empty_parts" "${lists_dir}/partial" "${archives_dir}/partial"
            cat > "$apt_conf" <<EOF
Dir::Etc::main "/dev/null";
Dir::Etc::parts "${empty_parts}";
Dir::Etc::sourcelist "/dev/null";
Dir::Etc::sourceparts "-";
Dir::State::lists "${lists_dir}";
Dir::Cache::archives "${archives_dir}";
Acquire::Languages "none";
Acquire::Retries "0";
EOF
            local apt_action="remove"
            [ "$KEEP_DATA_MODE" = "false" ] && apt_action="purge"
            if ! APT_CONFIG="$apt_conf" apt-get -o "Dir::Etc::sourcelist=${empty_list}" -y --no-download "$apt_action" "${installed_pkgs[@]}"; then
                remove_rc=1
            fi
        else
            echo "未检测到已安装的 PostgreSQL DEB 软件包，跳过包移除"
        fi
    else
        while IFS= read -r pkg; do
            [ -n "$pkg" ] && installed_pkgs+=("$pkg")
        done < <(rpm -qa --qf '%{NAME}\n' 2>/dev/null |
            awk '$0 ~ /^postgresql([0-9]+)?(-server|-contrib|-docs|-plpython|-plperl|-pltcl)?$/ { print $0 }' | sort -u || true)

        if [ ${#installed_pkgs[@]} -gt 0 ]; then
            echo "准备离线卸载 PostgreSQL RPM 软件包：${installed_pkgs[*]}"
            if ! rpm -e --test "${installed_pkgs[@]}" >/dev/null 2>&1; then
                fail "存在依赖 PostgreSQL 的非目标 RPM 软件包，已拒绝卸载以保护系统完整性"
            fi
            local pkg_mgr="yum"
            command_exists dnf && pkg_mgr="dnf"
            if ! "$pkg_mgr" --disablerepo='*' --setopt=clean_requirements_on_remove=0 -y remove "${installed_pkgs[@]}"; then
                remove_rc=1
            fi
        else
            echo "未检测到已安装的 PostgreSQL RPM 软件包，跳过包移除"
        fi
    fi

    progress "Cleaning" 80
    if [ "$KEEP_DATA_MODE" = "false" ]; then
        local cleanup_dir
        for cleanup_dir in \
            "$DATA_DIRECTORY" \
            /var/lib/postgresql \
            /var/lib/pgsql \
            /etc/postgresql \
            /var/log/postgresql \
            /run/postgresql; do
            if [ -e "$cleanup_dir" ] && [ ! -L "$cleanup_dir" ]; then
                rm -rf -- "$cleanup_dir"
            fi
        done
        rm -rf /etc/systemd/system/postgresql*.service /etc/systemd/system/postgresql*.service.d 2>/dev/null || true
    fi

    if [ -d /run/systemd/system ] && command_exists systemctl; then
        systemctl daemon-reload >/dev/null 2>&1 || true
        systemctl reset-failed >/dev/null 2>&1 || true
    fi

    if command_exists firewall-cmd; then
        firewall-cmd --permanent --remove-port="${PG_PORT}/tcp" >/dev/null 2>&1 || true
        firewall-cmd --reload >/dev/null 2>&1 || true
    fi

    local still_installed="false"
    if find /usr/lib/postgresql /usr/pgsql-* /usr/bin /usr/sbin /usr/local/bin -maxdepth 3 -type f -name postgres 2>/dev/null | grep -q .; then
        still_installed="true"
    fi

    local still_running="false"
    if has_pg_process; then
        still_running="true"
    fi

    snapshot_data_state > "$after_data"
    local data_preserved="false"
    if [ "$KEEP_DATA_MODE" = "true" ]; then
        if cmp -s -- "$before_data" "$after_data"; then
            data_preserved="true"
        else
            echo "警告：数据目录校验与卸载前不一致"
        fi
    fi

    local after_pkgs non_targets_unchanged="true" stopped_svcs=""
    after_pkgs=$(snapshot_non_target_packages)
    snapshot_non_target_services "$after_svcs"
    if [ "$before_pkgs" != "$after_pkgs" ]; then
        echo "警告：检测到非目标软件包集合在卸载前后发生变化"
        non_targets_unchanged="false"
    fi
    stopped_svcs=$(comm -23 "$before_svcs" "$after_svcs" 2>/dev/null || true)
    if [ -n "$stopped_svcs" ]; then
        echo "警告：检测到非目标运行服务被停止：$(printf '%s' "$stopped_svcs" | tr '\n' ' ')"
        non_targets_unchanged="false"
    fi

    progress "Complete" 100
    echo ""
    echo "--- MACHINE READABLE ---"
    echo "INSTALLED: ${still_installed}"
    echo "RUNNING: ${still_running}"
    echo "PORT: ${PG_PORT}"
    echo "DATA_PRESERVED: ${data_preserved}"
    echo "NON_TARGETS_UNCHANGED: ${non_targets_unchanged}"

    if [ "$remove_rc" -ne 0 ] || [ "$still_installed" = "true" ] || [ "$still_running" = "true" ] || \
       [ "$non_targets_unchanged" != "true" ] || { [ "$KEEP_DATA_MODE" = "true" ] && [ "$data_preserved" != "true" ]; }; then
        echo "STAGE:FAILED"
        echo "------------------------"
        exit 1
    fi

    echo "STAGE:SUCCESS"
    echo "------------------------"
    echo "PostgreSQL 卸载完成！"
    exit 0
}

main "$@"
