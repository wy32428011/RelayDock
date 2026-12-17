import type { CSSProperties, ReactNode } from 'react';
import {
  Archive,
  Clock3,
  Code2,
  CodeXml,
  Database,
  Eye,
  Files,
  Layers,
  LayoutPanelTop,
  ListTodo,
  Network,
  Package,
  Server,
  Settings2,
  Sparkles,
  Table2,
  Terminal,
  Workflow,
} from 'lucide-react';
import type { DbEngine, DbObjectKind } from '@relaydock/protocol';

export interface JewelStyle {
  bg: string;
  glow: string;
  border: string;
}

export function JewelBadge({
  bg,
  glow,
  size = 32,
  radius = 9,
  className = '',
  children,
}: {
  bg: string;
  glow: string;
  size?: number;
  radius?: number;
  className?: string;
  children: ReactNode;
}) {
  const style = {
    width: size,
    height: size,
    borderRadius: radius,
    background: bg,
    '--jewel-glow': glow,
  } as CSSProperties;

  return (
    <span className={`rd-jewel ${className}`} style={style} aria-hidden="true">
      {children}
    </span>
  );
}

/* ============================================================
   Navigation & Mode Semantic Colors
   ============================================================ */
export const NAV_JEWEL_STYLES: Record<string, JewelStyle> = {
  overview: { bg: 'linear-gradient(135deg, #38bdf8, #6366f1)', glow: 'rgba(56, 189, 248, 0.5)', border: 'rgba(56, 189, 248, 0.45)' },
  files: { bg: 'linear-gradient(135deg, #fbbf24, #f97316)', glow: 'rgba(249, 115, 22, 0.5)', border: 'rgba(251, 191, 36, 0.45)' },
  scripts: { bg: 'linear-gradient(135deg, #a855f7, #ec4899)', glow: 'rgba(168, 85, 247, 0.5)', border: 'rgba(192, 132, 252, 0.45)' },
  deploy: { bg: 'linear-gradient(135deg, #34d399, #06b6d4)', glow: 'rgba(52, 211, 153, 0.5)', border: 'rgba(52, 211, 153, 0.45)' },
  terminal: { bg: 'linear-gradient(135deg, #10b981, #14b8a6)', glow: 'rgba(16, 185, 129, 0.52)', border: 'rgba(52, 211, 153, 0.45)' },
  database: { bg: 'linear-gradient(135deg, #fb7185, #e11d48)', glow: 'rgba(244, 63, 94, 0.52)', border: 'rgba(251, 113, 133, 0.45)' },
  images: { bg: 'linear-gradient(135deg, #06b6d4, #2563eb)', glow: 'rgba(6, 182, 212, 0.5)', border: 'rgba(34, 211, 238, 0.45)' },
  resources: { bg: 'linear-gradient(135deg, #f59e0b, #ea580c)', glow: 'rgba(245, 158, 11, 0.5)', border: 'rgba(251, 191, 36, 0.45)' },
  history: { bg: 'linear-gradient(135deg, #8b5cf6, #ec4899)', glow: 'rgba(139, 92, 246, 0.5)', border: 'rgba(167, 139, 250, 0.45)' },
  settings: { bg: 'linear-gradient(135deg, #64748b, #0ea5e9)', glow: 'rgba(14, 165, 233, 0.42)', border: 'rgba(56, 189, 248, 0.4)' },
  hosts: { bg: 'linear-gradient(135deg, #0ea5e9, #2563eb)', glow: 'rgba(37, 99, 235, 0.5)', border: 'rgba(56, 189, 248, 0.45)' },
  tasks: { bg: 'linear-gradient(135deg, #f59e0b, #ec4899)', glow: 'rgba(236, 72, 153, 0.5)', border: 'rgba(244, 114, 182, 0.45)' },
  route: { bg: 'linear-gradient(135deg, #06b6d4, #6366f1)', glow: 'rgba(6, 182, 212, 0.5)', border: 'rgba(56, 189, 248, 0.45)' },
};

export function NavJewelIcon({ id, size = 24 }: { id: string; size?: number }) {
  const style = NAV_JEWEL_STYLES[id] ?? NAV_JEWEL_STYLES.overview;
  const iconSize = Math.round(size * 0.56);
  let glyph: ReactNode;
  switch (id) {
    case 'files': glyph = <Files size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'scripts': glyph = <CodeXml size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'deploy': glyph = <Workflow size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'terminal': glyph = <Terminal size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'database': glyph = <Database size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'images': glyph = <Package size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'resources': glyph = <Archive size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'history': glyph = <Clock3 size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'settings': glyph = <Settings2 size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'hosts': glyph = <Server size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'tasks': glyph = <ListTodo size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    case 'route': glyph = <Network size={iconSize} color="#fff" strokeWidth={2.15} />; break;
    default: glyph = <LayoutPanelTop size={iconSize} color="#fff" strokeWidth={2.15} />; break;
  }
  return (
    <JewelBadge bg={style.bg} glow={style.glow} size={size} radius={Math.max(6, Math.round(size * 0.28))}>
      {glyph}
    </JewelBadge>
  );
}

/* ============================================================
   Operating System Colorful Badge
   ============================================================ */
export function OsJewelIcon({ os, size = 28 }: { os?: string; size?: number }) {
  const lower = (os ?? '').toLowerCase();
  const isWin = lower.includes('win');
  const isUbuntu = lower.includes('ubuntu');
  const isDebian = lower.includes('debian');
  const isCentos = lower.includes('centos') || lower.includes('rhel') || lower.includes('rocky') || lower.includes('alma') || lower.includes('kylin') || lower.includes('euler');
  const isMac = lower.includes('mac') || lower.includes('darwin');

  const meta = isWin
    ? { bg: 'linear-gradient(135deg, #0ea5e9, #2563eb)', glow: 'rgba(14, 165, 233, 0.5)' }
    : isUbuntu
      ? { bg: 'linear-gradient(135deg, #f97316, #ea580c)', glow: 'rgba(249, 115, 22, 0.5)' }
      : isDebian
        ? { bg: 'linear-gradient(135deg, #ec4899, #be123c)', glow: 'rgba(236, 72, 153, 0.5)' }
        : isCentos
          ? { bg: 'linear-gradient(135deg, #8b5cf6, #6366f1)', glow: 'rgba(139, 92, 246, 0.5)' }
          : isMac
            ? { bg: 'linear-gradient(135deg, #64748b, #334155)', glow: 'rgba(100, 116, 139, 0.45)' }
            : { bg: 'linear-gradient(135deg, #10b981, #0ea5e9)', glow: 'rgba(16, 185, 129, 0.45)' };

  const svgSize = Math.round(size * 0.56);

  return (
    <JewelBadge bg={meta.bg} glow={meta.glow} size={size} radius={Math.max(7, Math.round(size * 0.28))}>
      {isWin ? (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="#fff">
          <path d="M3 5.5 10.5 4.5v7H3v-6zm8.5-1.1L21 3v8.5h-9.5V4.4zM3 12.5h7.5v7L3 18.5v-6zm8.5 0H21V21l-9.5-1.4v-7.1z" />
        </svg>
      ) : (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2">
          <circle cx="12" cy="12" r="7" />
          <circle cx="12" cy="5" r="1.6" fill="#fff" />
          <circle cx="6.2" cy="15.5" r="1.6" fill="#fff" />
          <circle cx="17.8" cy="15.5" r="1.6" fill="#fff" />
        </svg>
      )}
    </JewelBadge>
  );
}

/* ============================================================
   Middleware & Database Engine Multi-Color SVG Badges
   ============================================================ */
function resolveBrandKey(id: string): string {
  const lower = id.toLowerCase();
  if (lower.startsWith('jdk') || lower.includes('java')) return 'jdk';
  if (lower.includes('mariadb')) return 'mariadb';
  if (lower.includes('mysql') || lower.includes('tidb') || lower.includes('oceanbase') || lower.includes('polardb') || lower.includes('doris') || lower.includes('starrocks')) return 'mysql';
  if (lower.includes('postgres') || lower.includes('pg') || lower.includes('kingbase') || lower.includes('opengauss') || lower.includes('gauss') || lower.includes('greenplum')) return 'postgresql';
  if (lower.includes('redis') || lower.includes('valkey')) return 'redis';
  if (lower.includes('mongo')) return 'mongodb';
  if (lower.includes('elastic') || lower.includes('opensearch') || lower === 'es') return 'elasticsearch';
  if (lower.includes('nginx')) return 'nginx';
  if (lower.includes('docker')) return 'docker';
  if (lower.includes('rabbit')) return 'rabbitmq';
  if (lower.includes('mosquitto') || lower.includes('mqtt')) return 'mosquitto';
  if (lower.includes('consul')) return 'consul';
  if (lower.includes('traefik')) return 'traefik';
  if (lower.includes('sqlite')) return 'sqlite';
  if (lower.includes('mssql') || lower.includes('sqlserver')) return 'mssql';
  if (lower.includes('oracle') || lower.includes('dm')) return 'oracle';
  if (lower.includes('clickhouse')) return 'clickhouse';
  return 'generic';
}

export const BRAND_STYLES: Record<string, JewelStyle> = {
  mysql: { bg: 'linear-gradient(135deg, #0284c7 0%, #0369a1 55%, #f59e0b 125%)', glow: 'rgba(14, 165, 233, 0.5)', border: 'rgba(56, 189, 248, 0.46)' },
  mariadb: { bg: 'linear-gradient(135deg, #1d4ed8 0%, #4338ca 60%, #fb7185 130%)', glow: 'rgba(99, 102, 241, 0.5)', border: 'rgba(129, 140, 248, 0.46)' },
  postgresql: { bg: 'linear-gradient(135deg, #3b82f6 0%, #1d4ed8 55%, #818cf8 125%)', glow: 'rgba(59, 130, 246, 0.54)', border: 'rgba(96, 165, 250, 0.48)' },
  redis: { bg: 'linear-gradient(135deg, #ef4444 0%, #dc2626 55%, #fb923c 125%)', glow: 'rgba(239, 68, 68, 0.54)', border: 'rgba(248, 113, 113, 0.48)' },
  mongodb: { bg: 'linear-gradient(135deg, #16a34a 0%, #15803d 55%, #84cc16 125%)', glow: 'rgba(34, 197, 94, 0.54)', border: 'rgba(74, 222, 128, 0.48)' },
  elasticsearch: { bg: 'linear-gradient(135deg, #06b6d4 0%, #eab308 55%, #ec4899 125%)', glow: 'rgba(6, 182, 212, 0.52)', border: 'rgba(34, 211, 238, 0.48)' },
  nginx: { bg: 'linear-gradient(135deg, #10b981 0%, #059669 60%, #2dd4bf 125%)', glow: 'rgba(16, 185, 129, 0.54)', border: 'rgba(52, 211, 153, 0.48)' },
  docker: { bg: 'linear-gradient(135deg, #2563eb 0%, #0284c7 55%, #22d3ee 125%)', glow: 'rgba(37, 99, 235, 0.54)', border: 'rgba(56, 189, 248, 0.5)' },
  rabbitmq: { bg: 'linear-gradient(135deg, #f97316 0%, #ea580c 60%, #facc15 130%)', glow: 'rgba(249, 115, 22, 0.54)', border: 'rgba(251, 146, 60, 0.48)' },
  mosquitto: { bg: 'linear-gradient(135deg, #7c3aed 0%, #9333ea 55%, #38bdf8 130%)', glow: 'rgba(139, 92, 246, 0.54)', border: 'rgba(167, 139, 250, 0.48)' },
  consul: { bg: 'linear-gradient(135deg, #ec4899 0%, #db2777 55%, #a855f7 125%)', glow: 'rgba(236, 72, 153, 0.54)', border: 'rgba(244, 114, 182, 0.48)' },
  traefik: { bg: 'linear-gradient(135deg, #0ea5e9 0%, #2563eb 60%, #34d399 130%)', glow: 'rgba(14, 165, 233, 0.52)', border: 'rgba(56, 189, 248, 0.48)' },
  jdk: { bg: 'linear-gradient(135deg, #f97316 0%, #e11d48 60%, #3b82f6 130%)', glow: 'rgba(249, 115, 22, 0.52)', border: 'rgba(251, 146, 60, 0.48)' },
  sqlite: { bg: 'linear-gradient(135deg, #0284c7 0%, #06b6d4 60%, #a5f3fc 135%)', glow: 'rgba(6, 182, 212, 0.48)', border: 'rgba(56, 189, 248, 0.45)' },
  mssql: { bg: 'linear-gradient(135deg, #e11d48 0%, #9f1239 60%, #fb7185 130%)', glow: 'rgba(225, 29, 72, 0.52)', border: 'rgba(251, 113, 133, 0.48)' },
  oracle: { bg: 'linear-gradient(135deg, #dc2626 0%, #b91c1c 60%, #f59e0b 130%)', glow: 'rgba(220, 38, 38, 0.52)', border: 'rgba(248, 113, 113, 0.48)' },
  clickhouse: { bg: 'linear-gradient(135deg, #eab308 0%, #f59e0b 55%, #ef4444 130%)', glow: 'rgba(234, 179, 8, 0.52)', border: 'rgba(250, 204, 21, 0.48)' },
  generic: { bg: 'linear-gradient(135deg, #6366f1 0%, #38bdf8 100%)', glow: 'rgba(99, 102, 241, 0.48)', border: 'rgba(129, 140, 248, 0.45)' },
};

export function getBrandStyle(id: string): JewelStyle {
  return BRAND_STYLES[resolveBrandKey(id)] ?? BRAND_STYLES.generic;
}

function renderBrandSvg(key: string, svgSize: number): ReactNode {
  switch (key) {
    case 'mysql':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <ellipse cx="12" cy="6.5" rx="7" ry="2.8" fill="#bae6fd" fillOpacity="0.32" stroke="#fff" strokeWidth="1.65" />
          <path d="M5 6.5v11c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-11" stroke="#fff" strokeWidth="1.65" />
          <path d="M5 12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8" stroke="#fde68a" strokeWidth="1.65" />
          <circle cx="16.5" cy="16.5" r="2.2" fill="#fbbf24" />
        </svg>
      );
    case 'mariadb':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <path d="M4 15.5c2.2-4.5 5.4-7 9.5-7 2.5 0 4.5 1.1 6.5 3.5-1.5 3.2-4.8 5.5-9 5.5-2.8 0-5.2-.7-7-2z" fill="#fff" fillOpacity="0.22" stroke="#fff" strokeWidth="1.65" strokeLinejoin="round" />
          <circle cx="14.5" cy="11.5" r="1.4" fill="#fda4af" />
          <path d="M6 17.5c2.5 1.2 6.5 1.5 12 0" stroke="#93c5fd" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      );
    case 'redis':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <polygon points="12,3.5 20,7.5 12,11.5 4,7.5" fill="#fff" fillOpacity="0.32" stroke="#fff" strokeWidth="1.55" strokeLinejoin="round" />
          <polyline points="4,12 12,16 20,12" stroke="#fecaca" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
          <polyline points="4,16.5 12,20.5 20,16.5" stroke="#fde68a" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'nginx':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <polygon points="12,2.8 19.8,7.3 19.8,16.7 12,21.2 4.2,16.7 4.2,7.3" fill="#fff" fillOpacity="0.18" stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
          <path d="M9 15.5v-7l6 7v-7" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'elasticsearch':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <circle cx="11" cy="11" r="6.5" fill="#fff" fillOpacity="0.2" stroke="#fff" strokeWidth="1.75" />
          <path d="M7.5 9h7M7.5 12.5h5" stroke="#fef08a" strokeWidth="1.7" strokeLinecap="round" />
          <line x1="16" y1="16" x2="20" y2="20" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );
    case 'rabbitmq':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <rect x="4.5" y="10" width="15" height="9.5" rx="2.5" fill="#fff" fillOpacity="0.24" stroke="#fff" strokeWidth="1.6" />
          <path d="M7.5 10V5.2a1.2 1.2 0 0 1 2.4 0V10M12.5 10V5.2a1.2 1.2 0 0 1 2.4 0V10" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" />
          <rect x="13.5" y="13.2" width="3" height="3" rx="0.8" fill="#fef08a" />
        </svg>
      );
    case 'mosquitto':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <circle cx="7" cy="17" r="2.2" fill="#fde047" />
          <path d="M7 11a6 6 0 0 1 6 6" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M7 6.5a10.5 10.5 0 0 1 10.5 10.5" stroke="#bae6fd" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'consul':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <circle cx="10.5" cy="12" r="4.5" stroke="#fff" strokeWidth="1.8" strokeDasharray="18 7" />
          <circle cx="10.5" cy="12" r="1.8" fill="#fde68a" />
          <circle cx="17.5" cy="9" r="1.4" fill="#fff" />
          <circle cx="18.5" cy="12" r="1.4" fill="#fbcfe8" />
          <circle cx="17.5" cy="15" r="1.4" fill="#fff" />
        </svg>
      );
    case 'traefik':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <path d="M4 17l5-5 3 3 8-8" stroke="#fff" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          <polyline points="15 7 20 7 20 12" stroke="#a7f3d0" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case 'docker':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <rect x="5" y="9" width="3.5" height="3" rx="0.6" fill="#fff" />
          <rect x="9.5" y="9" width="3.5" height="3" rx="0.6" fill="#bae6fd" />
          <rect x="14" y="9" width="3.5" height="3" rx="0.6" fill="#fff" />
          <rect x="9.5" y="5.2" width="3.5" height="3" rx="0.6" fill="#fde68a" />
          <path d="M3.5 13.5h15.5c.8 0 1.5.5 1.5 1.3 0 2.5-2.6 4.7-7.8 4.7-5 0-8.2-2-9.2-5.2a.7.7 0 0 1 .7-.8z" fill="#fff" fillOpacity="0.28" stroke="#fff" strokeWidth="1.4" />
        </svg>
      );
    case 'postgresql':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <path d="M6.5 9.5C6.5 6.5 9 4.5 12 4.5s5.5 2 5.5 5v4.5c0 2.5-1.5 4.8-3.8 5.4" stroke="#fff" strokeWidth="1.75" strokeLinecap="round" />
          <circle cx="9.8" cy="10" r="1.25" fill="#fde047" />
          <path d="M12 13v5.5c0 1.2.9 2 2 2" stroke="#bfdbfe" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      );
    case 'mongodb':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <path d="M12 3.5c3.8 3.2 5.5 6.8 5.5 10.2 0 3.2-2.2 5.5-5.5 6.8-3.3-1.3-5.5-3.6-5.5-6.8 0-3.4 1.7-7 5.5-10.2z" fill="#fff" fillOpacity="0.25" stroke="#fff" strokeWidth="1.65" strokeLinejoin="round" />
          <line x1="12" y1="8.5" x2="12" y2="20.5" stroke="#dcfce7" strokeWidth="1.65" strokeLinecap="round" />
        </svg>
      );
    case 'jdk':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <path d="M6 10h9v4.5a4.5 4.5 0 0 1-9 0V10z" fill="#fff" fillOpacity="0.25" stroke="#fff" strokeWidth="1.65" />
          <path d="M15 11h2a2 2 0 0 1 0 4h-2" stroke="#fff" strokeWidth="1.65" />
          <path d="M8.5 7c0-1.5 1.5-1.5 1.5-3M12 7c0-1.5 1.5-1.5 1.5-3" stroke="#fde047" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
    case 'clickhouse':
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <rect x="4" y="5" width="2.8" height="14" rx="1" fill="#fff" />
          <rect x="8.8" y="5" width="2.8" height="14" rx="1" fill="#fef08a" />
          <rect x="13.6" y="5" width="2.8" height="14" rx="1" fill="#fff" />
          <rect x="18.4" y="9" width="2.4" height="6" rx="1" fill="#fecaca" />
        </svg>
      );
    default:
      return (
        <svg width={svgSize} height={svgSize} viewBox="0 0 24 24" fill="none">
          <ellipse cx="12" cy="6.5" rx="7" ry="2.8" fill="#fff" fillOpacity="0.26" stroke="#fff" strokeWidth="1.65" />
          <path d="M5 6.5v11c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8v-11" stroke="#fff" strokeWidth="1.65" />
          <path d="M5 12c0 1.55 3.13 2.8 7 2.8s7-1.25 7-2.8" stroke="#bae6fd" strokeWidth="1.6" />
        </svg>
      );
  }
}

export function AppJewelIcon({
  appId,
  size = 36,
  className = '',
}: {
  appId: string;
  size?: number;
  className?: string;
}) {
  const key = resolveBrandKey(appId);
  const style = BRAND_STYLES[key] ?? BRAND_STYLES.generic;
  return (
    <JewelBadge
      bg={style.bg}
      glow={style.glow}
      size={size}
      radius={Math.max(7, Math.round(size * 0.27))}
      className={className}
    >
      {renderBrandSvg(key, Math.round(size * 0.58))}
    </JewelBadge>
  );
}

export function DbEngineJewelIcon({
  engine,
  size = 24,
  className = '',
}: {
  engine: DbEngine | string;
  size?: number;
  className?: string;
}) {
  return <AppJewelIcon appId={engine} size={size} className={className} />;
}

export function DbObjectKindBadge({ kind, size = 14 }: { kind: DbObjectKind; size?: number }) {
  const tone =
    kind === 'table'
      ? { color: '#38bdf8', bg: 'rgba(56, 189, 248, 0.16)' }
      : kind === 'view'
        ? { color: '#a855f7', bg: 'rgba(168, 85, 247, 0.16)' }
        : kind === 'materialized_view' || kind === 'collection'
          ? { color: '#14b8a6', bg: 'rgba(20, 184, 166, 0.16)' }
          : kind === 'function' || kind === 'procedure'
            ? { color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.16)' }
            : kind === 'event'
              ? { color: '#ec4899', bg: 'rgba(236, 72, 153, 0.16)' }
              : { color: '#60a5fa', bg: 'rgba(96, 165, 250, 0.16)' };

  const glyph =
    kind === 'table' ? (
      <Table2 size={size} aria-hidden="true" />
    ) : kind === 'view' ? (
      <Eye size={size} aria-hidden="true" />
    ) : kind === 'materialized_view' || kind === 'collection' ? (
      <Layers size={size} aria-hidden="true" />
    ) : kind === 'function' || kind === 'procedure' ? (
      <Code2 size={size} aria-hidden="true" />
    ) : kind === 'event' ? (
      <Sparkles size={size} aria-hidden="true" />
    ) : (
      <Database size={size} aria-hidden="true" />
    );

  return (
    <span
      className="db-obj-kind-chip"
      style={{ color: tone.color, background: tone.bg }}
      aria-hidden="true"
    >
      {glyph}
    </span>
  );
}
