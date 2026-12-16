package dbms

import (
	"remoteinstaller.local/core/internal/dbms/driver"
)

// CloudPreset mirrors DbCloudPreset in packages/protocol/index.ts.
type CloudPreset struct {
	ID              string                `json:"id"`
	Provider        string                `json:"provider"`
	Label           string                `json:"label"`
	Engine          string                `json:"engine"`
	DefaultPort     int                   `json:"defaultPort"`
	TLSMode         string                `json:"tlsMode"`
	DefaultUsername string                `json:"defaultUsername,omitempty"`
	Description     string                `json:"description"`
	Options         *driver.EngineOptions `json:"options,omitempty"`
}

// ConnectionPresetsResult mirrors DbConnectionPresetsResult in packages/protocol/index.ts.
type ConnectionPresetsResult struct {
	Presets []CloudPreset `json:"presets"`
}

// BuiltinCloudPresets returns 12 curated cloud database connection templates.
func BuiltinCloudPresets() []CloudPreset {
	return []CloudPreset{
		{
			ID:              "aws-rds-mysql",
			Provider:        "AWS",
			Label:           "Amazon RDS for MySQL",
			Engine:          "mysql",
			DefaultPort:     3306,
			TLSMode:         "verify-ca",
			DefaultUsername: "admin",
			Description:     "AWS 托管 MySQL 实例，默认启用 TLS CA 校验与 utf8mb4",
			Options: &driver.EngineOptions{
				MySQL:            &driver.MySQLOptions{Charset: "utf8mb4", ConnectTimeoutSeconds: 15},
				KeepAliveSeconds: 60,
			},
		},
		{
			ID:              "aws-rds-postgresql",
			Provider:        "AWS",
			Label:           "Amazon RDS for PostgreSQL",
			Engine:          "postgresql",
			DefaultPort:     5432,
			TLSMode:         "verify-ca",
			DefaultUsername: "postgres",
			Description:     "AWS 托管 PostgreSQL 实例，默认启用 TLS CA 校验与 public Schema",
			Options: &driver.EngineOptions{
				PostgreSQL:       &driver.PostgresOptions{Schema: "public", ApplicationName: "RelayDock", ConnectTimeoutSeconds: 15},
				KeepAliveSeconds: 60,
			},
		},
		{
			ID:              "aws-aurora-mysql",
			Provider:        "AWS",
			Label:           "Amazon Aurora (MySQL)",
			Engine:          "mysql",
			DefaultPort:     3306,
			TLSMode:         "verify-ca",
			DefaultUsername: "admin",
			Description:     "Amazon Aurora 云原生 MySQL 兼容集群，推荐开启 TLS CA 证书校验",
			Options: &driver.EngineOptions{
				MySQL:            &driver.MySQLOptions{Charset: "utf8mb4", ConnectTimeoutSeconds: 15},
				KeepAliveSeconds: 60,
			},
		},
		{
			ID:              "aws-aurora-postgresql",
			Provider:        "AWS",
			Label:           "Amazon Aurora (PostgreSQL)",
			Engine:          "postgresql",
			DefaultPort:     5432,
			TLSMode:         "verify-ca",
			DefaultUsername: "postgres",
			Description:     "Amazon Aurora 云原生 PostgreSQL 兼容集群，默认开启 TLS 加密传输",
			Options: &driver.EngineOptions{
				PostgreSQL:       &driver.PostgresOptions{Schema: "public", ApplicationName: "RelayDock", ConnectTimeoutSeconds: 15},
				KeepAliveSeconds: 60,
			},
		},
		{
			ID:              "aliyun-rds-mysql",
			Provider:        "Alibaba Cloud",
			Label:           "阿里云 RDS MySQL",
			Engine:          "mysql",
			DefaultPort:     3306,
			TLSMode:         "required",
			DefaultUsername: "root",
			Description:     "阿里云关系型数据库 RDS MySQL 版预设，默认 utf8mb4 与 Asia/Shanghai 时区",
			Options: &driver.EngineOptions{
				MySQL:            &driver.MySQLOptions{Charset: "utf8mb4", Timezone: "Asia/Shanghai", ConnectTimeoutSeconds: 15},
				KeepAliveSeconds: 60,
			},
		},
		{
			ID:              "aliyun-polardb-mysql",
			Provider:        "Alibaba Cloud",
			Label:           "阿里云 PolarDB (MySQL)",
			Engine:          "mysql",
			DefaultPort:     3306,
			TLSMode:         "required",
			DefaultUsername: "root",
			Description:     "阿里云云原生关系型数据库 PolarDB MySQL 兼容版预设",
			Options: &driver.EngineOptions{
				MySQL:            &driver.MySQLOptions{Charset: "utf8mb4", Timezone: "Asia/Shanghai", ConnectTimeoutSeconds: 15},
				KeepAliveSeconds: 60,
			},
		},
		{
			ID:              "tencent-tdsql-mysql",
			Provider:        "Tencent Cloud",
			Label:           "腾讯云 TDSQL (MySQL)",
			Engine:          "mysql",
			DefaultPort:     3306,
			TLSMode:         "required",
			DefaultUsername: "root",
			Description:     "腾讯云企业级分布式数据库 TDSQL MySQL 版预设，默认启用加密传输与保活",
			Options: &driver.EngineOptions{
				MySQL:            &driver.MySQLOptions{Charset: "utf8mb4", Timezone: "Asia/Shanghai", ConnectTimeoutSeconds: 15},
				KeepAliveSeconds: 60,
			},
		},
		{
			ID:              "huawei-gaussdb",
			Provider:        "Huawei Cloud",
			Label:           "华为云 GaussDB",
			Engine:          "opengauss",
			DefaultPort:     8000,
			TLSMode:         "required",
			DefaultUsername: "root",
			Description:     "华为云 GaussDB 分布式数据库（openGauss 协议兼容），默认 8000 端口与 TLS",
			Options: &driver.EngineOptions{
				OpenGauss:        &driver.OpenGaussOptions{Schema: "public", CompatibleMode: "pg", ApplicationName: "RelayDock", ConnectTimeoutSeconds: 15},
				KeepAliveSeconds: 60,
			},
		},
		{
			ID:              "azure-sql",
			Provider:        "Microsoft Azure",
			Label:           "Azure SQL Database",
			Engine:          "mssql",
			DefaultPort:     1433,
			TLSMode:         "verify-full",
			DefaultUsername: "sqladmin",
			Description:     "Microsoft Azure SQL 托管数据库，强制启用 TLS 加密与服务端证书校验",
			Options: &driver.EngineOptions{
				MSSQL: &driver.MSSQLOptions{
					Auth:                   "sql",
					Encrypt:                "true",
					TrustServerCertificate: boolPtr(false),
					Schema:                 "dbo",
					ConnectTimeoutSeconds:  20,
				},
				KeepAliveSeconds: 60,
			},
		},
		{
			ID:              "mongodb-atlas",
			Provider:        "MongoDB",
			Label:           "MongoDB Atlas",
			Engine:          "mongodb",
			DefaultPort:     27017,
			TLSMode:         "required",
			DefaultUsername: "atlasUser",
			Description:     "MongoDB Atlas 托管集群，默认开启 SRV 发现、retryWrites 与 TLS",
			Options: &driver.EngineOptions{
				MongoDB: &driver.MongoOptions{
					SRV:                   true,
					RetryWrites:           boolPtr(true),
					AuthSource:            "admin",
					ConnectTimeoutSeconds: 20,
				},
			},
		},
		{
			ID:              "tidb-cloud",
			Provider:        "PingCAP",
			Label:           "TiDB Cloud",
			Engine:          "tidb",
			DefaultPort:     4000,
			TLSMode:         "verify-full",
			DefaultUsername: "root",
			Description:     "PingCAP TiDB Cloud Serverless / Dedicated 集群，默认 4000 端口并开启 TLS verify-full",
			Options: &driver.EngineOptions{
				TiDB:             &driver.TiDBOptions{Charset: "utf8mb4", ConnectTimeoutSeconds: 15},
				KeepAliveSeconds: 60,
			},
		},
		{
			ID:              "clickhouse-cloud",
			Provider:        "ClickHouse",
			Label:           "ClickHouse Cloud",
			Engine:          "clickhouse",
			DefaultPort:     8443,
			TLSMode:         "verify-full",
			DefaultUsername: "default",
			Description:     "ClickHouse Cloud 托管分析集群，默认 HTTPS 8443 端口并开启传输压缩",
			Options: &driver.EngineOptions{
				ClickHouse: &driver.ClickHouseOptions{
					HTTPScheme:            "https",
					Compress:              true,
					MaxExecutionTimeSec:   60,
					ConnectTimeoutSeconds: 15,
				},
			},
		},
	}
}
