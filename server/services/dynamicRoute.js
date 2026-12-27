import { randomUUID } from 'node:crypto';
import sqlite3 from 'sqlite3';
import { dbAll, dbRun, dbGet } from './dbUtils.js';
import { finishedMove, startedMove, routeSnapshot, routeTypes, isRouteDrop, requiresMovePod, isChassisMove, hasNextCargoMove } from '../../shared/routeMoves.js';

const text = v => String(v ?? '').trim();
const fail = (message, status=409) => { throw Object.assign(new Error(message), {status}); };

// Use an independent connection so rollback cannot include unrelated requests.
export async function routeTransaction(db, company, id, action) {
  const conn = db.filename === ':memory:' ? db : new sqlite3.Database(db.filename);
  try {
    await dbRun(conn,'BEGIN IMMEDIATE');
    const load = await dbGet(conn,"SELECT * FROM loads WHERE companyId=? AND id=? AND COALESCE(deletedAt,'')=''",[company,id]);
    if (!load) fail('Load not found.',404);
    load.moves = await dbAll(conn,'SELECT * FROM load_moves WHERE companyId=? AND loadId=? ORDER BY sequence',[company,id]);
    const result = await action(conn,load);
    await dbRun(conn,'COMMIT');
    return result;
  } catch (error) {
    await dbRun(conn,'ROLLBACK').catch(()=>{});
    throw error;
  } finally { if (conn !== db) conn.close(); }
}

async function project(db,load,move,status,release,drop) {
  const driver = move ? move.driverId : load.driver;
  const record = driver && await dbGet(db,'SELECT * FROM drivers WHERE companyId=? AND id=?',[load.companyId,driver]);
  if (move && driver && (!record || record.isActive === 0)) fail('Choose an active driver from this company.',400);
  const revision = randomUUID();
  await dbRun(db,`UPDATE loads SET routeRevision=?,status=?,driver=?,truck=?,driverRate=?,isDriverReleased=?,
    driverReleasedAt=?,availabilityStatus='',dropLocation=CASE WHEN ? THEN ? ELSE dropLocation END,
    droppedBy=CASE WHEN ? THEN ? ELSE droppedBy END, dropDateTime=CASE WHEN ? THEN ? ELSE dropDateTime END
    WHERE companyId=? AND id=?`,[revision,status,driver || '',record?.truck || '',move ? move.driverRate : load.driverRate,
    release ? 1 : 0,release ? load.driverReleasedAt || new Date().toISOString() : '',
    +!!drop,drop?.destination,+!!drop,drop?.driverId,+!!drop,drop?.completedAt,load.companyId,load.id]);
  return {loadId:load.id,status,routeRevision:revision,moveId:move?.id,driver};
}

export async function saveRoute(db, load, body) {
  const {companyId,id,moves} = load;
  if (body.snapshot !== routeSnapshot(load)) fail('Route changed. Reload the route before saving.');
  if (['Delivered','Completed','Cancelled'].includes(load.status) ||
      (text(load.billingStatus) && load.billingStatus !== 'Needs Review') ||
      await dbGet(db,'SELECT id FROM invoices WHERE companyId=? AND loadId=?',[companyId,id]))
    fail('Only open, uninvoiced loads can be routed.');
  const pending = moves.filter(m=>!finishedMove(m));
  const rows = body.moves;
  if (!Array.isArray(rows) || !rows.length) fail('Keep at least one movement.',400);
  const existing = new Map(pending.map(m=>[m.id,m]));
  const now = new Date().toISOString();
  const base = Math.max(0,...moves.filter(finishedMove).map(m=>m.sequence));
  if (pending.some(m=>m.sequence<=base)) fail('Review movement history before changing this route.');
  if (await dbGet(db,`SELECT 1 FROM settlement_loads sl LEFT JOIN load_moves m ON sl.moveId=m.id
     WHERE sl.loadId=? AND (COALESCE(sl.moveId,'')='' OR m.status NOT IN ('Completed','Cancelled'))`,[id]))
    fail('This plan includes settled work.');
  if (await dbGet(db,`SELECT 1 FROM payroll_items p JOIN payroll_runs r ON r.id=p.payrollRunId
    WHERE p.companyId=? AND p.loadId=? AND LOWER(r.status)!='voided'`,[companyId,id]))
    fail('Review the existing payroll run before changing this route.');
  const plan = [];
  for (const row of rows) {
    const old = existing.get(row.id);
    if (row.id && !old) fail('Unknown or repeated movement.');
    if (old) existing.delete(old.id);
    const {moveType,origin,destination,driverId,driverRate,appointment,instructions} =
      Object.fromEntries(['moveType','origin','destination','driverId','driverRate','appointment','instructions'].map(k=>[k,text(row[k])]));
    const chassisPickup = text(row.chassisPickup ?? old?.chassisPickup);
    const chassisReturn = text(row.chassisReturn ?? old?.chassisReturn);
    if (chassisPickup.length > 500 || chassisReturn.length > 500) fail('Chassis directions must be at most 500 characters.',400);
    if (isChassisMove(moveType) && !destination) fail('Enter the chassis pickup or termination location.',400);
    if (!Object.hasOwn(routeTypes,moveType) || (!origin && !isChassisMove(moveType)) || !destination || (moveType==='OTHER' && !instructions))
      fail('Select a movement and enter both locations. Other requires instructions.',400);
    if (appointment && !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(appointment)) fail('Invalid appointment.',400);
    if ((driverId || driverRate) && !/^\d{1,8}(\.\d{1,2})?$/.test(driverRate)) fail('Enter pay or 0 for included work.',400);
    if (driverId && !await dbGet(db,'SELECT id FROM drivers WHERE companyId=? AND id=? AND COALESCE(isActive,1)=1',[companyId,driverId]))
      fail('Invalid driver.',400);
    if (old && (startedMove(old) || (load.status==='In Transit' && old===pending[0])) && (plan.length || driverId!==old.driverId || origin!==old.origin || driverRate!==text(old.driverRate)))
      fail('Keep the started movement first with its original driver, origin and pay.');
    const status = old && startedMove(old) ? old.status : !plan.length && driverId ? 'Assigned' : 'Planned';
    plan.push({id:old?.id || randomUUID(),old,sequence:base+plan.length+1,moveType,origin,destination,driverId,driverRate,
      appointment,instructions,chassisPickup,chassisReturn,status,assignedAt:driverId ? old?.driverId===driverId && old.assignedAt || now : ''});
  }
  if (existing.size) fail('Existing movements cannot be silently removed.');
  if (load.status==='In Transit' && (plan[0].driverId!==load.driver || (pending.length && plan[0].id!==pending[0].id)))
    fail('Keep the current driver and movement until handoff.');
  if (load.status==='In Transit') plan[0].status='In Transit';
  if (!pending.length && !moves.length && load.status==='Dropped') fail('Review the missing drop history before routing.');
  await dbRun(db,"UPDATE load_moves SET sequence=-sequence WHERE companyId=? AND loadId=? AND status NOT IN ('Completed','Cancelled')",[companyId,id]);
  for (const m of plan) {
    const values=[m.sequence,m.moveType,m.origin,m.destination,m.driverId,m.driverRate,m.appointment,m.instructions,m.chassisPickup,m.chassisReturn,m.status,m.assignedAt,now,m.id,companyId,id];
    if (m.old) await dbRun(db,`UPDATE load_moves SET sequence=?,moveType=?,origin=?,destination=?,driverId=?,driverRate=?,appointment=?,instructions=?,chassisPickup=?,chassisReturn=?,status=?,assignedAt=?,updatedAt=? WHERE id=? AND companyId=? AND loadId=?`,values);
    else await dbRun(db,`INSERT INTO load_moves(sequence,moveType,origin,destination,driverId,driverRate,appointment,instructions,chassisPickup,chassisReturn,status,assignedAt,updatedAt,id,companyId,loadId,createdAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[...values,now]);
  }
  const first=plan[0];
  const status=startedMove(first) ? first.status : !first.driverId && load.status==='Dropped' ? 'Dropped' : 'Dispatched';
  const result=await project(db,load,first,status,first.driverId && first.driverId===load.driver && (!pending.length || first.id===pending[0].id) && Number(load.isDriverReleased ?? 1));
  return {...result,plan:plan.map(({old,...m})=>m)};
}

export async function advanceRoute(db,load,body,user,hasPod) {
  const [move,next]=load.moves.filter(m=>!finishedMove(m));
  if (!move || body.moveId!==move.id || body.routeRevision!==load.routeRevision) fail('Route changed. Refresh the driver app before continuing.');
  if (!move.driverId || move.driverId!==load.driver || (user.role==='driver' && (user.driverId!==move.driverId || !Number(load.isDriverReleased))))
    fail('This movement is not released to you.',403);
  const drop=isRouteDrop(move.moveType);
  const complete=body.status===(drop?'Dropped':'Delivered');
  if (!complete && body.status!=='In Transit') fail('Invalid movement action.',400);
  if (complete && requiresMovePod(move.moveType,hasNextCargoMove(load.moves,move)) &&
      !hasPod(await dbAll(db,"SELECT category,type FROM documents WHERE loadId=? AND moveId=?",[load.id,move.id])))
    fail('Upload the POD before completing this movement.',400);
  const now=new Date().toISOString();
  await dbRun(db,`UPDATE load_moves SET status=?,startedAt=COALESCE(NULLIF(startedAt,''),?),completedAt=?,completedBy=?,updatedAt=? WHERE id=? AND companyId=?`,
    [complete?'Completed':'In Transit',now,complete?now:'',complete?move.driverId:'',now,move.id,load.companyId]);
  if (!complete) return project(db,load,move,'In Transit',true);
  if (next && next.driverId) await dbRun(db,"UPDATE load_moves SET status='Assigned',updatedAt=? WHERE id=? AND companyId=?",[now,next.id,load.companyId]);
  const status=next?.driverId?'Dispatched':drop?'Dropped':next?'Dispatched':'Delivered';
  const result=await project(db,load,next || (drop?{driverId:'',driverRate:''}:null),status,!next && !drop,drop?{...move,completedAt:now}:null);
  return {...result,moveId:move.id,completedBy:move.driverId,completedAt:now};
}

export function mountDynamicRoutes(app,{db,authenticate,requireRoles,dispatchLocationRoles,writeAuditLog,hasRequiredCompletionDocuments}) {
  const error=(res,e)=>{
    if (!e.status) console.error('Route update failed',e);
    return res.status(e.status || 500).json({error:e.status ? e.message : 'Route update failed. Refresh and retry.'});
  };
  const handle = action => async(req,res)=>{
    try {
      const result=await routeTransaction(db,req.company.companyId,req.params.id,async(conn,load)=>{
        if (action===advanceRoute && req.user.role!=='driver' && !dispatchLocationRoles.has(req.user.role)) fail('Not allowed.',403);
        const value=await action(conn,load,req.body || {},req.user,hasRequiredCompletionDocuments);
        return {value,previous:load.moves};
      });
      writeAuditLog(req,{action:action===saveRoute?'DISPATCH_ROUTE_UPDATED':'ROUTE_STATUS',entityType:'LOAD',
        entityId:req.params.id,entityLabel:req.params.id,oldValue:{moves:result.previous},newValue:result.value});
      res.json(result.value);
    } catch(e){error(res,e);}
  };
  app.put('/api/loads/:id/route',authenticate,requireRoles(dispatchLocationRoles),handle(saveRoute));
  const guard=async(req,res,next)=>{
    try {
      const load=await dbGet(db,req.path.includes('/load-moves/') ?
        'SELECT l.* FROM loads l JOIN load_moves m ON m.loadId=l.id AND m.companyId=l.companyId WHERE m.id=? AND l.companyId=?':
        'SELECT * FROM loads WHERE id=? AND companyId=?',[req.params.id,req.company.companyId]);
      if (!load?.routeRevision) return next();
      if (req.path.endsWith('/status')) return handle(advanceRoute)(req,res);
      fail('Use Routing & Moves to change this route.');
    } catch(e){error(res,e);}
  };
  app.put(['/api/loads/:id/status','/api/loads/:id/drop-hook','/api/load-moves/:id/assign','/api/load-moves/:id/ready','/api/load-moves/:id/rate'],authenticate,guard);
  app.post(['/api/loads/:id/empty-yard','/api/loads/:id/pickup-return'],authenticate,guard);
}
