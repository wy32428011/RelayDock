package imagebuild

import (
	"archive/zip"
	"bufio"
	"debug/elf"
	"encoding/binary"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"

	"remoteinstaller.local/core/internal/rpc"
)

var (
	goVersionLineRe   = regexp.MustCompile(`(?m)^go\s+(1\.\d+)(?:\.\d+)?\s*$`)
	pomJavaVerRe      = regexp.MustCompile(`<(?:java\.version|maven\.compiler\.release|maven\.compiler\.source)>\s*(?:1\.)?(\d+)\s*</`)
	pomPackagingRe    = regexp.MustCompile(`<packaging>\s*(jar|war)\s*</packaging>`)
	gradleJavaVerRe   = regexp.MustCompile(`(?:JavaLanguageVersion\.of\(|sourceCompatibility\s*=\s*['"]?(?:1\.)?)(\d+)`)
	pyShebangVerRe    = regexp.MustCompile(`(?i)python(3\.(?:13|12|11|10|9))\b`)
	pyRequiresLineRe  = regexp.MustCompile(`(?im)^\s*requires-python\s*=\s*['"]([^'"]+)['"]`)
	pyVersionTokenRe  = regexp.MustCompile(`(?i)(?:python[- ]?)?(3\.(?:13|12|11|10|9))\b`)
	nodeMajorTokenRe  = regexp.MustCompile(`(?:^|[^0-9.])v?(24|22|20|18)(?:[^0-9]|$)`)
)

var ignoredScanDirs = map[string]bool{
	".git":         true,
	".svn":         true,
	".hg":          true,
	"node_modules": true,
	".venv":        true,
	"venv":         true,
	"__pycache__":  true,
	".idea":        true,
	".vscode":      true,
	"target":       true,
	"vendor":       true,
}

func defaultTargetArch() string {
	if runtime.GOARCH == "arm64" {
		return "arm64"
	}
	return "amd64"
}

// InspectSource examines a user-authorized local file or project directory
// without modifying it, returning detected project type, runtime hints, ELF
// architecture (for binaries), and recommended BuildSpec defaults.
func InspectSource(sourcePath string) (SourceInspection, error) {
	if !validLocalPath(sourcePath) {
		return SourceInspection{}, rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "所选本机路径无效或未获授权")
	}
	clean := filepath.Clean(sourcePath)
	parent, err := os.OpenRoot(filepath.Dir(clean))
	if err != nil {
		return SourceInspection{}, rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "无法访问所选本机文件或目录")
	}
	defer parent.Close()
	leaf := filepath.Base(clean)
	info, err := parent.Lstat(leaf)
	if err != nil || info.Mode()&os.ModeSymlink != 0 {
		return SourceInspection{}, rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "所选文件或目录不存在或为不受支持的符号链接")
	}
	if !info.IsDir() {
		if !info.Mode().IsRegular() {
			return SourceInspection{}, rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "仅支持常规文件或本地项目目录")
		}
		return inspectSingleFile(parent, leaf, info)
	}
	return inspectDirectory(parent, leaf)
}

func setDefaultPort(spec *BuildSpec, port int) {
	spec.Port = port
	spec.Ports = defaultPortMappings(port)
}

func inspectSingleFile(parent *os.Root, leaf string, info os.FileInfo) (SourceInspection, error) {
	ext := strings.ToLower(filepath.Ext(leaf))
	baseSpec := BuildSpec{
		ImageName:     sanitizeImageName(leaf),
		ImageTag:      "1.0.0",
		TargetArch:    defaultTargetArch(),
		EngineMode:    "local",
		ArchiveFormat: "tar.gz",
		Timezone:      "Asia/Shanghai",
		WorkDir:       "/app",
	}
	out := SourceInspection{
		SourceName:     leaf,
		IsDirectory:    false,
		FileCount:      1,
		EstimatedBytes: info.Size(),
		Warnings:       []string{},
	}

	switch ext {
	case ".jar":
		jdk, runtimeDesc, warn := inspectJarManifest(parent, leaf)
		if warn != "" {
			out.Warnings = append(out.Warnings, warn)
		}
		baseSpec.ProjectKind = "java-jar"
		baseSpec.BaseImage = javaRuntimeImage(jdk)
		setDefaultPort(&baseSpec, 8080)
		baseSpec.JavaOpts = "-Xms256m -Xmx512m"
		out.DetectedKind = "java-jar"
		out.CandidateKinds = []string{"java-jar"}
		out.DetectedRuntime = runtimeDesc
		out.SuggestedSpec = baseSpec
		out.RecommendedBaseImages = recommendedHubRepos(baseSpec.ProjectKind, "runtime", out.DetectedRuntime, baseSpec.JavaBuildTool, baseSpec.JavaPackaging)
		return out, nil

	case ".war":
		tomcatVer, jdk, runtimeDesc := inspectWarArchive(parent, leaf)
		baseSpec.ProjectKind = "java-war"
		baseSpec.BaseImage = tomcatImage(tomcatVer, jdk)
		setDefaultPort(&baseSpec, 8080)
		baseSpec.WarContextPath = "ROOT"
		out.DetectedKind = "java-war"
		out.CandidateKinds = []string{"java-war"}
		out.DetectedRuntime = runtimeDesc
		out.SuggestedSpec = baseSpec
		out.RecommendedBaseImages = recommendedHubRepos(baseSpec.ProjectKind, "runtime", out.DetectedRuntime, baseSpec.JavaBuildTool, baseSpec.JavaPackaging)
		return out, nil

	case ".go":
		baseSpec.ProjectKind = "go-source"
		baseSpec.BuilderImage = "golang:1.24-alpine"
		baseSpec.BaseImage = "alpine:3.20"
		baseSpec.GoMainPath = leaf
		setDefaultPort(&baseSpec, 8080)
		out.DetectedKind = "go-source"
		out.CandidateKinds = []string{"go-source"}
		out.DetectedRuntime = "Go 单文件源码"
		out.DetectedEntrypoints = []string{leaf}
		out.SuggestedSpec = baseSpec
		out.RecommendedBaseImages = recommendedHubRepos(baseSpec.ProjectKind, "runtime", out.DetectedRuntime, baseSpec.JavaBuildTool, baseSpec.JavaPackaging)
		return out, nil

	case ".js", ".mjs", ".cjs":
		baseSpec.ProjectKind = "node-backend"
		baseSpec.BaseImage = "node:20-alpine"
		baseSpec.StartCommand = "node " + leaf
		setDefaultPort(&baseSpec, 3000)
		out.DetectedKind = "node-backend"
		out.CandidateKinds = []string{"node-backend"}
		out.DetectedRuntime = "Node.js 单文件脚本"
		out.DetectedEntrypoints = []string{leaf}
		out.SuggestedSpec = baseSpec
		out.RecommendedBaseImages = recommendedHubRepos(baseSpec.ProjectKind, "runtime", out.DetectedRuntime, baseSpec.JavaBuildTool, baseSpec.JavaPackaging)
		return out, nil

	case ".html", ".htm":
		baseSpec.ProjectKind = "frontend-static"
		baseSpec.BaseImage = "nginx:1.25-alpine"
		setDefaultPort(&baseSpec, 80)
		baseSpec.SpaFallback = boolPtr(false)
		baseSpec.EnableGzip = boolPtr(true)
		out.DetectedKind = "frontend-static"
		out.CandidateKinds = []string{"frontend-static"}
		out.DetectedRuntime = "前端静态页面文件"
		out.DetectedEntrypoints = []string{leaf}
		out.SuggestedSpec = baseSpec
		out.RecommendedBaseImages = recommendedHubRepos(baseSpec.ProjectKind, "runtime", out.DetectedRuntime, baseSpec.JavaBuildTool, baseSpec.JavaPackaging)
		return out, nil

	case ".py":
		pyVer := inspectPythonShebang(parent, leaf)
		baseSpec.ProjectKind = "python-backend"
		baseSpec.BaseImage = "python:" + pyVer + "-slim"
		baseSpec.StartCommand = "python " + leaf
		setDefaultPort(&baseSpec, 8000)
		out.DetectedKind = "python-backend"
		out.CandidateKinds = []string{"python-backend"}
		out.DetectedRuntime = "Python " + pyVer + " 单文件脚本"
		out.DetectedEntrypoints = []string{leaf}
		out.SuggestedSpec = baseSpec
		out.RecommendedBaseImages = recommendedHubRepos(baseSpec.ProjectKind, "runtime", out.DetectedRuntime, baseSpec.JavaBuildTool, baseSpec.JavaPackaging)
		return out, nil
	}

	// Inspect binary header for Linux ELF / Windows PE / macOS Mach-O.
	kind, arch, warningText := inspectBinaryHeader(parent, leaf)
	baseSpec.ProjectKind = "go-binary"
	baseSpec.BaseImage = "alpine:3.20"
	if strings.Contains(strings.ToLower(kind), "glibc") {
		baseSpec.BaseImage = "debian:bookworm-slim"
	}
	setDefaultPort(&baseSpec, 8080)
	if arch == "amd64" || arch == "arm64" {
		baseSpec.TargetArch = arch
	}
	out.DetectedKind = "go-binary"
	out.CandidateKinds = []string{"go-binary"}
	out.DetectedArch = arch
	out.DetectedRuntime = kind
	if warningText != "" {
		out.Warnings = append(out.Warnings, warningText)
	}
	out.SuggestedSpec = baseSpec
	out.RecommendedBaseImages = recommendedHubRepos(baseSpec.ProjectKind, "runtime", out.DetectedRuntime, baseSpec.JavaBuildTool, baseSpec.JavaPackaging)
	return out, nil
}

func inspectDirectory(parent *os.Root, leaf string) (SourceInspection, error) {
	root, err := parent.OpenRoot(leaf)
	if err != nil {
		return SourceInspection{}, rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "无法打开所选本地目录")
	}
	defer root.Close()

	var fileCount int
	var totalBytes int64
	hasRootFile := map[string]bool{}
	var rootJars, rootWars, rootGos, goEntrypoints []string
	var truncated bool

	err = fs.WalkDir(root.FS(), ".", func(p string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if p == "." {
			return nil
		}
		depth := strings.Count(p, "/")
		if d.IsDir() {
			if depth == 0 && ignoredScanDirs[d.Name()] {
				return fs.SkipDir
			}
			if depth > 6 {
				return fs.SkipDir
			}
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			return nil
		}
		if depth == 0 {
			hasRootFile[d.Name()] = true
			lower := strings.ToLower(d.Name())
			switch {
			case strings.HasSuffix(lower, ".jar"):
				rootJars = append(rootJars, d.Name())
			case strings.HasSuffix(lower, ".war"):
				rootWars = append(rootWars, d.Name())
			case strings.HasSuffix(lower, ".go"):
				rootGos = append(rootGos, d.Name())
			}
		}
		if strings.HasPrefix(p, "cmd/") && strings.HasSuffix(p, "/main.go") && depth == 2 {
			goEntrypoints = append(goEntrypoints, "./"+filepath.ToSlash(filepath.Dir(p)))
		}
		if fileCount < maxContextEnts {
			if info, infoErr := d.Info(); infoErr == nil {
				totalBytes += info.Size()
			}
			fileCount++
		} else {
			truncated = true
		}
		return nil
	})
	if err != nil {
		return SourceInspection{}, rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "扫描项目目录失败")
	}

	out := SourceInspection{
		SourceName:     leaf,
		IsDirectory:    true,
		FileCount:      fileCount,
		EstimatedBytes: totalBytes,
		Warnings:       []string{},
	}
	if truncated {
		out.Warnings = append(out.Warnings, "目录文件较多，构建时将自动忽略 .git / node_modules / target 等非必要目录。")
	}

	if hasRootFile["Dockerfile"] {
		out.HasDockerfile = true
		out.DockerfilePath = "Dockerfile"
	} else if hasRootFile["dockerfile"] {
		out.HasDockerfile = true
		out.DockerfilePath = "dockerfile"
	}

	candidates := []string{}
	addCandidate := func(kind string) {
		if !slices.Contains(candidates, kind) {
			candidates = append(candidates, kind)
		}
	}

	spec := BuildSpec{
		ImageName:     sanitizeImageName(leaf),
		ImageTag:      "1.0.0",
		TargetArch:    defaultTargetArch(),
		EngineMode:    "local",
		ArchiveFormat: "tar.gz",
		Timezone:      "Asia/Shanghai",
		WorkDir:       "/app",
	}

	// Probe technology markers in order of specificity.
	var primaryKind string
	var runtimeDesc string

	if hasRootFile["go.mod"] || len(rootGos) > 0 {
		addCandidate("go-source")
		if primaryKind == "" {
			primaryKind = "go-source"
		}
		goVer := parseGoModVersion(root)
		runtimeDesc = "Go " + goVer + " 源码项目"
		if hasRootFile["main.go"] {
			goEntrypoints = append([]string{"."}, goEntrypoints...)
		} else if len(goEntrypoints) == 0 {
			goEntrypoints = []string{"."}
		}
		slices.Sort(goEntrypoints)
		goEntrypoints = slices.Compact(goEntrypoints)
		out.DetectedEntrypoints = goEntrypoints
		spec.BuilderImage = "golang:" + goVer + "-alpine"
		spec.BaseImage = "alpine:3.20"
		spec.GoMainPath = goEntrypoints[0]
		setDefaultPort(&spec, 8080)
	}

	if hasRootFile["pom.xml"] || hasRootFile["build.gradle"] || hasRootFile["build.gradle.kts"] {
		addCandidate("java-source")
		tool := "maven"
		if !hasRootFile["pom.xml"] {
			tool = "gradle"
		}
		jdk, packaging, tomcatVer := parseJavaProject(root, tool)
		if primaryKind == "" {
			primaryKind = "java-source"
			if packaging == "war" {
				runtimeDesc = strings.ToUpper(tool[:1]) + tool[1:] + " Java " + jdk + " 项目（WAR / Tomcat " + tomcatVer + "）"
			} else {
				runtimeDesc = strings.ToUpper(tool[:1]) + tool[1:] + " Java " + jdk + " 项目（" + strings.ToUpper(packaging) + "）"
			}
			spec.JavaBuildTool = tool
			spec.JavaPackaging = packaging
			if tool == "maven" {
				spec.BuilderImage = "maven:3.9-eclipse-temurin-" + jdk
				spec.BuildCommand = "mvn -B -DskipTests clean package"
				if packaging == "war" {
					spec.ArtifactPattern = "target/*.war"
					spec.BaseImage = tomcatImage(tomcatVer, jdk)
					spec.WarContextPath = "ROOT"
				} else {
					spec.ArtifactPattern = "target/*.jar"
					spec.BaseImage = javaRuntimeImage(jdk)
				}
			} else {
				spec.BuilderImage = "gradle:8-jdk" + jdk
				if packaging == "war" {
					spec.BuildCommand = "gradle --no-daemon clean war -x test"
					spec.ArtifactPattern = "build/libs/*.war"
					spec.BaseImage = tomcatImage(tomcatVer, jdk)
					spec.WarContextPath = "ROOT"
				} else {
					spec.BuildCommand = "gradle --no-daemon clean build -x test"
					spec.ArtifactPattern = "build/libs/*.jar"
					spec.BaseImage = javaRuntimeImage(jdk)
				}
			}
			setDefaultPort(&spec, 8080)
		}
	}

	if hasRootFile["package.json"] {
		pkgKind, pm, nodeVer, buildCmd, startCmd, outDir, pkgName, desc := parsePackageJSON(root, hasRootFile)
		addCandidate(pkgKind)
		if pkgKind == "frontend-source" {
			addCandidate("node-backend")
		} else {
			addCandidate("frontend-source")
		}
		if pkgName != "" && primaryKind == "" {
			spec.ImageName = sanitizeImageName(pkgName)
		}
		if primaryKind == "" {
			primaryKind = pkgKind
			runtimeDesc = desc
			spec.PackageManager = pm
			spec.BuilderImage = "node:" + nodeVer + "-alpine"
			spec.BuildCommand = buildCmd
			if pkgKind == "frontend-source" {
				spec.BaseImage = "nginx:1.25-alpine"
				spec.FrontendOutputDir = outDir
				setDefaultPort(&spec, 80)
				spec.SpaFallback = boolPtr(true)
				spec.EnableGzip = boolPtr(true)
			} else {
				spec.BaseImage = "node:" + nodeVer + "-alpine"
				spec.StartCommand = startCmd
				setDefaultPort(&spec, 3000)
			}
		}
	}

	if hasRootFile["requirements.txt"] || hasRootFile["pyproject.toml"] || hasRootFile["manage.py"] || hasRootFile["app.py"] || hasRootFile["main.py"] {
		addCandidate("python-backend")
		if primaryKind == "" {
			primaryKind = "python-backend"
			depsFile := "requirements.txt"
			if !hasRootFile["requirements.txt"] && hasRootFile["pyproject.toml"] {
				depsFile = "pyproject.toml"
			}
			startCmd := "python main.py"
			switch {
			case hasRootFile["manage.py"]:
				startCmd = "python manage.py runserver 0.0.0.0:8000"
			case hasRootFile["app.py"] && !hasRootFile["main.py"]:
				startCmd = "python app.py"
			}
			pyVer := parsePythonVersion(root)
			runtimeDesc = "Python " + pyVer + " 后端项目"
			spec.BaseImage = "python:" + pyVer + "-slim"
			spec.PythonDepsFile = depsFile
			spec.StartCommand = startCmd
			setDefaultPort(&spec, 8000)
		}
	}

	if hasRootFile["index.html"] {
		addCandidate("frontend-static")
		if primaryKind == "" {
			primaryKind = "frontend-static"
			runtimeDesc = "前端静态产物目录（index.html）"
			spec.BaseImage = "nginx:1.25-alpine"
			setDefaultPort(&spec, 80)
			spec.SpaFallback = boolPtr(true)
			spec.EnableGzip = boolPtr(true)
		}
	}

	if primaryKind == "" && len(rootJars) > 0 {
		out.Warnings = append(out.Warnings, "目录中包含 .jar 文件；若仅打包单个 JAR 成品，建议改用「选择应用文件」直接选取 .jar。")
	}
	if primaryKind == "" && len(rootWars) > 0 {
		out.Warnings = append(out.Warnings, "目录中包含 .war 文件；若仅打包单个 WAR 成品，建议改用「选择应用文件」直接选取 .war。")
	}

	if out.HasDockerfile {
		candidates = append([]string{"custom-dockerfile"}, candidates...)
		candidates = slices.Compact(candidates)
		spec.DockerfilePath = out.DockerfilePath
		if primaryKind == "" {
			runtimeDesc = "包含自定义 Dockerfile 的项目目录"
		} else {
			runtimeDesc = runtimeDesc + "（检测到已有 Dockerfile，默认优先复用）"
		}
		primaryKind = "custom-dockerfile"
	}

	if primaryKind == "" {
		primaryKind = "frontend-static"
		addCandidate("frontend-static")
		addCandidate("custom-dockerfile")
		spec.BaseImage = "nginx:1.25-alpine"
		setDefaultPort(&spec, 80)
		spec.SpaFallback = boolPtr(true)
		spec.EnableGzip = boolPtr(true)
		out.Warnings = append(out.Warnings, "未能自动确定项目类型，请手动选择匹配的项目类型并确认 Dockerfile 预览。")
	}

	spec.ProjectKind = primaryKind
	if spec.Port <= 0 {
		setDefaultPort(&spec, defaultPortForKind(primaryKind))
	} else if len(spec.Ports) == 0 {
		spec.Ports = defaultPortMappings(spec.Port)
	}
	out.DetectedKind = primaryKind
	out.CandidateKinds = candidates
	out.DetectedRuntime = runtimeDesc
	out.SuggestedSpec = spec
	out.RecommendedBaseImages = recommendedHubRepos(spec.ProjectKind, "runtime", out.DetectedRuntime, spec.JavaBuildTool, spec.JavaPackaging)
	return out, nil
}

func javaRuntimeImage(jdk string) string {
	switch jdk {
	case "8":
		return "eclipse-temurin:8-jre"
	case "11":
		return "eclipse-temurin:11-jre"
	case "21":
		return "eclipse-temurin:21-jre"
	default:
		return "eclipse-temurin:17-jre"
	}
}

func tomcatImage(tomcatVer, jdk string) string {
	if tomcatVer == "10.1" {
		if jdk == "21" {
			return "tomcat:10.1-jre21-temurin"
		}
		return "tomcat:10.1-jre17-temurin"
	}
	switch jdk {
	case "8":
		return "tomcat:9-jre8-temurin"
	case "11":
		return "tomcat:9-jre11-temurin"
	default:
		return "tomcat:9-jre17-temurin"
	}
}

func normalizeJDKVersion(raw string) string {
	v := strings.TrimSpace(raw)
	v = strings.TrimPrefix(v, "1.")
	switch {
	case strings.HasPrefix(v, "8"):
		return "8"
	case strings.HasPrefix(v, "11"):
		return "11"
	case strings.HasPrefix(v, "21"):
		return "21"
	default:
		return "17"
	}
}

func classMajorToJDK(major uint16) string {
	switch {
	case major <= 52:
		return "8"
	case major <= 55:
		return "11"
	case major <= 61:
		return "17"
	default:
		return "21"
	}
}

func detectClassMajorJDK(zr *zip.Reader) string {
	const maxClassScan = 64
	var scanned int
	var maxMain uint16
	var maxAny uint16
	for _, entry := range zr.File {
		if scanned >= maxClassScan {
			break
		}
		if entry.FileInfo().IsDir() || !strings.HasSuffix(strings.ToLower(entry.Name), ".class") {
			continue
		}
		scanned++
		rc, err := entry.Open()
		if err != nil {
			continue
		}
		var hdr [8]byte
		_, rErr := io.ReadFull(rc, hdr[:])
		_ = rc.Close()
		if rErr != nil {
			continue
		}
		if binary.BigEndian.Uint32(hdr[0:4]) != 0xcafebabe {
			continue
		}
		major := binary.BigEndian.Uint16(hdr[6:8])
		if major < 45 || major > 100 {
			continue
		}
		if major > maxAny {
			maxAny = major
		}
		if !strings.HasPrefix(strings.ToUpper(entry.Name), "META-INF/VERSIONS/") && major > maxMain {
			maxMain = major
		}
	}
	if maxMain > 0 {
		return classMajorToJDK(maxMain)
	}
	if maxAny > 0 {
		return classMajorToJDK(maxAny)
	}
	return ""
}

func inspectJarManifest(parent *os.Root, leaf string) (jdk, desc, warn string) {
	jdk = "17"
	desc = "Java JAR 可执行包"
	f, err := parent.Open(leaf)
	if err != nil {
		return jdk, desc, ""
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return jdk, desc, ""
	}
	zr, err := zip.NewReader(f, info.Size())
	if err != nil {
		return jdk, desc, "未能解析 JAR 内部清单（文件可能不是标准 ZIP/JAR 归档），已采用默认 JDK 17 模板。"
	}
	var isSpringBoot bool
	var mainClass, buildJDK string
	for _, entry := range zr.File {
		if strings.HasPrefix(entry.Name, "BOOT-INF/") {
			isSpringBoot = true
		}
		if strings.EqualFold(entry.Name, "META-INF/MANIFEST.MF") {
			rc, openErr := entry.Open()
			if openErr == nil {
				scanner := bufio.NewScanner(io.LimitReader(rc, 64*1024))
				for scanner.Scan() {
					line := strings.TrimSpace(scanner.Text())
					switch {
					case strings.HasPrefix(line, "Start-Class:"):
						mainClass = strings.TrimSpace(strings.TrimPrefix(line, "Start-Class:"))
					case strings.HasPrefix(line, "Main-Class:") && mainClass == "":
						mainClass = strings.TrimSpace(strings.TrimPrefix(line, "Main-Class:"))
					case strings.HasPrefix(line, "Build-Jdk-Spec:"):
						buildJDK = strings.TrimSpace(strings.TrimPrefix(line, "Build-Jdk-Spec:"))
					case strings.HasPrefix(line, "Build-Jdk:") && buildJDK == "":
						buildJDK = strings.TrimSpace(strings.TrimPrefix(line, "Build-Jdk:"))
					}
				}
				_ = rc.Close()
			}
		}
	}
	if buildJDK != "" {
		jdk = normalizeJDKVersion(buildJDK)
	} else if classJDK := detectClassMajorJDK(zr); classJDK != "" {
		jdk = classJDK
	}
	if isSpringBoot {
		desc = "Spring Boot JAR（推荐 JDK " + jdk + "）"
	} else {
		desc = "Java JAR（推荐 JDK " + jdk + "）"
	}
	if mainClass == "" {
		warn = "未在 MANIFEST.MF 中检测到 Main-Class，请确认该 JAR 为可执行胖包。"
	}
	return jdk, desc, warn
}

func inspectWarArchive(parent *os.Root, leaf string) (tomcatVer, jdk, desc string) {
	tomcatVer, jdk = "9", "17"
	f, err := parent.Open(leaf)
	if err != nil {
		return tomcatVer, jdk, "Java WAR Web 应用（Tomcat 9 / JDK 17）"
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return tomcatVer, jdk, "Java WAR Web 应用（Tomcat 9 / JDK 17）"
	}
	zr, err := zip.NewReader(f, info.Size())
	if err != nil {
		return tomcatVer, jdk, "Java WAR Web 应用（Tomcat 9 / JDK 17）"
	}
	var buildJDK string
	for _, entry := range zr.File {
		if strings.EqualFold(entry.Name, "WEB-INF/web.xml") {
			if rc, openErr := entry.Open(); openErr == nil {
				buf, _ := io.ReadAll(io.LimitReader(rc, 64*1024))
				_ = rc.Close()
				text := string(buf)
				if strings.Contains(text, "jakarta.ee") || strings.Contains(text, "jakarta.servlet") ||
					strings.Contains(text, `version="6.0"`) || strings.Contains(text, `version="5.0"`) {
					tomcatVer = "10.1"
				}
			}
		}
		if strings.EqualFold(entry.Name, "META-INF/MANIFEST.MF") {
			if rc, openErr := entry.Open(); openErr == nil {
				buf, _ := io.ReadAll(io.LimitReader(rc, 32*1024))
				_ = rc.Close()
				for _, rawLine := range strings.Split(string(buf), "\n") {
					line := strings.TrimSpace(rawLine)
					switch {
					case strings.HasPrefix(line, "Build-Jdk-Spec:"):
						buildJDK = strings.TrimSpace(strings.TrimPrefix(line, "Build-Jdk-Spec:"))
					case strings.HasPrefix(line, "Build-Jdk:") && buildJDK == "":
						buildJDK = strings.TrimSpace(strings.TrimPrefix(line, "Build-Jdk:"))
					}
				}
			}
		}
	}
	if buildJDK != "" {
		jdk = normalizeJDKVersion(buildJDK)
	} else if classJDK := detectClassMajorJDK(zr); classJDK != "" {
		jdk = classJDK
	}
	return tomcatVer, jdk, "Java WAR Web 应用（Tomcat " + tomcatVer + " / JDK " + jdk + "）"
}

func inspectBinaryHeader(parent *os.Root, leaf string) (runtimeDesc, arch, warn string) {
	f, err := parent.Open(leaf)
	if err != nil {
		return "可执行文件", "", "无法读取文件头信息，请确认所选文件为 Linux 可执行程序。"
	}
	defer f.Close()
	hdr := make([]byte, 64)
	n, _ := io.ReadFull(f, hdr)
	hdr = hdr[:n]
	if len(hdr) >= 20 && hdr[0] == 0x7f && hdr[1] == 'E' && hdr[2] == 'L' && hdr[3] == 'F' {
		var machine uint16
		if hdr[5] == 2 {
			machine = binary.BigEndian.Uint16(hdr[18:20])
		} else {
			machine = binary.LittleEndian.Uint16(hdr[18:20])
		}
		var archName string
		switch machine {
		case 62: // EM_X86_64
			archName = "amd64"
		case 183: // EM_AARCH64
			archName = "arm64"
		default:
			return "Linux ELF 可执行文件（其他架构）", "other", "该 ELF 文件不是 amd64 或 arm64 架构，无法直接用于 linux/amd64 或 linux/arm64 镜像。"
		}
		if ef, elfErr := elf.NewFile(f); elfErr == nil {
			defer ef.Close()
			for _, prog := range ef.Progs {
				if prog.Type != elf.PT_INTERP {
					continue
				}
				rc := prog.Open()
				if rc == nil {
					continue
				}
				interpBytes, _ := io.ReadAll(io.LimitReader(rc, 256))
				interp := strings.TrimSpace(strings.TrimRight(string(interpBytes), "\x00"))
				lowerInterp := strings.ToLower(interp)
				if strings.Contains(lowerInterp, "ld-linux") {
					return "Linux ELF 可执行文件（" + archName + " · glibc 动态链接）", archName,
						"检测到该二进制为 glibc 动态链接程序，不兼容 musl 系的 Alpine；已默认推荐 Debian Slim（debian:bookworm-slim）。"
				}
				if strings.Contains(lowerInterp, "ld-musl") {
					return "Linux ELF 可执行文件（" + archName + " · musl 动态链接）", archName, ""
				}
			}
		}
		return "Linux ELF 可执行文件（" + archName + "）", archName, ""
	}
	if len(hdr) >= 2 && hdr[0] == 'M' && hdr[1] == 'Z' {
		return "Windows PE 可执行文件", "windows-pe", "检测到该文件是 Windows 可执行程序（PE 格式），无法在 Linux Docker 容器中运行；请改选 Go 源码目录或重新交叉编译 Linux ELF 二进制。"
	}
	if len(hdr) >= 4 {
		magic := binary.BigEndian.Uint32(hdr[:4])
		if magic == 0xfeedface || magic == 0xfeedfacf || magic == 0xcefaedfe || magic == 0xcffaedfe || magic == 0xcafebabe {
			return "macOS Mach-O 可执行文件", "macos-macho", "检测到该文件是 macOS Mach-O 二进制，无法在 Linux Docker 容器中运行；请改选源码目录或提供 Linux ELF 二进制。"
		}
	}
	return "未识别类型的本地文件", "", "未检测到 Linux ELF 魔数；如为文本或脚本请确认包含可执行 shebang，或改选对应项目目录。"
}

func readSmallFile(root *os.Root, name string, limit int64) string {
	f, err := root.Open(name)
	if err != nil {
		return ""
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit))
	if err != nil {
		return ""
	}
	return string(data)
}

func inspectPythonShebang(parent *os.Root, leaf string) string {
	f, err := parent.Open(leaf)
	if err != nil {
		return "3.12"
	}
	defer f.Close()
	buf := make([]byte, 256)
	n, _ := io.ReadFull(f, buf)
	firstLine, _, _ := strings.Cut(string(buf[:n]), "\n")
	if strings.HasPrefix(strings.TrimSpace(firstLine), "#!") {
		if m := pyShebangVerRe.FindStringSubmatch(firstLine); len(m) == 2 {
			return m[1]
		}
	}
	return "3.12"
}

func parsePythonVersion(root *os.Root) string {
	for _, candidate := range []string{".python-version", "runtime.txt"} {
		content := readSmallFile(root, candidate, 4*1024)
		if m := pyVersionTokenRe.FindStringSubmatch(content); len(m) == 2 {
			return m[1]
		}
	}
	pyproject := readSmallFile(root, "pyproject.toml", 64*1024)
	if lm := pyRequiresLineRe.FindStringSubmatch(pyproject); len(lm) == 2 {
		if m := pyVersionTokenRe.FindStringSubmatch(lm[1]); len(m) == 2 {
			return m[1]
		}
	}
	return "3.12"
}

func parseNodeMajorVersion(raw string) string {
	lower := strings.ToLower(strings.TrimSpace(raw))
	if lower == "" {
		return ""
	}
	switch {
	case strings.Contains(lower, "lts/jod"):
		return "22"
	case strings.Contains(lower, "lts/iron"):
		return "20"
	case strings.Contains(lower, "lts/hydrogen"):
		return "18"
	}
	if m := nodeMajorTokenRe.FindStringSubmatch(lower); len(m) == 2 {
		return m[1]
	}
	return ""
}

func parseGoModVersion(root *os.Root) string {
	content := readSmallFile(root, "go.mod", 32*1024)
	if m := goVersionLineRe.FindStringSubmatch(content); len(m) == 2 {
		return m[1]
	}
	return "1.24"
}

func parseJavaProject(root *os.Root, tool string) (jdk, packaging, tomcatVer string) {
	jdk, packaging, tomcatVer = "17", "jar", "9"
	if tool == "maven" {
		pom := readSmallFile(root, "pom.xml", 128*1024)
		if m := pomJavaVerRe.FindStringSubmatch(pom); len(m) == 2 {
			jdk = normalizeJDKVersion(m[1])
		}
		if m := pomPackagingRe.FindStringSubmatch(pom); len(m) == 2 {
			packaging = m[1]
		}
		if strings.Contains(pom, "jakarta.servlet") || strings.Contains(pom, "jakarta.ee") {
			tomcatVer = "10.1"
		}
		return jdk, packaging, tomcatVer
	}
	gradle := readSmallFile(root, "build.gradle.kts", 128*1024)
	if gradle == "" {
		gradle = readSmallFile(root, "build.gradle", 128*1024)
	}
	if m := gradleJavaVerRe.FindStringSubmatch(gradle); len(m) == 2 {
		jdk = normalizeJDKVersion(m[1])
	}
	if strings.Contains(gradle, "id 'war'") || strings.Contains(gradle, `id("war")`) || strings.Contains(gradle, "apply plugin: 'war'") {
		packaging = "war"
	}
	if strings.Contains(gradle, "jakarta.servlet") || strings.Contains(gradle, "jakarta.ee") {
		tomcatVer = "10.1"
	}
	return jdk, packaging, tomcatVer
}

func parsePackageJSON(root *os.Root, hasRoot map[string]bool) (kind, pm, nodeVer, buildCmd, startCmd, outDir, name, desc string) {
	pm = "npm"
	if hasRoot["pnpm-lock.yaml"] {
		pm = "pnpm"
	} else if hasRoot["yarn.lock"] {
		pm = "yarn"
	}
	var pkg struct {
		Name    string            `json:"name"`
		Main    string            `json:"main"`
		Scripts map[string]string `json:"scripts"`
		Engines struct {
			Node string `json:"node"`
		} `json:"engines"`
		Dependencies    map[string]string `json:"dependencies"`
		DevDependencies map[string]string `json:"devDependencies"`
	}
	_ = json.Unmarshal([]byte(readSmallFile(root, "package.json", 128*1024)), &pkg)
	name = pkg.Name

	nodeVer = parseNodeMajorVersion(pkg.Engines.Node)
	if nodeVer == "" && hasRoot[".nvmrc"] {
		nodeVer = parseNodeMajorVersion(readSmallFile(root, ".nvmrc", 1024))
	}
	if nodeVer == "" && hasRoot[".node-version"] {
		nodeVer = parseNodeMajorVersion(readSmallFile(root, ".node-version", 1024))
	}
	if nodeVer == "" {
		nodeVer = "20"
	}

	hasDep := func(keys ...string) bool {
		for _, k := range keys {
			if _, ok := pkg.Dependencies[k]; ok {
				return true
			}
			if _, ok := pkg.DevDependencies[k]; ok {
				return true
			}
		}
		return false
	}

	isFrontend := hasDep("vite", "vue", "react", "react-dom", "@angular/core", "svelte", "@vue/cli-service", "react-scripts", "webpack")
	isNodeServer := hasDep("express", "koa", "fastify", "@nestjs/core", "hono", "@hapi/hapi", "egg")

	runPrefix := pm + " run "
	if pm == "yarn" {
		runPrefix = "yarn "
	}

	if isFrontend && !isNodeServer {
		kind = "frontend-source"
		outDir = "dist"
		if hasDep("react-scripts") && !hasDep("vite") {
			outDir = "build"
		}
		buildCmd = runPrefix + "build"
		if pkg.Scripts["build"] == "" {
			buildCmd = runPrefix + "build"
		}
		desc = "前端源码项目（Node " + nodeVer + " / " + pm + " -> Nginx）"
		return kind, pm, nodeVer, buildCmd, "", outDir, name, desc
	}

	kind = "node-backend"
	if pkg.Scripts["build"] != "" {
		buildCmd = runPrefix + "build"
	}
	if pkg.Scripts["start"] != "" {
		startCmd = runPrefix + "start"
	} else if pkg.Main != "" {
		startCmd = "node " + pkg.Main
	} else {
		startCmd = "node index.js"
	}
	desc = "Node.js " + nodeVer + " 后端项目（" + pm + "）"
	return kind, pm, nodeVer, buildCmd, startCmd, "", name, desc
}
