import { useLayoutEffect,useMemo,useRef,useState } from 'react';
import { isChassisMove, chassisAction } from '../../shared/routeMoves.js';
import { groupDriverLoads,driverMoveLabel } from '../utils/driverLoadList.js';
import './DriverLoadNavigator.css';
const entryKey = load => load.historyKey || load.id;

export default function DriverLoadNavigator({loads,tab,driverId,timeZone,today,formatAppointment,renderDetail}) {
 const [selectedId,setSelectedId]=useState('');const listScroll=useRef(0);const focusId=useRef('');const back=useRef(null);
 const groups=useMemo(()=>groupDriverLoads(loads,tab,driverId,timeZone),[loads,tab,driverId,timeZone]);
 const selected=loads.find(load=>entryKey(load)===selectedId);
 useLayoutEffect(()=>{if(selectedId){window.scrollTo(0,0);back.current?.focus();}else{window.scrollTo(0,listScroll.current);if(focusId.current)document.getElementById(`driver-summary-${focusId.current}`)?.focus({preventScroll:true});}},[selectedId]);
 const dayLabel=day=>{
   if(!day)return tab==='completed'?'Completion date unavailable':'No appointment';
   if(day===today)return 'Today';
   const next=new Date(`${today}T12:00:00Z`);next.setUTCDate(next.getUTCDate()+1);
   if(day===next.toISOString().slice(0,10))return 'Tomorrow';
   return new Intl.DateTimeFormat('en-US',{timeZone:'UTC',weekday:'short',month:'short',day:'numeric',year:'numeric'}).format(new Date(`${day}T12:00:00Z`));
 };
 if(selectedId)return <section className="driver-load-detail-screen">
   <header className="driver-load-detail-heading"><button ref={back} type="button" onClick={()=>setSelectedId('')}>‹ Back to {tab==='active'?'Active':tab==='paperwork'?'Paperwork':'Completed'}</button></header>
   {selected?renderDetail(selected):<div className="driver-empty-state" role="status"><strong>This load is no longer in this list.</strong><p>Return to the list to review its current status.</p></div>}
 </section>;
 return <section className="driver-compact-loads" aria-label="Loads grouped by day">{groups.map(({day,loads:items})=><section key={day || 'undated'} className="driver-load-day"><h2>{dayLabel(day)}</h2><div>{items.map(load=><button id={`driver-summary-${entryKey(load)}`} key={entryKey(load)} type="button" className="driver-load-summary" onClick={()=>{listScroll.current=window.scrollY;focusId.current=entryKey(load);setSelectedId(entryKey(load));}} aria-label={`Open load ${load.containerNumber || load.id}, ${load.id}`}>
 <span className="driver-load-summary-top"><strong>{load.containerNumber || 'Container pending'}</strong><span aria-hidden="true">›</span></span>
 <span className="driver-load-summary-meta">{load.id} · {driverMoveLabel(load)} · {load.status || 'Assigned'}</span>
 <span className="driver-load-summary-route">{isChassisMove(load.currentMove?.moveType) ? chassisAction(load.currentMove.moveType) + " at " : (load.currentMove?.origin || (!load.historyKey && load.pickup) || 'Pickup pending') + ' → '}{load.currentMove?.destination || (!load.historyKey && load.delivery) || 'Destination pending'}</span>
 {tab!=='completed'&&(load.routeRevision ? load.currentMove?.appointment : load.appointmentTime)&&<span className="driver-load-summary-time">{formatAppointment(load)}</span>}
 </button>)}</div></section>)}</section>;
}
