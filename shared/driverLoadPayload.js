import { hasNextCargoMove } from './routeMoves.js';
const normalize=value=>String(value || '').trim().toLowerCase();
const fields=['routeRevision','id','loadDate','referenceNumber','poNumber','pickupNumber','returnNumber','reservationNumber','appointmentNumber','driver','truck','pickup','delivery','deliveryType','workflowType','appointmentTime','eta','returnLocation','nextMoveType','dropType','dropLocation','droppedBy','dropDateTime','containerNumber','streetTurn','bookingNumber','loadType','beginReceiving','exportCutoff','shipLine','chassisNumber','sealNumber','containerSize','driverRate','status','availabilityStatus','paperwork','hookReadyAt','dropMoveStatus','pickupMoveStatus','movementMode','miles','isDriverReleased','completedAt','createdAt'];
const moveFields=['chassisPickup','chassisReturn','appointment','instructions','id','loadId','sequence','moveType','status','origin','destination','driverId','driverRate','assignedAt','startedAt','completedAt','completedBy','readyAt'];
const pick=(value,keys)=>Object.fromEntries(keys.filter(key=>value[key]!==undefined).map(key=>[key,value[key]]));
export const isDriverDocument=doc=>['POD','BOL','IN EIR','OUT EIR','OTHER'].includes(String(doc.category || doc.type || '').trim().toUpperCase());
// A driver response is an explicit operational projection, never a financial load row.
export function driverLoadPayload(load,driverId) {
 const driver=normalize(driverId);
 const own=move=>driver && normalize(String(move.completedBy || '').trim() || move.driverId)===driver;
 const result=pick(load,fields);
 if(Array.isArray(load.moves))result.moves=load.moves.filter(own).map(move=>pick(move,moveFields));
 const current=load.currentMove;
 if(Object.hasOwn(load,'currentMove'))result.currentMove=current && own(current)?pick(current,moveFields):current && !current.driverId && !current.completedBy?{...pick(current,moveFields.filter(key=>key!=='driverRate')),driverRate:''}:null;
 if(load.routeRevision && result.currentMove) {
   result.hasNextCargoMove=hasNextCargoMove(load.moves,current);
   result.hasNextMove=load.moves.some(m=>m.sequence>current.sequence && !['Completed','Cancelled'].includes(m.status));
   result.moves=result.moves.filter(m=>m.status==='Completed' || m.id===current.id);
 }
 if(result.currentMove)result.driverRate=result.currentMove.driverRate ?? load.driverRate;
 if(normalize(load.movementMode)==='drophook') {
   const hook=normalize(load.dropMoveStatus)==='complete' && normalize(load.pickupMoveStatus)==='dispatched';
   if(hook)result.pickupPay=load.pickupPay;else result.dropPay=load.dropPay;
 }
 if(Array.isArray(load.documents))result.documents=load.documents.filter(isDriverDocument).map(doc=>pick(doc,['moveId','id','loadId','name','size','type','category','url','uploadedAt']));
 return result;
}
