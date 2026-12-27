import { routeTypes, isChassisMove } from '../../shared/routeMoves.js';
import { normalizePortDateTime } from '../../shared/exportReceiving.js';
import { getDriverCompletion } from './driverCompletedLoads.js';
export function driverListDay(load,tab,driverId,timeZone='America/Chicago') {
 if(tab==='completed')return getDriverCompletion(load,driverId,timeZone).day;
 if(load.routeRevision)return (load.currentMove?.appointment || '').slice(0,10);
 const hook=String(load.movementMode || '').toLowerCase()==='drophook' && String(load.dropMoveStatus || '').toLowerCase()==='complete' && String(load.pickupMoveStatus || '').toLowerCase()==='dispatched';
 const value=hook?load.hookReadyAt || load.appointmentTime:load.appointmentTime;
 if(/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')))return value;
 return normalizePortDateTime(value).slice(0,10);
}
export function groupDriverLoads(loads,tab,driverId,timeZone) {
 const groups=new Map();
 for(const load of loads){const day=driverListDay(load,tab,driverId,timeZone);if(!groups.has(day))groups.set(day,[]);groups.get(day).push(load);}
 return [...groups].sort(([a],[b])=>!a?1:!b?-1:tab==='completed'?b.localeCompare(a):a.localeCompare(b)).map(([day,loads])=>({day,loads}));
}
export function driverMoveLabel(load) {
 const type=load.currentMove?.moveType;
 if((load.routeRevision || isChassisMove(type)) && routeTypes[type])return routeTypes[type].toUpperCase();
 return ({DROP:'DROP',PRE_PULL:'PRE-PULL',PICKUP_RETURN:'PICKUP / RETURN',EMPTY_YARD:'EMPTY TO YARD',YARD_RETURN:'RETURN TO PORT',RETURN:'RETURN',DELIVERY:'DELIVERY',LIVE_DELIVERY:'DELIVERY'})[type] || 'LOAD';
}
