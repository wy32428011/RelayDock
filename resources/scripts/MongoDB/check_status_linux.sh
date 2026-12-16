#!/bin/bash

PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin${PATH:+:$PATH}"
export PATH

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

echo "========================================"
echo "      MongoDB 状态检测脚本"
echo "========================================"

command_exists() {
    command -v "$1" >/dev/null 2>&1
}

find_mongod_binary() {
    local candidate=""
    if command_exists mongod; then
        candidate=$(command -v mongod 2>/dev/null || true)
        if [ -n "$candidate" ] && [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    fi

    for candidate in \
        /usr/bin/mongod \
        /usr/sbin/mongod \
        /usr/local/bin/mongod \
        /opt/mongodb/bin/mongod; do
        if [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    return 1
}

find_mongo_client_binary() {
    local candidate=""
    for candidate in mongosh mongo; do
        if command_exists "$candidate"; then
            command -v "$candidate" 2>/dev/null || true
            return 0
        fi
    done

    for candidate in /usr/bin/mongosh /usr/local/bin/mongosh /usr/bin/mongo /usr/local/bin/mongo /opt/mongodb/bin/mongosh; do
        if [ -x "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    return 1
}

get_running_mongod_pids() {
    if command_exists pgrep; then
        pgrep -x mongod 2>/dev/null || true
        return 0
    fi
    local comm_file comm_name pid
    for comm_file in /proc/[0-9]*/comm; do
        [ -r "$comm_file" ] || continue
        read -r comm_name < "$comm_file" 2>/dev/null || continue
        if [ "$comm_name" = "mongod" ]; then
            pid="${comm_file#/proc/}"
            pid="${pid%/comm}"
            printf '%s\n' "$pid"
        fi
    done
}

extract_running_config_candidates() {
    local pid cmdline cfg_file
    while IFS= read -r pid; do
        [ -n "$pid" ] || continue
        [ -r "/proc/${pid}/cmdline" ] || continue
        cmdline=$(tr '\0' '\n' < "/proc/${pid}/cmdline" 2>/dev/null || true)
        cfg_file=$(printf '%s\n' "$cmdline" | awk '
            $0 == "--config" || $0 == "-f" { getline; print; exit }
            $0 ~ /^--config=/ { sub(/^--config=/, ""); print; exit }
        ' 2>/dev/null || true)
        if [ -n "$cfg_file" ] && [ -f "$cfg_file" ]; then
            printf '%s\n' "$cfg_file"
        fi
    done < <(get_running_mongod_pids)
}

get_config_candidates() {
    local -a raw=()
    local -a unique=()
    local file seen item

    while IFS= read -r file; do
        [ -n "$file" ] && raw+=("$file")
    done < <(extract_running_config_candidates)

    for file in \
        /etc/mongod.conf \
        /etc/mongodb.conf \
        /usr/local/etc/mongod.conf \
        /opt/mongodb/mongod.conf; do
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

parse_mongo_port() {
    local conf="$1"
    [ -r "$conf" ] || return 0
    awk '
        /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
        { sub(/\r$/, "") }
        /^[A-Za-z0-9_]+[[:space:]]*:/ {
            section = $1
            sub(/:.*/, "", section)
            next
        }
        section == "net" && /^[[:space:]]+port[[:space:]]*:/ {
            val = $0
            sub(/^[[:space:]]+port[[:space:]]*:[[:space:]]*/, "", val)
            sub(/[[:space:]]*#.*$/, "", val)
            gsub(/["\047[:space:]]/, "", val)
            if (val ~ /^[0-9]+$/) port = val
        }
        /^[[:space:]]*port[[:space:]]*=[[:space:]]*[0-9]+/ {
            val = $0
            sub(/^[[:space:]]*port[[:space:]]*=[[:space:]]*/, "", val)
            sub(/[[:space:]]*#.*$/, "", val)
            gsub(/["\047[:space:]]/, "", val)
            if (val ~ /^[0-9]+$/) port = val
        }
        END { if (port != "") print port }
    ' "$conf" 2>/dev/null || true
}

parse_mongo_bind_address() {
    local conf="$1"
    [ -r "$conf" ] || return 0
    awk '
        /^[[:space:]]*#/ || /^[[:space:]]*$/ { next }
        { sub(/\r$/, "") }
        /^[A-Za-z0-9_]+[[:space:]]*:/ {
            section = $1
            sub(/:.*/, "", section)
            next
        }
        section == "net" && /^[[:space:]]+bindIpAll[[:space:]]*:/ {
            val = tolower($0)
            sub(/^[[:space:]]+bindipall[[:space:]]*:[[:space:]]*/, "", val)
            sub(/[[:space:]]*#.*$/, "", val)
            gsub(/["\047[:space:]]/, "", val)
            if (val == "true") bind_all = 1
        }
        section == "net" && /^[[:space:]]+bindIp[[:space:]]*:/ {
            val = $0
            sub(/^[[:space:]]+bindIp[[:space:]]*:[[:space:]]*/, "", val)
            sub(/[[:space:]]*#.*$/, "", val)
            gsub(/^["\047[:space:]]+|["\047[:space:]]+$/, "", val)
            gsub(/^\[|\]$/, "", val)
            gsub(/["\047[:space:]]/, "", val)
            if (val != "") bind_ip = val
        }
        /^[[:space:]]*bind_ip[[:space:]]*=/ {
            val = $0
            sub(/^[[:space:]]*bind_ip[[:space:]]*=[[:space:]]*/, "", val)
            sub(/[[:space:]]*#.*$/, "", val)
            gsub(/["\047[:space:]]/, "", val)
            if (val != "") bind_ip = val
        }
        END {
            if (bind_all) {
                print "0.0.0.0"
            } else if (bind_ip != "") {
                print bind_ip
            }
        }
    ' "$conf" 2>/dev/null || true
}

is_non_loopback_bind() {
    local addrs="$1"
    local token cleaned
    [ -n "$addrs" ] || return 1
    [ "$addrs" != "unknown" ] || return 1

    local IFS=','
    for token in $addrs; do
        cleaned=$(printf '%s' "$token" | tr -d '[:space:]')
        [ -n "$cleaned" ] || continue
        case "$cleaned" in
            127.0.0.1|localhost|::1|/*)
                ;;
            *)
                return 0
                ;;
        esac
    done
    return 1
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

MONGO_PORT="27017"
if [ -n "${PORT:-}" ] && [[ "${PORT}" =~ ^[0-9]+$ ]] && [ "${PORT}" -ge 1 ] && [ "${PORT}" -le 65535 ]; then
    MONGO_PORT="$PORT"
fi

BIND_ADDRESS="unknown"
if [ -n "$PRIMARY_CONFIG" ] && [ -r "$PRIMARY_CONFIG" ]; then
    extracted_port=$(parse_mongo_port "$PRIMARY_CONFIG")
    if [[ "$extracted_port" =~ ^[0-9]+$ ]] && [ "$extracted_port" -ge 1 ] && [ "$extracted_port" -le 65535 ]; then
        MONGO_PORT="$extracted_port"
    fi

    extracted_bind=$(parse_mongo_bind_address "$PRIMARY_CONFIG")
    if [ -n "$extracted_bind" ]; then
        BIND_ADDRESS="$extracted_bind"
    else
        BIND_ADDRESS="127.0.0.1"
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
    if dpkg -l 2>/dev/null | grep -Ei '^ii[[:space:]]+(mongodb-org-server|mongodb-org|mongodb-server|mongodb-server-core)([[:space:]:]|$)' | grep -q .; then
        package_installed="true"
    fi
elif command_exists rpm; then
    if rpm -qa 2>/dev/null | grep -Ei '^(mongodb-org-server|mongodb-org|mongodb-server)(-|$)' | grep -q .; then
        package_installed="true"
    fi
fi

MONGOD_BIN=$(find_mongod_binary || true)
if [ -n "$MONGOD_BIN" ]; then
    is_installed="true"
    v_out=$("$MONGOD_BIN" --version 2>/dev/null | head -n 3 || true)
    version=$(printf '%s\n' "$v_out" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
    echo -e "MongoDB 已安装: ${GREEN}是 (${MONGOD_BIN})${NC}"
elif [ "$package_installed" = "true" ]; then
    is_installed="true"
    if command_exists dpkg-query; then
        pkg_v=$(dpkg-query -W -f='${Version}\n' mongodb-org-server mongodb-server 2>/dev/null | head -n 1 || true)
        version=$(printf '%s\n' "$pkg_v" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
    elif command_exists rpm; then
        pkg_v=$(rpm -qa --qf '%{VERSION}\n' 'mongodb-org-server' 'mongodb-server' 2>/dev/null | head -n 1 || true)
        version=$(printf '%s\n' "$pkg_v" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true)
    fi
    echo -e "MongoDB 已安装: ${GREEN}是 (已发现服务端软件包)${NC}"
elif command_exists systemctl && systemctl list-unit-files 2>/dev/null | grep -Eq '^(mongod|mongodb)\.service'; then
    echo -e "MongoDB systemd 服务定义: ${YELLOW}存在，继续核对二进制、包、进程和端口${NC}"
else
    echo -e "MongoDB 已安装: ${RED}否${NC}"
fi

echo -e "${YELLOW}2. 检查运行进程:${NC}"
is_running="false"
port_listening="false"
mongo_pids=$(get_running_mongod_pids | tr '\n' ' ' | sed -E 's/[[:space:]]+$//' || true)
if [ -n "$mongo_pids" ]; then
    is_running="true"
    is_installed="true"
    echo -e "MongoDB 运行状态: ${GREEN}运行中 (PID: $mongo_pids)${NC}"
else
    echo -e "MongoDB 运行状态: ${RED}未运行${NC}"
fi

echo -e "${YELLOW}3. 检查端口监听 ($MONGO_PORT):${NC}"
if command_exists ss; then
    if ss -tlnp 2>/dev/null | grep -E ":${MONGO_PORT}[[:space:]]|:${MONGO_PORT}$" | grep -qiE 'mongod'; then
        port_listening="true"
    elif [ -n "$mongo_pids" ] && ss -tln 2>/dev/null | grep -Eq ":${MONGO_PORT}[[:space:]]|:${MONGO_PORT}$"; then
        port_listening="true"
    fi
elif command_exists netstat; then
    if netstat -tlnp 2>/dev/null | grep -E ":${MONGO_PORT}[[:space:]]|:${MONGO_PORT}$" | grep -qiE 'mongod'; then
        port_listening="true"
    elif [ -n "$mongo_pids" ] && netstat -tln 2>/dev/null | grep -Eq ":${MONGO_PORT}[[:space:]]|:${MONGO_PORT}$"; then
        port_listening="true"
    fi
fi

if [ "$port_listening" = "true" ]; then
    is_running="true"
    is_installed="true"
    echo -e "MongoDB 端口监听: ${GREEN}是 (端口 $MONGO_PORT)${NC}"
else
    echo -e "MongoDB 端口监听: ${RED}否${NC}"
fi

if [ "$BIND_ADDRESS" = "unknown" ] && [ "$port_listening" = "true" ]; then
    socket_addrs=$(inspect_listening_addresses_for_port "$MONGO_PORT" | sed -E "s/:${MONGO_PORT}$//" | tr -d '[]' | sort -u | paste -sd ',' - 2>/dev/null || true)
    if [ -n "$socket_addrs" ]; then
        BIND_ADDRESS="$socket_addrs"
    fi
fi

echo -e "${YELLOW}4. systemd 服务状态:${NC}"
if command_exists systemctl; then
    for svc in mongod mongodb; do
        if systemctl is-active --quiet "$svc" 2>/dev/null; then
            SERVICE_NAME="$svc"
            SERVICE_STATUS="active"
            is_running="true"
            is_installed="true"
            echo -e "MongoDB 服务 ($svc): ${GREEN}active (running)${NC}"
            break
        elif systemctl list-unit-files --no-legend --no-pager "${svc}.service" 2>/dev/null | grep -q "^${svc}\.service"; then
            SERVICE_NAME="$svc"
            SERVICE_STATUS=$(systemctl is-active "$svc" 2>/dev/null || echo "inactive")
            echo -e "MongoDB 服务 ($svc): ${YELLOW}${SERVICE_STATUS}${NC}"
            break
        fi
    done

    if [ "$SERVICE_NAME" = "unknown" ]; then
        echo -e "MongoDB 服务: ${RED}未发现 systemd 服务${NC}"
    fi
fi

if [ "$SERVICE_NAME" != "unknown" ] && [ "$is_installed" != "true" ] && [ "$is_running" != "true" ] && [ "$port_listening" != "true" ]; then
    service_only_stale="true"
    echo -e "${YELLOW}MongoDB 服务定义存在，但未发现二进制、包、进程或端口，按残留服务处理${NC}"
fi

if is_non_loopback_bind "$BIND_ADDRESS"; then
    ALLOW_REMOTE_EFFECTIVE="true"
fi

echo -e "${YELLOW}4.1 远程访问配置:${NC}"
echo "配置文件路径: $CONFIG_PATH"
echo "监听地址 (bindIp): $BIND_ADDRESS"
echo "远程访问有效: $ALLOW_REMOTE_EFFECTIVE"

echo -e "${YELLOW}5. 可用性检测:${NC}"
MONGO_CLIENT_BIN=$(find_mongo_client_binary || true)
if [ -n "$MONGO_CLIENT_BIN" ]; then
    hello_out=$(timeout 5s "$MONGO_CLIENT_BIN" --quiet --host 127.0.0.1 --port "$MONGO_PORT" --eval 'db.hello().ok' 2>/dev/null | tail -n 1 | tr -d '[:space:]' || true)
    if [ "$hello_out" = "1" ]; then
        READY="true"
        is_running="true"
        is_installed="true"
        echo -e "MongoDB 可用性: ${GREEN}ready (hello)${NC}"
    elif [ "$is_running" = "true" ] && [ "$port_listening" = "true" ]; then
        if timeout 3s bash -c "exec 3<>/dev/tcp/127.0.0.1/${MONGO_PORT}" >/dev/null 2>&1; then
            READY="true"
            echo -e "MongoDB 可用性: ${GREEN}ready (tcp)${NC}"
        else
            echo -e "MongoDB 可用性: ${RED}not-ready${NC}"
        fi
    else
        echo -e "MongoDB 可用性: ${RED}not-ready${NC}"
    fi
elif [ "$is_running" = "true" ] && [ "$port_listening" = "true" ]; then
    if timeout 3s bash -c "exec 3<>/dev/tcp/127.0.0.1/${MONGO_PORT}" >/dev/null 2>&1; then
        READY="true"
        echo -e "MongoDB 可用性: ${GREEN}ready (tcp)${NC}"
    else
        echo -e "MongoDB 可用性: ${RED}not-ready${NC}"
    fi
else
    echo -e "MongoDB 可用性: ${RED}not-ready${NC}"
fi

echo ""
echo "--- MACHINE READABLE ---"
echo "INSTALLED: $is_installed"
echo "VERSION: ${version:-未知}"
echo "RUNNING: $is_running"
echo "PORT: $MONGO_PORT"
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
