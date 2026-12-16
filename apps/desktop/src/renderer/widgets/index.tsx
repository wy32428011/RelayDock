import { FileCode2, FolderOpen } from 'lucide-react';
import type { AppEntry, Bridge, DbJobSummary, Host, Task, Theme } from '@relaydock/protocol';
import { DeployWorkspace } from './deploy-workspace';
import { FileWorkspace } from './file-workspace';
import { HistoryWorkspace } from './history-workspace';
import { ImageWorkspace } from './image-workspace';
import { ResourceWorkspace } from './resource-workspace';
import { SettingsWorkspace } from './settings-workspace';
import { Card, PaneHeading, TargetRequired, canConnect } from './ui';
import './widgets.css';

export interface WorkspacePaneProps {
  pane: 'files' | 'scripts' | 'images' | 'resources' | 'history' | 'deploy' | 'settings';
  api: Bridge;
  host?: Host;
  hosts?: Host[];
  initialFilePath?: string;
  onOpenDeploy?: () => void;
  onOpenDbProfile?: (profileId: string) => void;
  onOpenDbWorkspaceSync?: (section?: 'rdws' | 'ncx' | 'sync') => void;
  tasks: Task[];
  dbJobs?: DbJobSummary[];
  catalog: AppEntry[];
  onTheme: (theme: Theme) => void;
  onImport?: () => void;
}

const remotePanes = {
  files: { title: '远程文件', icon: FolderOpen },
  scripts: { title: '脚本与配置', icon: FileCode2 },
};

export function WorkspacePane({ pane, api, host, hosts, initialFilePath, onOpenDeploy, onOpenDbProfile, onOpenDbWorkspaceSync, tasks, dbJobs, catalog, onTheme, onImport }: WorkspacePaneProps) {
  // Re-key remote state even when an existing host is edited in place.
  const hostScope = host ? JSON.stringify([host.id, host.address, host.port, host.username, host.auth, host.fingerprint, host.credentialReady]) : '';
  if ((pane === 'files' || pane === 'scripts') && !canConnect(host)) {
    const { title, icon: Icon } = remotePanes[pane];
    return <section className="rd-widgets">
      <PaneHeading title={title} description="仅对所选并已验证的目标提供远程操作。" icon={<Icon size={25} />} host={host} />
      <Card title="目标主机"><TargetRequired host={host} /></Card>
    </section>;
  }
  return <section className="rd-widgets">
    {(pane === 'files' || pane === 'scripts') && canConnect(host) && <FileWorkspace key={`${pane}:${hostScope}:${initialFilePath ?? ''}`} api={api} host={host} mode={pane} initialPath={initialFilePath} />}
    {pane === 'images' && <ImageWorkspace api={api} hosts={hosts ?? []} onOpenDeploy={onOpenDeploy} />}
    {pane === 'resources' && <ResourceWorkspace api={api} host={host} catalog={catalog} />}
    {pane === 'history' && <HistoryWorkspace api={api} host={host} tasks={tasks} dbJobs={dbJobs} catalog={catalog} />}
    {pane === 'deploy' && <DeployWorkspace key={hostScope} api={api} host={host} onOpenDbProfile={onOpenDbProfile} />}
    {pane === 'settings' && <SettingsWorkspace api={api} onTheme={onTheme} onImport={onImport} onOpenDbWorkspaceSync={onOpenDbWorkspaceSync} />}
  </section>;
}
