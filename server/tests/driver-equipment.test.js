import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import sqlite3 from 'sqlite3';
import { dbRun, dbGet } from '../services/dbUtils.js';

const source = await readFile(new URL('../server.js', import.meta.url), 'utf8');
const route = source.slice(source.indexOf("app.put('/api/loads/:id/container-number'"),
  source.indexOf("app.put('/api/loads/:id/billing-status'"));

async function setup(t, beforeWrite = async () => {}) {
  const db = new sqlite3.Database(':memory:');
  t.after(() => new Promise(resolve => db.close(resolve)));
  await dbRun(db,'CREATE TABLE loads(id TEXT,companyId TEXT,driver TEXT,containerNumber TEXT,chassisNumber TEXT)');
  await dbRun(db,"INSERT INTO loads VALUES('L','A','D1','',NULL)");
  let handler;
  const audits = [];
  vm.runInNewContext(route, {
    db, console, authenticate() {},
    app: { put: (_,auth,fn) => { handler = fn; } },
    findDuplicateContainerLoad: (_,number,id,cb) => beforeWrite(db).then(() => cb(null,null),cb),
    writeAuditLog: (_,entry) => audits.push(entry)
  });
  const save = (body,driverId='D1') => new Promise(resolve => handler({
    body, user:{role:'driver',driverId}, company:{companyId:'A'}, params:{id:'L'}
  }, {
    code:200, status(n){ this.code=n; return this; },
    json(data){ resolve({code:this.code,data}); }
  }));
  return {save, audits, read:() => dbGet(db,'SELECT * FROM loads')};
}

test('driver may fill each equipment number once, in either order',async t=>{
  for(const [first,second] of [['chassisNumber','containerNumber'],['containerNumber','chassisNumber']]){
    const {save,read,audits}=await setup(t);
    assert.equal((await save({[first]:'wrong'},'D2')).code,404);
    assert.equal((await save({[first]:' abc '})).code,200);
    assert.equal((await save({[first]:'new',[second]:'bad'})).code,409);
    assert.equal((await save({[second]:'def',[first]:''})).code,200);
    assert.equal((await save({[second]:'changed'})).code,409);
    const row=await read();
    assert.equal(row[first],'ABC');
    assert.equal(row[second],'DEF');
    assert.equal(audits.length,2);
  }
});

test('a concurrent chassis entry cannot be overwritten between lookup and save',async t=>{
  const {save,read,audits}=await setup(t,db=>dbRun(db,"UPDATE loads SET chassisNumber='FIRST'"));
  assert.equal((await save({chassisNumber:'SECOND'})).code,409);
  assert.equal((await read()).chassisNumber,'FIRST');
  assert.equal(audits.length,0);
});
