import test from 'node:test';
import assert from 'node:assert/strict';
import { createAppleReleaseLookup } from '../services/driverStoreRelease.js';
import { liveFix } from '../../shared/driverLocation.js';
import { validateDriverFix } from '../services/driverLocation.js';
import { createDb } from './fixtures/payrollDb.js';
import { dbRun } from '../services/dbUtils.js';

test('only the correct published Apple listing can trigger a cached update notice',async()=>{
  let now=0, calls=0;
  const app={trackId:6794965988,bundleId:'com.portflow.driverapp',version:'1.0.17',trackViewUrl:'https://apps.apple.com/us/app/portflowdriver/id6794965988'};
  const lookup=createAppleReleaseLookup(async()=>{
    calls++;
    return {ok:true,json:async()=>({results:[app]})};
  },()=>now);
  const [a,b]=await Promise.all([lookup(),lookup()]);
  assert.deepEqual(a,{version:app.version,storeUrl:app.trackViewUrl});
  assert.deepEqual(a,b);
  assert.equal(calls,1);
  now+=901000;
  app.bundleId='another.app';
  assert.equal(await lookup(),null);
  app.bundleId='com.portflow.driverapp';
  app.trackViewUrl='https://invalid.example';
  now+=901000;
  assert.equal(await lookup(),null);
});

test('tracking stops without an active released load and ignores missing coordinates',async t=>{
  const db=await createDb();
  t.after(()=>db.close());
  await dbRun(db,'ALTER TABLE loads ADD COLUMN isDriverReleased INTEGER DEFAULT 0');
  await dbRun(db,"INSERT INTO loads(id,companyId,driver,status) VALUES('L','COMP-A','DRV-A','Dispatched')");
  const check=validateDriverFix(db);
  const req={company:{companyId:'COMP-A'},user:{role:'driver',driverId:'DRV-A'},body:{latitude:29,longitude:-95}};
  const invoke=()=>new Promise(resolve=>check(req,{status(code){return {json(){resolve(code)}}},sendStatus:resolve},()=>resolve(200)));
  assert.equal(await invoke(),409);
  await dbRun(db,'UPDATE loads SET isDriverReleased=1');
  assert.equal(await invoke(),200);
  req.body.latitude=null;
  assert.equal(await invoke(),400);
  req.body.latitude=29;
  await dbRun(db,"UPDATE loads SET status='Delivered'");
  assert.equal(await invoke(),409);
  assert.equal(liveFix({updatedAt:new Date(0).toISOString()},60000),false);
  assert.equal(liveFix({updatedAt:new Date(0).toISOString()},59999),true);
});
