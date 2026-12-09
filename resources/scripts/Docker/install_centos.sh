#!/bin/bash
set -euo pipefail
shopt -s nullglob

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -f "$SCRIPT_DIR/install_common.sh" ]; then
    printf '[Docker][错误] 缺少公共函数库：%s/install_common.sh\n' "$SCRIPT_DIR" >&2
    printf 'STAGE:FAILED\n'
    exit 1
fi
# shellcheck source=install_common.sh
source "$SCRIPT_DIR/install_common.sh"

CORE_PACKAGES=(
    containerd.io
    docker-ce-cli
    docker-ce
    docker-buildx-plugin
    docker-compose-plugin
    docker-ce-rootless-extras
)

YUM_TMP_LOG=""
cleanup_yum_log() {
    if [ -n "$YUM_TMP_LOG" ] && [ -f "$YUM_TMP_LOG" ]; then
        rm -f -- "$YUM_TMP_LOG"
    fi
}
trap cleanup_yum_log EXIT

BUNDLE_DOCKER_CE_VERSION=""

validate_centos_bundle() {
    local pkg_dir="$1"
    local -a rpm_files=("${pkg_dir}"/*.rpm)
    local rpm_file base_name hdr_info rpm_name rpm_ver rpm_arch
    local -A found_core=()
    local core_pkg

    if [ "${#rpm_files[@]}" -eq 0 ]; then
        docker_fail "离线目录中未找到任何 .rpm 软件包：${pkg_dir}"
    fi

    for rpm_file in "${rpm_files[@]}"; do
        [ -f "$rpm_file" ] && [ ! -L "$rpm_file" ] || docker_fail "离线目录包含非法或符号链接 .rpm 文件：${rpm_file}"
        base_name="${rpm_file##*/}"
        case "$base_name" in
            *."${HOST_RPM_ARCH}".rpm|*.noarch.rpm)
                ;;
            *)
                docker_fail "离线目录包含与当前架构 (${HOST_RPM_ARCH}) 不匹配的 .rpm 文件：${base_name}"
                ;;
        esac

        hdr_info="$(rpm -qp --qf '%{NAME}\t%{VERSION}\t%{ARCH}\n' "$rpm_file" 2>/dev/null || true)"
        if [ -z "$hdr_info" ]; then
            docker_fail "无法读取 RPM 包头信息（文件可能损坏）：${base_name}"
        fi
        IFS=$'\t' read -r rpm_name rpm_ver rpm_arch <<< "$hdr_info"
        if [ "$rpm_arch" != "$HOST_RPM_ARCH" ] && [ "$rpm_arch" != "noarch" ]; then
            docker_fail "RPM 包内架构 (${rpm_arch}) 与当前主机架构 (${HOST_RPM_ARCH}) 不匹配：${base_name}"
        fi

        found_core["$rpm_name"]=1
        if [ "$rpm_name" = "docker-ce" ]; then
            BUNDLE_DOCKER_CE_VERSION="$rpm_ver"
        fi
    done

    for core_pkg in "${CORE_PACKAGES[@]}"; do
        if [ "${found_core[$core_pkg]:-0}" != "1" ]; then
            docker_fail "离线目录缺少必需的核心 RPM 软件包：${core_pkg}"
        fi
    done

    if [ -n "${APP_VERSION:-}" ]; then
        local want_ver
        want_ver="$(docker_trim "$APP_VERSION")"
        if ! docker_version_matches "$BUNDLE_DOCKER_CE_VERSION" "$want_ver"; then
            docker_fail "离线目录中 docker-ce RPM 版本 (${BUNDLE_DOCKER_CE_VERSION}) 与目标版本 (${want_ver}) 不符"
        fi
    fi

    docker_log "CentOS 7 离线包核验通过：共 ${#rpm_files[@]} 个 .rpm 文件，架构 (${HOST_RPM_ARCH}/noarch) 与核心包完整"
}

all_core_rpms_installed() {
    local pkg installed_ver expected_ver
    for pkg in "${CORE_PACKAGES[@]}"; do
        if ! rpm -q "$pkg" >/dev/null 2>&1; then
            return 1
        fi
    done
    expected_ver="$(docker_trim "${APP_VERSION:-$BUNDLE_DOCKER_CE_VERSION}")"
    if [ -n "$expected_ver" ]; then
        installed_ver="$(rpm -q --qf '%{VERSION}\n' docker-ce 2>/dev/null | head -n 1 || true)"
        if ! docker_version_matches "$installed_ver" "$expected_ver"; then
            return 1
        fi
    fi
    return 0
}

is_yum_nothing_to_do() {
    local log_file="$1"
    grep -qi 'Nothing to do' "$log_file" &&
        ! grep -qiE 'Error: Package:|Requires:|conflicts with|skip-broken|Missing Dependency' "$log_file"
}

run_yum_capture() {
    local log_file="$1"
    shift
    local rc=0
    : > "$log_file"
    set +e
    "$@" >"$log_file" 2>&1
    rc=$?
    set -e
    sed 's/^/[yum] /' "$log_file"
    return "$rc"
}

main() {
    docker_progress "校验安装环境" 5
    docker_require_root
    docker_verify_os_and_arch "centos"
    docker_validate_params

    if ! docker_command_exists yum || ! docker_command_exists rpm; then
        docker_fail "系统缺少 yum 或 rpm，无法执行 CentOS 7 离线安装"
    fi

    docker_progress "核验离线安装包" 15
    docker_resolve_package_dir
    validate_centos_bundle "$RESOLVED_PACKAGE_DIR"

    local -a rpm_files=("${RESOLVED_PACKAGE_DIR}"/*.rpm)
    YUM_TMP_LOG="$(mktemp "/tmp/relaydock-docker-yum.XXXXXX")"
    chmod 0600 -- "$YUM_TMP_LOG"

    docker_progress "预检离线依赖事务" 30
    local skip_install="false"
    local rc=0
    if ! run_yum_capture "$YUM_TMP_LOG" yum --disablerepo='*' --nogpgcheck --setopt=tsflags=test -y localinstall "${rpm_files[@]}"; then
        rc=$?
        if is_yum_nothing_to_do "$YUM_TMP_LOG" && all_core_rpms_installed; then
            docker_log "检测到目标版本 Docker 及核心组件均已安装（Nothing to do），进入幂等配置与服务校验阶段"
            skip_install="true"
        else
            docker_fail "CentOS 7 离线依赖事务预检失败（退出码 ${rc}），请检查上方 yum 日志中的缺失依赖或冲突"
        fi
    fi

    if [ "$skip_install" = "false" ]; then
        docker_progress "安装离线软件包" 45
        docker_log "开始通过 yum --disablerepo='*' 执行彻底离线 localinstall..."
        if ! run_yum_capture "$YUM_TMP_LOG" yum --disablerepo='*' --nogpgcheck -y localinstall "${rpm_files[@]}"; then
            rc=$?
            if is_yum_nothing_to_do "$YUM_TMP_LOG" && all_core_rpms_installed; then
                docker_log "目标版本 Docker 软件包均已就绪（Nothing to do）"
            else
                docker_fail "CentOS 7 离线软件包安装失败（退出码 ${rc}）"
            fi
        fi
    fi

    if ! all_core_rpms_installed; then
        docker_fail "安装完成后核心 Docker RPM 校验未通过或版本不匹配"
    fi

    docker_progress "生成守护进程配置" 75
    docker_write_daemon_json

    docker_progress "启动并校验服务" 88
    docker_start_and_verify_service
}

main "$@"
