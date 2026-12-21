// @vitest-environment node
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test, vi } from 'vitest';
import {
  DB_MAX_CHUNK_BYTES,
  MAX_FRAME,
  VERSION,
  coreMethods,
  dbAdminChangeActions,
  dbBiChartTypes,
  dbDataFileFormats,
  dbDocFormats,
  dbEngines,
  dbErNoteKinds,
  dbErTableShapes,
  dbErrorCodes,
  dbImportWriteModes,
  dbMonitorAlertMetrics,
  dbMonitorAlertOperators,
  dbSyncDirections,
  dialogDirectoryPurposes,
  dialogPurposes,
  dialogReadPurposes,
  dialogWritePurposes,
  electronMethods,
  eventTopics,
  mainProcessEventTopics,
  menuActionIds,
} from '@relaydock/protocol';
import type { Bridge, CoreEvent, CoreMethods, MenuActionId } from '@relaydock/protocol';
import { EVENT_CHANNEL, allowedEventTopics, allowedMethods, desktopMethods } from '../preload/channels';
import { isTransferMethod } from './core';
import {
  MAX_PDF_HTML_BYTES,
  MAX_PNG_BYTES,
  MAX_SVG_BYTES,
  PRINT_PDF_CSP,
  buildPrintHtmlDocument,
  decodeAndValidatePng,
  isPrintRequestAllowed,
  sanitizePrintHtml,
  validateAndEncodeSvg,
} from './diagram-export';
import { buildOpenDialogOptions, buildSaveDialogOptions, isWritePurpose, openDialogOptions, saveDialogPresets } from './dialogs';
import { BridgeError, coreFault } from './faults';
import { parseMacPlistFilenames, parseUriList, parseUtf16PathBuffer } from './clipboard-files';
import { FileGrants, PRINT_PDF_PURPOSES, redactExport } from './file-grants';
import {
  DbWindowActivityTracker,
  cleanupOrphanDbActivities,
  closeOrphanDbSessions,
  computeQuitWarning,
  hasOrphanDbActivities,
} from './lifecycle';
import type { CoreLifecycleClient } from './lifecycle';
import { buildMenuTemplate } from './menu';
import { corePaths, rendererRequestAllowed, userDataPath } from './paths';
import { FrameReader, decodeFrame, encodeRequest } from './protocol';
import type { CoreFrame } from './protocol';
import { detachedTabKinds, isMethod, isSessionPermissionAllowed, validate } from './validation';

const code = (expected: string) => (error: unknown) => error instanceof BridgeError && error.fault.code === expected;

async function fixture<T>(use: (path: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'relaydock-smoke-边界-'));
  try {
    return await use(await realpath(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('NDJSON supports split UTF-8 and rejects overlong, invalid or unfinished frames', () => {
  const reader = new FrameReader();
  const read: CoreFrame[] = [];
  const event = { v: VERSION, type: 'event', topic: 'task.log', taskId: 'demo', seq: 1, data: '已就绪' };
  const response = { v: VERSION, type: 'response', id: 'r1', ok: true, result: { ok: true } };
  const bytes = Buffer.from(`${JSON.stringify(event)}\n${JSON.stringify(response)}\n`);
  const split = bytes.indexOf(Buffer.from('已')) + 1;
  reader.push(bytes.subarray(0, split), frame => read.push(frame));
  assert.equal(read.length, 0);
  reader.push(bytes.subarray(split), frame => read.push(frame));
  reader.finish();
  assert.deepEqual(read, [event, { type: 'response', id: 'r1', ok: true, result: { ok: true } }]);
  assert.throws(() => new FrameReader().push(Buffer.alloc(MAX_FRAME), () => undefined), code('FRAME_LIMIT'));
  assert.throws(() => encodeRequest('r1', 'files.write', { content: '测'.repeat(MAX_FRAME / 2) }), code('FRAME_LIMIT'));
  assert.throws(() => new FrameReader().push(Buffer.from('[]\n'), () => undefined), code('BAD_FRAME'));
  assert.throws(() => new FrameReader().push(Buffer.from([0xff, 0x0a]), () => undefined), code('BAD_FRAME'));
  const partial = new FrameReader();
  partial.push(Buffer.from('{}'), () => undefined);
  assert.throws(() => partial.finish(), code('BAD_FRAME'));
});

test('method and argument validation permits optional fields, not local paths or unknown keys', () => {
  assert.equal(isMethod('hello'), false);
  assert.equal(isMethod('dialog.pick'), true);
  assert.equal(isMethod('clipboard.readFiles'), true);
  assert.equal(isMethod('core.status'), true);
  assert.equal(isMethod('update.check'), true);
  assert.equal(isMethod('update.download'), true);
  assert.equal(isMethod('update.install'), true);
  assert.throws(() => validate('clipboard.readFiles', { extra: 'x' }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('clipboard.readFiles', {}));
  assert.deepEqual(parseUtf16PathBuffer(Buffer.from('C:\\demo\\a.txt\0C:\\demo\\dir\0\0', 'utf16le')), ['C:\\demo\\a.txt', 'C:\\demo\\dir']);
  assert.deepEqual(parseMacPlistFilenames('<plist><array><string>/tmp/a &amp; b.txt</string><string>/tmp/dir</string></array></plist>'), ['/tmp/a & b.txt', '/tmp/dir']);
  const sampleUri = pathToFileURL(join(tmpdir(), 'demo file.txt')).href;
  assert.deepEqual(parseUriList(`copy\n${sampleUri}\n# comment\n`), [join(tmpdir(), 'demo file.txt')]);
  assert.throws(() => validate('update.check', { extra: 'x' }), code('BAD_PARAMS'));
  const draft = { name: '测试', address: 'local.invalid', port: 22, username: 'fixture', group: '', auth: 'password', keyToken: undefined };
  assert.doesNotThrow(() => validate('host.probe', { host: draft, hostId: undefined }));
  assert.throws(() => validate('host.probe', { host: { ...draft, auth: 'key', keyToken: 'file:///fixture/key' } }), code('BAD_PARAMS'));
  assert.throws(() => validate('host.probe', { host: { ...draft, keyPath: '/fixture/key' } }), code('BAD_PARAMS'));
  assert.throws(() => validate('host.probe', { host: draft, hostId: 'demo' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.pick', { purpose: 'arbitrary' }), code('BAD_PARAMS'));
  assert.throws(() => validate('core.status', { extra: 'x' }), code('BAD_PARAMS'));
  assert.throws(() => validate('terminal.input', { sessionId: 'demo', bytesB64: Buffer.alloc(16_385).toString('base64') }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('terminal.input', { sessionId: 'demo', bytesB64: Buffer.alloc(16_384).toString('base64') }));
  assert.deepEqual(coreFault({ code: 'AUTH_FAILED', message: 'synthetic secret and local path', retryable: false }).fault, {
    code: 'AUTH_FAILED', message: '身份验证失败，请检查用户名、密码或私钥。', retryable: false,
  });
});

test('renderer access is limited to its own file bundle and test profiles are temporary', () => fixture(async root => {
  const bundle = join(root, 'renderer');
  const entry = join(bundle, 'index.html');
  const css = join(bundle, 'style.css');
  const outside = join(root, 'test-secret.txt');
  await mkdir(bundle);
  await Promise.all([writeFile(entry, ''), writeFile(css, ''), writeFile(outside, 'synthetic')]);
  assert.equal(rendererRequestAllowed(entry, bundle, pathToFileURL(entry).href, 'mainFrame'), true);
  assert.equal(rendererRequestAllowed(entry, bundle, pathToFileURL(css).href, 'stylesheet'), true);
  assert.equal(rendererRequestAllowed(entry, bundle, pathToFileURL(css).href, 'mainFrame'), false);
  assert.equal(rendererRequestAllowed(entry, bundle, pathToFileURL(entry).href, 'subFrame'), false);
  assert.equal(rendererRequestAllowed(entry, bundle, pathToFileURL(outside).href, 'xhr'), false);
  assert.equal(rendererRequestAllowed(entry, bundle, 'https://local.invalid/', 'script'), false);
  assert.equal(rendererRequestAllowed(entry, bundle, 'file://local.invalid/private.txt', 'script'), false);
  assert.ok(userDataPath(root, root));
  assert.throws(() => userDataPath(root, bundle), code('INVALID_TEST_PROFILE'));
  const packaged = corePaths(true, root, { RELAYDOCK_CORE: outside, RELAYDOCK_RESOURCES: outside });
  assert.notEqual(packaged.executable, outside);
  assert.equal(packaged.resources, join(root, 'resources'));
}));

test('file grants expire, bind to a document and purpose, and exports never use another grant', () => fixture(async root => {
  const keyFile = join(root, '选定私钥');
  await writeFile(keyFile, 'synthetic key placeholder');
  const scope = {};
  let now = 0;
  const grants = new FileGrants(() => now);
  const key = await grants.issue(scope, 'key', keyFile);
  assert.equal(key.name, '选定私钥');
  assert.ok(!key.token.includes(keyFile));
  const draft = { host: { auth: 'key', keyToken: key.token } };
  await assert.rejects(grants.translate('host.probe', draft, {}), code('DIALOG_TOKEN_INVALID'));
  await assert.rejects(grants.translate('files.upload', { token: key.token }, scope), code('DIALOG_TOKEN_INVALID'));
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await grants.translate('host.probe', draft, scope), { host: { auth: 'key', keyToken: keyFile } });
  }
  now += 10 * 60_000;
  await assert.rejects(grants.translate('host.probe', draft, scope), code('DIALOG_TOKEN_INVALID'));

  const resource = await grants.issue(scope, 'resource', root);
  assert.deepEqual(await grants.translate('resource.inspect', { token: resource.token }, scope), { token: root });
  assert.deepEqual(await grants.translate('resource.import', { token: resource.token }, scope), { token: root });
  await assert.rejects(grants.translate('resource.import', { token: resource.token }, scope), code('DIALOG_TOKEN_INVALID'));

  const destination = join(root, '日志.txt');
  const download = await grants.issue(scope, 'download', destination);
  await assert.rejects(grants.export(scope, download.token, 'test', () => true), code('DIALOG_TOKEN_INVALID'));
  const output = await grants.issue(scope, 'export', destination);
  await grants.export(scope, output.token, 'password="synthetic secret"\n使用已审核资源', () => true);
  assert.equal(await readFile(destination, 'utf8'), 'password=[已脱敏]\n使用已审核资源');
  await assert.rejects(grants.export(scope, output.token, 'test', () => true), code('DIALOG_TOKEN_INVALID'));
  const replacement = await grants.issue(scope, 'export', destination);
  await writeFile(destination, 'updated elsewhere');
  await assert.rejects(grants.export(scope, replacement.token, 'test', () => true), code('LOCAL_PATH_CHANGED'));
  assert.equal(await readFile(destination, 'utf8'), 'updated elsewhere');
  grants.revoke(scope);
  await assert.rejects(grants.translate('files.download', { token: download.token }, scope), code('DIALOG_TOKEN_INVALID'));
}));

test('image builder validation and FileGrants enforce token scope, reuse, and strict parameter shapes', () => fixture(async root => {
  assert.equal(isMethod('image.engine.probe'), true);
  assert.equal(isMethod('image.inspect'), true);
  assert.equal(isMethod('image.preview'), true);
  assert.equal(isMethod('image.build'), true);
  assert.equal(isMethod('image.deploy'), true);
  assert.equal(isMethod('image.task.list'), true);
  assert.equal(isMethod('image.profile.save'), true);

  assert.doesNotThrow(() => validate('dialog.pick', { purpose: 'imageExport', defaultName: 'demo-1.0.0-arm64.tar.gz' }));
  assert.throws(() => validate('dialog.pick', { purpose: 'imageExport', defaultName: '../escape.tar.gz' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.pick', { purpose: 'imageExport', defaultName: 'a/b.tar.gz' }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('image.engine.probe', { mode: 'local' }));
  assert.throws(() => validate('image.engine.probe', { mode: 'local', hostId: 'h1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.engine.probe', { mode: 'remote' }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('image.engine.probe', { mode: 'remote', hostId: 'h1' }));
  assert.throws(() => validate('image.deploy', { requestKey: 'r1', hostId: 'h1', confirmed: true }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('image.deploy', { requestKey: 'r1', hostId: 'h1', taskId: 't1', confirmed: true }));

  const jar = join(root, 'demo.jar');
  const archive = join(root, 'existing.tar.gz');
  const exportPath = join(root, 'out-arm64.tar.gz');
  await Promise.all([writeFile(jar, 'jar-bytes'), writeFile(archive, 'tar-bytes')]);

  const scope = {};
  const grants = new FileGrants(() => 0);
  const srcGrant = await grants.issue(scope, 'imageSourceFile', jar);
  const outGrant = await grants.issue(scope, 'imageExport', exportPath);
  const arcGrant = await grants.issue(scope, 'imageArchive', archive);

  const spec = {
    projectKind: 'java-jar' as const,
    imageName: 'demo/app',
    imageTag: '1.0.0',
    targetArch: 'arm64' as const,
    engineMode: 'local' as const,
    archiveFormat: 'tar.gz' as const,
  };
  assert.doesNotThrow(() => validate('image.build', {
    requestKey: 'req-1', spec, sourceToken: srcGrant.token, outputToken: outGrant.token, confirmed: true,
  }));
  assert.throws(() => validate('image.deploy', {
    requestKey: 'req-2', hostId: 'h1', taskId: 't1', archiveToken: arcGrant.token, confirmed: true,
  }), code('BAD_PARAMS'));

  // image.inspect and image.preview do not consume sourceToken.
  assert.deepEqual(await grants.translate('image.inspect', { sourceToken: srcGrant.token }, scope), { sourceToken: jar });
  assert.deepEqual(await grants.translate('image.preview', { spec, sourceToken: srcGrant.token }, scope), { spec, sourceToken: jar });

  // Wrong purpose rejected for image.build outputToken; sourceToken remains intact when outputToken fails.
  await assert.rejects(
    grants.translate('image.build', { requestKey: 'req-1', spec, sourceToken: srcGrant.token, outputToken: arcGrant.token, confirmed: true }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // Valid image.build consumes both tokens.
  assert.deepEqual(
    await grants.translate('image.build', { requestKey: 'req-1', spec, sourceToken: srcGrant.token, outputToken: outGrant.token, confirmed: true }, scope),
    { requestKey: 'req-1', spec, sourceToken: jar, outputToken: exportPath, confirmed: true },
  );
  await assert.rejects(grants.translate('image.inspect', { sourceToken: srcGrant.token }, scope), code('DIALOG_TOKEN_INVALID'));

  // image.deploy consumes archiveToken.
  assert.deepEqual(
    await grants.translate('image.deploy', { requestKey: 'req-3', hostId: 'h1', archiveToken: arcGrant.token, confirmed: true }, scope),
    { requestKey: 'req-3', hostId: 'h1', archiveToken: archive, confirmed: true },
  );
  await assert.rejects(
    grants.translate('image.deploy', { requestKey: 'req-4', hostId: 'h1', archiveToken: arcGrant.token, confirmed: true }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // Multi-port mapping validation: valid combinations and boundary cases.
  assert.doesNotThrow(() => validate('image.preview', {
    spec: {
      ...spec,
      ports: [
        { hostPort: 18080, containerPort: 8080, protocol: 'tcp' },
        { hostPort: 9090, containerPort: 9090 },
        { containerPort: 5353, protocol: 'udp' },
        { containerPort: 8443, hostPort: undefined, protocol: undefined },
      ],
    },
  }));
  assert.doesNotThrow(() => validate('image.preview', { spec: { ...spec, ports: [] } }));
  assert.doesNotThrow(() => validate('image.preview', { spec: { ...spec, port: 8080 } }));
  assert.doesNotThrow(() => validate('image.profile.save', {
    id: '',
    name: '多端口方案',
    description: '',
    lastSourceName: 'demo.jar',
    spec: {
      ...spec,
      ports: Array.from({ length: 32 }, (_, idx) => ({
        hostPort: 10000 + idx,
        containerPort: 8000 + idx,
        protocol: idx % 2 === 0 ? 'tcp' : 'udp',
      })),
    },
  }));

  // Multi-port mapping validation: reject out-of-range ports, bad protocol, >32 entries, and bad shapes.
  assert.throws(() => validate('image.preview', { spec: { ...spec, ports: [{ containerPort: 0 }] } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', { spec: { ...spec, ports: [{ containerPort: 65536 }] } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', { spec: { ...spec, ports: [{ containerPort: 80.5 }] } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', { spec: { ...spec, ports: [{ hostPort: 0, containerPort: 8080 }] } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', { spec: { ...spec, ports: [{ hostPort: 65536, containerPort: 8080 }] } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', { spec: { ...spec, ports: [{ hostPort: 8080 }] } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', { spec: { ...spec, ports: [{ containerPort: 8080, protocol: 'sctp' }] } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', { spec: { ...spec, ports: [{ containerPort: 8080, protocol: 'TCP' }] } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', { spec: { ...spec, ports: [{ containerPort: 8080, extra: true }] } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', { spec: { ...spec, ports: null } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', {
    spec: {
      ...spec,
      ports: Array.from({ length: 33 }, (_, idx) => ({ containerPort: 8000 + idx })),
    },
  }), code('BAD_PARAMS'));
}));

test('image builder proxy, registryMirror, proxyPassword isolation, and fault mapping', () => fixture(async root => {
  const jar = join(root, 'proxy-demo.jar');
  const exportPath = join(root, 'proxy-out-arm64.tar.gz');
  await writeFile(jar, 'jar-bytes');

  const scope = {};
  const grants = new FileGrants(() => 0);
  const srcGrant = await grants.issue(scope, 'imageSourceFile', jar);
  const outGrant = await grants.issue(scope, 'imageExport', exportPath);

  const baseSpec = {
    projectKind: 'java-jar' as const,
    imageName: 'demo/app',
    imageTag: '1.0.0',
    targetArch: 'arm64' as const,
    engineMode: 'local' as const,
    archiveFormat: 'tar.gz' as const,
  };

  const validProxies = [
    { mode: 'none' as const },
    { mode: 'system' as const },
    { mode: 'system' as const, noProxy: 'localhost,127.0.0.1,.corp.local' },
    { mode: 'custom' as const, httpProxy: '', httpsProxy: '', noProxy: '' },
    { mode: 'custom' as const, httpProxy: 'http://127.0.0.1:7890' },
    { mode: 'custom' as const, httpProxy: 'http://127.0.0.1:7890/' },
    {
      mode: 'custom' as const,
      httpProxy: 'http://alice@proxy.corp.local:8080',
      httpsProxy: 'https://alice@proxy.corp.local:8443',
      noProxy: 'localhost, 127.0.0.1, .corp.local, 10.0.0.0/8, [::1], *.internal:8080',
    },
    {
      mode: 'custom' as const,
      httpProxy: 'socks5://127.0.0.1:1080',
      httpsProxy: 'socks5h://bob@[::1]:1080',
    },
    { mode: 'custom' as const, httpProxy: undefined, httpsProxy: undefined, noProxy: undefined },
  ];

  const validMirrors = [
    '',
    'docker.m.daocloud.io',
    'docker.m.daocloud.io/',
    'harbor.local:5000',
    'harbor.local/dockerhub',
    'harbor.local:5000/dockerhub/proxy',
    'https://docker.m.daocloud.io',
    'https://harbor.local:8443/dockerhub/',
    'https://[::1]:5000/mirror',
  ];

  for (const proxy of validProxies) {
    const specWithProxy = { ...baseSpec, proxy, registryMirror: 'docker.m.daocloud.io' };
    assert.doesNotThrow(() => validate('image.preview', { spec: specWithProxy }));
    assert.doesNotThrow(() => validate('image.build', {
      requestKey: 'req-proxy-ok',
      spec: specWithProxy,
      sourceToken: srcGrant.token,
      outputToken: outGrant.token,
      confirmed: true,
    }));
    assert.doesNotThrow(() => validate('image.profile.save', {
      id: '',
      name: '代理方案',
      description: '',
      lastSourceName: 'proxy-demo.jar',
      spec: specWithProxy,
    }));
  }

  for (const registryMirror of validMirrors) {
    const specWithMirror = { ...baseSpec, registryMirror };
    assert.doesNotThrow(() => validate('image.preview', { spec: specWithMirror }), `expected mirror ${registryMirror} to pass preview`);
    assert.doesNotThrow(() => validate('image.build', {
      requestKey: 'req-mirror-ok',
      spec: specWithMirror,
      sourceToken: srcGrant.token,
      outputToken: outGrant.token,
      confirmed: true,
    }), `expected mirror ${registryMirror} to pass build`);
    assert.doesNotThrow(() => validate('image.profile.save', {
      id: '',
      name: '加速源方案',
      description: '',
      lastSourceName: 'proxy-demo.jar',
      spec: specWithMirror,
    }), `expected mirror ${registryMirror} to pass profile.save`);
  }

  // Top-level write-only proxyPassword is accepted on image.build and preserved intact through FileGrants translation.
  const customProxySpec = {
    ...baseSpec,
    proxy: {
      mode: 'custom' as const,
      httpProxy: 'http://alice@proxy.corp.local:8080',
      noProxy: 'localhost,127.0.0.1',
    },
    registryMirror: 'https://harbor.local:8443/dockerhub',
  };
  const buildWithPassword = {
    requestKey: 'req-proxy-pw',
    spec: customProxySpec,
    sourceToken: srcGrant.token,
    outputToken: outGrant.token,
    confirmed: true,
    proxyPassword: 'synthetic-proxy-password!@#',
  };
  assert.doesNotThrow(() => validate('image.build', buildWithPassword));
  assert.doesNotThrow(() => validate('image.build', { ...buildWithPassword, proxyPassword: undefined }));
  assert.doesNotThrow(() => validate('image.build', { ...buildWithPassword, proxyPassword: '' }));
  assert.doesNotThrow(() => validate('image.build', { ...buildWithPassword, proxyPassword: 'p'.repeat(4096) }));
  assert.deepEqual(
    await grants.translate('image.build', buildWithPassword, scope),
    {
      requestKey: 'req-proxy-pw',
      spec: customProxySpec,
      sourceToken: jar,
      outputToken: exportPath,
      confirmed: true,
      proxyPassword: 'synthetic-proxy-password!@#',
    },
  );

  // Strict secret isolation: reject proxyPassword inside spec, spec.proxy, image.preview, or image.profile.save.
  assert.throws(() => validate('image.preview', { spec: { ...baseSpec, proxyPassword: 'secret' } }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', { spec: baseSpec, proxyPassword: 'secret' }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.preview', {
    spec: { ...baseSpec, proxy: { mode: 'custom', httpProxy: 'http://alice@proxy.local:8080', proxyPassword: 'secret' } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.build', {
    requestKey: 'req-bad-1',
    spec: { ...baseSpec, proxyPassword: 'secret' },
    sourceToken: srcGrant.token,
    outputToken: outGrant.token,
    confirmed: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.build', {
    requestKey: 'req-bad-2',
    spec: { ...baseSpec, proxy: { mode: 'custom', httpProxy: 'http://alice@proxy.local:8080', proxyPassword: 'secret' } },
    sourceToken: srcGrant.token,
    outputToken: outGrant.token,
    confirmed: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.profile.save', {
    id: '',
    name: '禁止存密',
    description: '',
    lastSourceName: 'proxy-demo.jar',
    spec: baseSpec,
    proxyPassword: 'secret',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.profile.save', {
    id: '',
    name: '禁止存密',
    description: '',
    lastSourceName: 'proxy-demo.jar',
    spec: { ...baseSpec, proxy: { mode: 'custom', proxyPassword: 'secret' } },
  }), code('BAD_PARAMS'));

  // Reject overlong or control-character top-level proxyPassword.
  assert.throws(() => validate('image.build', { ...buildWithPassword, proxyPassword: 'p'.repeat(4097) }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.build', { ...buildWithPassword, proxyPassword: 'bad\npass' }), code('BAD_PARAMS'));
  assert.throws(() => validate('image.build', { ...buildWithPassword, proxyPassword: 123 }), code('BAD_PARAMS'));

  // Reject unknown proxy mode, missing mode, unknown fields, and non-object proxy.
  for (const badProxy of [
    null,
    {},
    { mode: 'auto' },
    { mode: 'custom', extra: true },
    { mode: 'none', httpProxy: 'http://u:p@host:8080' },
  ]) {
    assert.throws(() => validate('image.preview', { spec: { ...baseSpec, proxy: badProxy } }), code('BAD_PARAMS'));
  }

  // Reject embedded passwords, unsupported schemes, paths/queries/fragments, control chars, and malformed proxy URLs.
  for (const badUrl of [
    'http://u:p@host:8080',
    'https://u:p@host:8443',
    'socks5://u:p@host:1080',
    'socks5h://u:p@host:1080',
    'http://u:@host:8080',
    'http://:p@host:8080',
    'http://@host:8080',
    'http://a@b@host:8080',
    'ftp://host:21',
    'proxy.local:8080',
    'http://host:8080/path',
    'http://host:8080?x=1',
    'http://host:8080#frag',
    'http://host:8080\\a',
    'http://host:8080\nENV X=1',
    'http://host:8080\r\n',
    'http://host name:8080',
    'http://host:0',
    'http://host:70000',
    'http://host:',
    'socks5://proxy;rm:1080',
    'http://',
    `http://${'a'.repeat(2050)}:8080`,
  ]) {
    assert.throws(
      () => validate('image.preview', { spec: { ...baseSpec, proxy: { mode: 'custom', httpProxy: badUrl } } }),
      code('BAD_PARAMS'),
      `expected httpProxy ${JSON.stringify(badUrl)} to fail`,
    );
    assert.throws(
      () => validate('image.preview', { spec: { ...baseSpec, proxy: { mode: 'custom', httpsProxy: badUrl } } }),
      code('BAD_PARAMS'),
      `expected httpsProxy ${JSON.stringify(badUrl)} to fail`,
    );
  }

  // Reject control chars, newlines, shell metacharacters, and overlong noProxy.
  for (const badNoProxy of [
    'localhost\nEVIL=1',
    'localhost\r\n127.0.0.1',
    'localhost;rm -rf /',
    'localhost$(whoami)',
    'localhost`id`',
    'localhost|cat',
    'localhost&evil',
    'localhost>out',
    'localhost"quoted"',
    "localhost'quoted'",
    'a'.repeat(2049),
  ]) {
    assert.throws(
      () => validate('image.preview', { spec: { ...baseSpec, proxy: { mode: 'custom', noProxy: badNoProxy } } }),
      code('BAD_PARAMS'),
      `expected noProxy ${JSON.stringify(badNoProxy)} to fail`,
    );
  }

  // Reject http://, credentials, whitespace, control chars, query/fragment, traversal, and malformed registryMirror.
  for (const badMirror of [
    'http://docker.m.daocloud.io',
    'HTTP://docker.m.daocloud.io',
    'ftp://docker.m.daocloud.io',
    'http:docker.m.daocloud.io',
    'user@harbor.local',
    'https://user:pass@harbor.local',
    'harbor.local?x=1',
    'harbor.local#frag',
    'harbor.local\\a',
    ' harbor.local',
    'harbor.local bad',
    'harbor.local\nFROM evil',
    'harbor.local/a/../b',
    'harbor.local/a//b',
    'docker.m.daocloud.io//',
    'https://',
    'https:///prefix',
    '/prefix',
    'harbor.local:0',
    'harbor.local:70000',
    'harbor.local:',
    'harbor.local/a;rm',
    `https://${'a'.repeat(510)}.local`,
  ]) {
    assert.throws(
      () => validate('image.preview', { spec: { ...baseSpec, registryMirror: badMirror } }),
      code('BAD_PARAMS'),
      `expected registryMirror ${JSON.stringify(badMirror)} to fail`,
    );
  }

  // Verify export fallback redacts proxy credentials and new fault codes map to static Chinese messages.
  assert.equal(
    redactExport('Proxy-Authorization: Basic dXNlcjpwYXNz\nsocks5h://bob:s3cr3t@127.0.0.1:1080\nproxyPassword="abc"'),
    'Proxy-Authorization: Basic [已脱敏]\nsocks5h://[已脱敏]@127.0.0.1:1080\nproxyPassword=[已脱敏]',
  );
  for (const faultCode of ['IMAGE_PROXY_INVALID', 'IMAGE_PROXY_UNAVAILABLE', 'IMAGE_MIRROR_INVALID', 'IMAGE_BASE_PULL_FAILED']) {
    const mapped = coreFault({ code: faultCode, message: 'raw secret detail should never leak', retryable: false }).fault;
    assert.equal(mapped.code, faultCode);
    assert.ok(!mapped.message.includes('raw secret'));
    assert.notEqual(mapped.message, '镜像打包或分发操作未完成，请检查输入参数、构建环境与任务日志。');
  }
}));

test('remote offline resources validation and resourceArchive grants enforce strict parameter shapes', () => fixture(async root => {
  assert.equal(isMethod('resource.delete'), true);
  assert.equal(isMethod('resource.remote.list'), true);
  assert.equal(isMethod('resource.download.start'), true);
  assert.equal(isMethod('resource.download.list'), true);
  assert.equal(isMethod('resource.download.cancel'), true);
  assert.equal(isMethod('resource.download.clear'), true);

  assert.doesNotThrow(() => validate('dialog.pick', { purpose: 'resourceArchive' }));
  assert.doesNotThrow(() => validate('resource.remote.list', { forceRefresh: true }));
  assert.doesNotThrow(() => validate('resource.download.start', { keys: ['docker-26.1.4-ubuntu24.04-arm64'], replaceOld: true }));
  assert.throws(() => validate('resource.download.start', { keys: [] }), code('BAD_PARAMS'));
  assert.throws(() => validate('resource.download.start', { keys: ['../escape'] }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('resource.delete', { id: 'a'.repeat(64), confirmed: true }));
  assert.throws(() => validate('resource.delete', { id: 'not-a-sha256', confirmed: true }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('resource.download.cancel', { taskId: 'dl-123' }));
  assert.doesNotThrow(() => validate('resource.download.list', {}));
  assert.doesNotThrow(() => validate('resource.download.clear', {}));

  const zipPath = join(root, 'docker-26.1.4-ubuntu24.04-arm64.zip');
  await writeFile(zipPath, 'synthetic-zip');
  const scope = {};
  const grants = new FileGrants();
  const arc = await grants.issue(scope, 'resourceArchive', zipPath);
  assert.deepEqual(await grants.translate('resource.inspect', { token: arc.token }, scope), { token: zipPath });
  assert.deepEqual(await grants.translate('resource.import', { token: arc.token, digest: 'a'.repeat(64) }, scope), { token: zipPath, digest: 'a'.repeat(64) });
  await assert.rejects(grants.translate('resource.import', { token: arc.token, digest: 'a'.repeat(64) }, scope), code('DIALOG_TOKEN_INVALID'));
}));

test('clipboard text IPC methods validate UTF-8 bounds and shapes strictly', () => {
  assert.equal(isMethod('clipboard.readText'), true);
  assert.equal(isMethod('clipboard.writeText'), true);

  assert.doesNotThrow(() => validate('clipboard.readText', {}));
  assert.throws(() => validate('clipboard.readText', { extra: true }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('clipboard.writeText', { text: '' }));
  assert.doesNotThrow(() => validate('clipboard.writeText', { text: 'echo "终端测试"\r\n\tls -la  🚀' }));
  assert.doesNotThrow(() => validate('clipboard.writeText', { text: 'a'.repeat(MAX_FRAME) }));

  assert.throws(() => validate('clipboard.writeText', { text: 'a'.repeat(MAX_FRAME + 1) }), code('BAD_PARAMS'));
  assert.throws(() => validate('clipboard.writeText', { text: '中'.repeat(Math.floor(MAX_FRAME / 3) + 1) }), code('BAD_PARAMS'));
  assert.throws(() => validate('clipboard.writeText', {}), code('BAD_PARAMS'));
  assert.throws(() => validate('clipboard.writeText', { text: 123 }), code('BAD_PARAMS'));
  assert.throws(() => validate('clipboard.writeText', { text: null }), code('BAD_PARAMS'));
  assert.throws(() => validate('clipboard.writeText', { text: 'ok', extra: true }), code('BAD_PARAMS'));
});

test('session permission policy permits clipboard only for the trusted main renderer frame', () => fixture(async root => {
  const bundle = join(root, 'renderer');
  const entry = join(bundle, 'index.html');
  const outside = join(root, 'outside.html');
  await mkdir(bundle);
  await Promise.all([writeFile(entry, ''), writeFile(outside, '')]);
  const entryUrl = pathToFileURL(entry).href;
  const outsideUrl = pathToFileURL(outside).href;
  const trusted = { trustedWindow: true, mainFrameUrl: entryUrl, expectedEntry: entry, isMainFrame: true, requestingUrl: entryUrl };

  assert.equal(isSessionPermissionAllowed('clipboard-read', trusted), true);
  assert.equal(isSessionPermissionAllowed('clipboard-sanitized-write', trusted), true);
  assert.equal(isSessionPermissionAllowed('clipboard-read', { ...trusted, requestingUrl: undefined }), true);
  assert.equal(isSessionPermissionAllowed('clipboard-sanitized-write', { ...trusted, requestingUrl: '' }), true);

  for (const denied of ['media', 'geolocation', 'notifications', 'openExternal', 'display-capture', 'clipboard-write', 'deprecated-sync-clipboard-read', 'unknown']) {
    assert.equal(isSessionPermissionAllowed(denied, trusted), false, `${denied} must remain denied`);
  }

  for (const permission of ['clipboard-read', 'clipboard-sanitized-write']) {
    assert.equal(isSessionPermissionAllowed(permission, { ...trusted, trustedWindow: false }), false);
    assert.equal(isSessionPermissionAllowed(permission, { ...trusted, isMainFrame: false }), false);
    assert.equal(isSessionPermissionAllowed(permission, { ...trusted, isMainFrame: undefined }), false);
    assert.equal(isSessionPermissionAllowed(permission, { ...trusted, mainFrameUrl: undefined }), false);
    assert.equal(isSessionPermissionAllowed(permission, { ...trusted, mainFrameUrl: outsideUrl }), false);
    assert.equal(isSessionPermissionAllowed(permission, { ...trusted, mainFrameUrl: 'https://local.invalid/' }), false);
    assert.equal(isSessionPermissionAllowed(permission, { ...trusted, requestingUrl: outsideUrl }), false);
    assert.equal(isSessionPermissionAllowed(permission, { ...trusted, requestingUrl: 'https://local.invalid/' }), false);
    assert.equal(isSessionPermissionAllowed(permission, { ...trusted, requestingUrl: 'file://' }), false);
  }
}));

test('terminal.list validation accepts only empty objects and rejects unexpected or non-object params', () => {
  assert.equal(isMethod('terminal.list'), true);
  assert.doesNotThrow(() => validate('terminal.list', {}));
  assert.throws(() => validate('terminal.list', { hostId: 'host-1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('terminal.list', { extra: undefined }), code('BAD_PARAMS'));
  assert.throws(() => validate('terminal.list', null), code('BAD_PARAMS'));
  assert.throws(() => validate('terminal.list', []), code('BAD_PARAMS'));
  assert.throws(() => validate('terminal.list', 'host-1'), code('BAD_PARAMS'));
  assert.throws(() => validate('terminal.list', 123), code('BAD_PARAMS'));
  assert.throws(() => validate('terminal.list', undefined), code('BAD_PARAMS'));
});

test('fault mappings provide clear Simplified Chinese messages for terminal and host error codes', () => {
  const cases: readonly [string, string, boolean][] = [
    ['TERMINAL_LIMIT', '已达到同时打开的终端数量上限，请关闭部分终端后再试。', true],
    ['TERMINAL_UNAVAILABLE', '无法启动远端终端会话，请检查主机的 SSH 与 Shell 配置。', false],
    ['TERMINAL_CLOSED', '该终端会话已关闭，请重新连接。', false],
    ['TRUST_REQUIRED', '该主机尚未完成指纹核对，请先核对主机指纹后再连接。', false],
    ['HOST_CONFLICT', '主机配置已被其他操作更新，请刷新后重试。', false],
  ];
  for (const [faultCode, expectedMessage, retryable] of cases) {
    assert.deepEqual(coreFault({ code: faultCode, message: 'raw core text /secret/path', retryable }).fault, {
      code: faultCode,
      message: expectedMessage,
      retryable,
    });
  }

  const unknownTerminal = coreFault({ code: 'TERMINAL_UNKNOWN_STATE', message: 'raw upstream stderr', retryable: true }).fault;
  assert.equal(unknownTerminal.code, 'TERMINAL_UNKNOWN_STATE');
  assert.equal(unknownTerminal.retryable, true);
  assert.equal(unknownTerminal.message, '终端操作未完成，请检查连接状态或重新打开终端。');
  assert.ok(!unknownTerminal.message.includes('raw upstream stderr'));
  assert.notEqual(unknownTerminal.message, '操作未完成，请检查输入、连接和访问权限。');
});

test('preload whitelists cover all 234 coreMethods (168 db.*, 4 security.*), 17 electronMethods, 30 eventTopics, and transferMethods', () => {
  assert.equal(coreMethods.length, 234);
  assert.equal(coreMethods.filter(method => method.startsWith('db.')).length, 168);
  assert.equal(coreMethods.filter(method => method.startsWith('security.')).length, 4);
  assert.equal(electronMethods.length, 17);
  assert.equal(desktopMethods.length, 17);
  assert.equal(allowedMethods.length, 251);
  assert.equal(eventTopics.length, 30);
  assert.equal(allowedEventTopics.length, 30);
  assert.equal(mainProcessEventTopics.length, 4);
  assert.deepEqual([...desktopMethods], [...electronMethods]);
  assert.deepEqual([...allowedEventTopics], [...eventTopics]);
  assert.ok(desktopMethods.includes('notify.show'));
  assert.ok(desktopMethods.includes('dialog.exportBinary'));
  assert.ok(desktopMethods.includes('dialog.printPdf'));
  assert.ok(desktopMethods.includes('window.openDetached'));
  assert.ok(desktopMethods.includes('window.list'));
  assert.ok(desktopMethods.includes('window.focus'));
  assert.ok(allowedEventTopics.includes('menu.action'));
  assert.ok(allowedEventTopics.includes('window.detachedInit'));
  assert.ok((mainProcessEventTopics as readonly string[]).includes('window.detachedInit'));
  assert.ok(allowedEventTopics.includes('db.query.chunk'));
  assert.ok(allowedEventTopics.includes('db.session.state'));
  assert.ok(allowedEventTopics.includes('db.job.log'));
  assert.ok(allowedEventTopics.includes('db.redis.pubsub.message'));
  for (const phaseTopic of [
    'db.diff.progress',
    'db.diff.done',
    'db.monitor.metrics',
    'db.monitor.alert',
    'db.search.hit',
    'db.search.done',
    'db.automation.run',
  ] as const) {
    assert.ok(allowedEventTopics.includes(phaseTopic), `expected ${phaseTopic} in allowedEventTopics`);
    assert.equal(
      (mainProcessEventTopics as readonly string[]).includes(phaseTopic),
      false,
      `${phaseTopic} must not be in mainProcessEventTopics`,
    );
  }
  for (const method of [...coreMethods, ...electronMethods]) {
    assert.equal(isMethod(method), true, `expected ${method} to be whitelisted`);
  }
  assert.equal(isMethod('db.internal.raw'), false);

  assert.equal(isTransferMethod('db.query.readCell'), true);
  assert.equal(isTransferMethod('db.routine.execute'), true);
  assert.equal(isTransferMethod('db.backup.prune'), true);
  assert.equal(isTransferMethod('db.mongo.gridfs.upload'), true);
  assert.equal(isTransferMethod('db.mongo.gridfs.download'), true);
  assert.equal(isTransferMethod('db.mongo.diff'), true);
  assert.equal(isTransferMethod('db.mongo.transfer'), true);
  assert.equal(isTransferMethod('db.mongo.backup'), true);
  assert.equal(isTransferMethod('db.mongo.restore'), true);
  assert.equal(isTransferMethod('db.redis.memoryAnalyze'), true);
  assert.equal(isTransferMethod('db.redis.snapshot'), true);
  assert.equal(isTransferMethod('db.redis.keySync'), true);
  assert.equal(isTransferMethod('db.sqlite.remoteSync'), true);
  assert.equal(isTransferMethod('db.model.exportDictionary'), true);
  assert.equal(isTransferMethod('db.model.reverseEngineer'), true);
  assert.equal(isTransferMethod('db.model.convert'), true);
  assert.equal(isTransferMethod('db.doc.generate'), true);
  assert.equal(isTransferMethod('db.bi.exportReport'), true);
  assert.equal(isTransferMethod('db.automation.remoteDeployApply'), true);
  assert.equal(isTransferMethod('db.workspace.exportEncrypted'), true);
  assert.equal(isTransferMethod('db.workspace.importApply'), true);
  assert.equal(isTransferMethod('db.workspace.exportNcx'), true);
  assert.equal(isTransferMethod('db.workspace.syncRun'), true);
  assert.equal(isTransferMethod('db.model.validate'), false);
  assert.equal(isTransferMethod('db.monitor.setVariable'), false);
  assert.equal(isTransferMethod('db.monitor.alertRule.list'), false);
  assert.equal(isTransferMethod('db.monitor.alertRule.save'), false);
  assert.equal(isTransferMethod('db.monitor.alertRule.delete'), false);
  assert.equal(isTransferMethod('security.lock.status'), false);
  assert.equal(isTransferMethod('security.lock.configure'), false);
  assert.equal(isTransferMethod('security.lock.lock'), false);
  assert.equal(isTransferMethod('security.lock.unlock'), false);
  assert.equal(isTransferMethod('db.diff.dataRows'), false);
  assert.equal(isTransferMethod('db.mongo.createCollection'), false);
  assert.equal(isTransferMethod('db.workspace.importPreview'), false);
  assert.equal(isTransferMethod('db.workspace.importNcxPreview'), false);
  assert.equal(isTransferMethod('db.workspace.syncConfig.get'), false);
  assert.equal(isTransferMethod('db.es.search'), false);
  assert.equal(isTransferMethod('db.driver.catalog'), false);
  assert.equal(isTransferMethod('db.connection.presets'), false);
  assert.equal(isTransferMethod('db.query.lint'), false);
  assert.equal(isTransferMethod('db.query.profile'), false);
  assert.equal(isTransferMethod('db.console.exec'), false);
  assert.equal(isTransferMethod('db.monitor.slowQueries'), false);
  assert.equal(isTransferMethod('db.mongo.find'), false);
  assert.equal(isTransferMethod('db.model.list'), false);
});

test('protocol decodeFrame blocks Go core from spoofing mainProcessEventTopics and enforces seq >= 1', () => {
  assert.equal(mainProcessEventTopics.length, 4);
  for (const topic of mainProcessEventTopics) {
    const forged = Buffer.from(JSON.stringify({ v: VERSION, type: 'event', topic, data: { action: 'mode_database' } }));
    assert.throws(() => decodeFrame(forged), code('BAD_FRAME'), `expected Go event topic ${topic} to be blocked`);
  }
  const forgedDetachedInit = Buffer.from(JSON.stringify({
    v: VERSION,
    type: 'event',
    topic: 'window.detachedInit',
    data: { windowId: 2, title: '订单统计查询', tabKind: 'query', connectionId: 'db-conn-1' },
  }));
  assert.throws(() => decodeFrame(forgedDetachedInit), code('BAD_FRAME'));
  const zeroSeq = Buffer.from(JSON.stringify({ v: VERSION, type: 'event', topic: 'db.job.state', taskId: 'j1', seq: 0, data: {} }));
  assert.throws(() => decodeFrame(zeroSeq), code('BAD_FRAME'));
  const validDbEvents = [
    { v: VERSION, type: 'event', topic: 'db.query.meta', sessionId: 's1', seq: 1, data: { executionId: 'e1' } },
    { v: VERSION, type: 'event', topic: 'db.query.chunk', sessionId: 's1', seq: 2, data: { executionId: 'e1', rows: [] } },
    { v: VERSION, type: 'event', topic: 'db.query.notice', sessionId: 's1', seq: 3, data: { message: 'ok' } },
    { v: VERSION, type: 'event', topic: 'db.query.done', sessionId: 's1', seq: 4, data: { status: 'succeeded' } },
    { v: VERSION, type: 'event', topic: 'db.session.state', sessionId: 's1', seq: 5, data: { state: 'connected' } },
    { v: VERSION, type: 'event', topic: 'db.job.state', taskId: 'j1', seq: 1, data: { state: 'running' } },
    { v: VERSION, type: 'event', topic: 'db.job.progress', taskId: 'j1', seq: 2, data: { percent: 50 } },
    { v: VERSION, type: 'event', topic: 'db.job.log', taskId: 'j1', seq: 3, data: { text: 'done' } },
    {
      v: VERSION,
      type: 'event',
      topic: 'db.redis.pubsub.message',
      sessionId: 's-redis',
      seq: 1,
      data: { subscriptionId: 'sub-1', channel: 'orders.events', payload: '{"ok":true}', receivedAt: '2026-12-15T10:02:00Z' },
    },
    {
      v: VERSION,
      type: 'event',
      topic: 'db.diff.progress',
      seq: 1,
      data: { planId: 'diff-1', kind: 'schema', stage: 'comparing', percent: 50, message: 'comparing orders' },
    },
    {
      v: VERSION,
      type: 'event',
      topic: 'db.diff.done',
      seq: 2,
      data: { planId: 'diff-1', kind: 'schema', status: 'succeeded', elapsedMs: 120 },
    },
    {
      v: VERSION,
      type: 'event',
      topic: 'db.monitor.metrics',
      sessionId: 'mon-sess-1',
      seq: 1,
      data: { subscriptionId: 'mon-sub-1', connectionId: 'conn-1', engine: 'mysql', collectedAt: '2026-12-16T01:00:00Z', connectionsActive: 8 },
    },
    {
      v: VERSION,
      type: 'event',
      topic: 'db.monitor.alert',
      sessionId: 'mon-sess-1',
      seq: 2,
      data: {
        ruleId: 'mon-rule-1',
        ruleName: '连接使用率告警',
        connectionId: 'conn-1',
        metric: 'connections_usage_pct',
        value: 87.5,
        threshold: 80,
        operator: '>=',
        message: '连接使用率 87.5% >= 80% 阈值',
        triggeredAt: '2026-12-16T13:05:00Z',
      },
    },
    {
      v: VERSION,
      type: 'event',
      topic: 'db.search.hit',
      seq: 1,
      data: { searchId: 'search-1', connectionId: 'conn-1', connectionName: 'dev', engine: 'mysql', hitKind: 'object', objectName: 'orders', snippet: 'orders' },
    },
    {
      v: VERSION,
      type: 'event',
      topic: 'db.search.done',
      seq: 2,
      data: { searchId: 'search-1', status: 'succeeded', totalHits: 1, scannedConnections: 1, scannedObjects: 10, elapsedMs: 42 },
    },
    {
      v: VERSION,
      type: 'event',
      topic: 'db.automation.run',
      taskId: 'auto-run-1',
      seq: 1,
      data: {
        runId: 'auto-run-1',
        batchId: 'auto-batch-1',
        triggerType: 'manual',
        state: 'succeeded',
        currentStepIndex: 1,
        totalSteps: 1,
        stepResults: [{ stepId: 'step-1', kind: 'profile', state: 'succeeded', elapsedMs: 1200 }],
        startedAt: '2026-12-16T02:10:00Z',
        endedAt: '2026-12-16T02:10:02Z',
      },
    },
  ];
  for (const frame of validDbEvents) {
    assert.deepEqual(decodeFrame(Buffer.from(JSON.stringify(frame))), frame);
  }
});

test('all 36 dialog.pick purposes separate read, write, and directory semantics with Chinese presets', () => fixture(async root => {
  assert.equal(dialogPurposes.length, 36);
  assert.equal(dialogReadPurposes.length, 17);
  assert.equal(dialogWritePurposes.length, 12);
  assert.equal(dialogDirectoryPurposes.length, 7);

  for (const purpose of dialogPurposes) {
    assert.doesNotThrow(() => validate('dialog.pick', { purpose }), `expected dialog.pick purpose ${purpose} to pass`);
  }
  for (const purpose of dialogReadPurposes) {
    assert.equal(isWritePurpose(purpose), false);
    assert.ok(openDialogOptions[purpose].properties?.includes('openFile'), `expected openFile for ${purpose}`);
    assert.ok(openDialogOptions[purpose].title && openDialogOptions[purpose].buttonLabel);
  }
  for (const purpose of dialogDirectoryPurposes) {
    assert.equal(isWritePurpose(purpose), false);
    assert.ok(openDialogOptions[purpose].properties?.includes('openDirectory'), `expected openDirectory for ${purpose}`);
    assert.ok(openDialogOptions[purpose].title && openDialogOptions[purpose].buttonLabel);
  }
  assert.ok(openDialogOptions.downloadDirectory.properties?.includes('createDirectory'));
  for (const purpose of dialogWritePurposes) {
    assert.equal(isWritePurpose(purpose), true);
    const saveOpts = buildSaveDialogOptions(purpose);
    assert.ok(saveOpts.title && saveOpts.buttonLabel && saveOpts.defaultPath);
    const customOpts = buildSaveDialogOptions(purpose, 'custom-name.dat');
    assert.equal(customOpts.defaultPath, 'custom-name.dat');
  }

  // dbModelExport covers ER models (.rdmodel/.json), ER data dictionaries (.md/.html/.xlsx), and live DB docs (.docx/.pdf).
  const modelExts = (saveDialogPresets.dbModelExport.filters ?? []).flatMap(filter => filter.extensions);
  for (const ext of ['rdmodel', 'json', 'docx', 'pdf', 'md', 'html', 'xlsx', '*']) {
    assert.ok(modelExts.includes(ext), `expected dbModelExport filters to include .${ext}`);
  }
  // dbDataImport & dbDataExport cover all Wave R3 formats including .md/.yaml/.yml/.bson/.resp/.txt.
  const dataImportExts = (openDialogOptions.dbDataImport.filters ?? []).flatMap(filter => filter.extensions);
  for (const ext of ['csv', 'tsv', 'txt', 'xlsx', 'json', 'ndjson', 'xml', 'md', 'yaml', 'yml', 'bson', 'resp', 'sql', '*']) {
    assert.ok(dataImportExts.includes(ext), `expected dbDataImport filters to include .${ext}`);
  }
  const dataExportExts = (saveDialogPresets.dbDataExport.filters ?? []).flatMap(filter => filter.extensions);
  for (const ext of ['csv', 'tsv', 'txt', 'xlsx', 'json', 'jsonl', 'xml', 'html', 'md', 'yaml', 'yml', 'bson', 'resp', 'sql', '*']) {
    assert.ok(dataExportExts.includes(ext), `expected dbDataExport filters to include .${ext}`);
  }
  // dbDiagramExport covers image/vector/PDF exports and BI offline HTML reports (.html).
  const diagramExts = (saveDialogPresets.dbDiagramExport.filters ?? []).flatMap(filter => filter.extensions);
  for (const ext of ['png', 'svg', 'pdf', 'html', '*']) {
    assert.ok(diagramExts.includes(ext), `expected dbDiagramExport filters to include .${ext}`);
  }

  // Matching defaultName extensions promote the matching filter to index 0 (Windows Save Dialog safety).
  assert.deepEqual(buildSaveDialogOptions('dbDiagramExport', 'report.html').filters?.[0]?.extensions, ['html']);
  assert.deepEqual(buildSaveDialogOptions('dbDiagramExport', 'REPORT.HTML').filters?.[0]?.extensions, ['html']);
  assert.deepEqual(buildSaveDialogOptions('dbDiagramExport', 'er.pdf').filters?.[0]?.extensions, ['pdf']);
  assert.deepEqual(buildSaveDialogOptions('dbDiagramExport', 'er.svg').filters?.[0]?.extensions, ['svg']);
  assert.deepEqual(buildSaveDialogOptions('dbDiagramExport', 'chart.png').filters?.[0]?.extensions, ['png']);
  assert.deepEqual(buildSaveDialogOptions('dbDiagramExport', 'custom-name.dat').filters?.[0]?.extensions, ['png']);
  assert.deepEqual(buildSaveDialogOptions('dbDiagramExport', 'noext').filters?.[0]?.extensions, ['png']);
  assert.deepEqual(buildSaveDialogOptions('dbDiagramExport').filters?.[0]?.extensions, ['png']);

  assert.deepEqual(buildSaveDialogOptions('dbModelExport', 'schema.docx').filters?.[0]?.extensions, ['docx']);
  assert.deepEqual(buildSaveDialogOptions('dbModelExport', 'schema.pdf').filters?.[0]?.extensions, ['pdf']);
  assert.deepEqual(buildSaveDialogOptions('dbModelExport', 'dict.md').filters?.[0]?.extensions, ['md']);
  assert.deepEqual(buildSaveDialogOptions('dbModelExport', 'dict.html').filters?.[0]?.extensions, ['html']);
  assert.deepEqual(buildSaveDialogOptions('dbModelExport', 'dict.xlsx').filters?.[0]?.extensions, ['xlsx']);
  assert.deepEqual(buildSaveDialogOptions('dbModelExport', 'model.json').filters?.[0]?.extensions, ['json', 'rdmodel']);
  assert.deepEqual(buildSaveDialogOptions('dbModelExport').filters?.[0]?.extensions, ['rdmodel', 'json']);
  // Presets must remain unmutated after prioritization.
  assert.deepEqual(saveDialogPresets.dbModelExport.filters?.[0]?.extensions, ['rdmodel', 'json']);
  assert.deepEqual(saveDialogPresets.dbDiagramExport.filters?.[0]?.extensions, ['png']);
  // Multi-segment & multi-filter presets also prioritize exact extensions accurately.
  assert.deepEqual(buildSaveDialogOptions('dbDataExport', 'export.xlsx').filters?.[0]?.extensions, ['xlsx']);
  assert.deepEqual(buildSaveDialogOptions('dbDataExport', 'export.txt').filters?.[0]?.extensions, ['txt']);
  assert.deepEqual(buildSaveDialogOptions('dbDataExport', 'export.md').filters?.[0]?.extensions, ['md']);
  assert.deepEqual(buildSaveDialogOptions('dbDataExport', 'export.yaml').filters?.[0]?.extensions, ['yaml', 'yml']);
  assert.deepEqual(buildSaveDialogOptions('dbDataExport', 'export.yml').filters?.[0]?.extensions, ['yml', 'yaml']);
  assert.deepEqual(buildSaveDialogOptions('dbDataExport', 'export.bson').filters?.[0]?.extensions, ['bson']);
  assert.deepEqual(buildSaveDialogOptions('dbDataExport', 'export.resp').filters?.[0]?.extensions, ['resp']);
  assert.deepEqual(saveDialogPresets.dbDataExport.filters?.[0]?.extensions, ['csv', 'tsv']);
  assert.equal(buildOpenDialogOptions('dbDataImport', 'rows.yaml').filters?.[0]?.extensions[0], 'yaml');
  assert.equal(openDialogOptions.dbDataImport.filters?.[0]?.extensions[0], 'csv');
  assert.equal(buildSaveDialogOptions('imageExport', 'app-1.0.tar').filters?.[0]?.extensions[0], 'tar');
  assert.equal(buildSaveDialogOptions('imageExport', 'app-1.0.tar.gz').filters?.[0]?.extensions[0], 'tar.gz');

  // Phase 5 & Wave R4 workspace (.rdws) and Navicat connection (.ncx) dialog filters & defaultName prioritization.
  const wsImportExts = (openDialogOptions.dbWorkspaceImport.filters ?? []).flatMap(filter => filter.extensions);
  assert.ok(wsImportExts.includes('rdws'), 'expected dbWorkspaceImport filters to include .rdws');
  const wsExportExts = (saveDialogPresets.dbWorkspaceExport.filters ?? []).flatMap(filter => filter.extensions);
  assert.ok(wsExportExts.includes('rdws'), 'expected dbWorkspaceExport filters to include .rdws');
  assert.ok(wsExportExts.includes('ncx'), 'expected dbWorkspaceExport filters to include .ncx');
  assert.equal(saveDialogPresets.dbWorkspaceExport.defaultName, 'workspace.rdws');
  assert.deepEqual(buildSaveDialogOptions('dbWorkspaceExport', 'team.rdws').filters?.[0]?.extensions, ['rdws']);
  assert.deepEqual(buildSaveDialogOptions('dbWorkspaceExport', 'team.ncx').filters?.[0]?.extensions, ['ncx']);
  assert.deepEqual(saveDialogPresets.dbWorkspaceExport.filters?.[0]?.extensions, ['rdws']);
  const connExportExts = (saveDialogPresets.dbConnExport.filters ?? []).flatMap(filter => filter.extensions);
  assert.ok(connExportExts.includes('json'), 'expected dbConnExport filters to include .json');
  assert.ok(connExportExts.includes('ncx'), 'expected dbConnExport filters to include .ncx');
  assert.equal(
    saveDialogPresets.dbConnExport.filters?.find(filter => filter.extensions.includes('ncx'))?.name,
    'Navicat 连接文件 (*.ncx)',
  );
  assert.deepEqual(buildSaveDialogOptions('dbConnExport', 'relaydock-connections.ncx').filters?.[0]?.extensions, ['ncx']);
  assert.deepEqual(saveDialogPresets.dbConnExport.filters?.[0]?.extensions, ['json']);
  assert.deepEqual(buildOpenDialogOptions('dbWorkspaceImport', 'team.rdws').filters?.[0]?.extensions, ['rdws', 'json']);
  assert.deepEqual(buildOpenDialogOptions('dbWorkspaceImport', 'team.json').filters?.[0]?.extensions, ['json', 'rdws']);

  const connImportExts = (openDialogOptions.dbConnImport.filters ?? []).flatMap(filter => filter.extensions);
  for (const ext of ['ncx', 'json', 'xml', '*']) {
    assert.ok(connImportExts.includes(ext), `expected dbConnImport filters to include .${ext}`);
  }
  assert.deepEqual(buildOpenDialogOptions('dbConnImport').filters?.[0]?.extensions, ['json', 'ncx', 'xml']);
  assert.deepEqual(buildOpenDialogOptions('dbConnImport', 'connections.ncx').filters?.[0]?.extensions, ['ncx']);
  assert.deepEqual(buildOpenDialogOptions('dbConnImport', 'NAVICAT.NCX').filters?.[0]?.extensions, ['ncx']);
  assert.deepEqual(buildOpenDialogOptions('dbConnImport', 'connections.json').filters?.[0]?.extensions, ['json', 'ncx', 'xml']);
  assert.deepEqual(buildOpenDialogOptions('dbConnImport', 'export.xml').filters?.[0]?.extensions, ['xml', 'json', 'ncx']);
  // Open dialog presets must remain unmutated after prioritization.
  assert.deepEqual(openDialogOptions.dbConnImport.filters?.[0]?.extensions, ['json', 'ncx', 'xml']);
  assert.deepEqual(openDialogOptions.dbWorkspaceImport.filters?.[0]?.extensions, ['rdws', 'json']);

  const existingFile = join(root, 'sample.sqlite');
  const newFile = join(root, 'new-db.sqlite');
  const dir = join(root, 'backups');
  await writeFile(existingFile, 'sqlite-placeholder');
  await mkdir(dir);

  const scope = {};
  const grants = new FileGrants(() => 0);
  // Read purpose requires existing regular file.
  await grants.issue(scope, 'dbSqliteOpen', existingFile);
  await assert.rejects(grants.issue(scope, 'dbSqliteOpen', newFile), code('LOCAL_PATH_CHANGED'));
  await assert.rejects(grants.issue(scope, 'dbSqliteOpen', dir), code('LOCAL_PATH_CHANGED'));
  // Write purpose permits non-existent file but rejects existing directory.
  await grants.issue(scope, 'dbSqliteCreate', newFile);
  await grants.issue(scope, 'dbSqliteCreate', existingFile);
  await assert.rejects(grants.issue(scope, 'dbSqliteCreate', dir), code('LOCAL_PATH_CHANGED'));
  // Directory purpose requires existing directory and rejects regular file.
  await grants.issue(scope, 'dbBackupDir', dir);
  await assert.rejects(grants.issue(scope, 'dbBackupDir', existingFile), code('LOCAL_PATH_CHANGED'));
  await grants.issue(scope, 'dbGitSyncDir', dir);
  await assert.rejects(grants.issue(scope, 'dbGitSyncDir', existingFile), code('LOCAL_PATH_CHANGED'));
}));

test('FileGrants translates all DB file token fields with strict purpose checks and atomic consumption', () => fixture(async root => {
  const sqliteFile = join(root, 'app.sqlite');
  const sshKeyFile = join(root, 'jump.pem');
  const caFile = join(root, 'ca.pem');
  const certFile = join(root, 'client.crt');
  const tlsKeyFile = join(root, 'client.key');
  const blobInFile = join(root, 'photo.png');
  const blobOutFile = join(root, 'exported.bin');
  const sqlInFile = join(root, 'init.sql');
  const sqlOutFile = join(root, 'dump.sql');
  const dataInFile = join(root, 'rows.csv');
  const dataOutFile = join(root, 'rows-out.csv');
  const backupOutFile = join(root, 'backup.rdbak');
  const restoreInFile = join(root, 'restore.rdbak');
  const backupDir = join(root, 'backup-dir');

  await Promise.all([
    writeFile(sqliteFile, 'sqlite'),
    writeFile(sshKeyFile, 'ssh-key'),
    writeFile(caFile, 'ca'),
    writeFile(certFile, 'cert'),
    writeFile(tlsKeyFile, 'tls-key'),
    writeFile(blobInFile, 'png-bytes'),
    writeFile(sqlInFile, 'SELECT 1;'),
    writeFile(dataInFile, 'a,b\n1,2\n'),
    writeFile(restoreInFile, 'backup-bytes'),
    mkdir(backupDir),
  ]);

  const scope = {};
  const grants = new FileGrants(() => 0);
  const gSqlite = await grants.issue(scope, 'dbSqliteOpen', sqliteFile);
  const gSshKey = await grants.issue(scope, 'key', sshKeyFile);
  const gCa = await grants.issue(scope, 'dbTlsCa', caFile);
  const gCert = await grants.issue(scope, 'dbTlsCert', certFile);
  const gTlsKey = await grants.issue(scope, 'dbTlsKey', tlsKeyFile);
  const gBlobIn = await grants.issue(scope, 'dbBlobImport', blobInFile);
  const gBlobOut = await grants.issue(scope, 'dbBlobExport', blobOutFile);
  const gSqlIn = await grants.issue(scope, 'dbSqlOpen', sqlInFile);
  const gSqlOut = await grants.issue(scope, 'dbSqlSave', sqlOutFile);
  const gDataIn = await grants.issue(scope, 'dbDataImport', dataInFile);
  const gDataOut = await grants.issue(scope, 'dbDataExport', dataOutFile);
  const gBackupOut = await grants.issue(scope, 'dbBackupSave', backupOutFile);
  const gRestoreIn = await grants.issue(scope, 'dbRestoreFile', restoreInFile);
  const gBackupDir = await grants.issue(scope, 'dbBackupDir', backupDir);

  // 1. db.connection.probe does not consume tokens; db.connection.save consumes atomically.
  const connPayload = {
    connection: {
      name: 'SQLite + TLS + SSH',
      engine: 'sqlite',
      transportMode: 'standalone_ssh',
      fileToken: gSqlite.token,
      sshTunnel: { address: 'jump.local', port: 22, username: 'ops', auth: 'key', keyToken: gSshKey.token },
      tlsMode: 'verify-full',
      tls: { mode: 'verify-full', caToken: gCa.token, certToken: gCert.token, keyToken: gTlsKey.token },
      proxy: { enabled: true, scheme: 'socks5h', host: '127.0.0.1', port: 1080, username: 'alice' },
      hideSystemDatabases: true,
      cloudPreset: 'aws-rds-mysql',
    },
    proxyPassword: 'synthetic-conn-proxy-secret',
  };
  const probed = await grants.translate('db.connection.probe', connPayload, scope);
  assert.deepEqual(probed, {
    connection: {
      name: 'SQLite + TLS + SSH',
      engine: 'sqlite',
      transportMode: 'standalone_ssh',
      fileToken: sqliteFile,
      sshTunnel: { address: 'jump.local', port: 22, username: 'ops', auth: 'key', keyToken: sshKeyFile },
      tlsMode: 'verify-full',
      tls: { mode: 'verify-full', caToken: caFile, certToken: certFile, keyToken: tlsKeyFile },
      proxy: { enabled: true, scheme: 'socks5h', host: '127.0.0.1', port: 1080, username: 'alice' },
      hideSystemDatabases: true,
      cloudPreset: 'aws-rds-mysql',
    },
    proxyPassword: 'synthetic-conn-proxy-secret',
  });
  // Wrong purpose on one nested TLS token must reject without consuming valid earlier tokens.
  await assert.rejects(
    grants.translate('db.connection.save', {
      connection: {
        ...connPayload.connection,
        tls: { mode: 'verify-full', caToken: gCa.token, certToken: gCert.token, keyToken: gCa.token },
      },
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  // Reject fileToken for non-sqlite engine and sshTunnel.keyToken for password auth.
  await assert.rejects(
    grants.translate('db.connection.probe', {
      connection: { name: 'Bad', engine: 'mysql', transportMode: 'direct', fileToken: gSqlite.token },
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.connection.probe', {
      connection: {
        name: 'BadSSH',
        engine: 'mysql',
        transportMode: 'standalone_ssh',
        sshTunnel: { address: 'jump.local', port: 22, username: 'ops', auth: 'password', keyToken: gSshKey.token },
      },
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  // Valid save consumes all 5 tokens cleanly.
  const saved = await grants.translate('db.connection.save', connPayload, scope);
  assert.deepEqual(saved, probed);
  await assert.rejects(grants.translate('db.connection.save', connPayload, scope), code('DIALOG_TOKEN_INVALID'));

  // 2. db.query.readCell exportToken
  await assert.rejects(
    grants.translate('db.query.readCell', { cellId: 'c1', exportToken: gBlobIn.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.query.readCell', { cellId: 'c1', exportToken: gBlobOut.token }, scope),
    { cellId: 'c1', exportToken: blobOutFile },
  );
  await assert.rejects(
    grants.translate('db.query.readCell', { cellId: 'c1', exportToken: gBlobOut.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 3. db.data.applyChanges blobTokens (previewOnly=true keeps token; commit consumes atomically) & preserves hexUpdates
  const changeParams = {
    sessionId: 's1',
    table: 'files',
    changes: [
      { op: 'insert', values: { name: 'a' }, blobTokens: { content: gBlobIn.token }, hexUpdates: { digest: 'deadbeef' } },
      { op: 'update', key: { id: 2 }, blobTokens: { content: gBlobIn.token } },
    ],
    previewOnly: true,
  };
  assert.deepEqual(await grants.translate('db.data.applyChanges', changeParams, scope), {
    ...changeParams,
    changes: [
      { op: 'insert', values: { name: 'a' }, blobTokens: { content: blobInFile }, hexUpdates: { digest: 'deadbeef' } },
      { op: 'update', key: { id: 2 }, blobTokens: { content: blobInFile } },
    ],
  });
  const committedChanges = await grants.translate('db.data.applyChanges', { ...changeParams, previewOnly: false }, scope);
  assert.equal((committedChanges.changes as { blobTokens: Record<string, string> }[])[0].blobTokens.content, blobInFile);
  assert.equal((committedChanges.changes as { hexUpdates?: Record<string, string> }[])[0].hexUpdates?.digest, 'deadbeef');
  await assert.rejects(
    grants.translate('db.data.applyChanges', { ...changeParams, previewOnly: false }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 4. db.job.validate (non-consuming) and db.job.start (consuming)
  assert.deepEqual(
    await grants.translate('db.job.validate', { kind: 'import', requestKey: 'k1', sourceToken: gDataIn.token }, scope),
    { kind: 'import', requestKey: 'k1', sourceToken: dataInFile },
  );
  assert.deepEqual(
    await grants.translate('db.job.start', { kind: 'import', requestKey: 'k1', sourceToken: gDataIn.token }, scope),
    { kind: 'import', requestKey: 'k1', sourceToken: dataInFile },
  );
  await assert.rejects(
    grants.translate('db.job.start', { kind: 'import', requestKey: 'k2', sourceToken: gDataIn.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  // Disallowed token slots per job kind
  await assert.rejects(
    grants.translate('db.job.validate', { kind: 'export', requestKey: 'k3', sourceToken: gSqlIn.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.job.validate', { kind: 'restore', requestKey: 'k4', sourceToken: gRestoreIn.token, outputToken: gSqlOut.token, mode: 'execute' }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  // Restore with mode='extract_sql' allows both sourceToken and outputToken and consumes both on start.
  assert.deepEqual(
    await grants.translate('db.job.validate', { kind: 'restore', requestKey: 'k5', sourceToken: gRestoreIn.token, outputToken: gSqlOut.token, mode: 'extract_sql' }, scope),
    { kind: 'restore', requestKey: 'k5', sourceToken: restoreInFile, outputToken: sqlOutFile, mode: 'extract_sql' },
  );
  assert.deepEqual(
    await grants.translate('db.job.start', { kind: 'restore', requestKey: 'k5', sourceToken: gRestoreIn.token, outputToken: gSqlOut.token, mode: 'extract_sql' }, scope),
    { kind: 'restore', requestKey: 'k5', sourceToken: restoreInFile, outputToken: sqlOutFile, mode: 'extract_sql' },
  );
  await assert.rejects(
    grants.translate('db.job.start', { kind: 'restore', requestKey: 'k6', sourceToken: gRestoreIn.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.job.start', { kind: 'export', requestKey: 'k7', outputToken: gDataOut.token }, scope),
    { kind: 'export', requestKey: 'k7', outputToken: dataOutFile },
  );
  assert.deepEqual(
    await grants.translate('db.job.start', { kind: 'run_sql_file', requestKey: 'k8', sourceToken: gSqlIn.token }, scope),
    { kind: 'run_sql_file', requestKey: 'k8', sourceToken: sqlInFile },
  );
  assert.deepEqual(
    await grants.translate('db.job.start', { kind: 'backup', requestKey: 'k9', outputToken: gBackupOut.token }, scope),
    { kind: 'backup', requestKey: 'k9', outputToken: backupOutFile },
  );
  assert.deepEqual(
    await grants.translate('db.job.validate', { kind: 'backup', requestKey: 'k10', outputToken: gBackupDir.token }, scope),
    { kind: 'backup', requestKey: 'k10', outputToken: backupDir },
  );

  // Restore with restoreOptions.mode='extract_sql' (without top-level mode) allows outputToken; conflicting modes reject.
  const gRestoreIn2 = await grants.issue(scope, 'dbRestoreFile', restoreInFile);
  const gSqlOut2 = await grants.issue(scope, 'dbSqlSave', join(root, 'extracted.sql'));
  await assert.rejects(
    grants.translate('db.job.validate', {
      kind: 'restore',
      requestKey: 'k11-conflict',
      sourceToken: gRestoreIn2.token,
      outputToken: gSqlOut2.token,
      mode: 'execute',
      restoreOptions: { mode: 'extract_sql' },
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.job.validate', {
      kind: 'restore',
      requestKey: 'k11-ok',
      sourceToken: gRestoreIn2.token,
      outputToken: gSqlOut2.token,
      restoreOptions: { mode: 'extract_sql' },
    }, scope),
    {
      kind: 'restore',
      requestKey: 'k11-ok',
      sourceToken: restoreInFile,
      outputToken: join(root, 'extracted.sql'),
      restoreOptions: { mode: 'extract_sql' },
    },
  );

  // 5. Phase 2: db.import.inspectFile does NOT consume dbDataImport token so db.job.validate/start(import) can reuse it.
  const gImportInspect = await grants.issue(scope, 'dbDataImport', dataInFile);
  const gWrongInspect = await grants.issue(scope, 'dbBlobImport', blobInFile);
  await assert.rejects(
    grants.translate('db.import.inspectFile', { fileToken: gWrongInspect.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.import.inspectFile', { fileToken: gImportInspect.token, format: 'csv', hasHeader: true }, scope),
    { fileToken: dataInFile, format: 'csv', hasHeader: true },
  );
  // Second inspect call + db.job.validate + db.job.start(import) all succeed; start consumes token.
  assert.deepEqual(
    await grants.translate('db.import.inspectFile', { fileToken: gImportInspect.token, format: 'csv', maxPreviewRows: 50 }, scope),
    { fileToken: dataInFile, format: 'csv', maxPreviewRows: 50 },
  );
  assert.deepEqual(
    await grants.translate('db.job.validate', { kind: 'import', requestKey: 'imp-1', sourceToken: gImportInspect.token }, scope),
    { kind: 'import', requestKey: 'imp-1', sourceToken: dataInFile },
  );
  assert.deepEqual(
    await grants.translate('db.job.start', { kind: 'import', requestKey: 'imp-1', sourceToken: gImportInspect.token }, scope),
    { kind: 'import', requestKey: 'imp-1', sourceToken: dataInFile },
  );
  await assert.rejects(
    grants.translate('db.import.inspectFile', { fileToken: gImportInspect.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 6. Phase 2: db.mongo.gridfs.upload consumes dbBlobImport or dbDataImport single-use; rejects unrelated purposes.
  const gGridUploadBlob = await grants.issue(scope, 'dbBlobImport', blobInFile);
  const gGridUploadData = await grants.issue(scope, 'dbDataImport', dataInFile);
  const gGridWrongIn = await grants.issue(scope, 'dbSqlOpen', sqlInFile);
  await assert.rejects(
    grants.translate('db.mongo.gridfs.upload', {
      sessionId: 's-m', database: 'app', filename: 'bad.sql', fileToken: gGridWrongIn.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.mongo.gridfs.upload', {
      sessionId: 's-m', database: 'app', filename: 'photo.png', fileToken: gGridUploadBlob.token,
    }, scope),
    { sessionId: 's-m', database: 'app', filename: 'photo.png', fileToken: blobInFile },
  );
  await assert.rejects(
    grants.translate('db.mongo.gridfs.upload', {
      sessionId: 's-m', database: 'app', filename: 'photo.png', fileToken: gGridUploadBlob.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.mongo.gridfs.upload', {
      sessionId: 's-m', database: 'app', filename: 'rows.csv', fileToken: gGridUploadData.token,
    }, scope),
    { sessionId: 's-m', database: 'app', filename: 'rows.csv', fileToken: dataInFile },
  );
  await assert.rejects(
    grants.translate('db.mongo.gridfs.upload', {
      sessionId: 's-m', database: 'app', filename: 'rows.csv', fileToken: gGridUploadData.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 7. Phase 2: db.mongo.gridfs.download consumes dbBlobExport or dbDataExport single-use; rejects unrelated purposes.
  const gridOutBlob = join(root, 'gridfs-blob.bin');
  const gridOutData = join(root, 'gridfs-data.json');
  const gGridDownBlob = await grants.issue(scope, 'dbBlobExport', gridOutBlob);
  const gGridDownData = await grants.issue(scope, 'dbDataExport', gridOutData);
  const gGridWrongOut = await grants.issue(scope, 'dbSqlSave', join(root, 'wrong.sql'));
  await assert.rejects(
    grants.translate('db.mongo.gridfs.download', {
      sessionId: 's-m', database: 'app', fileId: 'f1', outputToken: gGridWrongOut.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.mongo.gridfs.download', {
      sessionId: 's-m', database: 'app', fileId: 'f1', outputToken: gGridDownBlob.token,
    }, scope),
    { sessionId: 's-m', database: 'app', fileId: 'f1', outputToken: gridOutBlob },
  );
  await assert.rejects(
    grants.translate('db.mongo.gridfs.download', {
      sessionId: 's-m', database: 'app', fileId: 'f1', outputToken: gGridDownBlob.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.mongo.gridfs.download', {
      sessionId: 's-m', database: 'app', fileId: 'f2', outputToken: gGridDownData.token,
    }, scope),
    { sessionId: 's-m', database: 'app', fileId: 'f2', outputToken: gridOutData },
  );
  await assert.rejects(
    grants.translate('db.mongo.gridfs.download', {
      sessionId: 's-m', database: 'app', fileId: 'f2', outputToken: gGridDownData.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 8. Phase 3: transfer / schema_sync / data_sync / data_gen require toSqlFile===true for outputToken (dbSqlSave),
  //    and data_gen optionally accepts sourceToken (dbDataImport) with atomic validate/start consumption.
  const phase3ToSqlJobs = [
    ['transfer', 'transferOptions', { tables: ['orders'], includeStructure: true, includeData: true }],
    ['schema_sync', 'schemaSyncOptions', { planId: 'plan-s1', itemIds: ['item-1'] }],
    ['data_sync', 'dataSyncOptions', { planId: 'plan-d1', tables: [{ table: 'orders', applyInserts: true, applyUpdates: true, applyDeletes: false }] }],
  ] as const;
  for (const [jobKind, optKey, baseOpts] of phase3ToSqlJobs) {
    const outFile = join(root, `${jobKind}.sql`);
    const gOutSql = await grants.issue(scope, 'dbSqlSave', outFile);
    const gWrongOut = await grants.issue(scope, 'dbDataExport', join(root, `${jobKind}.csv`));
    const gDisallowedSrc = await grants.issue(scope, 'dbDataImport', dataInFile);

    // Reject outputToken when toSqlFile is missing or false, or conflicts with generic options.toSqlFile.
    await assert.rejects(
      grants.translate('db.job.validate', { kind: jobKind, requestKey: `p3-${jobKind}-no-flag`, outputToken: gOutSql.token, [optKey]: baseOpts }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
    await assert.rejects(
      grants.translate('db.job.validate', { kind: jobKind, requestKey: `p3-${jobKind}-false`, outputToken: gOutSql.token, [optKey]: { ...baseOpts, toSqlFile: false } }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
    await assert.rejects(
      grants.translate('db.job.validate', { kind: jobKind, requestKey: `p3-${jobKind}-conflict`, outputToken: gOutSql.token, [optKey]: { ...baseOpts, toSqlFile: true }, options: { toSqlFile: false } }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
    // Reject wrong output purpose and disallowed sourceToken.
    await assert.rejects(
      grants.translate('db.job.validate', { kind: jobKind, requestKey: `p3-${jobKind}-bad-purpose`, outputToken: gWrongOut.token, [optKey]: { ...baseOpts, toSqlFile: true } }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
    await assert.rejects(
      grants.translate('db.job.validate', { kind: jobKind, requestKey: `p3-${jobKind}-bad-src`, sourceToken: gDisallowedSrc.token, [optKey]: baseOpts }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
    // Valid validate preserves token; start consumes atomically.
    const validPayload = { kind: jobKind, requestKey: `p3-${jobKind}-ok`, outputToken: gOutSql.token, [optKey]: { ...baseOpts, toSqlFile: true } };
    assert.deepEqual(
      await grants.translate('db.job.validate', validPayload, scope),
      { ...validPayload, outputToken: outFile },
    );
    assert.deepEqual(
      await grants.translate('db.job.start', validPayload, scope),
      { ...validPayload, outputToken: outFile },
    );
    await assert.rejects(
      grants.translate('db.job.start', validPayload, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }

  // data_gen: supports optional sourceToken (dbDataImport) + outputToken (dbSqlSave when toSqlFile===true) with atomic consumption.
  const dataGenSqlFile = join(root, 'datagen.sql');
  const gGenSrc = await grants.issue(scope, 'dbDataImport', dataInFile);
  const gGenOut = await grants.issue(scope, 'dbSqlSave', dataGenSqlFile);
  const gGenWrongSrc = await grants.issue(scope, 'dbSqlOpen', sqlInFile);
  const genBase = { tables: [{ table: 'customers', rowCount: 10, columns: [{ column: 'id', generator: 'sequence' }] }] };

  await assert.rejects(
    grants.translate('db.job.validate', { kind: 'data_gen', requestKey: 'p3-gen-bad-src', sourceToken: gGenWrongSrc.token, dataGenOptions: genBase }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  // Failing outputToken (toSqlFile missing) must NOT consume the valid sourceToken.
  await assert.rejects(
    grants.translate('db.job.start', { kind: 'data_gen', requestKey: 'p3-gen-no-tosql', sourceToken: gGenSrc.token, outputToken: gGenOut.token, dataGenOptions: genBase }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  const genBothPayload = {
    kind: 'data_gen',
    requestKey: 'p3-gen-both',
    sourceToken: gGenSrc.token,
    outputToken: gGenOut.token,
    dataGenOptions: { ...genBase, toSqlFile: true },
  };
  assert.deepEqual(
    await grants.translate('db.job.validate', genBothPayload, scope),
    { ...genBothPayload, sourceToken: dataInFile, outputToken: dataGenSqlFile },
  );
  assert.deepEqual(
    await grants.translate('db.job.start', genBothPayload, scope),
    { ...genBothPayload, sourceToken: dataInFile, outputToken: dataGenSqlFile },
  );
  // Both tokens consumed on start.
  await assert.rejects(
    grants.translate('db.job.validate', { kind: 'data_gen', requestKey: 'p3-gen-reused-src', sourceToken: gGenSrc.token, dataGenOptions: genBase }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.job.validate', { kind: 'data_gen', requestKey: 'p3-gen-reused-out', outputToken: gGenOut.token, dataGenOptions: { ...genBase, toSqlFile: true } }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 9. Phase 4: db.model.reverseFromSql, db.model.forwardDDL, db.model.exportDictionary,
  //    db.bi.datasource.query (non-consuming local_file only), db.bi.exportReport.
  const modelSqlFile = join(root, 'schema.rdmodel');
  const modelDdlOut = join(root, 'forward.sql');
  const dictModelOut = join(root, 'dict-model.md');
  const dictDataOut = join(root, 'dict-data.xlsx');
  const dictDiagramOut = join(root, 'dict-diagram.html');
  const reportDiagramOut = join(root, 'report-diagram.html');
  const reportDataOut = join(root, 'report-data.html');
  await writeFile(modelSqlFile, 'CREATE TABLE orders (id BIGINT PRIMARY KEY);');

  // 9a. db.model.reverseFromSql: optional fileToken accepts dbModelImport or dbSqlOpen (single-use)
  assert.deepEqual(
    await grants.translate('db.model.reverseFromSql', { name: 'Inline', targetEngine: 'mysql', sqlText: 'CREATE TABLE t (id INT);' }, scope),
    { name: 'Inline', targetEngine: 'mysql', sqlText: 'CREATE TABLE t (id INT);' },
  );
  const gModelIn = await grants.issue(scope, 'dbModelImport', modelSqlFile);
  const gModelSqlIn = await grants.issue(scope, 'dbSqlOpen', sqlInFile);
  const gWrongModelIn = await grants.issue(scope, 'dbDataImport', dataInFile);
  await assert.rejects(
    grants.translate('db.model.reverseFromSql', { name: 'Bad', targetEngine: 'mysql', fileToken: gWrongModelIn.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.model.reverseFromSql', { name: 'FromModel', targetEngine: 'mysql', fileToken: gModelIn.token }, scope),
    { name: 'FromModel', targetEngine: 'mysql', fileToken: modelSqlFile },
  );
  await assert.rejects(
    grants.translate('db.model.reverseFromSql', { name: 'Reused', targetEngine: 'mysql', fileToken: gModelIn.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.model.reverseFromSql', { name: 'FromSql', targetEngine: 'postgresql', fileToken: gModelSqlIn.token }, scope),
    { name: 'FromSql', targetEngine: 'postgresql', fileToken: sqlInFile },
  );
  await assert.rejects(
    grants.translate('db.model.reverseFromSql', { name: 'ReusedSql', targetEngine: 'postgresql', fileToken: gModelSqlIn.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 9b. db.model.forwardDDL: optional outputToken accepts dbSqlSave (single-use)
  assert.deepEqual(
    await grants.translate('db.model.forwardDDL', { modelId: 'm-1', targetEngine: 'mysql' }, scope),
    { modelId: 'm-1', targetEngine: 'mysql' },
  );
  const gFwdSql = await grants.issue(scope, 'dbSqlSave', modelDdlOut);
  const gFwdWrong = await grants.issue(scope, 'dbDataExport', join(root, 'wrong-ddl.csv'));
  await assert.rejects(
    grants.translate('db.model.forwardDDL', { modelId: 'm-1', outputToken: gFwdWrong.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.model.forwardDDL', { modelId: 'm-1', outputToken: gFwdSql.token }, scope),
    { modelId: 'm-1', outputToken: modelDdlOut },
  );
  await assert.rejects(
    grants.translate('db.model.forwardDDL', { modelId: 'm-1', outputToken: gFwdSql.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 9c. db.model.exportDictionary: outputToken accepts dbModelExport / dbDataExport / dbDiagramExport (single-use)
  const gDictModel = await grants.issue(scope, 'dbModelExport', dictModelOut);
  const gDictData = await grants.issue(scope, 'dbDataExport', dictDataOut);
  const gDictDiagram = await grants.issue(scope, 'dbDiagramExport', dictDiagramOut);
  const gDictWrong = await grants.issue(scope, 'dbSqlSave', join(root, 'dict-wrong.sql'));
  await assert.rejects(
    grants.translate('db.model.exportDictionary', { modelId: 'm-1', format: 'markdown', outputToken: gDictWrong.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  for (const [grantItem, expectedPath, fmt] of [
    [gDictModel, dictModelOut, 'markdown'],
    [gDictData, dictDataOut, 'xlsx'],
    [gDictDiagram, dictDiagramOut, 'html'],
  ] as const) {
    assert.deepEqual(
      await grants.translate('db.model.exportDictionary', { modelId: 'm-1', format: fmt, outputToken: grantItem.token }, scope),
      { modelId: 'm-1', format: fmt, outputToken: expectedPath },
    );
    await assert.rejects(
      grants.translate('db.model.exportDictionary', { modelId: 'm-1', format: fmt, outputToken: grantItem.token }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }

  // 9d. db.bi.datasource.query: fileToken ONLY when sourceType === 'local_file', accepts dbDataImport WITHOUT consuming (reusable for chart refresh)
  const gBiFile = await grants.issue(scope, 'dbDataImport', dataInFile);
  const gBiWrong = await grants.issue(scope, 'dbSqlOpen', sqlInFile);
  await assert.rejects(
    grants.translate('db.bi.datasource.query', { sourceType: 'db_query', connectionId: 'c1', sql: 'SELECT 1', fileToken: gBiFile.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.bi.datasource.query', { sourceType: 'db_table', connectionId: 'c1', table: 'orders', fileToken: gBiFile.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.bi.datasource.query', { sourceType: 'local_file', fileToken: gBiWrong.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  // Repeated BI refreshes keep working without consuming the dbDataImport grant.
  for (let refresh = 0; refresh < 3; refresh++) {
    assert.deepEqual(
      await grants.translate('db.bi.datasource.query', { sourceType: 'local_file', fileToken: gBiFile.token, limit: 100 }, scope),
      { sourceType: 'local_file', fileToken: dataInFile, limit: 100 },
    );
  }
  assert.deepEqual(
    await grants.translate('db.bi.datasource.query', { sourceType: 'db_query', connectionId: 'c1', sql: 'SELECT 1' }, scope),
    { sourceType: 'db_query', connectionId: 'c1', sql: 'SELECT 1' },
  );

  // 9e. db.bi.exportReport: outputToken accepts dbDiagramExport or dbDataExport (single-use)
  const gReportDiagram = await grants.issue(scope, 'dbDiagramExport', reportDiagramOut);
  const gReportData = await grants.issue(scope, 'dbDataExport', reportDataOut);
  const gReportWrong = await grants.issue(scope, 'dbModelExport', join(root, 'wrong-report.rdmodel'));
  await assert.rejects(
    grants.translate('db.bi.exportReport', {
      title: '销售周报', format: 'html', sections: [{ title: '总览' }], outputToken: gReportWrong.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  for (const [grantItem, expectedPath] of [
    [gReportDiagram, reportDiagramOut],
    [gReportData, reportDataOut],
  ] as const) {
    assert.deepEqual(
      await grants.translate('db.bi.exportReport', {
        title: '销售周报', format: 'html', sections: [{ title: '总览' }], outputToken: grantItem.token,
      }, scope),
      { title: '销售周报', format: 'html', sections: [{ title: '总览' }], outputToken: expectedPath },
    );
    await assert.rejects(
      grants.translate('db.bi.exportReport', {
        title: '销售周报', format: 'html', sections: [{ title: '总览' }], outputToken: grantItem.token,
      }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }

  // 10. Phase 5: db.workspace.exportEncrypted, importPreview/importApply, importNcxPreview/importNcxApply,
  //     syncConfig.save (git_dir only, single-use), syncRun (non-consuming across repeated pushes/pulls).
  const wsExportOut = join(root, 'workspace-out.rdws');
  const wsImportFile = join(root, 'workspace-in.rdws');
  const ncxImportFile = join(root, 'navicat.ncx');
  const gitSyncDir = join(root, 'git-sync-repo');
  const gitSyncDir2 = join(root, 'git-sync-repo-2');
  await Promise.all([
    writeFile(wsImportFile, '{"formatVersion":1}'),
    writeFile(ncxImportFile, '<Connections Ver="1.1"></Connections>'),
    mkdir(gitSyncDir),
    mkdir(gitSyncDir2),
  ]);

  // 10a. db.workspace.exportEncrypted: outputToken accepts dbWorkspaceExport (single-use)
  const gWsOut = await grants.issue(scope, 'dbWorkspaceExport', wsExportOut);
  const gWsWrongOut = await grants.issue(scope, 'dbConnExport', join(root, 'wrong-conn.json'));
  await assert.rejects(
    grants.translate('db.workspace.exportEncrypted', { outputToken: gWsWrongOut.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.workspace.exportEncrypted', { outputToken: gWsOut.token, includeSecrets: false }, scope),
    { outputToken: wsExportOut, includeSecrets: false },
  );
  await assert.rejects(
    grants.translate('db.workspace.exportEncrypted', { outputToken: gWsOut.token, includeSecrets: false }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 10b. db.workspace.importPreview (non-consuming) -> db.workspace.importApply (single-use)
  const gWsIn = await grants.issue(scope, 'dbWorkspaceImport', wsImportFile);
  const gNcxInForWrong = await grants.issue(scope, 'dbConnImport', ncxImportFile);
  await assert.rejects(
    grants.translate('db.workspace.importPreview', { fileToken: gNcxInForWrong.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.workspace.importApply', { fileToken: gNcxInForWrong.token, conflictPolicy: 'skip' }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  for (let previewAttempt = 0; previewAttempt < 2; previewAttempt++) {
    assert.deepEqual(
      await grants.translate('db.workspace.importPreview', { fileToken: gWsIn.token }, scope),
      { fileToken: wsImportFile },
    );
  }
  assert.deepEqual(
    await grants.translate('db.workspace.importApply', { fileToken: gWsIn.token, conflictPolicy: 'overwrite', confirmed: true }, scope),
    { fileToken: wsImportFile, conflictPolicy: 'overwrite', confirmed: true },
  );
  await assert.rejects(
    grants.translate('db.workspace.importApply', { fileToken: gWsIn.token, conflictPolicy: 'skip' }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.workspace.importPreview', { fileToken: gWsIn.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 10c. db.workspace.importNcxPreview (non-consuming) -> db.workspace.importNcxApply (single-use)
  const gWsInForWrong = await grants.issue(scope, 'dbWorkspaceImport', wsImportFile);
  await assert.rejects(
    grants.translate('db.workspace.importNcxPreview', { fileToken: gWsInForWrong.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.workspace.importNcxApply', { fileToken: gWsInForWrong.token, conflictPolicy: 'skip' }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  for (let previewAttempt = 0; previewAttempt < 2; previewAttempt++) {
    assert.deepEqual(
      await grants.translate('db.workspace.importNcxPreview', { fileToken: gNcxInForWrong.token, decryptPasswords: true }, scope),
      { fileToken: ncxImportFile, decryptPasswords: true },
    );
  }
  assert.deepEqual(
    await grants.translate('db.workspace.importNcxApply', { fileToken: gNcxInForWrong.token, conflictPolicy: 'rename', selectedIndexes: [0] }, scope),
    { fileToken: ncxImportFile, conflictPolicy: 'rename', selectedIndexes: [0] },
  );
  await assert.rejects(
    grants.translate('db.workspace.importNcxApply', { fileToken: gNcxInForWrong.token, conflictPolicy: 'rename' }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.workspace.importNcxPreview', { fileToken: gNcxInForWrong.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 10d. db.workspace.syncConfig.save: optional dirToken allowed ONLY for mode === 'git_dir' (single-use)
  const gSyncSave = await grants.issue(scope, 'dbGitSyncDir', gitSyncDir);
  const gWrongSyncDir = await grants.issue(scope, 'dbBackupDir', backupDir);
  // Without dirToken passes through unchanged.
  assert.deepEqual(
    await grants.translate('db.workspace.syncConfig.save', { config: { mode: 'webdav', webdavUrl: 'https://dav.local.invalid/ws' } }, scope),
    { config: { mode: 'webdav', webdavUrl: 'https://dav.local.invalid/ws' } },
  );
  // Non-git_dir modes reject dirToken without consuming the grant.
  for (const mode of ['disabled', 'webdav', 's3'] as const) {
    await assert.rejects(
      grants.translate('db.workspace.syncConfig.save', { config: { mode }, dirToken: gSyncSave.token }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }
  // Wrong directory purpose rejected.
  await assert.rejects(
    grants.translate('db.workspace.syncConfig.save', { config: { mode: 'git_dir' }, dirToken: gWrongSyncDir.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  // Valid git_dir save translates and consumes once.
  assert.deepEqual(
    await grants.translate('db.workspace.syncConfig.save', { config: { mode: 'git_dir', encryptRemote: true }, dirToken: gSyncSave.token }, scope),
    { config: { mode: 'git_dir', encryptRemote: true }, dirToken: gitSyncDir },
  );
  await assert.rejects(
    grants.translate('db.workspace.syncConfig.save', { config: { mode: 'git_dir' }, dirToken: gSyncSave.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 10e. db.workspace.syncRun: optional dirToken accepts dbGitSyncDir WITHOUT consuming (reusable across push/pull/status)
  const gSyncRun = await grants.issue(scope, 'dbGitSyncDir', gitSyncDir2);
  assert.deepEqual(
    await grants.translate('db.workspace.syncRun', { direction: 'status' }, scope),
    { direction: 'status' },
  );
  await assert.rejects(
    grants.translate('db.workspace.syncRun', { direction: 'push', dirToken: gWrongSyncDir.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  assert.deepEqual(
    await grants.translate('db.workspace.syncRun', { direction: 'push', dirToken: gSyncRun.token, confirmed: true }, scope),
    { direction: 'push', dirToken: gitSyncDir2, confirmed: true },
  );
  // Simulating syncRun writing snapshot files inside gitSyncDir2 must NOT break subsequent syncRun calls on the same real directory.
  await writeFile(join(gitSyncDir2, 'workspace.rdws'), 'snapshot-v1');
  assert.deepEqual(
    await grants.translate('db.workspace.syncRun', { direction: 'status', dirToken: gSyncRun.token }, scope),
    { direction: 'status', dirToken: gitSyncDir2 },
  );
  assert.deepEqual(
    await grants.translate('db.workspace.syncRun', { direction: 'pull', dirToken: gSyncRun.token, conflictPolicy: 'skip' }, scope),
    { direction: 'pull', dirToken: gitSyncDir2, conflictPolicy: 'skip' },
  );
  // Replacing the directory itself with a brand new directory at the same path must still fail with LOCAL_PATH_CHANGED.
  await rm(gitSyncDir2, { recursive: true, force: true });
  await mkdir(gitSyncDir2);
  await assert.rejects(
    grants.translate('db.workspace.syncRun', { direction: 'status', dirToken: gSyncRun.token }, scope),
    code('LOCAL_PATH_CHANGED'),
  );

  // 11. Wave R2: db.mongo.backup, db.mongo.restore, and db.redis.snapshot token consumption and purpose isolation.
  const mongoBakSave = join(root, 'mongo-backup.ejson.gz');
  const mongoBakExport = join(root, 'mongo-export.ejson');
  const mongoBakGeneric = join(root, 'mongo-generic.ejson');
  const mongoRestoreSrc = join(root, 'mongo-restore-src.ejson.gz');
  const redisSnapOutSave = join(root, 'redis-snap-save.resp');
  const redisSnapOutData = join(root, 'redis-snap-data.resp');
  const redisSnapOutGeneric = join(root, 'redis-snap-generic.resp');
  const redisSnapIn = join(root, 'redis-snap-in.resp');
  await Promise.all([
    writeFile(mongoRestoreSrc, '{"collections":[]}'),
    writeFile(redisSnapIn, '*3\r\n$3\r\nSET\r\n$1\r\nk\r\n$1\r\nv\r\n'),
  ]);

  // 11a. db.mongo.backup: outputToken accepts dbBackupSave / dbDataExport / export (single-use); rejects unrelated purposes & wrong scope.
  const gMongoBakWrong = await grants.issue(scope, 'dbSqlSave', join(root, 'wrong-mongo-bak.sql'));
  const gMongoBakReadWrong = await grants.issue(scope, 'dbRestoreFile', mongoRestoreSrc);
  await assert.rejects(
    grants.translate('db.mongo.backup', { sessionId: 's-m', database: 'analytics', outputToken: gMongoBakWrong.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.mongo.backup', { sessionId: 's-m', database: 'analytics', outputToken: gMongoBakReadWrong.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  for (const [purpose, outPath] of [
    ['dbBackupSave', mongoBakSave],
    ['dbDataExport', mongoBakExport],
    ['export', mongoBakGeneric],
  ] as const) {
    const gOut = await grants.issue(scope, purpose, outPath);
    await assert.rejects(
      grants.translate('db.mongo.backup', { sessionId: 's-m', database: 'analytics', outputToken: gOut.token }, {}),
      code('DIALOG_TOKEN_INVALID'),
    );
    assert.deepEqual(
      await grants.translate('db.mongo.backup', { sessionId: 's-m', database: 'analytics', outputToken: gOut.token, compress: true }, scope),
      { sessionId: 's-m', database: 'analytics', outputToken: outPath, compress: true },
    );
    // Single-use: second call with same token fails.
    await assert.rejects(
      grants.translate('db.mongo.backup', { sessionId: 's-m', database: 'analytics', outputToken: gOut.token }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }

  // 11b. db.mongo.restore: fileToken accepts dbRestoreFile / dbDataImport (single-use); rejects unrelated purposes & wrong scope.
  const gMongoRstWrong = await grants.issue(scope, 'dbSqlOpen', sqlInFile);
  const gMongoRstWriteWrong = await grants.issue(scope, 'dbBackupSave', join(root, 'wrong-mongo-rst.ejson'));
  await assert.rejects(
    grants.translate('db.mongo.restore', { sessionId: 's-m', database: 'analytics', fileToken: gMongoRstWrong.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.mongo.restore', { sessionId: 's-m', database: 'analytics', fileToken: gMongoRstWriteWrong.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  for (const purpose of ['dbRestoreFile', 'dbDataImport'] as const) {
    const gIn = await grants.issue(scope, purpose, mongoRestoreSrc);
    await assert.rejects(
      grants.translate('db.mongo.restore', { sessionId: 's-m', database: 'analytics', fileToken: gIn.token }, {}),
      code('DIALOG_TOKEN_INVALID'),
    );
    assert.deepEqual(
      await grants.translate('db.mongo.restore', { sessionId: 's-m', database: 'analytics', fileToken: gIn.token, confirmed: true }, scope),
      { sessionId: 's-m', database: 'analytics', fileToken: mongoRestoreSrc, confirmed: true },
    );
    await assert.rejects(
      grants.translate('db.mongo.restore', { sessionId: 's-m', database: 'analytics', fileToken: gIn.token }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }

  // 11c. db.redis.snapshot: export_resp consumes outputToken (dbBackupSave/dbDataExport/export),
  //      import_resp consumes fileToken (dbRestoreFile/dbDataImport), bgsave/bgrewriteaof consume nothing and reject tokens.
  const gRedisSnapWrongOut = await grants.issue(scope, 'dbSqlSave', join(root, 'wrong-redis.sql'));
  const gRedisSnapWrongIn = await grants.issue(scope, 'dbSqlOpen', sqlInFile);
  const gRedisSnapGuardOut = await grants.issue(scope, 'dbBackupSave', join(root, 'redis-guard-out.resp'));
  const gRedisSnapGuardIn = await grants.issue(scope, 'dbRestoreFile', redisSnapIn);

  // bgsave & bgrewriteaof pass through without tokens and reject any supplied token WITHOUT consuming it.
  for (const action of ['bgsave', 'bgrewriteaof'] as const) {
    assert.deepEqual(
      await grants.translate('db.redis.snapshot', { sessionId: 's-r', db: 0, action }, scope),
      { sessionId: 's-r', db: 0, action },
    );
    await assert.rejects(
      grants.translate('db.redis.snapshot', { sessionId: 's-r', action, outputToken: gRedisSnapGuardOut.token }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
    await assert.rejects(
      grants.translate('db.redis.snapshot', { sessionId: 's-r', action, fileToken: gRedisSnapGuardIn.token }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }
  // Cross-token contamination on export_resp / import_resp rejects WITHOUT consuming the valid grants.
  await assert.rejects(
    grants.translate('db.redis.snapshot', {
      sessionId: 's-r', action: 'export_resp', outputToken: gRedisSnapGuardOut.token, fileToken: gRedisSnapGuardIn.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.redis.snapshot', {
      sessionId: 's-r', action: 'import_resp', fileToken: gRedisSnapGuardIn.token, outputToken: gRedisSnapGuardOut.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  // Both guarded tokens must still be intact and usable for their respective actions.
  assert.deepEqual(
    await grants.translate('db.redis.snapshot', { sessionId: 's-r', action: 'export_resp', outputToken: gRedisSnapGuardOut.token }, scope),
    { sessionId: 's-r', action: 'export_resp', outputToken: join(root, 'redis-guard-out.resp') },
  );
  assert.deepEqual(
    await grants.translate('db.redis.snapshot', { sessionId: 's-r', action: 'import_resp', fileToken: gRedisSnapGuardIn.token }, scope),
    { sessionId: 's-r', action: 'import_resp', fileToken: redisSnapIn },
  );

  // export_resp accepts dbBackupSave / dbDataExport / export (single-use) and rejects wrong purposes.
  await assert.rejects(
    grants.translate('db.redis.snapshot', { sessionId: 's-r', action: 'export_resp', outputToken: gRedisSnapWrongOut.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  for (const [purpose, outPath] of [
    ['dbBackupSave', redisSnapOutSave],
    ['dbDataExport', redisSnapOutData],
    ['export', redisSnapOutGeneric],
  ] as const) {
    const gOut = await grants.issue(scope, purpose, outPath);
    assert.deepEqual(
      await grants.translate('db.redis.snapshot', { sessionId: 's-r', action: 'export_resp', outputToken: gOut.token }, scope),
      { sessionId: 's-r', action: 'export_resp', outputToken: outPath },
    );
    await assert.rejects(
      grants.translate('db.redis.snapshot', { sessionId: 's-r', action: 'export_resp', outputToken: gOut.token }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }

  // import_resp accepts dbRestoreFile / dbDataImport (single-use) and rejects wrong purposes.
  await assert.rejects(
    grants.translate('db.redis.snapshot', { sessionId: 's-r', action: 'import_resp', fileToken: gRedisSnapWrongIn.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  for (const purpose of ['dbRestoreFile', 'dbDataImport'] as const) {
    const gIn = await grants.issue(scope, purpose, redisSnapIn);
    assert.deepEqual(
      await grants.translate('db.redis.snapshot', { sessionId: 's-r', action: 'import_resp', fileToken: gIn.token, confirmed: true }, scope),
      { sessionId: 's-r', action: 'import_resp', fileToken: redisSnapIn, confirmed: true },
    );
    await assert.rejects(
      grants.translate('db.redis.snapshot', { sessionId: 's-r', action: 'import_resp', fileToken: gIn.token }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }
}));

test('notify.show, dialog binary/PDF exports, and all 168 db.* methods enforce strict runtime parameter validation', () => {
  const validToken = 'a'.repeat(43);

  // notify.show
  assert.doesNotThrow(() => validate('notify.show', { title: '数据库备份完成', body: '已导出 12 张表\n耗时 3.2s' }));
  assert.doesNotThrow(() => validate('notify.show', { title: '任务完成', body: '' }));
  assert.throws(() => validate('notify.show', { title: '   ', body: 'ok' }), code('BAD_PARAMS'));
  assert.throws(() => validate('notify.show', { title: 'a'.repeat(201), body: 'ok' }), code('BAD_PARAMS'));
  assert.throws(() => validate('notify.show', { title: 'bad\ntitle', body: 'ok' }), code('BAD_PARAMS'));
  assert.throws(() => validate('notify.show', { title: 'ok', body: 'b'.repeat(1001) }), code('BAD_PARAMS'));
  assert.throws(() => validate('notify.show', { title: 'ok', body: 'bad\x1b[31m' }), code('BAD_PARAMS'));
  assert.throws(() => validate('notify.show', { title: 'ok', body: 'ok', icon: '/etc/passwd' }), code('BAD_PARAMS'));

  // Positive coverage of all 168 db.* methods (59 Phase 1 + 21 Phase 2 + 17 Phase 3 + 32 Phase 4 + 14 Phase 5 + 5 Wave R1 + 9 Wave R2 + 3 Wave R3 + 7 Wave R4 + 1 backup inspect)
  const validDbCalls: { [K in Extract<keyof CoreMethods, `db.${string}`>]: CoreMethods[K][0] } = {
    'db.group.list': {},
    'db.group.save': { name: '生产环境', color: '#e5484d', sortOrder: 1 },
    'db.group.delete': { id: 'grp-1' },
    'db.connection.list': { groupId: 'grp-1', engine: 'mysql', sshHostId: 'host-1' },
    'db.connection.probe': {
      connection: {
        name: '生产 MySQL',
        engine: 'mysql',
        transportMode: 'relaydock_host',
        host: '127.0.0.1',
        port: 3306,
        sshHostId: 'host-1',
        tlsMode: 'preferred',
        proxy: { enabled: true, scheme: 'socks5h', host: '127.0.0.1', port: 1080, username: 'ops' },
        hideSystemDatabases: true,
        cloudPreset: 'aws-rds-mysql',
        options: {
          mysql: { charset: 'utf8mb4', connectTimeoutSeconds: 10 },
          sqlite: { remoteSyncMode: 'auto_pull', syncRemoteWal: true },
          mssql: { schema: 'dbo', packetSize: 4096, multiSubnetFailover: true },
          oracle: { schema: 'HR', prefetchRows: 500 },
          mongodb: { readPreference: 'secondaryPreferred', maxPoolSize: 32, retryWrites: true },
          useGlobalProxy: false,
        },
      },
      proxyPassword: 'synthetic-proxy-secret',
    },
    'db.connection.save': { probeId: 'probe-1' },
    'db.connection.delete': { id: 'conn-1' },
    'db.connection.parseUri': { uri: 'mysql://root@127.0.0.1:3306/app', engineHint: 'mysql' },
    'db.connection.fromHostApp': { hostId: 'host-1', appId: 'mysql', port: 3306 },
    'db.connection.discoverHost': { hostId: 'host-1', includeDocker: true },
    'db.connection.presets': {},
    'db.session.open': { connectionId: 'conn-1', databaseName: 'app', readOnly: true, purpose: 'query' },
    'db.session.close': { sessionId: 'sess-1', forceRollback: true },
    'db.session.list': { connectionId: 'conn-1', inTransactionOnly: true },
    'db.session.useDatabase': { sessionId: 'sess-1', databaseName: 'app', schemaName: 'public' },
    'db.session.txBegin': { sessionId: 'sess-1', readOnly: false, isolationLevel: 'REPEATABLE READ' },
    'db.session.txCommit': { sessionId: 'sess-1' },
    'db.session.txRollback': { sessionId: 'sess-1', savepoint: 'sp1' },
    'db.session.txSavepoint': { sessionId: 'sess-1', action: 'create', name: 'sp1' },
    'db.meta.listObjects': { connectionId: 'conn-1', database: 'app', kind: 'table', limit: 100, offset: 0 },
    'db.meta.inspectObject': { connectionId: 'conn-1', database: 'app', kind: 'table', name: 'orders' },
    'db.meta.getDDL': { connectionId: 'conn-1', database: 'app', kind: 'table', name: 'orders' },
    'db.meta.previewDDL': {
      connectionId: 'conn-1',
      spec: {
        action: 'create_table',
        database: 'app',
        ifNotExists: true,
        storageEngine: 'InnoDB',
        autoIncrement: 1000,
        comment: '订单表',
        table: {
          name: 'orders',
          kind: 'table',
          columns: [{
            name: 'id',
            previousName: 'order_id',
            type: 'BIGINT',
            nullable: false,
            primaryKey: true,
            autoIncrement: true,
            unique: true,
            unsigned: true,
            zerofill: false,
            defaultValue: 'CURRENT_TIMESTAMP',
            defaultIsExpr: true,
            onUpdate: 'CURRENT_TIMESTAMP',
            afterColumn: 'tenant_id',
          }],
          primaryKey: ['id'],
          indexes: [{
            name: 'idx_id',
            columns: ['id'],
            unique: true,
            descendingColumns: ['id'],
            tablespace: 'pg_default',
          }],
          foreignKeys: [{
            name: 'fk_orders_user',
            columns: ['user_id'],
            refTable: 'users',
            refColumns: ['id'],
            matchType: 'SIMPLE',
            deferrable: true,
            initiallyDeferred: false,
          }],
          checks: [{ name: 'chk_amount', expression: 'amount >= 0', enforced: true }],
          triggers: [{
            name: 'trg_orders_audit',
            tableName: 'orders',
            timing: 'AFTER',
            event: 'INSERT',
            statement: 'BEGIN INSERT INTO audit_log VALUES (NEW.id); END',
            forEachRow: true,
            whenCondition: 'NEW.amount > 0',
            enabled: true,
            comment: '审计触发器',
          }],
        },
      },
    },
    'db.meta.applyDDL': {
      connectionId: 'conn-1',
      spec: { action: 'create_index', database: 'app', objectName: 'orders', index: { name: 'idx_c', columns: ['created_at'], unique: false } },
      confirmed: true,
      expectedSql: 'CREATE INDEX idx_c ON orders (created_at);',
    },
    'db.meta.dropObject': { connectionId: 'conn-1', database: 'app', kind: 'table', name: 'orders', ifExists: true, confirmed: true },
    'db.meta.renameObject': { connectionId: 'conn-1', database: 'app', kind: 'table', name: 'orders', newName: 'orders_v2', confirmed: true },
    'db.meta.truncateTable': { connectionId: 'conn-1', database: 'app', name: 'orders', restartIdentity: true, confirmed: true },
    'db.meta.completionIndex': { connectionId: 'conn-1', database: 'app', forceRefresh: false },
    'db.meta.maintainObject': { connectionId: 'conn-1', database: 'app', objectKind: 'table', objectName: 'orders', action: 'analyze' },
    'db.meta.dependencies': { connectionId: 'conn-1', database: 'app', objectKind: 'table', objectName: 'orders' },
    'db.query.execute': { sessionId: 'sess-1', sql: 'SELECT * FROM orders WHERE id = ?', parameters: [1], maxRows: 200 },
    'db.query.fetchMore': { cursorId: 'cur-1', maxRows: 200, maxBytes: DB_MAX_CHUNK_BYTES },
    'db.query.closeCursor': { cursorId: 'cur-1' },
    'db.query.readCell': { cellId: 'cell-1', offset: 0, length: 4096, encoding: 'hex', exportToken: validToken },
    'db.query.cancel': { executionId: 'exec-1', sessionId: 'sess-1' },
    'db.query.format': { engine: 'postgresql', sql: 'select 1', indentSpaces: 2, uppercaseKeywords: true },
    'db.query.explain': { sessionId: 'sess-1', sql: 'SELECT 1', analyze: false, format: 'json' },
    'db.query.lint': {
      engine: 'mysql',
      sql: "SELECT * FROM orders;\nUPDATE orders SET status = 'archived';",
      database: 'app_prod',
      connectionId: 'conn-1',
    },
    'db.query.profile': { sessionId: 'sess-1', sql: 'SELECT id, status FROM orders WHERE customer_id = 42', analyze: true },
    'db.console.exec': { sessionId: 'sess-1', input: '\\dt', confirmed: false },
    'db.routine.execute': {
      sessionId: 'sess-1',
      database: 'app_prod',
      schema: 'public',
      kind: 'procedure',
      name: 'sp_calc_order_stats',
      args: [
        { name: 'p_customer_id', mode: 'IN', type: 'BIGINT', value: 42 },
        { name: 'p_total_amount', mode: 'OUT', type: 'DECIMAL(12,2)', isNull: true },
      ],
      confirmed: true,
    },
    'db.query.history.list': { connectionId: 'conn-1', engine: 'mysql', status: 'succeeded', limit: 50, offset: 0 },
    'db.query.history.delete': { id: 'hist-1' },
    'db.query.saved.list': { connectionId: 'conn-1', favoritesOnly: true },
    'db.query.saved.save': { title: '慢查询统计', engine: 'mysql', sqlText: 'SELECT 1', paramsSchema: [{ name: 'days', type: 'int', required: true }] },
    'db.query.saved.delete': { id: 'sq-1' },
    'db.query.snippet.list': { engine: 'any', category: '常用' },
    'db.query.snippet.save': { category: '常用', title: '分页查询', engine: 'mysql', body: 'SELECT * FROM t LIMIT 50' },
    'db.query.snippet.delete': { id: 'snip-1' },
    'db.favorites.list': { connectionId: 'conn-1' },
    'db.favorites.save': { connectionId: 'conn-1', objectType: 'table', databaseName: 'app', objectName: 'orders' },
    'db.favorites.delete': { id: 'fav-1' },
    'db.data.browse': {
      sessionId: 'sess-1',
      table: 'orders',
      filters: [{ column: 'id', operator: 'gte', value: 1, logic: 'AND' }],
      filterGroup: {
        logic: 'OR',
        conditions: [
          {
            logic: 'AND',
            conditions: [
              { column: 'status', operator: 'eq', value: 'paid' },
              { column: 'amount', operator: 'gte', value: 100 },
            ],
          },
          { column: 'id', operator: 'in', values: [1, 2, 3] },
        ],
      },
      sorts: [{ column: 'id', direction: 'desc' }],
      limit: 200,
      offset: 0,
      countTotal: true,
    },
    'db.data.lookupFk': { sessionId: 'sess-1', refTable: 'users', refColumn: 'id', displayColumns: ['name'], limit: 50 },
    'db.data.applyChanges': {
      sessionId: 'sess-1',
      table: 'orders',
      changes: [{
        op: 'update',
        key: { id: 1 },
        original: { title: 'old' },
        values: { title: 'new' },
        blobTokens: { payload: validToken },
        hexUpdates: { signature: 'deadBEEF01' },
      }],
      useTransaction: true,
      confirmed: true,
    },
    'db.import.inspectFile': {
      fileToken: validToken,
      format: 'tsv',
      encoding: 'utf-8',
      delimiter: '\t',
      hasHeader: true,
      maxPreviewRows: 50,
    },
    'db.profile.list': { kind: 'import' },
    'db.profile.save': {
      profile: {
        kind: 'import',
        name: '订单 CSV 每日导入',
        description: '按主键 upsert 导入脱敏订单样例',
        sourceConnId: 'conn-1',
        specJson: '{"format":"csv","writeMode":"upsert","batchSize":500}',
      },
    },
    'db.profile.delete': { id: 'prof-1' },
    'db.backup.list': { connectionId: 'conn-1', database: 'app' },
    'db.backup.delete': { id: 'bak-1', deleteFile: false },
    'db.backup.prune': { connectionId: 'conn-1', databaseName: 'app', keepCount: 7, keepDays: 30, dryRun: true, deleteFiles: false },
    'db.backup.inspectFile': { fileToken: validToken, targetConnectionId: 'conn-1' },
    'db.mongo.find': {
      sessionId: 'sess-m1',
      database: 'analytics',
      collection: 'events',
      filterJson: '{"level":"info"}',
      projectionJson: '{"_id":1,"level":1}',
      sortJson: '{"_id":-1}',
      skip: 0,
      limit: 20,
      explain: false,
    },
    'db.mongo.aggregate': {
      sessionId: 'sess-m1',
      database: 'analytics',
      collection: 'events',
      pipelineJson: '[{"$match":{"level":"info"}}]',
      maxDocs: 100,
    },
    'db.mongo.mutate': {
      sessionId: 'sess-m1',
      database: 'analytics',
      collection: 'events',
      op: 'updateOne',
      filterJson: '{"_id":"1"}',
      updateJson: '{"$set":{"seen":true}}',
      upsert: false,
      confirmed: true,
    },
    'db.mongo.indexes': {
      sessionId: 'sess-m1',
      database: 'analytics',
      collection: 'events',
      action: 'create',
      name: 'idx_created_ttl',
      keysJson: '{"createdAt":1}',
      unique: false,
      sparse: true,
      ttlSeconds: 86400,
    },
    'db.mongo.validation': {
      sessionId: 'sess-m1',
      database: 'analytics',
      collection: 'events',
      action: 'set',
      validatorJson: '{"$jsonSchema":{"bsonType":"object"}}',
      validationLevel: 'moderate',
      validationAction: 'warn',
    },
    'db.mongo.gridfs.list': { sessionId: 'sess-m1', database: 'analytics', bucket: 'fs', limit: 50, skip: 0, filterName: 'report' },
    'db.mongo.gridfs.upload': { sessionId: 'sess-m1', database: 'analytics', bucket: 'fs', filename: 'report.pdf', contentType: 'application/pdf', fileToken: validToken },
    'db.mongo.gridfs.download': { sessionId: 'sess-m1', database: 'analytics', bucket: 'fs', fileId: 'file-1', outputToken: validToken },
    'db.mongo.gridfs.delete': { sessionId: 'sess-m1', database: 'analytics', bucket: 'fs', fileId: 'file-1', confirmed: true },
    'db.mongo.createCollection': {
      sessionId: 'sess-m1',
      database: 'analytics',
      name: 'metrics_ts',
      kind: 'timeseries',
      timeField: 'ts',
      metaField: 'host',
      granularity: 'minutes',
      expireAfterSeconds: 604800,
      validatorJson: '{"$jsonSchema":{"bsonType":"object"}}',
      validationLevel: 'moderate',
      validationAction: 'warn',
    },
    'db.mongo.diff': {
      sourceConnectionId: 'conn-m1',
      sourceDatabase: 'analytics',
      sourceCollection: 'events',
      targetConnectionId: 'conn-m2',
      targetDatabase: 'analytics_prod',
      targetCollection: 'events',
      compareIndexes: true,
      compareValidation: true,
      compareDocuments: true,
      maxDocs: 500,
    },
    'db.mongo.transfer': {
      sourceConnectionId: 'conn-m1',
      sourceDatabase: 'analytics',
      sourceCollection: 'events',
      targetConnectionId: 'conn-m2',
      targetDatabase: 'analytics_prod',
      targetCollection: 'events',
      mode: 'upsert',
      copyIndexes: true,
      copyValidation: true,
      dropTarget: false,
      filterJson: '{"level":"info"}',
      confirmed: true,
    },
    'db.mongo.backup': {
      sessionId: 'sess-m1',
      database: 'analytics',
      collections: ['events', 'metrics_ts'],
      outputToken: validToken,
      includeIndexes: true,
      includeValidation: true,
      compress: true,
    },
    'db.mongo.restore': {
      sessionId: 'sess-m1',
      database: 'analytics_restore',
      fileToken: validToken,
      dropExisting: false,
      restoreIndexes: true,
      restoreValidation: true,
      confirmed: true,
    },
    'db.redis.scanKeys': { sessionId: 'sess-r1', db: 0, pattern: 'user:*', keyType: 'hash', cursor: '0', count: 100, includeMeta: true },
    'db.redis.getKey': { sessionId: 'sess-r1', db: 0, key: 'user:1', start: 0, stop: -1 },
    'db.redis.mutateKey': { sessionId: 'sess-r1', db: 0, key: 'rank', action: 'zset_add', value: 'u1', score: 99.5, confirmed: true },
    'db.redis.execCommand': { sessionId: 'sess-r1', db: 0, command: 'GET', args: ['user:1'], confirmedDangerous: false },
    'db.redis.info': { sessionId: 'sess-r1', section: 'memory' },
    'db.redis.pubsub.subscribe': { sessionId: 'sess-r1', channels: ['orders.events'], patterns: ['audit.*'] },
    'db.redis.pubsub.unsubscribe': { sessionId: 'sess-r1', subscriptionId: 'sub-1' },
    'db.redis.pubsub.publish': { sessionId: 'sess-r1', channel: 'orders.events', message: '{"ok":true}' },
    'db.redis.memoryAnalyze': { sessionId: 'sess-r1', db: 0, pattern: 'session:*', maxKeys: 5000, topN: 20 },
    'db.redis.snapshot': { sessionId: 'sess-r1', db: 0, action: 'export_resp', pattern: 'session:*', outputToken: validToken, confirmed: true },
    'db.redis.keySync': {
      sourceConnectionId: 'conn-r1',
      sourceDb: 0,
      targetConnectionId: 'conn-r2',
      targetDb: 1,
      action: 'diff',
      pattern: 'session:*',
      keys: ['session:u1'],
      replaceExisting: false,
      preserveTtl: true,
      maxKeys: 1000,
    },
    'db.sqlite.remoteSync': { connectionId: 'conn-sqlite-remote', action: 'pull', forceOverwrite: false },
    'db.job.validate': {
      kind: 'import',
      requestKey: 'req-1',
      targetConnectionId: 'conn-1',
      sourceToken: validToken,
      executionLocation: 'local',
      importOptions: {
        format: 'csv',
        encoding: 'utf-8',
        delimiter: ',',
        quoteChar: '"',
        hasHeader: true,
        startRow: 1,
        createTable: false,
        targetTable: 'orders',
        columnMappings: [
          { sourceIndex: 0, sourceName: 'id', targetColumn: 'id', targetType: 'BIGINT', primaryKey: true, nullValues: ['', 'NULL'] },
          { sourceIndex: 1, sourceName: 'unused', targetColumn: '', skip: true },
        ],
        writeMode: 'upsert',
        batchSize: 500,
        continueOnError: false,
        truncateFirst: false,
      },
      options: { includeData: true, batchSize: 1000 },
    },
    'db.job.start': {
      kind: 'backup',
      requestKey: 'req-2',
      sourceConnectionId: 'conn-1',
      outputToken: validToken,
      executionLocation: 'local',
      backupOptions: {
        format: 'sql_gz',
        includeData: true,
        compress: true,
        objects: ['orders'],
        comment: '夜间全量备份',
        useNativeTool: true,
        singleTransaction: true,
      },
      confirmed: true,
    },
    'db.job.list': { activeOnly: true, limit: 100 },
    'db.job.get': { jobId: 'job-1', afterSeq: 0 },
    'db.job.cancel': { jobId: 'job-1' },
    'db.job.clearLogs': { jobId: 'job-1' },
    'db.diff.schemaPlan': {
      sourceConnectionId: 'conn-1',
      sourceDatabase: 'app_dev',
      targetConnectionId: 'conn-2',
      targetDatabase: 'app_prod',
      tables: ['customers', 'orders'],
      options: {
        ignoreComments: true,
        ignoreAutoIncrement: true,
        ignoreCollation: false,
        ignoreForeignKeys: false,
        ignoreTriggers: false,
        ignoreViews: false,
        includeDrops: false,
      },
    },
    'db.diff.dataPlan': {
      sourceConnectionId: 'conn-1',
      sourceDatabase: 'app_dev',
      targetConnectionId: 'conn-2',
      targetDatabase: 'app_prod',
      tables: [{
        table: 'orders',
        targetTable: 'orders',
        matchKeys: ['id'],
        columns: ['id', 'status', 'amount'],
        whereClause: 'id > 0',
      }],
      options: {
        chunkSize: 1000,
        maxDiffSamplesPerTable: 50,
        compareDeletes: true,
        compareUpdates: true,
        compareInserts: true,
        throttleMs: 10,
      },
    },
    'db.diff.dataRows': {
      planId: 'diff-plan-1',
      table: 'orders',
      actionFilter: 'all',
      search: 'ORD-',
      offset: 0,
      limit: 50,
    },
    'db.diff.cancel': { planId: 'diff-plan-1' },
    'db.datagen.preview': {
      connectionId: 'conn-1',
      database: 'app_dev',
      tables: [{
        table: 'customers',
        rowCount: 100,
        columns: [
          { column: 'id', generator: 'sequence', min: 1, step: 1 },
          { column: 'full_name', generator: 'faker_cn_name', nullRate: 0.05 },
          { column: 'email', generator: 'faker_email', unique: true },
          { column: 'tier', generator: 'enum', values: ['gold', 'silver', null], weights: [1, 3, 0.5] },
          { column: 'score', generator: 'normal', mean: 80, stdDev: 10, min: 0, max: 100 },
          { column: 'org_id', generator: 'fk_sample', fkTable: 'orgs', fkColumn: 'id' },
          { column: 'code', generator: 'regex', pattern: '[A-Z]{3}-[0-9]{4}', prefix: 'ORD-' },
          { column: 'fixed', generator: 'const', constValue: 'active' },
        ],
      }],
      sampleRows: 20,
      seed: 42,
    },
    'db.monitor.subscribe': { connectionId: 'conn-1', intervalMs: 3000 },
    'db.monitor.unsubscribe': { subscriptionId: 'mon-sub-1', sessionId: 'mon-sess-1' },
    'db.monitor.processList': { connectionId: 'conn-1', includeIdle: true },
    'db.monitor.killProcess': { connectionId: 'conn-1', processId: '42', mode: 'query', confirmed: true },
    'db.monitor.variables': { connectionId: 'conn-1', filter: 'max_connections' },
    'db.monitor.setVariable': {
      connectionId: 'conn-1',
      name: 'max_connections',
      value: '500',
      scope: 'global',
      persist: true,
      confirmed: true,
    },
    'db.monitor.locks': { connectionId: 'conn-1' },
    'db.monitor.slowQueries': { connectionId: 'conn-1', limit: 20, minDurationMs: 500 },
    'db.monitor.alertRule.list': { connectionId: 'conn-1' },
    'db.monitor.alertRule.save': {
      name: '连接使用率告警',
      connectionId: 'conn-1',
      metric: 'connections_usage_pct',
      operator: '>=',
      threshold: 80,
      enabled: true,
      cooldownSec: 300,
      desktopNotify: true,
    },
    'db.monitor.alertRule.delete': { id: 'mon-rule-1' },
    'db.admin.listUsers': { connectionId: 'conn-1' },
    'db.admin.listRoles': { connectionId: 'conn-1' },
    'db.admin.inspectGrants': { connectionId: 'conn-1', principalName: 'readonly', host: '%', principalKind: 'user' },
    'db.admin.previewGrantDDL': {
      connectionId: 'conn-1',
      change: {
        action: 'grant',
        principalName: 'readonly',
        host: '%',
        principalKind: 'user',
        scope: 'table',
        database: 'app',
        objectKind: 'table',
        objectName: 'orders',
        columns: ['id', 'status'],
        privileges: ['SELECT'],
        withGrantOption: false,
      },
    },
    'db.admin.applyGrantDDL': {
      connectionId: 'conn-1',
      change: {
        action: 'create_user',
        principalName: 'app_worker',
        host: '127.0.0.1',
        principalKind: 'user',
        authPlugin: 'caching_sha2_password',
        hasPassword: true,
        locked: false,
        canLogin: true,
        maxConnections: 50,
        roles: ['r_reader'],
        ifNotExists: true,
      },
      password: 'synthetic-db-password!@#',
      confirmed: true,
    },
    'db.search.start': {
      connectionIds: ['conn-1', 'conn-2'],
      scope: 'both',
      query: 'order_no',
      matchMode: 'contains',
      caseSensitive: false,
      databases: ['app_prod'],
      objectKinds: ['table', 'view'],
      maxHits: 100,
    },
    'db.search.cancel': { searchId: 'search-1' },
    'db.model.list': {},
    'db.model.get': { id: 'db-model-1' },
    'db.model.save': {
      model: {
        id: 'db-model-1',
        name: '电商订单模型',
        modelType: 'physical',
        targetEngine: 'mysql',
        targetVersion: '8.0',
        description: '核心订单域 ER 模型',
        schema: {
          database: 'app_prod',
          tables: [
            {
              id: 'tbl-customers',
              name: 'customers',
              columns: [
                { id: 'col-1', name: 'id', type: 'BIGINT', canonicalType: 'int', nullable: false, primaryKey: true, autoIncrement: true },
                { id: 'col-2', name: 'email', type: 'VARCHAR(128)', canonicalType: 'string', nullable: false, unique: true },
              ],
              indexes: [{ name: 'idx_email', columns: ['email'], unique: true }],
              checks: [{ name: 'chk_email', expression: 'LENGTH(email) > 3', enforced: true }],
            },
            {
              id: 'tbl-orders',
              name: 'orders',
              columns: [
                { id: 'col-3', name: 'id', type: 'BIGINT', canonicalType: 'int', nullable: false, primaryKey: true, autoIncrement: true },
                { id: 'col-4', name: 'customer_id', type: 'BIGINT', canonicalType: 'int', nullable: false },
              ],
            },
          ],
          relations: [{
            id: 'rel-1',
            name: 'fk_orders_customer',
            sourceTable: 'orders',
            sourceColumns: ['customer_id'],
            targetTable: 'customers',
            targetColumns: ['id'],
            cardinality: 'N:1',
            identifying: false,
            onUpdate: 'CASCADE',
            onDelete: 'RESTRICT',
          }],
        },
        diagram: {
          notation: 'crows_foot',
          nodes: [
            { tableId: 'tbl-customers', x: 40, y: 60, width: 220, height: 140 },
            { tableId: 'tbl-orders', x: 360, y: 60, collapsed: false },
          ],
          notes: [{ id: 'note-1', text: '订单核心域', x: 40, y: 240, kind: 'note' }],
          viewport: { x: 0, y: 0, zoom: 1 },
          showTypes: true,
          showComments: true,
          showCardinality: true,
        },
        expectedVersionRev: 1,
      },
      expectedVersionRev: 1,
    },
    'db.model.delete': { id: 'db-model-1' },
    'db.model.reverseEngineer': {
      connectionId: 'conn-1',
      database: 'app_prod',
      tables: ['customers', 'orders'],
      name: '电商逆向模型',
      modelType: 'physical',
    },
    'db.model.reverseFromSql': {
      name: 'SQL 逆向模型',
      targetEngine: 'postgresql',
      sqlText: 'CREATE TABLE orders (id BIGINT PRIMARY KEY);',
      modelType: 'logical',
    },
    'db.model.forwardDDL': {
      modelId: 'db-model-1',
      targetEngine: 'postgresql',
      includeDrop: false,
      includeIndexes: true,
      includeForeignKeys: true,
      outputToken: validToken,
    },
    'db.model.syncPlan': {
      modelId: 'db-model-1',
      connectionId: 'conn-1',
      database: 'app_prod',
      direction: 'model_to_db',
      options: { ignoreComments: true, includeDrops: false },
    },
    'db.model.exportDictionary': {
      modelId: 'db-model-1',
      title: '订单域数据字典',
      format: 'markdown',
      outputToken: validToken,
    },
    'db.model.validate': {
      modelId: 'db-model-1',
      targetEngine: 'mysql',
    },
    'db.model.convert': {
      modelId: 'db-model-1',
      targetModelType: 'physical',
      targetEngine: 'postgresql',
      splitManyToMany: true,
      saveAsNew: true,
      newName: '订单物理模型',
    },
    'db.bi.workspace.list': {},
    'db.bi.workspace.save': {
      workspace: { name: '经营分析工作区', description: '日常销售与运维指标' },
    },
    'db.bi.workspace.delete': { id: 'bi-ws-1' },
    'db.bi.datasource.list': { workspaceId: 'bi-ws-1' },
    'db.bi.datasource.save': {
      datasource: {
        workspaceId: 'bi-ws-1',
        name: '订单汇总查询',
        sourceType: 'db_query',
        connectionId: 'conn-1',
        querySpec: {
          database: 'app_prod',
          sql: 'SELECT status, COUNT(*) AS total FROM orders GROUP BY status',
          filters: [{ field: 'status', operator: 'neq', value: 'cancelled' }],
          aggregations: [{ field: 'id', op: 'count', alias: 'total' }],
          groupBy: ['status'],
          limit: 500,
        },
        fields: [
          { name: 'status', label: '订单状态', dataType: 'string', role: 'dimension' },
          { name: 'total', label: '订单数', dataType: 'int', role: 'measure' },
        ],
      },
    },
    'db.bi.datasource.delete': { id: 'bi-ds-1' },
    'db.bi.datasource.query': {
      datasourceId: 'bi-ds-1',
      connectionId: 'conn-1',
      database: 'app_prod',
      sourceType: 'db_query',
      sql: 'SELECT status, COUNT(*) AS total FROM orders GROUP BY status',
      filters: [{ field: 'status', operator: 'in', values: ['paid', 'pending'] }],
      aggregations: [{ field: 'id', op: 'count', alias: 'total' }],
      groupBy: ['status'],
      limit: 500,
      timeoutMs: 15_000,
    },
    'db.bi.dashboard.list': { workspaceId: 'bi-ws-1' },
    'db.bi.dashboard.get': { id: 'bi-dash-1' },
    'db.bi.dashboard.save': {
      dashboard: {
        workspaceId: 'bi-ws-1',
        name: '订单大盘',
        layout: {
          columns: 12,
          rowHeight: 60,
          items: [{ chartId: 'chart-1', x: 0, y: 0, w: 6, h: 4, minW: 3, minH: 2 }],
        },
        charts: [{
          id: 'chart-1',
          title: '状态分布',
          chartType: 'bar',
          datasourceId: 'bi-ds-1',
          xField: 'status',
          yFields: ['total'],
          sortBy: { field: 'total', direction: 'desc' },
          limit: 20,
          colorPalette: ['#2563eb', '#16a34a'],
          showLegend: true,
          showLabels: true,
          options: { stacked: false, radius: 4 },
        }],
        filters: [{ id: 'f-1', field: 'status', operator: 'is_not_null' }],
      },
    },
    'db.bi.dashboard.delete': { id: 'bi-dash-1' },
    'db.bi.exportReport': {
      dashboardId: 'bi-dash-1',
      title: '订单经营周报',
      format: 'html',
      sections: [{
        title: '核心指标',
        subtitle: '近 7 天',
        chartType: 'kpi',
        kpiValue: '1,280',
        kpiDelta: '+12.4%',
        svgMarkup: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><rect width="100" height="40"/></svg>',
        columns: ['status', 'total'],
        rows: [['paid', 1200], ['pending', 80]],
      }],
      outputToken: validToken,
    },
    'db.automation.batch.list': {},
    'db.automation.batch.save': {
      batch: {
        name: '每日凌晨备份与统计',
        description: '先执行逻辑备份，再运行统计查询',
        steps: [
          { id: 'step-1', name: '逻辑备份', kind: 'profile', profileId: 'prof-1', enabled: true, timeoutSeconds: 1800 },
          { id: 'step-2', name: '订单巡检', kind: 'saved_query', savedQueryId: 'sq-1', connectionId: 'conn-1', databaseName: 'app_prod' },
        ],
        onError: 'stop',
        notify: {
          desktop: true,
          smtpHost: 'smtp.corp.local',
          smtpPort: 587,
          smtpUser: 'ops@corp.local',
          smtpTo: ['oncall@corp.local'],
          smtpTls: true,
          webhookType: 'wecom',
          webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=demo',
          onSuccess: false,
          onFailure: true,
          hasNotifySecret: true,
        },
      },
      notifySecret: 'synthetic-webhook-or-smtp-secret',
      clearNotifySecret: false,
    },
    'db.automation.batch.delete': { id: 'auto-batch-1' },
    'db.automation.batch.runNow': { batchId: 'auto-batch-1', confirmed: true },
    'db.automation.schedule.list': { batchId: 'auto-batch-1' },
    'db.automation.schedule.save': {
      schedule: {
        batchId: 'auto-batch-1',
        name: '每天 02:00 执行',
        cronExpr: '0 2 * * *',
        timezone: 'Asia/Shanghai',
        enabled: true,
      },
    },
    'db.automation.schedule.delete': { id: 'auto-sched-1' },
    'db.automation.schedule.toggle': { id: 'auto-sched-1', enabled: false },
    'db.automation.schedule.runs': { scheduleId: 'auto-sched-1', batchId: 'auto-batch-1', limit: 50 },
    'db.automation.remoteDeployPreview': {
      batchId: 'auto-batch-1',
      scheduleId: 'auto-sched-1',
      hostId: 'host-alpha',
      method: 'systemd_timer',
      cronExpr: '0 2 * * *',
      remoteDir: '/opt/relaydock-jobs',
      scriptName: 'nightly_backup',
    },
    'db.automation.remoteDeployApply': {
      batchId: 'auto-batch-1',
      scheduleId: 'auto-sched-1',
      hostId: 'host-alpha',
      method: 'cron',
      cronExpr: '0 2 * * *',
      remoteDir: '/opt/relaydock-jobs',
      scriptName: 'nightly_backup',
      confirmed: true,
    },
    'db.workspace.exportEncrypted': {
      outputToken: validToken,
      includeSecrets: true,
      passphrase: 'synthetic-passphrase-1',
      include: {
        groups: true,
        connections: true,
        savedQueries: true,
        snippets: true,
        favorites: true,
        profiles: true,
        models: true,
        bi: true,
        automation: true,
      },
    },
    'db.workspace.importPreview': {
      fileToken: validToken,
      passphrase: 'synthetic-passphrase-1',
    },
    'db.workspace.importApply': {
      fileToken: validToken,
      passphrase: 'synthetic-passphrase-1',
      conflictPolicy: 'skip',
      includeSecrets: true,
      confirmed: true,
    },
    'db.workspace.importNcxPreview': {
      fileToken: validToken,
      decryptPasswords: true,
    },
    'db.workspace.importNcxApply': {
      fileToken: validToken,
      selectedIndexes: [0, 1],
      conflictPolicy: 'rename',
      decryptPasswords: true,
      targetGroupId: 'grp-1',
      confirmed: true,
    },
    'db.workspace.exportNcx': {
      outputToken: validToken,
      connectionIds: ['conn-1', 'conn-2'],
      includeEncryptedPasswords: true,
      navicatVersion: '12',
    },
    'db.workspace.syncConfig.get': {},
    'db.workspace.syncConfig.save': {
      config: {
        mode: 'git_dir',
        encryptRemote: true,
        includeSecrets: false,
      },
      dirToken: validToken,
      passphrase: 'synthetic-sync-passphrase',
    },
    'db.workspace.syncRun': {
      direction: 'push',
      dirToken: validToken,
      conflictPolicy: 'skip',
      confirmed: true,
    },
    'db.es.clusterHealth': { connectionId: 'db-conn-es-1' },
    'db.es.listIndices': { connectionId: 'db-conn-es-1', pattern: 'orders-*' },
    'db.es.getMapping': { connectionId: 'db-conn-es-1', index: 'orders-2026.12' },
    'db.es.search': {
      connectionId: 'db-conn-es-1',
      index: 'orders-*',
      queryJson: '{"query":{"match":{"status":"paid"}}}',
      from: 0,
      size: 20,
    },
    'db.es.request': {
      connectionId: 'db-conn-es-1',
      method: 'POST',
      path: '/orders/_search?routing=1',
      bodyJson: '{"size":10}',
      confirmed: false,
    },
    'db.driver.catalog': {},
    'db.doc.generate': {
      connectionId: 'conn-1',
      database: 'app_prod',
      schema: 'public',
      format: 'docx',
      outputToken: validToken,
      title: '电商订单库技术文档',
      tables: ['customers', 'orders'],
      includeViews: true,
      includeRoutines: true,
      includeTriggers: true,
      includeIndexes: true,
      includeForeignKeys: true,
      includeSampleRows: true,
      sampleRowLimit: 5,
    },
  };

  assert.equal(Object.keys(validDbCalls).length, 168);
  for (const [method, params] of Object.entries(validDbCalls)) {
    assert.doesNotThrow(
      () => validate(method as keyof CoreMethods, params),
      `expected ${method} valid payload to pass`,
    );
  }

  // Additional positive Phase 2 coverage: enhanced DDL objects, exportOptions, restoreOptions, remoteFilePath, pattern-only pubsub
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: {
      name: 'Remote SQLite',
      engine: 'sqlite',
      transportMode: 'relaydock_host',
      sshHostId: 'host-1',
      remoteFilePath: '/var/lib/demo-app/data.sqlite',
      options: { sqlite: { remoteSyncMode: 'manual', syncRemoteWal: true } },
    },
  }));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'alter_table',
      database: 'app',
      objectKind: 'table',
      objectName: 'orders',
      columnChanges: [
        { op: 'add', columnName: 'notes', column: { name: 'notes', type: 'TEXT', nullable: true }, afterColumn: 'title' },
        { op: 'rename', columnName: 'old_col', newName: 'new_col' },
        { op: 'modify', columnName: 'status', column: { name: 'status', type: 'VARCHAR(32)', nullable: false }, first: true },
        { op: 'drop', columnName: 'obsolete_col' },
      ],
    },
  }));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_view',
      database: 'app',
      orReplace: true,
      view: { name: 'v_orders', querySql: 'SELECT * FROM orders', materialized: false, checkOption: 'CASCADED', columns: ['id'] },
    },
  }));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_procedure',
      database: 'app',
      routine: {
        kind: 'procedure',
        name: 'sp_cleanup',
        params: [{ name: 'days', mode: 'IN', type: 'INT', defaultValue: '30' }],
        body: 'BEGIN DELETE FROM logs WHERE age > days; END',
        language: 'SQL',
        deterministic: false,
      },
    },
  }));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_event',
      database: 'app',
      event: { name: 'ev_nightly', schedule: 'EVERY 1 DAY', body: 'CALL sp_cleanup(30)', status: 'ENABLED', onCompletion: 'PRESERVE' },
    },
  }));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_sequence',
      database: 'app',
      schema: 'public',
      sequence: { name: 'seq_order_no', dataType: 'BIGINT', startWith: 1000, incrementBy: 1, minValue: 1, maxValue: 999999999, cacheSize: 10, cycle: false },
    },
  }));
  assert.doesNotThrow(() => validate('db.job.validate', {
    kind: 'export',
    requestKey: 'req-exp-1',
    sourceConnectionId: 'conn-1',
    outputToken: validToken,
    exportOptions: {
      format: 'xlsx',
      sheet: 'Orders',
      includeHeader: true,
      tables: ['orders'],
      batchSize: 1000,
    },
  }));
  assert.doesNotThrow(() => validate('db.job.validate', {
    kind: 'restore',
    requestKey: 'req-rst-1',
    targetConnectionId: 'conn-1',
    outputToken: validToken,
    restoreOptions: {
      mode: 'extract_sql',
      backupId: 'bak-1',
      objects: ['orders'],
      continueOnError: true,
      dropExisting: false,
    },
  }));
  assert.doesNotThrow(() => validate('db.redis.pubsub.subscribe', {
    sessionId: 'sess-r1',
    channels: [],
    patterns: ['audit.*'],
  }));

  // Additional positive Phase 3 coverage: 4 new DbJobSpec typed option blocks + boundary values
  assert.doesNotThrow(() => validate('db.job.start', {
    kind: 'transfer',
    requestKey: 'req-p3-transfer',
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    outputToken: validToken,
    transferOptions: {
      tables: ['customers', 'orders'],
      targetDatabase: 'app_target',
      targetSchema: 'public',
      includeStructure: true,
      includeData: true,
      dropTarget: false,
      deferIndexes: true,
      batchSize: 500,
      typeOverrides: { DATETIME: 'TIMESTAMP', 'orders.amount': 'NUMERIC(18,2)' },
      continueOnError: false,
      toSqlFile: true,
    },
    confirmed: true,
  }));
  assert.doesNotThrow(() => validate('db.job.start', {
    kind: 'schema_sync',
    requestKey: 'req-p3-schema-sync',
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    outputToken: validToken,
    schemaSyncOptions: {
      planId: 'diff-plan-1',
      targetDatabase: 'app_prod',
      targetSchema: 'public',
      itemIds: ['item-1', 'item-2'],
      statements: ['ALTER TABLE orders ADD COLUMN note TEXT;'],
      continueOnError: false,
      toSqlFile: true,
    },
    confirmed: true,
  }));
  assert.doesNotThrow(() => validate('db.job.start', {
    kind: 'data_sync',
    requestKey: 'req-p3-data-sync',
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    dataSyncOptions: {
      planId: 'diff-data-1',
      targetDatabase: 'app_prod',
      targetSchema: 'public',
      tables: [{
        table: 'orders',
        targetTable: 'orders',
        matchKeys: ['id'],
        applyInserts: true,
        applyUpdates: true,
        applyDeletes: false,
      }],
      batchSize: 200,
      throttleMs: 25,
      continueOnError: false,
      toSqlFile: false,
    },
    confirmed: true,
  }));
  assert.doesNotThrow(() => validate('db.job.start', {
    kind: 'data_gen',
    requestKey: 'req-p3-data-gen',
    targetConnectionId: 'conn-1',
    sourceToken: validToken,
    outputToken: validToken,
    dataGenOptions: {
      tables: [{
        table: 'orders',
        rowCount: 1000,
        columns: [
          { column: 'id', generator: 'sequence', min: 1, step: 1 },
          { column: 'created_at', generator: 'date_range', startDate: '2026-01-01', endDate: '2026-12-31' },
        ],
      }],
      batchSize: 500,
      seed: 12345,
      continueOnError: false,
      toSqlFile: true,
      prodConfirmed: true,
    },
    confirmed: true,
  }));
  assert.doesNotThrow(() => validate('db.monitor.subscribe', { connectionId: 'conn-1', intervalMs: 1000 }));
  assert.doesNotThrow(() => validate('db.monitor.subscribe', { connectionId: 'conn-1', intervalMs: 60_000 }));
  assert.doesNotThrow(() => validate('db.monitor.unsubscribe', {}));
  assert.doesNotThrow(() => validate('db.monitor.unsubscribe', { sessionId: 'mon-sess-1' }));
  assert.doesNotThrow(() => validate('db.admin.applyGrantDDL', {
    connectionId: 'conn-1',
    change: {
      action: 'redis_acl_set',
      principalName: 'cache_ro',
      scope: 'redis_acl',
      maxConnections: -1,
      redisAclRules: ['on', '+@read', '~app:*'],
    },
    password: '',
    confirmed: true,
  }));

  // Negative checks: unknown fields, invalid enums, cross-field constraints, chunk limits, prototype keys
  assert.throws(() => validate('db.group.list', { extra: true }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {}), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connectionId: 'conn-1',
    connection: { name: 'Dup', engine: 'mysql', transportMode: 'direct' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadPort', engine: 'mysql', transportMode: 'direct', port: 0 },
  }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: { name: 'SQLitePortZero', engine: 'sqlite', transportMode: 'direct', port: 0, fileToken: validToken },
  }));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'FileTokenOnPg', engine: 'postgresql', transportMode: 'direct', fileToken: validToken },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'RemotePathOnPg', engine: 'postgresql', transportMode: 'relaydock_host', remoteFilePath: '/var/lib/x.db' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'CtrlInRemotePath', engine: 'sqlite', transportMode: 'relaydock_host', remoteFilePath: '/var/lib/app\nrm -rf /' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadMssqlPacket', engine: 'mssql', transportMode: 'direct', options: { mssql: { packetSize: 100 } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadMongoPref', engine: 'mongodb', transportMode: 'direct', options: { mongodb: { readPreference: 'invalid' } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadSqliteSync', engine: 'sqlite', transportMode: 'direct', options: { sqlite: { remoteSyncMode: 'always' } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadHttp', engine: 'mysql', transportMode: 'http_tunnel', httpTunnel: { url: 'file:///etc/passwd' } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.save', {}), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'alter_table', columnChanges: [{ op: 'add', columnName: 'x' }] },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'alter_table', columnChanges: [{ op: 'rename', columnName: 'x' }] },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'alter_table', columnChanges: [{ op: 'modify', columnName: 'x', first: true, afterColumn: 'y' }] },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.maintainObject', {
    connectionId: 'conn-1', objectKind: 'table', objectName: 'orders', action: 'drop_all',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.dependencies', {
    connectionId: 'conn-1', objectKind: 'table', objectName: 'orders', unknownKey: 1,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.import.inspectFile', { fileToken: '/etc/passwd' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.import.inspectFile', { fileToken: validToken, maxPreviewRows: 0 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.import.inspectFile', { fileToken: validToken, format: 'parquet' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.profile.list', { kind: 'unknown' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.profile.save', {
    profile: { kind: 'import', name: '   ', specJson: '{}' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.profile.save', {
    profile: { kind: 'import', name: 'oversized', specJson: 'x'.repeat(256 * 1024 + 1) },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.profile.save', {
    profile: { kind: 'import', name: 'extra', specJson: '{}', extra: true },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.backup.delete', { id: 'bak-1', deleteFile: 'yes' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.find', { sessionId: 's1', database: 'd', collection: 'c', limit: 0 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.aggregate', { sessionId: 's1', database: 'd', collection: 'c', pipelineJson: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.mutate', { sessionId: 's1', database: 'd', collection: 'c', op: 'dropCollection' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.indexes', { sessionId: 's1', database: 'd', collection: 'c', action: 'create', ttlSeconds: -1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.validation', { sessionId: 's1', database: 'd', collection: 'c', action: 'set', validationLevel: 'always' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.gridfs.upload', { sessionId: 's1', database: 'd', filename: 'a.bin', fileToken: '/tmp/a.bin' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.gridfs.upload', { sessionId: 's1', database: 'd', filename: '   ', fileToken: validToken }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.gridfs.download', { sessionId: 's1', database: 'd', fileId: 'f1', outputToken: '/tmp/out.bin' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.pubsub.subscribe', { sessionId: 's1', channels: [] }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.pubsub.subscribe', { sessionId: 's1', channels: [], patterns: [] }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.pubsub.publish', { sessionId: 's1', channel: '', message: 'hi' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.sqlite.remoteSync', { connectionId: 'c1', action: 'reset' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'restore', requestKey: 'r-conflict', mode: 'execute', restoreOptions: { mode: 'extract_sql' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.fetchMore', { cursorId: 'c1', maxBytes: DB_MAX_CHUNK_BYTES + 1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.readCell', { cellId: 'c1', exportToken: '/etc/passwd' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.history.delete', {}), code('BAD_PARAMS'));
  assert.throws(() => validate('db.data.applyChanges', {
    sessionId: 's1', table: 't', changes: [{ op: 'delete', key: { id: 1 }, blobTokens: { c: validToken } }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.data.applyChanges', {
    sessionId: 's1', table: 't', changes: [],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.start', {
    kind: 'dump_sql', requestKey: 'r1', options: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } },
  }), code('BAD_PARAMS'));
  const protoPayload = JSON.parse('{"sessionId":"s1","sql":"SELECT 1","parameters":{"__proto__":"evil"}}');
  assert.throws(() => validate('db.query.execute', protoPayload), code('BAD_PARAMS'));

  // Negative Phase 3 checks: diff, datagen, monitor, admin (secret isolation), search, and 4 new job options
  assert.throws(() => validate('db.diff.schemaPlan', {
    sourceConnectionId: 'c1', targetConnectionId: 'c2', options: { unknownOpt: true },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.dataPlan', {
    sourceConnectionId: 'c1', targetConnectionId: 'c2', options: { chunkSize: 0 },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.dataPlan', {
    sourceConnectionId: 'c1', targetConnectionId: 'c2', options: { throttleMs: -1 },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.dataPlan', {
    sourceConnectionId: 'c1', targetConnectionId: 'c2', tables: [{ table: 'orders', extra: 1 }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.cancel', { planId: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.datagen.preview', { connectionId: 'c1', tables: [] }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.datagen.preview', {
    connectionId: 'c1',
    tables: [{ table: 't', rowCount: 0, columns: [{ column: 'id', generator: 'sequence' }] }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.datagen.preview', {
    connectionId: 'c1',
    tables: [{ table: 't', rowCount: 10, columns: [{ column: 'id', generator: 'unknown_gen' }] }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.datagen.preview', {
    connectionId: 'c1',
    tables: [{ table: 't', rowCount: 10, columns: [{ column: 'id', generator: 'int_range', min: 100, max: 10 }] }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.datagen.preview', {
    connectionId: 'c1',
    tables: [{ table: 't', rowCount: 10, columns: [{ column: 'id', generator: 'normal', stdDev: -1 }] }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.datagen.preview', {
    connectionId: 'c1',
    tables: [{ table: 't', rowCount: 10, columns: [{ column: 'id', generator: 'sequence', nullRate: 1.1 }] }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.datagen.preview', {
    connectionId: 'c1',
    tables: [{ table: 't', rowCount: 10, columns: [{ column: 'id', generator: 'sequence' }] }],
    sampleRows: 0,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.subscribe', { connectionId: 'c1', intervalMs: 999 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.subscribe', { connectionId: 'c1', intervalMs: 60_001 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.subscribe', { connectionId: 'c1', intervalMs: 1500.5 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.unsubscribe', { subscriptionId: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.unsubscribe', { extra: true }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.processList', { connectionId: 'c1', extra: true }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.killProcess', { connectionId: 'c1', processId: '   ' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.killProcess', { connectionId: 'c1', processId: '42', mode: 'terminate_all' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.variables', { connectionId: 'c1', filter: 'bad\nfilter' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.locks', { connectionId: 'c1', extra: 1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.listUsers', { connectionId: 'c1', extra: 1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.listRoles', { connectionId: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.inspectGrants', { connectionId: 'c1', principalName: '   ' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.inspectGrants', { connectionId: 'c1', principalName: 'u1', principalKind: 'group' }), code('BAD_PARAMS'));
  // Strict password isolation on db.admin.{previewGrantDDL,applyGrantDDL}: never allow password or unknown fields inside change, nor password on preview.
  assert.throws(() => validate('db.admin.previewGrantDDL', {
    connectionId: 'c1',
    change: { action: 'set_password', principalName: 'u1', password: 'secret' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.previewGrantDDL', {
    connectionId: 'c1',
    change: { action: 'set_password', principalName: 'u1' },
    password: 'secret',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.applyGrantDDL', {
    connectionId: 'c1',
    change: { action: 'set_password', principalName: 'u1', password: 'secret' },
    confirmed: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.applyGrantDDL', {
    connectionId: 'c1',
    change: { action: 'grant', principalName: 'u1', unknownProp: true },
    confirmed: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.applyGrantDDL', {
    connectionId: 'c1',
    change: { action: 'set_password', principalName: 'u1' },
    password: 'bad\npassword',
    confirmed: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.applyGrantDDL', {
    connectionId: 'c1',
    change: { action: 'set_password', principalName: 'u1' },
    password: 'p'.repeat(4097),
    confirmed: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.applyGrantDDL', {
    connectionId: 'c1',
    change: { action: 'create_user', principalName: 'u1', maxConnections: -2 },
    confirmed: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.search.start', { connectionIds: [], scope: 'objects', query: 'orders' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.search.start', { connectionIds: ['c1'], scope: 'objects', query: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.search.start', { connectionIds: ['c1'], scope: 'objects', query: '   ' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.search.start', { connectionIds: ['c1'], scope: 'objects', query: 'bad\nquery' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.search.start', { connectionIds: ['c1'], scope: 'objects', query: 'orders', maxHits: 0 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.search.start', { connectionIds: ['c1'], scope: 'objects', query: 'orders', maxHits: 10_001 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.search.start', { connectionIds: ['c1'], scope: 'everything', query: 'orders' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.search.start', { connectionIds: ['c1'], scope: 'objects', query: 'orders', matchMode: 'fuzzy' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.search.cancel', { searchId: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'transfer',
    requestKey: 'p3-bad-transfer-1',
    transferOptions: { batchSize: 0 },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'transfer',
    requestKey: 'p3-bad-transfer-conflict',
    transferOptions: { toSqlFile: true },
    options: { toSqlFile: false },
  }), code('BAD_PARAMS'));
  const protoTypeOverride = JSON.parse('{"kind":"transfer","requestKey":"p3-proto","transferOptions":{"typeOverrides":{"__proto__":"TEXT"}}}');
  assert.throws(() => validate('db.job.validate', protoTypeOverride), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'schema_sync',
    requestKey: 'p3-bad-schema-sync',
    schemaSyncOptions: { statements: [''] },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'data_sync',
    requestKey: 'p3-bad-data-sync-empty',
    dataSyncOptions: { tables: [] },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'data_sync',
    requestKey: 'p3-bad-data-sync-throttle',
    dataSyncOptions: { tables: [{ table: 'orders', applyInserts: true, applyUpdates: true, applyDeletes: false }], throttleMs: -1 },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'data_gen',
    requestKey: 'p3-bad-data-gen',
    dataGenOptions: { tables: [] },
  }), code('BAD_PARAMS'));

  // Positive & negative Phase 4 checks: dialog.exportBinary, dialog.printPdf, ER modeling, BI, Automation (notify secret isolation, confirmed: true)
  const samplePngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');
  const sampleSvg = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="120" height="40"><rect width="120" height="40"/><text x="8" y="24">orders</text></svg>';
  assert.doesNotThrow(() => validate('dialog.exportBinary', { token: validToken, format: 'png', data: samplePngB64 }));
  assert.doesNotThrow(() => validate('dialog.exportBinary', { token: validToken, format: 'png', data: `data:image/png;base64,${samplePngB64}` }));
  assert.doesNotThrow(() => validate('dialog.exportBinary', { token: validToken, format: 'svg', data: sampleSvg }));
  assert.throws(() => validate('dialog.exportBinary', { token: '/tmp/out.png', format: 'png', data: samplePngB64 }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.exportBinary', { token: validToken, format: 'jpg', data: samplePngB64 }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.exportBinary', { token: validToken, format: 'png', data: Buffer.from('NOT-A-PNG-HEADER').toString('base64') }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.exportBinary', { token: validToken, format: 'svg', data: '<svg onload="alert(1)"></svg>' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.exportBinary', { token: validToken, format: 'svg', data: '<svg><script>alert(1)</script></svg>' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.exportBinary', { token: validToken, format: 'svg', data: '<svg><image href="https://evil.invalid/a.png"/></svg>' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.exportBinary', { token: validToken, format: 'png', data: samplePngB64, extra: 1 }), code('BAD_PARAMS'));

  const samplePrintHtml = '<!DOCTYPE html><html><head><style>body{font-family:sans-serif}</style></head><body><h1>ER 模型</h1><svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg></body></html>';
  assert.doesNotThrow(() => validate('dialog.printPdf', { token: validToken, title: 'ER 模型导出', html: samplePrintHtml, landscape: true, pageSize: 'A3' }));
  assert.doesNotThrow(() => validate('dialog.printPdf', { token: validToken, title: 'BI 报表', html: '<div>Hello</div>', pageSize: 'Letter' }));
  assert.throws(() => validate('dialog.printPdf', { token: '/tmp/out.pdf', title: 'x', html: '<div>ok</div>' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.printPdf', { token: validToken, title: '   ', html: '<div>ok</div>' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.printPdf', { token: validToken, title: 'ok', html: '<div>ok</div>', pageSize: 'Tabloid' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.printPdf', { token: validToken, title: 'ok', html: '<script>alert(1)</script>' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.printPdf', { token: validToken, title: 'ok', html: '<iframe src="about:blank"></iframe>' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.printPdf', { token: validToken, title: 'ok', html: '<img src="https://evil.invalid/x.png">' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.printPdf', { token: validToken, title: 'ok', html: '<div onclick="evil()">hi</div>' }), code('BAD_PARAMS'));
  assert.throws(() => validate('dialog.printPdf', { token: validToken, title: 'ok', html: '<div>ok</div>', extra: true }), code('BAD_PARAMS'));

  // ER modeling negative & cross-field checks
  assert.throws(() => validate('db.model.list', { extra: true }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.save', {
    model: {
      name: 'RevConflict',
      modelType: 'physical',
      schema: { tables: [], relations: [] },
      expectedVersionRev: 1,
    },
    expectedVersionRev: 2,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.save', {
    model: { name: '   ', modelType: 'physical', schema: { tables: [], relations: [] } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.save', {
    model: { name: 'BadType', modelType: 'dimensional', schema: { tables: [], relations: [] } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.reverseFromSql', {
    name: 'NoSource', targetEngine: 'mysql',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.reverseFromSql', {
    name: 'BlankSql', targetEngine: 'mysql', sqlText: '   ',
  }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('db.model.reverseFromSql', {
    name: 'WithToken', targetEngine: 'mysql', fileToken: validToken,
  }));
  assert.throws(() => validate('db.model.forwardDDL', { targetEngine: 'mysql' }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('db.model.forwardDDL', {
    schema: { tables: [], relations: [] }, targetEngine: 'sqlite',
  }));
  assert.throws(() => validate('db.model.syncPlan', {
    modelId: 'm1', connectionId: 'c1', direction: 'bidirectional',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.exportDictionary', {
    format: 'markdown', outputToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.exportDictionary', {
    modelId: 'm1', format: 'pdf', outputToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.exportDictionary', {
    modelId: 'm1', format: 'xlsx', outputToken: '/tmp/dict.xlsx',
  }), code('BAD_PARAMS'));

  // BI negative & cross-field checks
  assert.throws(() => validate('db.bi.workspace.list', { extra: 1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.workspace.save', { workspace: { name: '   ' } }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.datasource.query', {
    sourceType: 'db_query', connectionId: 'c1', sql: 'SELECT 1', fileToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.datasource.query', {
    sourceType: 'db_table', connectionId: 'c1', table: 'orders', fileToken: validToken,
  }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('db.bi.datasource.query', {
    sourceType: 'local_file', fileToken: validToken, limit: 200,
  }));
  assert.throws(() => validate('db.bi.datasource.query', {
    sourceType: 'db_query', timeoutMs: 0,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.dashboard.save', {
    dashboard: {
      workspaceId: 'ws-1',
      name: 'BadChart',
      charts: [{ id: 'ch-1', title: 'Bad', chartType: '3d_pie', datasourceId: 'ds-1' }],
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.dashboard.save', {
    dashboard: {
      workspaceId: 'ws-1',
      name: 'BadLayout',
      layout: { items: [{ chartId: 'ch-1', x: 0, y: 0, w: 0, h: 4 }] },
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.exportReport', {
    title: '空章节', format: 'html', sections: [], outputToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.exportReport', {
    title: '非法格式', format: 'pdf', sections: [{ title: 's1' }], outputToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.exportReport', {
    title: '外链图片',
    format: 'html',
    sections: [{ title: 's1', imageDataUrl: 'https://evil.invalid/img.png' }],
    outputToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.exportReport', {
    title: '恶意SVG',
    format: 'html',
    sections: [{ title: 's1', svgMarkup: '<svg onload="alert(1)"/>' }],
    outputToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.exportReport', {
    title: '路径伪造',
    format: 'html',
    sections: [{ title: 's1' }],
    outputToken: '/tmp/report.html',
  }), code('BAD_PARAMS'));

  // Automation negative & strict secret isolation checks
  const validStep = { id: 's1', kind: 'profile' as const, profileId: 'p1' };
  assert.throws(() => validate('db.automation.batch.list', { extra: true }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.batch.save', {
    batch: { name: '无步骤', steps: [] },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.batch.save', {
    batch: { name: '缺profileId', steps: [{ id: 's1', kind: 'profile' }] },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.batch.save', {
    batch: { name: '缺savedQueryId', steps: [{ id: 's1', kind: 'saved_query' }] },
  }), code('BAD_PARAMS'));
  // Strict notify secret isolation: NEVER allow password/secret fields inside batch.notify or batch itself.
  for (const forbiddenSecretField of ['password', 'smtpPassword', 'notifySecret', 'webhookSecret', 'secret', 'token']) {
    assert.throws(() => validate('db.automation.batch.save', {
      batch: {
        name: '禁止密文入notify',
        steps: [validStep],
        notify: { desktop: true, [forbiddenSecretField]: 'top-secret' },
      },
    }), code('BAD_PARAMS'), `expected batch.notify.${forbiddenSecretField} to be rejected`);
  }
  assert.throws(() => validate('db.automation.batch.save', {
    batch: { name: '禁止密文入batch', steps: [validStep], notifySecret: 'top-secret' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.batch.save', {
    batch: { name: '冲突清除密文', steps: [validStep] },
    notifySecret: 'new-secret',
    clearNotifySecret: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.batch.save', {
    batch: { name: '控制字符密文', steps: [validStep] },
    notifySecret: 'bad\nsecret',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.batch.save', {
    batch: { name: '非法Webhook协议', steps: [validStep], notify: { webhookUrl: 'file:///etc/passwd' } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.batch.save', {
    batch: { name: 'Webhook嵌入密码', steps: [validStep], notify: { webhookUrl: 'https://user:pass@hook.invalid/send' } },
  }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('db.automation.batch.save', {
    batch: { name: '清除密文', steps: [validStep] },
    clearNotifySecret: true,
  }));
  assert.throws(() => validate('db.automation.schedule.save', {
    schedule: { batchId: 'b1', name: 's1', cronExpr: '   ' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.schedule.toggle', { id: 'sc-1', enabled: 'true' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.remoteDeployPreview', {
    batchId: 'b1', hostId: 'h1', method: 'systemd_timer', cronExpr: '0 2 * * *', scriptName: '../escape.sh',
  }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('db.automation.remoteDeployPreview', {
    batchId: 'b1', hostId: 'h1', method: 'systemd_timer', cronExpr: '0 2 * * *', scriptName: 'a',
  }));
  assert.doesNotThrow(() => validate('db.automation.remoteDeployPreview', {
    batchId: 'b1', hostId: 'h1', method: 'systemd_timer', cronExpr: '0 2 * * *', scriptName: 'a'.repeat(64),
  }));
  assert.throws(() => validate('db.automation.remoteDeployPreview', {
    batchId: 'b1', hostId: 'h1', method: 'systemd_timer', cronExpr: '0 2 * * *', scriptName: 'a'.repeat(65),
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.remoteDeployPreview', {
    batchId: 'b1', hostId: 'h1', method: 'systemd_timer', cronExpr: '0 2 * * *', scriptName: '',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.remoteDeployPreview', {
    batchId: 'b1', hostId: 'h1', method: 'atd', cronExpr: '0 2 * * *',
  }), code('BAD_PARAMS'));
  // remoteDeployApply MUST require confirmed === true strictly and enforce the same 64-char scriptName limit.
  assert.doesNotThrow(() => validate('db.automation.remoteDeployApply', {
    batchId: 'b1', hostId: 'h1', method: 'cron', cronExpr: '0 2 * * *', scriptName: 'a'.repeat(64), confirmed: true,
  }));
  assert.throws(() => validate('db.automation.remoteDeployApply', {
    batchId: 'b1', hostId: 'h1', method: 'cron', cronExpr: '0 2 * * *', scriptName: 'a'.repeat(65), confirmed: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.remoteDeployApply', {
    batchId: 'b1', hostId: 'h1', method: 'cron', cronExpr: '0 2 * * *', scriptName: '', confirmed: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.remoteDeployApply', {
    batchId: 'b1', hostId: 'h1', method: 'cron', cronExpr: '0 2 * * *', confirmed: false,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.automation.remoteDeployApply', {
    batchId: 'b1', hostId: 'h1', method: 'cron', cronExpr: '0 2 * * *',
  }), code('BAD_PARAMS'));
  // dialog.pick defaultName continues to allow safe filenames up to 128 characters.
  assert.doesNotThrow(() => validate('dialog.pick', { purpose: 'dbDiagramExport', defaultName: `${'a'.repeat(123)}.html` }));
  assert.throws(() => validate('dialog.pick', { purpose: 'dbDiagramExport', defaultName: `${'a'.repeat(124)}.html` }), code('BAD_PARAMS'));

  // Positive & negative Phase 5 checks: 16 dbEngines, 8 new DbEngineOptions sub-configs, and 14 Phase 5 RPCs
  assert.equal(dbEngines.length, 16);
  for (const engine of dbEngines) {
    assert.doesNotThrow(() => validate('db.connection.probe', {
      connection: {
        name: `Engine-${engine}`,
        engine,
        transportMode: 'direct',
        ...(engine === 'sqlite' ? { fileToken: validToken } : { host: '127.0.0.1', port: 3306 }),
      },
    }), `expected engine ${engine} to be accepted`);
  }
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadEngine', engine: 'snowflake', transportMode: 'direct', host: '127.0.0.1', port: 443 },
  }), code('BAD_PARAMS'));

  // All 8 new Phase 5 DbEngineOptions sub-configs (positive)
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: {
      name: 'TiDB',
      engine: 'tidb',
      transportMode: 'direct',
      host: '127.0.0.1',
      port: 4000,
      options: { tidb: { charset: 'utf8mb4', collation: 'utf8mb4_bin', timezone: 'UTC', connectTimeoutSeconds: 15 } },
    },
  }));
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: {
      name: 'OceanBase MySQL',
      engine: 'oceanbase_mysql',
      transportMode: 'direct',
      host: '127.0.0.1',
      port: 2881,
      options: { oceanbaseMysql: { tenant: 't1', cluster: 'obcluster', charset: 'utf8mb4', timezone: '+08:00', connectTimeoutSeconds: 20 } },
    },
  }));
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: {
      name: 'OceanBase Oracle',
      engine: 'oceanbase_oracle',
      transportMode: 'direct',
      host: '127.0.0.1',
      port: 2881,
      options: { oceanbaseOracle: { tenant: 'ora_t1', cluster: 'obcluster', serviceName: 'orcl', schema: 'APP', connectTimeoutSeconds: 20 } },
    },
  }));
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: {
      name: 'KingbaseES',
      engine: 'kingbase',
      transportMode: 'direct',
      host: '127.0.0.1',
      port: 54321,
      options: { kingbase: { schema: 'public', searchPath: 'public,app', compatibleMode: 'oracle', applicationName: 'relaydock', connectTimeoutSeconds: 15 } },
    },
  }));
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: {
      name: 'openGauss',
      engine: 'opengauss',
      transportMode: 'direct',
      host: '127.0.0.1',
      port: 5432,
      options: { opengauss: { schema: 'public', searchPath: 'public', compatibleMode: 'pg', applicationName: 'relaydock', connectTimeoutSeconds: 15 } },
    },
  }));
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: {
      name: 'ClickHouse',
      engine: 'clickhouse',
      transportMode: 'direct',
      host: '127.0.0.1',
      port: 8123,
      options: { clickhouse: { httpScheme: 'https', compress: true, maxExecutionTimeSec: 60, connectTimeoutSeconds: 15 } },
    },
  }));
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: {
      name: 'DM8',
      engine: 'dm',
      transportMode: 'direct',
      host: '127.0.0.1',
      port: 5236,
      options: { dm: { schema: 'SYSDBA', compatibleMode: 'oracle', connectTimeoutSeconds: 15 } },
    },
  }));
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: {
      name: 'Elasticsearch',
      engine: 'elasticsearch',
      transportMode: 'direct',
      host: '127.0.0.1',
      port: 9200,
      options: { elasticsearch: { scheme: 'https', apiKeyMode: true, indexPattern: 'orders-*', requestTimeoutSec: 30, connectTimeoutSeconds: 15 } },
    },
  }));
  // Negative checks on new DbEngineOptions sub-configs
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadTiDB', engine: 'tidb', transportMode: 'direct', host: '127.0.0.1', port: 4000, options: { tidb: { connectTimeoutSeconds: 0 } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadOB', engine: 'oceanbase_mysql', transportMode: 'direct', host: '127.0.0.1', port: 2881, options: { oceanbaseMysql: { tenant: 'bad\ntenant' } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadOBOra', engine: 'oceanbase_oracle', transportMode: 'direct', host: '127.0.0.1', port: 2881, options: { oceanbaseOracle: { unknownKey: 1 } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadKingbase', engine: 'kingbase', transportMode: 'direct', host: '127.0.0.1', port: 54321, options: { kingbase: { compatibleMode: 'mysql' } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadOpenGauss', engine: 'opengauss', transportMode: 'direct', host: '127.0.0.1', port: 5432, options: { opengauss: { compatibleMode: 'mssql' } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadCH', engine: 'clickhouse', transportMode: 'direct', host: '127.0.0.1', port: 8123, options: { clickhouse: { httpScheme: 'tcp' } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadCHTime', engine: 'clickhouse', transportMode: 'direct', host: '127.0.0.1', port: 8123, options: { clickhouse: { maxExecutionTimeSec: -1 } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadDM', engine: 'dm', transportMode: 'direct', host: '127.0.0.1', port: 5236, options: { dm: { compatibleMode: 'pg' } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadES', engine: 'elasticsearch', transportMode: 'direct', host: '127.0.0.1', port: 9200, options: { elasticsearch: { scheme: 'ftp' } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadESTimeout', engine: 'elasticsearch', transportMode: 'direct', host: '127.0.0.1', port: 9200, options: { elasticsearch: { requestTimeoutSec: 0 } } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { name: 'BadESFileToken', engine: 'elasticsearch', transportMode: 'direct', host: '127.0.0.1', port: 9200, fileToken: validToken },
  }), code('BAD_PARAMS'));

  // Workspace export/import/NCX negative checks
  assert.throws(() => validate('db.workspace.exportEncrypted', { outputToken: '/tmp/ws.rdws' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.exportEncrypted', { outputToken: validToken, passphrase: 'bad\npass' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.exportEncrypted', { outputToken: validToken, include: { unknownScope: true } }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.importPreview', { fileToken: '/tmp/ws.rdws' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.importPreview', { fileToken: validToken, passphrase: 'bad\x07pass' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.importApply', { fileToken: validToken }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.importApply', { fileToken: validToken, conflictPolicy: 'merge' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.importNcxPreview', { fileToken: '/tmp/navicat.ncx' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.importNcxApply', { fileToken: validToken, conflictPolicy: 'replace' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.importNcxApply', { fileToken: validToken, conflictPolicy: 'skip', selectedIndexes: [-1] }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.importNcxApply', { fileToken: validToken, conflictPolicy: 'skip', targetGroupId: 'grp\n1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.get', { extra: true }), code('BAD_PARAMS'));

  // Workspace syncConfig.save: positive modes & strict secret isolation + URL/dirToken guards
  assert.doesNotThrow(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'disabled', encryptRemote: true, includeSecrets: false },
    clearAuthSecret: true,
    clearPassphrase: true,
  }));
  assert.doesNotThrow(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'webdav', webdavUrl: 'https://dav.local.invalid/relaydock', webdavUser: 'ops', encryptRemote: true },
    authSecret: 'synthetic-dav-secret',
    passphrase: 'synthetic-ws-passphrase',
  }));
  assert.doesNotThrow(() => validate('db.workspace.syncConfig.save', {
    config: {
      mode: 's3',
      s3Endpoint: 'http://127.0.0.1:9000',
      s3Region: 'us-east-1',
      s3Bucket: 'relaydock-ws',
      s3Prefix: 'team/prod',
      s3AccessKey: 'AKIAEXAMPLE123',
      encryptRemote: true,
    },
    authSecret: 'synthetic-s3-secret',
  }));
  assert.doesNotThrow(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'git_dir', encryptRemote: true },
  }));
  assert.doesNotThrow(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'git_dir', encryptRemote: true },
    dirToken: validToken,
  }));
  // Strictly forbid raw config.gitDir local paths on db.workspace.syncConfig.save (must use top-level dirToken).
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'git_dir', gitDir: '/srv/team-workspace', encryptRemote: true },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'git_dir', gitDir: '/srv/team-workspace', encryptRemote: true },
    dirToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'git_dir', gitDir: '' },
  }), code('BAD_PARAMS'));
  // Strictly forbid any secret/token/password/ref/raw-path field inside config object!
  for (const forbiddenField of [
    'gitDir',
    'password',
    'authSecret',
    'passphrase',
    'secret',
    'token',
    's3SecretKey',
    'webdavPassword',
    'authSecretRef',
    'passphraseRef',
    'hasAuthSecret',
    'hasPassphrase',
  ]) {
    assert.throws(() => validate('db.workspace.syncConfig.save', {
      config: { mode: 'webdav', webdavUrl: 'https://dav.local.invalid/ws', [forbiddenField]: 'top-secret' },
    }), code('BAD_PARAMS'), `expected config.${forbiddenField} to be rejected`);
  }
  // dirToken only allowed when config.mode === 'git_dir'
  for (const nonGitMode of ['disabled', 'webdav', 's3'] as const) {
    assert.throws(() => validate('db.workspace.syncConfig.save', {
      config: { mode: nonGitMode },
      dirToken: validToken,
    }), code('BAD_PARAMS'), `expected dirToken to be rejected for mode=${nonGitMode}`);
  }
  // Conflicting secret + clear flags rejected
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'webdav', webdavUrl: 'https://dav.local.invalid/ws' },
    authSecret: 'new-secret',
    clearAuthSecret: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'git_dir' },
    passphrase: 'new-pass',
    clearPassphrase: true,
  }), code('BAD_PARAMS'));
  // Reject control chars in top-level secrets and embedded creds/query/bad scheme in URLs
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'webdav', webdavUrl: 'https://dav.local.invalid/ws' },
    authSecret: 'bad\nsecret',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'webdav', webdavUrl: 'https://user:pass@dav.local.invalid/ws' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'webdav', webdavUrl: 'https://dav.local.invalid/ws?token=abc' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'webdav', webdavUrl: 'file:///etc/passwd' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 's3', s3Endpoint: 'https://user:pass@s3.local.invalid', s3Bucket: 'demo' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 's3', s3Endpoint: 'https://s3.local.invalid:0', s3Bucket: 'demo' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 's3', s3Bucket: 'bad/bucket' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncConfig.save', {
    config: { mode: 'git_dir', gitDir: 'https://user:pass@git.local.invalid/repo' },
  }), code('BAD_PARAMS'));

  // syncRun negative checks
  assert.throws(() => validate('db.workspace.syncRun', { direction: 'force_push' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncRun', { direction: 'push', dirToken: '/tmp/repo' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.syncRun', { direction: 'pull', conflictPolicy: 'merge' }), code('BAD_PARAMS'));

  // Elasticsearch & driver catalog positive/negative checks
  assert.doesNotThrow(() => validate('db.es.search', { connectionId: 'es-1', index: '*', from: 0, size: 0 }));
  assert.doesNotThrow(() => validate('db.es.request', { connectionId: 'es-1', method: 'GET', path: '/_cat/indices?v&format=json' }));
  assert.throws(() => validate('db.es.clusterHealth', { connectionId: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.listIndices', { connectionId: 'es-1', pattern: 'bad\npattern' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.getMapping', { connectionId: 'es-1', index: '../_cluster/settings' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.getMapping', { connectionId: 'es-1', index: 'orders/_delete_by_query' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.getMapping', { connectionId: 'es-1', index: 'orders?pretty' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.search', { connectionId: 'es-1', index: '   ' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.search', { connectionId: 'es-1', index: 'orders-*', from: -1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.search', { connectionId: 'es-1', index: 'orders-*', size: 10_001 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.request', { connectionId: 'es-1', method: 'PATCH', path: '/_cluster/health' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.request', { connectionId: 'es-1', method: 'GET', path: '_cluster/health' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.request', { connectionId: 'es-1', method: 'GET', path: 'https://evil.invalid/_cluster/health' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.request', { connectionId: 'es-1', method: 'GET', path: '//evil.invalid/_cluster/health' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.request', { connectionId: 'es-1', method: 'GET', path: '/_cat/../etc/passwd' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.request', { connectionId: 'es-1', method: 'GET', path: '/_cat/indices\r\nX-Injected: 1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.es.request', { connectionId: 'es-1', method: 'GET', path: '/_cat/indices extra' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.driver.catalog', { extra: 1 }), code('BAD_PARAMS'));

  // Wave R1: db.connection.{probe,save} per-connection proxy, secret isolation, hideSystemDatabases, cloudPreset, httpTunnel extensions
  const r1BaseConn = {
    name: 'Wave R1 MySQL',
    engine: 'mysql' as const,
    transportMode: 'direct' as const,
    host: 'db.local.invalid',
    port: 3306,
  };
  for (const scheme of ['http', 'https', 'socks5', 'socks5h'] as const) {
    assert.doesNotThrow(() => validate('db.connection.probe', {
      connection: {
        ...r1BaseConn,
        proxy: { enabled: true, scheme, host: '127.0.0.1', port: 1080, username: 'ops@corp.local' },
        hideSystemDatabases: true,
        cloudPreset: 'aliyun-polardb-mysql',
      },
      proxyPassword: 'synthetic-proxy-password!@#',
      clearProxyPassword: false,
    }), `expected proxy scheme ${scheme} to pass probe`);
    assert.doesNotThrow(() => validate('db.connection.save', {
      connection: {
        ...r1BaseConn,
        proxy: { enabled: true, scheme, host: '[::1]', port: 65535 },
        hideSystemDatabases: false,
        cloudPreset: '',
      },
      proxyPassword: 'p'.repeat(4096),
    }), `expected proxy scheme ${scheme} to pass save`);
  }
  // Disabled proxy permits empty host; clearProxyPassword allowed without non-empty proxyPassword.
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connection: { ...r1BaseConn, proxy: { enabled: false, scheme: 'http', host: '', port: 8080 } },
    clearProxyPassword: true,
  }));
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connectionId: 'conn-1',
    proxyPassword: 'synthetic-proxy-password',
  }));
  assert.doesNotThrow(() => validate('db.connection.probe', {
    connectionId: 'conn-1',
    clearProxyPassword: true,
  }));
  assert.doesNotThrow(() => validate('db.connection.save', {
    probeId: 'probe-1',
    clearProxyPassword: true,
  }));
  assert.doesNotThrow(() => validate('db.connection.save', {
    probeId: 'probe-1',
    proxyPassword: 'synthetic-proxy-password',
  }));
  assert.doesNotThrow(() => validate('db.connection.save', {
    connection: { ...r1BaseConn, proxy: { enabled: true, scheme: 'socks5', host: '::1', port: 1 } },
    proxyPassword: '',
    clearProxyPassword: true,
  }));
  // httpTunnel Wave R1 fields: scriptType, encoding, useBase64
  for (const scriptType of ['php', 'asp', 'jsp', 'generic'] as const) {
    assert.doesNotThrow(() => validate('db.connection.probe', {
      connection: {
        ...r1BaseConn,
        transportMode: 'http_tunnel',
        httpTunnel: {
          url: 'https://tunnel.local.invalid/ntunnel_mysql.php',
          authMode: 'basic',
          username: 'ops',
          scriptType,
          encoding: 'utf-8',
          useBase64: true,
        },
      },
    }), `expected httpTunnel.scriptType=${scriptType} to pass`);
  }

  // Mutual exclusion of proxyPassword + clearProxyPassword on both probe and save
  assert.throws(() => validate('db.connection.probe', {
    connection: r1BaseConn,
    proxyPassword: 'synthetic-secret',
    clearProxyPassword: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connectionId: 'conn-1',
    proxyPassword: 'synthetic-secret',
    clearProxyPassword: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.save', {
    probeId: 'probe-1',
    proxyPassword: 'synthetic-secret',
    clearProxyPassword: true,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.save', {
    connection: r1BaseConn,
    proxyPassword: 'synthetic-secret',
    clearProxyPassword: true,
  }), code('BAD_PARAMS'));

  // Strict per-connection proxy password isolation: NEVER allow secrets, hasPassword, or unknown keys inside connection.proxy or connection/options
  for (const forbiddenProxyField of [
    'password',
    'proxyPassword',
    'secret',
    'passphrase',
    'token',
    'hasPassword',
    'extra',
  ]) {
    assert.throws(() => validate('db.connection.probe', {
      connection: {
        ...r1BaseConn,
        proxy: { enabled: true, scheme: 'http', host: 'proxy.local.invalid', port: 8080, [forbiddenProxyField]: 'top-secret' },
      },
    }), code('BAD_PARAMS'), `expected connection.proxy.${forbiddenProxyField} to be rejected on probe`);
    assert.throws(() => validate('db.connection.save', {
      connection: {
        ...r1BaseConn,
        proxy: { enabled: true, scheme: 'http', host: 'proxy.local.invalid', port: 8080, [forbiddenProxyField]: 'top-secret' },
      },
    }), code('BAD_PARAMS'), `expected connection.proxy.${forbiddenProxyField} to be rejected on save`);
  }
  assert.throws(() => validate('db.connection.probe', {
    connection: { ...r1BaseConn, proxyPassword: 'secret' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.save', {
    connection: { ...r1BaseConn, clearProxyPassword: true },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.save', {
    connection: { ...r1BaseConn, options: { proxyPassword: 'secret' } },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: r1BaseConn,
    proxyPassword: 'bad\nproxy-pass',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.save', {
    probeId: 'probe-1',
    proxyPassword: 'p'.repeat(4097),
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: r1BaseConn,
    proxyPassword: 12345,
  }), code('BAD_PARAMS'));

  // Invalid connection.proxy shapes, schemes, ports, hosts (including embedded credentials/schemes), usernames
  for (const badProxy of [
    null,
    {},
    { enabled: true, scheme: 'ftp', host: 'proxy.local', port: 21 },
    { enabled: true, scheme: 'socks4', host: 'proxy.local', port: 1080 },
    { enabled: true, scheme: 'HTTP', host: 'proxy.local', port: 8080 },
    { enabled: true, scheme: 'http', host: '', port: 8080 },
    { enabled: true, scheme: 'http', host: '   ', port: 8080 },
    { enabled: true, scheme: 'http', host: 'user:pass@proxy.local', port: 8080 },
    { enabled: true, scheme: 'http', host: 'alice@proxy.local', port: 8080 },
    { enabled: true, scheme: 'http', host: 'http://proxy.local', port: 8080 },
    { enabled: true, scheme: 'http', host: 'proxy.local/path', port: 8080 },
    { enabled: true, scheme: 'http', host: 'proxy.local?k=v', port: 8080 },
    { enabled: true, scheme: 'http', host: 'proxy.local#frag', port: 8080 },
    { enabled: true, scheme: 'http', host: 'proxy local', port: 8080 },
    { enabled: true, scheme: 'http', host: 'proxy\nlocal', port: 8080 },
    { enabled: false, scheme: 'http', host: 'user:pass@proxy.local', port: 8080 },
    { enabled: true, scheme: 'http', host: 'proxy.local', port: 0 },
    { enabled: true, scheme: 'http', host: 'proxy.local', port: -1 },
    { enabled: true, scheme: 'http', host: 'proxy.local', port: 65536 },
    { enabled: true, scheme: 'http', host: 'proxy.local', port: 8080.5 },
    { enabled: true, scheme: 'http', host: 'proxy.local', port: 8080, username: 'bad\nuser' },
    { enabled: true, scheme: 'http', host: 'proxy.local', port: 8080, username: 'u'.repeat(257) },
  ]) {
    assert.throws(() => validate('db.connection.probe', {
      connection: { ...r1BaseConn, proxy: badProxy },
    }), code('BAD_PARAMS'), `expected bad proxy ${JSON.stringify(badProxy)} to fail`);
  }
  assert.throws(() => validate('db.connection.probe', {
    connection: { ...r1BaseConn, hideSystemDatabases: 'true' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { ...r1BaseConn, cloudPreset: 'aws\nmysql' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: { ...r1BaseConn, cloudPreset: 'c'.repeat(129) },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: {
      ...r1BaseConn,
      transportMode: 'http_tunnel',
      httpTunnel: { url: 'https://tunnel.local/ntunnel.php', scriptType: 'python' },
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: {
      ...r1BaseConn,
      transportMode: 'http_tunnel',
      httpTunnel: { url: 'https://tunnel.local/ntunnel.php', encoding: 'utf-8\r\n' },
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.probe', {
    connection: {
      ...r1BaseConn,
      transportMode: 'http_tunnel',
      httpTunnel: { url: 'https://tunnel.local/ntunnel.php', useBase64: 'yes' },
    },
  }), code('BAD_PARAMS'));

  // Wave R1: db.data.browse recursive filterGroup depth (<= 8) and total condition/group bounds (<= 128)
  const buildNestedFilterGroup = (depth: number, includeLeaf = true): Record<string, unknown> => {
    let node: Record<string, unknown> = {
      logic: 'AND',
      conditions: includeLeaf ? [{ column: 'id', operator: 'eq', value: 1 }] : [],
    };
    for (let level = 1; level < depth; level++) {
      node = { logic: level % 2 === 0 ? 'AND' : 'OR', conditions: [node] };
    }
    return node;
  };
  assert.doesNotThrow(() => validate('db.data.browse', {
    sessionId: 'sess-1',
    table: 'orders',
    filterGroup: { logic: 'AND', conditions: [] },
  }));
  assert.doesNotThrow(() => validate('db.data.browse', {
    sessionId: 'sess-1',
    table: 'orders',
    filterGroup: undefined,
  }));
  assert.doesNotThrow(() => validate('db.data.browse', {
    sessionId: 'sess-1',
    table: 'orders',
    filterGroup: buildNestedFilterGroup(8, true),
  }));
  // Exactly 128 leaf conditions (flat and split across 2 subgroups) pass.
  assert.doesNotThrow(() => validate('db.data.browse', {
    sessionId: 'sess-1',
    table: 'orders',
    filterGroup: {
      logic: 'AND',
      conditions: Array.from({ length: 128 }, (_, idx) => ({ column: `c${idx}`, operator: 'eq', value: idx })),
    },
  }));
  assert.doesNotThrow(() => validate('db.data.browse', {
    sessionId: 'sess-1',
    table: 'orders',
    filterGroup: {
      logic: 'OR',
      conditions: [
        { logic: 'AND', conditions: Array.from({ length: 64 }, (_, idx) => ({ column: `a${idx}`, operator: 'eq', value: idx })) },
        { logic: 'AND', conditions: Array.from({ length: 64 }, (_, idx) => ({ column: `b${idx}`, operator: 'eq', value: idx })) },
      ],
    },
  }));
  // Depth 9 (DoS deep nesting), >128 total leaf conditions, and >128 nested empty groups must all be rejected.
  assert.throws(() => validate('db.data.browse', {
    sessionId: 'sess-1',
    table: 'orders',
    filterGroup: buildNestedFilterGroup(9, true),
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.data.browse', {
    sessionId: 'sess-1',
    table: 'orders',
    filterGroup: buildNestedFilterGroup(9, false),
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.data.browse', {
    sessionId: 'sess-1',
    table: 'orders',
    filterGroup: {
      logic: 'AND',
      conditions: Array.from({ length: 129 }, (_, idx) => ({ column: `c${idx}`, operator: 'eq', value: idx })),
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.data.browse', {
    sessionId: 'sess-1',
    table: 'orders',
    filterGroup: {
      logic: 'OR',
      conditions: [
        { logic: 'AND', conditions: Array.from({ length: 65 }, (_, idx) => ({ column: `a${idx}`, operator: 'eq', value: idx })) },
        { logic: 'AND', conditions: Array.from({ length: 64 }, (_, idx) => ({ column: `b${idx}`, operator: 'eq', value: idx })) },
      ],
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.data.browse', {
    sessionId: 'sess-1',
    table: 'orders',
    filterGroup: {
      logic: 'AND',
      conditions: Array.from({ length: 128 }, () => ({ logic: 'OR', conditions: [] })),
    },
  }), code('BAD_PARAMS'));
  // Malformed filterGroup shapes, invalid logic, unknown keys, mixed leaf+group keys, sparse array, prototype pollution
  const sparseConditions: unknown[] = [];
  sparseConditions[1] = { column: 'id', operator: 'eq', value: 1 };
  for (const badFilterGroup of [
    null,
    [],
    { logic: 'XOR', conditions: [] },
    { logic: 'and', conditions: [] },
    { conditions: [] },
    { logic: 'AND' },
    { logic: 'AND', conditions: 'not-an-array' },
    { logic: 'AND', conditions: [], extra: true },
    { logic: 'AND', conditions: [{ logic: 'OR', conditions: [], column: 'id', operator: 'eq' }] },
    { logic: 'AND', conditions: [{ column: 'id', operator: 'invalid_op', value: 1 }] },
    { logic: 'AND', conditions: [null] },
    { logic: 'AND', conditions: sparseConditions },
    JSON.parse('{"logic":"AND","conditions":[],"__proto__":{}}'),
  ]) {
    assert.throws(() => validate('db.data.browse', {
      sessionId: 'sess-1',
      table: 'orders',
      filterGroup: badFilterGroup,
    }), code('BAD_PARAMS'));
  }

  // Wave R1: db.data.applyChanges hexUpdates validation (even hex, <= 1 MiB hex chars per cell, forbidden on delete)
  assert.doesNotThrow(() => validate('db.data.applyChanges', {
    sessionId: 'sess-1',
    table: 'blobs',
    changes: [
      { op: 'insert', values: { name: 'empty' }, hexUpdates: { payload: '' } },
      { op: 'update', key: { id: 1 }, hexUpdates: { payload: '0123456789abcdefABCDEF' } },
      { op: 'delete', key: { id: 2 }, hexUpdates: undefined },
    ],
  }));
  assert.doesNotThrow(() => validate('db.data.applyChanges', {
    sessionId: 'sess-1',
    table: 'blobs',
    changes: [{ op: 'update', key: { id: 1 }, hexUpdates: { payload: 'ab'.repeat(512 * 1024) } }],
  }));
  assert.throws(() => validate('db.data.applyChanges', {
    sessionId: 'sess-1',
    table: 'blobs',
    changes: [{ op: 'delete', key: { id: 1 }, hexUpdates: { payload: 'deadbeef' } }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.data.applyChanges', {
    sessionId: 'sess-1',
    table: 'blobs',
    changes: [{ op: 'delete', key: { id: 1 }, hexUpdates: {} }],
  }), code('BAD_PARAMS'));
  for (const badHex of [
    'a',
    'abc',
    '0xdeadbeef',
    'de ad',
    'dead\nbeef',
    'zzzz',
    'gg',
    'ab'.repeat(512 * 1024) + 'cd',
    1234,
    null,
  ]) {
    assert.throws(() => validate('db.data.applyChanges', {
      sessionId: 'sess-1',
      table: 'blobs',
      changes: [{ op: 'update', key: { id: 1 }, hexUpdates: { payload: badHex } }],
    }), code('BAD_PARAMS'), `expected hexUpdates value ${String(badHex).slice(0, 32)} to fail`);
  }
  // Two 1 MiB hex cells together exceed total MAX_FRAME budget.
  assert.throws(() => validate('db.data.applyChanges', {
    sessionId: 'sess-1',
    table: 'blobs',
    changes: [{
      op: 'update',
      key: { id: 1 },
      hexUpdates: { a: 'ab'.repeat(512 * 1024), b: 'cd'.repeat(512 * 1024) },
    }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.data.applyChanges', {
    sessionId: 'sess-1',
    table: 'blobs',
    changes: [{ op: 'update', key: { id: 1 }, hexUpdates: { '': 'deadbeef' } }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.data.applyChanges', {
    sessionId: 'sess-1',
    table: 'blobs',
    changes: [{ op: 'update', key: { id: 1 }, hexUpdates: JSON.parse('{"__proto__":"deadbeef"}') }],
  }), code('BAD_PARAMS'));

  // Wave R1: 5 new RPCs positive & negative boundary checks
  // 1. db.query.lint
  assert.doesNotThrow(() => validate('db.query.lint', { engine: 'postgresql', sql: '' }));
  assert.doesNotThrow(() => validate('db.query.lint', { engine: 'sqlite', sql: 'SELECT 1', database: '' }));
  assert.throws(() => validate('db.query.lint', { engine: 'any', sql: 'SELECT 1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.lint', { engine: 'unknown', sql: 'SELECT 1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.lint', { engine: 'mysql' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.lint', { engine: 'mysql', sql: 'SELECT\0 1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.lint', { engine: 'mysql', sql: 'SELECT 1', connectionId: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.lint', { engine: 'mysql', sql: 'SELECT 1', extra: true }), code('BAD_PARAMS'));

  // 2. db.query.profile
  assert.doesNotThrow(() => validate('db.query.profile', { sessionId: 'sess-1', sql: 'SELECT 1' }));
  assert.doesNotThrow(() => validate('db.query.profile', { sessionId: 'sess-1', sql: 'SELECT 1', analyze: false }));
  assert.throws(() => validate('db.query.profile', { sessionId: '', sql: 'SELECT 1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.profile', { sessionId: 'sess-1', sql: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.profile', { sessionId: 'sess-1', sql: 'SELECT\0 1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.profile', { sessionId: 'sess-1', sql: 'SELECT 1', analyze: 'true' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.query.profile', { sessionId: 'sess-1', sql: 'SELECT 1', format: 'json' }), code('BAD_PARAMS'));

  // 3. db.console.exec
  assert.doesNotThrow(() => validate('db.console.exec', { sessionId: 'sess-1', input: '\\l' }));
  assert.doesNotThrow(() => validate('db.console.exec', { sessionId: 'sess-1', input: 'SELECT 1;\nSELECT 2;', confirmed: true }));
  assert.throws(() => validate('db.console.exec', { sessionId: '', input: '\\dt' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.console.exec', { sessionId: 'sess-1', input: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.console.exec', { sessionId: 'sess-1', input: 'SELECT\0 1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.console.exec', { sessionId: 'sess-1', input: '\\dt', confirmed: 1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.console.exec', { sessionId: 'sess-1', input: '\\dt', database: 'app' }), code('BAD_PARAMS'));

  // 4. db.monitor.slowQueries
  assert.doesNotThrow(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1' }));
  assert.doesNotThrow(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1', limit: 1, minDurationMs: 0 }));
  assert.doesNotThrow(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1', limit: 500, minDurationMs: 86_400_000 }));
  assert.throws(() => validate('db.monitor.slowQueries', { connectionId: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1', limit: 0 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1', limit: 501 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1', limit: 10.5 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1', minDurationMs: -1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1', minDurationMs: 12.5 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1', minDurationMs: Number.NaN }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1', minDurationMs: Number.POSITIVE_INFINITY }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.slowQueries', { connectionId: 'conn-1', extra: true }), code('BAD_PARAMS'));

  // 5. db.connection.presets
  assert.doesNotThrow(() => validate('db.connection.presets', {}));
  assert.throws(() => validate('db.connection.presets', { provider: 'AWS' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.presets', { extra: undefined }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.presets', null), code('BAD_PARAMS'));
  assert.throws(() => validate('db.connection.presets', []), code('BAD_PARAMS'));

  // Wave R2: enum extensions, DDL partitions/table options/sequence/package/synonym, maintainObject, redis mutateKey, and 9 new RPCs
  // A. New dbObjectKinds: package, synonym, tablespace
  for (const objKind of ['package', 'synonym', 'tablespace'] as const) {
    assert.doesNotThrow(() => validate('db.meta.listObjects', { connectionId: 'conn-1', kind: objKind }));
    assert.doesNotThrow(() => validate('db.meta.inspectObject', { connectionId: 'conn-1', kind: objKind, name: 'obj_demo' }));
    assert.doesNotThrow(() => validate('db.favorites.save', { connectionId: 'conn-1', objectType: objKind, objectName: 'obj_demo' }));
  }
  assert.throws(() => validate('db.meta.listObjects', { connectionId: 'conn-1', kind: 'cluster' }), code('BAD_PARAMS'));

  // B. db.meta.previewDDL / db.meta.applyDDL: Wave R2 actions, DbPartitionDef (depth <= 3, count <= 256), table options, sequence fields
  const validPartitionsDepth3 = [{
    name: 'p_2026',
    method: 'RANGE',
    expression: 'created_at',
    values: "LESS THAN ('2027-01-01')",
    tablespace: 'ts_hot',
    comment: '2026 年分区',
    rowCountEstimate: 1000,
    dataBytes: 65536,
    subpartitions: [{
      name: 'sp_q1',
      method: 'HASH',
      expression: 'tenant_id',
      subpartitions: [{ name: 'ssp_0', tablespace: 'ts_hot' }],
    }],
  }];
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_table',
      database: 'app',
      schema: 'public',
      rowFormat: 'DYNAMIC',
      tablespace: 'ts_main',
      compression: 'LZ4',
      fillfactor: 85,
      unlogged: true,
      withoutRowId: false,
      strict: true,
      partitionStrategy: 'RANGE',
      partitionExpression: 'created_at',
      subpartitionStrategy: 'HASH',
      subpartitionExpression: 'tenant_id',
      partitions: validPartitionsDepth3,
      table: {
        name: 'orders_part',
        kind: 'table',
        rowFormat: 'DYNAMIC',
        tablespace: 'ts_main',
        compression: 'LZ4',
        fillfactor: 100,
        unlogged: false,
        withoutRowId: true,
        strict: true,
        partitionStrategy: 'RANGE',
        partitionExpression: 'created_at',
        subpartitionStrategy: 'HASH',
        subpartitionExpression: 'tenant_id',
        partitions: validPartitionsDepth3,
        columns: [{ name: 'id', type: 'BIGINT', nullable: false, primaryKey: true }],
        primaryKey: ['id'],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      },
    },
  }));
  // Boundary: exact 256 partitions passes; 257 (flat or nested across tree) fails; depth 4 fails.
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_table',
      partitions: Array.from({ length: 256 }, (_, idx) => ({ name: `p_${idx}` })),
    },
  }));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_table',
      partitions: [{
        name: 'p_root',
        subpartitions: Array.from({ length: 255 }, (_, idx) => ({ name: `sp_${idx}` })),
      }],
    },
  }));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_table',
      partitions: Array.from({ length: 257 }, (_, idx) => ({ name: `p_${idx}` })),
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_table',
      partitions: [{
        name: 'p_root',
        subpartitions: Array.from({ length: 256 }, (_, idx) => ({ name: `sp_${idx}` })),
      }],
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_table',
      partitions: [{
        name: 'p1',
        subpartitions: [{
          name: 'p2',
          subpartitions: [{
            name: 'p3',
            subpartitions: [{ name: 'p4_too_deep' }],
          }],
        }],
      }],
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'create_table', partitions: [{ name: 'p1', unknownField: true }] },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'create_table', fillfactor: -1 },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'create_table', fillfactor: 101 },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'create_table', fillfactor: 50.5 },
  }), code('BAD_PARAMS'));

  // All 8 new DDL actions & specialized Wave R2 fields on previewDDL & applyDDL
  assert.doesNotThrow(() => validate('db.meta.applyDDL', {
    connectionId: 'conn-1',
    spec: { action: 'refresh_materialized_view', schema: 'public', objectName: 'mv_sales', concurrently: true, withData: true },
    confirmed: true,
  }));
  assert.doesNotThrow(() => validate('db.meta.applyDDL', {
    connectionId: 'conn-1',
    spec: { action: 'toggle_trigger', objectName: 'trg_orders', enabled: false },
    confirmed: true,
  }));
  assert.doesNotThrow(() => validate('db.meta.applyDDL', {
    connectionId: 'conn-1',
    spec: { action: 'toggle_event', objectName: 'ev_nightly', enabled: true },
    confirmed: true,
  }));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'set_sequence_value',
      schema: 'public',
      objectName: 'seq_order_no',
      sequenceValue: 5000,
      sequenceIsCalled: true,
      sequence: { name: 'seq_order_no', currentValue: 5000, isCalled: true },
    },
  }));
  assert.throws(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'set_sequence_value', sequenceValue: 12.5 },
  }), code('BAD_PARAMS'));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: {
      action: 'create_package',
      objectKind: 'package',
      objectName: 'pkg_billing',
      packageSpec: 'CREATE OR REPLACE PACKAGE pkg_billing AS PROCEDURE run; END;',
      packageBody: 'CREATE OR REPLACE PACKAGE BODY pkg_billing AS PROCEDURE run IS BEGIN NULL; END; END;',
    },
  }));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'alter_package', objectKind: 'package', objectName: 'pkg_billing', packageBody: 'BEGIN NULL; END;' },
  }));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'create_synonym', objectKind: 'synonym', objectName: 'syn_orders', synonymTarget: 'app.orders', isPublic: true },
  }));
  assert.doesNotThrow(() => validate('db.meta.previewDDL', {
    connectionId: 'conn-1',
    spec: { action: 'create_tablespace', objectKind: 'tablespace', objectName: 'ts_archive', tablespace: 'ts_archive' },
  }));

  // C. db.meta.maintainObject: 6 new actions
  for (const action of [
    'refresh_mview',
    'refresh_mview_concurrent',
    'enable_trigger',
    'disable_trigger',
    'enable_event',
    'disable_event',
  ] as const) {
    assert.doesNotThrow(() => validate('db.meta.maintainObject', {
      connectionId: 'conn-1',
      objectKind: action.startsWith('refresh') ? 'materialized_view' : action.endsWith('trigger') ? 'trigger' : 'event',
      objectName: 'obj_demo',
      action,
    }));
  }
  assert.throws(() => validate('db.meta.maintainObject', {
    connectionId: 'conn-1', objectKind: 'materialized_view', objectName: 'mv_1', action: 'rebuild_mview',
  }), code('BAD_PARAMS'));

  // D. db.redis.scanKeys new keyTypes & db.redis.mutateKey 6 new actions + new params
  for (const keyType of ['bitmap', 'hll', 'geo'] as const) {
    assert.doesNotThrow(() => validate('db.redis.scanKeys', { sessionId: 'sess-r1', keyType }));
  }
  assert.throws(() => validate('db.redis.scanKeys', { sessionId: 'sess-r1', keyType: 'bloom' }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'active:20261216', action: 'bit_set', bitOffset: 0, bitValue: 0,
  }));
  assert.doesNotThrow(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'active:20261216', action: 'bit_set', bitOffset: 4_294_967_295, bitValue: 1,
  }));
  assert.doesNotThrow(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'uv:20261216', action: 'hll_add', members: ['u1', 'u2'],
  }));
  assert.doesNotThrow(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'geo:stores', action: 'geo_add', value: 'shanghai', longitude: 121.4737, latitude: 31.2304,
  }));
  assert.doesNotThrow(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'geo:stores', action: 'geo_add', value: 'edge', longitude: -180, latitude: -90,
  }));
  assert.doesNotThrow(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'geo:stores', action: 'geo_add', value: 'edge2', longitude: 180, latitude: 90,
  }));
  assert.doesNotThrow(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'geo:stores', action: 'geo_rem', members: ['shanghai'],
  }));
  assert.doesNotThrow(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'profile:1', action: 'json_set', jsonPath: '$.name', value: '"Alice"',
  }));
  assert.doesNotThrow(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'profile:1', action: 'json_del', jsonPath: '$.legacy',
  }));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'bit_set', bitOffset: -1, bitValue: 1,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'bit_set', bitOffset: 1.5, bitValue: 1,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'bit_set', bitOffset: 4_294_967_296, bitValue: 1,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'bit_set', bitOffset: 1, bitValue: 2,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'bit_set', bitOffset: 1, bitValue: -1,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'bit_set', bitOffset: 1, bitValue: '1',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'hll_add', members: [123],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'hll_add', members: Array.from({ length: 1025 }, (_, i) => `m${i}`),
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'geo_add', longitude: -180.01, latitude: 0,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'geo_add', longitude: 180.01, latitude: 0,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'geo_add', longitude: Number.NaN, latitude: 0,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'geo_add', longitude: 0, latitude: -90.01,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'geo_add', longitude: 0, latitude: 90.01,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'geo_add', longitude: 0, latitude: Number.POSITIVE_INFINITY,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.mutateKey', {
    sessionId: 'sess-r1', key: 'k', action: 'json_set', jsonPath: '$.bad\npath', value: '1',
  }), code('BAD_PARAMS'));

  // E. Wave R2 9 new RPCs positive & negative boundary checks
  // 1. db.routine.execute
  assert.doesNotThrow(() => validate('db.routine.execute', {
    sessionId: 'sess-1', kind: 'function', name: 'fn_calc_tax', args: [],
  }));
  assert.doesNotThrow(() => validate('db.routine.execute', {
    sessionId: 'sess-1',
    kind: 'procedure',
    name: 'pkg_orders.sp_close',
    database: 'app',
    schema: 'public',
    args: [{ name: 'p_id', mode: 'INOUT', type: 'INT', value: null, isNull: true }],
    confirmed: false,
  }));
  assert.throws(() => validate('db.routine.execute', { sessionId: '', kind: 'function', name: 'fn_a' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.routine.execute', { sessionId: 'sess-1', kind: 'trigger', name: 'fn_a' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.routine.execute', { sessionId: 'sess-1', kind: 'function', name: '   ' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.routine.execute', { sessionId: 'sess-1', kind: 'function', name: 'fn\nbad' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.routine.execute', {
    sessionId: 'sess-1', kind: 'procedure', name: 'sp_a', args: [{ name: '', mode: 'IN' }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.routine.execute', {
    sessionId: 'sess-1', kind: 'procedure', name: 'sp_a', args: [{ name: 'p1', mode: 'RETURN' }],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.routine.execute', {
    sessionId: 'sess-1', kind: 'procedure', name: 'sp_a', extra: true,
  }), code('BAD_PARAMS'));

  // 2. db.mongo.createCollection
  assert.doesNotThrow(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'standard_col',
  }));
  assert.doesNotThrow(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'capped_logs', kind: 'capped', cappedSizeBytes: 1048576, cappedMaxDocs: 10000,
  }));
  assert.doesNotThrow(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'v_active', kind: 'view', viewOn: 'events', pipelineJson: '[{"$match":{"ok":true}}]',
  }));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: '   ',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'c1', kind: 'sharded',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'c1', kind: 'capped',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'c1', kind: 'capped', cappedSizeBytes: 0,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'c1', kind: 'capped', cappedSizeBytes: 1024, cappedMaxDocs: 0,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'ts1', kind: 'timeseries',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'ts1', kind: 'timeseries', timeField: '   ',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'ts1', kind: 'timeseries', timeField: 'ts', granularity: 'days',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'v1', kind: 'view',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'v1', kind: 'view', viewOn: '   ',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'c1', validationLevel: 'always',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.createCollection', {
    sessionId: 'sess-m1', database: 'analytics', name: 'c1', extra: true,
  }), code('BAD_PARAMS'));

  // 3. db.mongo.diff
  const baseMongoDiff = {
    sourceConnectionId: 'conn-m1',
    sourceDatabase: 'analytics',
    sourceCollection: 'events',
    targetConnectionId: 'conn-m2',
    targetDatabase: 'analytics_prod',
    targetCollection: 'events',
  };
  assert.doesNotThrow(() => validate('db.mongo.diff', { ...baseMongoDiff, maxDocs: 1 }));
  assert.doesNotThrow(() => validate('db.mongo.diff', { ...baseMongoDiff, maxDocs: 1000 }));
  assert.throws(() => validate('db.mongo.diff', { ...baseMongoDiff, maxDocs: 0 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.diff', { ...baseMongoDiff, maxDocs: 1001 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.diff', { ...baseMongoDiff, maxDocs: 10.5 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.diff', { ...baseMongoDiff, sourceConnectionId: '   ' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.diff', { ...baseMongoDiff, targetCollection: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.diff', { ...baseMongoDiff, extra: true }), code('BAD_PARAMS'));

  // 4. db.mongo.transfer
  assert.doesNotThrow(() => validate('db.mongo.transfer', { ...baseMongoDiff, mode: 'insert' }));
  assert.doesNotThrow(() => validate('db.mongo.transfer', { ...baseMongoDiff, mode: 'upsert', dropTarget: true, confirmed: true }));
  assert.throws(() => validate('db.mongo.transfer', { ...baseMongoDiff, mode: 'replace' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.transfer', { ...baseMongoDiff, targetConnectionId: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.transfer', { ...baseMongoDiff, sourceDatabase: 'bad\ndb' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.transfer', { ...baseMongoDiff, extra: true }), code('BAD_PARAMS'));

  // 5. db.mongo.backup
  assert.doesNotThrow(() => validate('db.mongo.backup', {
    sessionId: 'sess-m1', database: 'analytics', outputToken: validToken, collections: [],
  }));
  assert.throws(() => validate('db.mongo.backup', {
    sessionId: 'sess-m1', database: 'analytics', outputToken: '/tmp/mongo-backup.ejson',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.backup', {
    sessionId: 'sess-m1', database: 'analytics', outputToken: 'C:\\backup\\mongo.ejson',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.backup', {
    sessionId: 'sess-m1', database: 'analytics', outputToken: validToken, outputPath: '/tmp/leak.ejson',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.backup', {
    sessionId: 'sess-m1', database: 'analytics', outputToken: validToken, collections: [''],
  }), code('BAD_PARAMS'));

  // 6. db.mongo.restore
  assert.doesNotThrow(() => validate('db.mongo.restore', {
    sessionId: 'sess-m1', database: 'analytics', fileToken: validToken,
  }));
  assert.throws(() => validate('db.mongo.restore', {
    sessionId: 'sess-m1', database: 'analytics', fileToken: '/tmp/mongo-backup.ejson',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.restore', {
    sessionId: 'sess-m1', database: 'analytics', fileToken: 'short-token',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.restore', {
    sessionId: 'sess-m1', database: 'analytics', fileToken: validToken, filePath: '/tmp/leak.ejson',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.mongo.restore', {
    sessionId: 'sess-m1', database: '   ', fileToken: validToken,
  }), code('BAD_PARAMS'));

  // 7. db.redis.memoryAnalyze
  assert.doesNotThrow(() => validate('db.redis.memoryAnalyze', { sessionId: 'sess-r1' }));
  assert.doesNotThrow(() => validate('db.redis.memoryAnalyze', { sessionId: 'sess-r1', maxKeys: 1, topN: 1 }));
  assert.doesNotThrow(() => validate('db.redis.memoryAnalyze', { sessionId: 'sess-r1', maxKeys: 5000, topN: 200 }));
  assert.throws(() => validate('db.redis.memoryAnalyze', { sessionId: '', maxKeys: 100 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.memoryAnalyze', { sessionId: 'sess-r1', maxKeys: 0 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.memoryAnalyze', { sessionId: 'sess-r1', maxKeys: 5001 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.memoryAnalyze', { sessionId: 'sess-r1', topN: 0 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.memoryAnalyze', { sessionId: 'sess-r1', topN: 201 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.memoryAnalyze', { sessionId: 'sess-r1', db: -1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.memoryAnalyze', { sessionId: 'sess-r1', extra: true }), code('BAD_PARAMS'));

  // 8. db.redis.snapshot
  assert.doesNotThrow(() => validate('db.redis.snapshot', { sessionId: 'sess-r1', action: 'bgsave' }));
  assert.doesNotThrow(() => validate('db.redis.snapshot', { sessionId: 'sess-r1', action: 'bgrewriteaof', confirmed: true }));
  assert.doesNotThrow(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'export_resp', outputToken: validToken, fileToken: undefined,
  }));
  assert.doesNotThrow(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'import_resp', fileToken: validToken, outputToken: undefined, replaceExisting: true,
  }));
  assert.throws(() => validate('db.redis.snapshot', { sessionId: 'sess-r1', action: 'export_resp' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'export_resp', outputToken: '/tmp/dump.resp',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'export_resp', outputToken: validToken, fileToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.snapshot', { sessionId: 'sess-r1', action: 'import_resp' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'import_resp', fileToken: '/tmp/dump.resp',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'import_resp', fileToken: validToken, outputToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'bgsave', outputToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'bgsave', fileToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'bgrewriteaof', outputToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'bgrewriteaof', fileToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.snapshot', {
    sessionId: 'sess-r1', action: 'save',
  }), code('BAD_PARAMS'));

  // 9. db.redis.keySync
  assert.doesNotThrow(() => validate('db.redis.keySync', {
    sourceConnectionId: 'conn-r1', targetConnectionId: 'conn-r2', action: 'diff', maxKeys: 1,
  }));
  assert.doesNotThrow(() => validate('db.redis.keySync', {
    sourceConnectionId: 'conn-r1',
    targetConnectionId: 'conn-r2',
    action: 'transfer',
    maxKeys: 5000,
    keys: Array.from({ length: 1000 }, (_, i) => `k:${i}`),
    replaceExisting: true,
    preserveTtl: true,
    confirmed: true,
  }));
  assert.throws(() => validate('db.redis.keySync', {
    sourceConnectionId: 'conn-r1', targetConnectionId: 'conn-r2', action: 'mirror',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.keySync', {
    sourceConnectionId: '   ', targetConnectionId: 'conn-r2', action: 'diff',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.keySync', {
    sourceConnectionId: 'conn-r1', targetConnectionId: '', action: 'diff',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.keySync', {
    sourceConnectionId: 'conn-r1', targetConnectionId: 'conn-r2', action: 'diff', maxKeys: 0,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.keySync', {
    sourceConnectionId: 'conn-r1', targetConnectionId: 'conn-r2', action: 'diff', maxKeys: 5001,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.keySync', {
    sourceConnectionId: 'conn-r1',
    targetConnectionId: 'conn-r2',
    action: 'transfer',
    keys: Array.from({ length: 1001 }, (_, i) => `k:${i}`),
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.keySync', {
    sourceConnectionId: 'conn-r1', targetConnectionId: 'conn-r2', action: 'transfer', keys: [''],
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.keySync', {
    sourceConnectionId: 'conn-r1', targetConnectionId: 'conn-r2', action: 'diff', sourceDb: 1025,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.redis.keySync', {
    sourceConnectionId: 'conn-r1', targetConnectionId: 'conn-r2', action: 'diff', extra: true,
  }), code('BAD_PARAMS'));
});

test('fault mappings cover HOST_IN_USE_BY_DB, STATE_MIGRATION_FAILED, and all 49 DB_* error codes safely', () => {
  assert.equal(dbErrorCodes.length, 49);
  for (const phaseCode of [
    'DB_REMOTE_FILE_CONFLICT',
    'DB_IMPORT_FAILED',
    'DB_EXPORT_FAILED',
    'DB_MONGO_INVALID_QUERY',
    'DB_PROFILE_CONFLICT',
    'DB_DIFF_CANCELLED',
    'DB_SEARCH_CANCELLED',
    'DB_MONITOR_UNSUPPORTED',
    'DB_ADMIN_UNSUPPORTED',
    'DB_MODEL_CONFLICT',
    'DB_BI_QUERY_FORBIDDEN',
    'DB_CRON_INVALID',
    'DB_AUTOMATION_FAILED',
    'DB_WORKSPACE_INVALID_FORMAT',
    'DB_WORKSPACE_BAD_PASSPHRASE',
    'DB_SYNC_REMOTE_FAILED',
    'DB_ES_REQUEST_FAILED',
    'DB_BACKUP_INVALID',
    'DB_BACKUP_ENCRYPTED',
    'DB_BACKUP_ENGINE_MISMATCH',
    'DB_BACKUP_CORRUPTED',
    'DB_BACKUP_LEGACY_PSC',
  ] as const) {
    assert.ok(dbErrorCodes.includes(phaseCode), `expected protocol dbErrorCodes to include ${phaseCode}`);
  }

  for (const faultCode of [
    ...dbErrorCodes,
    'STATE_MIGRATION_FAILED',
    'DB_CONFIRMATION_REQUIRED',
    'DB_UNSAFE_PATH',
    'TASK_ACTIVE',
    'PROXY_AUTH_FAILED',
    'PROXY_UNSUPPORTED',
    'PROXY_CONNECTION',
  ]) {
    const mapped = coreFault({ code: faultCode, message: 'raw upstream /secret/path password=topsecret', retryable: false }).fault;
    assert.equal(mapped.code, faultCode);
    assert.ok(!mapped.message.includes('topsecret'), `secret leaked for ${faultCode}`);
    assert.ok(!mapped.message.includes('/secret/path'), `path leaked for ${faultCode}`);
    assert.notEqual(mapped.message, '操作未完成，请检查输入、连接和访问权限。', `generic fallback used for ${faultCode}`);
    assert.notEqual(mapped.message, '数据库操作未完成，请检查连接配置、语法、权限或任务日志。', `prefix fallback used for ${faultCode}`);
    assert.notEqual(mapped.message, '代理连接未完成，请检查设置中的代理地址、协议与凭据。', `proxy prefix fallback used for ${faultCode}`);
  }

  // HOST_IN_USE_BY_DB preserves safe structured referencing connection info and redacts any embedded secrets.
  const hostInUse = coreFault({
    code: 'HOST_IN_USE_BY_DB',
    message: '该主机正被 2 个数据库连接作为 SSH 隧道引用（生产 MySQL (conn-1)、测试库 password=leak (conn-2)），请先解除绑定或删除相关连接后再删除主机',
    retryable: false,
  }).fault;
  assert.ok(hostInUse.message.includes('2 个数据库连接'));
  assert.ok(hostInUse.message.includes('生产 MySQL (conn-1)'));
  assert.ok(hostInUse.message.includes('[已脱敏]'));
  assert.ok(!hostInUse.message.includes('leak'));

  const hostInUseCountOnly = coreFault({
    code: 'HOST_IN_USE_BY_DB',
    message: '该主机仍被 1 个数据库连接作为 SSH 隧道引用，请先解绑',
    retryable: false,
  }).fault;
  assert.ok(hostInUseCountOnly.message.includes('1 个数据库连接'));

  // Unknown DB_*, STATE_*, and PROXY_* fall back to category-specific Chinese messages.
  assert.equal(
    coreFault({ code: 'DB_FUTURE_CODE', message: 'raw secret', retryable: true }).fault.message,
    '数据库操作未完成，请检查连接配置、语法、权限或任务日志。',
  );
  assert.equal(
    coreFault({ code: 'STATE_CORRUPT_CUSTOM', message: 'raw secret', retryable: false }).fault.message,
    '本地状态数据操作未完成，请检查本机数据目录权限与磁盘空间。',
  );
  assert.equal(
    coreFault({ code: 'PROXY_FUTURE_CODE', message: 'raw secret', retryable: true }).fault.message,
    '代理连接未完成，请检查设置中的代理地址、协议与凭据。',
  );
});

test('unified Chinese native menu covers all 29 menuActionIds on macOS and Windows/Linux', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const fired: MenuActionId[] = [];
    let quitCount = 0;
    const template = buildMenuTemplate(platform, action => fired.push(action), () => { quitCount += 1; });
    const labels = template.map(item => item.label);
    if (platform === 'darwin') {
      assert.deepEqual(labels, ['RelayDock', '文件', '编辑', '视图', '工具', '帮助']);
    } else {
      assert.deepEqual(labels, ['文件', '编辑', '视图', '工具', '帮助']);
      const editMenu = template.find(item => item.label === '编辑');
      const editItems = Array.isArray(editMenu?.submenu) ? editMenu.submenu : [];
      for (const item of editItems) {
        if ('role' in item && item.role) {
          assert.equal(item.registerAccelerator, false, `Windows/Linux edit role ${item.role} must not hijack terminal shortcuts`);
        }
      }
    }
    for (const top of template) {
      const items = Array.isArray(top.submenu) ? top.submenu : [];
      for (const item of items) {
        if (typeof item.click === 'function') {
          item.click({} as never, undefined, {} as never);
        }
      }
    }
    assert.deepEqual(new Set(fired), new Set(menuActionIds));
    assert.equal(fired.length, menuActionIds.length);
    assert.equal(quitCount, platform === 'darwin' ? 0 : 1);
  }
});

test('quitWarning adds only 2 DB RPC calls, warns on active DB jobs/txs, and tolerates METHOD_NOT_FOUND/UNKNOWN_METHOD', async () => {
  function makeClient(overrides: Partial<Record<keyof CoreMethods, (params: unknown) => unknown>> = {}) {
    const calls: { method: string; params: unknown }[] = [];
    const client: CoreLifecycleClient = {
      status: { ready: true },
      hasPendingRequests: false,
      async call(method, params) {
        calls.push({ method, params });
        const handler = overrides[method];
        if (handler) return handler(params) as never;
        return [] as never;
      },
    };
    return { client, calls };
  }

  // 1. Clean idle state: verify exact 2 DB RPC calls
  {
    const { client, calls } = makeClient();
    assert.equal(await computeQuitWarning(client, true), undefined);
    const dbCalls = calls
      .filter(c => c.method.startsWith('db.'))
      .sort((a, b) => a.method.localeCompare(b.method));
    assert.deepEqual(dbCalls, [
      { method: 'db.job.list', params: { activeOnly: true } },
      { method: 'db.session.list', params: {} },
    ]);
  }

  // 2. METHOD_NOT_FOUND / UNKNOWN_METHOD fallback stays silent
  for (const unsupportedCode of ['METHOD_NOT_FOUND', 'UNKNOWN_METHOD']) {
    const { client } = makeClient({
      'db.job.list': () => { throw new BridgeError(unsupportedCode, 'unsupported'); },
      'db.session.list': () => { throw new BridgeError(unsupportedCode, 'unsupported'); },
    });
    assert.equal(await computeQuitWarning(client, true), undefined);
  }

  // 3. Active DB job warns
  {
    const { client } = makeClient({
      'db.job.list': () => [{ id: 'j1', kind: 'dump_sql', state: 'running' }],
    });
    const warning = await computeQuitWarning(client, true);
    assert.ok(warning && warning.includes('数据库后台'));
  }

  // 4. Uncommitted DB transaction warns (while non-tx sessions do not)
  {
    const { client } = makeClient({
      'db.session.list': () => [
        { sessionId: 's1', inTransaction: false },
        { sessionId: 's2', inTransaction: true },
      ],
    });
    const warning = await computeQuitWarning(client, true);
    assert.ok(warning && warning.includes('1 个未提交的数据库事务'));
  }

  // 5. Combined DB job + terminal + DB transaction warns clearly
  {
    const { client } = makeClient({
      'terminal.list': () => [{ sessionId: 't1' }],
      'db.job.list': () => [{ id: 'j1', kind: 'import', state: 'running' }],
      'db.session.list': () => [{ sessionId: 's1', inTransaction: true }],
    });
    const warning = await computeQuitWarning(client, true);
    assert.ok(warning && warning.includes('1 项活动任务') && warning.includes('1 个已连接的终端会话') && warning.includes('1 个未提交的数据库事务'));
  }

  // 6. Real error on DB query does not get swallowed silently
  {
    const { client } = makeClient({
      'db.job.list': () => { throw new BridgeError('CORE_TIMEOUT', 'timeout'); },
    });
    assert.equal(await computeQuitWarning(client, true), '无法确认是否仍有任务。');
  }
});

test('closeOrphanDbSessions rolls back and closes tracked and listed sessions without failing on unsupported core', async () => {
  const closed: { sessionId: string; forceRollback?: boolean }[] = [];
  const client: CoreLifecycleClient = {
    status: { ready: true },
    hasPendingRequests: false,
    async call(method, params) {
      if (method === 'db.session.list') {
        return [{ sessionId: 's-listed' }, { sessionId: 's-both' }] as never;
      }
      if (method === 'db.session.close') {
        closed.push(params as { sessionId: string; forceRollback?: boolean });
        return { ok: true, rolledBack: true } as never;
      }
      return [] as never;
    },
  };
  await closeOrphanDbSessions(client, ['s-tracked', 's-both'], () => false);
  assert.deepEqual(
    closed.map(item => [item.sessionId, item.forceRollback]).sort(),
    [
      ['s-both', true],
      ['s-listed', true],
      ['s-tracked', true],
    ],
  );

  // Gracefully tolerates UNKNOWN_METHOD when Go core does not implement db.session.* yet.
  const unsupportedClient: CoreLifecycleClient = {
    status: { ready: true },
    hasPendingRequests: false,
    async call() {
      throw new BridgeError('UNKNOWN_METHOD', 'unsupported');
    },
  };
  await assert.doesNotReject(() => closeOrphanDbSessions(unsupportedClient, ['s-1'], () => false));
});

test('FileGrants.export accepts dbSqlSave verbatim without log redaction while keeping export redaction and rejecting other purposes', () => fixture(async root => {
  const scope = {};
  const grants = new FileGrants(() => 0);

  const sqlNewPath = join(root, 'query.sql');
  const sqlContent = "SELECT * FROM users WHERE password = 'keep_sql_literal' AND api_key = 'demo_123';\n";
  const sqlGrant = await grants.issue(scope, 'dbSqlSave', sqlNewPath);
  await grants.export(scope, sqlGrant.token, sqlContent, () => true);
  assert.equal(await readFile(sqlNewPath, 'utf8'), sqlContent);
  // Single-use token consumption: reusing the consumed dbSqlSave token fails.
  await assert.rejects(grants.export(scope, sqlGrant.token, sqlContent, () => true), code('DIALOG_TOKEN_INVALID'));

  // Overwriting an existing .sql file works atomically and rejects TOCTOU changes.
  const updatedSql = "UPDATE users SET token = 'raw_sql_value' WHERE id = 1;\n";
  const overwriteGrant = await grants.issue(scope, 'dbSqlSave', sqlNewPath);
  await grants.export(scope, overwriteGrant.token, updatedSql, () => true);
  assert.equal(await readFile(sqlNewPath, 'utf8'), updatedSql);

  const staleGrant = await grants.issue(scope, 'dbSqlSave', sqlNewPath);
  await writeFile(sqlNewPath, '-- modified externally\n');
  await assert.rejects(grants.export(scope, staleGrant.token, updatedSql, () => true), code('LOCAL_PATH_CHANGED'));
  assert.equal(await readFile(sqlNewPath, 'utf8'), '-- modified externally\n');

  // Standard 'export' purpose continues to redact credentials.
  const logPath = join(root, 'audit.log');
  const logGrant = await grants.issue(scope, 'export', logPath);
  await grants.export(scope, logGrant.token, 'password="secret-value"\nok', () => true);
  assert.equal(await readFile(logPath, 'utf8'), 'password=[已脱敏]\nok');

  // Unrelated write/read purposes remain strictly rejected by FileGrants.export().
  const otherSqlite = await grants.issue(scope, 'dbSqliteCreate', join(root, 'new.sqlite'));
  const otherBlob = await grants.issue(scope, 'dbBlobExport', join(root, 'out.bin'));
  const otherSqlRead = await grants.issue(scope, 'dbSqlOpen', sqlNewPath);
  await assert.rejects(grants.export(scope, otherSqlite.token, 'SELECT 1;', () => true), code('DIALOG_TOKEN_INVALID'));
  await assert.rejects(grants.export(scope, otherBlob.token, 'SELECT 1;', () => true), code('DIALOG_TOKEN_INVALID'));
  await assert.rejects(grants.export(scope, otherSqlRead.token, 'SELECT 1;', () => true), code('DIALOG_TOKEN_INVALID'));
}));

test('DbWindowActivityTracker and cleanupOrphanDbActivities clean up monitor subscriptions, diff plans, and searches on reload', async () => {
  const tracker = new DbWindowActivityTracker();

  // Track active monitor subscriptions, diff plans, and searches.
  tracker.trackMonitorSubscription('mon-1', 'mon-sess-1');
  tracker.trackMonitorSubscription('mon-2', 'mon-sess-2');
  tracker.trackMonitorSubscription('mon-3', 'mon-sess-3');
  tracker.trackMonitorSubscription('mon-4', 'mon-sess-4');
  tracker.trackDiffPlan('plan-active');
  tracker.trackDiffPlan('plan-done');
  tracker.trackDiffPlan('plan-cancelled');
  tracker.trackSearch('search-active');
  tracker.trackSearch('search-done');
  tracker.trackSearch('search-cancelled');

  // Out-of-order fast completion: done event arrives before track* call.
  tracker.onCoreEvent({ topic: 'db.diff.done', data: { planId: 'plan-fast-done', status: 'succeeded' } });
  tracker.trackDiffPlan('plan-fast-done');
  tracker.onCoreEvent({ topic: 'db.search.done', data: { searchId: 'search-fast-done', status: 'succeeded' } });
  tracker.trackSearch('search-fast-done');

  // Normal removals via unsubscribe, cancel, and done/session-closed events.
  tracker.untrackMonitorSubscription({ subscriptionId: 'mon-2' });
  tracker.untrackMonitorSubscription({ sessionId: 'mon-sess-3' });
  tracker.onCoreEvent({ topic: 'db.session.state', sessionId: 'mon-sess-4', data: { sessionId: 'mon-sess-4', state: 'closed' } });
  tracker.onCoreEvent({ topic: 'db.diff.done', data: { planId: 'plan-done', status: 'succeeded' } });
  tracker.untrackDiffPlan('plan-cancelled');
  tracker.onCoreEvent({ topic: 'db.search.done', data: { searchId: 'search-done', status: 'succeeded' } });
  tracker.untrackSearch('search-cancelled');

  // Simulate window reload / navigation drain: only still-active items remain.
  const drained = tracker.drain();
  assert.equal(hasOrphanDbActivities(drained), true);
  assert.deepEqual(drained, {
    monitorSubscriptionIds: ['mon-1'],
    diffPlanIds: ['plan-active'],
    searchIds: ['search-active'],
  });
  // Second drain (e.g., render-process-gone followed by closed) yields empty set.
  const drainedAgain = tracker.drain();
  assert.equal(hasOrphanDbActivities(drainedAgain), false);
  assert.deepEqual(drainedAgain, { monitorSubscriptionIds: [], diffPlanIds: [], searchIds: [] });

  const calls: { method: string; params: unknown }[] = [];
  const client: CoreLifecycleClient = {
    status: { ready: true },
    hasPendingRequests: false,
    async call(method, params) {
      calls.push({ method, params });
      return { ok: true } as never;
    },
  };
  await cleanupOrphanDbActivities(client, drained, () => false);
  assert.deepEqual(calls, [
    { method: 'db.monitor.unsubscribe', params: { subscriptionId: 'mon-1' } },
    { method: 'db.diff.cancel', params: { planId: 'plan-active' } },
    { method: 'db.search.cancel', params: { searchId: 'search-active' } },
  ]);

  // Empty unsubscribe params clears all tracked monitor subscriptions.
  tracker.trackMonitorSubscription('mon-all-1', 's1');
  tracker.trackMonitorSubscription('mon-all-2', 's2');
  tracker.untrackMonitorSubscription({});
  assert.equal(hasOrphanDbActivities(tracker.drain()), false);

  // Respects shouldStop() and core.status.ready === false without dispatching RPCs.
  const skippedCalls: string[] = [];
  const readyClient: CoreLifecycleClient = {
    status: { ready: true },
    hasPendingRequests: false,
    async call(method) {
      skippedCalls.push(method);
      return {} as never;
    },
  };
  await cleanupOrphanDbActivities(readyClient, drained, () => true);
  assert.equal(skippedCalls.length, 0);

  const notReadyClient: CoreLifecycleClient = {
    status: { ready: false },
    hasPendingRequests: false,
    async call(method) {
      skippedCalls.push(method);
      return {} as never;
    },
  };
  await cleanupOrphanDbActivities(notReadyClient, drained, () => false);
  assert.equal(skippedCalls.length, 0);

  // Gracefully tolerates core errors / UNKNOWN_METHOD without throwing.
  const failingClient: CoreLifecycleClient = {
    status: { ready: true },
    hasPendingRequests: false,
    async call() {
      throw new BridgeError('UNKNOWN_METHOD', 'unsupported');
    },
  };
  await assert.doesNotReject(() => cleanupOrphanDbActivities(failingClient, drained, () => false));
});

test('FileGrants.exportBinary enforces dbDiagramExport single-use, PNG magic/16MiB, SVG XSS/external-link checks, and verbatim binary writes', () => fixture(async root => {
  const scope = {};
  const grants = new FileGrants(() => 0);

  // Build synthetic PNG payload containing literal "password=keep" bytes to prove redactExport never corrupts binaries.
  const pngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('IHDR-synthetic-payload password="keep_binary_verbatim" token=1234', 'utf8'),
  ]);
  const pngB64 = pngBytes.toString('base64');
  const pngDataUri = `data:image/png;base64,${pngB64}`;

  // 1. PNG export via raw base64 and data URI prefix, writing exact bytes and returning bytesWritten.
  const pngPath = join(root, 'er-diagram.png');
  const gPng = await grants.issue(scope, 'dbDiagramExport', pngPath);
  const writtenPng = await grants.exportBinary(gPng.token, scope, 'png', pngDataUri);
  assert.deepEqual(writtenPng, { bytesWritten: pngBytes.length });
  assert.deepEqual(await readFile(pngPath), pngBytes);
  // Single-use: reusing consumed token fails.
  await assert.rejects(grants.exportBinary(gPng.token, scope, 'png', pngB64), code('DIALOG_TOKEN_INVALID'));

  // 2. Overwriting existing PNG atomically and rejecting TOCTOU changes.
  const pngBytes2 = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('updated-png-body', 'utf8'),
  ]);
  const gPngOverwrite = await grants.issue(scope, 'dbDiagramExport', pngPath);
  assert.deepEqual(await grants.exportBinary(gPngOverwrite.token, scope, 'png', pngBytes2.toString('base64')), {
    bytesWritten: pngBytes2.length,
  });
  assert.deepEqual(await readFile(pngPath), pngBytes2);

  const gPngStale = await grants.issue(scope, 'dbDiagramExport', pngPath);
  await writeFile(pngPath, Buffer.from('external-modification'));
  await assert.rejects(grants.exportBinary(gPngStale.token, scope, 'png', pngB64), code('LOCAL_PATH_CHANGED'));
  assert.equal((await readFile(pngPath)).toString('utf8'), 'external-modification');

  // 3. Reject non-dbDiagramExport purposes (export, dbSqlSave, dbDataExport, dbModelExport).
  const gExport = await grants.issue(scope, 'export', join(root, 'wrong-export.png'));
  const gSqlSave = await grants.issue(scope, 'dbSqlSave', join(root, 'wrong-sql.png'));
  const gDataExport = await grants.issue(scope, 'dbDataExport', join(root, 'wrong-data.png'));
  await assert.rejects(grants.exportBinary(gExport.token, scope, 'png', pngB64), code('DIALOG_TOKEN_INVALID'));
  await assert.rejects(grants.exportBinary(gSqlSave.token, scope, 'png', pngB64), code('DIALOG_TOKEN_INVALID'));
  await assert.rejects(grants.exportBinary(gDataExport.token, scope, 'png', pngB64), code('DIALOG_TOKEN_INVALID'));

  // 4. Invalid PNG magic / malformed base64 / > 16 MiB rejected WITHOUT consuming a valid grant.
  const pngCheckPath = join(root, 'still-valid.png');
  const gCheck = await grants.issue(scope, 'dbDiagramExport', pngCheckPath);
  await assert.rejects(
    grants.exportBinary(gCheck.token, scope, 'png', Buffer.from('\xff\xd8\xff\xe0JPEG').toString('base64')),
    code('BAD_PARAMS'),
  );
  await assert.rejects(grants.exportBinary(gCheck.token, scope, 'png', 'not-valid-base64!!!'), code('BAD_PARAMS'));
  await assert.rejects(grants.exportBinary(gCheck.token, scope, 'png', `data:image/jpeg;base64,${pngB64}`), code('BAD_PARAMS'));
  assert.throws(
    () => decodeAndValidatePng(Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(MAX_PNG_BYTES - 7),
    ]).toString('base64')),
    code('BAD_PARAMS'),
  );
  // Grant must still be intact after bad-payload rejections.
  assert.deepEqual(await grants.exportBinary(gCheck.token, scope, 'png', pngB64), { bytesWritten: pngBytes.length });

  // 5. SVG export: permits standard W3C xmlns + benign text (including 'online=true' and 'password=keep') verbatim.
  const svgPath = join(root, 'er-diagram.svg');
  const validSvg = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 400 200">',
    '  <defs><linearGradient id="hdr"><stop offset="0%" stop-color="#1e293b"/></linearGradient></defs>',
    '  <style>.tbl { fill: url(#hdr); }</style>',
    '  <rect class="tbl" x="10" y="10" width="180" height="80"/>',
    '  <text x="20" y="40">orders (online=true, password=keep)</text>',
    '</svg>',
  ].join('\n');
  const gSvg = await grants.issue(scope, 'dbDiagramExport', svgPath);
  const writtenSvg = await grants.exportBinary(gSvg.token, scope, 'svg', validSvg);
  assert.deepEqual(writtenSvg, { bytesWritten: Buffer.byteLength(validSvg, 'utf8') });
  assert.equal(await readFile(svgPath, 'utf8'), validSvg);
  await assert.rejects(grants.exportBinary(gSvg.token, scope, 'svg', validSvg), code('DIALOG_TOKEN_INVALID'));

  // 6. SVG security rejections: missing <svg>, <script>, javascript:, entity-obfuscated javascript:, on*=, external http(s)://, non-W3C xmlns, CSS @import/url(), > 8 MiB.
  const badSvgs = [
    '<div>not an svg</div>',
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><SCRIPT>alert(1)</SCRIPT></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
    '<svg/onclick=alert(1)></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><rect x="1"onmouseover="evil()"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><text>x</text></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="&#106;avascript:alert(1)"><text>x</text></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.invalid/track.png"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image xlink:href="http://evil.invalid/track.png"/></svg>',
    '<svg xmlns="https://evil.invalid/ns"><rect width="10" height="10"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><a href="http://www.w3.org/evil"><text>x</text></a></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://evil.invalid/a.css");</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:url(http://evil.invalid/a.png)}</style></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><text>leak https://evil.invalid/x</text></svg>',
    `<svg xmlns="http://www.w3.org/2000/svg">${'a'.repeat(MAX_SVG_BYTES)}</svg>`,
  ];
  for (const bad of badSvgs) {
    assert.throws(() => validateAndEncodeSvg(bad), code('BAD_PARAMS'), `expected SVG to be rejected: ${bad.slice(0, 80)}`);
  }
}));

test('dialog.printPdf sanitizes HTML, injects strict CSP, locks down requests, and reserves/commits dbDiagramExport atomically', () => fixture(async root => {
  const pngStub = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]).toString('base64');

  // 1. Safe offline HTML (including inline SVG, data:image/png, and benign table text with '<', 'only=1', and URL prose) passes and gets CSP + escaped title.
  const safeFragment = [
    '<style>body { font-family: sans-serif; } .card { border: 1px solid #cbd5e1; }</style>',
    '<div class="card">',
    '  <h1>订单报表</h1>',
    `  <img src="data:image/png;base64,${pngStub}" alt="chart"/>`,
    '  <svg xmlns="http://www.w3.org/2000/svg" width="80" height="20"><rect width="80" height="20"/></svg>',
    '  <table><tr><td>only=1 &amp; a < b</td><td>参考地址 https://docs.invalid/guide</td></tr></table>',
    '</div>',
  ].join('\n');
  assert.equal(sanitizePrintHtml(safeFragment), safeFragment);
  const wrappedDoc = buildPrintHtmlDocument(safeFragment, '报表 <2026> & "测试"');
  assert.ok(wrappedDoc.includes(PRINT_PDF_CSP));
  assert.ok(wrappedDoc.includes('<title>报表 &lt;2026&gt; &amp; &quot;测试&quot;</title>'));

  const fullDoc = '<!DOCTYPE html><html><head><style>h1{color:#111}</style></head><body><h1>Hi</h1></body></html>';
  const injectedDoc = buildPrintHtmlDocument(fullDoc, 'BI 报表');
  assert.ok(injectedDoc.includes(PRINT_PDF_CSP));
  assert.ok(injectedDoc.includes('<title>BI 报表</title>'));

  // 2. Reject unsafe HTML constructs and > 8 MiB HTML.
  const badHtmlCases = [
    '<script>alert(1)</script>',
    '<div>ok</div><SCRIPT src="a.js"></SCRIPT>',
    '<iframe src="about:blank"></iframe>',
    '<object data="data:text/html,hi"></object>',
    '<embed src="x.swf">',
    '<img src="x" onerror="alert(1)">',
    '<div onmouseover = "evil()">hover</div>',
    '<a href="javascript:alert(1)">click</a>',
    '<a href="&#x6a;avascript:alert(1)">click</a>',
    '<img src="https://evil.invalid/pixel.png">',
    '<img src="http://evil.invalid/pixel.png">',
    '<img src="//evil.invalid/pixel.png">',
    '<img srcset="https://evil.invalid/a.png 2x">',
    '<a href="https://evil.invalid/phish">link</a>',
    '<link rel="stylesheet" href="https://cdn.invalid/app.css">',
    '<style>@import url("https://cdn.invalid/app.css");</style>',
    '<style>body { background-image: url("https://evil.invalid/bg.png"); }</style>',
    '<div style="background:url(http://evil.invalid/bg.png)">x</div>',
    '<meta http-equiv="refresh" content="0;url=https://evil.invalid/">',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.invalid/a.png"/></svg>',
    '<svg xmlns="https://evil.invalid/ns"></svg>',
    `<div>${'x'.repeat(MAX_PDF_HTML_BYTES)}</div>`,
  ];
  for (const badHtml of badHtmlCases) {
    assert.throws(() => sanitizePrintHtml(badHtml), code('BAD_PARAMS'), `expected HTML to be rejected: ${badHtml.slice(0, 80)}`);
  }

  // 3. Request allowlist for offscreen print session blocks all external URLs and unexpected file/resource types.
  const allowedHtml = join(root, 'document.html');
  const otherLocal = join(root, 'other.html');
  await Promise.all([writeFile(allowedHtml, '<html></html>'), writeFile(otherLocal, '<html></html>')]);
  const allowedSet = new Set([allowedHtml]);
  assert.equal(isPrintRequestAllowed(allowedSet, pathToFileURL(allowedHtml).href, 'mainFrame'), true);
  assert.equal(isPrintRequestAllowed(allowedSet, `data:image/png;base64,${pngStub}`, 'image'), true);
  assert.equal(isPrintRequestAllowed(allowedSet, pathToFileURL(allowedHtml).href, 'subFrame'), false);
  assert.equal(isPrintRequestAllowed(allowedSet, pathToFileURL(otherLocal).href, 'mainFrame'), false);
  assert.equal(isPrintRequestAllowed(allowedSet, 'https://evil.invalid/a.png', 'image'), false);
  assert.equal(isPrintRequestAllowed(allowedSet, 'http://127.0.0.1:8080/api', 'xhr'), false);
  assert.equal(isPrintRequestAllowed(allowedSet, 'data:text/html,<script>1</script>', 'mainFrame'), false);
  assert.equal(isPrintRequestAllowed(allowedSet, 'data:image/svg+xml,<svg/>', 'image'), false);

  // 4. FileGrants.reserve + writeAuthorizedBytes: prevents concurrent reuse, keeps target untouched on render failure, consumes on commit.
  const scope = {};
  const grants = new FileGrants(() => 0);
  const pdfPath = join(root, 'report.pdf');
  await writeFile(pdfPath, Buffer.from('%PDF-1.4\noriginal-content'));
  const gPdf = await grants.issue(scope, 'dbDiagramExport', pdfPath);

  // Reserve for in-flight PDF render: concurrent reserve or exportBinary on same token must fail.
  const releaseFailedRender = await grants.reserve(gPdf.token, scope, ['dbDiagramExport']);
  await assert.rejects(grants.reserve(gPdf.token, scope, ['dbDiagramExport']), code('DIALOG_TOKEN_INVALID'));
  await assert.rejects(
    grants.writeAuthorizedBytes(gPdf.token, scope, ['dbDiagramExport'], Buffer.from('%PDF-1.4\nrace')),
    code('DIALOG_TOKEN_INVALID'),
  );
  // Simulated render failure releases reservation without damaging target file.
  releaseFailedRender();
  assert.equal((await readFile(pdfPath)).toString('utf8'), '%PDF-1.4\noriginal-content');

  // Retry succeeds: reserve -> render -> commit via writeAuthorizedBytes({ fromReserved: true }).
  const releaseSuccess = await grants.reserve(gPdf.token, scope, ['dbDiagramExport']);
  const renderedPdf = Buffer.from('%PDF-1.4\n%synthetic-rendered-report-bytes\n%%EOF\n');
  try {
    // Disallowed window scope rejects without modifying file.
    await assert.rejects(
      grants.writeAuthorizedBytes(gPdf.token, scope, ['dbDiagramExport'], renderedPdf, () => false, { fromReserved: true }),
      code('DIALOG_TOKEN_INVALID'),
    );
    assert.equal((await readFile(pdfPath)).toString('utf8'), '%PDF-1.4\noriginal-content');

    const res = await grants.writeAuthorizedBytes(
      gPdf.token,
      scope,
      ['dbDiagramExport'],
      renderedPdf,
      () => true,
      { fromReserved: true },
    );
    assert.deepEqual(res, { bytesWritten: renderedPdf.length });
  } finally {
    releaseSuccess();
  }
  assert.deepEqual(await readFile(pdfPath), renderedPdf);
  // Token is consumed after successful commit.
  await assert.rejects(grants.reserve(gPdf.token, scope, ['dbDiagramExport']), code('DIALOG_TOKEN_INVALID'));
}));

test('Wave R3 validation enforces new enums, fixedWidths, errorOutputToken, bidirectional sync, transfer/backup options, and 3 new RPCs', () => {
  const validToken = 'w'.repeat(43);
  const otherToken = 'z'.repeat(43);

  assert.equal(dbDataFileFormats.length, 14);
  assert.equal(dbImportWriteModes.length, 7);
  assert.equal(dbSyncDirections.length, 3);
  assert.equal(dbDocFormats.length, 5);

  // 1. db.import.inspectFile: 5 new formats & fixedWidths (1..256 items, each 1..4096)
  for (const format of ['fixed_width', 'markdown', 'yaml', 'bson', 'resp'] as const) {
    assert.doesNotThrow(() => validate('db.import.inspectFile', { fileToken: validToken, format }));
  }
  assert.doesNotThrow(() => validate('db.import.inspectFile', {
    fileToken: validToken,
    format: 'fixed_width',
    fixedWidths: [1, 12, 4096],
  }));
  assert.doesNotThrow(() => validate('db.import.inspectFile', {
    fileToken: validToken,
    format: 'fixed_width',
    fixedWidths: Array.from({ length: 256 }, () => 8),
  }));
  assert.throws(() => validate('db.import.inspectFile', { fileToken: validToken, fixedWidths: [] }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.import.inspectFile', { fileToken: validToken, fixedWidths: [0] }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.import.inspectFile', { fileToken: validToken, fixedWidths: [-4] }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.import.inspectFile', { fileToken: validToken, fixedWidths: [4097] }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.import.inspectFile', { fileToken: validToken, fixedWidths: [8.5] }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.import.inspectFile', {
    fileToken: validToken,
    fixedWidths: Array.from({ length: 257 }, () => 8),
  }), code('BAD_PARAMS'));

  // 2. db.job.validate / db.job.start: errorOutputToken + extended importOptions / exportOptions / backupOptions / transferOptions / schemaSyncOptions / dataSyncOptions
  assert.doesNotThrow(() => validate('db.job.validate', {
    kind: 'import',
    requestKey: 'r3-imp-1',
    targetConnectionId: 'conn-1',
    sourceToken: validToken,
    errorOutputToken: otherToken,
    importOptions: {
      format: 'xlsx',
      writeMode: 'replace',
      useBulkFastPath: true,
      continueOnError: true,
      errorOutputToken: otherToken,
      fixedWidths: [10, 20],
      sheetMappings: [
        {
          sheet: 'Orders',
          targetTable: 'orders',
          createTable: true,
          columnMappings: [{ sourceName: 'id', targetColumn: 'id', primaryKey: true }],
        },
        { sheet: 'Items', targetTable: 'order_items', createTable: false },
      ],
      mongoCollection: 'orders_col',
      redisDb: 3,
      esIndex: 'orders-2026.12',
    },
  }));
  assert.doesNotThrow(() => validate('db.job.start', {
    kind: 'import',
    requestKey: 'r3-imp-2',
    targetConnectionId: 'conn-1',
    sourceToken: validToken,
    importOptions: {
      format: 'yaml',
      writeMode: 'insert_ignore',
      errorOutputToken: otherToken,
      esIndex: '',
    },
  }));
  // Reject raw paths & conflicting top-level vs importOptions errorOutputToken
  assert.throws(() => validate('db.job.start', {
    kind: 'import',
    requestKey: 'r3-imp-bad-top-path',
    errorOutputToken: '/tmp/import-errors.csv',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'import',
    requestKey: 'r3-imp-bad-nested-path',
    importOptions: { format: 'csv', errorOutputToken: 'C:\\errors\\bad.csv' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.start', {
    kind: 'import',
    requestKey: 'r3-imp-conflict-err-token',
    errorOutputToken: validToken,
    importOptions: { format: 'csv', errorOutputToken: otherToken },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'import',
    requestKey: 'r3-imp-bad-sheet',
    importOptions: { format: 'xlsx', sheetMappings: [{ sheet: '   ', targetTable: 'orders' }] },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'import',
    requestKey: 'r3-imp-bad-redis-db',
    importOptions: { format: 'resp', redisDb: 1025 },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'import',
    requestKey: 'r3-imp-bad-es',
    importOptions: { format: 'ndjson', esIndex: '../_cluster/settings' },
  }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('db.job.start', {
    kind: 'export',
    requestKey: 'r3-exp-1',
    sourceConnectionId: 'conn-1',
    outputToken: validToken,
    exportOptions: {
      format: 'sql',
      sqlWriteMode: 'insert_ignore',
      fixedWidths: [12, 24],
      multiSheetWorkbook: true,
      mongoCollection: 'events',
      redisDb: 0,
      redisPattern: 'session:*',
      esIndex: 'logs-*',
    },
  }));
  assert.throws(() => validate('db.job.validate', {
    kind: 'export',
    requestKey: 'r3-exp-bad-sqlmode',
    exportOptions: { format: 'sql', sqlWriteMode: 'upsert' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'export',
    requestKey: 'r3-exp-bad-es',
    exportOptions: { format: 'json', esIndex: 'orders/_bulk' },
  }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('db.job.start', {
    kind: 'backup',
    requestKey: 'r3-bak-1',
    sourceConnectionId: 'conn-1',
    outputToken: validToken,
    backupOptions: {
      format: 'sql_gz',
      includeData: true,
      includeViews: true,
      includeRoutines: true,
      includeTriggers: true,
      includeEvents: true,
      includeSequences: true,
      retentionMaxCount: 30,
      retentionMaxDays: 90,
    },
  }));
  assert.throws(() => validate('db.job.validate', {
    kind: 'backup',
    requestKey: 'r3-bak-bad-count',
    backupOptions: { retentionMaxCount: 10_001 },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.job.validate', {
    kind: 'backup',
    requestKey: 'r3-bak-bad-days',
    backupOptions: { retentionMaxDays: 3651 },
  }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('db.job.start', {
    kind: 'transfer',
    requestKey: 'r3-xfer-1',
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    transferOptions: {
      tables: ['orders'],
      objectKinds: ['table', 'view', 'function', 'procedure', 'trigger', 'event', 'sequence'],
      views: ['v_orders'],
      routines: ['sp_rollup'],
      triggers: ['trg_orders_audit'],
      events: ['ev_cleanup'],
      sequences: ['seq_order_no'],
      lockSourceTables: true,
      disableForeignKeyChecks: true,
      enableIdentityInsert: true,
      resetSequences: true,
      useBulkFastPath: true,
    },
  }));
  assert.throws(() => validate('db.job.validate', {
    kind: 'transfer',
    requestKey: 'r3-xfer-bad-kind',
    transferOptions: { objectKinds: ['invalid_kind'] },
  }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('db.job.start', {
    kind: 'schema_sync',
    requestKey: 'r3-ssync-1',
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    schemaSyncOptions: {
      planId: 'plan-1',
      direction: 'bidirectional',
      itemIds: ['item-1', 'item-2'],
      itemDirections: { 'item-1': 'source_to_target', 'item-2': 'target_to_source' },
    },
  }));
  assert.throws(() => validate('db.job.validate', {
    kind: 'schema_sync',
    requestKey: 'r3-ssync-bad-dir',
    schemaSyncOptions: { itemDirections: { 'item-1': 'bidirectional' } },
  }), code('BAD_PARAMS'));
  const protoItemDirs = JSON.parse('{"kind":"schema_sync","requestKey":"r3-ssync-proto","schemaSyncOptions":{"itemDirections":{"__proto__":"source_to_target"}}}');
  assert.throws(() => validate('db.job.validate', protoItemDirs), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('db.job.start', {
    kind: 'data_sync',
    requestKey: 'r3-dsync-1',
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    dataSyncOptions: {
      planId: 'plan-d1',
      tables: [{
        table: 'orders',
        targetTable: 'orders_v2',
        direction: 'bidirectional',
        columnMappings: { order_no: 'order_code' },
        applyInserts: true,
        applyUpdates: true,
        applyDeletes: false,
        selectedRowIds: ['row-1', 'row-2'],
        excludedRowIds: ['row-3'],
        rowDirections: { 'row-1': 'source_to_target', 'row-2': 'target_to_source' },
      }],
    },
  }));
  assert.throws(() => validate('db.job.validate', {
    kind: 'data_sync',
    requestKey: 'r3-dsync-bad-rowdir',
    dataSyncOptions: {
      tables: [{
        table: 'orders',
        applyInserts: true,
        applyUpdates: true,
        applyDeletes: false,
        rowDirections: { 'row-1': 'bidirectional' },
      }],
    },
  }), code('BAD_PARAMS'));
  const protoRowDirs = JSON.parse('{"kind":"data_sync","requestKey":"r3-dsync-proto","dataSyncOptions":{"tables":[{"table":"orders","applyInserts":true,"applyUpdates":false,"applyDeletes":false,"rowDirections":{"__proto__":"source_to_target"}}]}}');
  assert.throws(() => validate('db.job.validate', protoRowDirs), code('BAD_PARAMS'));

  // 3. db.diff.schemaPlan & db.diff.dataPlan Wave R3 extensions
  assert.doesNotThrow(() => validate('db.diff.schemaPlan', {
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    options: {
      direction: 'bidirectional',
      tableMappings: [{
        sourceTable: 'orders',
        targetTable: 'orders_v2',
        columnMappings: { order_no: 'order_code', total_amt: 'amount' },
      }],
    },
  }));
  assert.throws(() => validate('db.diff.schemaPlan', {
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    options: { direction: 'both' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.schemaPlan', {
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    options: { tableMappings: [{ sourceTable: 'orders', targetTable: '' }] },
  }), code('BAD_PARAMS'));
  const protoSchemaColMap = JSON.parse('{"sourceConnectionId":"c1","targetConnectionId":"c2","options":{"tableMappings":[{"sourceTable":"a","targetTable":"b","columnMappings":{"__proto__":"x"}}]}}');
  assert.throws(() => validate('db.diff.schemaPlan', protoSchemaColMap), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('db.diff.dataPlan', {
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    tables: [{
      table: 'orders',
      targetTable: 'orders_v2',
      columnMappings: { order_no: 'order_code' },
    }],
    options: { direction: 'target_to_source' },
  }));
  assert.throws(() => validate('db.diff.dataPlan', {
    sourceConnectionId: 'conn-1',
    targetConnectionId: 'conn-2',
    options: { direction: 'reverse' },
  }), code('BAD_PARAMS'));
  const protoDataColMap = JSON.parse('{"sourceConnectionId":"c1","targetConnectionId":"c2","tables":[{"table":"orders","columnMappings":{"__proto__":"x"}}]}');
  assert.throws(() => validate('db.diff.dataPlan', protoDataColMap), code('BAD_PARAMS'));

  // 4. db.diff.dataRows
  for (const actionFilter of ['all', 'insert', 'update', 'delete'] as const) {
    assert.doesNotThrow(() => validate('db.diff.dataRows', {
      planId: 'plan-1',
      table: 'orders',
      actionFilter,
      search: 'ORD',
      offset: 0,
      limit: 200,
    }));
  }
  assert.doesNotThrow(() => validate('db.diff.dataRows', { planId: 'plan-1', table: 'orders', limit: 1 }));
  assert.throws(() => validate('db.diff.dataRows', { planId: '', table: 'orders' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.dataRows', { planId: 'plan-1', table: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.dataRows', { planId: 'plan-1', table: 'orders', actionFilter: 'upsert' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.dataRows', { planId: 'plan-1', table: 'orders', offset: -1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.dataRows', { planId: 'plan-1', table: 'orders', limit: 0 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.dataRows', { planId: 'plan-1', table: 'orders', limit: 201 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.diff.dataRows', { planId: 'plan-1', table: 'orders', extra: true }), code('BAD_PARAMS'));

  // 5. db.backup.prune
  assert.doesNotThrow(() => validate('db.backup.prune', { connectionId: 'conn-1' }));
  assert.doesNotThrow(() => validate('db.backup.prune', {
    connectionId: 'conn-1',
    databaseName: 'app_prod',
    keepCount: 0,
    keepDays: 0,
    dryRun: true,
    deleteFiles: false,
  }));
  assert.doesNotThrow(() => validate('db.backup.prune', {
    connectionId: 'conn-1',
    keepCount: 10_000,
    keepDays: 3650,
    dryRun: false,
    deleteFiles: true,
  }));
  assert.throws(() => validate('db.backup.prune', { connectionId: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.backup.prune', { connectionId: 'conn-1', keepCount: -1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.backup.prune', { connectionId: 'conn-1', keepCount: 10_001 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.backup.prune', { connectionId: 'conn-1', keepDays: -1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.backup.prune', { connectionId: 'conn-1', keepDays: 3651 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.backup.prune', { connectionId: 'conn-1', dryRun: 'yes' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.backup.prune', { connectionId: 'conn-1', deleteFiles: 1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.backup.prune', { connectionId: 'conn-1', extra: true }), code('BAD_PARAMS'));

  // 6. db.doc.generate
  for (const format of ['docx', 'markdown', 'html', 'xlsx'] as const) {
    assert.doesNotThrow(() => validate('db.doc.generate', {
      connectionId: 'conn-1',
      format,
      outputToken: validToken,
      sampleRowLimit: 1,
    }));
    // Missing outputToken for non-pdf must fail.
    assert.throws(() => validate('db.doc.generate', {
      connectionId: 'conn-1',
      format,
    }), code('BAD_PARAMS'));
    // Raw path outputToken must fail.
    assert.throws(() => validate('db.doc.generate', {
      connectionId: 'conn-1',
      format,
      outputToken: `/tmp/doc.${format}`,
    }), code('BAD_PARAMS'));
  }
  assert.doesNotThrow(() => validate('db.doc.generate', {
    connectionId: 'conn-1',
    format: 'pdf',
    title: '数据库 PDF 文档',
    sampleRowLimit: 20,
  }));
  assert.doesNotThrow(() => validate('db.doc.generate', {
    connectionId: 'conn-1',
    format: 'pdf',
    outputToken: validToken,
  }));
  assert.throws(() => validate('db.doc.generate', {
    connectionId: 'conn-1',
    format: 'pdf',
    outputToken: '/tmp/doc.pdf',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.doc.generate', {
    connectionId: 'conn-1',
    format: 'rtf',
    outputToken: validToken,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.doc.generate', {
    connectionId: 'conn-1',
    format: 'docx',
    outputToken: validToken,
    sampleRowLimit: 0,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.doc.generate', {
    connectionId: 'conn-1',
    format: 'docx',
    outputToken: validToken,
    sampleRowLimit: 21,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.doc.generate', {
    connectionId: 'conn-1',
    format: 'docx',
    outputToken: validToken,
    title: 'bad\ntitle',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.doc.generate', {
    connectionId: 'conn-1',
    format: 'docx',
    outputToken: validToken,
    outputPath: '/tmp/leak.docx',
  }), code('BAD_PARAMS'));
});

test('Wave R3 FileGrants enforces errorOutputToken isolation, db.doc.generate single-use consumption, and PRINT_PDF_PURPOSES', () => fixture(async root => {
  const scope = {};
  const otherScope = {};
  const grants = new FileGrants(() => 0);

  const importSrc = join(root, 'orders.csv');
  await writeFile(importSrc, 'id,name\n1,a\n');

  // 1. db.job.validate / db.job.start: top-level + importOptions.errorOutputToken
  const errTopPath = join(root, 'errors-top.csv');
  const errNestedPath = join(root, 'errors-nested.csv');
  const errBothPath = join(root, 'errors-both.csv');
  const errExportLogPath = join(root, 'errors-export.log');

  const gSrc = await grants.issue(scope, 'dbDataImport', importSrc);
  const gErrTop = await grants.issue(scope, 'dbDataExport', errTopPath);
  const gErrNested = await grants.issue(scope, 'dbDataExport', errNestedPath);
  const gErrBoth = await grants.issue(scope, 'dbDataExport', errBothPath);
  const gErrExport = await grants.issue(scope, 'export', errExportLogPath);
  const gWrongPurpose = await grants.issue(scope, 'dbSqlSave', join(root, 'wrong.sql'));
  const gWrongModel = await grants.issue(scope, 'dbModelExport', join(root, 'wrong.docx'));

  // Reject raw paths, wrong purpose, wrong scope, and conflicting top-level vs nested tokens WITHOUT consuming sourceToken.
  await assert.rejects(
    grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-raw-top',
      sourceToken: gSrc.token,
      errorOutputToken: '/tmp/errors.csv',
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-raw-nested',
      sourceToken: gSrc.token,
      importOptions: { format: 'csv', errorOutputToken: '/tmp/errors.csv' },
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-wrong-purpose',
      sourceToken: gSrc.token,
      errorOutputToken: gWrongPurpose.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-wrong-model-purpose',
      sourceToken: gSrc.token,
      importOptions: { format: 'csv', errorOutputToken: gWrongModel.token },
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-wrong-scope',
      errorOutputToken: gErrTop.token,
    }, otherScope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-conflict',
      sourceToken: gSrc.token,
      errorOutputToken: gErrTop.token,
      importOptions: { format: 'csv', errorOutputToken: gErrNested.token },
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // Top-level errorOutputToken only: validate keeps grant alive, start consumes single-use.
  assert.deepEqual(
    await grants.translate('db.job.validate', {
      kind: 'import',
      requestKey: 'err-top-ok',
      errorOutputToken: gErrTop.token,
    }, scope),
    { kind: 'import', requestKey: 'err-top-ok', errorOutputToken: errTopPath },
  );
  assert.deepEqual(
    await grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-top-ok',
      errorOutputToken: gErrTop.token,
    }, scope),
    { kind: 'import', requestKey: 'err-top-ok', errorOutputToken: errTopPath },
  );
  await assert.rejects(
    grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-top-reused',
      errorOutputToken: gErrTop.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // Nested importOptions.errorOutputToken only: validate keeps grant alive, start consumes single-use.
  assert.deepEqual(
    await grants.translate('db.job.validate', {
      kind: 'import',
      requestKey: 'err-nested-ok',
      importOptions: { format: 'csv', continueOnError: true, errorOutputToken: gErrNested.token },
    }, scope),
    {
      kind: 'import',
      requestKey: 'err-nested-ok',
      importOptions: { format: 'csv', continueOnError: true, errorOutputToken: errNestedPath },
    },
  );
  assert.deepEqual(
    await grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-nested-ok',
      importOptions: { format: 'csv', continueOnError: true, errorOutputToken: gErrNested.token },
    }, scope),
    {
      kind: 'import',
      requestKey: 'err-nested-ok',
      importOptions: { format: 'csv', continueOnError: true, errorOutputToken: errNestedPath },
    },
  );
  await assert.rejects(
    grants.translate('db.job.validate', {
      kind: 'import',
      requestKey: 'err-nested-reused',
      importOptions: { format: 'csv', errorOutputToken: gErrNested.token },
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // Dual matching token (top-level + importOptions.errorOutputToken) + sourceToken: atomic validate & start consumption.
  const dualPayload = {
    kind: 'import',
    requestKey: 'err-both-ok',
    sourceToken: gSrc.token,
    errorOutputToken: gErrBoth.token,
    importOptions: { format: 'csv', continueOnError: true, errorOutputToken: gErrBoth.token },
  };
  const expectedDual = {
    kind: 'import',
    requestKey: 'err-both-ok',
    sourceToken: importSrc,
    errorOutputToken: errBothPath,
    importOptions: { format: 'csv', continueOnError: true, errorOutputToken: errBothPath },
  };
  assert.deepEqual(await grants.translate('db.job.validate', dualPayload, scope), expectedDual);
  assert.deepEqual(await grants.translate('db.job.start', dualPayload, scope), expectedDual);
  await assert.rejects(grants.translate('db.job.start', dualPayload, scope), code('DIALOG_TOKEN_INVALID'));
  await assert.rejects(
    grants.translate('db.job.validate', { kind: 'import', requestKey: 'src-reused', sourceToken: gSrc.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 'export' purpose is also accepted for errorOutputToken.
  assert.deepEqual(
    await grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-export-purpose',
      errorOutputToken: gErrExport.token,
    }, scope),
    { kind: 'import', requestKey: 'err-export-purpose', errorOutputToken: errExportLogPath },
  );
  await assert.rejects(
    grants.translate('db.job.start', {
      kind: 'import',
      requestKey: 'err-export-purpose-reuse',
      errorOutputToken: gErrExport.token,
    }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 2. db.doc.generate: outputToken accepts dbModelExport / dbDataExport / export (single-use); pdf without token is no-op.
  const docModelOut = join(root, 'schema-doc.docx');
  const docDataOut = join(root, 'schema-doc.xlsx');
  const docExportOut = join(root, 'schema-doc.md');
  const docPdfOut = join(root, 'schema-doc.pdf');

  const gDocModel = await grants.issue(scope, 'dbModelExport', docModelOut);
  const gDocData = await grants.issue(scope, 'dbDataExport', docDataOut);
  const gDocExport = await grants.issue(scope, 'export', docExportOut);
  const gDocWrongDiagram = await grants.issue(scope, 'dbDiagramExport', join(root, 'wrong.png'));
  const gDocWrongImport = await grants.issue(scope, 'dbDataImport', importSrc);

  // Reject wrong purposes, wrong scope, raw path, and missing token for non-pdf formats.
  await assert.rejects(
    grants.translate('db.doc.generate', { connectionId: 'c1', format: 'docx', outputToken: gDocWrongDiagram.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.doc.generate', { connectionId: 'c1', format: 'docx', outputToken: gDocWrongImport.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.doc.generate', { connectionId: 'c1', format: 'docx', outputToken: gDocModel.token }, otherScope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.doc.generate', { connectionId: 'c1', format: 'docx', outputToken: '/tmp/doc.docx' }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.doc.generate', { connectionId: 'c1', format: 'docx' }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.doc.generate', { connectionId: 'c1', format: 'pdf', outputToken: '/tmp/doc.pdf' }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // format: 'pdf' without outputToken passes untouched without consuming any grant.
  const pdfParams = { connectionId: 'c1', database: 'app', format: 'pdf', title: '文档' };
  assert.deepEqual(await grants.translate('db.doc.generate', pdfParams, scope), pdfParams);

  // Allowed purposes translate & consume single-use.
  for (const [format, grantItem, expectedPath] of [
    ['docx', gDocModel, docModelOut],
    ['xlsx', gDocData, docDataOut],
    ['markdown', gDocExport, docExportOut],
  ] as const) {
    assert.deepEqual(
      await grants.translate('db.doc.generate', { connectionId: 'c1', format, outputToken: grantItem.token }, scope),
      { connectionId: 'c1', format, outputToken: expectedPath },
    );
    await assert.rejects(
      grants.translate('db.doc.generate', { connectionId: 'c1', format, outputToken: grantItem.token }, scope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }

  // format: 'pdf' with explicit outputToken still translates and consumes safely.
  const gDocPdfDirect = await grants.issue(scope, 'dbModelExport', docPdfOut);
  assert.deepEqual(
    await grants.translate('db.doc.generate', { connectionId: 'c1', format: 'pdf', outputToken: gDocPdfDirect.token }, scope),
    { connectionId: 'c1', format: 'pdf', outputToken: docPdfOut },
  );
  await assert.rejects(
    grants.translate('db.doc.generate', { connectionId: 'c1', format: 'pdf', outputToken: gDocPdfDirect.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 3. dialog.printPdf PRINT_PDF_PURPOSES allows both dbDiagramExport and dbModelExport while rejecting unrelated purposes.
  assert.deepEqual([...PRINT_PDF_PURPOSES], ['dbDiagramExport', 'dbModelExport']);
  const modelPdfPath = join(root, 'live-db-doc.pdf');
  const gModelPdf = await grants.issue(scope, 'dbModelExport', modelPdfPath);
  const pdfPayload = Buffer.from('%PDF-1.4\n%db-doc-pdf\n%%EOF\n');
  const releaseModelPdf = await grants.reserve(gModelPdf.token, scope, PRINT_PDF_PURPOSES);
  try {
    const written = await grants.writeAuthorizedBytes(
      gModelPdf.token,
      scope,
      PRINT_PDF_PURPOSES,
      pdfPayload,
      () => true,
      { fromReserved: true },
    );
    assert.deepEqual(written, { bytesWritten: pdfPayload.length });
  } finally {
    releaseModelPdf();
  }
  assert.deepEqual(await readFile(modelPdfPath), pdfPayload);
  await assert.rejects(grants.reserve(gModelPdf.token, scope, PRINT_PDF_PURPOSES), code('DIALOG_TOKEN_INVALID'));

  // Unrelated purposes remain strictly rejected by PRINT_PDF_PURPOSES.
  const gUnrelatedExport = await grants.issue(scope, 'export', join(root, 'no-pdf-1.pdf'));
  const gUnrelatedData = await grants.issue(scope, 'dbDataExport', join(root, 'no-pdf-2.pdf'));
  const gUnrelatedSql = await grants.issue(scope, 'dbSqlSave', join(root, 'no-pdf-3.pdf'));
  const gUnrelatedImport = await grants.issue(scope, 'dbDataImport', importSrc);
  for (const badGrant of [gUnrelatedExport, gUnrelatedData, gUnrelatedSql, gUnrelatedImport]) {
    await assert.rejects(grants.reserve(badGrant.token, scope, PRINT_PDF_PURPOSES), code('DIALOG_TOKEN_INVALID'));
    await assert.rejects(
      grants.writeAuthorizedBytes(badGrant.token, scope, PRINT_PDF_PURPOSES, pdfPayload),
      code('DIALOG_TOKEN_INVALID'),
    );
  }
}));

test('Wave R4 validation enforces new enums, extended ER/BI/Admin fields, all 14 new RPCs, window.openDetached security boundaries, and APP_LOCKED fault mapping', () => {
  const validToken = 'k'.repeat(43);

  // 1. Wave R4 enum counts & exact members
  assert.equal(dbErTableShapes.length, 5);
  assert.equal(dbErNoteKinds.length, 4);
  assert.ok(dbErNoteKinds.includes('layer'));
  assert.equal(dbBiChartTypes.length, 17);
  for (const chartType of ['boxplot', 'bubble', 'gauge', 'combo'] as const) {
    assert.ok(dbBiChartTypes.includes(chartType), `expected ${chartType} in dbBiChartTypes`);
  }
  assert.equal(dbAdminChangeActions.length, 11);
  assert.ok(dbAdminChangeActions.includes('clone_user'));
  assert.equal(dbMonitorAlertMetrics.length, 9);
  assert.equal(dbMonitorAlertOperators.length, 5);
  assert.equal(detachedTabKinds.length, 20);

  // 2. Extended db.model.save: table.shape, note.kind='layer', note.borderColor, note.collapsed
  const baseModelDraft = {
    name: '电商订单模型',
    modelType: 'logical' as const,
    targetEngine: 'postgresql' as const,
    schema: {
      tables: [{
        id: 'tbl-orders',
        name: 'orders',
        shape: 'rounded' as const,
        columns: [{ name: 'id', type: 'BIGINT', nullable: false, primaryKey: true }],
      }],
      relations: [],
    },
    diagram: {
      notation: 'crows_foot' as const,
      nodes: [{ tableId: 'tbl-orders', x: 40, y: 60 }],
      notes: [{
        id: 'layer-core',
        text: '订单核心域',
        x: 20,
        y: 20,
        width: 560,
        height: 300,
        color: '#eff6ff',
        borderColor: '#3b82f6',
        collapsed: false,
        kind: 'layer' as const,
      }],
    },
  };
  for (const shapeKind of dbErTableShapes) {
    assert.doesNotThrow(() => validate('db.model.save', {
      model: {
        ...baseModelDraft,
        schema: {
          ...baseModelDraft.schema,
          tables: [{ ...baseModelDraft.schema.tables[0], shape: shapeKind }],
        },
      },
    }));
  }
  for (const noteKind of dbErNoteKinds) {
    assert.doesNotThrow(() => validate('db.model.save', {
      model: {
        ...baseModelDraft,
        diagram: {
          ...baseModelDraft.diagram,
          notes: [{ ...baseModelDraft.diagram.notes[0], kind: noteKind, collapsed: true }],
        },
      },
    }));
  }
  assert.throws(() => validate('db.model.save', {
    model: {
      ...baseModelDraft,
      schema: {
        ...baseModelDraft.schema,
        tables: [{ ...baseModelDraft.schema.tables[0], shape: 'hexagon' }],
      },
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.save', {
    model: {
      ...baseModelDraft,
      diagram: {
        ...baseModelDraft.diagram,
        notes: [{ ...baseModelDraft.diagram.notes[0], kind: 'polygon' }],
      },
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.save', {
    model: {
      ...baseModelDraft,
      diagram: {
        ...baseModelDraft.diagram,
        notes: [{ ...baseModelDraft.diagram.notes[0], collapsed: 'yes' }],
      },
    },
  }), code('BAD_PARAMS'));

  // 3. Extended db.bi.datasource.query: calculatedFields[] & pushdownGroupBy
  assert.doesNotThrow(() => validate('db.bi.datasource.query', {
    datasourceId: 'bi-ds-1',
    connectionId: 'conn-1',
    sourceType: 'db_query',
    sql: 'SELECT region, revenue, cost FROM sales',
    groupBy: ['region'],
    aggregations: [{ field: 'revenue', op: 'sum', alias: 'total_rev' }],
    calculatedFields: [
      { name: 'profit', label: '毛利', dataType: 'decimal', role: 'measure', expression: 'revenue - cost' },
      { name: 'margin_pct', dataType: 'float', expression: 'round(profit / revenue * 100, 2)' },
    ],
    pushdownGroupBy: true,
    limit: 500,
  }));
  assert.throws(() => validate('db.bi.datasource.query', {
    sourceType: 'db_query',
    pushdownGroupBy: 'yes',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.datasource.query', {
    sourceType: 'db_query',
    calculatedFields: [{ name: '', dataType: 'float', expression: 'a + b' }],
  }), code('BAD_PARAMS'));

  // 4. Extended db.bi.dashboard.save: pages[] + new chart types & fields (y2Fields/sizeField/pivotShowSubtotals/pivotColorScale/gaugeMin/gaugeMax)
  assert.doesNotThrow(() => validate('db.bi.dashboard.save', {
    dashboard: {
      workspaceId: 'bi-ws-1',
      name: '多页经营分析大盘',
      pages: [
        {
          id: 'page-1',
          title: '总览页',
          layout: {
            columns: 12,
            rowHeight: 60,
            items: [
              { chartId: 'c-combo', x: 0, y: 0, w: 6, h: 4 },
              { chartId: 'c-bubble', x: 6, y: 0, w: 6, h: 4 },
              { chartId: 'c-gauge', x: 0, y: 4, w: 4, h: 4 },
              { chartId: 'c-box', x: 4, y: 4, w: 4, h: 4 },
              { chartId: 'c-pivot', x: 8, y: 4, w: 4, h: 4 },
            ],
          },
          charts: [
            { id: 'c-combo', title: '营收与转化率', chartType: 'combo', datasourceId: 'bi-ds-1', xField: 'month', yFields: ['revenue'], y2Fields: ['conv_rate'] },
            { id: 'c-bubble', title: '地区气泡分布', chartType: 'bubble', datasourceId: 'bi-ds-1', xField: 'orders', yFields: ['revenue'], sizeField: 'customers' },
            { id: 'c-gauge', title: 'SLA 达成率', chartType: 'gauge', datasourceId: 'bi-ds-1', valueField: 'sla_pct', gaugeMin: 0, gaugeMax: 100 },
            { id: 'c-box', title: '延迟箱线图', chartType: 'boxplot', datasourceId: 'bi-ds-1', categoryField: 'service', valueField: 'latency_ms' },
            { id: 'c-pivot', title: '多级交叉透视', chartType: 'pivot', datasourceId: 'bi-ds-1', pivotRows: ['region', 'city'], pivotCols: ['quarter'], valueField: 'revenue', pivotShowSubtotals: true, pivotColorScale: true },
          ],
          filters: [{ id: 'pf-1', field: 'region', operator: 'in', values: ['华东', '华南'] }],
        },
      ],
    },
  }));
  assert.throws(() => validate('db.bi.dashboard.save', {
    dashboard: {
      workspaceId: 'bi-ws-1',
      name: '坏仪表盘',
      charts: [{ id: 'c1', title: '倒置量程', chartType: 'gauge', datasourceId: 'bi-ds-1', gaugeMin: 100, gaugeMax: 10 }],
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.dashboard.save', {
    dashboard: {
      workspaceId: 'bi-ws-1',
      name: '坏图表类型',
      charts: [{ id: 'c1', title: '未知图表', chartType: 'treemap', datasourceId: 'bi-ds-1' }],
    },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.bi.dashboard.save', {
    dashboard: {
      workspaceId: 'bi-ws-1',
      name: '空白页标题',
      pages: [{ id: 'p1', title: '   ', layout: { items: [] }, charts: [] }],
    },
  }), code('BAD_PARAMS'));

  // 5. Extended db.admin.previewGrantDDL / applyGrantDDL: clone_user
  assert.doesNotThrow(() => validate('db.admin.previewGrantDDL', {
    connectionId: 'conn-1',
    change: {
      action: 'clone_user',
      principalName: 'analyst_clone',
      host: '10.0.%',
      sourceUser: 'analyst_base',
      sourceHost: '%',
      copyGrants: true,
    },
  }));
  assert.doesNotThrow(() => validate('db.admin.applyGrantDDL', {
    connectionId: 'conn-1',
    change: {
      action: 'clone_user',
      principalName: 'analyst_clone',
      sourceUser: 'analyst_base',
      copyGrants: true,
    },
    password: 'SyntheticClonePassword#1',
    confirmed: true,
  }));
  assert.throws(() => validate('db.admin.previewGrantDDL', {
    connectionId: 'conn-1',
    change: { action: 'clone_user', principalName: 'analyst_clone' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.previewGrantDDL', {
    connectionId: 'conn-1',
    change: { action: 'clone_user', principalName: 'analyst_clone', sourceUser: '   ' },
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.admin.previewGrantDDL', {
    connectionId: 'conn-1',
    change: { action: 'clone_user', principalName: 'analyst_clone', sourceUser: 'base', password: 'forbidden' },
  }), code('BAD_PARAMS'));

  // 6. db.model.validate & db.model.convert
  assert.doesNotThrow(() => validate('db.model.validate', { modelId: 'db-model-1' }));
  assert.doesNotThrow(() => validate('db.model.validate', { model: baseModelDraft, targetEngine: 'mysql' }));
  assert.throws(() => validate('db.model.validate', {}), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.validate', { modelId: 'db-model-1', targetEngine: 'invalid_db' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.validate', { modelId: 'db-model-1', extra: true }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('db.model.convert', {
    modelId: 'db-model-1',
    targetModelType: 'logical',
    splitManyToMany: true,
  }));
  assert.doesNotThrow(() => validate('db.model.convert', {
    model: baseModelDraft,
    targetModelType: 'physical',
    targetEngine: 'mysql',
    saveAsNew: true,
    newName: '订单物理模型',
  }));
  assert.throws(() => validate('db.model.convert', { targetModelType: 'physical' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.convert', { modelId: 'db-model-1' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.convert', { modelId: 'db-model-1', targetModelType: 'erd' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.model.convert', {
    modelId: 'db-model-1',
    targetModelType: 'physical',
    newName: '   ',
  }), code('BAD_PARAMS'));

  // 7. db.monitor.setVariable & db.monitor.alertRule.{list,save,delete}
  for (const varName of ['max_connections', 'pg_stat_statements.max', 'maxmemory-policy', 'cache_size']) {
    assert.doesNotThrow(() => validate('db.monitor.setVariable', {
      connectionId: 'conn-1',
      name: varName,
      value: '256',
      scope: 'global',
      persist: false,
      confirmed: true,
    }));
  }
  assert.throws(() => validate('db.monitor.setVariable', {
    connectionId: 'conn-1',
    name: 'max_connections; DROP TABLE users',
    value: '100',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.setVariable', {
    connectionId: 'conn-1',
    name: '1invalid',
    value: '100',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.setVariable', {
    connectionId: 'conn-1',
    name: 'max_connections',
    value: '100\nSET x=1',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.setVariable', {
    connectionId: 'conn-1',
    name: 'max_connections',
    value: '100',
    scope: 'cluster',
  }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('db.monitor.alertRule.list', {}));
  assert.doesNotThrow(() => validate('db.monitor.alertRule.list', { connectionId: '' }));
  assert.doesNotThrow(() => validate('db.monitor.alertRule.list', { connectionId: 'conn-1' }));
  assert.throws(() => validate('db.monitor.alertRule.list', { connectionId: 'bad\nconn' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.alertRule.list', { extra: 1 }), code('BAD_PARAMS'));

  for (const metric of dbMonitorAlertMetrics) {
    for (const operator of dbMonitorAlertOperators) {
      assert.doesNotThrow(() => validate('db.monitor.alertRule.save', {
        name: `规则-${metric}`,
        metric,
        operator,
        threshold: 85.5,
        enabled: true,
        cooldownSec: 60,
        webhookUrl: 'https://hooks.local.invalid/alert',
        desktopNotify: true,
      }));
    }
  }
  assert.doesNotThrow(() => validate('db.monitor.alertRule.save', {
    id: 'rule-1',
    name: '空 webhook 允许',
    metric: 'qps',
    operator: '>',
    threshold: 1000,
    webhookUrl: '',
  }));
  assert.throws(() => validate('db.monitor.alertRule.save', {
    name: '   ',
    metric: 'qps',
    operator: '>',
    threshold: 100,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.alertRule.save', {
    name: '坏指标',
    metric: 'disk_iops',
    operator: '>',
    threshold: 100,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.alertRule.save', {
    name: '坏操作符',
    metric: 'qps',
    operator: '!=',
    threshold: 100,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.alertRule.save', {
    name: 'NaN 阈值',
    metric: 'qps',
    operator: '>',
    threshold: Number.NaN,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.alertRule.save', {
    name: '坏冷却时间',
    metric: 'qps',
    operator: '>',
    threshold: 100,
    cooldownSec: -1,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.alertRule.save', {
    name: '坏 webhook 协议',
    metric: 'qps',
    operator: '>',
    threshold: 100,
    webhookUrl: 'javascript:alert(1)',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.alertRule.save', {
    name: '含密码 webhook',
    metric: 'qps',
    operator: '>',
    threshold: 100,
    webhookUrl: 'https://user:secret@hooks.local.invalid/alert',
  }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('db.monitor.alertRule.delete', { id: 'rule-1' }));
  assert.throws(() => validate('db.monitor.alertRule.delete', { id: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.monitor.alertRule.delete', { id: 'rule-1', force: true }), code('BAD_PARAMS'));

  // 8. db.workspace.exportNcx
  assert.doesNotThrow(() => validate('db.workspace.exportNcx', { outputToken: validToken }));
  assert.doesNotThrow(() => validate('db.workspace.exportNcx', {
    outputToken: validToken,
    connectionIds: ['conn-1', 'conn-2'],
    includeEncryptedPasswords: true,
    navicatVersion: '12',
  }));
  assert.doesNotThrow(() => validate('db.workspace.exportNcx', {
    outputToken: validToken,
    includeEncryptedPasswords: false,
    navicatVersion: '11',
  }));
  assert.throws(() => validate('db.workspace.exportNcx', { outputToken: '/tmp/connections.ncx' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.exportNcx', { outputToken: 'short-token' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.exportNcx', { outputToken: validToken, navicatVersion: '17' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.exportNcx', {}), code('BAD_PARAMS'));
  assert.throws(() => validate('db.workspace.exportNcx', { outputToken: validToken, rawPath: '/etc/hosts' }), code('BAD_PARAMS'));

  // 9. security.lock.{status,configure,lock,unlock} (never echo password in validation errors)
  assert.doesNotThrow(() => validate('security.lock.status', {}));
  assert.throws(() => validate('security.lock.status', { extra: true }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('security.lock.configure', {
    enabled: true,
    newPassword: 'SyntheticMasterPass#1',
    idleTimeoutMin: 15,
  }));
  assert.doesNotThrow(() => validate('security.lock.configure', {
    enabled: false,
    currentPassword: 'SyntheticMasterPass#1',
    idleTimeoutMin: 0,
  }));
  assert.doesNotThrow(() => validate('security.lock.configure', {
    enabled: true,
    idleTimeoutMin: 1440,
  }));
  const shortPass = 'abc12';
  assert.throws(
    () => validate('security.lock.configure', { enabled: true, newPassword: shortPass }),
    (error: unknown) =>
      error instanceof BridgeError &&
      error.fault.code === 'BAD_PARAMS' &&
      !error.fault.message.includes(shortPass),
  );
  assert.throws(() => validate('security.lock.configure', { enabled: true, idleTimeoutMin: -1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('security.lock.configure', { enabled: true, idleTimeoutMin: 1441 }), code('BAD_PARAMS'));
  assert.throws(() => validate('security.lock.configure', { enabled: true, newPassword: 'bad\npass123' }), code('BAD_PARAMS'));
  assert.throws(() => validate('security.lock.configure', { newPassword: 'SyntheticMasterPass#1' }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('security.lock.lock', {}));
  assert.throws(() => validate('security.lock.lock', { force: true }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('security.lock.unlock', { password: 'SyntheticMasterPass#1' }));
  assert.throws(() => validate('security.lock.unlock', { password: '' }), code('BAD_PARAMS'));
  const ctrlPass = 'bad\x07secret';
  assert.throws(
    () => validate('security.lock.unlock', { password: ctrlPass }),
    (error: unknown) =>
      error instanceof BridgeError &&
      error.fault.code === 'BAD_PARAMS' &&
      !error.fault.message.includes(ctrlPass),
  );
  assert.throws(() => validate('security.lock.unlock', { password: 'ok', remember: true }), code('BAD_PARAMS'));

  // 10. window.openDetached, window.list, window.focus
  for (const tabKind of detachedTabKinds) {
    assert.doesNotThrow(() => validate('window.openDetached', {
      title: `独立标签-${tabKind}`,
      tabKind,
      connectionId: 'conn-1',
    }));
  }
  assert.doesNotThrow(() => validate('window.openDetached', {
    title: '订单统计查询',
    tabKind: 'query',
    connectionId: 'conn-1',
    database: 'app_prod',
    schema: 'public',
    sql: "SELECT id FROM orders WHERE amount < 100 AND ref <> 'https://example.invalid'",
  }));
  assert.doesNotThrow(() => validate('window.openDetached', {
    title: 'ER 建模画布',
    tabKind: 'modeler',
    connectionId: '',
    modelId: 'model-1',
  }));
  assert.doesNotThrow(() => validate('window.openDetached', {
    title: 'BI 分析工作簿',
    tabKind: 'bi_dashboard',
    connectionId: '',
    workspaceId: 'bi-ws-1',
    dashboardId: 'bi-dash-1',
  }));
  assert.doesNotThrow(() => validate('window.openDetached', {
    title: 'Redis 键值浏览',
    tabKind: 'redis',
    connectionId: 'conn-redis-1',
    redisDb: 3,
  }));
  // Reject unknown tabKind, missing connectionId on connection-bound tabs, URL/HTML/script payloads, and unknown keys
  assert.throws(() => validate('window.openDetached', {
    title: '非法类型',
    tabKind: 'webview',
    connectionId: 'conn-1',
  }), code('BAD_PARAMS'));
  for (const connTab of ['overview', 'table', 'query', 'console', 'redis', 'designer', 'mongo', 'ddl', 'elasticsearch'] as const) {
    assert.throws(() => validate('window.openDetached', {
      title: `缺少连接-${connTab}`,
      tabKind: connTab,
      connectionId: '',
    }), code('BAD_PARAMS'));
  }
  for (const badTitle of [
    '   ',
    'https://evil.invalid/phish',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<svg>',
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    'bad\ntitle',
  ]) {
    assert.throws(() => validate('window.openDetached', {
      title: badTitle,
      tabKind: 'query',
      connectionId: 'conn-1',
    }), code('BAD_PARAMS'), `expected window.openDetached title ${JSON.stringify(badTitle)} to be rejected`);
  }
  assert.throws(() => validate('window.openDetached', {
    title: '合法标题',
    tabKind: 'table',
    connectionId: 'conn-1',
    objectName: '<script>evil()</script>',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('window.openDetached', {
    title: '合法标题',
    tabKind: 'table',
    connectionId: 'conn-1',
    database: 'https://evil.invalid/db',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('window.openDetached', {
    title: '合法标题',
    tabKind: 'query',
    connectionId: 'conn 1',
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('window.openDetached', {
    title: '合法标题',
    tabKind: 'redis',
    connectionId: 'conn-1',
    redisDb: 1025,
  }), code('BAD_PARAMS'));
  assert.throws(() => validate('window.openDetached', {
    title: '合法标题',
    tabKind: 'query',
    connectionId: 'conn-1',
    url: 'https://evil.invalid',
  }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('window.list', {}));
  assert.throws(() => validate('window.list', { includeHidden: true }), code('BAD_PARAMS'));

  assert.doesNotThrow(() => validate('window.focus', { windowId: 1 }));
  assert.doesNotThrow(() => validate('window.focus', { windowId: 42 }));
  assert.throws(() => validate('window.focus', { windowId: 0 }), code('BAD_PARAMS'));
  assert.throws(() => validate('window.focus', { windowId: -1 }), code('BAD_PARAMS'));
  assert.throws(() => validate('window.focus', { windowId: 1.5 }), code('BAD_PARAMS'));
  assert.throws(() => validate('window.focus', { windowId: '2' }), code('BAD_PARAMS'));
  assert.throws(() => validate('window.focus', {}), code('BAD_PARAMS'));
  assert.throws(() => validate('window.focus', { windowId: 1, extra: true }), code('BAD_PARAMS'));

  // 11. APP_LOCKED fault mapping never leaks raw core diagnostics or passwords
  const lockedFault = coreFault({
    code: 'APP_LOCKED',
    message: 'raw core message with password=SyntheticSecret123',
    retryable: false,
  }).fault;
  assert.equal(lockedFault.code, 'APP_LOCKED');
  assert.equal(lockedFault.message, '工作台已安全锁定，请先输入主密码解锁。');
  assert.ok(!lockedFault.message.includes('SyntheticSecret123'));
  assert.ok(!lockedFault.message.includes('raw core'));
});

test('Wave R4 FileGrants enforces db.workspace.exportNcx single-use consumption, allowed purposes, and multi-window scope isolation', () => fixture(async root => {
  const mainScope = {};
  const detachedScope = {};
  const grants = new FileGrants(() => 0);

  const ncxConnPath = join(root, 'connections-12.ncx');
  const ncxWsPath = join(root, 'workspace-11.ncx');
  const ncxExportPath = join(root, 'generic-export.ncx');
  const existingImportFile = join(root, 'existing.ncx');
  await writeFile(existingImportFile, '<Connections />');

  const gConn = await grants.issue(mainScope, 'dbConnExport', ncxConnPath);
  const gWs = await grants.issue(mainScope, 'dbWorkspaceExport', ncxWsPath);
  const gExport = await grants.issue(detachedScope, 'export', ncxExportPath);

  // Reject wrong purposes, raw paths, and cross-window scope theft.
  const gWrongImport = await grants.issue(mainScope, 'dbConnImport', existingImportFile);
  const gWrongData = await grants.issue(mainScope, 'dbDataExport', join(root, 'wrong-data.csv'));
  const gWrongSql = await grants.issue(mainScope, 'dbSqlSave', join(root, 'wrong-sql.sql'));
  const gWrongDownload = await grants.issue(mainScope, 'download', join(root, 'wrong-dl.ncx'));

  for (const badToken of [gWrongImport.token, gWrongData.token, gWrongSql.token, gWrongDownload.token, '/tmp/raw.ncx']) {
    await assert.rejects(
      grants.translate('db.workspace.exportNcx', { outputToken: badToken }, mainScope),
      code('DIALOG_TOKEN_INVALID'),
    );
  }
  await assert.rejects(
    grants.translate('db.workspace.exportNcx', { outputToken: gConn.token }, detachedScope),
    code('DIALOG_TOKEN_INVALID'),
  );
  await assert.rejects(
    grants.translate('db.workspace.exportNcx', { outputToken: gExport.token }, mainScope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // Revoking detachedScope only revokes detached window grants; main window grants stay usable.
  grants.revoke(detachedScope);
  await assert.rejects(
    grants.translate('db.workspace.exportNcx', { outputToken: gExport.token }, detachedScope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // All 3 allowed purposes translate and consume single-use.
  const gDetachedFresh = await grants.issue(detachedScope, 'export', ncxExportPath);
  assert.deepEqual(
    await grants.translate('db.workspace.exportNcx', {
      outputToken: gConn.token,
      connectionIds: ['conn-1'],
      includeEncryptedPasswords: true,
      navicatVersion: '12',
    }, mainScope),
    {
      outputToken: ncxConnPath,
      connectionIds: ['conn-1'],
      includeEncryptedPasswords: true,
      navicatVersion: '12',
    },
  );
  await assert.rejects(
    grants.translate('db.workspace.exportNcx', { outputToken: gConn.token }, mainScope),
    code('DIALOG_TOKEN_INVALID'),
  );

  assert.deepEqual(
    await grants.translate('db.workspace.exportNcx', {
      outputToken: gWs.token,
      navicatVersion: '11',
    }, mainScope),
    { outputToken: ncxWsPath, navicatVersion: '11' },
  );
  await assert.rejects(
    grants.translate('db.workspace.exportNcx', { outputToken: gWs.token }, mainScope),
    code('DIALOG_TOKEN_INVALID'),
  );

  assert.deepEqual(
    await grants.translate('db.workspace.exportNcx', { outputToken: gDetachedFresh.token }, detachedScope),
    { outputToken: ncxExportPath },
  );
  await assert.rejects(
    grants.translate('db.workspace.exportNcx', { outputToken: gDetachedFresh.token }, detachedScope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // Target path modified externally before translation must fail with LOCAL_PATH_CHANGED.
  const racedPath = join(root, 'raced.ncx');
  const gRaced = await grants.issue(mainScope, 'dbConnExport', racedPath);
  await writeFile(racedPath, 'unexpected external write');
  await assert.rejects(
    grants.translate('db.workspace.exportNcx', { outputToken: gRaced.token }, mainScope),
    code('LOCAL_PATH_CHANGED'),
  );
}));

test('preload buffers up to 4 early window.detachedInit events and flushes via queueMicrotask when initial subscribers attach', async () => {
  const originalMainFrame = Object.getOwnPropertyDescriptor(process, 'isMainFrame');
  type IpcListener = (_event: unknown, data: CoreEvent) => void;

  const setupPreload = async (isMainFrame: boolean): Promise<{
    exposedBridge: Bridge | undefined;
    registeredChannel: string | undefined;
    registeredListener: IpcListener | undefined;
  }> => {
    let exposedBridge: Bridge | undefined;
    let registeredChannel: string | undefined;
    let registeredListener: IpcListener | undefined;
    vi.resetModules();
    Object.defineProperty(process, 'isMainFrame', { value: isMainFrame, configurable: true });
    vi.doMock('electron', () => ({
      contextBridge: {
        exposeInMainWorld(name: string, api: Bridge) {
          assert.equal(name, 'relayDock');
          exposedBridge = api;
        },
      },
      ipcRenderer: {
        invoke: vi.fn(async () => ({ ok: true, result: {} })),
        on(channel: string, listener: IpcListener) {
          registeredChannel = channel;
          registeredListener = listener;
        },
        removeListener: vi.fn(),
      },
    }));
    await import('../preload/index');
    return { exposedBridge, registeredChannel, registeredListener };
  };

  try {
    // 1. Subframe must not attach IPC listener or expose relayDock bridge.
    const subFrame = await setupPreload(false);
    assert.equal(subFrame.exposedBridge, undefined);
    assert.equal(subFrame.registeredListener, undefined);

    // 2. Main frame buffers up to 4 early window.detachedInit events before subscribe(), ignores other/disallowed topics.
    const mainFrame = await setupPreload(true);
    const exposedBridge = mainFrame.exposedBridge;
    const registeredListener = mainFrame.registeredListener;
    assert.ok(exposedBridge, 'expected relayDock bridge to be exposed in main frame');
    assert.equal(mainFrame.registeredChannel, EVENT_CHANNEL);
    assert.ok(registeredListener, 'expected preload to register EVENT_CHANNEL listener');

    const emitFromMain = (event: CoreEvent) => registeredListener({}, event);
    emitFromMain({ v: VERSION, type: 'event', topic: 'core.status', data: { ready: true } });
    emitFromMain({ v: VERSION, type: 'event', topic: 'evil.unlisted', data: { bad: true } });
    for (let i = 1; i <= 6; i++) {
      emitFromMain({
        v: VERSION,
        type: 'event',
        topic: 'window.detachedInit',
        data: { windowId: i, title: `窗口-${i}`, tabKind: 'query', connectionId: 'conn-1' },
      });
    }

    // Multiple subscribers attaching synchronously (matching App.tsx mount effects) all receive the bounded 4 buffered events via microtask.
    const receivedByHealth: CoreEvent[] = [];
    const receivedByDetached: CoreEvent[] = [];
    const receivedByUnsubscribed: CoreEvent[] = [];

    const unsub1 = exposedBridge.subscribe((event) => {
      receivedByHealth.push(event);
      throw new Error('subscriber failure must stay isolated');
    });
    const unsubEarly = exposedBridge.subscribe((event) => {
      receivedByUnsubscribed.push(event);
    });
    const unsub2 = exposedBridge.subscribe((event) => {
      receivedByDetached.push(event);
    });
    // Unsubscribing before microtask flush prevents delivery to the removed listener.
    unsubEarly();

    // Delivery is asynchronous via queueMicrotask (not synchronous inside subscribe).
    assert.equal(receivedByHealth.length, 0);
    assert.equal(receivedByDetached.length, 0);

    await Promise.resolve();

    assert.equal(receivedByUnsubscribed.length, 0);
    assert.deepEqual(
      receivedByHealth.map(event => (event.data as { windowId: number }).windowId),
      [3, 4, 5, 6],
    );
    assert.deepEqual(
      receivedByDetached.map(event => (event.data as { windowId: number }).windowId),
      [3, 4, 5, 6],
    );

    // 3. Buffer must be cleared after flush: later subscribers do not receive old buffered events.
    const receivedByLate: CoreEvent[] = [];
    const unsubLate = exposedBridge.subscribe((event) => {
      receivedByLate.push(event);
    });
    await Promise.resolve();
    assert.equal(receivedByLate.length, 0);

    // 4. Post-flush events deliver immediately to all active subscribers.
    emitFromMain({
      v: VERSION,
      type: 'event',
      topic: 'window.detachedInit',
      data: { windowId: 7, title: '热推送窗口', tabKind: 'table', connectionId: 'conn-1' },
    });
    assert.deepEqual(
      receivedByLate.map(event => (event.data as { windowId: number }).windowId),
      [7],
    );

    unsub1();
    unsub2();
    unsubLate();
  } finally {
    vi.doUnmock('electron');
    vi.resetModules();
    if (originalMainFrame) {
      Object.defineProperty(process, 'isMainFrame', originalMainFrame);
    } else {
      Reflect.deleteProperty(process, 'isMainFrame');
    }
  }
});

test('coreFault surfaces allowlisted redacted DB diagnostics for DB_QUERY_FAILED and DB_NOT_FOUND while scrubbing secrets, paths, and Go stack traces', () => {
  // 1. Safe allowlisted DB_QUERY_FAILED diagnostics across engines are preserved with consistent prefix.
  const queryCases: readonly [string, string][] = [
    [
      "MySQL 错误 1142: SELECT command denied to user 'readonly'@'%' for table 'orders'",
      "SQL 或数据库命令执行失败：MySQL 错误 1142: SELECT command denied to user 'readonly'@'%' for table 'orders'",
    ],
    [
      'PostgreSQL [42P01]: relation "public.users" does not exist',
      'SQL 或数据库命令执行失败：PostgreSQL [42P01]: relation "public.users" does not exist',
    ],
    [
      "SQL Server 错误 208: Invalid object name 'dbo.orders'",
      "SQL 或数据库命令执行失败：SQL Server 错误 208: Invalid object name 'dbo.orders'",
    ],
    [
      'ORA-00942: table or view does not exist',
      'SQL 或数据库命令执行失败：ORA-00942: table or view does not exist',
    ],
    [
      'SQLite 错误: no such table: orders',
      'SQL 或数据库命令执行失败：SQLite 错误: no such table: orders',
    ],
    [
      'ClickHouse 执行失败：Code: 60. Table default.events does not exist',
      'SQL 或数据库命令执行失败：ClickHouse 执行失败：Code: 60. Table default.events does not exist',
    ],
    [
      'MongoDB command failed: not authorized on analytics to execute command',
      'SQL 或数据库命令执行失败：MongoDB command failed: not authorized on analytics to execute command',
    ],
    [
      "Redis ERR wrong number of arguments for 'get' command",
      "SQL 或数据库命令执行失败：Redis ERR wrong number of arguments for 'get' command",
    ],
    [
      "Error 1054 (42S22): Unknown column 'bad_col' in 'field list'",
      "SQL 或数据库命令执行失败：Error 1054 (42S22): Unknown column 'bad_col' in 'field list'",
    ],
    [
      'ERROR: permission denied for table invoices',
      'SQL 或数据库命令执行失败：ERROR: permission denied for table invoices',
    ],
    [
      'SQL logic error: no such column: missing_col (1)',
      'SQL 或数据库命令执行失败：SQL logic error: no such column: missing_col (1)',
    ],
    [
      '表 orders 缺少主键，无法执行行级更新',
      'SQL 或数据库命令执行失败：表 orders 缺少主键，无法执行行级更新',
    ],
  ];
  for (const [raw, expected] of queryCases) {
    const mapped = coreFault({ code: 'DB_QUERY_FAILED', message: raw, retryable: false }).fault;
    assert.equal(mapped.code, 'DB_QUERY_FAILED');
    assert.equal(mapped.retryable, false);
    assert.equal(mapped.message, expected);
  }

  // 2. Safe allowlisted DB_NOT_FOUND diagnostics are preserved with consistent prefix.
  const notFoundCases: readonly [string, string][] = [
    [
      'PostgreSQL 中不存在 table public.missing_orders',
      '找不到指定的数据库连接或对象：PostgreSQL 中不存在 table public.missing_orders',
    ],
    [
      'MySQL 中不存在对象 app.missing_tbl',
      '找不到指定的数据库连接或对象：MySQL 中不存在对象 app.missing_tbl',
    ],
    [
      'MySQL/MariaDB 中不存在序列 app.seq_order',
      '找不到指定的数据库连接或对象：MySQL/MariaDB 中不存在序列 app.seq_order',
    ],
    [
      '找不到对象 dbo.missing_tbl',
      '找不到指定的数据库连接或对象：找不到对象 dbo.missing_tbl',
    ],
    [
      '找不到 Oracle 对象 SCOTT.EMP',
      '找不到指定的数据库连接或对象：找不到 Oracle 对象 SCOTT.EMP',
    ],
    [
      'SQLite 中不存在 table missing_orders',
      '找不到指定的数据库连接或对象：SQLite 中不存在 table missing_orders',
    ],
    [
      'ClickHouse 中未找到对象 default.missing_events',
      '找不到指定的数据库连接或对象：ClickHouse 中未找到对象 default.missing_events',
    ],
    [
      'Redis 键 session:404 不存在或已过期',
      '找不到指定的数据库连接或对象：Redis 键 session:404 不存在或已过期',
    ],
    [
      '未在 PostgreSQL Schema public 中找到触发器 tr_missing',
      '找不到指定的数据库连接或对象：未在 PostgreSQL Schema public 中找到触发器 tr_missing',
    ],
    [
      '未获取到对象 DDL',
      '找不到指定的数据库连接或对象：未获取到对象 DDL',
    ],
  ];
  for (const [raw, expected] of notFoundCases) {
    const mapped = coreFault({ code: 'DB_NOT_FOUND', message: raw, retryable: false }).fault;
    assert.equal(mapped.code, 'DB_NOT_FOUND');
    assert.equal(mapped.message, expected);
  }

  // 3. Embedded secrets (key=value, URI credentials, bearer tokens, control-char smuggling) are ALWAYS redacted.
  const secretDiag = coreFault({
    code: 'DB_QUERY_FAILED',
    message: 'PostgreSQL [08006]: failed on postgres://admin:pw@db/app with password=s3cr3t and pas\x00sword=smuggled and Authorization: Bearer tok_live_999',
    retryable: false,
  }).fault;
  assert.ok(secretDiag.message.startsWith('SQL 或数据库命令执行失败：PostgreSQL [08006]:'));
  assert.ok(secretDiag.message.includes('postgres://[已脱敏]@db/app'));
  assert.ok(secretDiag.message.includes('password=[已脱敏]'));
  assert.ok(secretDiag.message.includes('Authorization: Bearer [已脱敏]'));
  assert.ok(!secretDiag.message.includes('admin:pw'));
  assert.ok(!secretDiag.message.includes('s3cr3t'));
  assert.ok(!secretDiag.message.includes('smuggled'));
  assert.ok(!secretDiag.message.includes('tok_live_999'));

  // 4. Embedded POSIX and Windows local/UNC paths are ALWAYS scrubbed even inside allowlisted diagnostics.
  const pathCases: readonly [string, readonly string[]][] = [
    [
      'SQLite 错误: unable to open database file /home/alice/app.db',
      ['/home/alice', 'app.db'],
    ],
    [
      "SQLite 错误: cannot read 'C:\\Users\\alice\\prod.db' or '\\\\fileserver\\share\\backup.sqlite'",
      ['C:\\Users', 'alice', 'prod.db', 'fileserver', 'backup.sqlite'],
    ],
    [
      'PostgreSQL [58P01]: could not open "/var/lib/postgresql/data/dump.csv" or D:/secret/export.sql',
      ['/var/lib', 'dump.csv', 'D:/secret', 'export.sql'],
    ],
    [
      'SQLite 错误: file:///Users/alice/private.db and /tmp/stage.db and /etc/passwd and /secret/key.db and /opt/app/x.db and /root/.my.cnf',
      ['/Users/alice', '/tmp/stage.db', '/etc/passwd', '/secret/key.db', '/opt/app', '/root/.my.cnf'],
    ],
    [
      'MySQL 错误 1290: blocked /private/var/a.sql /srv/db/b.sql /mnt/disk/c.sql /usr/local/d.sql',
      ['/private/var', '/srv/db', '/mnt/disk', '/usr/local'],
    ],
  ];
  for (const [raw, forbidden] of pathCases) {
    const mapped = coreFault({ code: 'DB_QUERY_FAILED', message: raw, retryable: false }).fault;
    assert.ok(mapped.message.startsWith('SQL 或数据库命令执行失败：'));
    assert.ok(mapped.message.includes('[路径已脱敏]'), `expected path placeholder in: ${mapped.message}`);
    for (const token of forbidden) {
      assert.ok(!mapped.message.includes(token), `path token "${token}" leaked in: ${mapped.message}`);
    }
  }

  // 5. Go stack traces and runtime internal markers are ALWAYS rejected and fall back to static message.
  const stackTraceCases: readonly string[] = [
    'SQLite 错误: goroutine 1 [running]: main.go:10',
    'MySQL 错误 1064: unexpected failure at /home/dev/backend/driver.go:42',
    'PostgreSQL [XX000]: panic: nil pointer dereference',
    'SQL Server 错误 0: runtime error: index out of range [3] with length 0',
    'ORA-00600: internal\ngoroutine 42 [running]:\nruntime/debug.Stack()',
  ];
  for (const raw of stackTraceCases) {
    const mapped = coreFault({ code: 'DB_QUERY_FAILED', message: raw, retryable: false }).fault;
    assert.equal(mapped.message, 'SQL 或数据库命令执行失败，请检查语法、对象名称及访问权限。');
    assert.ok(!mapped.message.includes('goroutine'));
    assert.ok(!mapped.message.includes('.go:'));
    assert.ok(!mapped.message.includes('panic:'));
    assert.ok(!mapped.message.includes('runtime error:'));
  }

  // 6. Non-allowlisted raw strings, empty strings, and other DB fault codes still fall back strictly to static messages.
  for (const raw of [
    '',
    '   \n\t\x00  ',
    'raw upstream /secret/path password=topsecret',
    'open /etc/passwd: permission denied',
    'dial tcp 10.0.0.5:3306: i/o timeout',
    'Error: arbitrary non-numeric error',
    'SQL 或数据库命令执行失败，请检查语法、对象名称及访问权限。',
  ]) {
    assert.equal(
      coreFault({ code: 'DB_QUERY_FAILED', message: raw, retryable: false }).fault.message,
      'SQL 或数据库命令执行失败，请检查语法、对象名称及访问权限。',
    );
  }
  assert.equal(
    coreFault({ code: 'DB_NOT_FOUND', message: '找不到指定的数据库连接或对象，请刷新列表后重试。', retryable: false }).fault.message,
    '找不到指定的数据库连接或对象，请刷新列表后重试。',
  );
  assert.equal(
    coreFault({ code: 'DB_AUTH_FAILED', message: 'MySQL 错误 1045: Access denied for user', retryable: false }).fault.message,
    '数据库身份验证失败，请检查用户名、密码或认证方式。',
  );

  // 7. Multiline diagnostics collapse whitespace cleanly and truncate at 240 chars with ellipsis.
  const multiline = coreFault({
    code: 'DB_QUERY_FAILED',
    message: 'PostgreSQL [42601]: syntax error at or near "FROM"\r\n\tLINE 1:   SELECT * FROM\x07',
    retryable: false,
  }).fault;
  assert.equal(
    multiline.message,
    'SQL 或数据库命令执行失败：PostgreSQL [42601]: syntax error at or near "FROM" LINE 1: SELECT * FROM',
  );

  const longDetail = `MySQL 错误 1064: ${'x'.repeat(300)}`;
  const truncated = coreFault({ code: 'DB_QUERY_FAILED', message: longDetail, retryable: false }).fault;
  const prefix = 'SQL 或数据库命令执行失败：';
  assert.ok(truncated.message.startsWith(prefix));
  const detailPart = truncated.message.slice(prefix.length);
  assert.ok(detailPart.length <= 240, `expected truncated detail <= 240 chars, got ${detailPart.length}`);
  assert.ok(detailPart.endsWith('…'));
});

test('downloadDirectory grants, files.download overwrite validation, and download error mappings enforce boundaries', () => fixture(async root => {
  const dirTarget = join(root, 'downloads');
  const fileTarget = join(root, 'single.txt');
  const linkTarget = join(root, 'downloads-link');
  await mkdir(dirTarget);
  await writeFile(fileTarget, 'sample');
  await symlink(dirTarget, linkTarget);

  const scope = {};
  const grants = new FileGrants(() => 0);

  // downloadDirectory accepts real directories and rejects regular files and symlinks.
  await assert.rejects(grants.issue(scope, 'downloadDirectory', fileTarget), code('LOCAL_PATH_CHANGED'));
  await assert.rejects(grants.issue(scope, 'downloadDirectory', linkTarget), code('LOCAL_PATH_CHANGED'));
  const dirGrant = await grants.issue(scope, 'downloadDirectory', dirTarget);
  assert.equal(dirGrant.name, 'downloads');
  assert.ok(!dirGrant.token.includes(dirTarget));

  // Validation for files.download accepts optional boolean overwrite and rejects invalid types/extra keys.
  assert.doesNotThrow(() => validate('files.download', { hostId: 'h1', path: '/opt/app', token: dirGrant.token }));
  assert.doesNotThrow(() => validate('files.download', { hostId: 'h1', path: '/opt/app', token: dirGrant.token, overwrite: false }));
  assert.doesNotThrow(() => validate('files.download', { hostId: 'h1', path: '/opt/app', token: dirGrant.token, overwrite: true }));
  assert.throws(() => validate('files.download', { hostId: 'h1', path: '/opt/app', token: dirGrant.token, overwrite: 'true' }), code('BAD_PARAMS'));
  assert.throws(() => validate('files.download', { hostId: 'h1', path: '/opt/app', token: dirGrant.token, extra: 1 }), code('BAD_PARAMS'));

  // Cross-purpose and cross-scope isolation for downloadDirectory grants.
  await assert.rejects(grants.translate('files.download', { hostId: 'h1', path: '/opt/app', token: dirGrant.token }, {}), code('DIALOG_TOKEN_INVALID'));
  await assert.rejects(grants.translate('files.upload', { hostId: 'h1', path: '/opt/app', token: dirGrant.token, confirmed: true }, scope), code('DIALOG_TOKEN_INVALID'));
  await assert.rejects(grants.export(scope, dirGrant.token, 'log', () => true), code('DIALOG_TOKEN_INVALID'));

  // uploadDirectory token cannot be used for files.download.
  const uploadDirGrant = await grants.issue(scope, 'uploadDirectory', dirTarget);
  await assert.rejects(grants.translate('files.download', { hostId: 'h1', path: '/opt/app', token: uploadDirGrant.token }, scope), code('DIALOG_TOKEN_INVALID'));

  // files.download translates and consumes single-use downloadDirectory and download grants.
  assert.deepEqual(
    await grants.translate('files.download', { hostId: 'h1', path: '/opt/app', token: dirGrant.token, overwrite: true }, scope),
    { hostId: 'h1', path: '/opt/app', token: dirTarget, overwrite: true },
  );
  await assert.rejects(
    grants.translate('files.download', { hostId: 'h1', path: '/opt/app', token: dirGrant.token, overwrite: true }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  const fileDownloadPath = join(root, 'saved.bin');
  const fileGrant = await grants.issue(scope, 'download', fileDownloadPath);
  assert.deepEqual(
    await grants.translate('files.download', { hostId: 'h1', path: '/opt/app.bin', token: fileGrant.token }, scope),
    { hostId: 'h1', path: '/opt/app.bin', token: fileDownloadPath },
  );
  await assert.rejects(
    grants.translate('files.download', { hostId: 'h1', path: '/opt/app.bin', token: fileGrant.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // All 12 standardized download error codes map to specific Simplified Chinese copy without leaking raw text.
  const downloadFaultCodes = [
    'FILE_LINK',
    'FILE_EXISTS',
    'FILE_NAME_CONFLICT',
    'LOCAL_DESTINATION',
    'PROTECTED_PATH',
    'DOWNLOAD_LIMIT',
    'DOWNLOAD_PARTIAL',
    'DOWNLOAD_FAILED',
    'FILE_CONFLICT',
    'NOT_REGULAR_FILE',
    'NOT_REGULAR',
    'DIRECTORY_LIMIT',
  ] as const;
  const genericFallback = '操作未完成，请检查输入、连接和访问权限。';
  const genericFileFallback = '文件操作未完成，请检查所选文件、目标路径和权限。';
  for (const faultCode of downloadFaultCodes) {
    const mapped = coreFault({ code: faultCode, message: 'raw /secret/path password=topsecret', retryable: false }).fault;
    assert.equal(mapped.code, faultCode);
    assert.ok(/\p{Script=Han}/u.test(mapped.message), `expected Chinese fault message for ${faultCode}`);
    assert.ok(!mapped.message.includes('/secret/path'), `expected raw path stripped for ${faultCode}`);
    assert.ok(!mapped.message.includes('topsecret'), `expected raw secret stripped for ${faultCode}`);
    assert.notEqual(mapped.message, genericFallback, `expected dedicated message for ${faultCode}`);
    assert.notEqual(mapped.message, genericFileFallback, `expected dedicated message for ${faultCode}`);
  }
  const sharedOperationCodes = [
    'FILE_LINK',
    'FILE_EXISTS',
    'FILE_NAME_CONFLICT',
    'LOCAL_DESTINATION',
    'PROTECTED_PATH',
    'FILE_CONFLICT',
    'NOT_REGULAR_FILE',
    'NOT_REGULAR',
    'DIRECTORY_LIMIT',
  ] as const;
  for (const faultCode of sharedOperationCodes) {
    const mapped = coreFault({ code: faultCode, message: 'raw detail', retryable: false }).fault;
    assert.ok(!mapped.message.includes('下载'), `expected operation-agnostic message for shared code ${faultCode}: ${mapped.message}`);
  }
}));

test('db.backup.inspectFile 边界校验、.nb3 文件对话框预设、非消耗令牌复用与 Navicat 备份错误映射', () => fixture(async dir => {
  const validToken = 'a'.repeat(43);
  // 1. Dialog filters expose .nb3 on both dbRestoreFile and dbSqlOpen
  const restoreExts = (openDialogOptions.dbRestoreFile.filters ?? []).flatMap(f => f.extensions);
  const sqlExts = (openDialogOptions.dbSqlOpen.filters ?? []).flatMap(f => f.extensions);
  assert.ok(restoreExts.includes('nb3'), 'expected dbRestoreFile dialog filter to include nb3');
  assert.ok(sqlExts.includes('nb3'), 'expected dbSqlOpen dialog filter to include nb3');

  // 2. Parameter validation
  assert.doesNotThrow(() => validate('db.backup.inspectFile', { fileToken: validToken }));
  assert.doesNotThrow(() => validate('db.backup.inspectFile', { fileToken: validToken, targetConnectionId: 'conn-1' }));
  assert.throws(() => validate('db.backup.inspectFile', { fileToken: '/tmp/foo.nb3' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.backup.inspectFile', { fileToken: validToken, targetConnectionId: '' }), code('BAD_PARAMS'));
  assert.throws(() => validate('db.backup.inspectFile', { fileToken: validToken, extra: true }), code('BAD_PARAMS'));

  // 3. FileGrants: db.backup.inspectFile accepts dbRestoreFile / dbSqlOpen without consuming token, rejects wrong purpose
  const nb3Path = join(dir, 'sample.nb3');
  await writeFile(nb3Path, 'placeholder-nb3');
  const grants = new FileGrants();
  const scope = {};

  const restoreGrant = await grants.issue(scope, 'dbRestoreFile', nb3Path);
  const inspected = await grants.translate('db.backup.inspectFile', { fileToken: restoreGrant.token, targetConnectionId: 'conn-1' }, scope);
  assert.equal(inspected.fileToken, nb3Path);
  // Token remains valid for subsequent db.job.validate and db.job.start
  const validated = await grants.translate('db.job.validate', {
    kind: 'restore',
    requestKey: 'rk-nb3-1',
    targetConnectionId: 'conn-1',
    sourceToken: restoreGrant.token,
    confirmed: true,
  }, scope);
  assert.equal(validated.sourceToken, nb3Path);
  const started = await grants.translate('db.job.start', {
    kind: 'restore',
    requestKey: 'rk-nb3-1',
    targetConnectionId: 'conn-1',
    sourceToken: restoreGrant.token,
    confirmed: true,
  }, scope);
  assert.equal(started.sourceToken, nb3Path);
  // Consumed after db.job.start
  await assert.rejects(
    () => grants.translate('db.backup.inspectFile', { fileToken: restoreGrant.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  const sqlGrant = await grants.issue(scope, 'dbSqlOpen', nb3Path);
  const inspectedSql = await grants.translate('db.backup.inspectFile', { fileToken: sqlGrant.token }, scope);
  assert.equal(inspectedSql.fileToken, nb3Path);

  const wrongGrant = await grants.issue(scope, 'upload', nb3Path);
  await assert.rejects(
    () => grants.translate('db.backup.inspectFile', { fileToken: wrongGrant.token }, scope),
    code('DIALOG_TOKEN_INVALID'),
  );

  // 4. Fault mappings for DB_BACKUP_* never leak raw paths or secrets
  const backupCodes = [
    'DB_BACKUP_INVALID',
    'DB_BACKUP_ENCRYPTED',
    'DB_BACKUP_ENGINE_MISMATCH',
    'DB_BACKUP_CORRUPTED',
    'DB_BACKUP_LEGACY_PSC',
  ] as const;
  for (const faultCode of backupCodes) {
    const mapped = coreFault({ code: faultCode, message: 'raw /secret/file.nb3 password=xyz', retryable: false }).fault;
    assert.equal(mapped.code, faultCode);
    assert.ok(/\p{Script=Han}/u.test(mapped.message));
    assert.ok(!mapped.message.includes('/secret/file.nb3'));
    assert.ok(!mapped.message.includes('password=xyz'));
  }
}));

test('image.hub.search / image.hub.tags validation, fault mappings, and imageSourceFile dialog filters enforce boundaries', () => {
  assert.equal(isMethod('image.hub.search'), true);
  assert.equal(isMethod('image.hub.tags'), true);

  assert.equal(
    openDialogOptions.imageSourceFile.title,
    '选择本地应用文件（.jar / .war / .go / .py / .js / .html / 二进制）',
  );
  assert.deepEqual(
    openDialogOptions.imageSourceFile.filters?.[0]?.extensions,
    ['jar', 'war', 'go', 'py', 'js', 'mjs', 'cjs', 'html', 'htm'],
  );

  // Positive cases for image.hub.search
  assert.doesNotThrow(() => validate('image.hub.search', {}));
  assert.doesNotThrow(() => validate('image.hub.search', {
    query: 'temurin',
    projectKind: 'java-jar',
    role: 'runtime',
    detectedRuntime: 'JDK 17',
    javaBuildTool: 'maven',
    javaPackaging: 'jar',
    page: 1,
    pageSize: 50,
    proxy: { mode: 'custom', httpProxy: 'http://alice@127.0.0.1:7890', noProxy: 'localhost,127.0.0.1' },
    proxyPassword: 'synthetic-password',
  }));
  assert.doesNotThrow(() => validate('image.hub.search', {
    role: 'builder',
    javaBuildTool: 'gradle',
    javaPackaging: 'war',
    page: 50,
    pageSize: 1,
  }));

  // Negative cases for image.hub.search
  for (const bad of [
    null,
    [],
    { extra: true },
    { role: 'base' },
    { projectKind: 'ruby' },
    { javaBuildTool: 'ant' },
    { javaPackaging: 'ear' },
    { query: 'a'.repeat(129) },
    { query: 'temurin\n17' },
    { query: 'temurin\x00' },
    { detectedRuntime: 'x'.repeat(257) },
    { page: 0 },
    { page: 51 },
    { page: 1.5 },
    { pageSize: 0 },
    { pageSize: 51 },
    { proxy: { mode: 'custom', httpProxy: 'http://user:pass@127.0.0.1:7890' } },
    { proxy: { mode: 'custom', httpsProxy: 'https://user:pass@127.0.0.1:7890' } },
    { proxy: { mode: 'custom', password: 'embedded-password' } },
    { proxyPassword: 'bad\npassword' },
    { proxyPassword: 'bad\x00password' },
    { proxyPassword: 'p'.repeat(4097) },
  ]) {
    assert.throws(() => validate('image.hub.search', bad), code('BAD_PARAMS'), `expected search rejection: ${JSON.stringify(bad)}`);
  }

  // Positive cases for image.hub.tags
  for (const repo of ['scratch', 'eclipse-temurin', 'library/nginx', 'azul/zulu-openjdk-alpine', 'nginxinc/nginx-unprivileged']) {
    assert.doesNotThrow(() => validate('image.hub.tags', {
      repository: repo,
      query: '17-jre',
      targetArch: 'arm64',
      page: 1,
      pageSize: 20,
      proxy: { mode: 'system' },
      proxyPassword: 'synthetic-password',
    }), `expected valid repo ${repo}`);
  }

  // Negative cases for image.hub.tags
  for (const badRepo of [
    '',
    'harbor.local:5000/a/b',
    'harbor.local/nginx',
    '../foo',
    'nginx:1.25',
    'nginx@sha256:abc',
    '/nginx',
    'nginx/',
    'a/b/c',
    'eclipse temurin',
    'eclipse?temurin',
    'eclipse#temurin',
    'eclipse\\temurin',
    'eclipse\ntemurin',
    'a'.repeat(257),
  ]) {
    assert.throws(() => validate('image.hub.tags', { repository: badRepo }), code('BAD_PARAMS'), `expected repo rejection: ${JSON.stringify(badRepo)}`);
  }
  for (const bad of [
    {},
    { repository: 'eclipse-temurin', extra: 1 },
    { repository: 'eclipse-temurin', targetArch: '386' },
    { repository: 'eclipse-temurin', query: '17\r\n' },
    { repository: 'eclipse-temurin', page: 0 },
    { repository: 'eclipse-temurin', page: 51 },
    { repository: 'eclipse-temurin', pageSize: 0 },
    { repository: 'eclipse-temurin', pageSize: 51 },
    { repository: 'eclipse-temurin', proxy: { mode: 'custom', httpProxy: 'http://user:pass@127.0.0.1:7890' } },
    { repository: 'eclipse-temurin', proxy: { mode: 'custom', proxyPassword: 'nested' } },
    { repository: 'eclipse-temurin', proxyPassword: 'bad\x7fpass' },
  ]) {
    assert.throws(() => validate('image.hub.tags', bad), code('BAD_PARAMS'), `expected tags rejection: ${JSON.stringify(bad)}`);
  }

  // Fault mappings for Docker Hub codes
  const hubFaultCases: readonly [string, string][] = [
    ['IMAGE_HUB_UNAVAILABLE', '无法连接 Docker Hub 查询镜像目录或标签，请检查网络连接、代理设置后重试。'],
    ['IMAGE_HUB_INVALID_REPO', 'Docker Hub 仓库名称格式无效，请输入官方镜像名（如 eclipse-temurin）或 命名空间/仓库名（如 azul/zulu-openjdk-alpine）。'],
  ];
  for (const [faultCode, expected] of hubFaultCases) {
    const mapped = coreFault({ code: faultCode, message: 'raw upstream password=secret /tmp/x', retryable: true }).fault;
    assert.equal(mapped.code, faultCode);
    assert.equal(mapped.message, expected);
    assert.equal(mapped.retryable, true);
    assert.ok(!mapped.message.includes('secret'));
    assert.ok(!mapped.message.includes('/tmp/x'));
  }
});
