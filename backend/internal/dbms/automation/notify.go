package automation

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/smtp"
	"net/url"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
)

// shouldDeliverNotification reports whether a completed run state should trigger alert delivery.
func shouldDeliverNotification(cfg NotifyConfig, finalState string) bool {
	if finalState == "succeeded" {
		return cfg.OnSuccess
	}
	return cfg.OnFailure
}

// buildDesktopNotification returns a redacted, secret-free title and body for OS desktop notifications.
func buildDesktopNotification(batchName string, finalState string, stepResults []StepResult) (title, body string) {
	succeeded, failed, skipped := 0, 0, 0
	for _, sr := range stepResults {
		switch sr.State {
		case "succeeded":
			succeeded++
		case "failed":
			failed++
		case "skipped", "cancelled":
			skipped++
		}
	}
	switch finalState {
	case "succeeded":
		title = fmt.Sprintf("批处理完成：%s", batchName)
		body = fmt.Sprintf("全部 %d 个步骤执行成功（跳过 %d 个）。", succeeded, skipped)
	case "interrupted", "cancelled":
		title = fmt.Sprintf("批处理已中止：%s", batchName)
		body = fmt.Sprintf("成功 %d，失败 %d，跳过/取消 %d。", succeeded, failed, skipped)
	default:
		title = fmt.Sprintf("批处理失败：%s", batchName)
		body = fmt.Sprintf("成功 %d，失败 %d，跳过 %d。请打开 RelayDock 自动化记录查看详情。", succeeded, failed, skipped)
	}
	return sqlutil.RedactSQL(title), sqlutil.RedactSQL(body)
}

// sendNotifications dispatches configured Webhook and/or SMTP alerts using secrets read strictly
// in memory from Store.ReadSecret(notifySecretRef). Secrets are NEVER logged or emitted.
func (s *Service) sendNotifications(ctx context.Context, batch Batch, notifySecretRef, runID, triggerType, finalState string, stepResults []StepResult) {
	cfg := batch.Notify
	if !shouldDeliverNotification(cfg, finalState) {
		return
	}
	hasWebhook := strings.TrimSpace(cfg.WebhookURL) != ""
	hasSMTP := strings.TrimSpace(cfg.SmtpHost) != "" && len(cfg.SmtpTo) > 0
	if !hasWebhook && !hasSMTP {
		return
	}

	var secret string
	if notifySecretRef != "" {
		if sec, err := s.store.ReadSecret(notifySecretRef); err == nil {
			secret = sec
		}
	}

	title, body := buildDesktopNotification(batch.Name, finalState, stepResults)
	notifyCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	if hasWebhook {
		_ = s.sendWebhook(notifyCtx, cfg, secret, batch, runID, triggerType, finalState, title, body, stepResults)
	}
	if hasSMTP {
		_ = s.sendSMTP(notifyCtx, cfg, secret, title, body, batch, runID, finalState, stepResults)
	}
}

func (s *Service) sendWebhook(
	ctx context.Context,
	cfg NotifyConfig,
	secret string,
	batch Batch,
	runID, triggerType, finalState, title, body string,
	stepResults []StepResult,
) error {
	rawURL := strings.TrimSpace(cfg.WebhookURL)
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
		return fmt.Errorf("无效的 Webhook URL")
	}

	wType := strings.ToLower(strings.TrimSpace(cfg.WebhookType))
	if wType == "" {
		wType = "generic"
	}

	targetURL := parsed.String()
	var payload any
	headers := map[string]string{
		"Content-Type": "application/json; charset=utf-8",
		"User-Agent":   "RelayDock-Automation/1.0",
	}

	summaryText := fmt.Sprintf("[%s] %s\n批次: %s (%s)\n触发: %s | 状态: %s\n%s",
		strings.ToUpper(finalState), title, batch.Name, runID, triggerType, finalState, body)

	switch wType {
	case "wecom":
		if secret != "" {
			q := parsed.Query()
			if q.Get("key") == "" {
				q.Set("key", secret)
				parsed.RawQuery = q.Encode()
				targetURL = parsed.String()
			}
		}
		payload = map[string]any{
			"msgtype": "markdown",
			"markdown": map[string]string{
				"content": fmt.Sprintf("### %s\n> %s\n- 运行 ID：`%s`\n- 状态：`%s`", title, body, runID, finalState),
			},
		}

	case "dingtalk":
		if secret != "" {
			q := parsed.Query()
			tokenPart, signPart := splitDingTalkSecret(secret)
			if tokenPart != "" && q.Get("access_token") == "" {
				q.Set("access_token", tokenPart)
			}
			if signPart != "" {
				ts := strconv.FormatInt(time.Now().UnixMilli(), 10)
				mac := hmac.New(sha256.New, []byte(signPart))
				mac.Write([]byte(ts + "\n" + signPart))
				sig := base64.StdEncoding.EncodeToString(mac.Sum(nil))
				q.Set("timestamp", ts)
				q.Set("sign", sig)
			}
			parsed.RawQuery = q.Encode()
			targetURL = parsed.String()
		}
		payload = map[string]any{
			"msgtype": "markdown",
			"markdown": map[string]string{
				"title": title,
				"text":  fmt.Sprintf("### %s\n\n%s\n\n- 运行 ID：`%s`\n- 状态：`%s`", title, body, runID, finalState),
			},
		}

	case "feishu":
		feishuBody := map[string]any{
			"msg_type": "text",
			"content": map[string]string{
				"text": summaryText,
			},
		}
		if secret != "" {
			if strings.HasSuffix(parsed.Path, "/hook") || strings.HasSuffix(parsed.Path, "/hook/") {
				parsed.Path = strings.TrimRight(parsed.Path, "/") + "/" + url.PathEscape(secret)
				targetURL = parsed.String()
			} else {
				// Standard Feishu Bot signing: HMAC-SHA256 with key = timestamp + "\n" + secret, empty message.
				ts := strconv.FormatInt(time.Now().Unix(), 10)
				mac := hmac.New(sha256.New, []byte(ts+"\n"+secret))
				feishuBody["timestamp"] = ts
				feishuBody["sign"] = base64.StdEncoding.EncodeToString(mac.Sum(nil))
			}
		}
		payload = feishuBody

	default: // "generic"
		if secret != "" {
			headers["Authorization"] = "Bearer " + secret
			headers["X-RelayDock-Secret"] = secret
		}
		redactedSteps := make([]map[string]any, 0, len(stepResults))
		for _, sr := range stepResults {
			redactedSteps = append(redactedSteps, map[string]any{
				"stepId":    sr.StepID,
				"stepName":  sr.StepName,
				"kind":      sr.Kind,
				"state":     sr.State,
				"elapsedMs": sr.ElapsedMs,
				"message":   sqlutil.RedactSQL(sr.Message),
			})
		}
		payload = map[string]any{
			"event":       "db.automation.run",
			"runId":       runID,
			"batchId":     batch.ID,
			"batchName":   batch.Name,
			"triggerType": triggerType,
			"state":       finalState,
			"title":       title,
			"body":        body,
			"steps":       redactedSteps,
			"timestamp":   time.Now().UTC().Format(time.RFC3339),
		}
	}

	rawBody, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(rawBody))
	if err != nil {
		return err
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	client := s.getHTTPClient()
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode >= 400 {
		return fmt.Errorf("Webhook 返回 HTTP %d", resp.StatusCode)
	}
	return nil
}

func splitDingTalkSecret(secret string) (token string, signSecret string) {
	s := strings.TrimSpace(secret)
	if s == "" {
		return "", ""
	}
	if strings.Contains(s, "|") {
		parts := strings.SplitN(s, "|", 2)
		return strings.TrimSpace(parts[0]), strings.TrimSpace(parts[1])
	}
	if strings.HasPrefix(s, "SEC") {
		return "", s
	}
	return s, ""
}

func (s *Service) sendSMTP(
	ctx context.Context,
	cfg NotifyConfig,
	secret string,
	title, body string,
	batch Batch,
	runID, finalState string,
	stepResults []StepResult,
) error {
	host := strings.TrimSpace(cfg.SmtpHost)
	port := cfg.SmtpPort
	if port <= 0 {
		port = 587
	}
	toList := make([]string, 0, len(cfg.SmtpTo))
	for _, rcpt := range cfg.SmtpTo {
		r := strings.TrimSpace(rcpt)
		if r != "" && !strings.ContainsAny(r, "\r\n") {
			toList = append(toList, r)
		}
	}
	if host == "" || len(toList) == 0 {
		return nil
	}
	from := strings.TrimSpace(cfg.SmtpUser)
	if from == "" {
		from = "relaydock@localhost"
	}
	useTLS := true
	if cfg.SmtpTls != nil {
		useTLS = *cfg.SmtpTls
	}

	addr := net.JoinHostPort(host, strconv.Itoa(port))
	dialer := &net.Dialer{Timeout: 8 * time.Second}

	var client *smtp.Client
	if useTLS && port == 465 {
		tlsConn, err := tls.DialWithDialer(dialer, "tcp", addr, &tls.Config{
			ServerName: host,
			MinVersion: tls.VersionTLS12,
		})
		if err != nil {
			return err
		}
		client, err = smtp.NewClient(tlsConn, host)
		if err != nil {
			_ = tlsConn.Close()
			return err
		}
	} else {
		conn, err := dialer.DialContext(ctx, "tcp", addr)
		if err != nil {
			return err
		}
		client, err = smtp.NewClient(conn, host)
		if err != nil {
			_ = conn.Close()
			return err
		}
		if useTLS {
			if ok, _ := client.Extension("STARTTLS"); ok {
				if err := client.StartTLS(&tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}); err != nil {
					_ = client.Close()
					return err
				}
			}
		}
	}
	defer client.Close()

	if strings.TrimSpace(cfg.SmtpUser) != "" && secret != "" {
		auth := smtp.PlainAuth("", cfg.SmtpUser, secret, host)
		if err := client.Auth(auth); err != nil {
			return err
		}
	}
	if err := client.Mail(from); err != nil {
		return err
	}
	for _, rcpt := range toList {
		if err := client.Rcpt(rcpt); err != nil {
			return err
		}
	}
	w, err := client.Data()
	if err != nil {
		return err
	}
	var msg strings.Builder
	fmt.Fprintf(&msg, "From: %s\r\n", sanitizeHeader(from))
	fmt.Fprintf(&msg, "To: %s\r\n", sanitizeHeader(strings.Join(toList, ", ")))
	fmt.Fprintf(&msg, "Subject: %s\r\n", sanitizeHeader(title))
	msg.WriteString("MIME-Version: 1.0\r\n")
	msg.WriteString("Content-Type: text/plain; charset=UTF-8\r\n\r\n")
	fmt.Fprintf(&msg, "%s\r\n\r\n批处理: %s\r\n运行 ID: %s\r\n状态: %s\r\n\r\n步骤明细:\r\n", body, batch.Name, runID, finalState)
	for i, sr := range stepResults {
		fmt.Fprintf(&msg, "%d. [%s] %s (%s) - %s\r\n", i+1, sr.State, firstNonEmpty(sr.StepName, sr.StepID), sr.Kind, sqlutil.RedactSQL(sr.Message))
	}
	if _, err := io.WriteString(w, msg.String()); err != nil {
		_ = w.Close()
		return err
	}
	if err := w.Close(); err != nil {
		return err
	}
	return client.Quit()
}

func sanitizeHeader(s string) string {
	return strings.NewReplacer("\r", "", "\n", "").Replace(s)
}
