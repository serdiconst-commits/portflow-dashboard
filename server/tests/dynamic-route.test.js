import test from 'node:test';
import assert from 'node:assert/strict';
import {createDb} from './fixtures/payrollDb.js';
import {dbRun,dbGet,dbAll} from '../services/dbUtils.js';
import {advanceRoute,saveRoute,routeTransaction} from '../services/dynamicRoute.js';
import {routeSnapshot} from '../../shared/routeMoves.js';
import {driverLoadPayload} from '../../shared/driverLoadPayload.js';
import {createSettlement} from '../services/driverSettlements.js';

async function setup(t){
  const db=await createDb();
  t.after(()=>db.close());
  for(const [table,columns] of Object.entries({loads:['routeRevision','driverReleasedAt','availabilityStatus','billingStatus','isDriverReleased INTEGER'],drivers:['isActive INTEGER'],load_moves:['appointment','instructions','chassisPickup','chassisReturn'],documents:['moveId']}))
    for(const col of columns) await dbRun(db,`ALTER TABLE ${table} ADD COLUMN ${col}`);
  await dbRun(db,'CREATE UNIQUE INDEX route_order ON load_moves(companyId,loadId,sequence)');
  await dbRun(db,"INSERT INTO drivers(id,companyId,name) VALUES('DRV-C','COMP-A','C')");
  await dbRun(db,"INSERT INTO loads(id,companyId,status,driver,driverRate,isDriverReleased) VALUES('L','COMP-A','In Transit','DRV-C','90',1)");
  await dbRun(db,`INSERT INTO load_moves(id,loadId,companyId,sequence,moveType,origin,destination,driverId,driverRate,status,completedBy,completedAt,startedAt) VALUES
   ('first','L','COMP-A',1,'PRE_PULL','Port','Yard','DRV-A','50','Completed','DRV-A',?,?),
   ('second','L','COMP-A',2,'DELIVERY','Yard','Customer','DRV-C','90','In Transit','','',?)`,Array(3).fill(new Date().toISOString()));
  const tx=fn=>routeTransaction(db,'COMP-A','L',fn);
  const read=()=>tx((_,l)=>l);
  const save=(l,moves)=>tx((d,row)=>saveRoute(d,row,{moves,snapshot:routeSnapshot(l)}));
  const finish=(l,status,driverId='DRV-C')=>tx((d,row)=>advanceRoute(d,row,{routeRevision:l.routeRevision,moveId:l.moves.find(m=>m.status!=='Completed')?.id,status},{role:'driver',driverId},docs=>docs.some(d=>d.category==='POD')));
  return {db,read,save,finish,original:await read()};
}
const last={moveType:'RETURN',origin:'Customer',destination:'Port',driverId:'DRV-A',driverRate:'60'};
test('pre-pull, active delivery converted to drop, included stop and return preserve individual payroll',async t=>{
  const {db,read,save,finish,original}=await setup(t);
  await save(original,[{...original.moves[1],moveType:'DROP',instructions:'Gate 2'},last]);
  const active=await read();
  assert.equal(driverLoadPayload({...active,currentMove:active.moves[1]},'DRV-C').currentMove.instructions,'Gate 2');
  await assert.rejects(finish(active,'Dropped','DRV-A'),/released/);
  await finish(active,'Dropped');
  await assert.rejects(finish(active,'Dropped'),/changed/);
  const dropped=await read();
  assert.equal(dropped.isDriverReleased,0);
  assert.equal(dropped.driver,'DRV-A');
  await save(dropped,[{...last,moveType:'EXTRA_STOP',destination:'Depot',driverRate:'0'}, {...dropped.moves[2],origin:'Depot'}]);
  await dbRun(db,'UPDATE loads SET isDriverReleased=1');
  await finish(await read(),'Delivered','DRV-A');
  await dbRun(db,'UPDATE loads SET isDriverReleased=1');
  const back=await read();
  await dbRun(db,"INSERT INTO documents(id,loadId,category,moveId) VALUES('old','L','POD','second'),('legacy','L','POD','')");
  await assert.rejects(finish(back,'Delivered','DRV-A'),/POD/);
  await dbRun(db,"INSERT INTO documents(id,loadId,category,moveId) VALUES('D','L','POD',?)",[back.moves[3].id]);
  await finish(back,'Delivered','DRV-A');
  const done=await read();
  assert.equal(done.status,'Delivered');
  assert.deepEqual(done.moves[0],original.moves[0]);
  assert.deepEqual(done.moves[1],dropped.moves[1]);
  const day=done.moves[0].completedAt.slice(0,10);
  for(const [driverId,pay] of [['DRV-A',[0,50,60]],['DRV-C',[90]]]){
    const s=await createSettlement(db,'COMP-A',{driverId,periodStart:day,periodEnd:day},'Dispatch');
    assert.deepEqual((await dbAll(db,'SELECT payAmount FROM settlement_loads WHERE settlementId=? ORDER BY payAmount',[s.id])).map(r=>r.payAmount),pay);
  }
});
test('stale plans, invalid drivers, duplicate moves, paid work and failed writes cannot corrupt a route',async t=>{
  const {db,read,save,original}=await setup(t);
  const current=original.moves[1];
  for(const rows of [[current,current],[current,{...last,driverId:'DRV-B'}],[last,current],[current,{...last,driverRate:'-1'}],[original.moves[0],current]])
    await assert.rejects(save(original,rows));
  await assert.rejects(routeTransaction(db,'COMP-B','L',()=>{}),/not found/);
  await dbRun(db,"CREATE TRIGGER test_failure BEFORE INSERT ON load_moves BEGIN SELECT RAISE(ABORT,'rollback'); END");
  await assert.rejects(save(original,[current,last]),/rollback/);
  assert.deepEqual(await read(),original);
  await dbRun(db,'DROP TRIGGER test_failure');
  await save(original,[current,last]);
  await assert.rejects(save(original,[current,last]),/changed/);
  await dbRun(db,"INSERT INTO settlement_loads(id,loadId,moveId) VALUES('S','L','second')");
  await assert.rejects(save(await read(),[current,last]),/settled/);
  assert.equal((await dbGet(db,"SELECT COUNT(*) n FROM load_moves")).n,3);
});

test('reordering two stops for the same driver requires a fresh dispatch release',async t=>{
  const {db,read,save,original}=await setup(t);
  await dbRun(db,"UPDATE load_moves SET status='Assigned', startedAt='' WHERE id='second'");
  await assert.rejects(save(await read(),[{...original.moves[1],driverRate:'1'}]),/started/);
  await dbRun(db,"UPDATE loads SET status='Dispatched'");
  await save(await read(),[{...last,driverId:'DRV-C'},original.moves[1]]);
  assert.equal((await read()).isDriverReleased,0);
});

test('chassis stops use one address, require release and keep POD on the last container move', async t => {
  const {db, read, save, finish, original} = await setup(t);
  await dbRun(db,"UPDATE loads SET status='Dispatched'");
  await dbRun(db,"UPDATE load_moves SET status='Assigned',startedAt='' WHERE id='second'");
  const pickup = {moveType:'CHASSIS_PICKUP',destination:'Depot A',instructions:'Gate 2',
    driverId:'DRV-C',driverRate:'0',appointment:'2026-12-28T07:00'};
  const termination = {...pickup,moveType:'CHASSIS_RETURN',destination:'Depot B',driverId:'DRV-A',driverRate:'25'};
  const cargo = {...original.moves[1],moveType:'RETURN'};
  await assert.rejects(save(await read(),[{...pickup,destination:' '},cargo]),/chassis/);
  await save(await read(),[pickup,cargo,termination]);
  const release = async () => {
    await dbRun(db,'UPDATE loads SET isDriverReleased=1');
    return read();
  };
  await assert.rejects(finish(await read(),'Delivered'),/released/);
  const start = await release();
  const view = driverLoadPayload({...start,currentMove:start.moves[1]},'DRV-C');
  assert.equal(view.currentMove.destination,'Depot A');
  assert.equal(view.currentMove.instructions,'Gate 2');
  assert.equal(view.currentMove.appointment,pickup.appointment);
  assert.equal(view.currentMove.driverRate,'0');
  await finish(start,'Delivered');
  const back = await release();
  assert.equal(back.status,'Dispatched');
  assert.equal(driverLoadPayload({...back,currentMove:back.moves[2]},'DRV-C').hasNextCargoMove,false);
  await assert.rejects(finish(back,'Delivered'),/POD/);
  await dbRun(db,"INSERT INTO documents(id,loadId,category,moveId) VALUES('proof','L','POD','second')");
  await finish(back,'Delivered');
  const end = await release();
  assert.equal(end.moves[3].destination,'Depot B');
  await assert.rejects(finish(end,'Delivered'),/released/);
  await finish(end,'Delivered','DRV-A');
  const done = await read();
  assert.equal(done.status,'Delivered');
  assert.equal(done.moves[3].completedBy,'DRV-A');
  assert.equal(done.moves[3].driverRate,'25');
  assert.deepEqual(done.moves[0],original.moves[0]);
});

test('optional chassis directions stay on the assigned movement without extra actions or pay',async t=>{
  const {db,read,save,finish,original}=await setup(t);
  await save(original,[{...original.moves[1],chassisPickup:'Depot A'}, {...last,chassisReturn:'Depot B'}]);
  const routed=await read();
  assert.equal(routed.moves.length,3);
  const view = driverLoadPayload({...routed,currentMove:routed.moves[1]},'DRV-C');
  assert.equal(view.currentMove.chassisPickup,'Depot A');
  assert.equal(view.currentMove.chassisReturn,'');
  assert.equal(view.currentMove.driverRate,'90');
  assert.equal(JSON.stringify(view).includes('Depot B'),false);
  await dbRun(db,"INSERT INTO documents(id,loadId,category,moveId) VALUES('proof','L','POD','second')");
  await finish(routed,'Delivered');
  const next=await read();
  assert.equal(next.moves[2].status,'Assigned');
  assert.equal(next.driver,'DRV-A');
  assert.equal(next.moves[2].chassisReturn,'Depot B');
  assert.equal(next.moves[2].driverRate,'60');
  const oldClient={...next.moves[2]};
  delete oldClient.chassisReturn;
  await save(next,[oldClient]);
  assert.equal((await read()).moves[2].chassisReturn,'Depot B');
  await save(await read(),[{...oldClient,chassisReturn:''}]);
  assert.equal((await read()).moves[2].chassisReturn,'');
});
