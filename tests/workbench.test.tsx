import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { AppEntry, Bridge, Host, Settings } from '@relaydock/protocol';
import type { TerminalPaneProps } from '../apps/desktop/src/renderer/widgets/terminal';
import { App } from '../apps/desktop/src/renderer/App';
import { HostDialog } from '../apps/desktop/src/renderer/hosts';
import { Catalog } from '../apps/desktop/src/renderer/overview';

const terminalSpy = vi.hoisted(() => ({
  mounts: 0,
  unmounts: 0,
  latestProps: undefined as TerminalPaneProps | undefined,
  visibleHistory: [] as Array<boolean | undefined>,
  reset() {
    this.mounts = 0;
    this.unmounts = 0;
    this.latestProps = undefined;
    this.visibleHistory = [];
  },
}));

vi.mock('../apps/desktop/src/renderer/widgets/terminal', () => ({
  TerminalPane: function MockTerminalPane(props: TerminalPaneProps) {
    useEffect(() => {
      terminalSpy.mounts += 1;
      return () => { terminalSpy.unmounts += 1; };
    }, []);
    useEffect(() => {
      terminalSpy.latestProps = props;
      terminalSpy.visibleHistory.push(props.visible);
    });
    return <section data-testid="mock-terminal-pane" data-visible={String(props.visible)}>
      <h2>远程终端</h2>
      <p data-testid="mock-terminal-req">{props.openRequest ? `${props.openRequest.hostId}:${props.openRequest.nonce}:${String(props.openRequest.forceNew)}:${String(props.openRequest.autoConnect)}` : 'none'}</p>
      <button type="button" onClick={() => props.onSummaryChange?.({ total: 2, connected: 1, connecting: 0 })}>上报双会话</button>
      {props.hosts[0] && <button type="button" onClick={() => props.onEditHost?.(props.hosts[0])}>编辑首台主机</button>}
    </section>;
  },
}));

const host: Host = {id:'host-1',name:'合成远端',address:'test.invalid',port:22,username:'tester',group:'验证',auth:'password',os:'ubuntu',osVersion:'24.04',arch:'amd64',fingerprint:'SHA256:fixture',credentialReady:true};
const secondHost: Host = {id:'host-2',name:'节点 B',address:'node-b.invalid',port:22,username:'ops',group:'验证',auth:'password',os:'ubuntu',osVersion:'24.04',arch:'arm64',fingerprint:'SHA256:fixture-b',credentialReady:true};
const redis: AppEntry = {id:'redis',label:'Redis',description:'键值存储',category:'cache',versions:['7.2.3'],params:[],platforms:['ubuntu'],supportsOnline:false};
const defaultSettings: Settings = {theme:'dark',connectionTimeoutSeconds:30,retryCount:2,retryIntervalSeconds:3,maxConcurrentHosts:3,cacheLimitMiB:256,repositoryUrl:'',updateCheckUrl:'',proxyUrl:''};

function createWorkbenchBridge(initialHosts: Host[] = [host, secondHost]): { api: Bridge; savedHosts: Host[] } {
  const savedHosts = [...initialHosts];
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === 'core.status') return { ready: true, platform: 'linux', arch: 'x64', version: '0.1.14' };
    if (method === 'host.list') return [...savedHosts];
    if (method === 'catalog.list') return [redis];
    if (method === 'operation.list') return [];
    if (method === 'settings.get') return defaultSettings;
    if (method === 'update.status') return { status: 'idle', currentVersion: '0.1.14', checkedAt: '', message: '' };
    if (method === 'host.probe') {
      const draft = params.host as Partial<Host>;
      const updated: Host = {
        ...host,
        ...draft,
        id: draft.id || host.id,
        name: draft.name || host.name,
        address: draft.address || host.address,
        port: draft.port || host.port,
        username: draft.username || host.username,
        group: draft.group ?? host.group,
        fingerprint: host.fingerprint,
        credentialReady: true,
      };
      return { state: 'ready', probeId: 'probe-ok', host: updated, sftp: true };
    }
    if (method === 'host.save') {
      const updated: Host = { ...savedHosts[0], name: '合成远端-已更新' };
      savedHosts[0] = updated;
      return updated;
    }
    throw new Error(`Unexpected method: ${method}`);
  });
  return { api: { call: call as unknown as Bridge['call'], subscribe: () => () => {} }, savedHosts };
}

beforeAll(()=>{
  if(!HTMLDialogElement.prototype.showModal) Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.setAttribute('open','');}});
  if(!HTMLDialogElement.prototype.close) Object.defineProperty(HTMLDialogElement.prototype,'close',{configurable:true,value:function(this:HTMLDialogElement){this.removeAttribute('open');}});
});
beforeEach(() => { terminalSpy.reset(); });
afterEach(cleanup);

it('首次添加必须明确核对指纹，取得测试令牌之后才能保存', async()=>{
  const onSaved=vi.fn();
  const call=vi.fn(async (method:string,params:Record<string,unknown>)=>{
    if(method==='host.probe') return params.acceptFingerprint ? {state:'ready',probeId:'checked',host,sftp:false} : {state:'trust',fingerprint:host.fingerprint,changed:false};
    if(method==='host.save') return host;
    throw new Error('Unexpected method');
  });
  const api={call:call as unknown as Bridge['call'],subscribe:()=>()=>{}};
  render(<HostDialog api={api} available onCancel={()=>{}} onSaved={onSaved}/>);
  for(const [name,value] of [['主机名称',host.name],['服务器地址',host.address],['登录用户名',host.username],['连接密码','synthetic-only']]) {
    fireEvent.change(screen.getByLabelText(name),{target:{value}});
  }
  expect(screen.queryByRole('button',{name:'保存主机'})).toBeNull();
  fireEvent.click(screen.getByRole('button',{name:'测试连接'}));
  const trust=await screen.findByRole<HTMLButtonElement>('button',{name:'信任指纹并测试'});
  expect(trust.disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox',{name:'已通过独立渠道核对此指纹'}));
  fireEvent.click(trust);
  expect(await screen.findByText('SFTP 不可用')).toBeTruthy();
  fireEvent.click(await screen.findByRole('button',{name:'保存主机'}));
  expect(call).toHaveBeenLastCalledWith('host.save',{probeId:'checked'});
  await vi.waitFor(()=>expect(onSaved).toHaveBeenCalledWith(host));
});

it('未选主机时目录可浏览，但不发起安装或卸载',()=>{
  const launch=vi.fn();
  render(<Catalog catalog={[redis]} ready loading={false} tasks={[]} error="" onOperate={launch} onResources={()=>{}}/>);
  const action=screen.getByRole<HTMLButtonElement>('button',{name:'安装 Redis'});
  expect(action.disabled).toBe(true);
  fireEvent.click(action);
  expect(launch).not.toHaveBeenCalled();
});

it('终端为顶层独立导航，切入终端时隐藏主机工作区功能栏并支持切回上次页面', async () => {
  const { api } = createWorkbenchBridge();
  render(<App api={api} />);

  await screen.findByText('合成远端');
  const workNav = screen.getByRole('navigation', { name: '主机工作区功能' });
  expect(within(workNav).getAllByRole('button').map((el) => el.textContent)).toEqual(['工作区', '远端文件', '脚本库', '自定义部署']);
  expect(within(workNav).queryByRole('button', { name: '终端' })).toBeNull();

  const modeNav = screen.getByRole('navigation', { name: '功能模式' });
  const workbenchBtn = within(modeNav).getByRole('button', { name: '主机工作台' });
  const terminalBtn = within(modeNav).getByRole('button', { name: '终端' });
  expect(workbenchBtn.getAttribute('aria-current')).toBe('page');
  expect(terminalBtn.getAttribute('aria-current')).toBeNull();

  // 先切到脚本库，验证从终端切回主机工作台会回到上次所在非终端页
  fireEvent.click(within(workNav).getByRole('button', { name: '脚本库' }));
  expect(within(workNav).getByRole('button', { name: '脚本库' }).getAttribute('aria-current')).toBe('page');

  fireEvent.click(terminalBtn);
  expect(await screen.findByTestId('mock-terminal-pane')).toBeTruthy();
  expect(terminalBtn.getAttribute('aria-current')).toBe('page');
  expect(workbenchBtn.getAttribute('aria-current')).toBeNull();
  expect(screen.queryByRole('navigation', { name: '主机工作区功能' })).toBeNull();

  fireEvent.click(workbenchBtn);
  const restoredWorkNav = await screen.findByRole('navigation', { name: '主机工作区功能' });
  expect(within(restoredWorkNav).getByRole('button', { name: '脚本库' }).getAttribute('aria-current')).toBe('page');
});

it('跨页切去主机工作台与设置时终端保持挂载保活，并正确同步 visible 与顶栏/底栏会话徽标', async () => {
  const { api } = createWorkbenchBridge();
  render(<App api={api} />);

  await screen.findByText('合成远端');
  const modeNav = screen.getByRole('navigation', { name: '功能模式' });
  fireEvent.click(within(modeNav).getByRole('button', { name: '终端' }));

  const pane = await screen.findByTestId('mock-terminal-pane');
  expect(terminalSpy.mounts).toBe(1);
  expect(terminalSpy.unmounts).toBe(0);
  expect(terminalSpy.latestProps?.visible).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: '上报双会话' }));
  const terminalModeBtn = within(modeNav).getByRole('button', { name: /终端/ });
  expect(terminalModeBtn.textContent).toContain('2');
  expect(terminalModeBtn.title).toContain('1/2 已连接');

  const statusbar = screen.getByRole('contentinfo', { name: '工作台状态' });
  const statusTerminalBtn = within(statusbar).getByRole('button', { name: /终端 1\/2 已连接/ });
  expect(statusTerminalBtn).toBeTruthy();

  // 切去主机工作台
  fireEvent.click(within(modeNav).getByRole('button', { name: '主机工作台' }));
  await waitFor(() => expect(terminalSpy.latestProps?.visible).toBe(false));
  expect(pane.closest('.terminal-keepalive')?.hasAttribute('hidden')).toBe(true);
  expect(terminalSpy.mounts).toBe(1);
  expect(terminalSpy.unmounts).toBe(0);

  // 再切去设置页
  const toolNav = screen.getByRole('navigation', { name: '全局工具' });
  fireEvent.click(within(toolNav).getByRole('button', { name: '设置' }));
  expect(await screen.findByRole('heading', { level: 2, name: '系统设置' })).toBeTruthy();
  expect(terminalSpy.mounts).toBe(1);
  expect(terminalSpy.unmounts).toBe(0);
  expect(terminalSpy.latestProps?.visible).toBe(false);

  // 通过底栏快捷指示切回独立终端
  fireEvent.click(statusTerminalBtn);
  await waitFor(() => expect(terminalSpy.latestProps?.visible).toBe(true));
  expect(pane.closest('.terminal-keepalive')?.hasAttribute('hidden')).toBe(false);
  expect(terminalSpy.mounts).toBe(1);
  expect(terminalSpy.unmounts).toBe(0);
});

it('在终端模式下编辑并保存主机后留在终端不跳转，且不卸载终端实例', async () => {
  const { api } = createWorkbenchBridge();
  render(<App api={api} />);

  await screen.findByText('合成远端');
  const modeNav = screen.getByRole('navigation', { name: '功能模式' });
  fireEvent.click(within(modeNav).getByRole('button', { name: '终端' }));
  await screen.findByTestId('mock-terminal-pane');

  fireEvent.click(screen.getByRole('button', { name: '编辑首台主机' }));
  expect(await screen.findByRole('heading', { name: '编辑并测试主机' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
  const saveBtn = await screen.findByRole('button', { name: '保存主机' });
  await act(async () => {
    fireEvent.click(saveBtn);
  });

  await waitFor(() => expect(screen.queryByRole('heading', { name: '编辑并测试主机' })).toBeNull());
  expect(await screen.findByText('已保存主机 合成远端-已更新。')).toBeTruthy();
  expect(within(modeNav).getByRole('button', { name: /终端/ }).getAttribute('aria-current')).toBe('page');
  expect(screen.queryByRole('navigation', { name: '主机工作区功能' })).toBeNull();
  expect(terminalSpy.mounts).toBe(1);
  expect(terminalSpy.unmounts).toBe(0);
  expect(terminalSpy.latestProps?.visible).toBe(true);
});

it('在工作区可通过 HostRail 行内终端按钮与 HostRoute 打开终端按钮直达指定服务器的独立终端', async () => {
  const { api } = createWorkbenchBridge();
  render(<App api={api} />);

  await screen.findByText('节点 B');
  // 从工作区直接点 HostRail 中节点 B 的行内终端按钮
  fireEvent.click(screen.getByRole('button', { name: '打开 节点 B 终端' }));
  await screen.findByTestId('mock-terminal-pane');
  expect(screen.getByTestId('mock-terminal-req').textContent).toBe('host-2:1:true:true');
  expect(terminalSpy.mounts).toBe(1);

  // 切回工作区，选中合成远端并通过 HostRoute 的「打开终端」按钮打开其终端
  const modeNav = screen.getByRole('navigation', { name: '功能模式' });
  fireEvent.click(within(modeNav).getByRole('button', { name: '主机工作台' }));
  await screen.findByRole('heading', { name: '主机工作区' });

  const hostRail = screen.getByRole('complementary', { name: '主机与工具' });
  fireEvent.click(within(hostRail).getByRole('button', { name: /合成远端.*test\.invalid/ }));
  const route = screen.getByRole('region', { name: '主机路由单' });
  fireEvent.click(within(route).getByRole('button', { name: '打开终端' }));

  await waitFor(() => expect(terminalSpy.latestProps?.visible).toBe(true));
  expect(screen.getByTestId('mock-terminal-req').textContent).toBe('host-1:2:false:true');
  expect(terminalSpy.mounts).toBe(1);
  expect(terminalSpy.unmounts).toBe(0);

  // 处于终端模式时点击左侧主机行，留在终端并聚焦/打开该主机
  fireEvent.click(within(hostRail).getByRole('button', { name: /节点 B.*node-b\.invalid/ }));
  await waitFor(() => expect(screen.getByTestId('mock-terminal-req').textContent).toBe('host-2:3:false:true'));
  expect(within(modeNav).getByRole('button', { name: /终端/ }).getAttribute('aria-current')).toBe('page');
  expect(terminalSpy.unmounts).toBe(0);
});
