#!/bin/bash
set -euo pipefail

PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"
export PATH

export DEBIAN_FRONTEND=noninteractive
export DEBCONF_NONINTERACTIVE_SEEN=true
export DEBCONF_FRONTEND=noninteractive

KEEP_DATA_RAW="${KEEP_DATA:-true}"
DATA_DIR_EXPLICIT="${DATA_DIR:-}"
EFFECTIVE_DATA_DIR="${DATA_DIR:-/var/lib/docker}"
ETC_DOCKER="/etc/docker"
DAEMON_JSON="/etc/docker/daemon.json"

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

WORK_DIR=""
cleanup_work() {
    if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
        rm -rf -- "$WORK_DIR"
    fi
}
trap cleanup_work EXIT

log() {
    printf '[Docker] %s\n' "$*"
}

progress() {
    printf 'PROGRESS:%s:%s\n' "$1" "$2"
}

status() {
    printf '%s:%s\n' "$1" "$2"
}

fail() {
    printf '[Docker][错误] %s\n' "$*" >&2
    printf 'STAGE:FAILED\n'
    exit 1
}

command_exists() {
    command -v "$1" >/dev/null 2>&1
}

to_lower() {
    printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]'
}

normalize_arch() {
    case "$(to_lower "${1:-}")" in
        amd64|x86_64|x64) printf '%s\n' "amd64" ;;
        arm64|aarch64) printf '%s\n' "arm64" ;;
        *) return 1 ;;
    esac
}

stream_cmd() {
    local tag="$1"
    shift
    local rc=0
    set +e
    "$@" 2>&1 | sed -u "s/^/[${tag}] /"
    rc=${PIPESTATUS[0]}
    set -e
    return "$rc"
}

validate_safe_data_dir() {
    local p="$1"
    if [ -z "$p" ]; then
        fail "数据目录不能为空"
    fi
    case "$p" in
        /*) ;;
        *) fail "数据目录必须为绝对路径：${p}" ;;
    esac
    case "$p" in
        /|*/|*"//"*|*/.|*/./*|*/..|*/../*|*$'\n'*|*$'\r'*|*$'\t'*)
            fail "数据目录须为规范的绝对路径（不得包含重复斜杠、尾随斜杠、相对跳转或控制字符）：${p}"
            ;;
    esac
    case "$p" in
        /bin|/boot|/dev|/etc|/home|/lib|/lib64|/opt|/proc|/root|/run|/sbin|/sys|/tmp|/usr|/var|/var/lib)
            fail "数据目录不能指向系统关键根目录：${p}"
            ;;
        /proc/*|/sys/*|/dev/*|/etc/*)
            fail "数据目录不能位于系统受保护目录内：${p}"
            ;;
    esac
}

has_dockerd_process() {
    if command_exists pgrep; then
        pgrep -x dockerd >/dev/null 2>&1
        return $?
    fi
    if command_exists pidof; then
        pidof dockerd >/dev/null 2>&1
        return $?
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

stop_dockerd_process() {
    if ! has_dockerd_process; then
        return 0
    fi
    if command_exists pkill; then
        pkill -15 -x dockerd 2>/dev/null || true
    fi
    local i
    for i in $(seq 1 5); do
        if ! has_dockerd_process; then
            return 0
        fi
        sleep 1
    done
    if has_dockerd_process && command_exists pkill; then
        pkill -9 -x dockerd 2>/dev/null || true
        sleep 1
    fi
}

detect_distro() {
    OS_ID=""
    if [ -r /etc/os-release ]; then
        OS_ID="$(awk -F= '$1 == "ID" { gsub(/^["'\'']|["'\'']$/, "", $2); print tolower($2); exit }' /etc/os-release 2>/dev/null || true)"
    fi
    if [ -z "$OS_ID" ] && [ -f /etc/redhat-release ]; then
        OS_ID="centos"
    fi

    case "$OS_ID" in
        ubuntu|debian)
            DISTRO_FAMILY="debian"
            ;;
        centos|rhel)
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

    if [ -n "${TARGET_OS:-}" ]; then
        local want_os
        want_os="$(to_lower "$TARGET_OS")"
        if [ "$want_os" = "ubuntu" ] && [ "$DISTRO_FAMILY" != "debian" ]; then
            fail "TARGET_OS (${TARGET_OS}) 与远端发行版 (${OS_ID:-未知}) 不一致"
        fi
        if [ "$want_os" = "centos" ] && [ "$DISTRO_FAMILY" != "redhat" ]; then
            fail "TARGET_OS (${TARGET_OS}) 与远端发行版 (${OS_ID:-未知}) 不一致"
        fi
    fi

    if [ -n "${TARGET_ARCH:-}" ]; then
        local host_arch want_arch
        host_arch="$(normalize_arch "$(uname -m 2>/dev/null || true)" || true)"
        want_arch="$(normalize_arch "$TARGET_ARCH" || true)"
        if [ -z "$host_arch" ] || [ -z "$want_arch" ] || [ "$host_arch" != "$want_arch" ]; then
            fail "CPU 架构不匹配：TARGET_ARCH=${TARGET_ARCH}，远端架构=${host_arch:-未知}"
        fi
    fi
}

snapshot_non_target_packages() {
    if [ "$DISTRO_FAMILY" = "debian" ]; then
        dpkg-query -W -f='${Package}:${Architecture}\t${db:Status-Status}\t${Version}\n' 2>/dev/null |
            awk -F '\t' '$2 == "installed" && $1 !~ /^(docker-ce|docker-ce-cli|containerd\.io|docker-buildx-plugin|docker-compose-plugin|docker-ce-rootless-extras):/' |
            LC_ALL=C sort | sha256sum | awk '{print $1}'
    else
        rpm -qa --qf '%{NAME}\t%{EPOCH}:%{VERSION}-%{RELEASE}.%{ARCH}\n' 2>/dev/null |
            awk -F '\t' '$1 !~ /^(docker-ce|docker-ce-cli|containerd\.io|docker-buildx-plugin|docker-compose-plugin|docker-ce-rootless-extras)$/' |
            LC_ALL=C sort | sha256sum | awk '{print $1}'
    fi
}

snapshot_non_target_services() {
    local out_file="$1"
    : > "$out_file"
    if [ -d /run/systemd/system ] && command_exists systemctl; then
        systemctl list-units --type=service --state=active --no-pager --no-legend --plain 2>/dev/null |
            awk '$1 != "docker.service" && $1 != "containerd.service" && NF > 0 { print $1 }' |
            LC_ALL=C sort -u > "$out_file" || true
    fi
}

snapshot_data_state() {
    local prefix="$1"
    local has_data="false" data_inode="" data_entries_hash=""
    local has_etc="false" has_daemon_json="false" daemon_json_hash=""

    if [ -d "$EFFECTIVE_DATA_DIR" ] && [ ! -L "$EFFECTIVE_DATA_DIR" ]; then
        has_data="true"
        data_inode="$(stat -c '%d:%i' -- "$EFFECTIVE_DATA_DIR" 2>/dev/null || true)"
        data_entries_hash="$(find "$EFFECTIVE_DATA_DIR" -mindepth 1 -maxdepth 1 -printf '%f\t%y\n' 2>/dev/null | LC_ALL=C sort | sha256sum | awk '{print $1}')"
    fi

    if [ -d "$ETC_DOCKER" ] && [ ! -L "$ETC_DOCKER" ]; then
        has_etc="true"
    fi

    if [ -f "$DAEMON_JSON" ] && [ ! -L "$DAEMON_JSON" ]; then
        has_daemon_json="true"
        daemon_json_hash="$(sha256sum -- "$DAEMON_JSON" 2>/dev/null | awk '{print $1}')"
    fi

    printf '%s_HAS_DATA=%s\n%s_DATA_INODE=%s\n%s_DATA_HASH=%s\n%s_HAS_ETC=%s\n%s_HAS_JSON=%s\n%s_JSON_HASH=%s\n' \
        "$prefix" "$has_data" \
        "$prefix" "$data_inode" \
        "$prefix" "$data_entries_hash" \
        "$prefix" "$has_etc" \
        "$prefix" "$has_daemon_json" \
        "$prefix" "$daemon_json_hash"
}

deb_pkg_installed() {
    local status_str
    status_str="$(dpkg-query -W -f='${Status}' "$1" 2>/dev/null || true)"
    [ "$status_str" = "install ok installed" ]
}

main() {
    progress "初始化卸载环境" 5
    if [ "$(id -u)" -ne 0 ]; then
        fail "卸载操作需要 root 权限，请使用 root 或已授权管理员身份执行"
    fi

    case "$(to_lower "$KEEP_DATA_RAW")" in
        true|1|yes)
            KEEP_DATA_MODE="true"
            ;;
        false|0|no)
            KEEP_DATA_MODE="false"
            ;;
        *)
            fail "KEEP_DATA 参数无效（须为 true 或 false）：${KEEP_DATA_RAW}"
            ;;
    esac

    detect_distro

    if { [ -z "$DATA_DIR_EXPLICIT" ] || { [ "$DATA_DIR_EXPLICIT" = "/var/lib/docker" ] && [ ! -d "/var/lib/docker" ]; }; } && [ -r "$DAEMON_JSON" ]; then
        local cfg_root
        cfg_root="$(sed -nE 's/.*"data-root"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$DAEMON_JSON" 2>/dev/null | head -n 1 || true)"
        if [ -n "$cfg_root" ]; then
            EFFECTIVE_DATA_DIR="$cfg_root"
        fi
    fi
    validate_safe_data_dir "$EFFECTIVE_DATA_DIR"

    WORK_DIR="$(mktemp -d "/tmp/relaydock-docker-uninstall.XXXXXX")"
    chmod 0700 -- "$WORK_DIR"

    log "开始卸载 Docker（发行版=${OS_ID:-未知}，保留数据=${KEEP_DATA_MODE}，数据目录=${EFFECTIVE_DATA_DIR}）"

    # 1. 卸载前记录非目标软件包与非目标服务快照
    progress "记录卸载前资产快照" 15
    local before_packages before_services_file after_services_file
    before_services_file="${WORK_DIR}/services.before"
    after_services_file="${WORK_DIR}/services.after"

    before_packages="$(snapshot_non_target_packages)"
    snapshot_non_target_services "$before_services_file"

    # 2. 停止并禁用 docker.socket / docker.service / containerd.service
    progress "停止并禁用服务" 30
    if [ -d /run/systemd/system ] && command_exists systemctl; then
        local unit
        for unit in docker.socket docker.service containerd.service; do
            systemctl stop "$unit" >/dev/null 2>&1 || true
            systemctl disable "$unit" >/dev/null 2>&1 || true
        done
    fi
    stop_dockerd_process

    # 停服后再对数据目录与配置做一致性快照，确保停服刷盘完成
    local before_data_file after_data_file
    before_data_file="${WORK_DIR}/data.before"
    after_data_file="${WORK_DIR}/data.after"
    snapshot_data_state "STATE" > "$before_data_file"

    # 3. 离线卸载仅属于 Docker 的软件包（严禁触碰 OS 基础依赖）
    progress "移除 Docker 软件包" 55
    local -a candidate_pkgs=()
    local -a installed_pkgs=()
    local pkg remove_rc=0

    if [ "$DISTRO_FAMILY" = "debian" ]; then
        candidate_pkgs=(
            docker-ce
            docker-ce-cli
            containerd.io
            docker-buildx-plugin
            docker-compose-plugin
            docker-ce-rootless-extras
        )
        for pkg in "${candidate_pkgs[@]}"; do
            if deb_pkg_installed "$pkg"; then
                installed_pkgs+=("$pkg")
            fi
        done

        if [ "${#installed_pkgs[@]}" -eq 0 ]; then
            log "未检测到已安装的 Docker DEB 软件包，跳过卸载步骤"
        else
            log "准备离线卸载 DEB 软件包：${installed_pkgs[*]}"
            if ! stream_cmd "dpkg-check" dpkg --no-act --remove "${installed_pkgs[@]}"; then
                fail "存在依赖 Docker 的非目标软件包，已拒绝卸载以保护系统完整性"
            fi

            local empty_list="${WORK_DIR}/empty.list"
            local empty_parts="${WORK_DIR}/empty.d"
            local lists_dir="${WORK_DIR}/lists"
            local archives_dir="${WORK_DIR}/archives"
            local apt_conf="${WORK_DIR}/apt.conf"
            : > "$empty_list"
            mkdir -p -- "$empty_parts" "${lists_dir}/partial" "${archives_dir}/partial"
            cat > "$apt_conf" <<EOF
Dir::Etc::main "/dev/null";
Dir::Etc::parts "${empty_parts}";
Dir::Etc::sourcelist "/dev/null";
Dir::Etc::sourceparts "-";
Dir::State::lists "${lists_dir}";
Dir::Cache::archives "${archives_dir}";
Dir::Cache::pkgcache "${WORK_DIR}/pkgcache.bin";
Dir::Cache::srcpkgcache "${WORK_DIR}/srcpkgcache.bin";
Acquire::Languages "none";
Acquire::Retries "0";
APT::Sandbox::User "root";
EOF
            export APT_CONFIG="$apt_conf"

            local apt_action="remove"
            if [ "$KEEP_DATA_MODE" = "false" ]; then
                apt_action="purge"
            fi
            if ! stream_cmd "apt-remove" apt-get -o "Dir::Etc::sourcelist=${empty_list}" \
                -y --no-download "$apt_action" "${installed_pkgs[@]}"; then
                remove_rc=1
            fi
        fi
    else
        candidate_pkgs=(
            docker-ce
            docker-ce-cli
            containerd.io
            docker-buildx-plugin
            docker-compose-plugin
            docker-ce-rootless-extras
        )
        for pkg in "${candidate_pkgs[@]}"; do
            if rpm -q "$pkg" >/dev/null 2>&1; then
                installed_pkgs+=("$pkg")
            fi
        done

        if [ "${#installed_pkgs[@]}" -eq 0 ]; then
            log "未检测到已安装的 Docker RPM 软件包，跳过卸载步骤"
        else
            log "准备离线卸载 RPM 软件包：${installed_pkgs[*]}"
            if ! stream_cmd "rpm-check" rpm -e --test "${installed_pkgs[@]}"; then
                fail "存在依赖 Docker 的非目标 RPM 软件包，已拒绝卸载以保护系统完整性"
            fi
            if ! stream_cmd "yum-remove" yum --disablerepo='*' --setopt=clean_requirements_on_remove=0 -y remove "${installed_pkgs[@]}"; then
                remove_rc=1
            fi
        fi
    fi

    # 4. 清理 systemd 缓存与按需清理数据目录
    progress "核验数据与系统资产" 80
    if [ -d /run/systemd/system ] && command_exists systemctl; then
        systemctl daemon-reload >/dev/null 2>&1 || true
        systemctl reset-failed >/dev/null 2>&1 || true
    fi

    if [ "$KEEP_DATA_MODE" = "false" ]; then
        if [ -d "$ETC_DOCKER" ] && [ ! -L "$ETC_DOCKER" ]; then
            rm -rf -- "$ETC_DOCKER"
        fi
        if [ -d "$EFFECTIVE_DATA_DIR" ] && [ ! -L "$EFFECTIVE_DATA_DIR" ]; then
            rm -rf -- "$EFFECTIVE_DATA_DIR"
        fi
    fi

    # 5. 核验目标包已彻底移除
    local still_installed="false"
    for pkg in "${candidate_pkgs[@]}"; do
        if [ "$DISTRO_FAMILY" = "debian" ]; then
            if deb_pkg_installed "$pkg"; then
                still_installed="true"
            fi
        else
            if rpm -q "$pkg" >/dev/null 2>&1; then
                still_installed="true"
            fi
        fi
    done

    # 6. 核验数据保留状态与非目标资产一致性
    snapshot_data_state "STATE" > "$after_data_file"
    local data_preserved="false"
    if [ "$KEEP_DATA_MODE" = "true" ]; then
        if cmp -s -- "$before_data_file" "$after_data_file"; then
            data_preserved="true"
        else
            log "数据目录或配置文件校验与卸载前不一致"
            data_preserved="false"
        fi
    else
        data_preserved="false"
    fi

    local after_packages non_targets_unchanged="true" stopped_services=""
    after_packages="$(snapshot_non_target_packages)"
    snapshot_non_target_services "$after_services_file"

    if [ "$before_packages" != "$after_packages" ]; then
        log "检测到非目标软件包集合在卸载前后发生变化"
        non_targets_unchanged="false"
    fi

    stopped_services="$(comm -23 "$before_services_file" "$after_services_file" 2>/dev/null || true)"
    if [ -n "$stopped_services" ]; then
        log "检测到非目标运行服务被停止：$(printf '%s' "$stopped_services" | tr '\n' ' ')"
        non_targets_unchanged="false"
    fi

    progress "卸载完成" 100
    echo ""
    echo "--- MACHINE READABLE ---"
    status "INSTALLED" "$still_installed"
    status "RUNNING" "false"
    status "DATA_PRESERVED" "$data_preserved"
    status "NON_TARGETS_UNCHANGED" "$non_targets_unchanged"

    if [ "$remove_rc" -ne 0 ] || [ "$still_installed" = "true" ] || [ "$non_targets_unchanged" != "true" ] || { [ "$KEEP_DATA_MODE" = "true" ] && [ "$data_preserved" != "true" ]; }; then
        status "STAGE" "FAILED"
        echo "------------------------"
        exit 1
    fi

    status "STAGE" "SUCCESS"
    echo "------------------------"
    exit 0
}

main "$@"
