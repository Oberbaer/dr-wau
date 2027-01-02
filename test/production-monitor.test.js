'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {deliver,availability} = require('../lib/production-monitor');
const {evaluateBatteryDevices} = require('../lib/battery-watchdog');
const HOUR=3600000;
const start=Date.parse('2026-10-19T10:00:00Z');
const row=(id,priority,phase='existing')=>({id,priority,phase,target:id,title:{de:'Befund'}});

test('persisted schedule resumes 15-minute, hourly and six-hour checks and records backup changes',async()=>{
  const {tick}=require('../lib/production-monitor');
  const values=new Map();
  const settings={get:k=>structuredClone(values.get(k)),set:(k,v)=>values.set(k,structuredClone(v))};
  const api={call:async()=>({}),zones:{getZones:async()=>({})},apps:{getApps:async()=>({})}};
  const app={homey:{settings},watchdogConfig:{enabled:true,production:true,timeline:false,ignoredDeviceIds:[],ignoredZoneIds:[],deviceProfiles:{}},
    ensureApi:async()=>api,withDiagnosticWork:fn=>fn(),runBatteryWatchdog:async()=>{},runScan:async()=>({changes:{complete:true}}),
    getReport:()=>null,getBackupDiagnostics:()=>({startedAt:start,memory:{heapUsed:1000}}),backupDiagnosis:()=>({status:'ok',lastSuccess:start})};
  await tick(app,start);
  for(let i=1;i<=24;i++)await tick({...app},start+i*HOUR/4);
  const state=settings.get('production_monitor_v1');
  assert.equal(state.stats.availability,25);
  assert.equal(state.stats.devices,7);
  assert.equal(state.stats.health,2);
  assert.equal(state.stats.errors,0);
  app.backupDiagnosis=()=>({status:'error',attempts:3,lastAttempt:start+6*HOUR});
  await tick(app,start+6*HOUR+60000);
  assert.equal(settings.get('production_monitor_v1').stats.open.high,1);
});

test('opening summary, per-route retries, immediate critical changes, recovery and restart suppression', async()=>{
  const sent=[];
  let fail=true;
  const app={watchdogConfig:{timeline:true,pushUserIds:['chosen']},homey:{settings:{set(){}}},async deliverWatchdogRoute(route,text){
    if(route==='push:chosen' && fail) throw Error('offline');
    sent.push({route,text});return true;
  }};
  let state={routes:{},stats:{deliveries:0,deliveryErrors:0}};
  const rows=[row('a','critical'),row('b','medium'),row('c','low')];
  await deliver(app,state,rows,start);
  assert.equal(sent.length,1);assert.match(sent[0].text,/Eröffnungsbericht/);
  fail=false;
  await deliver(app,state,rows,start+HOUR);
  assert.equal(sent.length,2);
  state=structuredClone(state);
  await deliver(app,state,[...rows,row('fresh','critical')],start+2*HOUR);
  assert.equal(sent.length,4);assert.match(sent[3].text,/fresh/);
  await deliver(app,state,[...rows,row('fresh','critical','unverified')],start+3*HOUR);
  assert.equal(sent.length,4);
  await deliver(app,state,[...rows,row('fresh','critical','resolved')],start+4*HOUR);
  assert.equal(sent.length,6);assert.match(sent[5].text,/Bestätigt behoben/);
  await deliver(app,state,rows,start+24*HOUR);
  assert.equal(sent.length,7);
});

test('medium and low findings are grouped on the local calendar including Sunday evening', async()=>{
  const {messagePlan}=require('../lib/production-monitor');
  const receipt={opened:start,cases:{}};
  const rows=[row('medium','medium'),row('low','low')];
  assert.equal(messagePlan(receipt,rows,Date.parse('2027-01-03T16:59:00Z')).text,undefined);
  const plan=messagePlan(receipt,rows,Date.parse('2027-01-03T17:00:00Z'));
  assert.match(plan.text,/Wochenbericht/);assert.equal(plan.selected.length,2);
});

test('availability only resolves on confirmed true and respects zone exclusions',()=>{
  const config={ignoredDeviceIds:[],ignoredZoneIds:['other'],deviceProfiles:{}};
  const scan=(available,previous={})=>availability([{id:'sensor',name:'Sensor',available},{id:'excluded',zone:'other',available:false}],{},config,previous);
  const first=scan(false);
  assert.equal(Object.keys(first).length,1);assert.equal(scan(true,first)['unavailable_device:sensor'].phase,'resolved');
  assert.equal(scan(null,first)['unavailable_device:sensor'],undefined);
});

for (const [label,days,native] of [['first',52.8,null],['second',67,true]]) {
  test('confirmed contact profile detects historical '+label+' gap and accepts only fresh interaction as recovery',()=>{
    const until=start+days*24*HOUR;
    const device={id:'window',name:'Contact',available:true,driverId:'homey:app:example:contact',capabilities:['alarm_contact','measure_battery'],
      lastSeenAt:native?until:null,capabilitiesObj:{alarm_contact:{value:false,lastUpdated:start},measure_battery:{value:100,lastUpdated:start-48*HOUR}}};
    const config={deviceProfiles:{window:{mode:'manual',profile:'contact',warningAfterHours:168}},timeline:true};
    const check=now=>evaluateBatteryDevices([device],{},config,now).assessments[0].heartbeat.activity;
    assert.equal(check(until).severity,'critical');
    device.capabilitiesObj.alarm_contact.lastUpdated=until+1;
    assert.equal(check(until+1).status,'normal');
  });
}
