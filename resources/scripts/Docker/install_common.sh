#!/bin/bash
# Docker 离线安装公共函数库（供 install_ubuntu.sh 与 install_centos.sh 引用）

PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"
export PATH

docker_log() {
    printf '[Docker] %s\n' "$*"
}

docker_progress() {
    printf 'PROGRESS:%s:%s\n' "$1" "$2"
}

docker_status() {
    printf '%s:%s\n' "$1" "$2"
}

docker_warning() {
    printf 'WARNING:%s\n' "$*"
}

docker_fail() {
    printf '[Docker][错误] %s\n' "$*" >&2
    printf 'STAGE:FAILED\n'
    exit 1
}

docker_command_exists() {
    command -v "$1" >/dev/null 2>&1
}

docker_trim() {
    local value="${1:-}"
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    printf '%s' "$value"
}

docker_to_lower() {
    printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]'
}

docker_require_root() {
    if [ "$(id -u)" -ne 0 ]; then
        docker_fail "该操作需要 root 权限，请使用 root 或已授权管理员身份执行"
    fi
}

docker_normalize_arch() {
    local raw
    raw="$(docker_to_lower "$(docker_trim "${1:-}")")"
    case "$raw" in
        amd64|x86_64|x64)
            printf '%s\n' "amd64"
            ;;
        arm64|aarch64)
            printf '%s\n' "arm64"
            ;;
        *)
            return 1
            ;;
    esac
}

docker_rpm_arch() {
    case "${1:-}" in
        amd64)
            printf '%s\n' "x86_64"
            ;;
        arm64)
            printf '%s\n' "aarch64"
            ;;
        *)
            return 1
            ;;
    esac
}

docker_read_os_release() {
    HOST_OS_ID=""
    HOST_OS_VERSION_ID=""

    if [ -r /etc/os-release ]; then
        HOST_OS_ID="$(awk -F= '$1 == "ID" { gsub(/^["'\'']|["'\'']$/, "", $2); print tolower($2); exit }' /etc/os-release 2>/dev/null || true)"
        HOST_OS_VERSION_ID="$(awk -F= '$1 == "VERSION_ID" { gsub(/^["'\'']|["'\'']$/, "", $2); print $2; exit }' /etc/os-release 2>/dev/null || true)"
    fi

    if [ -z "$HOST_OS_ID" ] && [ -r /etc/redhat-release ]; then
        HOST_OS_ID="centos"
        HOST_OS_VERSION_ID="$(grep -oE '[0-9]+(\.[0-9]+)?' /etc/redhat-release 2>/dev/null | head -n 1 || true)"
    fi
}

docker_verify_os_and_arch() {
    local expected_os="$1"
    local raw_uname expected_target_os expected_target_arch dpkg_arch rpm_arch_host expected_rpm_arch

    docker_read_os_release
    if [ -z "$HOST_OS_ID" ]; then
        docker_fail "无法识别远端操作系统（缺少可读的 /etc/os-release）"
    fi

    case "$expected_os" in
        ubuntu)
            if [ "$HOST_OS_ID" != "ubuntu" ]; then
                docker_fail "Ubuntu 离线安装脚本只能在 Ubuntu 上执行，当前系统：${HOST_OS_ID}"
            fi
            ;;
        centos)
            case "$HOST_OS_ID" in
                centos|rhel)
                    ;;
                *)
                    docker_fail "CentOS 离线安装脚本只能在 CentOS/RHEL 7 上执行，当前系统：${HOST_OS_ID}"
                    ;;
            esac
            if [ "${HOST_OS_VERSION_ID%%.*}" != "7" ]; then
                docker_fail "CentOS 离线安装脚本仅支持 CentOS/RHEL 7，当前版本：${HOST_OS_VERSION_ID:-未知}"
            fi
            ;;
        *)
            docker_fail "不支持的期望系统类型：${expected_os}"
            ;;
    esac

    if [ -n "${TARGET_OS:-}" ]; then
        expected_target_os="$(docker_to_lower "$(docker_trim "$TARGET_OS")")"
        if [ "$expected_target_os" != "$expected_os" ]; then
            docker_fail "TARGET_OS (${TARGET_OS}) 与当前脚本目标 (${expected_os}) 不一致"
        fi
    fi

    if [ -n "${TARGET_OS_VERSION:-}" ]; then
        local want_os_ver
        want_os_ver="$(docker_trim "$TARGET_OS_VERSION")"
        if [ "$expected_os" = "ubuntu" ]; then
            if [ "$HOST_OS_VERSION_ID" != "$want_os_ver" ]; then
                docker_fail "远端 Ubuntu 版本 (${HOST_OS_VERSION_ID:-未知}) 与 TARGET_OS_VERSION (${want_os_ver}) 不匹配"
            fi
        elif [ "$expected_os" = "centos" ]; then
            if [ "${HOST_OS_VERSION_ID%%.*}" != "${want_os_ver%%.*}" ]; then
                docker_fail "远端 CentOS/RHEL 主版本 (${HOST_OS_VERSION_ID:-未知}) 与 TARGET_OS_VERSION (${want_os_ver}) 不匹配"
            fi
        fi
    fi

    raw_uname="$(uname -m 2>/dev/null || true)"
    HOST_ARCH="$(docker_normalize_arch "$raw_uname" || true)"
    if [ -z "$HOST_ARCH" ]; then
        docker_fail "不支持的远端 CPU 架构：${raw_uname:-未知}"
    fi

    if [ -n "${TARGET_ARCH:-}" ]; then
        expected_target_arch="$(docker_normalize_arch "$TARGET_ARCH" || true)"
        if [ -z "$expected_target_arch" ]; then
            docker_fail "TARGET_ARCH 值无效：${TARGET_ARCH}"
        fi
        if [ "$expected_target_arch" != "$HOST_ARCH" ]; then
            docker_fail "CPU 架构不匹配：TARGET_ARCH=${expected_target_arch}，远端实际架构=${HOST_ARCH} (${raw_uname})，严禁跨架构回退安装"
        fi
    fi

    if [ "$expected_os" = "ubuntu" ] && docker_command_exists dpkg; then
        dpkg_arch="$(dpkg --print-architecture 2>/dev/null || true)"
        if [ -n "$dpkg_arch" ] && [ "$dpkg_arch" != "$HOST_ARCH" ]; then
            docker_fail "远端 dpkg 架构 (${dpkg_arch}) 与内核架构 (${HOST_ARCH}) 不一致，拒绝安装"
        fi
    fi

    if [ "$expected_os" = "centos" ] && docker_command_exists rpm; then
        expected_rpm_arch="$(docker_rpm_arch "$HOST_ARCH")"
        rpm_arch_host="$(rpm --eval '%{_arch}' 2>/dev/null || true)"
        if [ -n "$rpm_arch_host" ] && [ "$rpm_arch_host" != "$expected_rpm_arch" ]; then
            docker_fail "远端 rpm 架构 (${rpm_arch_host}) 与目标架构 (${expected_rpm_arch}) 不一致，拒绝安装"
        fi
    fi

    HOST_RPM_ARCH="$(docker_rpm_arch "$HOST_ARCH")"
    docker_log "环境校验通过：系统=${HOST_OS_ID} ${HOST_OS_VERSION_ID:-未知}，架构=${HOST_ARCH} (${raw_uname})"
}

docker_resolve_package_dir() {
    local raw_dir="${OFFLINE_PACKAGE_DIR:-${PACKAGE_PATH:-}}"
    if [ -z "$raw_dir" ]; then
        docker_fail "未提供离线资源目录环境变量 OFFLINE_PACKAGE_DIR"
    fi
    if [ ! -d "$raw_dir" ]; then
        docker_fail "离线资源目录不存在：${raw_dir}"
    fi
    if [ ! -r "$raw_dir" ]; then
        docker_fail "离线资源目录不可读：${raw_dir}"
    fi
    RESOLVED_PACKAGE_DIR="$(readlink -f -- "$raw_dir" 2>/dev/null || true)"
    if [ -z "$RESOLVED_PACKAGE_DIR" ] || [ ! -d "$RESOLVED_PACKAGE_DIR" ]; then
        docker_fail "无法解析离线资源目录绝对路径：${raw_dir}"
    fi
    case "$RESOLVED_PACKAGE_DIR" in
        *$'\n'*|*$'\r'*)
            docker_fail "离线资源目录路径包含非法换行符"
            ;;
    esac
}

docker_version_matches() {
    local actual="${1:-}"
    local expected="${2:-}"
    actual="${actual#*:}"
    if [ "$actual" = "$expected" ]; then
        return 0
    fi
    case "$actual" in
        "${expected}"-*|"${expected}"+*|"${expected}"~*)
            return 0
            ;;
    esac
    return 1
}

docker_validate_safe_abs_path() {
    local path_value="$1"
    local label="$2"
    if [ -z "$path_value" ]; then
        docker_fail "${label} 不能为空"
    fi
    case "$path_value" in
        /*)
            ;;
        *)
            docker_fail "${label} 必须是绝对路径：${path_value}"
            ;;
    esac
    case "$path_value" in
        /|*/|*"//"*|*/.|*/./*|*/..|*/../*|*$'\n'*|*$'\r'*|*$'\t'*)
            docker_fail "${label} 须为规范的绝对路径（不得包含重复斜杠、尾随斜杠、相对跳转或控制字符）：${path_value}"
            ;;
    esac
    case "$path_value" in
        /bin|/boot|/dev|/etc|/home|/lib|/lib64|/opt|/proc|/root|/run|/sbin|/sys|/tmp|/usr|/var|/var/lib)
            docker_fail "${label} 不能指向系统关键根目录：${path_value}"
            ;;
        /proc/*|/sys/*|/dev/*|/etc/*)
            docker_fail "${label} 不能位于系统受保护目录内：${path_value}"
            ;;
    esac
}

docker_validate_ipv4_cidr() {
    local cidr="$1"
    if ! [[ "$cidr" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})/([0-9]{1,2})$ ]]; then
        docker_fail "默认网桥网段 (BIP) 格式无效，应为 IPv4 CIDR（如 172.26.0.1/16）：${cidr}"
    fi
    local o1="${BASH_REMATCH[1]}"
    local o2="${BASH_REMATCH[2]}"
    local o3="${BASH_REMATCH[3]}"
    local o4="${BASH_REMATCH[4]}"
    local prefix="${BASH_REMATCH[5]}"
    if [ "$((10#$o1))" -gt 255 ] || [ "$((10#$o2))" -gt 255 ] || [ "$((10#$o3))" -gt 255 ] || [ "$((10#$o4))" -gt 255 ]; then
        docker_fail "默认网桥网段 (BIP) IPv4 地址段超出 0-255：${cidr}"
    fi
    if [ "$((10#$prefix))" -lt 1 ] || [ "$((10#$prefix))" -gt 32 ]; then
        docker_fail "默认网桥网段 (BIP) 掩码前缀长度须在 1-32 之间：${cidr}"
    fi
}

docker_validate_params() {
    local item trimmed
    DOCKER_CFG_DATA_DIR="$(docker_trim "${DATA_DIR:-/var/lib/docker}")"
    if [ -z "$DOCKER_CFG_DATA_DIR" ]; then
        DOCKER_CFG_DATA_DIR="/var/lib/docker"
    fi
    docker_validate_safe_abs_path "$DOCKER_CFG_DATA_DIR" "数据目录 (DATA_DIR)"

    DOCKER_CFG_BIP="$(docker_trim "${BIP:-}")"
    if [ -n "$DOCKER_CFG_BIP" ]; then
        docker_validate_ipv4_cidr "$DOCKER_CFG_BIP"
    fi

    DOCKER_CFG_MIRRORS=()
    if [ -n "${REGISTRY_MIRRORS:-}" ]; then
        local -a raw_mirrors=()
        IFS=',' read -r -a raw_mirrors <<< "$REGISTRY_MIRRORS"
        for item in "${raw_mirrors[@]}"; do
            trimmed="$(docker_trim "$item")"
            [ -n "$trimmed" ] || continue
            case "$trimmed" in
                http://*|https://*)
                    ;;
                *)
                    docker_fail "镜像加速地址 (REGISTRY_MIRRORS) 须以 http:// 或 https:// 开头：${trimmed}"
                    ;;
            esac
            if [[ "$trimmed" =~ [[:space:][:cntrl:]] ]]; then
                docker_fail "镜像加速地址 (REGISTRY_MIRRORS) 不能包含空白或控制字符：${trimmed}"
            fi
            DOCKER_CFG_MIRRORS+=("$trimmed")
        done
    fi

    DOCKER_CFG_INSECURE=()
    if [ -n "${INSECURE_REGISTRIES:-}" ]; then
        local -a raw_insecure=()
        IFS=',' read -r -a raw_insecure <<< "$INSECURE_REGISTRIES"
        for item in "${raw_insecure[@]}"; do
            trimmed="$(docker_trim "$item")"
            [ -n "$trimmed" ] || continue
            if [[ "$trimmed" =~ [[:space:][:cntrl:]] ]]; then
                docker_fail "私有仓库白名单 (INSECURE_REGISTRIES) 不能包含空白或控制字符：${trimmed}"
            fi
            case "$trimmed" in
                *://*)
                    docker_fail "私有仓库白名单 (INSECURE_REGISTRIES) 应填写 host[:port] 或 CIDR，不含协议前缀：${trimmed}"
                    ;;
            esac
            DOCKER_CFG_INSECURE+=("$trimmed")
        done
    fi

    DOCKER_CFG_LOG_MAX_SIZE="$(docker_trim "${LOG_MAX_SIZE:-100m}")"
    if [ -z "$DOCKER_CFG_LOG_MAX_SIZE" ]; then
        DOCKER_CFG_LOG_MAX_SIZE="100m"
    fi
    if ! [[ "$DOCKER_CFG_LOG_MAX_SIZE" =~ ^[1-9][0-9]*[kKmMgG]?$ ]]; then
        docker_fail "单日志文件上限 (LOG_MAX_SIZE) 格式无效（如 50m、100m、1g）：${DOCKER_CFG_LOG_MAX_SIZE}"
    fi

    DOCKER_CFG_LOG_MAX_FILE="$(docker_trim "${LOG_MAX_FILE:-3}")"
    if [ -z "$DOCKER_CFG_LOG_MAX_FILE" ]; then
        DOCKER_CFG_LOG_MAX_FILE="3"
    fi
    if ! [[ "$DOCKER_CFG_LOG_MAX_FILE" =~ ^[0-9]+$ ]] || [ "$((10#$DOCKER_CFG_LOG_MAX_FILE))" -lt 1 ] || [ "$((10#$DOCKER_CFG_LOG_MAX_FILE))" -gt 20 ]; then
        docker_fail "日志保留份数 (LOG_MAX_FILE) 须为 1-20 之间的整数：${DOCKER_CFG_LOG_MAX_FILE}"
    fi
    DOCKER_CFG_LOG_MAX_FILE="$((10#$DOCKER_CFG_LOG_MAX_FILE))"
}

docker_json_escape() {
    local value="${1:-}"
    value="${value//\\/\\\\}"
    value="${value//\"/\\\"}"
    value="${value//$'\t'/\\t}"
    value="${value//$'\r'/\\r}"
    value="${value//$'\n'/\\n}"
    printf '%s' "$value"
}

docker_json_string_array() {
    local first="true"
    local elem escaped
    for elem in "$@"; do
        escaped="$(docker_json_escape "$elem")"
        if [ "$first" = "true" ]; then
            printf '"%s"' "$escaped"
            first="false"
        else
            printf ', "%s"' "$escaped"
        fi
    done
}

docker_validate_json_basic() {
    local file="$1"
    local first_line last_line
    [ -s "$file" ] || return 1
    first_line="$(head -n 1 "$file")"
    last_line="$(tail -n 1 "$file")"
    [ "$first_line" = "{" ] && [ "$last_line" = "}" ] || return 1
    # 校验无控制字符且花括号/方括号成对平衡
    awk '
        {
            n = length($0)
            in_str = 0
            esc = 0
            for (i = 1; i <= n; i++) {
                c = substr($0, i, 1)
                if (in_str) {
                    if (esc) { esc = 0 }
                    else if (c == "\\") { esc = 1 }
                    else if (c == "\"") { in_str = 0 }
                } else {
                    if (c == "\"") { in_str = 1 }
                    else if (c == "{") { braces++ }
                    else if (c == "}") { braces-- }
                    else if (c == "[") { brackets++ }
                    else if (c == "]") { brackets-- }
                    if (braces < 0 || brackets < 0) exit 1
                }
            }
            if (in_str) exit 1
        }
        END { exit (braces == 0 && brackets == 0) ? 0 : 1 }
    ' "$file"
}

docker_write_daemon_json() {
    local config_dir="/etc/docker"
    local config_file="${config_dir}/daemon.json"
    local tmp_file
    local -a json_fields=()
    local idx last_idx

    if [ -L "$DOCKER_CFG_DATA_DIR" ] || [ -f "$DOCKER_CFG_DATA_DIR" ]; then
        docker_fail "数据目录路径已存在且不是普通目录：${DOCKER_CFG_DATA_DIR}"
    fi
    if [ ! -d "$DOCKER_CFG_DATA_DIR" ]; then
        mkdir -p -- "$DOCKER_CFG_DATA_DIR"
        docker_log "已创建 Docker 数据目录：${DOCKER_CFG_DATA_DIR}"
    fi

    if [ -L "$config_dir" ] || [ -f "$config_dir" ]; then
        docker_fail "配置目录路径无效：${config_dir}"
    fi
    mkdir -p -m 0755 -- "$config_dir"

    json_fields+=("  \"data-root\": \"$(docker_json_escape "$DOCKER_CFG_DATA_DIR")\"")
    if [ -n "$DOCKER_CFG_BIP" ]; then
        json_fields+=("  \"bip\": \"$(docker_json_escape "$DOCKER_CFG_BIP")\"")
    fi
    if [ "${#DOCKER_CFG_MIRRORS[@]}" -gt 0 ]; then
        json_fields+=("  \"registry-mirrors\": [$(docker_json_string_array "${DOCKER_CFG_MIRRORS[@]}")]")
    fi
    if [ "${#DOCKER_CFG_INSECURE[@]}" -gt 0 ]; then
        json_fields+=("  \"insecure-registries\": [$(docker_json_string_array "${DOCKER_CFG_INSECURE[@]}")]")
    fi
    json_fields+=("  \"log-driver\": \"json-file\"")
    json_fields+=("$(printf '  "log-opts": {\n    "max-size": "%s",\n    "max-file": "%s"\n  }' \
        "$(docker_json_escape "$DOCKER_CFG_LOG_MAX_SIZE")" \
        "$(docker_json_escape "$DOCKER_CFG_LOG_MAX_FILE")")")

    tmp_file="${config_dir}/.daemon.json.tmp.$$"
    {
        printf '{\n'
        last_idx=$(( ${#json_fields[@]} - 1 ))
        for idx in "${!json_fields[@]}"; do
            if [ "$idx" -lt "$last_idx" ]; then
                printf '%s,\n' "${json_fields[$idx]}"
            else
                printf '%s\n' "${json_fields[$idx]}"
            fi
        done
        printf '}\n'
    } > "$tmp_file"

    if ! docker_validate_json_basic "$tmp_file"; then
        rm -f -- "$tmp_file"
        docker_fail "生成的 /etc/docker/daemon.json 结构校验未通过"
    fi

    if docker_command_exists dockerd; then
        local dockerd_help=""
        dockerd_help="$(dockerd --help 2>&1 || true)"
        if grep -F -- '--validate' <<< "$dockerd_help" >/dev/null; then
            if ! docker_stream_command "dockerd-validate" dockerd --validate --config-file "$tmp_file"; then
                rm -f -- "$tmp_file"
                docker_fail "dockerd --validate 校验 /etc/docker/daemon.json 未通过"
            fi
        fi
    fi

    if [ -f "$config_file" ] && ! cmp -s -- "$config_file" "$tmp_file"; then
        local backup_ts backup_file
        backup_ts="$(date +%Y%m%d%H%M%S)"
        backup_file="${config_file}.bak.${backup_ts}"
        cp -p -- "$config_file" "$backup_file"
        docker_log "已备份原有配置文件至：${backup_file}"
    fi

    chmod 0644 -- "$tmp_file"
    mv -f -- "$tmp_file" "$config_file"
    docker_log "已写入并校验守护进程配置：${config_file}"
}

docker_stream_command() {
    local tag="$1"
    shift
    local rc=0
    set +e
    "$@" 2>&1 | sed -u "s/^/[${tag}] /"
    rc=${PIPESTATUS[0]}
    set -e
    return "$rc"
}

docker_extract_installed_version() {
    local ver=""
    local raw=""
    if docker_command_exists dockerd; then
        raw="$(dockerd --version 2>/dev/null | head -n 1 || true)"
        ver="$(printf '%s\n' "$raw" | grep -oE '[0-9]+(\.[0-9]+)+' | head -n 1 || true)"
    fi
    if [ -z "$ver" ] && docker_command_exists docker; then
        raw="$(docker --version 2>/dev/null | head -n 1 || true)"
        ver="$(printf '%s\n' "$raw" | grep -oE '[0-9]+(\.[0-9]+)+' | head -n 1 || true)"
    fi
    if [ -z "$ver" ] && docker_command_exists dpkg-query; then
        raw="$(dpkg-query -W -f='${Version}\n' docker-ce 2>/dev/null | head -n 1 || true)"
        raw="${raw#*:}"
        ver="$(printf '%s\n' "$raw" | grep -oE '[0-9]+(\.[0-9]+)+' | head -n 1 || true)"
    fi
    if [ -z "$ver" ] && docker_command_exists rpm; then
        raw="$(rpm -q --queryformat '%{VERSION}\n' docker-ce 2>/dev/null | head -n 1 || true)"
        ver="$(printf '%s\n' "$raw" | grep -oE '[0-9]+(\.[0-9]+)+' | head -n 1 || true)"
    fi
    printf '%s' "$ver"
}

docker_print_version_summary() {
    local ver_line=""
    if docker_command_exists dockerd; then
        ver_line="$(dockerd --version 2>/dev/null | head -n 1 || true)"
        [ -n "$ver_line" ] && docker_log "dockerd：${ver_line}"
    fi
    if docker_command_exists docker; then
        ver_line="$(docker --version 2>/dev/null | head -n 1 || true)"
        [ -n "$ver_line" ] && docker_log "docker：${ver_line}"
        ver_line="$(docker compose version 2>/dev/null | head -n 1 || true)"
        [ -n "$ver_line" ] && docker_log "compose：${ver_line}"
        ver_line="$(docker buildx version 2>/dev/null | head -n 1 || true)"
        [ -n "$ver_line" ] && docker_log "buildx：${ver_line}"
    fi
}

docker_info_ready() {
    if docker_command_exists timeout; then
        timeout 5 docker info >/dev/null 2>&1
    else
        docker info >/dev/null 2>&1
    fi
}

docker_allow_no_systemd() {
    case "$(docker_to_lower "${RELAYDOCK_ALLOW_NO_SYSTEMD:-0}")" in
        1|true|yes)
            return 0
            ;;
        *)
            return 1
            ;;
    esac
}

docker_start_and_verify_service() {
    local installed_ver
    installed_ver="$(docker_extract_installed_version)"
    if [ -z "$installed_ver" ]; then
        docker_fail "未检测到可用的 docker/dockerd 二进制或版本信息"
    fi

    if [ -n "${APP_VERSION:-}" ]; then
        local want_ver
        want_ver="$(docker_trim "$APP_VERSION")"
        if ! docker_version_matches "$installed_ver" "$want_ver"; then
            docker_fail "实际安装的 Docker 版本 (${installed_ver}) 与目标版本 (${want_ver}) 不符"
        fi
    fi

    if [ ! -d /run/systemd/system ] || ! docker_command_exists systemctl; then
        if docker_allow_no_systemd; then
            docker_log "检测到无 systemd 容器环境且已显式设置 RELAYDOCK_ALLOW_NO_SYSTEMD=1，跳过 systemd 服务启动"
            docker_print_version_summary
            docker_progress "安装完成" 100
            docker_status "INSTALLED" "true"
            docker_status "RUNNING" "false"
            docker_status "VERSION" "$installed_ver"
            docker_status "STAGE" "SUCCESS"
            return 0
        fi
        docker_fail "当前远端主机未运行 systemd（/run/systemd/system 不可用），无法启动并验证 Docker 服务"
    fi

    docker_log "正在重载 systemd 并启用 containerd 与 docker 服务..."
    if ! docker_stream_command "systemd" systemctl daemon-reload; then
        docker_fail "systemctl daemon-reload 执行失败"
    fi
    if ! docker_stream_command "systemd" systemctl enable containerd.service docker.service; then
        if ! docker_stream_command "systemd" systemctl enable containerd docker; then
            docker_fail "启用 containerd / docker systemd 服务失败"
        fi
    fi

    docker_log "正在启动 containerd 与 docker 服务..."
    if ! docker_stream_command "systemd" systemctl restart containerd.service; then
        docker_stream_command "diag" systemctl status containerd.service --no-pager || true
        docker_fail "containerd.service 启动失败"
    fi
    if ! docker_stream_command "systemd" systemctl restart docker.service; then
        docker_stream_command "diag" systemctl status docker.service --no-pager || true
        if docker_command_exists journalctl; then
            docker_stream_command "diag" journalctl -u docker.service -n 40 --no-pager || true
        fi
        docker_fail "docker.service 启动失败"
    fi

    local attempt ready="false"
    for attempt in $(seq 1 30); do
        if systemctl is-active --quiet containerd.service 2>/dev/null &&
           systemctl is-active --quiet docker.service 2>/dev/null &&
           { [ -S /var/run/docker.sock ] || [ -S /run/docker.sock ]; } &&
           docker_info_ready; then
            ready="true"
            break
        fi
        sleep 1
    done

    if [ "$ready" != "true" ]; then
        docker_stream_command "diag" systemctl status containerd.service docker.service --no-pager || true
        if docker_command_exists journalctl; then
            docker_stream_command "diag" journalctl -u docker.service -n 50 --no-pager || true
        fi
        docker_fail "Docker 服务在 30 秒内未就绪（docker.service 或 docker.sock / docker info 校验失败）"
    fi

    docker_log "Docker 服务已启动且通过 docker info 与 socket 就绪校验"
    docker_print_version_summary
    docker_progress "安装完成" 100
    docker_status "INSTALLED" "true"
    docker_status "RUNNING" "true"
    docker_status "VERSION" "$installed_ver"
    docker_status "STAGE" "SUCCESS"
}
