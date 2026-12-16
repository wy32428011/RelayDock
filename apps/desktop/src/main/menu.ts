import type { MenuItemConstructorOptions } from 'electron';
import { menuActionIds } from '@relaydock/protocol';
import type { MenuActionId } from '@relaydock/protocol';
import { PRODUCT_NAME } from './paths';

const allowedMenuActions = new Set<string>(menuActionIds);

export function isMenuActionId(value: unknown): value is MenuActionId {
  return typeof value === 'string' && allowedMenuActions.has(value);
}

export function buildMenuTemplate(
  platform: NodeJS.Platform,
  onAction: (action: MenuActionId) => void,
  onQuit: () => void,
): MenuItemConstructorOptions[] {
  const isMac = platform === 'darwin';
  const actionItem = (label: string, action: MenuActionId): MenuItemConstructorOptions => ({
    label,
    click: () => {
      if (isMenuActionId(action)) onAction(action);
    },
  });

  const fileSubmenu: MenuItemConstructorOptions[] = [
    actionItem('新建连接', 'new_connection'),
    actionItem('新建查询', 'new_query'),
    actionItem('打开 SQL 文件…', 'open_sql_file'),
    { type: 'separator' },
    actionItem('导入连接配置…', 'import_connections'),
    actionItem('导出连接配置…', 'export_connections'),
    { type: 'separator' },
    actionItem('导入加密工作区…', 'import_workspace'),
    actionItem('导出加密工作区…', 'export_workspace'),
  ];
  if (!isMac) {
    fileSubmenu.push(
      { type: 'separator' },
      { label: `退出 ${PRODUCT_NAME}`, click: () => onQuit() },
    );
  }

  // Keep registerAccelerator disabled for Windows/Linux edit roles so xterm.js
  // terminal shortcuts (Ctrl+C / Ctrl+V / Ctrl+A) are never intercepted.
  const editSubmenu: MenuItemConstructorOptions[] = isMac
    ? [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'pasteAndMatchStyle', label: '粘贴并匹配样式' },
        { role: 'delete', label: '删除' },
        { role: 'selectAll', label: '全选' },
        { type: 'separator' },
        {
          label: '朗读',
          submenu: [
            { role: 'startSpeaking', label: '开始朗读' },
            { role: 'stopSpeaking', label: '停止朗读' },
          ],
        },
      ]
    : [
        { role: 'undo', label: '撤销', registerAccelerator: false },
        { role: 'redo', label: '重做', registerAccelerator: false },
        { type: 'separator' },
        { role: 'cut', label: '剪切', registerAccelerator: false },
        { role: 'copy', label: '复制', registerAccelerator: false },
        { role: 'paste', label: '粘贴', registerAccelerator: false },
        { role: 'delete', label: '删除', registerAccelerator: false },
        { role: 'selectAll', label: '全选', registerAccelerator: false },
      ];

  const viewSubmenu: MenuItemConstructorOptions[] = [
    actionItem('主机工作台', 'mode_hosts'),
    actionItem('终端', 'mode_terminal'),
    actionItem('数据库', 'mode_database'),
    { type: 'separator' },
    actionItem('切换对象资源管理器', 'toggle_db_explorer'),
    actionItem('切换底部日志与任务面板', 'toggle_db_bottom_dock'),
    actionItem('切换右侧信息面板', 'toggle_db_inspector'),
    { type: 'separator' },
    actionItem('命令面板', 'open_command_palette'),
  ];

  const toolsSubmenu: MenuItemConstructorOptions[] = [
    actionItem('数据传输', 'db_transfer'),
    actionItem('结构同步', 'db_schema_sync'),
    actionItem('数据同步', 'db_data_sync'),
    { type: 'separator' },
    actionItem('导入向导', 'db_import_wizard'),
    actionItem('导出向导', 'db_export_wizard'),
    actionItem('备份与还原', 'db_backup_restore'),
    actionItem('数据生成', 'db_data_gen'),
    { type: 'separator' },
    actionItem('ER 模型', 'db_er_model'),
    actionItem('BI 图表', 'db_bi_charts'),
    actionItem('自动运行', 'db_automation'),
    { type: 'separator' },
    actionItem('服务器监控', 'db_server_monitor'),
    actionItem('用户与权限管理', 'db_user_admin'),
    actionItem('全局搜索', 'db_global_search'),
  ];

  const helpSubmenu: MenuItemConstructorOptions[] = [
    actionItem('快捷键速查', 'show_shortcuts'),
    { type: 'separator' },
    actionItem('检查桌面更新', 'check_updates'),
  ];

  const template: MenuItemConstructorOptions[] = [];
  if (isMac) {
    template.push({
      label: PRODUCT_NAME,
      submenu: [
        { role: 'about', label: `关于 ${PRODUCT_NAME}` },
        { type: 'separator' },
        { role: 'services', label: '服务' },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${PRODUCT_NAME}` },
        { role: 'hideOthers', label: '隐藏其他应用' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出 ${PRODUCT_NAME}` },
      ],
    });
  }
  template.push(
    { label: '文件', submenu: fileSubmenu },
    { label: '编辑', submenu: editSubmenu },
    { label: '视图', submenu: viewSubmenu },
    { label: '工具', submenu: toolsSubmenu },
    { label: '帮助', submenu: helpSubmenu },
  );
  return template;
}
