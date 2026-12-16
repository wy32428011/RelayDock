#!/bin/bash

PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"
export PATH

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

echo "========================================"
echo "      PostgreSQL 状态检测脚本"
echo "========================================"

command_exists() {
    command -v "$1" >/dev/null 2>&1
}

find_postgres_server_binary() {
    local candidate=""
    if command_exists postgres; then
        candidate=$(command -v postgres 2>/dev/null || true)
        if [ -n "$candidate" ] && [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    fi

    for candidate in \
        $(find /usr/lib/postgresql /usr/pgsql-* /usr/local/pgsql /opt/postgresql -maxdepth 3 -type f -name postgres 2>/dev/null | sort -Vr) \
        /usr/bin/postgres \
        /usr/sbin/postgres \
        /usr/local/bin/postgres; do
        if [ -n "$candidate" ] && [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    return 1
}

find_pg_isready_binary() {
    local candidate=""
    if command_exists pg_isready; then
        candidate=$(command -v pg_isready 2>/dev/null || true)
        if [ -n "$candidate" ] && [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    fi

    for candidate in \
        $(find /usr/lib/postgresql /usr/pgsql-* /usr/local/pgsql /opt/postgresql -maxdepth 3 -type f -name pg_isready 2>/dev/null | sort -Vr) \
        /usr/bin/pg_isready \
        /usr/local/bin/pg_isready; do
        if [ -n "$candidate" ] && [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    return 1
}

get_running_pg_pids() {
    if command_exists pgrep; then
        pgrep -x postgres 2>/dev/null || pgrep -x postmaster 2>/dev/null || true
        return 0
    fi
    local comm_file comm_name pid
    for comm_file in /proc/[0-9]*/comm; do
        [ -r "$comm_file" ] || continue
        read -r comm_name < "$comm_file" 2>/dev/null || continue
        if [ "$comm_name" = "postgres" ] || [ "$comm_name" = "postmaster" ]; then
            pid="${comm_file#/proc/}"
            pid="${pid%/comm}"
            printf '%s\n' "$pid"
        fi
    done
}

extract_running_config_candidates() {
    local pid cmdline cfg_file data_dir
    while IFS= read -r pid; do
        [ -n "$pid" ] || continue
        [ -r "/proc/${pid}/cmdline" ] || continue
        cmdline=$(tr '\0' '\n' < "/proc/${pid}/cmdline" 2>/dev/null || true)
        cfg_file=$(printf '%s\n' "$cmdline" | awk -F= '$1 ~ /^config_file$/ { print $2; exit }' 2>/dev/null || true)
        if [ -n "$cfg_file" ] && [ -f "$cfg_file" ]; then
            printf '%s\n' "$cfg_file"
        fi
        data_dir=$(printf '%s\n' "$cmdline" | awk '$0 == "-D" { getline; print; exit }' 2>/dev/null || true)
        if [ -n "$data_dir" ] && [ -f "${data_dir}/postgresql.conf" ]; then
            printf '%s\n' "${data_dir}/postgresql.conf"
        fi
    done < <(get_running_pg_pids)
}

get_config_candidates() {
    local -a raw=()
    local -a unique=()
    local file seen item

    while IFS= read -r file; do
        [ -n "$file" ] && raw+=("$file")
    done < <(extract_running_config_candidates)

    if [ -n "${DATA_DIRECTORY:-}" ]; then
        [ -f "${DATA_DIRECTORY}/postgresql.conf" ] && raw+=("${DATA_DIRECTORY}/postgresql.conf")
        while IFS= read -r file; do
            [ -n "$file" ] && raw+=("$file")
        done < <(find "${DATA_DIRECTORY}" -maxdepth 3 -type f -name 'postgresql.conf' 2>/dev/null | sort -Vr)
    fi

    if [ -n "${DATA_DIR:-}" ]; then
        [ -f "${DATA_DIR}/postgresql.conf" ] && raw+=("${DATA_DIR}/postgresql.conf")
        while IFS= read -r file; do
            [ -n "$file" ] && raw+=("$file")
        done < <(find "${DATA_DIR}" -maxdepth 3 -type f -name 'postgresql.conf' 2>/dev/null | sort -Vr)
    fi

    while IFS= read -r file; do
        [ -n "$file" ] && raw+=("$file")
    done < <(
        {
            find /etc/postgresql -maxdepth 3 -type f -name 'postgresql.conf' 2>/dev/null
            find /var/lib/pgsql -maxdepth 3 -type f -name 'postgresql.conf' 2>/dev/null
            find /var/lib/postgresql -maxdepth 3 -type f -name 'postgresql.conf' 2>/dev/null
        } | sort -Vr
    )

    for file in \
        /var/lib/pgsql/data/postgresql.conf \
        /var/lib/postgresql/data/postgresql.conf \
        /etc/postgresql/postgresql.conf; do
        [ -f "$file" ] && raw+=("$file")
    done

    for file in "${raw[@]}"; do
        [ -f "$file" ] || continue
        seen=false
        for item in "${unique[@]}"; do
            if [ "$item" = "$file" ]; then
                seen=true
                break
            fi
        done
        if [ "$seen" = false ]; then
            unique+=("$file")
        fi
    done

    if [ ${#unique[@]} -gt 0 ]; then
        printf '%s\n' "${unique[@]}"
    fi
}

# 读取指定 postgresql.conf 及其 conf.d / postgresql.auto.conf 中的最终生效值（后来覆盖）
get_pg_conf_option() {
    local main_conf="$1"
    local key="$2"
    local conf_dir auto_conf value="" line parsed
    local -a scan_files=("$main_conf")

    conf_dir="$(dirname "$main_conf")"
    if [ -d "${conf_dir}/conf.d" ]; then
        while IFS= read -r line; do
            [ -n "$line" ] && scan_files+=("$line")
        done < <(find "${conf_dir}/conf.d" -maxdepth 1 -type f -name '*.conf' 2>/dev/null | sort)
    fi

    auto_conf="${conf_dir}/postgresql.auto.conf"
    if [ -f "$auto_conf" ]; then
        scan_files+=("$auto_conf")
    fi

    for line in "${scan_files[@]}"; do
        [ -r "$line" ] || continue
        parsed=$(awk -v target="$key" '
            /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
            {
                sub(/\r$/, "")
                line = $0
                if (match(line, "^[[:space:]]*" target "[[:space:]]*=[[:space:]]*")) {
                    val = substr(line, RLENGTH + 1)
                    if (substr(val, 1, 1) == "\047") {
                        sub(/^\047/, "", val)
                        idx = index(val, "\047")
                        if (idx > 0) val = substr(val, 1, idx - 1)
                    } else if (substr(val, 1, 1) == "\"") {
                        sub(/^"/, "", val)
                        idx = index(val, "\"")
                        if (idx > 0) val = substr(val, 1, idx - 1)
                    } else {
                        sub(/[[:space:]]*#.*$/, "", val)
                        gsub(/^[[:space:]]+|[[:space:]]+$/, "", val)
                    }
                    result = val
                }
            }
            END { if (result != "") print result }
        ' "$line" 2>/dev/null || true)
        if [ -n "$parsed" ]; then
            value="$parsed"
        fi
    done

    printf '%s' "$value"
}

find_pg_hba_file() {
    local main_conf="$1"
    local hba_opt="" conf_dir=""

    if [ -n "$main_conf" ] && [ -r "$main_conf" ]; then
        hba_opt=$(get_pg_conf_option "$main_conf" "hba_file")
        if [ -n "$hba_opt" ] && [ -f "$hba_opt" ]; then
            printf '%s' "$hba_opt"
            return 0
        fi
        conf_dir="$(dirname "$main_conf")"
        if [ -f "${conf_dir}/pg_hba.conf" ]; then
            printf '%s' "${conf_dir}/pg_hba.conf"
            return 0
        fi
    fi

    local candidate
    candidate=$(
        {
            find /etc/postgresql -maxdepth 3 -type f -name 'pg_hba.conf' 2>/dev/null
            find /var/lib/pgsql -maxdepth 3 -type f -name 'pg_hba.conf' 2>/dev/null
            find /var/lib/postgresql -maxdepth 3 -type f -name 'pg_hba.conf' 2>/dev/null
        } | sort -Vr | head -n 1 || true
    )
    if [ -n "$candidate" ] && [ -f "$candidate" ]; then
        printf '%s' "$candidate"
        return 0
    fi
    return 1
}

is_non_loopback_listen() {
    local addrs="$1"
    local token cleaned
    [ -n "$addrs" ] || return 1
    [ "$addrs" != "unknown" ] || return 1

    local IFS=','
    for token in $addrs; do
        cleaned=$(printf '%s' "$token" | tr -d '[:space:]')
        [ -n "$cleaned" ] || continue
        case "$cleaned" in
            localhost|127.0.0.1|::1)
                ;;
            *)
                return 0
                ;;
        esac
    done
    return 1
}

pg_hba_allows_remote() {
    local hba_file="$1"
    [ -r "$hba_file" ] || return 2
    awk '
        /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
        {
            sub(/\r$/, "")
            type = $1
            if (type != "host" && type != "hostssl" && type != "hostnossl" && type != "hostgssenc") next
            addr = $4
            method = $NF
            if (method == "reject") next
            if (addr != "127.0.0.1/32" && addr != "::1/128" && addr != "localhost" && addr != "samenet" && addr != "samehost") {
                found = 1
                exit 0
            }
            if (addr == "samenet") {
                found = 1
                exit 0
            }
        }
        END { exit(found ? 0 : 1) }
    ' "$hba_file" 2>/dev/null
}

inspect_listening_addresses_for_port() {
    local port="$1"
    if command_exists ss; then
        ss -tln 2>/dev/null | awk -v p=":${port}" '$4 ~ (p "$") { print $4 }' || true
    elif command_exists netstat; then
        netstat -tln 2>/dev/null | awk -v p=":${port}" '$4 ~ (p "$") { print $4 }' || true
    fi
}

PRIMARY_CONFIG=""
CONFIG_LIST=()
while IFS= read -r cfg; do
    [ -n "$cfg" ] && CONFIG_LIST+=("$cfg")
done < <(get_config_candidates)

if [ ${#CONFIG_LIST[@]} -gt 0 ]; then
    PRIMARY_CONFIG="${CONFIG_LIST[0]}"
    CONFIG_PATH=$(IFS=','; printf '%s' "${CONFIG_LIST[*]}")
else
    CONFIG_PATH="unknown"
fi

PG_PORT="5432"
if [ -n "${PORT:-}" ] && [[ "${PORT}" =~ ^[0-9]+$ ]] && [ "${PORT}" -ge 1 ] && [ "${PORT}" -le 65535 ]; then
    PG_PORT="$PORT"
fi

if [ -n "$PRIMARY_CONFIG" ] && [ -r "$PRIMARY_CONFIG" ]; then
    extracted_port=$(get_pg_conf_option "$PRIMARY_CONFIG" "port")
    if [[ "$extracted_port" =~ ^[0-9]+$ ]] && [ "$extracted_port" -ge 1 ] && [ "$extracted_port" -le 65535 ]; then
        PG_PORT="$extracted_port"
    fi
fi

BIND_ADDRESS="unknown"
if [ -n "$PRIMARY_CONFIG" ] && [ -r "$PRIMARY_CONFIG" ]; then
    extracted_bind=$(get_pg_conf_option "$PRIMARY_CONFIG" "listen_addresses")
    if [ -n "$extracted_bind" ]; then
        BIND_ADDRESS="$extracted_bind"
    else
        BIND_ADDRESS="localhost"
    fi
fi

SERVICE_NAME="unknown"
SERVICE_STATUS="not-found"
READY="false"
ALLOW_REMOTE_EFFECTIVE="false"

echo -e "${YELLOW}1. 检查安装情况:${NC}"
is_installed="false"
version="未知"
package_installed="false"
service_only_stale="false"

if command_exists dpkg; then
    if dpkg -l 2>/dev/null | grep -Ei '^ii[[:space:]]+postgresql(-[0-9]+)?([[:space:]:]|$)' | grep -q .; then
        package_installed="true"
    fi
elif command_exists rpm; then
    if rpm -qa 2>/dev/null | grep -Ei '^postgresql([0-9]+)?-server(-|$)' | grep -q .; then
        package_installed="true"
    fi
fi

POSTGRES_BIN=$(find_postgres_server_binary || true)
if [ -n "$POSTGRES_BIN" ]; then
    is_installed="true"
    v_out=$("$POSTGRES_BIN" --version 2>/dev/null || true)
    version=$(printf '%s\n' "$v_out" | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n 1 || true)
    echo -e "PostgreSQL 已安装: ${GREEN}是 (${POSTGRES_BIN})${NC}"
elif [ "$package_installed" = "true" ]; then
    is_installed="true"
    if command_exists dpkg-query; then
        pkg_v=$(dpkg-query -W -f='${Version}\n' 'postgresql-[0-9]*' 2>/dev/null | head -n 1 || true)
        version=$(printf '%s\n' "$pkg_v" | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n 1 || true)
    elif command_exists rpm; then
        pkg_v=$(rpm -qa --qf '%{VERSION}\n' 'postgresql*-server' 2>/dev/null | head -n 1 || true)
        version=$(printf '%s\n' "$pkg_v" | grep -oE '[0-9]+\.[0-9]+(\.[0-9]+)?' | head -n 1 || true)
    fi
    echo -e "PostgreSQL 已安装: ${GREEN}是 (已发现服务端软件包)${NC}"
elif command_exists systemctl && systemctl list-unit-files 'postgresql*.service' 2>/dev/null | grep -Eq '^postgresql'; then
    echo -e "PostgreSQL systemd 服务定义: ${YELLOW}存在，继续核对二进制、包、进程和端口${NC}"
else
    echo -e "PostgreSQL 已安装: ${RED}否${NC}"
fi

echo -e "${YELLOW}2. 检查运行进程:${NC}"
is_running="false"
port_listening="false"
pg_pids=$(get_running_pg_pids | tr '\n' ' ' | sed -E 's/[[:space:]]+$//' || true)
if [ -n "$pg_pids" ]; then
    is_running="true"
    is_installed="true"
    echo -e "PostgreSQL 运行状态: ${GREEN}运行中 (PID: $pg_pids)${NC}"
else
    echo -e "PostgreSQL 运行状态: ${RED}未运行${NC}"
fi

echo -e "${YELLOW}3. 检查端口监听 ($PG_PORT):${NC}"
if command_exists ss; then
    if ss -tlnp 2>/dev/null | grep -E ":${PG_PORT}[[:space:]]|:${PG_PORT}$" | grep -qiE 'postgres|postmaster'; then
        port_listening="true"
    elif [ -n "$pg_pids" ] && ss -tln 2>/dev/null | grep -Eq ":${PG_PORT}[[:space:]]|:${PG_PORT}$"; then
        port_listening="true"
    fi
elif command_exists netstat; then
    if netstat -tlnp 2>/dev/null | grep -E ":${PG_PORT}[[:space:]]|:${PG_PORT}$" | grep -qiE 'postgres|postmaster'; then
        port_listening="true"
    elif [ -n "$pg_pids" ] && netstat -tln 2>/dev/null | grep -Eq ":${PG_PORT}[[:space:]]|:${PG_PORT}$"; then
        port_listening="true"
    fi
fi

if [ "$port_listening" = "true" ]; then
    is_running="true"
    is_installed="true"
    echo -e "PostgreSQL 端口监听: ${GREEN}是 (端口 $PG_PORT)${NC}"
else
    echo -e "PostgreSQL 端口监听: ${RED}否${NC}"
fi

if [ "$BIND_ADDRESS" = "unknown" ] && [ "$port_listening" = "true" ]; then
    socket_addrs=$(inspect_listening_addresses_for_port "$PG_PORT" | sed -E "s/:${PG_PORT}$//" | tr -d '[]' | sort -u | paste -sd ',' - 2>/dev/null || true)
    if [ -n "$socket_addrs" ]; then
        BIND_ADDRESS="$socket_addrs"
    fi
fi

echo -e "${YELLOW}4. systemd 服务状态:${NC}"
if command_exists systemctl; then
    svc_candidates=()
    while IFS= read -r unit_name; do
        [ -n "$unit_name" ] && svc_candidates+=("${unit_name%.service}")
    done < <(systemctl list-units --type=service --all --no-legend --plain 'postgresql*' 2>/dev/null | awk '{print $1}' | sort -u || true)

    for fallback_svc in postgresql postgresql-16 postgresql-15 postgresql@16-main postgresql@15-main; do
        svc_candidates+=("$fallback_svc")
    done

    for svc in "${svc_candidates[@]}"; do
        if systemctl is-active --quiet "$svc" 2>/dev/null; then
            SERVICE_NAME="$svc"
            SERVICE_STATUS="active"
            is_running="true"
            is_installed="true"
            echo -e "PostgreSQL 服务 ($svc): ${GREEN}active (running)${NC}"
            break
        fi
    done

    if [ "$SERVICE_NAME" = "unknown" ]; then
        for svc in "${svc_candidates[@]}"; do
            if systemctl list-unit-files --no-legend --no-pager "${svc}.service" 2>/dev/null | grep -q "^${svc}\.service"; then
                SERVICE_NAME="$svc"
                SERVICE_STATUS=$(systemctl is-active "$svc" 2>/dev/null || echo "inactive")
                echo -e "PostgreSQL 服务 ($svc): ${YELLOW}${SERVICE_STATUS}${NC}"
                break
            fi
        done
    fi

    if [ "$SERVICE_NAME" = "unknown" ]; then
        echo -e "PostgreSQL 服务: ${RED}未发现 systemd 服务${NC}"
    fi
fi

if [ "$SERVICE_NAME" != "unknown" ] && [ "$is_installed" != "true" ] && [ "$is_running" != "true" ] && [ "$port_listening" != "true" ]; then
    service_only_stale="true"
    echo -e "${YELLOW}PostgreSQL 服务定义存在，但未发现二进制、包、进程或端口，按残留服务处理${NC}"
fi

# 判定远程访问是否有效生效：需 listen_addresses 允许非回环，且（若 pg_hba.conf 可读）存在非回环规则
if is_non_loopback_listen "$BIND_ADDRESS"; then
    HBA_FILE=$(find_pg_hba_file "$PRIMARY_CONFIG" || true)
    if [ -n "$HBA_FILE" ] && [ -r "$HBA_FILE" ]; then
        if pg_hba_allows_remote "$HBA_FILE"; then
            ALLOW_REMOTE_EFFECTIVE="true"
        else
            ALLOW_REMOTE_EFFECTIVE="false"
        fi
    else
        ALLOW_REMOTE_EFFECTIVE="true"
    fi
fi

echo -e "${YELLOW}4.1 远程访问配置:${NC}"
echo "配置文件路径: $CONFIG_PATH"
echo "监听地址 (listen_addresses): $BIND_ADDRESS"
echo "远程访问有效: $ALLOW_REMOTE_EFFECTIVE"

echo -e "${YELLOW}5. 可用性检测:${NC}"
PG_ISREADY_BIN=$(find_pg_isready_binary || true)
if [ -n "$PG_ISREADY_BIN" ]; then
    if timeout 5s "$PG_ISREADY_BIN" -h 127.0.0.1 -p "$PG_PORT" -t 3 >/dev/null 2>&1 || \
       timeout 5s "$PG_ISREADY_BIN" -p "$PG_PORT" -t 3 >/dev/null 2>&1; then
        READY="true"
        is_running="true"
        is_installed="true"
        echo -e "PostgreSQL 可用性: ${GREEN}ready (pg_isready)${NC}"
    else
        echo -e "PostgreSQL 可用性: ${RED}not-ready${NC}"
    fi
elif [ "$is_running" = "true" ] && [ "$port_listening" = "true" ]; then
    if timeout 3s bash -c "exec 3<>/dev/tcp/127.0.0.1/${PG_PORT}" >/dev/null 2>&1; then
        READY="true"
        echo -e "PostgreSQL 可用性: ${GREEN}ready (tcp)${NC}"
    else
        echo -e "PostgreSQL 可用性: ${RED}not-ready${NC}"
    fi
else
    echo -e "PostgreSQL 可用性: ${RED}not-ready${NC}"
fi

echo ""
echo "--- MACHINE READABLE ---"
echo "INSTALLED: $is_installed"
echo "VERSION: ${version:-未知}"
echo "RUNNING: $is_running"
echo "PORT: $PG_PORT"
echo "SERVICE_NAME: ${SERVICE_NAME:-unknown}"
echo "SERVICE_STATUS: ${SERVICE_STATUS:-unknown}"
echo "CONFIG_PATH: ${CONFIG_PATH:-unknown}"
echo "BIND_ADDRESS: ${BIND_ADDRESS:-unknown}"
echo "ALLOW_REMOTE_EFFECTIVE: ${ALLOW_REMOTE_EFFECTIVE:-false}"
echo "READY: ${READY:-false}"
echo "PACKAGE_INSTALLED: ${package_installed:-false}"
echo "SERVICE_ONLY_STALE: ${service_only_stale:-false}"
echo "------------------------"

exit 0
