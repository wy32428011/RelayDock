import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';

const schema=JSON.parse(readFileSync(new URL('../packages/protocol/envelope.schema.json',import.meta.url),'utf8'));
const validate=new Ajv2020().compile(schema);
const fixtures=readFileSync(new URL('../testdata/protocol.jsonl',import.meta.url),'utf8').trim().split(/\r?\n/u).map(line=>JSON.parse(line));
const omit=(frame,key)=>Object.fromEntries(Object.entries(frame).filter(([name])=>name!==key));

test('共享 v1 请求、响应、进度与终端事件符合 JSON Schema',()=>{
  fixtures.forEach(frame=>assert.equal(validate(frame),true,JSON.stringify(validate.errors)));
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
