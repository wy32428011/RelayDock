package operations

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/assets"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type dockerTestAssets struct {
	scriptsDir string
	bundle     assets.Bundle
}

func (a dockerTestAssets) App(id string) (assets.App, bool) {
	if id != "docker" {
		return assets.App{}, false
	}
	return assets.App{
		ID:        "docker",
		Label:     "Docker",
		Category:  "容器",
		Family:    "Docker",
		Platforms: []string{"ubuntu", "centos"},
		Versions:  []string{"26.1.4"},
		Params: []assets.Param{
			{Key: "data_dir", Label: "数据目录", Type: "text", Default: "/var/lib/docker"},
			{Key: "bip", Label: "默认网桥网段", Type: "text"},
			{Key: "registry_mirrors", Label: "镜像加速地址", Type: "text"},
			{Key: "insecure_registries", Label: "私有仓库白名单", Type: "text"},
			{Key: "log_max_size", Label: "单日志文件上限", Type: "text", Default: "100m"},
			{Key: "log_max_file", Label: "日志保留份数", Type: "number", Default: "3"},
		},
	}, true
}

func (a dockerTestAssets) Script(osName, appID, _, kind string) (string, string, error) {
	if appID != "docker" {
		return "", "", rpc.Error("APP_NOT_FOUND", "not found")
	}
	switch kind {
	case "detect":
		return a.scriptsDir, "check_status_linux.sh", nil
	case "install":
		if strings.EqualFold(osName, "centos") {
			return a.scriptsDir, "install_centos.sh", nil
		}
		return a.scriptsDir, "install_ubuntu.sh", nil
	case "uninstall":
		return a.scriptsDir, "uninstall_linux.sh", nil
	default:
		return "", "", rpc.Error("BAD_PARAMS", "bad kind")
	}
}

func (a dockerTestAssets) Resolve(_ context.Context, _, _, _, _, _, _ string) (assets.Bundle, error) {
	return a.bundle, nil
}

func makeDockerScriptsFixture(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	writeText(t, dir, "install_common.sh", "#!/bin/bash\n# common fixture\n")
	writeText(t, dir, "install_ubuntu.sh", "#!/bin/bash\n# ubuntu install fixture\n")
	writeText(t, dir, "install_centos.sh", "#!/bin/bash\n# centos install fixture\n")
	writeText(t, dir, "uninstall_linux.sh", "#!/bin/bash\n# uninstall fixture\n")
	writeText(t, dir, "check_status_linux.sh", "#!/bin/bash\nprintf 'INSTALLED:true\\nRUNNING:true\\nVERSION:26.1.4\\n'\n")
	return dir
}

func makeDockerBundleFixture(t *testing.T, osName, osVersion, arch string, rawFiles map[string]string) assets.Bundle {
	t.Helper()
	dir := t.TempDir()
	files := make([]payloadFile, 0, len(rawFiles))
	for rel, body := range rawFiles {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256([]byte(body))
		files = append(files, payloadFile{
			Path:   rel,
			Size:   int64(len(body)),
			SHA256: hex.EncodeToString(sum[:]),
		})
	}
	manifestBytes, err := json.Marshal(map[string]any{"files": files})
	if err != nil {
		t.Fatal(err)
	}
	writeText(t, dir, "manifest.json", string(manifestBytes))
	digest := sha256.Sum256(manifestBytes)
	return assets.Bundle{
		ID:        hex.EncodeToString(digest[:]),
		Digest:    hex.EncodeToString(digest[:]),
		Dir:       dir,
		AppID:     "docker",
		Version:   "26.1.4",
		OS:        osName,
		OSVersion: osVersion,
		Arch:      arch,
		Trust:     "reviewed",
		FileCount: len(files),
	}
}

func TestDockerParameterValidation(t *testing.T) {
	valid := map[string]string{
		"DATA_DIR":            "/data/docker-root",
		"BIP":                 "172.26.0.1/16",
		"REGISTRY_MIRRORS":    "https://mirror.example.com, http://10.0.0.5:5000/v2",
		"INSECURE_REGISTRIES": "192.168.1.10:5000, registry.internal, 10.20.0.0/16",
		"LOG_MAX_SIZE":        "200M",
		"LOG_MAX_FILE":        "5",
	}
	if err := validateDockerParams(valid, "install"); err != nil {
		t.Fatalf("valid docker params rejected: %v", err)
	}
	if valid["REGISTRY_MIRRORS"] != "https://mirror.example.com,http://10.0.0.5:5000/v2" ||
		valid["INSECURE_REGISTRIES"] != "192.168.1.10:5000,registry.internal,10.20.0.0/16" ||
		valid["LOG_MAX_SIZE"] != "200m" || valid["LOG_MAX_FILE"] != "5" {
		t.Fatalf("unexpected normalized params: %+v", valid)
	}

	defaults := map[string]string{}
	if err := validateDockerParams(defaults, "install"); err != nil {
		t.Fatalf("default docker params rejected: %v", err)
	}
	if defaults["DATA_DIR"] != "/var/lib/docker" || defaults["LOG_MAX_SIZE"] != "100m" || defaults["LOG_MAX_FILE"] != "3" {
		t.Fatalf("unexpected defaults: %+v", defaults)
	}

	badCases := []struct {
		name  string
		key   string
		value string
	}{
		{"relative data_dir", "DATA_DIR", "var/lib/docker"},
		{"traversal data_dir", "DATA_DIR", "/var/lib/../docker"},
		{"root data_dir", "DATA_DIR", "/"},
		{"var lib data_dir", "DATA_DIR", "/var/lib"},
		{"opt data_dir", "DATA_DIR", "/opt"},
		{"home data_dir", "DATA_DIR", "/home"},
		{"etc data_dir", "DATA_DIR", "/etc/docker"},
		{"injection data_dir", "DATA_DIR", "/data/docker;rm -rf /"},
		{"invalid bip format", "BIP", "172.26.0.1"},
		{"network addr bip", "BIP", "172.26.0.0/16"},
		{"broadcast addr bip", "BIP", "172.26.255.255/16"},
		{"too small mask bip", "BIP", "172.26.0.1/32"},
		{"ipv6 bip", "BIP", "fd00::1/64"},
		{"mirror bad scheme", "REGISTRY_MIRRORS", "ftp://mirror.local"},
		{"mirror credentials", "REGISTRY_MIRRORS", "https://user:pass@mirror.local"},
		{"mirror injection", "REGISTRY_MIRRORS", "https://mirror.local/$(id)"},
		{"mirror empty item", "REGISTRY_MIRRORS", "https://a.local,,https://b.local"},
		{"mirror query", "REGISTRY_MIRRORS", "https://a.local?x=1"},
		{"insecure with scheme", "INSECURE_REGISTRIES", "http://10.0.0.1:5000"},
		{"insecure bad port", "INSECURE_REGISTRIES", "10.0.0.1:70000"},
		{"insecure injection", "INSECURE_REGISTRIES", "10.0.0.1:5000;id"},
		{"bad log size unit", "LOG_MAX_SIZE", "100t"},
		{"zero log size", "LOG_MAX_SIZE", "0m"},
		{"log size injection", "LOG_MAX_SIZE", "100m$(id)"},
		{"zero log file", "LOG_MAX_FILE", "0"},
		{"too many log files", "LOG_MAX_FILE", "21"},
		{"non-numeric log file", "LOG_MAX_FILE", "three"},
	}
	for _, tc := range badCases {
		t.Run(tc.name, func(t *testing.T) {
			params := map[string]string{tc.key: tc.value}
			if err := validateDockerParams(params, "install"); !hasCode(err, "BAD_PARAMS") {
				t.Fatalf("expected BAD_PARAMS for %s=%q, got %v", tc.key, tc.value, err)
			}
		})
	}
}

func TestDockerValidationMatrixAndRejectsBeforeDial(t *testing.T) {
	ctx := context.Background()
	scriptsDir := makeDockerScriptsFixture(t)

	for _, tc := range []struct {
		osName, osVer, arch string
		files               map[string]string
	}{
		{"ubuntu", "22.04", "amd64", map[string]string{"Packages": "Package: docker-ce\n", "docker-ce_26.1.4-1~ubuntu.22.04~jammy_amd64.deb": "deb"}},
		{"ubuntu", "22.04", "arm64", map[string]string{"Packages": "Package: docker-ce\n", "docker-ce_26.1.4-1~ubuntu.22.04~jammy_arm64.deb": "deb"}},
		{"ubuntu", "24.04", "amd64", map[string]string{"Packages": "Package: docker-ce\n", "docker-ce_26.1.4-1~ubuntu.24.04~noble_amd64.deb": "deb"}},
		{"ubuntu", "24.04", "arm64", map[string]string{"Packages": "Package: docker-ce\n", "docker-ce_26.1.4-1~ubuntu.24.04~noble_arm64.deb": "deb"}},
		{"centos", "7", "amd64", map[string]string{"docker-ce-26.1.4-1.el7.x86_64.rpm": "rpm"}},
		{"centos", "7", "arm64", map[string]string{"docker-ce-26.1.4-1.el7.aarch64.rpm": "rpm"}},
	} {
		t.Run(tc.osName+"-"+tc.osVer+"-"+tc.arch, func(t *testing.T) {
			h := hostsFixture(1)
			host := h.hosts["host-1"]
			host.OS, host.OSVersion, host.Arch = tc.osName, tc.osVer, tc.arch
			h.hosts["host-1"] = host
			bundle := makeDockerBundleFixture(t, tc.osName, tc.osVer, tc.arch, tc.files)
			s, err := newService(sampleDB(t), h, dockerTestAssets{scriptsDir: scriptsDir, bundle: bundle}, func(context.Context, state.Host) (*ssh.Client, error) {
				t.Error("validate must not dial")
				return nil, nil
			}, nil)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(s.Close)

			p, err := s.prepare(ctx, operation{
				HostID: "host-1", AppID: "docker", Version: "26.1.4", Kind: "install",
				RequestKey: "ok-" + tc.osName + tc.arch, SourceMode: "offline", Confirmed: true,
			})
			if err != nil || p.scriptEntry == "" || len(p.scriptFiles) < 4 {
				t.Fatalf("prepare failed: %+v %v", p, err)
			}
			if _, err := s.prepare(ctx, operation{
				HostID: "host-1", AppID: "docker", Kind: "uninstall",
				RequestKey: "un-" + tc.osName + tc.arch, Confirmed: true,
			}); err != nil {
				t.Fatalf("uninstall prepare failed: %v", err)
			}
		})
	}

	// Negative checks before dial.
	h := hostsFixture(1)
	host := h.hosts["host-1"]
	host.OS, host.OSVersion, host.Arch = "ubuntu", "24.04", "arm64"
	h.hosts["host-1"] = host
	amdBundle := makeDockerBundleFixture(t, "ubuntu", "24.04", "amd64", map[string]string{
		"Packages": "Package: docker-ce\n", "docker-ce_26.1.4-1~ubuntu.24.04~noble_amd64.deb": "deb",
	})
	s, err := newService(sampleDB(t), h, dockerTestAssets{scriptsDir: scriptsDir, bundle: amdBundle}, func(context.Context, state.Host) (*ssh.Client, error) {
		t.Error("invalid docker operation attempted to dial")
		return nil, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)

	clear := false
	for _, tc := range []struct {
		name string
		want string
		op   operation
		host func(*state.Host)
	}{
		{
			name: "arm64 host never falls back to amd64 bundle",
			want: "RESOURCE_MISMATCH",
			op:   operation{HostID: "host-1", AppID: "docker", Version: "26.1.4", Kind: "install", RequestKey: "r1", Confirmed: true},
		},
		{
			name: "online mode rejected",
			want: "ONLINE_UNSUPPORTED",
			op:   operation{HostID: "host-1", AppID: "docker", Version: "26.1.4", Kind: "install", RequestKey: "r2", SourceMode: "online", Confirmed: true},
		},
		{
			name: "destructive uninstall rejected",
			want: "UNINSTALL_UNSUPPORTED",
			op:   operation{HostID: "host-1", AppID: "docker", Kind: "uninstall", RequestKey: "r3", KeepData: &clear, Confirmed: true},
		},
		{
			name: "unsupported OS version rejected",
			want: "INSTALL_UNSUPPORTED",
			op:   operation{HostID: "host-1", AppID: "docker", Version: "26.1.4", Kind: "install", RequestKey: "r4", Confirmed: true},
			host: func(x *state.Host) { x.OS = "ubuntu"; x.OSVersion = "20.04" },
		},
		{
			name: "windows rejected",
			want: "INSTALL_UNSUPPORTED",
			op:   operation{HostID: "host-1", AppID: "docker", Version: "26.1.4", Kind: "install", RequestKey: "r5", Confirmed: true},
			host: func(x *state.Host) { x.OS = "windows"; x.OSVersion = "10" },
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			orig := h.hosts["host-1"]
			defer func() { h.hosts["host-1"] = orig }()
			if tc.host != nil {
				mod := orig
				tc.host(&mod)
				h.hosts["host-1"] = mod
			}
			if _, err := s.submit(ctx, []operation{tc.op}, false); !hasCode(err, tc.want) {
				t.Fatalf("expected %s, got %v", tc.want, err)
			}
		})
	}
}

func TestDockerInstallAndUninstallOverLoopback(t *testing.T) {
	scriptsDir := makeDockerScriptsFixture(t)

	for _, tc := range []struct {
		name        string
		osName      string
		osVersion   string
		arch        string
		unameArch   string
		expectEntry string
		files       map[string]string
	}{
		{
			name:        "ubuntu 24.04 arm64",
			osName:      "ubuntu",
			osVersion:   "24.04",
			arch:        "arm64",
			unameArch:   "aarch64",
			expectEntry: "install_ubuntu.sh",
			files: map[string]string{
				"Packages": "Package: docker-ce\n",
				"docker-ce_26.1.4-1~ubuntu.24.04~noble_arm64.deb": "synthetic-docker-deb",
			},
		},
		{
			name:        "centos 7 arm64",
			osName:      "centos",
			osVersion:   "7",
			arch:        "arm64",
			unameArch:   "aarch64",
			expectEntry: "install_centos.sh",
			files: map[string]string{
				"docker-ce-26.1.4-1.el7.aarch64.rpm":               "synthetic-docker-rpm",
				"container-selinux-2.119.2-1.911c772.el7_8.noarch.rpm": "synthetic-selinux-rpm",
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bundle := makeDockerBundleFixture(t, tc.osName, tc.osVersion, tc.arch, tc.files)
			var preflights, installs, verifies, cleans atomic.Int32
			dial := loopback(t, func(_ *ssh.ServerConn, ch ssh.Channel, cmd string, files sftp.Handlers) {
				var code uint32
				switch {
				case strings.Contains(cmd, " -- '"+tc.osName+"' '"+tc.osVersion+"' '"+tc.arch+"' '"+tc.unameArch+"'"):
					preflights.Add(1)
				case strings.HasPrefix(cmd, "mkdir -m 0700 -- '"):
					work := strings.Trim(cmd[len("mkdir -m 0700 -- "):], "'")
					if !stagingPath.MatchString(work) || files.FileCmd.Filecmd(sftp.NewRequest("Mkdir", "/tmp")) != nil ||
						files.FileCmd.Filecmd(sftp.NewRequest("Mkdir", work)) != nil {
						t.Errorf("failed creating staging dir %s", work)
						code = 2
					}
				case strings.Contains(cmd, "/scripts/"+tc.expectEntry):
					installs.Add(1)
					for _, required := range []string{
						"OFFLINE_PACKAGE_DIR='/tmp/remote-installer.",
						"APP_VERSION='26.1.4'",
						"TARGET_OS='" + tc.osName + "'",
						"TARGET_OS_VERSION='" + tc.osVersion + "'",
						"TARGET_ARCH='" + tc.arch + "'",
						"DATA_DIR='/data/docker'",
						"BIP='172.26.0.1/16'",
						"REGISTRY_MIRRORS='https://mirror.local'",
						"INSECURE_REGISTRIES='10.0.0.5:5000'",
						"LOG_MAX_SIZE='50m'",
						"LOG_MAX_FILE='5'",
						"KEEP_DATA='true'",
					} {
						if !strings.Contains(cmd, required) {
							t.Errorf("install command missing %s: %s", required, cmd)
							code = 2
						}
					}
					idx := strings.Index(cmd, "/tmp/remote-installer.")
					end := strings.Index(cmd[idx:], "/pkg'")
					work := cmd[idx : idx+end]
					if !checkFixtureUpload(files, path.Join(work, "scripts", tc.expectEntry), "#!/bin/bash\n# "+tc.osName+" install fixture\n") ||
						!checkFixtureUpload(files, path.Join(work, "scripts", "install_common.sh"), "#!/bin/bash\n# common fixture\n") {
						t.Error("scripts were not uploaded via SFTP")
						code = 2
					}
					for rel, body := range tc.files {
						if !checkFixtureUpload(files, path.Join(work, "pkg", rel), body) {
							t.Errorf("package file %s not uploaded with exact bytes", rel)
							code = 2
						}
					}
					_, _ = io.WriteString(ch, "PROGRESS:安装 Docker 离线包:55\nSTAGE:SUCCESS\n")
				case strings.HasSuffix(cmd, "bash --noprofile --norc -s"):
					verifies.Add(1)
					input, err := io.ReadAll(ch)
					if err != nil || !strings.Contains(string(input), "VERSION:26.1.4") {
						t.Errorf("detect did not run real check_status_linux.sh: %q %v", input, err)
						code = 2
						break
					}
					_, _ = io.WriteString(ch, "INSTALLED:true\nRUNNING:true\nVERSION:26.1.4\n")
				case strings.HasPrefix(cmd, "rm -rf -- '/tmp/remote-installer."):
					cleans.Add(1)
				default:
					t.Errorf("unrecognized SSH command: %s", cmd)
					code = 2
				}
				exitStatus(ch, code)
			})

			h := hostsFixture(1)
			host := h.hosts["host-1"]
			host.OS, host.OSVersion, host.Arch = tc.osName, tc.osVersion, tc.arch
			h.hosts["host-1"] = host
			s, err := newService(sampleDB(t), h, dockerTestAssets{scriptsDir: scriptsDir, bundle: bundle}, dial, nil)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(s.Close)

			r, err := s.submit(context.Background(), []operation{{
				HostID: "host-1", AppID: "docker", Version: "26.1.4", Kind: "install",
				RequestKey: "docker-install-" + tc.osName + "-" + tc.osVersion + "-" + tc.arch, SourceMode: "offline", Confirmed: true,
				Parameters: map[string]string{
					"data_dir":            "/data/docker",
					"bip":                 "172.26.0.1/16",
					"registry_mirrors":    "https://mirror.local",
					"insecure_registries": "10.0.0.5:5000",
					"log_max_size":        "50m",
					"log_max_file":        "5",
				},
			}}, false)
			if err != nil {
				t.Fatal(err)
			}
			task := waitForTask(t, s, r.TaskIDs[0], succeeded)
			if task.Result == nil || !yes(task.Result.Installed) || !yes(task.Result.Running) || task.Result.Version != "26.1.4" {
				t.Fatalf("unexpected task result: %+v", task)
			}
			if preflights.Load() != 1 || installs.Load() != 1 || verifies.Load() != 1 || cleans.Load() != 1 {
				t.Fatalf("incomplete lifecycle counts: preflight=%d install=%d verify=%d clean=%d",
					preflights.Load(), installs.Load(), verifies.Load(), cleans.Load())
			}
		})
	}

	t.Run("preflight failure aborts before upload or write", func(t *testing.T) {
		bundle := makeDockerBundleFixture(t, "ubuntu", "24.04", "amd64", map[string]string{
			"Packages": "Package: docker-ce\n", "docker-ce_26.1.4-1~ubuntu.24.04~noble_amd64.deb": "deb",
		})
		var installs atomic.Int32
		dial := loopback(t, func(_ *ssh.ServerConn, ch ssh.Channel, cmd string, _ sftp.Handlers) {
			if strings.Contains(cmd, " -- 'ubuntu' '24.04' 'amd64' 'x86_64'") {
				_, _ = io.WriteString(ch.Stderr(), "该操作需要以 root 管理员身份连接\n")
				exitStatus(ch, 1)
				return
			}
			installs.Add(1)
			exitStatus(ch, 2)
		})
		h := hostsFixture(1)
		s, err := newService(sampleDB(t), h, dockerTestAssets{scriptsDir: scriptsDir, bundle: bundle}, dial, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(s.Close)

		r, err := s.submit(context.Background(), []operation{{
			HostID: "host-1", AppID: "docker", Version: "26.1.4", Kind: "install",
			RequestKey: "docker-preflight-fail", SourceMode: "offline", Confirmed: true,
		}}, false)
		if err != nil {
			t.Fatal(err)
		}
		waitForTask(t, s, r.TaskIDs[0], failed)
		if installs.Load() != 0 {
			t.Fatalf("install proceeded after preflight failure: %d", installs.Load())
		}
	})

	t.Run("version mismatch in independent verification fails install", func(t *testing.T) {
		bundle := makeDockerBundleFixture(t, "ubuntu", "24.04", "amd64", map[string]string{
			"Packages": "Package: docker-ce\n", "docker-ce_26.1.4-1~ubuntu.24.04~noble_amd64.deb": "deb",
		})
		dial := loopback(t, func(_ *ssh.ServerConn, ch ssh.Channel, cmd string, files sftp.Handlers) {
			switch {
			case strings.Contains(cmd, " -- 'ubuntu' '24.04' 'amd64' 'x86_64'"):
			case strings.HasPrefix(cmd, "mkdir -m 0700 -- '"):
				work := strings.Trim(cmd[len("mkdir -m 0700 -- "):], "'")
				_ = files.FileCmd.Filecmd(sftp.NewRequest("Mkdir", "/tmp"))
				_ = files.FileCmd.Filecmd(sftp.NewRequest("Mkdir", work))
			case strings.Contains(cmd, "/scripts/install_ubuntu.sh"):
				_, _ = io.WriteString(ch, "STAGE:SUCCESS\n")
			case strings.HasSuffix(cmd, "bash --noprofile --norc -s"):
				_, _ = io.ReadAll(ch)
				_, _ = io.WriteString(ch, "INSTALLED:true\nRUNNING:true\nVERSION:28.5.2\n")
			case strings.HasPrefix(cmd, "rm -rf -- '/tmp/remote-installer."):
			default:
				t.Errorf("unexpected command: %s", cmd)
				exitStatus(ch, 2)
				return
			}
			exitStatus(ch, 0)
		})
		h := hostsFixture(1)
		s, err := newService(sampleDB(t), h, dockerTestAssets{scriptsDir: scriptsDir, bundle: bundle}, dial, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(s.Close)

		r, err := s.submit(context.Background(), []operation{{
			HostID: "host-1", AppID: "docker", Version: "26.1.4", Kind: "install",
			RequestKey: "docker-version-mismatch", SourceMode: "offline", Confirmed: true,
		}}, false)
		if err != nil {
			t.Fatal(err)
		}
		task := waitForTask(t, s, r.TaskIDs[0], failed)
		if task.Result == nil || task.Result.Version != "28.5.2" {
			t.Fatalf("expected version mismatch failure with observed version, got %+v", task)
		}
	})

	t.Run("uninstall without data_dir passes empty DATA_DIR for daemon.json auto-detection", func(t *testing.T) {
		var preflights, uninstalls, verifies, cleans atomic.Int32
		dial := loopback(t, func(_ *ssh.ServerConn, ch ssh.Channel, cmd string, files sftp.Handlers) {
			var code uint32
			switch {
			case strings.Contains(cmd, " -- 'ubuntu' '24.04' 'amd64' 'x86_64'"):
				preflights.Add(1)
			case strings.HasPrefix(cmd, "mkdir -m 0700 -- '"):
				work := strings.Trim(cmd[len("mkdir -m 0700 -- "):], "'")
				_ = files.FileCmd.Filecmd(sftp.NewRequest("Mkdir", "/tmp"))
				_ = files.FileCmd.Filecmd(sftp.NewRequest("Mkdir", work))
			case strings.Contains(cmd, "/scripts/uninstall_linux.sh"):
				uninstalls.Add(1)
				if !strings.Contains(cmd, "KEEP_DATA='true'") || !strings.Contains(cmd, "DATA_DIR=''") {
					t.Errorf("uninstall without data_dir should pass empty DATA_DIR: %s", cmd)
					code = 2
				}
				_, _ = io.WriteString(ch, "PROGRESS:卸载 Docker:60\nDATA_PRESERVED:true\nNON_TARGETS_UNCHANGED:true\nSTAGE:SUCCESS\n")
			case strings.HasSuffix(cmd, "bash --noprofile --norc -s"):
				verifies.Add(1)
				_, _ = io.ReadAll(ch)
				_, _ = io.WriteString(ch, "INSTALLED:false\nRUNNING:false\nCONFIG_ONLY_RESIDUE:true\n")
			case strings.HasPrefix(cmd, "rm -rf -- '/tmp/remote-installer."):
				cleans.Add(1)
			default:
				t.Errorf("unexpected uninstall SSH command: %s", cmd)
				code = 2
			}
			exitStatus(ch, code)
		})
		h := hostsFixture(1)
		s, err := newService(sampleDB(t), h, dockerTestAssets{scriptsDir: scriptsDir}, dial, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(s.Close)

		keep := true
		op := operation{
			HostID: "host-1", AppID: "docker", Kind: "uninstall",
			RequestKey: "docker-uninstall-auto", KeepData: &keep, Confirmed: true,
		}
		p, err := s.prepare(context.Background(), op)
		if err != nil || !strings.Contains(p.summary, "自动识别配置中的数据目录（默认 /var/lib/docker）") || p.parameters["DATA_DIR"] != "" {
			t.Fatalf("unexpected uninstall prepare plan: %+v %v", p, err)
		}
		r, err := s.submit(context.Background(), []operation{op}, false)
		if err != nil {
			t.Fatal(err)
		}
		task := waitForTask(t, s, r.TaskIDs[0], warning)
		if task.Result == nil || !no(task.Result.Installed) || !no(task.Result.Running) || !task.Result.Residue {
			t.Fatalf("unexpected uninstall result: %+v", task)
		}
		if preflights.Load() != 1 || uninstalls.Load() != 1 || verifies.Load() != 1 || cleans.Load() != 1 {
			t.Fatalf("incomplete uninstall lifecycle: preflight=%d uninstall=%d verify=%d clean=%d",
				preflights.Load(), uninstalls.Load(), verifies.Load(), cleans.Load())
		}
	})

	t.Run("uninstall with explicit data_dir validates and forwards DATA_DIR", func(t *testing.T) {
		var uninstalls atomic.Int32
		dial := loopback(t, func(_ *ssh.ServerConn, ch ssh.Channel, cmd string, files sftp.Handlers) {
			var code uint32
			switch {
			case strings.Contains(cmd, " -- 'ubuntu' '24.04' 'amd64' 'x86_64'"):
			case strings.HasPrefix(cmd, "mkdir -m 0700 -- '"):
				work := strings.Trim(cmd[len("mkdir -m 0700 -- "):], "'")
				_ = files.FileCmd.Filecmd(sftp.NewRequest("Mkdir", "/tmp"))
				_ = files.FileCmd.Filecmd(sftp.NewRequest("Mkdir", work))
			case strings.Contains(cmd, "/scripts/uninstall_linux.sh"):
				uninstalls.Add(1)
				if !strings.Contains(cmd, "KEEP_DATA='true'") || !strings.Contains(cmd, "DATA_DIR='/data/custom-docker'") {
					t.Errorf("explicit uninstall data_dir not forwarded: %s", cmd)
					code = 2
				}
				_, _ = io.WriteString(ch, "DATA_PRESERVED:true\nNON_TARGETS_UNCHANGED:true\nSTAGE:SUCCESS\n")
			case strings.HasSuffix(cmd, "bash --noprofile --norc -s"):
				_, _ = io.ReadAll(ch)
				_, _ = io.WriteString(ch, "INSTALLED:false\nRUNNING:false\n")
			case strings.HasPrefix(cmd, "rm -rf -- '/tmp/remote-installer."):
			default:
				t.Errorf("unexpected explicit uninstall SSH command: %s", cmd)
				code = 2
			}
			exitStatus(ch, code)
		})
		h := hostsFixture(1)
		s, err := newService(sampleDB(t), h, dockerTestAssets{scriptsDir: scriptsDir}, dial, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(s.Close)

		keep := true
		badOp := operation{
			HostID: "host-1", AppID: "docker", Kind: "uninstall",
			RequestKey: "docker-uninstall-bad-dir", KeepData: &keep, Confirmed: true,
			Parameters: map[string]string{"data_dir": "/opt"},
		}
		if _, err := s.submit(context.Background(), []operation{badOp}, false); !hasCode(err, "BAD_PARAMS") {
			t.Fatalf("expected BAD_PARAMS for forbidden uninstall data_dir, got %v", err)
		}

		op := operation{
			HostID: "host-1", AppID: "docker", Kind: "uninstall",
			RequestKey: "docker-uninstall-explicit", KeepData: &keep, Confirmed: true,
			Parameters: map[string]string{"data_dir": "/data/custom-docker"},
		}
		p, err := s.prepare(context.Background(), op)
		if err != nil || !strings.Contains(p.summary, "/data/custom-docker") || p.parameters["DATA_DIR"] != "/data/custom-docker" {
			t.Fatalf("unexpected explicit uninstall plan: %+v %v", p, err)
		}
		r, err := s.submit(context.Background(), []operation{op}, false)
		if err != nil {
			t.Fatal(err)
		}
		waitForTask(t, s, r.TaskIDs[0], succeeded)
		if uninstalls.Load() != 1 {
			t.Fatalf("expected 1 explicit uninstall execution, got %d", uninstalls.Load())
		}
	})
}
