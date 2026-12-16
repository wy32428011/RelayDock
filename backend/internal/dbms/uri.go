package dbms

import (
	"net/url"
	"strconv"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

// ParseConnectionURI parses a database URI into non-sensitive structured fields,
// stripping any embedded password and reporting hasPassword=true so secrets are never logged or echoed.
func ParseConnectionURI(rawURI, engineHint string) (ParsedURI, error) {
	rawURI = strings.TrimSpace(rawURI)
	if rawURI == "" || len(rawURI) > 8192 {
		return ParsedURI{}, rpc.Error("DB_URI_INVALID", "数据库连接 URI 不能为空或超过长度限制")
	}

	// Support MySQL Go DSN shorthand (user:pass@tcp(host:3306)/dbname) if engineHint is mysql/mariadb
	if !strings.Contains(rawURI, "://") {
		if strings.Contains(rawURI, "@tcp(") {
			return parseMySQLGoDSN(rawURI, engineHint)
		}
		if engineHint != "" {
			rawURI = strings.ToLower(strings.TrimSpace(engineHint)) + "://" + rawURI
		} else {
			return ParsedURI{}, rpc.Error("DB_URI_INVALID", "数据库连接 URI 缺少协议头（例如 mysql://、postgresql://、redis://）")
		}
	}

	u, err := url.Parse(rawURI)
	if err != nil || u == nil {
		return ParsedURI{}, rpc.Error("DB_URI_INVALID", "数据库连接 URI 语法无效，请检查格式")
	}

	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	var engine string
	var tlsFromScheme string
	var warnings []string

	switch scheme {
	case "mysql":
		engine = "mysql"
	case "mariadb":
		engine = "mariadb"
	case "postgres", "postgresql":
		engine = "postgresql"
	case "redis":
		engine = "redis"
	case "rediss":
		engine = "redis"
		tlsFromScheme = "required"
	case "sqlite", "sqlite3":
		engine = "sqlite"
		warnings = append(warnings, "SQLite 本地文件路径必须通过系统文件对话框重新授权选择，出于安全隔离不会自动采用 URI 中的本地路径")
	case "sqlserver", "mssql":
		engine = "mssql"
	case "oracle":
		engine = "oracle"
	case "mongodb", "mongodb+srv":
		engine = "mongodb"
	case "tidb":
		engine = "tidb"
	case "oceanbase", "oceanbase_mysql", "oceanbase-mysql":
		engine = "oceanbase_mysql"
	case "oceanbase_oracle", "oceanbase-oracle":
		engine = "oceanbase_oracle"
	case "kingbase", "kingbase8":
		engine = "kingbase"
	case "opengauss":
		engine = "opengauss"
	case "clickhouse":
		engine = "clickhouse"
		tlsFromScheme = "disabled"
	case "clickhouses":
		engine = "clickhouse"
		tlsFromScheme = "required"
	case "dm", "dm8", "dameng":
		engine = "dm"
	case "elasticsearch", "es":
		engine = "elasticsearch"
		tlsFromScheme = "disabled"
	case "http", "https":
		if engineHint != "" {
			engine = strings.ToLower(strings.TrimSpace(engineHint))
			if scheme == "https" {
				tlsFromScheme = "required"
			} else {
				tlsFromScheme = "disabled"
			}
		} else {
			return ParsedURI{}, rpc.Error("DB_URI_INVALID", "无法识别的数据库连接协议头："+scheme)
		}
	default:
		if engineHint != "" {
			engine = strings.ToLower(strings.TrimSpace(engineHint))
		} else {
			return ParsedURI{}, rpc.Error("DB_URI_INVALID", "无法识别的数据库连接协议头："+scheme)
		}
	}

	res := ParsedURI{
		Engine:   engine,
		TlsMode:  tlsFromScheme,
		Warnings: warnings,
	}

	if u.User != nil {
		res.Username = u.User.Username()
		if pw, ok := u.User.Password(); ok && pw != "" {
			res.HasPassword = true
			res.Warnings = append(res.Warnings, "已自动剥离 URI 中的明文密码，请在表单密码栏重新录入（不会写入日志）")
		}
	}

	if engine != "sqlite" {
		res.Host = u.Hostname()
		if pStr := u.Port(); pStr != "" {
			p, pErr := strconv.Atoi(pStr)
			if pErr != nil || p < 1 || p > 65535 {
				return ParsedURI{}, rpc.Error("DB_URI_INVALID", "URI 中的端口号无效（应为 1–65535）")
			}
			res.Port = p
		} else {
			res.Port = driver.DefaultPort(engine)
		}
		if res.Host == "" {
			return ParsedURI{}, rpc.Error("DB_URI_INVALID", "数据库连接 URI 缺少主机地址")
		}
		dbPath := strings.TrimPrefix(u.Path, "/")
		if dbPath != "" {
			res.DatabaseName = dbPath
		}
	}

	q := u.Query()
	switch engine {
	case "postgresql":
		if ssl := strings.ToLower(q.Get("sslmode")); ssl != "" {
			switch ssl {
			case "disable":
				res.TlsMode = "disabled"
			case "allow", "prefer":
				res.TlsMode = "preferred"
			case "require":
				res.TlsMode = "required"
			case "verify-ca":
				res.TlsMode = "verify-ca"
			case "verify-full":
				res.TlsMode = "verify-full"
			}
		}
		pgOpts := &driver.PostgresOptions{}
		hasOpts := false
		if sp := q.Get("search_path"); sp != "" {
			pgOpts.SearchPath = sp
			hasOpts = true
		}
		if app := q.Get("application_name"); app != "" {
			pgOpts.ApplicationName = app
			hasOpts = true
		}
		if hasOpts {
			res.Options = &driver.EngineOptions{PostgreSQL: pgOpts}
		}

	case "mysql", "mariadb":
		if tlsParam := strings.ToLower(q.Get("tls")); tlsParam != "" {
			switch tlsParam {
			case "false", "0", "disabled":
				res.TlsMode = "disabled"
			case "preferred":
				res.TlsMode = "preferred"
			case "skip-verify", "true", "required":
				res.TlsMode = "required"
			case "verify-ca":
				res.TlsMode = "verify-ca"
			case "verify-full":
				res.TlsMode = "verify-full"
			}
		}
		if sslMode := strings.ToLower(q.Get("ssl-mode")); sslMode != "" {
			switch sslMode {
			case "disabled":
				res.TlsMode = "disabled"
			case "preferred":
				res.TlsMode = "preferred"
			case "required":
				res.TlsMode = "required"
			case "verify_ca", "verify-ca":
				res.TlsMode = "verify-ca"
			case "verify_identity", "verify-full":
				res.TlsMode = "verify-full"
			}
		}
		if cs := q.Get("charset"); cs != "" {
			mOpts := &driver.MySQLOptions{Charset: cs}
			if engine == "mariadb" {
				res.Options = &driver.EngineOptions{MariaDB: mOpts}
			} else {
				res.Options = &driver.EngineOptions{MySQL: mOpts}
			}
		}

	case "redis":
		if res.DatabaseName != "" {
			if n, err := strconv.Atoi(strings.TrimPrefix(strings.ToLower(res.DatabaseName), "db")); err == nil && n >= 0 {
				res.Options = &driver.EngineOptions{Redis: &driver.RedisOptions{DB: n}}
			}
		} else if dbQ := q.Get("db"); dbQ != "" {
			if n, err := strconv.Atoi(dbQ); err == nil && n >= 0 {
				res.DatabaseName = "db" + strconv.Itoa(n)
				res.Options = &driver.EngineOptions{Redis: &driver.RedisOptions{DB: n}}
			}
		}

	case "mssql":
		mOpts := &driver.MSSQLOptions{}
		hasOpts := false
		if enc := strings.ToLower(q.Get("encrypt")); enc != "" {
			mOpts.Encrypt = enc
			hasOpts = true
			if enc == "disable" {
				res.TlsMode = "disabled"
			} else if enc == "true" || enc == "strict" {
				res.TlsMode = "required"
			}
		}
		if tsc := strings.ToLower(q.Get("trustservercertificate")); tsc == "true" || tsc == "false" {
			v := tsc == "true"
			mOpts.TrustServerCertificate = &v
			hasOpts = true
		}
		if dbQ := q.Get("database"); dbQ != "" && res.DatabaseName == "" {
			res.DatabaseName = dbQ
		}
		if ai := q.Get("applicationintent"); ai != "" {
			mOpts.ApplicationIntent = ai
			hasOpts = true
		}
		if hasOpts {
			res.Options = &driver.EngineOptions{MSSQL: mOpts}
		}

	case "oracle":
		oOpts := &driver.OracleOptions{}
		hasOpts := false
		if res.DatabaseName != "" {
			oOpts.ServiceName = res.DatabaseName
			hasOpts = true
		}
		if sid := q.Get("SID"); sid != "" {
			oOpts.SID = sid
			hasOpts = true
		} else if sid := q.Get("sid"); sid != "" {
			oOpts.SID = sid
			hasOpts = true
		}
		if role := strings.ToLower(q.Get("role")); role == "sysdba" || role == "sysoper" || role == "normal" {
			oOpts.Role = role
			hasOpts = true
		}
		if hasOpts {
			res.Options = &driver.EngineOptions{Oracle: oOpts}
		}

	case "mongodb":
		mo := &driver.MongoOptions{}
		hasOpts := false
		if scheme == "mongodb+srv" {
			mo.SRV = true
			hasOpts = true
			if res.TlsMode == "" {
				res.TlsMode = "required"
			}
		}
		if rs := q.Get("replicaSet"); rs != "" {
			mo.ReplicaSet = rs
			hasOpts = true
		}
		if as := q.Get("authSource"); as != "" {
			mo.AuthSource = as
			hasOpts = true
		}
		if am := q.Get("authMechanism"); am != "" {
			mo.AuthMechanism = am
			hasOpts = true
		}
		if rp := q.Get("readPreference"); rp != "" {
			mo.ReadPreference = rp
			hasOpts = true
		}
		if dc := strings.ToLower(q.Get("directConnection")); dc == "true" || dc == "false" {
			v := dc == "true"
			mo.DirectConnection = &v
			hasOpts = true
		}
		if tlsQ := strings.ToLower(q.Get("tls")); tlsQ == "true" {
			res.TlsMode = "required"
		} else if tlsQ == "false" {
			res.TlsMode = "disabled"
		}
		if hasOpts {
			res.Options = &driver.EngineOptions{MongoDB: mo}
		}
	}

	if res.TlsMode == "" && engine != "sqlite" {
		res.TlsMode = "preferred"
	}
	return res, nil
}

func parseMySQLGoDSN(dsn, engineHint string) (ParsedURI, error) {
	eng := "mysql"
	if strings.EqualFold(engineHint, "mariadb") {
		eng = "mariadb"
	}
	userPart, rest, ok := strings.Cut(dsn, "@tcp(")
	if !ok {
		return ParsedURI{}, rpc.Error("DB_URI_INVALID", "MySQL DSN 格式无效")
	}
	addrPart, after, ok := strings.Cut(rest, ")")
	if !ok {
		return ParsedURI{}, rpc.Error("DB_URI_INVALID", "MySQL DSN 缺少 tcp(host:port) 闭合括号")
	}
	res := ParsedURI{Engine: eng, TlsMode: "preferred"}
	if u, p, hasColon := strings.Cut(userPart, ":"); hasColon {
		res.Username = u
		if p != "" {
			res.HasPassword = true
			res.Warnings = append(res.Warnings, "已自动剥离 DSN 中的明文密码，请在表单密码栏重新录入")
		}
	} else {
		res.Username = userPart
	}
	host, portStr, hasPort := strings.Cut(addrPart, ":")
	res.Host = host
	if hasPort {
		p, err := strconv.Atoi(portStr)
		if err != nil || p < 1 || p > 65535 {
			return ParsedURI{}, rpc.Error("DB_URI_INVALID", "DSN 中的端口号无效")
		}
		res.Port = p
	} else {
		res.Port = 3306
	}
	dbPart, _, _ := strings.Cut(strings.TrimPrefix(after, "/"), "?")
	res.DatabaseName = dbPart
	return res, nil
}
