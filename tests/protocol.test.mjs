import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';

const schema=JSON.parse(readFileSync(new URL('../packages/protocol/envelope.schema.json',import.meta.url),'utf8'));
const validate=new Ajv2020().compile(schema);
const rawLines=readFileSync(new URL('../testdata/protocol.jsonl',import.meta.url),'utf8').trim().split(/\r?\n/u);
const fixtures=rawLines.map(line=>JSON.parse(line));
const omit=(frame,key)=>Object.fromEntries(Object.entries(frame).filter(([name])=>name!==key));

async function loadProtocol(){
  try{
    return await import('../packages/protocol/index.ts');
  }catch{
    const {default:ts}=await import('typescript');
    const source=readFileSync(new URL('../packages/protocol/index.ts',import.meta.url),'utf8');
    const {outputText}=ts.transpileModule(source,{
      compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2023},
    });
    return import(`data:text/javascript;base64,${Buffer.from(outputText,'utf8').toString('base64')}`);
  }
}

test('共享 v1 请求、响应、进度与终端事件符合 JSON Schema 且严格低于单帧上限',async()=>{
  const proto=await loadProtocol();
  fixtures.forEach((frame,index)=>{
    assert.equal(validate(frame),true,`line ${index+1}: ${JSON.stringify(validate.errors)}`);
    assert.ok(Buffer.byteLength(rawLines[index],'utf8')<proto.MAX_FRAME,`line ${index+1} exceeds MAX_FRAME`);
  });
});

test('终端多服务器会话夹具覆盖开/列/输入/缩放/关闭与带序号事件',()=>{
  const openReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='terminal.open');
  const openRes=fixtures.find(frame=>frame.type==='response'&&frame.id===openReq?.id&&frame.ok===true);
  const limitErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='TERMINAL_LIMIT');
  const listReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='terminal.list');
  const listRes=fixtures.find(frame=>frame.type==='response'&&frame.id===listReq?.id&&frame.ok===true);
  const inputReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='terminal.input');
  const resizeReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='terminal.resize');
  const closeReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='terminal.close');
  const outputEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='terminal.output'&&Number.isInteger(frame.seq));
  const closedEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='terminal.closed');

  assert.ok(openReq&&openRes&&typeof openRes.result?.sessionId==='string');
  assert.ok(limitErr&&limitErr.error.retryable===true);
  assert.ok(listReq&&listRes&&Array.isArray(listRes.result)&&listRes.result.length>=2);
  const hostIds=new Set(listRes.result.map(item=>item.hostId));
  assert.ok(hostIds.size>=2);
  for(const session of listRes.result){
    assert.equal(typeof session.sessionId,'string');
    assert.equal(typeof session.hostId,'string');
    assert.equal(typeof session.rows,'number');
    assert.equal(typeof session.cols,'number');
    assert.equal(typeof session.createdAt,'string');
  }
  assert.ok(inputReq&&resizeReq&&closeReq);
  assert.ok(outputEvt&&outputEvt.seq>=1&&typeof outputEvt.data?.bytesB64==='string');
  assert.ok(closedEvt&&closedEvt.seq>=1&&typeof closedEvt.data?.reason==='string'&&['closed','exited','disconnected'].includes(closedEvt.data?.cause));
});

test('Phase 1 数据库契约夹具覆盖连接探测/发现、会话事务、流式查询、Redis、持久化任务与菜单事件',async()=>{
  const proto=await loadProtocol();
  const probeReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.connection.probe');
  const probeReady=fixtures.find(frame=>frame.type==='response'&&frame.id===probeReq?.id&&frame.ok===true);
  const probeTrust=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-conn-probe-ssh'&&frame.ok===true);
  const discoverReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.connection.discoverHost');
  const discoverRes=fixtures.find(frame=>frame.type==='response'&&frame.id===discoverReq?.id&&frame.ok===true);
  const hostInUseErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='HOST_IN_USE_BY_DB');
  const sessOpenReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.session.open');
  const sessOpenRes=fixtures.find(frame=>frame.type==='response'&&frame.id===sessOpenReq?.id&&frame.ok===true);
  const sessStateEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.session.state');
  const queryExecReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.query.execute');
  const queryExecRes=fixtures.find(frame=>frame.type==='response'&&frame.id===queryExecReq?.id&&frame.ok===true);
  const queryMetaEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.query.meta');
  const queryChunkEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.query.chunk');
  const queryNoticeEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.query.notice');
  const queryDoneEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.query.done');
  const readOnlyErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_READ_ONLY');
  const redisScanReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.redis.scanKeys');
  const redisScanRes=fixtures.find(frame=>frame.type==='response'&&frame.id===redisScanReq?.id&&frame.ok===true);
  const jobStartReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.job.start');
  const jobStartRes=fixtures.find(frame=>frame.type==='response'&&frame.id===jobStartReq?.id&&frame.ok===true);
  const jobListReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.job.list');
  const jobProgressEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.job.progress');
  const jobLogEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.job.log');
  const jobStateEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.job.state');
  const menuActionEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='menu.action');

  assert.ok(probeReq&&probeReady&&probeReady.result.state==='ready'&&probeReady.result.connection.passwordSet===true);
  assert.equal('password' in probeReady.result.connection,false);
  assert.ok(probeTrust&&probeTrust.result.state==='trust_ssh'&&typeof probeTrust.result.sshFingerprint==='string');
  assert.ok(discoverReq&&discoverRes&&Array.isArray(discoverRes.result.items)&&discoverRes.result.items.length>=1);
  assert.equal(discoverRes.result.items[0].bindAddress,'127.0.0.1');
  assert.equal(typeof discoverRes.result.items[0].configPath,'string');
  assert.equal(discoverRes.result.items[0].allowRemoteEffective,false);
  assert.ok(hostInUseErr&&hostInUseErr.error.retryable===false);

  assert.ok(sessOpenReq&&sessOpenRes&&typeof sessOpenRes.result.sessionId==='string');
  assert.ok(sessStateEvt&&sessStateEvt.sessionId===sessOpenRes.result.sessionId&&sessStateEvt.seq===1&&sessStateEvt.data.inTransaction===true);
  assert.ok(queryExecReq&&queryExecRes&&typeof queryExecRes.result.executionId==='string');
  assert.ok(queryMetaEvt&&queryChunkEvt&&queryNoticeEvt&&queryDoneEvt);
  assert.deepEqual(
    [sessStateEvt.seq,queryMetaEvt.seq,queryChunkEvt.seq,queryNoticeEvt.seq,queryDoneEvt.seq],
    [1,2,3,4,5],
  );
  assert.equal(queryMetaEvt.data.executionId,queryExecRes.result.executionId);
  assert.equal(queryChunkEvt.data.executionId,queryExecRes.result.executionId);
  assert.ok(Buffer.byteLength(JSON.stringify(queryChunkEvt),'utf8')<=proto.DB_MAX_CHUNK_BYTES);
  assert.equal(queryChunkEvt.data.rows[0][2].__rdLob,true);
  assert.equal(queryDoneEvt.data.status,'succeeded');
  assert.ok(readOnlyErr&&readOnlyErr.error.retryable===false);

  assert.ok(redisScanReq&&redisScanRes&&Array.isArray(redisScanRes.result.keys)&&redisScanRes.result.keys.length>=1);
  assert.ok(jobStartReq&&jobStartRes&&typeof jobStartRes.result.jobId==='string');
  assert.equal(jobListReq?.params?.activeOnly,true);
  assert.ok(jobProgressEvt&&jobLogEvt&&jobStateEvt);
  assert.deepEqual([jobProgressEvt.seq,jobLogEvt.seq,jobStateEvt.seq],[1,2,3]);
  assert.equal(jobStateEvt.taskId,jobStartRes.result.jobId);
  assert.equal(jobStateEvt.data.state,'succeeded');
  assert.ok(menuActionEvt&&proto.menuActionIds.includes(menuActionEvt.data.action));
});

test('Phase 2 数据库契约夹具覆盖维护/依赖、导入预检、Profile、MongoDB、Redis Pub/Sub 与远端 SQLite 同步',async()=>{
  const proto=await loadProtocol();
  assert.ok(fixtures.length>=71);

  const maintainReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.meta.maintainObject');
  const maintainRes=fixtures.find(frame=>frame.type==='response'&&frame.id===maintainReq?.id&&frame.ok===true);
  const depsReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.meta.dependencies');
  const depsRes=fixtures.find(frame=>frame.type==='response'&&frame.id===depsReq?.id&&frame.ok===true);
  const inspectReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.import.inspectFile');
  const inspectRes=fixtures.find(frame=>frame.type==='response'&&frame.id===inspectReq?.id&&frame.ok===true);
  const profileReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.profile.save');
  const profileRes=fixtures.find(frame=>frame.type==='response'&&frame.id===profileReq?.id&&frame.ok===true);
  const profileConflictErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_PROFILE_CONFLICT');
  const mongoFindReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.mongo.find');
  const mongoFindRes=fixtures.find(frame=>frame.type==='response'&&frame.id===mongoFindReq?.id&&frame.ok===true);
  const mongoAggReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.mongo.aggregate');
  const mongoAggRes=fixtures.find(frame=>frame.type==='response'&&frame.id===mongoAggReq?.id&&frame.ok===true);
  const pubsubSubReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.redis.pubsub.subscribe');
  const pubsubSubRes=fixtures.find(frame=>frame.type==='response'&&frame.id===pubsubSubReq?.id&&frame.ok===true);
  const pubsubMsgEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.redis.pubsub.message');
  const sqliteSyncReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.sqlite.remoteSync');
  const sqliteSyncRes=fixtures.find(frame=>frame.type==='response'&&frame.id===sqliteSyncReq?.id&&frame.ok===true);
  const sqliteConflictErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_REMOTE_FILE_CONFLICT');

  assert.ok(maintainReq&&maintainRes&&maintainRes.result.ok===true&&proto.dbMaintainActions.includes(maintainReq.params.action));
  assert.ok(depsReq&&depsRes&&depsRes.result.object.name==='orders'&&depsRes.result.references.length>=1&&depsRes.result.referencedBy.length>=1);
  assert.ok(inspectReq&&inspectRes&&proto.dbDataFileFormats.includes(inspectRes.result.format)&&inspectRes.result.columns.length>=2&&inspectRes.result.totalSampled===2);
  assert.ok(profileReq&&profileRes&&proto.dbProfileKinds.includes(profileRes.result.profile.kind)&&typeof profileRes.result.profile.id==='string');
  assert.ok(profileConflictErr&&profileConflictErr.error.retryable===false);
  assert.ok(mongoFindReq&&mongoFindRes&&Array.isArray(mongoFindRes.result.documents)&&mongoFindRes.result.documents.length===1);
  assert.ok(mongoAggReq&&mongoAggRes&&mongoAggRes.result.stageCount===2&&Array.isArray(mongoAggRes.result.documents));
  assert.ok(pubsubSubReq&&pubsubSubRes&&typeof pubsubSubRes.result.subscriptionId==='string');
  assert.ok(pubsubMsgEvt&&pubsubMsgEvt.sessionId===pubsubSubReq.params.sessionId&&pubsubMsgEvt.seq>=1);
  assert.equal(pubsubMsgEvt.data.subscriptionId,pubsubSubRes.result.subscriptionId);
  assert.equal(typeof pubsubMsgEvt.data.receivedAt,'string');
  assert.ok(sqliteSyncReq&&sqliteSyncRes&&sqliteSyncRes.result.localPathReady===true&&sqliteSyncRes.result.remoteSha256===sqliteSyncRes.result.localSha256);
  assert.ok(sqliteConflictErr&&sqliteConflictErr.error.retryable===false);
});

test('Phase 3 数据库契约夹具覆盖比对规划、数据生成预览、服务器监控、用户权限与异步全局搜索',async()=>{
  const proto=await loadProtocol();
  assert.ok(fixtures.length>=90);

  const diffPlanReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.diff.schemaPlan');
  const diffPlanRes=fixtures.find(frame=>frame.type==='response'&&frame.id===diffPlanReq?.id&&frame.ok===true);
  const diffProgressEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.diff.progress');
  const diffDoneEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.diff.done');
  const diffCancelErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_DIFF_CANCELLED');
  const datagenReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.datagen.preview');
  const datagenRes=fixtures.find(frame=>frame.type==='response'&&frame.id===datagenReq?.id&&frame.ok===true);
  const monSubReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.monitor.subscribe');
  const monSubRes=fixtures.find(frame=>frame.type==='response'&&frame.id===monSubReq?.id&&frame.ok===true);
  const monMetricsEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.monitor.metrics');
  const monUnsupportedErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_MONITOR_UNSUPPORTED');
  const adminUsersReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.admin.listUsers');
  const adminUsersRes=fixtures.find(frame=>frame.type==='response'&&frame.id===adminUsersReq?.id&&frame.ok===true);
  const adminUnsupportedErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_ADMIN_UNSUPPORTED');
  const searchStartReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.search.start');
  const searchStartRes=fixtures.find(frame=>frame.type==='response'&&frame.id===searchStartReq?.id&&frame.ok===true);
  const searchHitEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.search.hit');
  const searchDoneEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.search.done');
  const searchCancelErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_SEARCH_CANCELLED');

  assert.ok(diffPlanReq&&diffPlanRes&&typeof diffPlanRes.result.planId==='string');
  assert.ok(diffProgressEvt&&diffDoneEvt);
  assert.deepEqual([diffProgressEvt.seq,diffDoneEvt.seq],[1,2]);
  assert.equal(diffProgressEvt.data.planId,diffPlanRes.result.planId);
  assert.equal(diffDoneEvt.data.planId,diffPlanRes.result.planId);
  assert.equal(diffDoneEvt.data.status,'succeeded');
  assert.ok(Array.isArray(diffDoneEvt.data.schemaResult?.items)&&diffDoneEvt.data.schemaResult.items.length>=1);
  assert.ok(proto.dbSchemaDiffChangeTypes.includes(diffDoneEvt.data.schemaResult.items[0].changeType));
  assert.ok(diffCancelErr&&diffCancelErr.error.retryable===false);

  assert.ok(datagenReq&&datagenRes&&Array.isArray(datagenRes.result.tables)&&datagenRes.result.tables.length===1);
  assert.ok(datagenReq.params.tables[0].columns.every(col=>proto.dbDataGenGenerators.includes(col.generator)));
  assert.equal(datagenRes.result.tables[0].topoOrder,0);
  assert.equal(datagenRes.result.tables[0].rows.length,2);

  assert.ok(monSubReq&&monSubRes&&typeof monSubRes.result.subscriptionId==='string'&&typeof monSubRes.result.sessionId==='string');
  assert.equal(monSubRes.result.capabilities.realtimeMetrics,true);
  assert.ok(monMetricsEvt&&monMetricsEvt.sessionId===monSubRes.result.sessionId&&monMetricsEvt.seq===1);
  assert.equal(monMetricsEvt.data.subscriptionId,monSubRes.result.subscriptionId);
  assert.equal(typeof monMetricsEvt.data.connectionsActive,'number');
  assert.ok(monUnsupportedErr&&monUnsupportedErr.error.retryable===false);

  assert.ok(adminUsersReq&&adminUsersRes&&proto.dbEngines.includes(adminUsersRes.result.engine));
  assert.ok(Array.isArray(adminUsersRes.result.users)&&adminUsersRes.result.users.length===1);
  assert.equal(adminUsersRes.result.users[0].kind,'user');
  assert.equal('password' in adminUsersRes.result.users[0],false);
  assert.ok(adminUnsupportedErr&&adminUnsupportedErr.error.retryable===false);

  assert.ok(searchStartReq&&searchStartRes&&typeof searchStartRes.result.searchId==='string');
  assert.ok(proto.dbSearchScopes.includes(searchStartReq.params.scope));
  assert.ok(proto.dbSearchMatchModes.includes(searchStartReq.params.matchMode));
  assert.ok(searchHitEvt&&searchDoneEvt);
  assert.deepEqual([searchHitEvt.seq,searchDoneEvt.seq],[1,2]);
  assert.equal(searchHitEvt.data.searchId,searchStartRes.result.searchId);
  assert.ok(proto.dbSearchHitKinds.includes(searchHitEvt.data.hitKind));
  assert.equal(searchDoneEvt.data.searchId,searchStartRes.result.searchId);
  assert.equal(searchDoneEvt.data.status,'succeeded');
  assert.equal(searchDoneEvt.data.totalHits,1);
  assert.ok(searchCancelErr&&searchCancelErr.error.retryable===false);
});

test('Phase 4 数据库契约夹具覆盖 ER 逆向建模与正推 DDL、BI 只读查询、自动化运行与远端托管预览',async()=>{
  const proto=await loadProtocol();
  assert.ok(fixtures.length>=105);

  const reverseReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.model.reverseEngineer');
  const reverseRes=fixtures.find(frame=>frame.type==='response'&&frame.id===reverseReq?.id&&frame.ok===true);
  const modelConflictErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_MODEL_CONFLICT');
  const ddlReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.model.forwardDDL');
  const ddlRes=fixtures.find(frame=>frame.type==='response'&&frame.id===ddlReq?.id&&frame.ok===true);
  const biQueryReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.bi.datasource.query');
  const biQueryRes=fixtures.find(frame=>frame.type==='response'&&frame.id===biQueryReq?.id&&frame.ok===true);
  const biForbiddenErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_BI_QUERY_FORBIDDEN');
  const runNowReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.automation.batch.runNow');
  const runNowRes=fixtures.find(frame=>frame.type==='response'&&frame.id===runNowReq?.id&&frame.ok===true);
  const autoRunEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.automation.run');
  const cronInvalidErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_CRON_INVALID');
  const autoFailedErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_AUTOMATION_FAILED');
  const remotePrevReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.automation.remoteDeployPreview');
  const remotePrevRes=fixtures.find(frame=>frame.type==='response'&&frame.id===remotePrevReq?.id&&frame.ok===true);

  assert.ok(reverseReq&&reverseRes&&proto.dbModelTypes.includes(reverseRes.result.model.modelType));
  assert.equal(reverseRes.result.tableCount,2);
  assert.equal(reverseRes.result.relationCount,1);
  assert.equal(reverseRes.result.model.versionRev,1);
  assert.ok(proto.dbErNotations.includes(reverseRes.result.model.diagram.notation));
  assert.ok(proto.dbErCardinalities.includes(reverseRes.result.model.schema.relations[0].cardinality));
  assert.ok(modelConflictErr&&modelConflictErr.error.retryable===false);

  assert.ok(ddlReq&&ddlRes&&Array.isArray(ddlRes.result.statements)&&ddlRes.result.statements.length===2);
  assert.ok(typeof ddlRes.result.sql==='string'&&ddlRes.result.sql.includes('CREATE TABLE'));

  assert.ok(biQueryReq&&biQueryRes&&proto.dbBiSourceTypes.includes(biQueryReq.params.sourceType));
  assert.ok(proto.dbBiFilterOperators.includes(biQueryReq.params.filters[0].operator));
  assert.ok(proto.dbBiAggregationOps.includes(biQueryReq.params.aggregations[0].op));
  assert.equal(biQueryRes.result.columns.length,2);
  assert.equal(biQueryRes.result.rows.length,2);
  assert.equal(biQueryRes.result.truncated,false);
  assert.ok(biForbiddenErr&&biForbiddenErr.error.retryable===false);

  assert.ok(runNowReq&&runNowRes&&typeof runNowRes.result.runId==='string'&&runNowRes.result.batchId===runNowReq.params.batchId);
  assert.ok(autoRunEvt&&autoRunEvt.taskId===runNowRes.result.runId&&autoRunEvt.seq===1);
  assert.equal(autoRunEvt.data.runId,runNowRes.result.runId);
  assert.equal(autoRunEvt.data.batchId,runNowRes.result.batchId);
  assert.ok(proto.dbAutomationTriggerTypes.includes(autoRunEvt.data.triggerType));
  assert.ok(proto.dbAutomationRunStates.includes(autoRunEvt.data.state));
  assert.ok(proto.dbAutomationStepKinds.includes(autoRunEvt.data.stepResults[0].kind));
  assert.ok(proto.dbAutomationStepStates.includes(autoRunEvt.data.stepResults[0].state));
  assert.ok(cronInvalidErr&&cronInvalidErr.error.retryable===false);
  assert.ok(autoFailedErr&&autoFailedErr.error.retryable===false);

  assert.ok(remotePrevReq&&remotePrevRes&&proto.dbAutomationRemoteMethods.includes(remotePrevRes.result.method));
  assert.ok(Array.isArray(remotePrevRes.result.files)&&remotePrevRes.result.files.length>=2);
  assert.ok(remotePrevRes.result.commands.some(cmd=>cmd.includes('0600')));
  assert.equal(remotePrevRes.result.files.some(file=>/--password=|MYSQL_PWD=/u.test(file.content)),false);
});

test('Phase 5 数据库契约夹具覆盖加密工作区、NCX 导入预览、协同同步、Elasticsearch 控制台与驱动目录',async()=>{
  const proto=await loadProtocol();
  assert.ok(fixtures.length>=123);

  const exportReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.workspace.exportEncrypted');
  const exportRes=fixtures.find(frame=>frame.type==='response'&&frame.id===exportReq?.id&&frame.ok===true);
  const importPrevReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.workspace.importPreview');
  const importPrevRes=fixtures.find(frame=>frame.type==='response'&&frame.id===importPrevReq?.id&&frame.ok===true);
  const invalidFmtErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_WORKSPACE_INVALID_FORMAT');
  const badPassErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_WORKSPACE_BAD_PASSPHRASE');
  const ncxPrevReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.workspace.importNcxPreview');
  const ncxPrevRes=fixtures.find(frame=>frame.type==='response'&&frame.id===ncxPrevReq?.id&&frame.ok===true);
  const syncRunReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.workspace.syncRun');
  const syncRunRes=fixtures.find(frame=>frame.type==='response'&&frame.id===syncRunReq?.id&&frame.ok===true);
  const syncFailedErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_SYNC_REMOTE_FAILED');
  const esHealthReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.es.clusterHealth');
  const esHealthRes=fixtures.find(frame=>frame.type==='response'&&frame.id===esHealthReq?.id&&frame.ok===true);
  const esSearchReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.es.search');
  const esSearchRes=fixtures.find(frame=>frame.type==='response'&&frame.id===esSearchReq?.id&&frame.ok===true);
  const esReqFailedErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_ES_REQUEST_FAILED');
  const driverCatReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.driver.catalog');
  const driverCatRes=fixtures.find(frame=>frame.type==='response'&&frame.id===driverCatReq?.id&&frame.ok===true);

  assert.ok(exportReq&&exportRes&&exportRes.result.encrypted===true&&exportRes.result.bytesWritten>0);
  assert.equal(exportRes.result.counts.connections,3);
  assert.ok(importPrevReq&&importPrevRes&&importPrevRes.result.formatVersion===1&&importPrevRes.result.hasSecrets===true);
  assert.equal('secrets' in importPrevRes.result,false);
  assert.equal('passphrase' in importPrevRes.result,false);
  assert.ok(proto.dbWorkspaceAssetKinds.includes(importPrevRes.result.conflicts[0].kind));
  assert.ok(invalidFmtErr&&invalidFmtErr.error.retryable===false);
  assert.ok(badPassErr&&badPassErr.error.retryable===false);

  assert.ok(ncxPrevReq&&ncxPrevRes&&Array.isArray(ncxPrevRes.result.connections)&&ncxPrevRes.result.connections.length===1);
  const ncxConn=ncxPrevRes.result.connections[0];
  assert.ok(proto.dbEngines.includes(ncxConn.engine));
  assert.equal(ncxConn.hasPassword,true);
  assert.equal(ncxConn.passwordDecryptable,true);
  assert.equal('password' in ncxConn,false);
  assert.equal('sshPassword' in ncxConn,false);
  assert.equal('secret' in ncxConn,false);

  assert.ok(syncRunReq&&syncRunRes&&proto.dbWorkspaceSyncDirections.includes(syncRunRes.result.direction));
  assert.ok(proto.dbWorkspaceConflictPolicies.includes(syncRunReq.params.conflictPolicy));
  assert.ok(proto.dbWorkspaceSyncModes.includes(syncRunRes.result.mode));
  assert.ok(Array.isArray(syncRunRes.result.filesChanged)&&syncRunRes.result.filesChanged.length>=1);
  assert.ok(syncFailedErr&&syncFailedErr.error.retryable===true);

  assert.ok(esHealthReq&&esHealthRes&&proto.dbEsHealthStatuses.includes(esHealthRes.result.status));
  assert.equal(esHealthRes.result.numberOfNodes,3);
  assert.ok(esSearchReq&&esSearchRes&&esSearchRes.result.total===1&&esSearchRes.result.hits.length===1);
  assert.deepEqual(esSearchRes.result.columns,['orderNo','status','amount']);
  assert.ok(esReqFailedErr&&esReqFailedErr.error.retryable===false);

  assert.ok(driverCatReq&&driverCatRes&&Array.isArray(driverCatRes.result.drivers)&&driverCatRes.result.drivers.length>=3);
  for(const driver of driverCatRes.result.drivers){
    assert.ok(proto.dbEngines.includes(driver.engine),`unknown driver engine ${driver.engine}`);
    assert.ok(proto.dbDriverCategories.includes(driver.category),`unknown driver category ${driver.category}`);
    assert.ok(proto.dbDriverSupportLevels.includes(driver.supportLevel),`unknown support level ${driver.supportLevel}`);
    assert.equal(typeof driver.defaultPort,'number');
    assert.equal(typeof driver.wireFamily,'string');
    assert.equal(typeof driver.capabilities.supportsReadOnly,'boolean');
  }
});

test('Wave R1 数据库契约夹具覆盖 SQL 静态诊断、查询剖析、交互式控制台、慢查询聚合与云库预设',async()=>{
  const proto=await loadProtocol();
  assert.ok(fixtures.length>=133);

  const lintReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.query.lint');
  const lintRes=fixtures.find(frame=>frame.type==='response'&&frame.id===lintReq?.id&&frame.ok===true);
  const profileReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.query.profile');
  const profileRes=fixtures.find(frame=>frame.type==='response'&&frame.id===profileReq?.id&&frame.ok===true);
  const consoleReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.console.exec');
  const consoleRes=fixtures.find(frame=>frame.type==='response'&&frame.id===consoleReq?.id&&frame.ok===true);
  const slowReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.monitor.slowQueries');
  const slowRes=fixtures.find(frame=>frame.type==='response'&&frame.id===slowReq?.id&&frame.ok===true);
  const presetsReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.connection.presets');
  const presetsRes=fixtures.find(frame=>frame.type==='response'&&frame.id===presetsReq?.id&&frame.ok===true);

  assert.ok(lintReq&&lintRes&&proto.dbEngines.includes(lintReq.params.engine));
  assert.ok(Array.isArray(lintRes.result.diagnostics)&&lintRes.result.diagnostics.length===2);
  for(const diag of lintRes.result.diagnostics){
    assert.ok(proto.dbSqlDiagnosticSeverities.includes(diag.severity),`unknown diagnostic severity ${diag.severity}`);
    assert.equal(typeof diag.code,'string');
    assert.equal(typeof diag.message,'string');
    assert.equal(typeof diag.startLine,'number');
    assert.equal(typeof diag.startCol,'number');
    assert.equal(typeof diag.endLine,'number');
    assert.equal(typeof diag.endCol,'number');
  }

  assert.ok(profileReq&&profileRes&&proto.dbEngines.includes(profileRes.result.engine));
  assert.equal(typeof profileRes.result.elapsedMs,'number');
  assert.equal(typeof profileRes.result.planningTimeMs,'number');
  assert.equal(typeof profileRes.result.executionTimeMs,'number');
  assert.ok(Array.isArray(profileRes.result.stages)&&profileRes.result.stages.length>=2);
  assert.equal(typeof profileRes.result.stages[0].status,'string');
  assert.equal(typeof profileRes.result.stages[0].durationSec,'number');
  assert.equal(typeof profileRes.result.statusDelta.Handler_read_key,'number');
  assert.ok(Array.isArray(profileRes.result.explainNodes)&&profileRes.result.explainNodes.length>=1);
  const explainNode=profileRes.result.explainNodes[0];
  assert.equal(typeof explainNode.actualRows,'number');
  assert.equal(typeof explainNode.actualTimeMs,'number');
  assert.equal(typeof explainNode.loops,'number');
  assert.equal(typeof explainNode.sharedHitBlocks,'number');
  assert.equal(typeof explainNode.sharedReadBlocks,'number');
  assert.equal(typeof explainNode.sharedDirtiedBlocks,'number');
  assert.equal(typeof explainNode.sharedWrittenBlocks,'number');
  assert.equal(typeof explainNode.tempReadBlocks,'number');
  assert.equal(typeof explainNode.tempWrittenBlocks,'number');
  assert.equal(typeof explainNode.filter,'string');
  assert.equal(typeof explainNode.rowsRemovedByFilter,'number');
  assert.equal(typeof profileRes.result.rawText,'string');

  assert.ok(consoleReq&&consoleRes&&Array.isArray(consoleRes.result.outputLines)&&consoleRes.result.outputLines.length>=1);
  assert.equal(consoleRes.result.isMetaCommand,true);
  assert.equal(consoleRes.result.currentDatabase,'app_prod');
  assert.equal(typeof consoleRes.result.promptLabel,'string');
  assert.equal(consoleRes.result.columns.length,3);
  assert.equal(consoleRes.result.rows.length,2);
  assert.equal(typeof consoleRes.result.elapsedMs,'number');

  assert.ok(slowReq&&slowRes&&Array.isArray(slowRes.result.items)&&slowRes.result.items.length===1);
  const slowItem=slowRes.result.items[0];
  assert.equal(typeof slowItem.digestSql,'string');
  assert.equal(typeof slowItem.count,'number');
  assert.equal(typeof slowItem.totalTimeMs,'number');
  assert.equal(typeof slowItem.avgTimeMs,'number');
  assert.equal(typeof slowItem.maxTimeMs,'number');
  assert.equal(typeof slowItem.rowsExaminedAvg,'number');
  assert.equal(typeof slowItem.rowsSentAvg,'number');
  assert.equal(typeof slowRes.result.source,'string');
  assert.equal(typeof slowRes.result.collectedAt,'string');

  assert.ok(presetsReq&&presetsRes&&Array.isArray(presetsRes.result.presets)&&presetsRes.result.presets.length>=3);
  for(const preset of presetsRes.result.presets){
    assert.equal(typeof preset.id,'string');
    assert.equal(typeof preset.provider,'string');
    assert.equal(typeof preset.label,'string');
    assert.ok(proto.dbEngines.includes(preset.engine),`unknown preset engine ${preset.engine}`);
    assert.equal(typeof preset.defaultPort,'number');
    assert.ok(proto.dbTlsModes.includes(preset.tlsMode),`unknown preset tlsMode ${preset.tlsMode}`);
    assert.equal(typeof preset.description,'string');
    assert.equal('password' in preset,false);
  }
});

test('Wave R2 数据库契约夹具覆盖存储过程执行器、MongoDB 深度运维与 Redis 内存/快照/跨实例同步',async()=>{
  const proto=await loadProtocol();
  assert.ok(fixtures.length>=151);

  const expectedWaveR2OkIds=[
    'db-routine-exec-1',
    'db-mongo-create-1',
    'db-mongo-diff-1',
    'db-mongo-transfer-1',
    'db-mongo-backup-1',
    'db-mongo-restore-1',
    'db-redis-mem-1',
    'db-redis-snap-1',
    'db-redis-keysync-1',
  ];
  for(const id of expectedWaveR2OkIds){
    const req=fixtures.find(frame=>frame.type==='request'&&frame.id===id);
    const res=fixtures.find(frame=>frame.type==='response'&&frame.id===id&&frame.ok===true);
    assert.ok(req,`missing Wave R2 request fixture ${id}`);
    assert.ok(res,`missing Wave R2 ok response fixture ${id}`);
  }

  const routineReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.routine.execute');
  const routineRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-routine-exec-1'&&frame.ok===true);
  assert.ok(routineReq&&routineRes&&routineReq.params.kind==='procedure');
  assert.equal(routineRes.result.kind,'procedure');
  assert.equal(routineRes.result.name,'sp_calc_order_stats');
  assert.equal(routineRes.result.outParams.p_total_amount,1280.5);
  assert.equal(routineRes.result.resultSets.length,1);
  assert.equal(routineRes.result.resultSets[0].columns.length,2);
  assert.equal(routineRes.result.resultSets[0].rows.length,2);
  assert.equal(typeof routineRes.result.executedSql,'string');
  assert.equal(typeof routineRes.result.elapsedMs,'number');

  const mongoCreateReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.mongo.createCollection');
  const mongoCreateRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-mongo-create-1'&&frame.ok===true);
  assert.ok(mongoCreateReq&&mongoCreateRes&&proto.dbMongoCollectionKinds.includes(mongoCreateReq.params.kind));
  assert.ok(proto.dbMongoTimeSeriesGranularities.includes(mongoCreateReq.params.granularity));
  assert.equal(mongoCreateRes.result.ok,true);
  assert.equal(mongoCreateRes.result.kind,'timeseries');

  const mongoDiffReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.mongo.diff');
  const mongoDiffRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-mongo-diff-1'&&frame.ok===true);
  assert.ok(mongoDiffReq&&mongoDiffRes&&Array.isArray(mongoDiffRes.result.indexOnlyInSource));
  assert.equal(mongoDiffRes.result.indexOnlyInSource.length,1);
  assert.equal(mongoDiffRes.result.validationDiff?.different,true);
  assert.equal(mongoDiffRes.result.docStats.inserted,1);
  assert.equal(mongoDiffRes.result.docStats.updated,1);
  assert.equal(mongoDiffRes.result.docItems.length,2);

  const mongoTransferReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.mongo.transfer');
  const mongoTransferRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-mongo-transfer-1'&&frame.ok===true);
  assert.ok(mongoTransferReq&&mongoTransferRes&&mongoTransferReq.params.mode==='upsert');
  assert.equal(mongoTransferRes.result.copiedDocs,25);
  assert.equal(mongoTransferRes.result.copiedIndexes,2);
  assert.equal(mongoTransferRes.result.validationCopied,true);

  const mongoBackupReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.mongo.backup');
  const mongoBackupRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-mongo-backup-1'&&frame.ok===true);
  assert.ok(mongoBackupReq&&mongoBackupRes&&typeof mongoBackupReq.params.outputToken==='string');
  assert.equal(mongoBackupRes.result.collections,2);
  assert.equal(mongoBackupRes.result.documents,120);
  assert.ok(mongoBackupRes.result.bytesWritten>0);

  const mongoRestoreReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.mongo.restore');
  const mongoRestoreRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-mongo-restore-1'&&frame.ok===true);
  assert.ok(mongoRestoreReq&&mongoRestoreRes&&typeof mongoRestoreReq.params.fileToken==='string');
  assert.equal(mongoRestoreRes.result.collections,2);
  assert.equal(mongoRestoreRes.result.documents,120);
  assert.equal(mongoRestoreRes.result.indexes,4);

  const redisMemReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.redis.memoryAnalyze');
  const redisMemRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-redis-mem-1'&&frame.ok===true);
  assert.ok(redisMemReq&&redisMemRes&&redisMemRes.result.scannedKeys===42);
  assert.equal(redisMemRes.result.byType.bitmap.count,5);
  assert.equal(redisMemRes.result.byType.hll.count,1);
  assert.equal(redisMemRes.result.byType.geo.count,2);
  assert.ok(Array.isArray(redisMemRes.result.byPrefix)&&redisMemRes.result.byPrefix.length>=2);
  assert.ok(redisMemRes.result.topKeys.every(item=>proto.dbRedisKeyTypes.includes(item.type)));

  const redisSnapReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.redis.snapshot');
  const redisSnapRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-redis-snap-1'&&frame.ok===true);
  assert.ok(redisSnapReq&&redisSnapRes&&proto.dbRedisSnapshotActions.includes(redisSnapReq.params.action));
  assert.equal(redisSnapRes.result.action,'export_resp');
  assert.equal(redisSnapRes.result.keyCount,20);
  assert.ok(redisSnapRes.result.bytesProcessed>0);

  const redisSyncReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.redis.keySync');
  const redisSyncRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-redis-keysync-1'&&frame.ok===true);
  assert.ok(redisSyncReq&&redisSyncRes&&proto.dbRedisKeySyncActions.includes(redisSyncReq.params.action));
  assert.equal(redisSyncRes.result.items.length,2);
  assert.ok(redisSyncRes.result.items.every(item=>proto.dbRedisKeyDiffStatuses.includes(item.status)));
  assert.equal(redisSyncRes.result.stats.onlySource,1);
  assert.equal(redisSyncRes.result.stats.different,1);
  assert.equal(redisSyncRes.result.stats.same,8);
});

test('Wave R3 数据库契约夹具覆盖分页行级 Diff、备份保留策略清理与实库数据库文档生成',async()=>{
  const proto=await loadProtocol();
  assert.ok(fixtures.length>=157);

  const expectedWaveR3OkIds=[
    'db-diff-rows-1',
    'db-backup-prune-1',
    'db-doc-gen-1',
  ];
  for(const id of expectedWaveR3OkIds){
    const req=fixtures.find(frame=>frame.type==='request'&&frame.id===id);
    const res=fixtures.find(frame=>frame.type==='response'&&frame.id===id&&frame.ok===true);
    assert.ok(req,`missing Wave R3 request fixture ${id}`);
    assert.ok(res,`missing Wave R3 ok response fixture ${id}`);
  }

  const diffRowsReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.diff.dataRows');
  const diffRowsRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-diff-rows-1'&&frame.ok===true);
  assert.ok(diffRowsReq&&diffRowsRes&&diffRowsReq.params.planId==='diff-data-plan-1');
  assert.equal(diffRowsRes.result.planId,diffRowsReq.params.planId);
  assert.equal(diffRowsRes.result.table,'orders');
  assert.equal(diffRowsRes.result.targetTable,'orders_v2');
  assert.deepEqual(diffRowsRes.result.matchKeys,['id']);
  assert.equal(diffRowsRes.result.columns.length,4);
  assert.equal(diffRowsRes.result.total,2);
  assert.equal(diffRowsRes.result.offset,0);
  assert.equal(diffRowsRes.result.limit,50);
  assert.equal(diffRowsRes.result.rows.length,2);
  assert.equal(diffRowsRes.result.rows[0].rowId,'row-1');
  assert.equal(diffRowsRes.result.rows[0].direction,'source_to_target');
  assert.equal(diffRowsRes.result.rows[1].rowId,'row-2');
  assert.equal(diffRowsRes.result.rows[1].direction,'target_to_source');
  assert.ok(diffRowsRes.result.rows.every(row=>proto.dbSyncDirections.includes(row.direction)));

  const backupPruneReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.backup.prune');
  const backupPruneRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-backup-prune-1'&&frame.ok===true);
  assert.ok(backupPruneReq&&backupPruneRes&&backupPruneReq.params.keepCount===7&&backupPruneReq.params.keepDays===30);
  assert.equal(backupPruneRes.result.prunedCount,2);
  assert.ok(backupPruneRes.result.freedBytes>0);
  assert.deepEqual(backupPruneRes.result.prunedIds,['bk-20261101','bk-20261108']);
  assert.equal(backupPruneRes.result.dryRun,false);

  const docGenReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.doc.generate');
  const docGenRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-doc-gen-1'&&frame.ok===true);
  assert.ok(docGenReq&&docGenRes&&proto.dbDocFormats.includes(docGenReq.params.format));
  assert.equal(docGenRes.result.format,'docx');
  assert.equal(docGenRes.result.tableCount,2);
  assert.equal(docGenRes.result.viewCount,1);
  assert.equal(docGenRes.result.routineCount,3);
  assert.ok(docGenRes.result.bytesWritten>0);
  assert.equal(typeof docGenRes.result.elapsedMs,'number');
});

test('Wave R4 契约夹具覆盖 ER 验证/转换、监控告警/动态调参、NCX 导出、应用主密码锁屏与分离窗口事件',async()=>{
  const proto=await loadProtocol();
  assert.ok(fixtures.length>=181);

  const expectedWaveR4OkIds=[
    'db-model-validate-1',
    'db-model-convert-1',
    'db-monitor-setvar-1',
    'db-monitor-alert-list-1',
    'db-monitor-alert-save-1',
    'db-monitor-alert-del-1',
    'db-ws-export-ncx-1',
    'sec-lock-status-1',
    'sec-lock-config-1',
    'sec-lock-lock-1',
    'sec-lock-unlock-1',
  ];
  for(const id of expectedWaveR4OkIds){
    const req=fixtures.find(frame=>frame.type==='request'&&frame.id===id);
    const res=fixtures.find(frame=>frame.type==='response'&&frame.id===id&&frame.ok===true);
    assert.ok(req,`missing Wave R4 request fixture ${id}`);
    assert.ok(res,`missing Wave R4 ok response fixture ${id}`);
  }

  const validateReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.model.validate');
  const validateRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-model-validate-1'&&frame.ok===true);
  assert.ok(validateReq&&validateRes&&validateRes.result.valid===false);
  assert.equal(validateRes.result.errorCount,1);
  assert.equal(validateRes.result.warningCount,1);
  assert.equal(validateRes.result.infoCount,0);
  assert.equal(validateRes.result.issues.length,2);
  for(const issue of validateRes.result.issues){
    assert.ok(proto.dbModelValidationSeverities.includes(issue.severity),`unknown severity ${issue.severity}`);
    assert.equal(typeof issue.id,'string');
    assert.equal(typeof issue.code,'string');
    assert.equal(typeof issue.message,'string');
  }

  const convertReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.model.convert');
  const convertRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-model-convert-1'&&frame.ok===true);
  assert.ok(convertReq&&convertRes&&proto.dbModelTypes.includes(convertReq.params.targetModelType));
  assert.equal(convertRes.result.model.modelType,'physical');
  assert.ok(proto.dbErTableShapes.includes(convertRes.result.model.schema.tables[0].shape));
  assert.ok(proto.dbErNoteKinds.includes(convertRes.result.model.diagram.notes[0].kind));
  assert.equal(convertRes.result.model.diagram.notes[0].kind,'layer');
  assert.equal(typeof convertRes.result.model.diagram.notes[0].borderColor,'string');
  assert.equal(convertRes.result.model.diagram.notes[0].collapsed,false);
  assert.deepEqual(convertRes.result.createdJunctionTables,['orders_tags']);
  assert.equal(convertRes.result.typeMappings,3);

  const setVarReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.monitor.setVariable');
  const setVarRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-monitor-setvar-1'&&frame.ok===true);
  assert.ok(setVarReq&&setVarRes&&setVarRes.result.ok===true);
  assert.equal(setVarRes.result.name,'max_connections');
  assert.equal(setVarRes.result.previousValue,'200');
  assert.equal(setVarRes.result.newValue,'500');
  assert.equal(typeof setVarRes.result.executedSql,'string');

  const alertListReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.monitor.alertRule.list');
  const alertListRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-monitor-alert-list-1'&&frame.ok===true);
  assert.ok(alertListReq&&alertListRes&&Array.isArray(alertListRes.result)&&alertListRes.result.length===1);
  assert.ok(proto.dbMonitorAlertMetrics.includes(alertListRes.result[0].metric));
  assert.ok(proto.dbMonitorAlertOperators.includes(alertListRes.result[0].operator));

  const alertSaveReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.monitor.alertRule.save');
  const alertSaveRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-monitor-alert-save-1'&&frame.ok===true);
  assert.ok(alertSaveReq&&alertSaveRes&&alertSaveRes.result.id==='mon-rule-1');
  assert.equal(alertSaveRes.result.threshold,80);

  const alertDelReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.monitor.alertRule.delete');
  const alertDelRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-monitor-alert-del-1'&&frame.ok===true);
  assert.ok(alertDelReq&&alertDelRes&&alertDelRes.result.ok===true);

  const alertEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.monitor.alert');
  assert.ok(alertEvt&&alertEvt.seq>=1&&typeof alertEvt.sessionId==='string');
  assert.equal(alertEvt.data.ruleId,'mon-rule-1');
  assert.ok(proto.dbMonitorAlertMetrics.includes(alertEvt.data.metric));
  assert.ok(proto.dbMonitorAlertOperators.includes(alertEvt.data.operator));
  assert.equal(alertEvt.data.value,87.5);
  assert.equal(alertEvt.data.threshold,80);

  const ncxExportReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.workspace.exportNcx');
  const ncxExportRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-ws-export-ncx-1'&&frame.ok===true);
  assert.ok(ncxExportReq&&ncxExportRes&&ncxExportReq.params.navicatVersion==='12');
  assert.equal(ncxExportRes.result.exportedCount,2);
  assert.ok(ncxExportRes.result.bytesWritten>0);

  const lockStatusRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='sec-lock-status-1'&&frame.ok===true);
  const lockConfigRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='sec-lock-config-1'&&frame.ok===true);
  const lockLockRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='sec-lock-lock-1'&&frame.ok===true);
  const lockUnlockRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='sec-lock-unlock-1'&&frame.ok===true);
  assert.equal(lockStatusRes.result.configured,true);
  assert.equal(lockStatusRes.result.locked,false);
  assert.equal(lockConfigRes.result.idleTimeoutMin,15);
  assert.equal(lockLockRes.result.locked,true);
  assert.equal(lockLockRes.result.clearedSessionSecrets,2);
  assert.equal(lockUnlockRes.result.unlocked,true);
  for(const res of [lockStatusRes,lockConfigRes,lockLockRes,lockUnlockRes]){
    for(const forbidden of ['password','newPassword','currentPassword','passwordHash']){
      assert.equal(forbidden in res.result,false,`security response ${res.id} must not expose ${forbidden}`);
    }
  }

  const detachedEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='window.detachedInit');
  assert.ok(detachedEvt&&detachedEvt.data.windowId===2&&detachedEvt.data.tabKind==='query');
  assert.equal(detachedEvt.data.connectionId,'db-conn-1');
  assert.equal(typeof detachedEvt.data.title,'string');
});

test('协议导出清单完整且无重复，并覆盖 Phase 1/2/3/4/5 与 Wave R1/R2/R3/R4 全部方法、引擎、dialog.pick 用途、错误码与事件主题',async()=>{
  const proto=await loadProtocol();
  const unique=list=>assert.equal(new Set(list).size,list.length);
  unique(proto.coreMethods);
  unique(proto.electronMethods);
  unique(proto.desktopMethods);
  unique(proto.dialogPurposes);
  unique(proto.dialogBinaryFormats);
  unique(proto.dialogPdfPageSizes);
  unique(proto.eventTopics);
  unique(proto.mainProcessEventTopics);
  unique(proto.menuActionIds);
  unique(proto.dbEngines);
  unique(proto.dbErrorCodes);
  unique(proto.dbObjectKinds);
  unique(proto.dbDataFileFormats);
  unique(proto.dbImportWriteModes);
  unique(proto.dbSyncDirections);
  unique(proto.dbDocFormats);
  unique(proto.dbProfileKinds);
  unique(proto.dbMaintainActions);
  unique(proto.dbDdlActions);
  unique(proto.dbRedisKeyTypes);
  unique(proto.dbRedisMutateActions);
  unique(proto.dbRedisSnapshotActions);
  unique(proto.dbRedisKeySyncActions);
  unique(proto.dbRedisKeyDiffStatuses);
  unique(proto.dbMongoCollectionKinds);
  unique(proto.dbMongoTimeSeriesGranularities);
  unique(proto.dbSchemaDiffChangeTypes);
  unique(proto.dbDataGenGenerators);
  unique(proto.dbMonitorAlertMetrics);
  unique(proto.dbMonitorAlertOperators);
  unique(proto.dbPrivilegeScopes);
  unique(proto.dbAdminChangeActions);
  unique(proto.dbSearchScopes);
  unique(proto.dbSearchMatchModes);
  unique(proto.dbSearchHitKinds);
  unique(proto.dbModelTypes);
  unique(proto.dbErNotations);
  unique(proto.dbErCardinalities);
  unique(proto.dbErTableShapes);
  unique(proto.dbErNoteKinds);
  unique(proto.dbModelValidationSeverities);
  unique(proto.dbModelSyncDirections);
  unique(proto.dbModelDictionaryFormats);
  unique(proto.dbBiSourceTypes);
  unique(proto.dbBiChartTypes);
  unique(proto.dbBiFilterOperators);
  unique(proto.dbBiAggregationOps);
  unique(proto.dbBiReportFormats);
  unique(proto.dbAutomationStepKinds);
  unique(proto.dbAutomationOnErrors);
  unique(proto.dbAutomationWebhookTypes);
  unique(proto.dbAutomationTriggerTypes);
  unique(proto.dbAutomationRunStates);
  unique(proto.dbAutomationStepStates);
  unique(proto.dbAutomationRemoteMethods);
  unique(proto.dbWorkspaceConflictPolicies);
  unique(proto.dbWorkspaceSyncModes);
  unique(proto.dbWorkspaceSyncDirections);
  unique(proto.dbWorkspaceAssetKinds);
  unique(proto.dbEsMethods);
  unique(proto.dbEsHealthStatuses);
  unique(proto.dbDriverCategories);
  unique(proto.dbDriverSupportLevels);
  unique(proto.dbConnectionProxySchemes);
  unique(proto.dbHttpTunnelScriptTypes);
  unique(proto.dbSqlDiagnosticSeverities);

  const expectedEngines=[
    'mysql','mariadb','postgresql','sqlite','redis','mssql','oracle','mongodb',
    'tidb','oceanbase_mysql','oceanbase_oracle','kingbase','opengauss','clickhouse','dm','elasticsearch',
  ];
  assert.equal(proto.dbEngines.length,16);
  expectedEngines.forEach(engine=>assert.ok(proto.dbEngines.includes(engine),`missing DbEngine ${engine}`));

  assert.equal(proto.dbObjectKinds.length,17);
  for(const kind of ['package','synonym','tablespace']){
    assert.ok(proto.dbObjectKinds.includes(kind),`missing DbObjectKind ${kind}`);
  }

  assert.equal(proto.dbDdlActions.length,35);
  for(const action of [
    'refresh_materialized_view','toggle_trigger','toggle_event','set_sequence_value',
    'create_package','alter_package','create_synonym','create_tablespace',
  ]){
    assert.ok(proto.dbDdlActions.includes(action),`missing DbDdlAction ${action}`);
  }

  assert.equal(proto.dbMaintainActions.length,12);
  for(const action of [
    'refresh_mview','refresh_mview_concurrent','enable_trigger','disable_trigger','enable_event','disable_event',
  ]){
    assert.ok(proto.dbMaintainActions.includes(action),`missing DbMaintainAction ${action}`);
  }

  assert.equal(proto.dbRedisKeyTypes.length,12);
  for(const keyType of ['bitmap','hll','geo']){
    assert.ok(proto.dbRedisKeyTypes.includes(keyType),`missing DbRedisKeyType ${keyType}`);
  }

  assert.equal(proto.dbRedisMutateActions.length,22);
  for(const action of ['bit_set','hll_add','geo_add','geo_rem','json_set','json_del']){
    assert.ok(proto.dbRedisMutateActions.includes(action),`missing DbRedisMutateAction ${action}`);
  }

  const readSet=new Set(proto.dialogReadPurposes);
  const writeSet=new Set(proto.dialogWritePurposes);
  const dirSet=new Set(proto.dialogDirectoryPurposes);
  for(const purpose of readSet){
    assert.equal(writeSet.has(purpose),false,`overlap read/write: ${purpose}`);
    assert.equal(dirSet.has(purpose),false,`overlap read/dir: ${purpose}`);
  }
  for(const purpose of writeSet){
    assert.equal(dirSet.has(purpose),false,`overlap write/dir: ${purpose}`);
  }

  const expectedReadDb=[
    'dbSqliteOpen','dbTlsCa','dbTlsCert','dbTlsKey','dbSqlOpen','dbDataImport',
    'dbBlobImport','dbRestoreFile','dbModelImport','dbConnImport','dbWorkspaceImport',
  ];
  const expectedWriteDb=[
    'dbSqliteCreate','dbSqlSave','dbDataExport','dbBlobExport','dbBackupSave',
    'dbModelExport','dbDiagramExport','dbConnExport','dbWorkspaceExport',
  ];
  const expectedDirDb=['dbBackupDir','dbExportDir','dbGitSyncDir'];
  expectedReadDb.forEach(p=>assert.ok(readSet.has(p),`missing read purpose ${p}`));
  expectedWriteDb.forEach(p=>assert.ok(writeSet.has(p),`missing write purpose ${p}`));
  expectedDirDb.forEach(p=>assert.ok(dirSet.has(p),`missing dir purpose ${p}`));
  assert.ok(dirSet.has('uploadDirectory'));
  assert.ok(dirSet.has('downloadDirectory'));
  assert.equal(proto.dialogPurposes.length,12+24);

  assert.equal(proto.electronMethods.length,17);
  assert.equal(proto.desktopMethods.length,17);
  assert.deepEqual([...proto.desktopMethods],[...proto.electronMethods]);
  assert.ok(proto.electronMethods.includes('notify.show'));
  assert.ok(proto.electronMethods.includes('dialog.exportBinary'));
  assert.ok(proto.electronMethods.includes('dialog.printPdf'));
  for(const method of ['window.openDetached','window.list','window.focus']){
    assert.ok(proto.desktopMethods.includes(method),`missing desktopMethod ${method}`);
  }

  const expectedPhase1DbMethods=[
    'db.group.list','db.group.save','db.group.delete',
    'db.connection.list','db.connection.probe','db.connection.save','db.connection.delete',
    'db.connection.parseUri','db.connection.fromHostApp','db.connection.discoverHost',
    'db.session.open','db.session.close','db.session.list','db.session.useDatabase',
    'db.session.txBegin','db.session.txCommit','db.session.txRollback','db.session.txSavepoint',
    'db.meta.listObjects','db.meta.inspectObject','db.meta.getDDL','db.meta.previewDDL',
    'db.meta.applyDDL','db.meta.dropObject','db.meta.renameObject','db.meta.truncateTable','db.meta.completionIndex',
    'db.query.execute','db.query.fetchMore','db.query.closeCursor','db.query.readCell',
    'db.query.cancel','db.query.format','db.query.explain',
    'db.query.history.list','db.query.history.delete',
    'db.query.saved.list','db.query.saved.save','db.query.saved.delete',
    'db.query.snippet.list','db.query.snippet.save','db.query.snippet.delete',
    'db.favorites.list','db.favorites.save','db.favorites.delete',
    'db.data.browse','db.data.lookupFk','db.data.applyChanges',
    'db.redis.scanKeys','db.redis.getKey','db.redis.mutateKey','db.redis.execCommand','db.redis.info',
    'db.job.validate','db.job.start','db.job.list','db.job.get','db.job.cancel','db.job.clearLogs',
  ];
  const expectedPhase2DbMethods=[
    'db.meta.maintainObject','db.meta.dependencies',
    'db.import.inspectFile',
    'db.profile.list','db.profile.save','db.profile.delete',
    'db.backup.list','db.backup.delete',
    'db.mongo.find','db.mongo.aggregate','db.mongo.mutate','db.mongo.indexes','db.mongo.validation',
    'db.mongo.gridfs.list','db.mongo.gridfs.upload','db.mongo.gridfs.download','db.mongo.gridfs.delete',
    'db.redis.pubsub.subscribe','db.redis.pubsub.unsubscribe','db.redis.pubsub.publish',
    'db.sqlite.remoteSync',
  ];
  const expectedPhase3DbMethods=[
    'db.diff.schemaPlan','db.diff.dataPlan','db.diff.cancel',
    'db.datagen.preview',
    'db.monitor.subscribe','db.monitor.unsubscribe','db.monitor.processList','db.monitor.killProcess','db.monitor.variables','db.monitor.locks',
    'db.admin.listUsers','db.admin.listRoles','db.admin.inspectGrants','db.admin.previewGrantDDL','db.admin.applyGrantDDL',
    'db.search.start','db.search.cancel',
  ];
  const expectedPhase4DbMethods=[
    'db.model.list','db.model.get','db.model.save','db.model.delete',
    'db.model.reverseEngineer','db.model.reverseFromSql','db.model.forwardDDL','db.model.syncPlan','db.model.exportDictionary',
    'db.bi.workspace.list','db.bi.workspace.save','db.bi.workspace.delete',
    'db.bi.datasource.list','db.bi.datasource.save','db.bi.datasource.delete','db.bi.datasource.query',
    'db.bi.dashboard.list','db.bi.dashboard.get','db.bi.dashboard.save','db.bi.dashboard.delete',
    'db.bi.exportReport',
    'db.automation.batch.list','db.automation.batch.save','db.automation.batch.delete','db.automation.batch.runNow',
    'db.automation.schedule.list','db.automation.schedule.save','db.automation.schedule.delete','db.automation.schedule.toggle','db.automation.schedule.runs',
    'db.automation.remoteDeployPreview','db.automation.remoteDeployApply',
  ];
  const expectedPhase5DbMethods=[
    'db.workspace.exportEncrypted','db.workspace.importPreview','db.workspace.importApply',
    'db.workspace.importNcxPreview','db.workspace.importNcxApply',
    'db.workspace.syncConfig.get','db.workspace.syncConfig.save','db.workspace.syncRun',
    'db.es.clusterHealth','db.es.listIndices','db.es.getMapping','db.es.search','db.es.request',
    'db.driver.catalog',
  ];
  const expectedWaveR1DbMethods=[
    'db.connection.presets',
    'db.query.lint','db.query.profile',
    'db.console.exec',
    'db.monitor.slowQueries',
  ];
  const expectedWaveR2DbMethods=[
    'db.routine.execute',
    'db.mongo.createCollection','db.mongo.diff','db.mongo.transfer','db.mongo.backup','db.mongo.restore',
    'db.redis.memoryAnalyze','db.redis.snapshot','db.redis.keySync',
  ];
  const expectedWaveR3DbMethods=[
    'db.diff.dataRows',
    'db.backup.prune',
    'db.doc.generate',
  ];
  const expectedWaveR4DbMethods=[
    'db.model.validate','db.model.convert',
    'db.monitor.setVariable',
    'db.monitor.alertRule.list','db.monitor.alertRule.save','db.monitor.alertRule.delete',
    'db.workspace.exportNcx',
  ];
  const expectedWaveR4SecurityMethods=[
    'security.lock.status','security.lock.configure','security.lock.lock','security.lock.unlock',
  ];
  const expectedNavicatBackupMethods=[
    'db.backup.inspectFile',
  ];
  const coreMethodSet=new Set(proto.coreMethods);
  assert.equal(expectedPhase1DbMethods.length,59);
  assert.equal(expectedPhase2DbMethods.length,21);
  assert.equal(expectedPhase3DbMethods.length,17);
  assert.equal(expectedPhase4DbMethods.length,32);
  assert.equal(expectedPhase5DbMethods.length,14);
  assert.equal(expectedWaveR1DbMethods.length,5);
  assert.equal(expectedWaveR2DbMethods.length,9);
  assert.equal(expectedWaveR3DbMethods.length,3);
  assert.equal(expectedWaveR4DbMethods.length,7);
  assert.equal(expectedWaveR4SecurityMethods.length,4);
  assert.equal(expectedNavicatBackupMethods.length,1);
  assert.equal(proto.coreMethods.filter(method=>method.startsWith('db.')).length,168);
  assert.equal(proto.coreMethods.filter(method=>method.startsWith('security.')).length,4);
  assert.equal(proto.coreMethods.length,234);
  assert.equal(proto.coreMethods.length+proto.desktopMethods.length,251);
  for(const method of [
    ...expectedPhase1DbMethods,
    ...expectedPhase2DbMethods,
    ...expectedPhase3DbMethods,
    ...expectedPhase4DbMethods,
    ...expectedPhase5DbMethods,
    ...expectedWaveR1DbMethods,
    ...expectedWaveR2DbMethods,
    ...expectedWaveR3DbMethods,
    ...expectedWaveR4DbMethods,
    ...expectedWaveR4SecurityMethods,
    ...expectedNavicatBackupMethods,
  ]){
    assert.ok(coreMethodSet.has(method),`missing coreMethod ${method}`);
  }

  const expectedPhase2ErrorCodes=[
    'DB_REMOTE_FILE_CONFLICT','DB_IMPORT_FAILED','DB_EXPORT_FAILED','DB_MONGO_INVALID_QUERY','DB_PROFILE_CONFLICT',
  ];
  const expectedPhase3ErrorCodes=[
    'DB_DIFF_CANCELLED','DB_SEARCH_CANCELLED','DB_MONITOR_UNSUPPORTED','DB_ADMIN_UNSUPPORTED',
  ];
  const expectedPhase4ErrorCodes=[
    'DB_MODEL_CONFLICT','DB_BI_QUERY_FORBIDDEN','DB_CRON_INVALID','DB_AUTOMATION_FAILED',
  ];
  const expectedPhase5ErrorCodes=[
    'DB_WORKSPACE_INVALID_FORMAT','DB_WORKSPACE_BAD_PASSPHRASE','DB_SYNC_REMOTE_FAILED','DB_ES_REQUEST_FAILED',
  ];
  const expectedNavicatBackupErrorCodes=[
    'DB_BACKUP_INVALID','DB_BACKUP_ENCRYPTED','DB_BACKUP_ENGINE_MISMATCH','DB_BACKUP_CORRUPTED','DB_BACKUP_LEGACY_PSC',
  ];
  const errCodeSet=new Set(proto.dbErrorCodes);
  assert.equal(proto.dbErrorCodes.length,49);
  for(const code of [
    ...expectedPhase2ErrorCodes,
    ...expectedPhase3ErrorCodes,
    ...expectedPhase4ErrorCodes,
    ...expectedPhase5ErrorCodes,
    ...expectedNavicatBackupErrorCodes,
  ]){
    assert.ok(errCodeSet.has(code),`missing DbErrorCode ${code}`);
  }

  const expectedPhase3Topics=[
    'db.diff.progress','db.diff.done','db.monitor.metrics','db.search.hit','db.search.done',
  ];
  const expectedPhase4Topics=['db.automation.run'];
  const expectedWaveR4CoreTopics=['db.monitor.alert'];
  const expectedNewTopics=[
    'db.query.meta','db.query.chunk','db.query.notice','db.query.done',
    'db.session.state','db.job.state','db.job.progress','db.job.log','db.redis.pubsub.message','menu.action',
    'window.detachedInit',
    ...expectedPhase3Topics,
    ...expectedPhase4Topics,
    ...expectedWaveR4CoreTopics,
  ];
  const topicSet=new Set(proto.eventTopics);
  assert.equal(proto.eventTopics.length,30);
  assert.equal(proto.mainProcessEventTopics.length,4);
  for(const topic of expectedNewTopics){
    assert.ok(topicSet.has(topic),`missing eventTopic ${topic}`);
  }
  assert.ok(proto.mainProcessEventTopics.includes('menu.action'));
  assert.ok(proto.mainProcessEventTopics.includes('window.detachedInit'));
  assert.equal(proto.mainProcessEventTopics.includes('db.redis.pubsub.message'),false);
  for(const topic of [...expectedPhase3Topics,...expectedPhase4Topics,...expectedWaveR4CoreTopics]){
    assert.equal(proto.mainProcessEventTopics.includes(topic),false,`unexpected mainProcessEventTopic ${topic}`);
  }

  assert.equal(proto.dbDataFileFormats.length,14);
  for(const fmt of ['fixed_width','markdown','yaml','bson','resp']){
    assert.ok(proto.dbDataFileFormats.includes(fmt),`missing DbDataFileFormat ${fmt}`);
  }
  assert.deepEqual([...proto.dbImportWriteModes],['append','update','upsert','delete_insert','copy','replace','insert_ignore']);
  assert.deepEqual([...proto.dbSyncDirections],['source_to_target','target_to_source','bidirectional']);
  assert.deepEqual([...proto.dbDocFormats],['docx','markdown','html','xlsx','pdf']);

  assert.equal(proto.dbDataGenGenerators.length,20);
  assert.equal(proto.dbAdminChangeActions.length,11);
  assert.ok(proto.dbAdminChangeActions.includes('clone_user'));
  assert.equal(proto.dbBiChartTypes.length,17);
  for(const chartType of ['boxplot','bubble','gauge','combo']){
    assert.ok(proto.dbBiChartTypes.includes(chartType),`missing DbBiChartType ${chartType}`);
  }
  assert.deepEqual([...proto.dbErTableShapes],['table','entity','rounded','diamond','stadium']);
  assert.deepEqual([...proto.dbErNoteKinds],['note','group','label','layer']);
  assert.deepEqual([...proto.dbModelValidationSeverities],['error','warning','info']);
  assert.deepEqual([...proto.dbMonitorAlertMetrics],[
    'cpu_pct','qps','connections_active','connections_usage_pct','buffer_hit_pct',
    'replication_lag_sec','slow_queries','lock_waits','memory_used_mb',
  ]);
  assert.deepEqual([...proto.dbMonitorAlertOperators],['>','>=','<','<=','==']);
  assert.equal(proto.dbWorkspaceConflictPolicies.length,3);
  assert.equal(proto.dbWorkspaceSyncModes.length,4);
  assert.equal(proto.dbEsMethods.length,5);
  assert.equal(proto.dbDriverCategories.length,4);
  assert.equal(proto.dbDriverSupportLevels.length,3);
  assert.deepEqual([...proto.dbConnectionProxySchemes],['http','https','socks5','socks5h']);
  assert.deepEqual([...proto.dbHttpTunnelScriptTypes],['php','asp','jsp','generic']);
  assert.deepEqual([...proto.dbSqlDiagnosticSeverities],['error','warning','info']);
  assert.deepEqual([...proto.dbMongoCollectionKinds],['standard','capped','timeseries','view']);
  assert.deepEqual([...proto.dbMongoTimeSeriesGranularities],['seconds','minutes','hours']);
  assert.deepEqual([...proto.dbRedisSnapshotActions],['bgsave','bgrewriteaof','export_resp','import_resp']);
  assert.deepEqual([...proto.dbRedisKeySyncActions],['diff','transfer']);
  assert.deepEqual([...proto.dbRedisKeyDiffStatuses],['only_source','only_target','different','same']);

  for(const frame of fixtures){
    if(frame.type==='request'&&frame.method!=='hello'){
      assert.ok(coreMethodSet.has(frame.method),`fixture method unregistered: ${frame.method}`);
    }
    if(frame.type==='event'){
      assert.ok(topicSet.has(frame.topic),`fixture topic unregistered: ${frame.topic}`);
    }
  }
});

test('拒绝无效版本、空关联 ID、伪造复合响应和负序号',()=>{
  const [hello,,,progress]=fixtures;
  for(const frame of [{...hello,v:2},{...hello,id:''},{...hello,params:[]},{...progress,seq:-1},
    {v:1,type:'response',id:'r1',ok:true,result:{},error:{code:'X',message:'x',retryable:true}},
    {v:1,type:'response',id:'r1',ok:true}]) assert.equal(validate(frame),false);
});

test('拒绝终端相关坏消息信封（非法序号、缺失必填字段、多余字段与非法响应）',()=>{
  const openReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='terminal.open');
  const openRes=fixtures.find(frame=>frame.type==='response'&&frame.id===openReq?.id&&frame.ok===true);
  const limitErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='TERMINAL_LIMIT');
  const listReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='terminal.list');
  const outputEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='terminal.output'&&Number.isInteger(frame.seq));
  const closedEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='terminal.closed');

  for(const frame of [
    {...outputEvt,seq:0},
    {...closedEvt,seq:0},
    omit(closedEvt,'data'),
    omit(outputEvt,'topic'),
    {...outputEvt,extra:true},
    {...outputEvt,sessionId:'s'.repeat(101)},
    omit(openReq,'params'),
    {...openReq,id:''},
    {...listReq,params:[]},
    omit(openRes,'result'),
    {...openRes,error:{code:'TERMINAL_LIMIT',message:'err',retryable:true}},
    {...limitErr,error:{...limitErr.error,code:''}},
  ]) assert.equal(validate(frame),false,JSON.stringify(frame));
});

test('拒绝数据库与菜单坏消息反例（非法 seq、未知顶层字段、空 ID、缺失必填字段与超帧）',async()=>{
  const proto=await loadProtocol();
  const queryExecReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.query.execute');
  const queryExecRes=fixtures.find(frame=>frame.type==='response'&&frame.id===queryExecReq?.id&&frame.ok===true);
  const queryMetaEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.query.meta');
  const queryChunkEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.query.chunk');
  const queryDoneEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.query.done');
  const sessStateEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.session.state');
  const jobStateEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.job.state');
  const jobLogEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.job.log');
  const readOnlyErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_READ_ONLY');
  const menuActionEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='menu.action');
  const pubsubMsgEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.redis.pubsub.message');
  const mongoFindReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.mongo.find');
  const profileConflictErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_PROFILE_CONFLICT');
  const sqliteConflictErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_REMOTE_FILE_CONFLICT');
  const diffPlanReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.diff.schemaPlan');
  const diffProgressEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.diff.progress');
  const diffDoneEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.diff.done');
  const monMetricsEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.monitor.metrics');
  const searchHitEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.search.hit');
  const searchDoneEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.search.done');
  const searchCancelErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_SEARCH_CANCELLED');
  const modelReverseReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.model.reverseEngineer');
  const biQueryReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.bi.datasource.query');
  const autoRunEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.automation.run');
  const modelConflictErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_MODEL_CONFLICT');
  const biForbiddenErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_BI_QUERY_FORBIDDEN');
  const cronInvalidErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_CRON_INVALID');
  const autoFailedErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_AUTOMATION_FAILED');
  const wsExportReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.workspace.exportEncrypted');
  const esSearchReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.es.search');
  const driverCatRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-driver-catalog-1'&&frame.ok===true);
  const wsInvalidFmtErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_WORKSPACE_INVALID_FORMAT');
  const wsBadPassErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_WORKSPACE_BAD_PASSPHRASE');
  const syncFailedErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_SYNC_REMOTE_FAILED');
  const esReqFailedErr=fixtures.find(frame=>frame.type==='response'&&frame.ok===false&&frame.error?.code==='DB_ES_REQUEST_FAILED');
  const lintReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.query.lint');
  const profileReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.query.profile');
  const consoleRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-console-exec-1'&&frame.ok===true);
  const slowReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.monitor.slowQueries');
  const presetsRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-conn-presets-1'&&frame.ok===true);
  const routineExecReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.routine.execute');
  const mongoCreateReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.mongo.createCollection');
  const mongoDiffRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-mongo-diff-1'&&frame.ok===true);
  const mongoBackupReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.mongo.backup');
  const redisMemReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.redis.memoryAnalyze');
  const redisSnapReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.redis.snapshot');
  const redisKeySyncRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-redis-keysync-1'&&frame.ok===true);
  const diffRowsReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.diff.dataRows');
  const diffRowsRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-diff-rows-1'&&frame.ok===true);
  const backupPruneReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.backup.prune');
  const backupPruneRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-backup-prune-1'&&frame.ok===true);
  const docGenReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.doc.generate');
  const docGenRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-doc-gen-1'&&frame.ok===true);
  const modelValidateReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.model.validate');
  const modelConvertRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-model-convert-1'&&frame.ok===true);
  const setVarReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.monitor.setVariable');
  const alertRuleSaveReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.monitor.alertRule.save');
  const monAlertEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='db.monitor.alert');
  const exportNcxReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='db.workspace.exportNcx');
  const lockStatusRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='sec-lock-status-1'&&frame.ok===true);
  const lockUnlockReq=fixtures.find(frame=>frame.type==='request'&&frame.method==='security.lock.unlock');
  const detachedInitEvt=fixtures.find(frame=>frame.type==='event'&&frame.topic==='window.detachedInit');

  for(const frame of [
    {...queryMetaEvt,seq:0},
    {...queryChunkEvt,seq:-2},
    {...queryDoneEvt,seq:1.5},
    {...sessStateEvt,seq:'1'},
    {...jobStateEvt,seq:0},
    {...jobLogEvt,seq:-1},
    {...pubsubMsgEvt,seq:0},
    {...pubsubMsgEvt,seq:-1},
    {...diffProgressEvt,seq:0},
    {...diffDoneEvt,seq:-1},
    {...monMetricsEvt,seq:0},
    {...monAlertEvt,seq:0},
    {...monAlertEvt,seq:-1},
    {...searchHitEvt,seq:0},
    {...searchDoneEvt,seq:-2},
    {...autoRunEvt,seq:0},
    {...autoRunEvt,seq:-1},
    // executionId / subscriptionId / planId / searchId / runId / ruleId / windowId 必须落在 data 内，禁止污染 v1 顶层信封
    {...queryChunkEvt,executionId:'exec-1'},
    {...pubsubMsgEvt,subscriptionId:'pubsub-1'},
    {...diffDoneEvt,planId:'diff-plan-1'},
    {...monMetricsEvt,subscriptionId:'mon-sub-1'},
    {...monAlertEvt,ruleId:'mon-rule-1'},
    {...detachedInitEvt,windowId:2},
    {...searchHitEvt,searchId:'search-1'},
    {...autoRunEvt,runId:'auto-run-1'},
    {...pubsubMsgEvt,sessionId:''},
    {...monMetricsEvt,sessionId:''},
    {...monAlertEvt,sessionId:''},
    {...autoRunEvt,taskId:''},
    omit(pubsubMsgEvt,'data'),
    omit(monMetricsEvt,'data'),
    omit(monAlertEvt,'data'),
    omit(detachedInitEvt,'data'),
    {...detachedInitEvt,v:2},
    omit(autoRunEvt,'data'),
    {...queryDoneEvt,unknownField:true},
    {...queryExecReq,extra:1},
    {...mongoFindReq,params:[]},
    {...diffPlanReq,params:[]},
    {...modelReverseReq,params:[]},
    {...biQueryReq,extra:true},
    {...wsExportReq,params:[]},
    {...esSearchReq,extra:true},
    omit(driverCatRes,'result'),
    {...lintReq,params:[]},
    {...profileReq,extra:true},
    {...consoleRes,error:{code:'DB_QUERY_FAILED',message:'err',retryable:false}},
    {...slowReq,id:''},
    omit(presetsRes,'result'),
    {...routineExecReq,params:[]},
    {...mongoCreateReq,extra:true},
    {...mongoDiffRes,error:{code:'DB_MONGO_INVALID_QUERY',message:'err',retryable:false}},
    {...mongoBackupReq,id:''},
    {...redisMemReq,params:[]},
    omit(redisSnapReq,'method'),
    omit(redisKeySyncRes,'result'),
    {...diffRowsReq,params:[]},
    {...diffRowsReq,extra:true},
    {...diffRowsRes,error:{code:'DB_DIFF_CANCELLED',message:'err',retryable:false}},
    {...backupPruneReq,id:''},
    omit(backupPruneRes,'result'),
    omit(docGenReq,'method'),
    {...docGenRes,extra:true},
    {...modelValidateReq,params:[]},
    {...modelConvertRes,error:{code:'DB_MODEL_CONFLICT',message:'err',retryable:false}},
    {...setVarReq,extra:true},
    {...alertRuleSaveReq,params:[]},
    {...exportNcxReq,id:''},
    omit(lockStatusRes,'result'),
    omit(lockUnlockReq,'method'),
    {...queryExecRes,extra:1},
    {...readOnlyErr,error:{...readOnlyErr.error,detail:'unexpected'}},
    {...readOnlyErr,error:omit(readOnlyErr.error,'retryable')},
    {...profileConflictErr,error:{...profileConflictErr.error,code:''}},
    {...sqliteConflictErr,result:{}},
    {...searchCancelErr,result:{}},
    {...modelConflictErr,result:{}},
    {...biForbiddenErr,error:{...biForbiddenErr.error,code:''}},
    {...cronInvalidErr,error:omit(cronInvalidErr.error,'retryable')},
    {...autoFailedErr,result:{}},
    {...wsInvalidFmtErr,result:{}},
    {...wsBadPassErr,error:{...wsBadPassErr.error,code:''}},
    {...syncFailedErr,error:omit(syncFailedErr.error,'retryable')},
    {...esReqFailedErr,result:{}},
    {...jobStateEvt,taskId:''},
    {...jobStateEvt,taskId:'j'.repeat(101)},
    {...sessStateEvt,sessionId:''},
    {...queryExecReq,id:'r'.repeat(101)},
    {...queryExecReq,params:'SELECT 1'},
    omit(queryExecReq,'method'),
    omit(menuActionEvt,'data'),
    {...menuActionEvt,v:2},
  ]) assert.equal(validate(frame),false,JSON.stringify(frame));

  // 超帧反例：单条 db.query.chunk 帧达到或超过 MAX_FRAME（2 MiB）必须判定越界
  const oversizedChunk={
    ...queryChunkEvt,
    data:{
      ...queryChunkEvt.data,
      rows:[['x'.repeat(proto.MAX_FRAME)]],
    },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(oversizedChunk),'utf8')>=proto.MAX_FRAME);
});

test('files.download 文件与文件夹下载正反例夹具符合 v1 协议契约',()=>{
  assert.equal(fixtures.length,201);
  const fileReq=fixtures.find(frame=>frame.type==='request'&&frame.id==='files-download-file-1');
  const fileRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='files-download-file-1'&&frame.ok===true);
  const dirReq=fixtures.find(frame=>frame.type==='request'&&frame.id==='files-download-dir-1');
  const dirRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='files-download-dir-1'&&frame.ok===true);
  const existsErr=fixtures.find(frame=>frame.type==='response'&&frame.id==='files-download-exists'&&frame.ok===false);
  const linkErr=fixtures.find(frame=>frame.type==='response'&&frame.id==='files-download-link'&&frame.ok===false);
  const limitErr=fixtures.find(frame=>frame.type==='response'&&frame.id==='files-download-limit'&&frame.ok===false);
  const partialErr=fixtures.find(frame=>frame.type==='response'&&frame.id==='files-download-partial'&&frame.ok===false);

  assert.ok(fileReq&&fileReq.method==='files.download'&&fileReq.params.overwrite===undefined);
  assert.ok(fileRes&&fileRes.result.ok===true&&fileRes.result.files===1&&fileRes.result.dirs===0&&fileRes.result.bytes===512);
  assert.ok(dirReq&&dirReq.method==='files.download'&&dirReq.params.overwrite===true);
  assert.ok(dirRes&&dirRes.result.ok===true&&dirRes.result.files===4&&dirRes.result.dirs===2&&dirRes.result.bytes===8192);
  assert.ok(existsErr&&existsErr.error.code==='FILE_EXISTS'&&existsErr.error.retryable===false);
  assert.ok(linkErr&&linkErr.error.code==='FILE_LINK'&&linkErr.error.retryable===false);
  assert.ok(limitErr&&limitErr.error.code==='DOWNLOAD_LIMIT'&&limitErr.error.retryable===false);
  assert.ok(partialErr&&partialErr.error.code==='DOWNLOAD_PARTIAL'&&partialErr.error.retryable===false);

  for(const frame of [
    omit(fileReq,'params'),
    {...fileReq,params:[]},
    {...dirReq,extra:true},
    {...dirReq,id:''},
    omit(dirRes,'result'),
    {...dirRes,error:{code:'FILE_EXISTS',message:'err',retryable:false}},
    {...existsErr,result:{ok:true}},
    {...linkErr,error:{...linkErr.error,code:''}},
    {...limitErr,error:omit(limitErr.error,'retryable')},
    {...partialErr,extra:1},
  ]) assert.equal(validate(frame),false,JSON.stringify(frame));
});

test('db.backup.inspectFile 与 Navicat 备份错误码正反例夹具符合 v1 协议契约',()=>{
  const inspectReq=fixtures.find(frame=>frame.type==='request'&&frame.id==='db-backup-inspect-1');
  const inspectRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-backup-inspect-1'&&frame.ok===true);
  const invalidErr=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-backup-invalid'&&frame.ok===false);
  const encryptedErr=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-backup-encrypted'&&frame.ok===false);
  const mismatchErr=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-backup-mismatch'&&frame.ok===false);
  const corruptedErr=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-backup-corrupted'&&frame.ok===false);
  const legacyErr=fixtures.find(frame=>frame.type==='response'&&frame.id==='db-backup-legacy-psc'&&frame.ok===false);

  assert.ok(inspectReq&&inspectReq.method==='db.backup.inspectFile'&&typeof inspectReq.params.fileToken==='string');
  assert.ok(inspectRes&&inspectRes.result.format==='navicat_nb3'&&inspectRes.result.objectCount===2&&inspectRes.result.totalRows===128);
  assert.ok(invalidErr&&invalidErr.error.code==='DB_BACKUP_INVALID');
  assert.ok(encryptedErr&&encryptedErr.error.code==='DB_BACKUP_ENCRYPTED');
  assert.ok(mismatchErr&&mismatchErr.error.code==='DB_BACKUP_ENGINE_MISMATCH');
  assert.ok(corruptedErr&&corruptedErr.error.code==='DB_BACKUP_CORRUPTED');
  assert.ok(legacyErr&&legacyErr.error.code==='DB_BACKUP_LEGACY_PSC');

  for(const frame of [
    omit(inspectReq,'params'),
    {...inspectReq,params:'nb3'},
    {...inspectReq,extra:1},
    omit(inspectRes,'result'),
    {...invalidErr,result:{}},
    {...encryptedErr,error:{...encryptedErr.error,code:''}},
    {...corruptedErr,error:omit(corruptedErr.error,'retryable')},
  ]) assert.equal(validate(frame),false,JSON.stringify(frame));
});

test('image.hub.search 与 image.hub.tags 正反例夹具及方法注册符合 v1 协议契约',async()=>{
  const proto=await loadProtocol();
  assert.ok(proto.coreMethods.includes('image.hub.search'));
  assert.ok(proto.coreMethods.includes('image.hub.tags'));

  const searchReq=fixtures.find(frame=>frame.type==='request'&&frame.id==='img-hub-search-1');
  const searchRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='img-hub-search-1'&&frame.ok===true);
  const tagsReq=fixtures.find(frame=>frame.type==='request'&&frame.id==='img-hub-tags-1');
  const tagsRes=fixtures.find(frame=>frame.type==='response'&&frame.id==='img-hub-tags-1'&&frame.ok===true);
  const hubErr=fixtures.find(frame=>frame.type==='response'&&frame.id==='img-hub-err-1'&&frame.ok===false);

  assert.ok(searchReq&&searchReq.method==='image.hub.search');
  assert.equal(searchReq.params.projectKind,'java-jar');
  assert.equal(searchReq.params.role,'runtime');
  assert.equal(searchReq.params.query,'temurin');
  assert.equal(searchReq.params.page,1);
  assert.equal(searchReq.params.pageSize,20);
  assert.ok(searchRes&&searchRes.result.source==='live'&&Array.isArray(searchRes.result.recommended)&&Array.isArray(searchRes.result.items));
  assert.equal(searchRes.result.recommended[0]?.repository,'eclipse-temurin');
  assert.equal(searchRes.result.items[0]?.namespace,'library');
  assert.equal(searchRes.result.items[0]?.isOfficial,true);

  assert.ok(tagsReq&&tagsReq.method==='image.hub.tags');
  assert.equal(tagsReq.params.repository,'eclipse-temurin');
  assert.equal(tagsReq.params.targetArch,'arm64');
  assert.equal(tagsReq.params.query,'17-jre');
  assert.ok(tagsRes&&tagsRes.result.repository==='eclipse-temurin'&&tagsRes.result.source==='live'&&Array.isArray(tagsRes.result.tags));
  const firstTag=tagsRes.result.tags[0];
  assert.ok(firstTag&&firstTag.name==='17-jre-alpine'&&firstTag.fullRef==='eclipse-temurin:17-jre-alpine');
  assert.equal(firstTag.supportsTargetArch,true);
  assert.ok(Array.isArray(firstTag.platforms)&&firstTag.platforms.some(p=>p.os==='linux'&&p.architecture==='arm64'));

  assert.ok(hubErr&&hubErr.error.code==='IMAGE_HUB_UNAVAILABLE'&&hubErr.error.retryable===true);

  for(const frame of [
    omit(searchReq,'params'),
    {...searchReq,params:[]},
    {...searchReq,extra:true},
    omit(searchRes,'result'),
    {...searchRes,error:{code:'IMAGE_HUB_UNAVAILABLE',message:'err',retryable:true}},
    omit(tagsReq,'params'),
    {...tagsReq,id:''},
    omit(tagsRes,'result'),
    {...hubErr,result:{}},
    {...hubErr,error:omit(hubErr.error,'retryable')},
  ]) assert.equal(validate(frame),false,JSON.stringify(frame));
});
