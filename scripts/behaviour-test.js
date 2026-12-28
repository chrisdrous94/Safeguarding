'use strict';
const fs=require('node:fs');
const vm=require('node:vm');
const assert=require('node:assert/strict');
const script=fs.readFileSync('apps-script-db.gs','utf8');
const env={Date,Session:{getScriptTimeZone:()=> 'UTC'},Utilities:{
  formatDate:d=>d.toISOString().slice(0,10),getUuid:()=>String(ledger.length)
}};
vm.runInNewContext(script,env);
const ledger=[['id','decision']];
const incident=['01/02/2026 12:00','01/02/2026','11:30','Student One','6','Conflict','Staff','Red','Hall','Note','Support','','Yes'];
const tab=(name,rows)=>({getName:()=>name,getDataRange:()=>({getValues:()=>rows}),
  getLastRow:()=>rows.length,getRange:()=>({getValues:()=>rows.slice(1)})});
const header=['Timestamp','Date','Time of incident','Student','Grade','Incident type','Teacher','Card','Location','Description','Measures','Additional','Injury'];
const raw=tab('Form responses',[header,incident,[...incident.slice(0,3),'Other',...incident.slice(4)]]);
const routed=tab('Primary',[header,incident]);
const names=tab('Student names',[[],['Student One','same','Student A']]);
const tabs=[raw,routed,names];
const source={getId:()=>1,getSheets:()=>tabs,getSheetByName:n=>tabs.find(t=>t.getName()===n)};
const user={id:'u',role:'Lead DSL',firstName:'Test',lastName:'Lead'};
let override=null, openedId;
Object.assign(env,{loadUsers:()=>[{...user,active:true}],PropertiesService:{getScriptProperties:()=>({getProperty:()=>override})},
  SpreadsheetApp:{openById:id=>{openedId=id;return source;},getActiveSpreadsheet:()=>({getId:()=>2})},
  getOrCreateSheet:()=>({...tab('ledger',ledger),appendRow:row=>ledger.push(row)}),
  withLock:f=>f(),loadStudentMetaMap:()=>({s1:{}}),getSendCasesFresh:()=>({data:[{studentId:"s1",status:"Active"}]}),getCases:()=>({data:[]}),bumpDataVersion:()=>{}});
const read=()=>env.behaviourAction(user,{action:'getBehaviour'}).data;
read();
assert.equal(openedId,'17GTqzvpNpoZqwBQae97mUu2_7joOAeEk04vxpkZaIPs');
override='alternate-workbook';
read();
assert.equal(openedId,override);
assert.equal(env.behaviourAction({...user,role:'Teacher'},{action:'getBehaviour'}).ok,false);
assert.equal(env.behaviourAction({...user,role:'Teacher'},{action:'reviewBehaviour'}).ok,false);
const rows=read();
assert.equal(rows.length,2);
assert.equal(rows[0].phase,'Primary');
assert.equal(rows[1].phase,'Unrouted');
assert.equal(rows[0].student,'Student A');
assert.equal(rows[0].studentId,'');
const key=rows[0].key;
tabs.push(tab('Incident activity',[[],['1',key,'','comment','','','Staff','Visible'],['2',key,'','comment','','','Staff','Deleted','','',1]]));
assert.equal(read()[0].activity.length,1);
const decide=(status,previous='',studentId='s1')=>env.behaviourAction(user,{action:'reviewBehaviour',key,studentId,status,previous,note:'Test'});
assert.equal(decide('Linked','','unknown').ok,false);
assert.equal(decide('Linked').ok,true);
assert.equal(read()[0].sendStatus,'Active');
assert.equal(decide('Closed').ok,false);
assert.equal(decide('Monitoring','1').ok,true);
assert.equal(read()[0].reviews.length,2);
assert.equal(decide('Unlinked','2').ok,true);
assert.equal(read()[0].studentId,'');
assert.equal(read()[0].reviews.length,0);
console.log('PASS: role checks, routing, duplicate removal, confirmed names, activity, linking, stale reviews and unlinking.');
