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

export DEBIAN_FRONTEND=noninteractive
export DEBCONF_NONINTERACTIVE_SEEN=true
export DEBCONF_FRONTEND=noninteractive

CORE_PACKAGES=(
    containerd.io
    docker-ce-cli
    docker-ce
    docker-buildx-plugin
    docker-compose-plugin
)

AUXILIARY_PACKAGES=(
    ca-certificates
    pigz
    xz-utils
    kmod
    iptables
)

APT_WORKSPACE=""
cleanup_apt_workspace() {
    if [ -n "$APT_WORKSPACE" ] && [ -d "$APT_WORKSPACE" ]; then
        rm -rf -- "$APT_WORKSPACE"
    fi
}
trap cleanup_apt_workspace EXIT

deb_pkg_installed() {
    local pkg="$1"
    local status
    status="$(dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null || true)"
    [ "$status" = "install ok installed" ]
}

packages_index_has_pkg() {
    local index_file="$1"
    local pkg_name="$2"
    local target_arch="$3"
    awk -v pkg="$pkg_name" -v arch="$target_arch" '
        /^$/ { cur_pkg = ""; cur_arch = ""; next }
        /^Package:[[:space:]]+/ { cur_pkg = $2; next }
        /^Architecture:[[:space:]]+/ {
            cur_arch = $2
            if (cur_pkg == pkg && (cur_arch == arch || cur_arch == "all")) {
                found = 1
            }
        }
        END { exit found ? 0 : 1 }
    ' "$index_file"
}

packages_index_has_version() {
    local index_file="$1"
    local pkg_name="$2"
    local target_arch="$3"
    local want_version="$4"
    local ver
    while IFS= read -r ver; do
        [ -n "$ver" ] || continue
        if docker_version_matches "$ver" "$want_version"; then
            return 0
        fi
    done < <(awk -v pkg="$pkg_name" -v arch="$target_arch" '
        function flush() {
            if (cur_pkg == pkg && (cur_arch == arch || cur_arch == "all") && cur_ver != "") {
                print cur_ver
            }
            cur_pkg = ""; cur_arch = ""; cur_ver = ""
        }
        /^$/ { flush(); next }
        /^Package:[[:space:]]+/ { cur_pkg = $2; next }
        /^Architecture:[[:space:]]+/ { cur_arch = $2; next }
        /^Version:[[:space:]]+/ { cur_ver = $2; next }
        END { flush() }
    ' "$index_file")
    return 1
}

uri_encode_path() {
    local p="$1"
    p="${p//%/%25}"
    p="${p// /%20}"
    p="${p//#/%23}"
    p="${p//\?/%3F}"
    printf '%s' "$p"
}

validate_ubuntu_bundle() {
    local pkg_dir="$1"
    local index_file="${pkg_dir}/Packages"
    local -a deb_files=("${pkg_dir}"/*.deb)
    local deb_file base_name pkg_name metadata_path rel_path
    local referenced_count=0

    if [ "${#deb_files[@]}" -eq 0 ]; then
        docker_fail "离线目录中未找到任何 .deb 软件包：${pkg_dir}"
    fi
    if [ ! -r "$index_file" ] || [ ! -s "$index_file" ]; then
        docker_fail "离线目录缺少可读且非空的 Packages 索引文件：${index_file}"
    fi

    for deb_file in "${deb_files[@]}"; do
        [ -f "$deb_file" ] && [ ! -L "$deb_file" ] || docker_fail "离线目录包含非法或符号链接 .deb 文件：${deb_file}"
        base_name="${deb_file##*/}"
        case "$base_name" in
            *_"${HOST_ARCH}".deb|*_all.deb)
                ;;
            *)
                docker_fail "离线目录包含与当前架构 (${HOST_ARCH}) 不匹配的 .deb 文件：${base_name}"
                ;;
        esac
    done

    for pkg_name in "${CORE_PACKAGES[@]}"; do
        if ! packages_index_has_pkg "$index_file" "$pkg_name" "$HOST_ARCH"; then
            docker_fail "Packages 索引中缺少适用于 ${HOST_ARCH} 的核心包：${pkg_name}"
        fi
    done

    if [ -n "${APP_VERSION:-}" ]; then
        local want_ver
        want_ver="$(docker_trim "$APP_VERSION")"
        if ! packages_index_has_version "$index_file" "docker-ce" "$HOST_ARCH" "$want_ver"; then
            docker_fail "Packages 索引中未找到版本为 ${want_ver} (${HOST_ARCH}) 的 docker-ce 软件包"
        fi
    fi

    while IFS= read -r metadata_path; do
        metadata_path="${metadata_path%$'\r'}"
        rel_path="$metadata_path"
        while [[ "$rel_path" == ./* ]]; do
            rel_path="${rel_path#./}"
        done
        case "$rel_path" in
            ""|/*|../*|*/../*|*/..|*://*)
                docker_fail "Packages 索引包含不安全的 Filename 路径：${metadata_path}"
                ;;
        esac
        if [ ! -f "${pkg_dir}/${rel_path}" ]; then
            docker_fail "Packages 索引引用的离线包缺失：${pkg_dir}/${rel_path}"
        fi
        referenced_count=$((referenced_count + 1))
    done < <(awk '/^Filename:[[:space:]]+/ { sub(/^Filename:[[:space:]]+/, ""); print }' "$index_file")

    if [ "$referenced_count" -eq 0 ]; then
        docker_fail "Packages 索引中未包含任何有效 Filename 条目：${index_file}"
    fi

    docker_log "Ubuntu 离线包核验通过：共 ${#deb_files[@]} 个 .deb 文件，Packages 索引校验完整"
}

main() {
    docker_progress "校验安装环境" 5
    docker_require_root
    docker_verify_os_and_arch "ubuntu"
    docker_validate_params

    if ! docker_command_exists apt-get || ! docker_command_exists dpkg-query; then
        docker_fail "系统缺少 apt-get 或 dpkg-query，无法执行 Ubuntu 离线安装"
    fi

    local dpkg_audit
    dpkg_audit="$(dpkg --audit 2>/dev/null || true)"
    if [ -n "$dpkg_audit" ]; then
        docker_fail "远端存在待修复的 dpkg 软件包状态，请先修复后再安装 Docker"
    fi

    docker_progress "核验离线安装包" 15
    docker_resolve_package_dir
    validate_ubuntu_bundle "$RESOLVED_PACKAGE_DIR"

    docker_progress "准备本地离线软件源" 25
    APT_WORKSPACE="$(mktemp -d "/tmp/relaydock-docker-apt.XXXXXX")"
    chmod 0700 -- "$APT_WORKSPACE"

    local repo_list="${APT_WORKSPACE}/sources.list"
    local apt_conf="${APT_WORKSPACE}/apt.conf"
    local lists_dir="${APT_WORKSPACE}/lists"
    local archives_dir="${APT_WORKSPACE}/archives"
    local empty_parts="${APT_WORKSPACE}/empty.d"
    local repo_uri_path

    mkdir -p -- "${lists_dir}/partial" "${archives_dir}/partial" "$empty_parts"

    repo_uri_path="$(uri_encode_path "$RESOLVED_PACKAGE_DIR")"
    printf 'deb [trusted=yes] file://%s ./\n' "$repo_uri_path" > "$repo_list"
    chmod 0600 -- "$repo_list"

    cat > "$apt_conf" <<EOF
Dir::Etc::main "/dev/null";
Dir::Etc::parts "${empty_parts}";
Dir::Etc::sourcelist "/dev/null";
Dir::Etc::sourceparts "-";
Dir::State::lists "${lists_dir}";
Dir::Cache::archives "${archives_dir}";
Dir::Cache::pkgcache "${APT_WORKSPACE}/pkgcache.bin";
Dir::Cache::srcpkgcache "${APT_WORKSPACE}/srcpkgcache.bin";
Acquire::Languages "none";
Acquire::Retries "0";
APT::Get::List-Cleanup "0";
APT::Sandbox::User "root";
EOF
    chmod 0600 -- "$apt_conf"
    export APT_CONFIG="$apt_conf"

    local -a apt_base_opts=(
        -o "Dir::Etc::sourcelist=${repo_list}"
        -o "Acquire::http::Proxy=false"
        -o "Acquire::https::Proxy=false"
    )

    docker_log "正在扫描本地离线 APT 源（零外网访问）：file://${repo_uri_path}"
    if ! docker_stream_command "apt-update" apt-get "${apt_base_opts[@]}" update; then
        docker_fail "本地离线 APT 索引刷新失败"
    fi

    local -a install_packages=("${CORE_PACKAGES[@]}")
    local aux_pkg
    for aux_pkg in "${AUXILIARY_PACKAGES[@]}"; do
        if ! deb_pkg_installed "$aux_pkg" && packages_index_has_pkg "${RESOLVED_PACKAGE_DIR}/Packages" "$aux_pkg" "$HOST_ARCH"; then
            install_packages+=("$aux_pkg")
        fi
    done

    docker_progress "预检离线依赖关系" 35
    local sim_output=""
    if ! sim_output="$(apt-get "${apt_base_opts[@]}" -s --no-install-recommends install "${install_packages[@]}" 2>&1)"; then
        printf '%s\n' "$sim_output" | sed 's/^/[apt-sim] /'
        docker_fail "Ubuntu 离线依赖预检失败，本地包无法满足全部依赖"
    fi
    if grep -Eq '^(Remv|Purg) ' <<< "$sim_output"; then
        printf '%s\n' "$sim_output" | sed 's/^/[apt-sim] /'
        docker_fail "离线安装计划尝试移除现有系统软件包，已拒绝执行"
    fi

    docker_progress "安装离线软件包" 45
    docker_log "开始从本地离线源安装：${install_packages[*]}"
    # 注：file:// 本地源在 APT 中需通过 file acquire 阶段解析绝对路径，传 --no-download 会触发 APT 内部路径错误；
    # 此处已通过隔离 APT_CONFIG + 唯一 file:// sources.list + sourceparts="-" 彻底切断一切网络源。
    if ! docker_stream_command "apt-install" apt-get "${apt_base_opts[@]}" \
        -y --no-install-recommends \
        -o "Dpkg::Options::=--force-confdef" \
        -o "Dpkg::Options::=--force-confold" \
        install "${install_packages[@]}"; then
        docker_fail "Docker 离线软件包安装失败"
    fi

    local pkg_name
    for pkg_name in "${CORE_PACKAGES[@]}"; do
        if ! deb_pkg_installed "$pkg_name"; then
            docker_fail "安装完成后未检测到必需软件包处于已安装状态：${pkg_name}"
        fi
    done

    if [ -n "${APP_VERSION:-}" ]; then
        local actual_deb_ver want_ver
        actual_deb_ver="$(dpkg-query -W -f='${Version}' docker-ce 2>/dev/null || true)"
        want_ver="$(docker_trim "$APP_VERSION")"
        if ! docker_version_matches "$actual_deb_ver" "$want_ver"; then
            docker_fail "实际安装的 docker-ce 软件包版本 (${actual_deb_ver}) 与目标版本 (${want_ver}) 不符"
        fi
    fi

    docker_progress "生成守护进程配置" 75
    docker_write_daemon_json

    docker_progress "启动并校验服务" 88
    docker_start_and_verify_service
}

main "$@"
