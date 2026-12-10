import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { corePath, root } from '../scripts/build-core.mjs';

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

async function createSyntheticBundle(parentDir, dirName, meta, fileName, payload) {
  const dir = join(parentDir, dirName);
  await mkdir(dir, { recursive: true });
  const data = Buffer.from(payload, 'utf8');
  await writeFile(join(dir, fileName), data);
  const manifest = {
    schema: 1,
    ...meta,
    entrypoint: fileName,
    files: [{
      path: fileName,
      size: data.byteLength,
      sha256: sha256(data),
      dependencies: [],
    }],
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  await writeFile(join(dir, 'manifest.json'), manifestText, 'utf8');
  return { dir, manifestDigest: sha256(Buffer.from(manifestText, 'utf8')) };
}

test('publish-offline-resources 打包生成 .zip 与索引，拒绝 LFS 指针与客户端标签，且可被真实 Go 核心下载入库', { timeout: 30000 }, async () => {
  const work = await mkdtemp(join(tmpdir(), 'relaydock-pack-test-'));
  const src = join(work, 'src');
  const out = join(work, 'out');
  const lfsSrc = join(work, 'lfs-src');
  const script = resolve(root, 'scripts', 'publish-offline-resources.mjs');

  try {
    const b1 = await createSyntheticBundle(
      src,
      'traefik-3.6.13-ubuntu24.04-amd64',
      { appId: 'traefik', version: '3.6.13', os: 'ubuntu', osVersion: '24.04', arch: 'amd64', source: 'synthetic-traefik' },
      'traefik_v3.6.13_linux_amd64.tar.gz',
      'synthetic-traefik-v1-payload',
    );
    const b2 = await createSyntheticBundle(
      src,
      'consul-1.22.6-centos7-arm64',
      { appId: 'consul', version: '1.22.6', os: 'centos', osVersion: '7', arch: 'arm64', source: 'synthetic-consul' },
      'consul_1.22.6_linux_arm64.zip',
      'synthetic-consul-v1-payload',
    );

    // 1. Package both bundles
    const pack = spawnSync(process.execPath, [script, '--source-dir', src, '--out-dir', out, '--release-tag', 'resources-v1'], { encoding: 'utf8' });
    assert.equal(pack.status, 0, pack.stderr);

    const index = JSON.parse(await readFile(join(out, 'resources-index.json'), 'utf8'));
    assert.equal(index.schema, 1);
    assert.equal(index.releaseTag, 'resources-v1');
    assert.equal(index.bundles.length, 2);
    const traefikEntry = index.bundles.find(b => b.key === 'traefik-3.6.13-ubuntu24.04-amd64');
    assert.equal(traefikEntry.manifestDigest, b1.manifestDigest);
    assert.equal(traefikEntry.url, 'traefik-3.6.13-ubuntu24.04-amd64.zip');
    const sums = await readFile(join(out, 'SHA256SUMS.txt'), 'utf8');
    assert.ok(sums.includes(`${traefikEntry.archiveSha256}  traefik-3.6.13-ubuntu24.04-amd64.zip`));
    const md = await readFile(join(out, 'DOWNLOADS.md'), 'utf8');
    assert.ok(md.includes('traefik-3.6.13-ubuntu24.04-amd64.zip'));

    // 2. Reject Git LFS pointers and client vX.Y.Z tags
    await createSyntheticBundle(
      lfsSrc,
      'traefik-3.6.13-ubuntu24.04-amd64',
      { appId: 'traefik', version: '3.6.13', os: 'ubuntu', osVersion: '24.04', arch: 'amd64', source: 'synthetic-lfs' },
      'traefik_v3.6.13_linux_amd64.tar.gz',
      'version https://git-lfs.github.com/spec/v1\noid sha256:' + '0'.repeat(64) + '\nsize 100\n',
    );
    const lfsRun = spawnSync(process.execPath, [script, '--source-dir', lfsSrc, '--out-dir', join(work, 'lfs-out')], { encoding: 'utf8' });
    assert.notEqual(lfsRun.status, 0);
    assert.match(lfsRun.stderr, /Git LFS 指针/u);

    const badTag = spawnSync(process.execPath, [script, '--source-dir', src, '--out-dir', out, '--release-tag', 'v0.1.12'], { encoding: 'utf8' });
    assert.notEqual(badTag.status, 0);
    assert.match(badTag.stderr, /客户端版本号格式/u);

    // 3. Serve out-dir over loopback HTTP and drive the real Go core binary end-to-end
    const server = createServer(async (req, res) => {
      const name = (req.url ?? '/').replace(/^\/+/u, '');
      if (!name || name.includes('..') || name.includes('/')) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      try {
        const body = await readFile(join(out, name));
        res.writeHead(200, { 'Content-Length': String(body.byteLength) });
        res.end(body);
      } catch {
        res.writeHead(404);
        res.end('not found');
      }
    });
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const { port } = server.address();

    const dataDir = join(work, 'core-data');
    const child = spawn(corePath(), ['-data', dataDir, '-resources', resolve(root, 'resources')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const exited = once(child, 'exit');
    child.stderr.resume();
    const rl = createInterface({ input: child.stdout });
    const stream = rl[Symbol.asyncIterator]();
    let seq = 0;

    async function call(method, params = {}) {
      const id = `pack-${++seq}`;
      child.stdin.write(`${JSON.stringify({ v: 1, type: 'request', id, method, params })}\n`);
      for (;;) {
        const { done, value } = await stream.next();
        assert.equal(done, false, 'Go 核心提前退出');
        const msg = JSON.parse(value);
        if (msg.type === 'event') continue;
        assert.equal(msg.id, id);
        assert.equal(msg.ok, true, `${method} 失败：${msg.error?.code} ${msg.error?.message}`);
        return msg.result;
      }
    }

    try {
      await call('hello', { supported: [1] });
      const curSettings = await call('settings.get');
      const keys = ['theme', 'connectionTimeoutSeconds', 'retryCount', 'retryIntervalSeconds', 'maxConcurrentHosts', 'repositoryUrl', 'updateCheckUrl', 'proxyUrl', 'cacheLimitMiB'];
      const baseSettings = Object.fromEntries(keys.map(k => [k, curSettings[k]]));
      await call('settings.save', { ...baseSettings, resourceIndexUrl: `http://127.0.0.1:${port}` });

      const remote = await call('resource.remote.list', { forceRefresh: true });
      assert.equal(remote.bundles.length, 2);
      assert.equal(remote.bundles.find(b => b.key === 'traefik-3.6.13-ubuntu24.04-amd64').status, 'not_downloaded');

      // Download traefik over HTTP from generated static site
      const dlStart = await call('resource.download.start', { keys: ['traefik-3.6.13-ubuntu24.04-amd64'], replaceOld: true });
      const dlId = dlStart.tasks[0].id;
      let finalTask;
      for (let i = 0; i < 60; i++) {
        const list = await call('resource.download.list');
        finalTask = list.find(t => t.id === dlId);
        if (finalTask && ['succeeded', 'failed', 'cancelled'].includes(finalTask.state)) break;
        await new Promise(r => setTimeout(r, 50));
      }
      assert.equal(finalTask?.state, 'succeeded', JSON.stringify(finalTask));

      // Verify local archive inspect & import on consul .zip directly
      const consulZip = join(out, 'consul-1.22.6-centos7-arm64.zip');
      const inspected = await call('resource.inspect', { token: consulZip });
      assert.equal(inspected.digest, b2.manifestDigest);
      const imported = await call('resource.import', { token: consulZip, digest: inspected.digest });
      assert.equal(imported.digest, b2.manifestDigest);

      const cached = await call('resource.list');
      assert.equal(cached.length, 2);

      const remoteAfter = await call('resource.remote.list', { forceRefresh: false });
      assert.ok(remoteAfter.bundles.every(b => b.status === 'up_to_date'));

      child.stdin.end();
      assert.deepEqual(await exited, [0, null]);
    } finally {
      if (child.exitCode === null && !child.killed) {
        child.kill();
        await exited.catch(() => undefined);
      }
      rl.close();
      await new Promise(resolveClose => server.close(resolveClose));
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
