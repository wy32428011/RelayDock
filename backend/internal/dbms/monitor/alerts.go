package monitor

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// ListAlertRules returns saved monitor alert rules (scoped to connectionId + global rules when non-empty).
func (s *Service) ListAlertRules(ctx context.Context, connectionID string) ([]state.DbMonitorAlertRule, error) {
	return s.store.ListDbMonitorAlertRules(ctx, connectionID)
}

// SaveAlertRule creates or updates a monitor alert rule.
func (s *Service) SaveAlertRule(ctx context.Context, draft state.DbMonitorAlertRuleDraft) (state.DbMonitorAlertRule, error) {
	return s.store.SaveDbMonitorAlertRule(ctx, draft)
}

// DeleteAlertRule deletes a monitor alert rule and clears its cooldown state.
func (s *Service) DeleteAlertRule(ctx context.Context, id string) (bool, error) {
	deleted, err := s.store.DeleteDbMonitorAlertRule(ctx, id)
	if err != nil {
		return false, err
	}
	if deleted {
		prefix := strings.TrimSpace(id) + ":"
		s.alertMu.Lock()
		for k := range s.alertLastFired {
			if strings.HasPrefix(k, prefix) {
				delete(s.alertLastFired, k)
			}
		}
		s.alertMu.Unlock()
	}
	return deleted, nil
}

func (s *Service) nowUTC() time.Time {
	if s.nowFn != nil {
		return s.nowFn().UTC()
	}
	return time.Now().UTC()
}

// EvaluateMetrics evaluates all enabled alert rules for a metrics snapshot, emits 'db.monitor.alert'
// events when thresholds are breached (respecting cooldownSec), and asynchronously delivers any
// configured webhook notification without blocking the monitor polling loop.
func (s *Service) EvaluateMetrics(ctx context.Context, sessionID string, nextSeq func() int64, metrics MetricsEventData) []AlertEventData {
	if s == nil || s.store == nil || metrics.ConnectionID == "" {
		return nil
	}
	rules, err := s.store.ListDbMonitorAlertRules(ctx, metrics.ConnectionID)
	if err != nil || len(rules) == 0 {
		return nil
	}

	now := s.nowUTC()
	triggeredAt := now.Format(time.RFC3339)
	var fired []AlertEventData

	for _, rule := range rules {
		if !rule.Enabled {
			continue
		}
		val, ok := extractAlertMetricValue(metrics, rule.Metric)
		if !ok {
			continue
		}
		if !evalAlertOperator(val, rule.Operator, rule.Threshold) {
			continue
		}

		coolKey := rule.ID + ":" + metrics.ConnectionID
		if !s.tryAcquireAlertCooldown(coolKey, rule.CooldownSec, now) {
			continue
		}

		alert := AlertEventData{
			RuleID:       rule.ID,
			RuleName:     rule.Name,
			ConnectionID: metrics.ConnectionID,
			Metric:       rule.Metric,
			Value:        math.Round(val*1000) / 1000,
			Threshold:    rule.Threshold,
			Operator:     rule.Operator,
			Message:      formatAlertMessage(rule, val),
			TriggeredAt:  triggeredAt,
		}
		fired = append(fired, alert)

		var seq int64
		if nextSeq != nil {
			seq = nextSeq()
		}
		s.emitter.EmitBounded(rpc.Event{
			Topic:     "db.monitor.alert",
			SessionID: sessionID,
			Seq:       seq,
			Data:      alert,
		})

		if wh := strings.TrimSpace(rule.WebhookURL); wh != "" {
			s.dispatchAlertWebhookAsync(wh, alert)
		}
	}
	return fired
}

func (s *Service) evaluateAlerts(ctx context.Context, sub *subscription, metrics MetricsEventData) {
	if sub == nil {
		return
	}
	s.EvaluateMetrics(ctx, sub.sessionID, func() int64 { return sub.seq.Add(1) }, metrics)
}

func (s *Service) tryAcquireAlertCooldown(key string, cooldownSec int, now time.Time) bool {
	s.alertMu.Lock()
	defer s.alertMu.Unlock()
	if s.alertLastFired == nil {
		s.alertLastFired = make(map[string]time.Time)
	}
	if cooldownSec > 0 {
		if last, ok := s.alertLastFired[key]; ok {
			if now.Sub(last) < time.Duration(cooldownSec)*time.Second {
				return false
			}
		}
	}
	s.alertLastFired[key] = now
	return true
}

func (s *Service) dispatchAlertWebhookAsync(webhookURL string, alert AlertEventData) {
	if s.lifeCtx == nil || s.lifeCtx.Err() != nil {
		return
	}
	select {
	case s.webhookSem <- struct{}{}:
	default:
		// Drop excess concurrent webhook bursts to keep monitor loop non-blocking.
		return
	}
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer func() { <-s.webhookSem }()

		payload, err := json.Marshal(map[string]any{
			"event": "db.monitor.alert",
			"alert": alert,
		})
		if err != nil {
			return
		}
		reqCtx, cancel := context.WithTimeout(s.lifeCtx, 5*time.Second)
		defer cancel()

		req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, webhookURL, bytes.NewReader(payload))
		if err != nil {
			return
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "RelayDock-Monitor-Alert/1.0")

		client := s.webhookClient
		if client == nil {
			client = &http.Client{Timeout: 5 * time.Second}
		}
		resp, err := client.Do(req)
		if err != nil {
			return
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
}

func extractAlertMetricValue(m MetricsEventData, metric string) (float64, bool) {
	switch metric {
	case state.DbMonitorAlertMetricCPUPct:
		if m.Extra != nil {
			if v, ok := parseFloatAny(m.Extra["cpuPct"]); ok {
				return v, true
			}
			if v, ok := parseFloatAny(m.Extra["cpu_pct"]); ok {
				return v, true
			}
		}
		return 0, false

	case state.DbMonitorAlertMetricQPS:
		if m.QPS == nil {
			return 0, false
		}
		return *m.QPS, true

	case state.DbMonitorAlertMetricConnectionsActive:
		return float64(m.ConnectionsActive), true

	case state.DbMonitorAlertMetricConnectionsUsagePct:
		if m.ConnectionsMax == nil || *m.ConnectionsMax <= 0 {
			return 0, false
		}
		pct := (float64(m.ConnectionsActive) / float64(*m.ConnectionsMax)) * 100.0
		return math.Round(pct*100) / 100, true

	case state.DbMonitorAlertMetricBufferHitPct:
		if m.CacheHitRatio == nil {
			return 0, false
		}
		ratio := *m.CacheHitRatio
		if ratio >= 0 && ratio <= 1.0 {
			ratio *= 100.0
		}
		return math.Round(ratio*100) / 100, true

	case state.DbMonitorAlertMetricReplicationLagSec:
		if m.ReplicationLagSec == nil {
			return 0, false
		}
		return *m.ReplicationLagSec, true

	case state.DbMonitorAlertMetricSlowQueries:
		if m.SlowQueries == nil {
			return 0, false
		}
		return float64(*m.SlowQueries), true

	case state.DbMonitorAlertMetricLockWaits:
		if m.Extra != nil {
			if v, ok := parseFloatAny(m.Extra["lockWaits"]); ok {
				return v, true
			}
			if v, ok := parseFloatAny(m.Extra["lock_waits"]); ok {
				return v, true
			}
		}
		return 0, false

	case state.DbMonitorAlertMetricMemoryUsedMB:
		if m.MemoryUsedBytes == nil {
			return 0, false
		}
		mb := float64(*m.MemoryUsedBytes) / (1024.0 * 1024.0)
		return math.Round(mb*100) / 100, true

	default:
		return 0, false
	}
}

func evalAlertOperator(val float64, op string, threshold float64) bool {
	if math.IsNaN(val) || math.IsInf(val, 0) || math.IsNaN(threshold) || math.IsInf(threshold, 0) {
		return false
	}
	switch op {
	case state.DbMonitorAlertOpGT:
		return val > threshold
	case state.DbMonitorAlertOpGTE:
		return val >= threshold
	case state.DbMonitorAlertOpLT:
		return val < threshold
	case state.DbMonitorAlertOpLTE:
		return val <= threshold
	case state.DbMonitorAlertOpEQ:
		return math.Abs(val-threshold) <= 1e-9
	default:
		return false
	}
}

func formatAlertMessage(rule state.DbMonitorAlertRule, val float64) string {
	label, unit := alertMetricDisplay(rule.Metric)
	return fmt.Sprintf("%s %.2f%s %s %.2f%s 阈值（规则：%s）", label, val, unit, rule.Operator, rule.Threshold, unit, rule.Name)
}

func alertMetricDisplay(metric string) (label, unit string) {
	switch metric {
	case state.DbMonitorAlertMetricCPUPct:
		return "CPU 使用率", "%"
	case state.DbMonitorAlertMetricQPS:
		return "每秒查询数 QPS", ""
	case state.DbMonitorAlertMetricConnectionsActive:
		return "活跃连接数", ""
	case state.DbMonitorAlertMetricConnectionsUsagePct:
		return "连接使用率", "%"
	case state.DbMonitorAlertMetricBufferHitPct:
		return "缓冲池命中率", "%"
	case state.DbMonitorAlertMetricReplicationLagSec:
		return "主从复制延迟", "s"
	case state.DbMonitorAlertMetricSlowQueries:
		return "慢查询数", ""
	case state.DbMonitorAlertMetricLockWaits:
		return "锁等待数", ""
	case state.DbMonitorAlertMetricMemoryUsedMB:
		return "内存占用", "MB"
	default:
		return metric, ""
	}
}
