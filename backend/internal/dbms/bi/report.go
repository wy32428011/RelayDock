package bi

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"html"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	maxReportImageBytes = 16 * 1024 * 1024 // 16 MiB
	maxReportSVGBytes   = 8 * 1024 * 1024  // 8 MiB
)

var (
	pngMagicBytes        = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	reDangerousSVGTag    = regexp.MustCompile(`(?i)<\s*(?:script|iframe|object|embed|foreignobject|link|meta|base|applet)\b`)
	reDangerousSVGEvent  = regexp.MustCompile(`(?i)\bon[a-z]+\s*=`)
	reDangerousSVGScheme = regexp.MustCompile(`(?i)(?:javascript|vbscript)\s*:`)
	reSVGExternalURL     = regexp.MustCompile(`(?i)https?://[^\s"'<>)]+`)
)

// ExportReport generates a 100% offline, zero-CDN, zero-<script> self-contained single-file HTML
// BI report containing KPI cards, validated inline SVG / PNG data-URL charts, and tabular details,
// atomically written to params.OutputToken.
func (s *Service) ExportReport(ctx context.Context, params ExportReportParams) (int64, error) {
	format := strings.ToLower(strings.TrimSpace(params.Format))
	if format == "" {
		format = "html"
	}
	if format != "html" {
		return 0, rpc.Error("BAD_PARAMS", "离线 BI 报告导出当前仅支持 html 格式")
	}
	title := strings.TrimSpace(params.Title)
	if title == "" {
		title = "BI 数据分析报告"
	}
	if strings.TrimSpace(params.OutputToken) == "" {
		return 0, rpc.Error("BAD_PARAMS", "导出 BI 离线报告需要指定输出路径 outputToken")
	}

	var dashboardName string
	if strings.TrimSpace(params.DashboardID) != "" {
		if d, err := s.store.GetDbBiDashboard(ctx, params.DashboardID); err == nil {
			dashboardName = d.Name
		}
	}

	// Validate all embedded visuals before building report.
	for i, sec := range params.Sections {
		if strings.TrimSpace(sec.ImageDataURL) != "" {
			if err := validatePNGDataURL(sec.ImageDataURL); err != nil {
				return 0, rpc.Error("BAD_PARAMS", fmt.Sprintf("第 %d 个报告区块的 PNG 图件校验失败：%s", i+1, err.Error()))
			}
		}
		if strings.TrimSpace(sec.SvgMarkup) != "" {
			if err := validateSafeSVG(sec.SvgMarkup); err != nil {
				return 0, rpc.Error("BAD_PARAMS", fmt.Sprintf("第 %d 个报告区块的 SVG 图件包含不安全内容：%s", i+1, err.Error()))
			}
		}
	}

	generatedAt := time.Now().UTC().Format("2006-01-02 15:04:05 UTC")
	htmlBytes := renderOfflineReportHTML(title, dashboardName, generatedAt, params.Sections)

	return writeFileAtomic(params.OutputToken, htmlBytes)
}

func validatePNGDataURL(dataURL string) error {
	trimmed := strings.TrimSpace(dataURL)
	const prefix = "data:image/png;base64,"
	if !strings.HasPrefix(trimmed, prefix) {
		return fmt.Errorf("仅允许 data:image/png;base64, 格式内嵌图片")
	}
	b64 := strings.TrimSpace(trimmed[len(prefix):])
	if b64 == "" {
		return fmt.Errorf("图片 Base64 数据为空")
	}
	if base64.StdEncoding.DecodedLen(len(b64)) > maxReportImageBytes {
		return fmt.Errorf("单张内嵌 PNG 图片超出 16 MiB 大小限制")
	}
	decoded, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return fmt.Errorf("图片 Base64 编码无效")
	}
	if len(decoded) > maxReportImageBytes {
		return fmt.Errorf("单张内嵌 PNG 图片超出 16 MiB 大小限制")
	}
	if len(decoded) < len(pngMagicBytes) || !bytes.Equal(decoded[:len(pngMagicBytes)], pngMagicBytes) {
		return fmt.Errorf("图片文件头不符合 PNG 魔数校验")
	}
	return nil
}

func validateSafeSVG(svg string) error {
	trimmed := strings.TrimSpace(svg)
	if len(trimmed) > maxReportSVGBytes {
		return fmt.Errorf("SVG 内容超过 8 MiB 上限")
	}
	lower := strings.ToLower(trimmed)
	if !strings.Contains(lower, "<svg") || !strings.Contains(lower, "</svg>") {
		return fmt.Errorf("缺少合法的 <svg> 根元素")
	}
	if reDangerousSVGTag.MatchString(trimmed) {
		return fmt.Errorf("禁止在离线报告 SVG 中嵌入脚本或外部主动标签")
	}
	if reDangerousSVGEvent.MatchString(trimmed) {
		return fmt.Errorf("禁止在离线报告 SVG 中包含内联事件处理器")
	}
	if reDangerousSVGScheme.MatchString(trimmed) {
		return fmt.Errorf("禁止在离线报告 SVG 中包含脚本协议链接")
	}
	// Reject any external http(s):// URLs except standard W3C XML namespaces.
	for _, match := range reSVGExternalURL.FindAllString(trimmed, -1) {
		lm := strings.ToLower(match)
		if strings.HasPrefix(lm, "http://www.w3.org/") || strings.HasPrefix(lm, "https://www.w3.org/") {
			continue
		}
		return fmt.Errorf("禁止在离线报告 SVG 中引用外部网络资源")
	}
	return nil
}

func renderOfflineReportHTML(title, dashboardName, generatedAt string, sections []ReportSection) []byte {
	var b strings.Builder
	b.WriteString(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>` + html.EscapeString(title) + `</title>
<style>
:root{--bg:#f8fafc;--card:#ffffff;--ink:#0f172a;--muted:#64748b;--border:#e2e8f0;--accent:#2563eb;--soft:#eff6ff;--ok:#15803d;--ok-bg:#dcfce7;}
*{box-sizing:border-box;}
body{margin:0;padding:32px 24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--ink);line-height:1.6;}
.report{max-width:1160px;margin:0 auto;}
.hero{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:26px 30px;margin-bottom:24px;}
.hero h1{margin:0 0 8px;font-size:26px;letter-spacing:-0.01em;}
.hero-meta{display:flex;flex-wrap:wrap;gap:16px;font-size:13px;color:var(--muted);}
.grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:20px;}
.section{grid-column:span 12;background:var(--card);border:1px solid var(--border);border-radius:14px;padding:22px 26px;page-break-inside:avoid;}
.section.kpi-card{grid-column:span 4;}
.section-head{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:8px;}
.section h2{margin:0;font-size:18px;}
.subtitle{color:var(--muted);font-size:13px;}
.desc{margin:0 0 14px;color:var(--muted);font-size:13px;}
.kpi-value{font-size:34px;font-weight:700;color:var(--accent);line-height:1.2;margin:8px 0 4px;}
.kpi-delta{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600;background:var(--ok-bg);color:var(--ok);}
.visual{margin:14px 0;text-align:center;overflow-x:auto;}
.visual img{max-width:100%;height:auto;border-radius:8px;border:1px solid var(--border);}
.visual svg{max-width:100%;height:auto;}
.table-wrap{overflow-x:auto;margin-top:12px;}
table{width:100%;border-collapse:collapse;font-size:13px;}
th,td{padding:8px 10px;border-bottom:1px solid var(--border);text-align:left;}
th{background:#f1f5f9;font-weight:600;color:#334155;}
tbody tr:nth-child(even){background:#f8fafc;}
footer{margin-top:28px;text-align:center;color:var(--muted);font-size:12px;}
@media (max-width:860px){.section.kpi-card{grid-column:span 12;}}
@media print{body{background:#fff;padding:0;}.hero,.section{border-color:#cbd5e1;break-inside:avoid;}}
</style>
</head>
<body>
<div class="report">
<header class="hero">
<h1>` + html.EscapeString(title) + `</h1>
<div class="hero-meta">
<span>生成时间：` + html.EscapeString(generatedAt) + `</span>`)
	if dashboardName != "" {
		b.WriteString(`<span>来源仪表板：` + html.EscapeString(dashboardName) + `</span>`)
	}
	fmt.Fprintf(&b, `<span>报告区块：%d</span><span>模式：纯离线自包含文档</span>`, len(sections))
	b.WriteString(`</div></header><main class="grid">`)

	for _, sec := range sections {
		isPureKPI := sec.KpiValue != "" && sec.ImageDataURL == "" && sec.SvgMarkup == "" && len(sec.Columns) == 0
		cls := "section"
		if isPureKPI {
			cls += " kpi-card"
		}
		b.WriteString(`<section class="` + cls + `"><div class="section-head"><h2>` + html.EscapeString(sec.Title) + `</h2>`)
		if sec.Subtitle != "" {
			b.WriteString(`<span class="subtitle">` + html.EscapeString(sec.Subtitle) + `</span>`)
		}
		b.WriteString(`</div>`)
		if sec.Description != "" {
			b.WriteString(`<p class="desc">` + html.EscapeString(sec.Description) + `</p>`)
		}
		if sec.KpiValue != "" {
			b.WriteString(`<div class="kpi-value">` + html.EscapeString(sec.KpiValue) + `</div>`)
			if sec.KpiDelta != "" {
				b.WriteString(`<div class="kpi-delta">` + html.EscapeString(sec.KpiDelta) + `</div>`)
			}
		}
		if strings.TrimSpace(sec.SvgMarkup) != "" {
			b.WriteString(`<div class="visual">` + strings.TrimSpace(sec.SvgMarkup) + `</div>`)
		} else if strings.TrimSpace(sec.ImageDataURL) != "" {
			b.WriteString(`<div class="visual"><img alt="` + html.EscapeString(sec.Title) + `" src="` + html.EscapeString(strings.TrimSpace(sec.ImageDataURL)) + `"></div>`)
		}
		if len(sec.Columns) > 0 {
			b.WriteString(`<div class="table-wrap"><table><thead><tr>`)
			for _, col := range sec.Columns {
				b.WriteString(`<th>` + html.EscapeString(col) + `</th>`)
			}
			b.WriteString(`</tr></thead><tbody>`)
			for _, row := range sec.Rows {
				b.WriteString(`<tr>`)
				for cIdx := range sec.Columns {
					cellText := ""
					if cIdx < len(row) && row[cIdx] != nil {
						cellText = fmt.Sprint(row[cIdx])
					}
					b.WriteString(`<td>` + html.EscapeString(cellText) + `</td>`)
				}
				b.WriteString(`</tr>`)
			}
			b.WriteString(`</tbody></table></div>`)
		}
		b.WriteString(`</section>`)
	}

	b.WriteString(`</main><footer>由 RelayDock 离线生成 · 零外部依赖</footer></div></body></html>`)
	return []byte(b.String())
}

func writeFileAtomic(destPath string, content []byte) (int64, error) {
	clean := filepath.Clean(strings.TrimSpace(destPath))
	if clean == "" || !filepath.IsAbs(clean) {
		return 0, rpc.Error("BAD_PARAMS", "输出文件路径必须为有效绝对路径")
	}
	dir := filepath.Dir(clean)
	leaf := filepath.Base(clean)
	if dir == "" || leaf == "" || leaf == "." || leaf == ".." {
		return 0, rpc.Error("BAD_PARAMS", "输出文件路径无效")
	}
	if info, err := os.Lstat(clean); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return 0, rpc.Error("BAD_PARAMS", "不允许写入符号链接或非普通文件目标")
		}
	}
	tmp, err := os.CreateTemp(dir, ".relaydock-bi-*.tmp")
	if err != nil {
		return 0, rpc.Error("INTERNAL", "无法在目标目录创建临时报告文件："+err.Error())
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	n, writeErr := tmp.Write(content)
	closeErr := tmp.Close()
	if writeErr != nil {
		return 0, rpc.Error("INTERNAL", "写入 BI 报告文件失败："+writeErr.Error())
	}
	if closeErr != nil {
		return 0, rpc.Error("INTERNAL", "关闭临时 BI 报告文件失败："+closeErr.Error())
	}
	if err := os.Rename(tmpPath, clean); err != nil {
		return 0, rpc.Error("INTERNAL", "保存 BI 报告文件失败："+err.Error())
	}
	cleanup = false
	return int64(n), nil
}
