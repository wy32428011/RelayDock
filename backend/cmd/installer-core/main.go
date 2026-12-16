package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"runtime"
	"strings"

	"remoteinstaller.local/core/internal/assets"
	"remoteinstaller.local/core/internal/dbms"
	"remoteinstaller.local/core/internal/imagebuild"
	"remoteinstaller.local/core/internal/operations"
	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

var version = state.DefaultVersion

func run() error {
	data := flag.String("data", "", "用户数据目录（由桌面壳指定）")
	resources := flag.String("resources", "", "只读的内置脚本目录")
	showVersion := flag.Bool("version", false, "打印版本")
	flag.Parse()
	if *showVersion {
		fmt.Fprintln(os.Stdout, version)
		return nil
	}
	if *data == "" || *resources == "" {
		return fmt.Errorf("请由桌面应用启动 Go 核心：缺少数据目录或脚本目录")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	st, err := state.Open(*data)
	if err != nil {
		return fmt.Errorf("无法打开新版数据库，请检查目录权限和磁盘空间")
	}
	defer st.Close()
	st.Version = version
	as, err := assets.New(*resources, *data)
	if err != nil {
		return fmt.Errorf("无法读取随客户端发布的应用目录")
	}
	defer as.Close()
	as.SetCacheQuotaProvider(func(ctx context.Context) (int, error) {
		cfg, err := st.Settings(ctx)
		return cfg.CacheLimitMiB, err
	})
	as.SetNetworkConfigProvider(func(ctx context.Context) (assets.NetworkConfig, error) {
		cfg, err := st.ResourceNetworkConfig(ctx)
		if err != nil {
			return assets.NetworkConfig{}, err
		}
		return assets.NetworkConfig{
			ResourceIndexURL: cfg.ResourceIndexURL,
			RepositoryURL:    cfg.RepositoryURL,
			ProxyURL:         cfg.ProxyURL,
			RepositoryToken:  cfg.RepositoryToken,
			TokenError:       cfg.TokenError,
		}, nil
	})
	srv := rpc.New(os.Stdout)
	as.SetEmitter(srv.Emit)
	rem := remote.New(st, srv.Emit)
	defer rem.Close()
	ops, err := operations.New(st, as, rem, srv.Emit)
	if err != nil {
		return fmt.Errorf("无法初始化任务队列")
	}
	defer ops.Close()
	as.SetInUseChecker(ops.UsesResource)
	img, err := imagebuild.New(st, rem, st.Dir, srv.Emit)
	if err != nil {
		return fmt.Errorf("无法初始化镜像打包服务")
	}
	defer img.Close()
	dbSvc, err := dbms.New(st, rem, st.Dir, srv.Emit)
	if err != nil {
		return fmt.Errorf("无法初始化数据库工作台服务")
	}
	defer dbSvc.Close()
	go func() { <-ctx.Done(); _ = os.Stdin.Close() }()
	return srv.Serve(ctx, os.Stdin, func(ctx context.Context, method string, raw json.RawMessage) (any, error) {
		if !dbms.IsAllowedWhileLocked(method) && st.IsAppLocked() {
			return nil, dbms.ErrAppLocked()
		}
		switch {
		case method == "hello":
			return map[string]any{
				"selected": rpc.Version,
				"version":  version,
				"platform": runtime.GOOS,
				"arch":     runtime.GOARCH,
				"capabilities": []string{
					"host.probe", "operation.detect", "operation.install", "operation.uninstall",
					"resources", "resources.remote", "terminal", "files", "migration", "image.build", "image.deploy",
					"db.connections", "db.sessions", "db.meta", "db.query", "db.data", "db.redis", "db.redis.pubsub",
					"db.mongo", "db.import", "db.export", "db.profiles", "db.backups", "db.sqlite.remoteSync",
					"db.jobs", "db.jobs.remoteDump", "db.jobs.transfer", "db.jobs.schemaSync", "db.jobs.dataSync", "db.jobs.dataGen",
					"db.diff", "db.datagen", "db.monitor", "db.admin", "db.search",
					"db.model", "db.bi", "db.automation",
					"db.workspace", "db.workspace.sync", "db.workspace.ncx", "db.es", "db.driver.catalog",
					"db.query.lint", "db.query.profile", "db.console", "db.monitor.slowQueries", "db.connection.presets",
					"db.routine.execute", "db.meta.partitions", "db.meta.tableOptions", "db.meta.oracleEnterprise",
					"db.mongo.advanced", "db.mongo.backup", "db.mongo.diff",
					"db.redis.advancedTypes", "db.redis.memoryAnalyze", "db.redis.snapshot", "db.redis.keySync",
					"db.httpTunnel", "db.proxy",
					"db.import.bulkFastPath", "db.import.fixedWidth", "db.import.multiSheet", "db.import.errorFile",
					"db.io.nosql", "db.diff.bidirectional", "db.diff.dataRows", "db.transfer.fullObjects",
					"db.backup.prune", "db.doc.generate",
					"db.model.validate", "db.model.convert", "db.model.layers",
					"db.bi.pushdown", "db.bi.calculatedFields", "db.bi.multiPage",
					"db.monitor.setVariable", "db.monitor.alertRules",
					"db.admin.cloneUser", "db.admin.deepGrants",
					"db.workspace.exportNcx", "db.workspace.ncxBlowfish",
					"security.lock",
					"db.engine.sqlite", "db.engine.mysql", "db.engine.mariadb", "db.engine.postgresql",
					"db.engine.redis", "db.engine.mssql", "db.engine.oracle", "db.engine.mongodb",
					"db.engine.tidb", "db.engine.oceanbase_mysql", "db.engine.oceanbase_oracle",
					"db.engine.kingbase", "db.engine.opengauss", "db.engine.clickhouse",
					"db.engine.dm", "db.engine.elasticsearch",
				},
			}, nil
		case strings.HasPrefix(method, "security.lock."):
			return dbSvc.HandleSecurityLock(ctx, method, raw)
		case method == "catalog.list" || strings.HasPrefix(method, "resource."):
			return as.Handle(ctx, method, raw)
		case strings.HasPrefix(method, "operation."):
			return ops.Handle(ctx, method, raw)
		case strings.HasPrefix(method, "image."):
			return img.Handle(ctx, method, raw)
		case strings.HasPrefix(method, "db."):
			return dbSvc.Handle(ctx, method, raw)
		case method == "host.probe" || method == "host.save" || method == "custom.run" || strings.HasPrefix(method, "terminal.") || strings.HasPrefix(method, "files."):
			return rem.Handle(ctx, method, raw)
		case method == "host.list" || method == "host.delete" || strings.HasPrefix(method, "custom.") || strings.HasPrefix(method, "settings.") || strings.HasPrefix(method, "migration."):
			return st.Handle(ctx, method, raw)
		default:
			return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的本地操作")
		}
	})
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
