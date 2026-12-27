import { driverLocationAccess } from '../services/driverLocation.js';
import { driverLoadPayload } from '../../shared/driverLoadPayload.js';
import { driverCompletedDisplay } from '../../shared/driverCompletedDisplay.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createDb } from './fixtures/payrollDb.js';
import { dbRun, dbGet } from '../services/dbUtils.js';
const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const route = source.slice(source.indexOf("app.get('/api/loads',"), source.indexOf("app.put('/api/loads/:id/driver-release'"));
test('installed Driver receives Completed without POD as terminal while stored status and tenant scope remain intact', async t => {
  const db = await createDb();
  t.after(() => new Promise(resolve => db.close(resolve)));
  await dbRun(db, 'ALTER TABLE loads ADD COLUMN isDriverReleased INTEGER DEFAULT 1');
  await dbRun(db, 'ALTER TABLE loads ADD COLUMN appointmentNumber TEXT');
  for (const [id, company, driver, status] of [
    ['OWN','COMP-A','DRV-A','Completed'], ['ACTIVE','COMP-A','DRV-A','Dispatched'],
    ['FOREIGN','COMP-B','DRV-A','Completed'], ['OTHER-DRIVER','COMP-A','DRV-B','Completed'],
  ]) await dbRun(db, 'INSERT INTO loads(id,companyId,driver,status) VALUES (?,?,?,?)', [id,company,driver,status]);
  await dbRun(db, "UPDATE loads SET appointmentNumber = '001-APT' WHERE id = 'ACTIVE'");
  let handler;
  vm.runInNewContext(route, {
    driverLocationAccess,driverCompletedDisplay,driverLoadPayload,
    app: { get: (_path,...handlers) => { handler=handlers.at(-1); } }, db, authenticate() {}, console,
    attachDocumentsToLoads: (rows,cb) => cb(null,rows.map(row => ({...row,documents:[]}))),
    attachMovesToLoads: (rows,cb) => cb(null,rows.map(row => ({...row,
      customer:'Private Broker', driverRate:'275', rate:'9999', customerExtraChargesJson:'[{"amount":500}]', pickup:'Bayport', delivery:'Carmine', returnLocation:'Bayport',
      currentMove:{moveType:'RETURN',status:'Planned',origin:'Carmine',destination:'Bayport',driverRate:''},
      moves:[{moveType:'LIVE_DELIVERY',status:'Completed',driverId:'DRV-A',completedBy:'DRV-A',origin:'Bayport',destination:'Carmine',driverRate:'275'}],
    }))),
  });
  const loads = await new Promise(resolve => handler({ user: {role:'driver',driverId:'DRV-A'},company:{companyId:'COMP-A'},query:{} }, { json: resolve }));
  assert.deepEqual(Array.from(loads, load => load.id).sort(), ['ACTIVE','OWN']);
  assert.equal(loads.find(load=>load.id==='OWN').status,'Delivered');
  assert.equal(loads.find(load=>load.id==='ACTIVE').status,'Dispatched');
  assert.equal(loads.find(load=>load.id==='ACTIVE').appointmentNumber,'001-APT');
  const completed = loads.find(load=>load.id==='OWN');
  for (const load of loads) assert.equal(Object.hasOwn(load,'customer'),false);
  assert.equal(completed.rate,undefined);
  assert.equal(completed.customerExtraChargesJson,undefined);
  assert.equal(completed.currentMove.origin,'Bayport');
  assert.equal(completed.currentMove.destination,'Carmine');
  assert.equal(completed.currentMove.driverRate,'275');
  assert.equal(loads.find(load=>load.id==='ACTIVE').currentMove.moveType,'RETURN');
  await dbRun(db,'CREATE TABLE driver_locations (companyId TEXT,driverId TEXT,userId TEXT,updatedAt TEXT)');
  const gated=(query={requireLocation:'1'})=>new Promise(resolve=>handler({
    user:{role:'driver',driverId:'DRV-A',id:'U'},company:{companyId:'COMP-A'},query,app:{locals:{requireDriverLocation:true}}
  },{set(){},json:resolve}));
  const locked=await gated();
  assert.equal((await gated({})).find(l=>l.id==='ACTIVE').locationLocked,true);
  const active=locked.find(l=>l.id==='ACTIVE');
  assert.equal(active.locationLocked,true);
  assert.equal(active.appointmentNumber,undefined);
  assert.equal(active.currentMove,undefined);
  assert.equal(active.documents,undefined);
  assert.equal(locked.find(l=>l.id==='OWN').status,'Delivered');
  await dbRun(db,"INSERT INTO driver_locations VALUES('COMP-B','DRV-A','U',?)",[new Date().toISOString()]);
  assert.equal((await gated()).find(l=>l.id==='ACTIVE').locationLocked,true);
  await dbRun(db,"UPDATE driver_locations SET companyId='COMP-A'");
  assert.equal((await gated()).find(l=>l.id==='ACTIVE').appointmentNumber,'001-APT');
  await dbRun(db,"UPDATE driver_locations SET updatedAt='2001-01-01'");
  assert.equal((await gated()).find(l=>l.id==='ACTIVE').locationLocked,true);
  const dispatchLoads = await new Promise(resolve => handler({ user: {role:'dispatcher'},company:{companyId:'COMP-A'},query:{} }, { json: resolve }));
  const dispatchCompleted = dispatchLoads.find(load=>load.id==='OWN');
  assert.equal(dispatchCompleted.status,'Completed');
  assert.equal(dispatchCompleted.customer,'Private Broker');
  assert.equal(dispatchCompleted.rate,'9999');
  assert.equal(dispatchCompleted.currentMove.moveType,'RETURN');
  assert.equal(dispatchCompleted.currentMove.driverRate,'');
  assert.equal((await dbGet(db,"SELECT status FROM loads WHERE id='OWN'")).status,'Completed');
});

test('movement history includes reassigned loads with only the signed-in driver’s completed work', async t => {
  const db = await createDb();
  t.after(() => new Promise(resolve => db.close(resolve)));
  await dbRun(db, 'ALTER TABLE loads ADD COLUMN isDriverReleased INTEGER DEFAULT 1');
  for (const [id, company, deletedAt] of [['HANDOFF', 'COMP-A', null], ['FOREIGN', 'COMP-B', null], ['DELETED', 'COMP-A', '2026-12-01']]) {
    await dbRun(db, "INSERT INTO loads(id,companyId,driver,status,driverRate,deletedAt) VALUES (?,?,'DRV-B','Dispatched','300',?)", [id, company, deletedAt]);
    await dbRun(db, "INSERT INTO load_moves(id,companyId,loadId,driverId,status,driverRate) VALUES (?,?,?,'DRV-A','Completed','80')", [id+'-DONE', company, id]);
  }
  await dbRun(db, "INSERT INTO load_moves(id,companyId,loadId,driverId,status) VALUES ('ASSIGNED','COMP-A','HANDOFF','DRV-A','Assigned')");
  let handler;
  vm.runInNewContext(route, {
    driverCompletedDisplay, driverLoadPayload, db, console, authenticate() {},
    app: { get: (_path, ...handlers) => { handler = handlers.at(-1); } },
    attachDocumentsToLoads: (rows, callback) => {
      assert.equal(rows.length, 0);
      callback(null, rows);
    },
    attachMovesToLoads: async (rows, callback) => {
      const loads = await Promise.all(rows.map(async (load) => ({
        ...load,
        moves: await new Promise((resolve, reject) =>
          db.all('SELECT * FROM load_moves WHERE companyId = ? AND loadId = ?', [load.companyId, load.id],
            (err, moves) => err ? reject(err) : resolve(moves))),
      })));
      callback(null, loads);
    },
  });
  const fetchLoads = query => new Promise(resolve =>
    handler({ user: { role: 'driver', driverId: 'DRV-A' }, company: { companyId: 'COMP-A' }, query }, { json: resolve }));
  assert.equal((await fetchLoads({})).length, 0);
  const [entry, ...rest] = await fetchLoads({ driverHistory: '1' });
  assert.equal(rest.length, 0);
  assert.equal(entry.id, 'HANDOFF');
  assert.equal(entry.driverHistoryOnly, true);
  assert.equal(entry.driverRate, undefined);
  assert.equal(entry.documents, undefined);
  assert.deepEqual(entry.moves.map(move => [move.id, move.driverRate]), [['HANDOFF-DONE', '80']]);
});
