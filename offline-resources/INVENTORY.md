# RelayDock 离线资源包清单（C:\projects\远程安装应用升级版\offline-resources）

- **总计**：`86` 个离线资源包目录，总计约 `9.18 GiB`（原 80 个目录约 `8.58 GiB` + 新增 6 个 Docker CE `26.1.4` 目录约 `614.8 MiB`）
- **校验结果**：原 80 个目录均已通过 `scripts/import-legacy-resources.mjs` 生成 `manifest.json`（含全文件 SHA-256），并通过 Go 核心 `backend/internal/assets` 的 `resource.inspect` 真实校验（**80/80 通过，0 失败**）；新增 6 个 Docker CE `26.1.4` 离线目录均已生成严格 `manifest.json`（含全文件 SHA-256，Ubuntu 4 目录含完整 `Packages` 索引），并已在容器 `--network none` 环境下完成断网离线安装/依赖闭环自验（待全链路测试统一接入 Go `resource.inspect` 回归）。
- **仓库状态**：所有离线资源存放在项目根目录 `offline-resources/`，通过 Git LFS 纳入版本控制（二进制安装包与依赖包由 LFS 追踪，清单与索引保持原字节）；不随 `scripts/package.mjs` 打入基础桌面安装包，也未修改相邻旧版目录。

## 按目录明细（共 86 个）

| 目录名 | 应用 | 版本 | 目标系统 | 架构 | 文件数 | 大小 (MiB) | Entrypoint | 来源 |
|---|---|---|---|---|---:|---:|---|---|
| `consul-1.22.6-centos7-amd64` | consul | 1.22.6 | centos 7 | amd64 | 1 | 63.5 | `consul_1.22.6_linux_amd64.zip` | hashicorp-official |
| `consul-1.22.6-centos7-arm64` | consul | 1.22.6 | centos 7 | arm64 | 1 | 58.7 | `consul_1.22.6_linux_arm64.zip` | hashicorp-official |
| `consul-1.22.6-ubuntu22.04-amd64` | consul | 1.22.6 | ubuntu 22.04 | amd64 | 1 | 63.5 | `consul_1.22.6_linux_amd64.zip` | hashicorp-official |
| `consul-1.22.6-ubuntu22.04-arm64` | consul | 1.22.6 | ubuntu 22.04 | arm64 | 3 | 58.9 | `consul_1.22.6_linux_arm64.zip` | hashicorp-official |
| `consul-1.22.6-ubuntu24.04-amd64` | consul | 1.22.6 | ubuntu 24.04 | amd64 | 1 | 63.5 | `consul_1.22.6_linux_amd64.zip` | hashicorp-official |
| `consul-1.22.6-ubuntu24.04-arm64` | consul | 1.22.6 | ubuntu 24.04 | arm64 | 3 | 58.9 | `consul_1.22.6_linux_arm64.zip` | hashicorp-official |
| `docker-26.1.4-centos7-amd64` | docker | 26.1.4 | centos 7 | amd64 | 28 | 125.0 | `-` | Official Docker CE CentOS 7 x86_64 stable (download.docker.com) + CentOS 7.9.2009 Vault (vault.centos.org) |
| `docker-26.1.4-centos7-arm64` | docker | 26.1.4 | centos 7 | arm64 | 28 | 99.3 | `-` | Official Docker CE CentOS 7 aarch64 stable (download.docker.com) + CentOS 7.9.2009 AltArch Vault (vault.centos.org/altarch) |
| `docker-26.1.4-ubuntu22.04-amd64` | docker | 26.1.4 | ubuntu 22.04 | amd64 | 21 | 109.0 | `-` | docker-official-and-ubuntu-ga-deps |
| `docker-26.1.4-ubuntu22.04-arm64` | docker | 26.1.4 | ubuntu 22.04 | arm64 | 21 | 86.3 | `-` | docker-official-and-ubuntu-ga-deps |
| `docker-26.1.4-ubuntu24.04-amd64` | docker | 26.1.4 | ubuntu 24.04 | amd64 | 21 | 109.0 | `-` | docker-official-and-ubuntu-ga-deps |
| `docker-26.1.4-ubuntu24.04-arm64` | docker | 26.1.4 | ubuntu 24.04 | arm64 | 21 | 86.2 | `-` | docker-official-and-ubuntu-ga-deps |
| `elasticsearch-8.5.3-centos7-amd64` | elasticsearch | 8.5.3 | centos 7 | amd64 | 1 | 553.8 | `elasticsearch-8.5.3-linux-x86_64.tar.gz` | elastic-official |
| `elasticsearch-8.5.3-centos7-arm64` | elasticsearch | 8.5.3 | centos 7 | arm64 | 1 | 364.4 | `elasticsearch-8.5.3-linux-aarch64.tar.gz` | elastic-official |
| `elasticsearch-8.5.3-ubuntu22.04-amd64` | elasticsearch | 8.5.3 | ubuntu 22.04 | amd64 | 1 | 553.8 | `elasticsearch-8.5.3-linux-x86_64.tar.gz` | elastic-official |
| `elasticsearch-8.5.3-ubuntu22.04-arm64` | elasticsearch | 8.5.3 | ubuntu 22.04 | arm64 | 6 | 365.1 | `elasticsearch-8.5.3-linux-aarch64.tar.gz` | elastic-official |
| `elasticsearch-8.5.3-ubuntu24.04-amd64` | elasticsearch | 8.5.3 | ubuntu 24.04 | amd64 | 1 | 553.8 | `elasticsearch-8.5.3-linux-x86_64.tar.gz` | elastic-official |
| `elasticsearch-8.5.3-ubuntu24.04-arm64` | elasticsearch | 8.5.3 | ubuntu 24.04 | arm64 | 6 | 365.0 | `elasticsearch-8.5.3-linux-aarch64.tar.gz` | elastic-official |
| `elasticsearch-8.5.3-windows10-amd64` | elasticsearch | 8.5.3 | windows 10 | amd64 | 1 | 362.8 | `elasticsearch-8.5.3-windows-x86_64.zip` | elastic-official |
| `jdk11-11.0.27_6-centos7-amd64` | jdk11 | 11.0.27_6 | centos 7 | amd64 | 1 | 186.3 | `OpenJDK11U-jdk_x64_linux_hotspot_11.0.27_6.tar.gz` | adoptium-temurin-official |
| `jdk11-11.0.27_6-centos7-arm64` | jdk11 | 11.0.27_6 | centos 7 | arm64 | 1 | 183.2 | `OpenJDK11U-jdk_aarch64_linux_hotspot_11.0.27_6.tar.gz` | adoptium-temurin-official |
| `jdk11-11.0.27_6-ubuntu22.04-amd64` | jdk11 | 11.0.27_6 | ubuntu 22.04 | amd64 | 1 | 186.3 | `OpenJDK11U-jdk_x64_linux_hotspot_11.0.27_6.tar.gz` | adoptium-temurin-official |
| `jdk11-11.0.27_6-ubuntu22.04-arm64` | jdk11 | 11.0.27_6 | ubuntu 22.04 | arm64 | 8 | 184.1 | `OpenJDK11U-jdk_aarch64_linux_hotspot_11.0.27_6.tar.gz` | adoptium-temurin-official |
| `jdk11-11.0.27_6-ubuntu24.04-amd64` | jdk11 | 11.0.27_6 | ubuntu 24.04 | amd64 | 1 | 186.3 | `OpenJDK11U-jdk_x64_linux_hotspot_11.0.27_6.tar.gz` | adoptium-temurin-official |
| `jdk11-11.0.27_6-ubuntu24.04-arm64` | jdk11 | 11.0.27_6 | ubuntu 24.04 | arm64 | 8 | 184.1 | `OpenJDK11U-jdk_aarch64_linux_hotspot_11.0.27_6.tar.gz` | adoptium-temurin-official |
| `jdk11-11.0.27_6-windows10-amd64` | jdk11 | 11.0.27_6 | windows 10 | amd64 | 1 | 190.0 | `OpenJDK11U-jdk_x64_windows_hotspot_11.0.27_6.zip` | adoptium-temurin-official |
| `jdk17-17.0.15_6-centos7-amd64` | jdk17 | 17.0.15_6 | centos 7 | amd64 | 1 | 183.1 | `OpenJDK17U-jdk_x64_linux_hotspot_17.0.15_6.tar.gz` | adoptium-temurin-official |
| `jdk17-17.0.15_6-centos7-arm64` | jdk17 | 17.0.15_6 | centos 7 | arm64 | 1 | 181.9 | `OpenJDK17U-jdk_aarch64_linux_hotspot_17.0.15_6.tar.gz` | adoptium-temurin-official |
| `jdk17-17.0.15_6-ubuntu22.04-amd64` | jdk17 | 17.0.15_6 | ubuntu 22.04 | amd64 | 1 | 183.1 | `OpenJDK17U-jdk_x64_linux_hotspot_17.0.15_6.tar.gz` | adoptium-temurin-official |
| `jdk17-17.0.15_6-ubuntu22.04-arm64` | jdk17 | 17.0.15_6 | ubuntu 22.04 | arm64 | 8 | 182.7 | `OpenJDK17U-jdk_aarch64_linux_hotspot_17.0.15_6.tar.gz` | adoptium-temurin-official |
| `jdk17-17.0.15_6-ubuntu24.04-amd64` | jdk17 | 17.0.15_6 | ubuntu 24.04 | amd64 | 1 | 183.1 | `OpenJDK17U-jdk_x64_linux_hotspot_17.0.15_6.tar.gz` | adoptium-temurin-official |
| `jdk17-17.0.15_6-ubuntu24.04-arm64` | jdk17 | 17.0.15_6 | ubuntu 24.04 | arm64 | 8 | 182.7 | `OpenJDK17U-jdk_aarch64_linux_hotspot_17.0.15_6.tar.gz` | adoptium-temurin-official |
| `jdk17-17.0.15_6-windows10-amd64` | jdk17 | 17.0.15_6 | windows 10 | amd64 | 1 | 181.7 | `OpenJDK17U-jdk_x64_windows_hotspot_17.0.15_6.zip` | adoptium-temurin-official |
| `jdk8-8u452b09-centos7-amd64` | jdk8 | 8u452b09 | centos 7 | amd64 | 1 | 98.3 | `OpenJDK8U-jdk_x64_linux_hotspot_8u452b09.tar.gz` | adoptium-temurin-official |
| `jdk8-8u452b09-centos7-arm64` | jdk8 | 8u452b09 | centos 7 | arm64 | 1 | 97.5 | `OpenJDK8U-jdk_aarch64_linux_hotspot_8u452b09.tar.gz` | adoptium-temurin-official |
| `jdk8-8u452b09-ubuntu22.04-amd64` | jdk8 | 8u452b09 | ubuntu 22.04 | amd64 | 1 | 98.3 | `OpenJDK8U-jdk_x64_linux_hotspot_8u452b09.tar.gz` | adoptium-temurin-official |
| `jdk8-8u452b09-ubuntu22.04-arm64` | jdk8 | 8u452b09 | ubuntu 22.04 | arm64 | 8 | 98.3 | `OpenJDK8U-jdk_aarch64_linux_hotspot_8u452b09.tar.gz` | adoptium-temurin-official |
| `jdk8-8u452b09-ubuntu24.04-amd64` | jdk8 | 8u452b09 | ubuntu 24.04 | amd64 | 1 | 98.3 | `OpenJDK8U-jdk_x64_linux_hotspot_8u452b09.tar.gz` | adoptium-temurin-official |
| `jdk8-8u452b09-ubuntu24.04-arm64` | jdk8 | 8u452b09 | ubuntu 24.04 | arm64 | 8 | 98.3 | `OpenJDK8U-jdk_aarch64_linux_hotspot_8u452b09.tar.gz` | adoptium-temurin-official |
| `jdk8-8u452b09-windows10-amd64` | jdk8 | 8u452b09 | windows 10 | amd64 | 1 | 102.0 | `OpenJDK8U-jdk_x64_windows_hotspot_8u452b09.zip` | adoptium-temurin-official |
| `mariadb-11.4.7-centos7-amd64` | mariadb | 11.4.7 | centos 7 | amd64 | 128 | 197.3 | `-` | mariadb-official-and-distro-deps |
| `mariadb-11.4.7-ubuntu22.04-amd64` | mariadb | 11.4.7 | ubuntu 22.04 | amd64 | 37 | 141.8 | `-` | mariadb-official-and-distro-deps |
| `mariadb-11.4.7-ubuntu22.04-arm64` | mariadb | 11.4.7 | ubuntu 22.04 | arm64 | 86 | 45.4 | `-` | mariadb-official-and-distro-deps |
| `mariadb-11.4.7-ubuntu24.04-amd64` | mariadb | 11.4.7 | ubuntu 24.04 | amd64 | 43 | 142.4 | `-` | mariadb-official-and-distro-deps |
| `mariadb-11.4.7-ubuntu24.04-arm64` | mariadb | 11.4.7 | ubuntu 24.04 | arm64 | 85 | 45.9 | `-` | mariadb-official-and-distro-deps |
| `mosquitto-1.6.10-centos7-amd64` | mosquitto | 1.6.10 | centos 7 | amd64 | 3 | 0.5 | `-` | eclipse-mosquitto-official-and-distro-deps |
| `mosquitto-2.0.21-windows10-amd64` | mosquitto | 2.0.21 | windows 10 | amd64 | 1 | 3.0 | `mosquitto-2.0.21-windows-x64.zip` | eclipse-mosquitto-official-and-distro-deps |
| `mosquitto-2.0.22-ubuntu22.04-amd64` | mosquitto | 2.0.22 | ubuntu 22.04 | amd64 | 5 | 0.6 | `-` | eclipse-mosquitto-official-and-distro-deps |
| `mosquitto-2.0.22-ubuntu22.04-arm64` | mosquitto | 2.0.22 | ubuntu 22.04 | arm64 | 55 | 9.8 | `-` | eclipse-mosquitto-official-and-distro-deps |
| `mosquitto-2.1.2-ubuntu24.04-amd64` | mosquitto | 2.1.2 | ubuntu 24.04 | amd64 | 5 | 0.9 | `-` | eclipse-mosquitto-official-and-distro-deps |
| `mosquitto-2.1.2-ubuntu24.04-arm64` | mosquitto | 2.1.2 | ubuntu 24.04 | arm64 | 46 | 10.3 | `-` | eclipse-mosquitto-official-and-distro-deps |
| `mysql-5.7.44-centos7-amd64` | mysql | 5.7.44 | centos 7 | amd64 | 47 | 235.6 | `-` | mysql-official-and-distro-deps |
| `mysql-8.0.35-centos7-amd64` | mysql | 8.0.35 | centos 7 | amd64 | 49 | 104.7 | `-` | mysql-official-and-distro-deps |
| `mysql-8.0.35-ubuntu22.04-amd64` | mysql | 8.0.35 | ubuntu 22.04 | amd64 | 35 | 45.3 | `-` | mysql-official-and-distro-deps |
| `mysql-8.0.35-ubuntu24.04-amd64` | mysql | 8.0.35 | ubuntu 24.04 | amd64 | 37 | 45.9 | `-` | mysql-official-and-distro-deps |
| `nginx-1.24.0-centos7-amd64` | nginx | 1.24.0 | centos 7 | amd64 | 7 | 12.4 | `-` | nginx-official-and-distro-deps |
| `nginx-1.24.0-ubuntu22.04-amd64` | nginx | 1.24.0 | ubuntu 22.04 | amd64 | 8 | 4.0 | `-` | nginx-official-and-distro-deps |
| `nginx-1.24.0-ubuntu22.04-arm64` | nginx | 1.24.0 | ubuntu 22.04 | arm64 | 34 | 9.1 | `-` | nginx-official-and-distro-deps |
| `nginx-1.24.0-ubuntu24.04-amd64` | nginx | 1.24.0 | ubuntu 24.04 | amd64 | 8 | 6.9 | `-` | nginx-official-and-distro-deps |
| `nginx-1.24.0-ubuntu24.04-arm64` | nginx | 1.24.0 | ubuntu 24.04 | arm64 | 21 | 7.9 | `-` | nginx-official-and-distro-deps |
| `nginx-1.24.0-windows10-amd64` | nginx | 1.24.0 | windows 10 | amd64 | 1 | 1.7 | `nginx-1.24.0.zip` | nginx-official-and-distro-deps |
| `nginx-1.25.3-centos7-amd64` | nginx | 1.25.3 | centos 7 | amd64 | 7 | 12.4 | `-` | nginx-official-and-distro-deps |
| `nginx-1.25.3-ubuntu22.04-amd64` | nginx | 1.25.3 | ubuntu 22.04 | amd64 | 8 | 4.1 | `-` | nginx-official-and-distro-deps |
| `nginx-1.25.3-ubuntu22.04-arm64` | nginx | 1.25.3 | ubuntu 22.04 | arm64 | 34 | 9.3 | `-` | nginx-official-and-distro-deps |
| `nginx-1.25.3-windows10-amd64` | nginx | 1.25.3 | windows 10 | amd64 | 1 | 2.0 | `nginx-1.25.3.zip` | nginx-official-and-distro-deps |
| `rabbitmq-3.11.27-ubuntu22.04-amd64` | rabbitmq | 3.11.27 | ubuntu 22.04 | amd64 | 19 | 34.1 | `-` | rabbitmq-official-and-erlang-deps |
| `rabbitmq-3.11.27-ubuntu22.04-arm64` | rabbitmq | 3.11.27 | ubuntu 22.04 | arm64 | 70 | 43.9 | `-` | rabbitmq-official-and-erlang-deps |
| `rabbitmq-3.11.27-ubuntu24.04-amd64` | rabbitmq | 3.11.27 | ubuntu 24.04 | amd64 | 19 | 34.1 | `-` | rabbitmq-official-and-erlang-deps |
| `rabbitmq-3.11.27-ubuntu24.04-arm64` | rabbitmq | 3.11.27 | ubuntu 24.04 | arm64 | 76 | 49.6 | `-` | rabbitmq-official-and-erlang-deps |
| `rabbitmq-3.11.27-windows10-amd64` | rabbitmq | 3.11.27 | windows 10 | amd64 | 2 | 160.5 | `rabbitmq-server-3.11.27.exe` | rabbitmq-official-and-erlang-deps |
| `rabbitmq-3.12.10-ubuntu22.04-amd64` | rabbitmq | 3.12.10 | ubuntu 22.04 | amd64 | 19 | 34.2 | `-` | rabbitmq-official-and-erlang-deps |
| `rabbitmq-3.12.10-ubuntu22.04-arm64` | rabbitmq | 3.12.10 | ubuntu 22.04 | arm64 | 70 | 44.0 | `-` | rabbitmq-official-and-erlang-deps |
| `rabbitmq-3.12.10-ubuntu24.04-amd64` | rabbitmq | 3.12.10 | ubuntu 24.04 | amd64 | 19 | 34.2 | `-` | rabbitmq-official-and-erlang-deps |
| `rabbitmq-3.12.10-ubuntu24.04-arm64` | rabbitmq | 3.12.10 | ubuntu 24.04 | arm64 | 76 | 49.7 | `-` | rabbitmq-official-and-erlang-deps |
| `rabbitmq-3.12.10-windows10-amd64` | rabbitmq | 3.12.10 | windows 10 | amd64 | 2 | 160.5 | `rabbitmq-server-3.12.10.exe` | rabbitmq-official-and-erlang-deps |
| `redis-6.2.13-centos7-amd64` | redis | 6.2.13 | centos 7 | amd64 | 1 | 1.2 | `-` | redis-official-and-distro-deps |
| `redis-6.2.13-ubuntu22.04-amd64` | redis | 6.2.13 | ubuntu 22.04 | amd64 | 5 | 1.6 | `-` | redis-official-and-distro-deps |
| `redis-6.2.13-ubuntu22.04-arm64` | redis | 6.2.13 | ubuntu 22.04 | arm64 | 43 | 8.3 | `-` | redis-official-and-distro-deps |
| `redis-7.2.3-ubuntu22.04-amd64` | redis | 7.2.3 | ubuntu 22.04 | amd64 | 5 | 1.9 | `-` | redis-official-and-distro-deps |
| `redis-7.2.3-ubuntu22.04-arm64` | redis | 7.2.3 | ubuntu 22.04 | arm64 | 43 | 8.6 | `-` | redis-official-and-distro-deps |
| `traefik-3.6.13-centos7-amd64` | traefik | 3.6.13 | centos 7 | amd64 | 1 | 45.9 | `traefik_v3.6.13_linux_amd64.tar.gz` | traefik-official |
| `traefik-3.6.13-centos7-arm64` | traefik | 3.6.13 | centos 7 | arm64 | 1 | 41.1 | `traefik_v3.6.13_linux_arm64.tar.gz` | traefik-official |
| `traefik-3.6.13-ubuntu22.04-amd64` | traefik | 3.6.13 | ubuntu 22.04 | amd64 | 1 | 45.9 | `traefik_v3.6.13_linux_amd64.tar.gz` | traefik-official |
| `traefik-3.6.13-ubuntu22.04-arm64` | traefik | 3.6.13 | ubuntu 22.04 | arm64 | 4 | 41.4 | `traefik_v3.6.13_linux_arm64.tar.gz` | traefik-official |
| `traefik-3.6.13-ubuntu24.04-amd64` | traefik | 3.6.13 | ubuntu 24.04 | amd64 | 1 | 45.9 | `traefik_v3.6.13_linux_amd64.tar.gz` | traefik-official |
| `traefik-3.6.13-ubuntu24.04-arm64` | traefik | 3.6.13 | ubuntu 24.04 | arm64 | 1 | 41.1 | `traefik_v3.6.13_linux_arm64.tar.gz` | traefik-official |

## 版本差异、依赖说明与未覆盖项（实事求是记录）

1. **Windows 10/11 覆盖与 Docker 排除说明**：已覆盖 `catalog.json` 全部支持 Windows 的应用与版本（JDK 8/11/17、Elasticsearch 8.5.3、Nginx 1.24.0/1.25.3、RabbitMQ 3.11.27/3.12.10 含 Erlang OTP 26.2.5.13、Mosquitto 2.0.21），共 10 个 `windows10-amd64` 包。**Docker（与 MariaDB、Consul、Traefik 同理）不纳入 Windows 离线安装**，原因如下：
   - 官方 Windows 静态引擎（`dockerd.exe`）仅支持原生 Windows 容器，无法运行任何 Linux 容器镜像，且强制要求开启 Windows `Containers`（Windows 10 另需 `Hyper-V`，Home 版不支持）可选功能并重启主机，纯离线环境常缺少 SxS 系统源且重启会中断 SSH 安装与复查闭环；
   - Docker Desktop for Windows 受商业付费订阅许可限制，依赖 WSL2 内核包与交互式桌面登录会话，无法在无网远程 SSH 场景下作为独立系统服务稳定运行。
2. **Docker CE `26.1.4` 全 Linux 离线依赖闭环（新增 6 目录）**：统一选用同时获 Ubuntu 22.04/24.04 与 CentOS 7 官方仓库支持的稳定版本 `26.1.4`（亦为 CentOS 7 EOL 前官方最终 EL7 版本，兼容 3.10 内核），内置 `containerd.io 1.6.33`、`docker-buildx-plugin 0.14.1`、`docker-compose-plugin 2.27.1`：
   - **Ubuntu 22.04 / 24.04（`amd64` / `arm64`，各 21 文件含 `Packages`）**：5 个官方 Docker `.deb` + 15 个来自 Ubuntu GA Pocket（`jammy`/`noble main universe`，不引入 `-updates` 以避免触发基础库版本漂移）的最小系统传递依赖（`iptables` 9 包闭环 + `ca-certificates`、`openssl`、`xz-utils`、`pigz`、`kmod`、`libkmod2`），全 4 目录均提供完整 `Packages` 索引供隔离 `file://` 本地 APT 离线安装；
   - **CentOS 7（`amd64` / `arm64`，各 28 个 `.rpm`）**：6 个官方 Docker `.rpm`（含 EL7 硬依赖 `docker-ce-rootless-extras`）+ 22 个来自 CentOS 7.9.2009 Vault / AltArch Vault（`os`/`updates`/`extras`）的完整传递依赖（含 `container-selinux`、`selinux-policy`、`selinux-policy-targeted`、`policycoreutils-python`、`fuse-overlayfs`、`fuse3-libs`、`slirp4netns`、`iptables` 闭环、`libcgroup`、`libseccomp`、`pigz` 等），两架构 1:1 对齐且 0 缺失。
3. **Ubuntu ARM64 离线索引**：所有 Ubuntu 22.04/24.04 ARM64 系统包（Nginx、RabbitMQ、Redis、MariaDB、Mosquitto、Docker）均包含完整 `.deb` 依赖闭包与同步更新后的 `Packages` 索引文件，符合 `assets/apt.go` 校验规则。
4. **上游已下架/归档版本说明（非精确主包版本的目录）**：
   - `mysql-8.0.35-ubuntu22.04-amd64`、`mysql-8.0.35-ubuntu24.04-amd64`：MySQL 官方 APT 池已移除 8.0.35 `.deb`，当前目录内封装的是相邻旧版目录中的 `mysql-server 8.0.45` 及完整 `deps/` 依赖闭包。
   - `redis-6.2.13-centos7-amd64`：官方/EPEL CentOS 7 源已归档，当前目录内封装的是相邻旧版目录中的 `redis-6.2.14` RPM。
   - `nginx-1.25.3-ubuntu24.04-*`：Nginx 官方 mainline 源无 1.25.3 的 Noble (24.04) 构建，因此 Ubuntu 24.04 仅提供 `1.24.0`。
   - `redis-7.2.3-centos7-amd64`、`redis-*-ubuntu24.04-*`：无现成 CentOS 7 7.2.3 RPM 与 Ubuntu 24.04 官方 Redis 6.2/7.2 离线依赖闭包（需在目标发行版容器/主机中构建）。
   - `mysql-*-ubuntu*-arm64`、`mysql-5.7.44-ubuntu*`：MySQL 官方未提供 Ubuntu ARM64 8.0.35 / Ubuntu 22.04+ 5.7.44 离线包。
   - `rabbitmq-*-centos7-amd64`：CentOS 7 系统包源已 EOL，缺少 Erlang 25/26 + RabbitMQ 3.11/3.12 的 CentOS 7 离线 RPM 依赖闭包。
   - **CentOS 7 ARM64 系统包**：`backend/internal/assets/manifest.go` 与 `scripts/import-legacy-resources.mjs` 对旧版六类系统包（MySQL/MariaDB/Redis/Nginx/RabbitMQ/Mosquitto）保持 CentOS 7 ARM64 禁止规则；归档型应用（JDK 8/11/17、Consul、Traefik、Elasticsearch）以及已验证完整 28 RPM 依赖闭环的 **Docker CE `26.1.4`** 均已提供 CentOS 7 ARM64 离线包。
5. **如何使用与发布独立下载链接**：
   - **有网在线下载与更新**：在 RelayDock 桌面端「离线资源」页点击「获取在线资源目录」，可按应用、系统、架构或当前选中主机平台筛选并一键下载/更新到本地缓存（默认读取 GitHub Release `resources-v1` 索引，也可在「设置 → 离线资源索引地址」切换为自建静态 HTTP/OSS 源）；断网后直接用于离线安装。
   - **独立直链与纯内网搬运**：可在「离线资源」页复制单包下载直链（或打开 `resources-v1` Release 的 `DOWNLOADS.md`）在有网机下载 `.zip`，拷入纯内网工作站后直接点击「导入资源压缩包」验签入库；亦保留原有「选择资源目录」导入 `offline-resources/<目标包目录>` 的方式。
   - **本机打包与发布**：在持有实体离线包的开发机执行 `npm run resources:pack` 生成全部 `.zip`、`resources-index.json`、`SHA256SUMS.txt` 与 `DOWNLOADS.md`，执行 `npm run resources:publish` 增量上传到 `resources-v1`（强制 `--latest=false`，不触发客户端发布与 Gitee 同步）。
