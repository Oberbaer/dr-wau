'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const moduleStub={exports:{}};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../app.js'),'utf8'),{module:moduleStub,exports:moduleStub.exports,require(id){
  if(id==='homey')return {App:class{}};
  if(id==='homey-api')return {};
  if(id==='./backup/app')return class{};
  return require(path.join(__dirname,'..',id));
}});
test('incomplete Advanced Flow reads are bounded and retain partial coverage on failure',async()=>{
 const app=new moduleStub.exports(),settings=new Map(),empty=async()=>({});
 let active=0,maximum=0;const calls=[];
 app.findingAnnotations={};app.watchdogConfig={ignoredZoneIds:[]};
 app.homey={settings:{set:(key,value)=>settings.set(key,value)}};
 app.ensureApi=async()=>({flow:{getFlows:empty,getFlowFolders:empty,
  getAdvancedFlows:async()=>Object.fromEntries(Array.from({length:10},(_,i)=>['synthetic-'+i,{id:'synthetic-'+i,name:'Synthetic '+i}])),
  getAdvancedFlow:async({id})=>{calls.push(id);active++;maximum=Math.max(maximum,active);await new Promise(r=>setImmediate(r));active--;
   if(id==='synthetic-4')throw Error('Synthetic unavailable detail');return {id,name:id,cards:{}};}},
  devices:{getDevices:empty},logic:{getVariables:empty},apps:{getApps:empty},zones:{getZones:empty}});
 const report=await app.runScan('synthetic');
 assert.equal(maximum,3);assert.equal(calls.length,10);assert.equal(new Set(calls).size,10);
 assert.equal(report.coverage['advancedFlow:synthetic-4'].ok,false);
 assert(report.findings.some(f=>f.code==='advanced_not_readable'));
 assert.equal(settings.get('latest_report_v1'),report);
 assert.equal(app.scanPromise,null);
});

test('complete preview survives unavailable process and system metrics and retains the same Flow findings', async t => {
 const {analyzeSnapshot}=require('../lib/analyzer');
 const denied=Object.assign(new Error('restricted metrics'),{code:'EPERM'});
 for(const method of ['memoryUsage','cpuUsage','uptime']) t.mock.method(process,method,()=>{throw denied;});
 const app=new moduleStub.exports(),empty=async()=>({});
 const variable='10000000-0000-4000-8000-000000000001';
 const normalFlows={a:{id:'a',name:'Standard',enabled:true,trigger:{id:'homey:manager:flow:trigger'},actions:[{
  id:'homey:manager:flow:start_advanced_flow',args:{advanced_flow:{id:'b'},custom:{token:`homey:manager:logic|${variable}`}},
 } ]}};
 const advancedFlows={b:{id:'b',name:'Advanced',enabled:true,cards:{
  root:{type:'start',outputSuccess:['action','absent']},action:{id:'homey:device:missing:toggle',type:'action'},
 }}};
 const calls=[];
 app.watchdogConfig={ignoredZoneIds:[]};
 app.homey={settings:{set(){assert.fail('read-only preview wrote settings');}}};
 app.ensureApi=async()=>({flow:{getFlowFolders:empty},devices:{getDevices:empty},logic:{getVariables:empty},apps:{getApps:empty},zones:{getZones:empty},
  system:{getInfo:async()=>({uptime:20}),getStorageInfo:async()=>{throw denied;}}});
 app.createBackupFlowReader=async()=>async(type,onFlow)=>{
  calls.push(type);
  for(const [id,row] of Object.entries(type==='standard'?normalFlows:advancedFlows)) await onFlow(id,row);
 };
 const actual=await app.previewScan();
 const expected=analyzeSnapshot({normalFlows,advancedFlows,generatedAt:actual.generatedAt});
 assert.deepEqual(calls,['standard','advanced']);
 assert.deepEqual(actual.findings,expected.findings);
 assert.deepEqual(actual.score,expected.score);
 assert.deepEqual(actual.deviceFlows,expected.deviceFlows);
 assert(Object.values(actual.coverage).every(row=>row.ok));
 assert.equal(actual.resources.appRssBytes,null);
 assert.equal(actual.resources.appCpuMicros,null);
 assert.equal(actual.resources.appUptimeSeconds,null);
 assert(Number.isFinite(actual.resources.appHeapBytes));
 assert.equal(actual.resources.homeyUptimeSeconds,20);
 assert.equal(actual.resources.homeyStorageFreeBytes,null);
});

test('scan previews and watchdog views coalesce and cannot overlap heavy diagnostics', async () => {
 const app=new moduleStub.exports();
 const calls=[];
 let finish;
 app.performScan=async()=>{calls.push('scan'); await new Promise(resolve=>{finish=resolve;}); throw Error('read failed');};
 app.readWatchdogOverview=async()=>{calls.push('watchdog'); return {ok:true};};
 const scans=[app.previewScan(),app.previewScan()];
 const views=[app.getWatchdogOverview(),app.getWatchdogOverview()];
 await Promise.resolve();
 assert.deepEqual(calls,['scan']);
 finish();
 for(const scan of scans) await assert.rejects(scan,/read failed/);
 for(const view of views) assert.deepEqual(await view,{ok:true});
 assert.deepEqual(calls,['scan','watchdog']);
});
