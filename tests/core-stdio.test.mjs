import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { corePath, root } from '../scripts/build-core.mjs';

test('真实 Go 进程通过标准流处理握手、目录、设置与本机样本库', {timeout:25000}, async()=>{
  const data=await mkdtemp(join(tmpdir(),'relaydock-core-smoke-'));
  const child=spawn(corePath(), ['-data',data,'-resources',resolve(root,'resources')],{stdio:['pipe','pipe','pipe'],windowsHide:true});
  const exited=once(child,'exit');
  child.stderr.resume();
  child.stdin.on('error',()=>{});
  const reader=createInterface({input:child.stdout});
  const stream=reader[Symbol.asyncIterator]();
  let serial=0;
  async function frame(method,params={},v=1){
    const id=`test-${++serial}`;
    child.stdin.write(JSON.stringify({v,type:'request',id,method,params})+'\n');
    for(;;){
      const {done,value}=await stream.next(); assert.equal(done,false,'Go 核心提前退出');
      const message=JSON.parse(value);
      if(message.type==='event')continue;
      assert.equal(message.id,id);assert.equal(message.type,'response');return message;
    }
  }
  async function call(method,params){const result=await frame(method,params);assert.equal(result.ok,true,`调用 ${method} 失败：${result.error?.code}`);return result.result;}
  const kill=setTimeout(()=>child.kill(),18000); kill.unref();
  try {
    assert.equal((await frame('host.list')).error.code,'HANDSHAKE_REQUIRED');
    assert.equal((await frame('hello',{supported:[2]},2)).error.code,'VERSION_MISMATCH');
    const hello=await call('hello',{supported:[1]}); assert.equal(hello.selected,1); assert.match(hello.version,/^\d+\.\d+\.\d+/);
    assert.ok(hello.capabilities.includes('image.build'));
    assert.ok(hello.capabilities.includes('image.deploy'));
    assert.ok(hello.capabilities.includes('resources.remote'));
    assert.deepEqual(await call('host.list'),[]);
    const catalog=await call('catalog.list'); assert.equal(catalog.length,13); assert.ok(catalog.some(app=>app.id==='mosquitto')); assert.ok(catalog.some(app=>app.id==='docker'));
    assert.deepEqual(await call('resource.list'),[]);
    assert.deepEqual(await call('resource.download.list'),[]);
    assert.equal((await frame('resource.delete',{id:'a'.repeat(64),confirmed:true})).error.code,'RESOURCE_NOT_FOUND');
    assert.deepEqual(await call('operation.list',{limit:4}),[]);
    assert.deepEqual(await call('image.task.list',{limit:4}),[]);
    const imgProfile=await call('image.profile.save',{id:'',name:'合成镜像方案',description:'stdio 冒烟测试',lastSourceName:'demo.jar',spec:{projectKind:'java-jar',imageName:'demo/smoke',imageTag:'1.0.0',targetArch:'arm64',engineMode:'local',archiveFormat:'tar.gz',port:8080}});
    assert.ok(imgProfile.id); assert.ok((await call('image.profile.list')).some(x=>x.id===imgProfile.id));
    const imgPreview=await call('image.preview',{spec:imgProfile.spec});
    assert.ok(imgPreview.dockerfile.includes('eclipse-temurin'));
    assert.ok(imgPreview.dockerCompose.includes('demo/smoke:1.0.0'));
    assert.equal((await call('image.profile.delete',{id:imgProfile.id})).ok,true);
    const settings=await call('settings.get'); assert.ok(['dark','light','system'].includes(settings.theme));
    const settingKeys=['theme','connectionTimeoutSeconds','retryCount','retryIntervalSeconds','maxConcurrentHosts','repositoryUrl','updateCheckUrl','proxyUrl','resourceIndexUrl','cacheLimitMiB'];
    const allowed=Object.fromEntries(settingKeys.map(k=>[k,settings[k]]));
    const saved=await call('settings.save',{...allowed,theme:'light',resourceIndexUrl:'https://mirror.example.invalid/resources'});
    assert.equal(saved.theme,'light');
    assert.equal(saved.resourceIndexUrl,'https://mirror.example.invalid/resources');
    const custom=await call('custom.save', {id:'',name:'合成部署定义',kind:'CUSTOM',description:'本机测试，不运行',directory:'/tmp/demo',frontendDirectory:'',configPath:'',startCommand:'',stopCommand:'',statusCommand:'',logsPath:'',enabled:true});
    assert.ok(custom.id); assert.ok((await call('custom.list')).some(x=>x.id===custom.id));
    assert.equal((await call('custom.delete',{id:custom.id})).ok,true);
    assert.equal((await frame('unknown.experimental')).error.code,'UNKNOWN_METHOD');
    child.stdin.end();
    assert.deepEqual(await exited,[0,null]);
  } finally {
    clearTimeout(kill);
    if(child.exitCode===null && !child.killed){child.kill();await exited.catch(()=>{});}
    reader.close();
    await rm(data,{recursive:true,force:true,maxRetries:3});
  }
});
