// @vitest-environment node
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'vitest';
import { MAX_FRAME, VERSION } from '@relaydock/protocol';
import { BridgeError, coreFault } from './faults';
import { parseMacPlistFilenames, parseUriList, parseUtf16PathBuffer } from './clipboard-files';
import { FileGrants, redactExport } from './file-grants';
import { corePaths, rendererRequestAllowed, userDataPath } from './paths';
import { FrameReader, encodeRequest } from './protocol';
import type { CoreFrame } from './protocol';
import { isMethod, isSessionPermissionAllowed, validate } from './validation';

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
