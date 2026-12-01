import test from 'node:test';import assert from 'node:assert/strict';import{readFile}from'node:fs/promises';import vm from'node:vm';
import{driverLoadPayload}from'../../shared/driverLoadPayload.js';import{groupDriverLoads,driverListDay,driverMoveLabel}from'../../src/utils/driverLoadList.js';
const base={id:'LD-1',status:'Dispatched',driver:'D1',containerNumber:'MRSU1234567',customer:'Customer',driverRate:'75',rate:'900',detention:'300',customerExtraCharges:[{amount:400}],invoice:{total:900},notes:'Private customer rate',secret:'private',moves:[{id:'M1',driverId:'D1',driverRate:'75',moveType:'DROP',status:'Assigned',origin:'Port',destination:'Customer',secret:'private'},{id:'M2',driverId:'D2',driverRate:'80',moveType:'PICKUP_RETURN',status:'Planned'}]};base.currentMove=base.moves[0];
test('driver projection contains own operational pay and removes customer identity and customer/other-driver financial data at every depth',()=>{
 const original=structuredClone(base);const result=driverLoadPayload({...base,documents:[{id:'INV',category:'Invoice',name:'Invoice',url:'/invoice'},{id:'POD',category:'POD',filePath:'/private/file',url:'/pod'}]},'D1');
 assert.equal(result.driverRate,'75');assert.equal(Object.hasOwn(result,'customer'),false);assert.equal(result.currentMove.driverRate,'75');assert.equal(result.moves.length,1);assert.deepEqual(result.documents.map(doc=>doc.id),['POD']);
 for(const key of ['rate','detention','customerExtraCharges','invoice','notes','secret'])assert.equal(Object.hasOwn(result,key),false,key);
 assert.equal(result.currentMove.secret,undefined);assert.equal(result.documents[0].filePath,undefined);assert.deepEqual(base,original);
});
test('completion owner wins over old assignment; zero and legacy movement pay remain valid',()=>{
 const load={...base,moves:[{...base.moves[0],completedBy:'D2'}],currentMove:{...base.currentMove,completedBy:'D2'}};
 assert.equal(driverLoadPayload(load,'D1').moves.length,0);assert.equal(driverLoadPayload(load,'D1').currentMove,null);
 assert.equal(driverLoadPayload({...base,currentMove:{...base.currentMove,driverRate:'0'}},'D1').driverRate,'0');
 assert.equal(driverLoadPayload({...base,currentMove:null,moves:[]},'D1').driverRate,'75');
});
test('group list by appointment day with chronological groups and undated loads last',()=>{
 const loads=[{id:'tomorrow',appointmentTime:'2026-11-28T09:00'},{id:'none'},{id:'today',appointmentTime:'2026-11-27T12:00'}];
 assert.deepEqual(groupDriverLoads(loads,'active','D1').map(group=>[group.day,group.loads[0].id]),[['2026-11-27','today'],['2026-11-28','tomorrow'],['','none']]);assert.equal(loads[0].id,'tomorrow');
 assert.equal(driverListDay({appointmentTime:'2026-11-28T02:00:00Z'},'active','D1'),'2026-11-27');
 assert.equal(driverMoveLabel(base),'DROP');
});
test('Completed groups use actual completion dates, newest first; legacy pickup date stays intact',()=>{
 const loads=[{id:'old',completedAt:'2026-11-25T18:00:00Z'},{id:'new',completedAt:'2026-11-27T18:00:00Z'}];
 assert.equal(groupDriverLoads(loads,'completed','D1')[0].loads[0].id,'new');
 assert.equal(driverListDay({movementMode:'DropHook',dropMoveStatus:'Complete',pickupMoveStatus:'Dispatched',hookReadyAt:'2026-11-28T12:00',appointmentTime:'2026-11-27T12:00'},'active','D1'),'2026-11-28');
});
test('financial customer packet and raw port-check endpoints reject drivers before reading data',async()=>{
 const source=await readFile(new URL('../server.js',import.meta.url),'utf8');
 for(const [start,end]of [["app.get('/api/loads/:id/customer-packet'","app.post('/api/loads/:id/documents'"],["app.get('/api/loads/:id/port-houston-check'","app.get('/api/customers'"]]){
  let handler;vm.runInNewContext(source.slice(source.indexOf(start),source.indexOf(end,source.indexOf(start))),{app:{get:(_path,...handlers)=>handler=handlers.at(-1)},authenticate:()=>{}});
  let code;await handler({user:{role:'driver'}},{status:value=>{code=value;return{json:()=>{}};}});assert.equal(code,403);
 }
});

test('legacy POD type remains visible and partial location responses do not erase existing movement/doc state',()=>{
 const legacy=driverLoadPayload({id:'L',driverRate:'75',documents:[{id:'OLD',type:'POD',name:'Legacy POD'}]},'D1');assert.equal(legacy.documents.length,1);
 const partial=driverLoadPayload({id:'L',driverRate:'75',pickup:'Port',rate:'900'},'D1');
 assert.equal(Object.hasOwn(partial,'moves'),false);assert.equal(Object.hasOwn(partial,'currentMove'),false);assert.equal(Object.hasOwn(partial,'documents'),false);assert.equal(partial.rate,undefined);
});
