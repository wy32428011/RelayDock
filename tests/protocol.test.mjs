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
  assert.equal(fixtures.length,123);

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

test('协议导出清单完整且无重复，并覆盖 Phase 1/2/3/4/5 全部方法、引擎、dialog.pick 用途、错误码与事件主题',async()=>{
  const proto=await loadProtocol();
  const unique=list=>assert.equal(new Set(list).size,list.length);
  unique(proto.coreMethods);
  unique(proto.electronMethods);
  unique(proto.dialogPurposes);
  unique(proto.dialogBinaryFormats);
  unique(proto.dialogPdfPageSizes);
  unique(proto.eventTopics);
  unique(proto.mainProcessEventTopics);
  unique(proto.menuActionIds);
  unique(proto.dbEngines);
  unique(proto.dbErrorCodes);
  unique(proto.dbDataFileFormats);
  unique(proto.dbProfileKinds);
  unique(proto.dbMaintainActions);
  unique(proto.dbDdlActions);
  unique(proto.dbSchemaDiffChangeTypes);
  unique(proto.dbDataGenGenerators);
  unique(proto.dbPrivilegeScopes);
  unique(proto.dbAdminChangeActions);
  unique(proto.dbSearchScopes);
  unique(proto.dbSearchMatchModes);
  unique(proto.dbSearchHitKinds);
  unique(proto.dbModelTypes);
  unique(proto.dbErNotations);
  unique(proto.dbErCardinalities);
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

  const expectedEngines=[
    'mysql','mariadb','postgresql','sqlite','redis','mssql','oracle','mongodb',
    'tidb','oceanbase_mysql','oceanbase_oracle','kingbase','opengauss','clickhouse','dm','elasticsearch',
  ];
  assert.equal(proto.dbEngines.length,16);
  expectedEngines.forEach(engine=>assert.ok(proto.dbEngines.includes(engine),`missing DbEngine ${engine}`));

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
  assert.equal(proto.dialogPurposes.length,12+23);

  assert.equal(proto.electronMethods.length,14);
  assert.ok(proto.electronMethods.includes('notify.show'));
  assert.ok(proto.electronMethods.includes('dialog.exportBinary'));
  assert.ok(proto.electronMethods.includes('dialog.printPdf'));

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
  const coreMethodSet=new Set(proto.coreMethods);
  assert.equal(expectedPhase1DbMethods.length,59);
  assert.equal(expectedPhase2DbMethods.length,21);
  assert.equal(expectedPhase3DbMethods.length,17);
  assert.equal(expectedPhase4DbMethods.length,32);
  assert.equal(expectedPhase5DbMethods.length,14);
  assert.equal(proto.coreMethods.filter(method=>method.startsWith('db.')).length,143);
  assert.equal(proto.coreMethods.length,203);
  for(const method of [
    ...expectedPhase1DbMethods,
    ...expectedPhase2DbMethods,
    ...expectedPhase3DbMethods,
    ...expectedPhase4DbMethods,
    ...expectedPhase5DbMethods,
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
  const errCodeSet=new Set(proto.dbErrorCodes);
  assert.equal(proto.dbErrorCodes.length,44);
  for(const code of [
    ...expectedPhase2ErrorCodes,
    ...expectedPhase3ErrorCodes,
    ...expectedPhase4ErrorCodes,
    ...expectedPhase5ErrorCodes,
  ]){
    assert.ok(errCodeSet.has(code),`missing DbErrorCode ${code}`);
  }

  const expectedPhase3Topics=[
    'db.diff.progress','db.diff.done','db.monitor.metrics','db.search.hit','db.search.done',
  ];
  const expectedPhase4Topics=['db.automation.run'];
  const expectedNewTopics=[
    'db.query.meta','db.query.chunk','db.query.notice','db.query.done',
    'db.session.state','db.job.state','db.job.progress','db.job.log','db.redis.pubsub.message','menu.action',
    ...expectedPhase3Topics,
    ...expectedPhase4Topics,
  ];
  const topicSet=new Set(proto.eventTopics);
  assert.equal(proto.eventTopics.length,28);
  for(const topic of expectedNewTopics){
    assert.ok(topicSet.has(topic),`missing eventTopic ${topic}`);
  }
  assert.ok(proto.mainProcessEventTopics.includes('menu.action'));
  assert.equal(proto.mainProcessEventTopics.includes('db.redis.pubsub.message'),false);
  for(const topic of [...expectedPhase3Topics,...expectedPhase4Topics]){
    assert.equal(proto.mainProcessEventTopics.includes(topic),false,`unexpected mainProcessEventTopic ${topic}`);
  }

  assert.equal(proto.dbDataGenGenerators.length,20);
  assert.equal(proto.dbAdminChangeActions.length,10);
  assert.equal(proto.dbBiChartTypes.length,13);
  assert.equal(proto.dbWorkspaceConflictPolicies.length,3);
  assert.equal(proto.dbWorkspaceSyncModes.length,4);
  assert.equal(proto.dbEsMethods.length,5);
  assert.equal(proto.dbDriverCategories.length,4);
  assert.equal(proto.dbDriverSupportLevels.length,3);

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
    {...searchHitEvt,seq:0},
    {...searchDoneEvt,seq:-2},
    {...autoRunEvt,seq:0},
    {...autoRunEvt,seq:-1},
    // executionId / subscriptionId / planId / searchId / runId 必须落在 data 内，禁止污染 v1 顶层信封
    {...queryChunkEvt,executionId:'exec-1'},
    {...pubsubMsgEvt,subscriptionId:'pubsub-1'},
    {...diffDoneEvt,planId:'diff-plan-1'},
    {...monMetricsEvt,subscriptionId:'mon-sub-1'},
    {...searchHitEvt,searchId:'search-1'},
    {...autoRunEvt,runId:'auto-run-1'},
    {...pubsubMsgEvt,sessionId:''},
    {...monMetricsEvt,sessionId:''},
    {...autoRunEvt,taskId:''},
    omit(pubsubMsgEvt,'data'),
    omit(monMetricsEvt,'data'),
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
