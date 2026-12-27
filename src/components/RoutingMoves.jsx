import { useRef, useState } from 'react';
import { isChassisMove, routeTypes, finishedMove, startedMove, routeSnapshot } from '../../shared/routeMoves.js';
import './RoutingMoves.css';

export default function RoutingMoves({load,drivers,locations,formatAddress,apiBase,token,onRefresh,demo}) {
  const dialog=useRef(null);
  const [draft,setDraft]=useState([]);
  const [snapshot,setSnapshot]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const moves=load.moves || [];
  const pending=moves.filter(m=>!finishedMove(m));
  const history=moves.filter(finishedMove);
  const stale=snapshot!==routeSnapshot(load);
  const locked=m=>startedMove(m) || (load.status==='In Transit' && (pending.length ? m.id===pending[0].id : m===draft[0]));
  const blank=origin=>({moveType:'EXTRA_STOP',origin:origin || '',destination:'',driverId:'',driverRate:'',appointment:'',instructions:''});
  function open(){
    const list=pending.map(m=>({...m}));
    if (!list.length) list.push(history.length ? blank(history.at(-1).destination) :
      {...blank(load.pickup),destination:load.delivery,driverId:load.driver || '',driverRate:load.driverRate ?? '',moveType:'LIVE_DELIVERY'});
    setDraft(list);
    setSnapshot(routeSnapshot(load));
    setError('');
    dialog.current.showModal();
  }
  function change(i,key,value){
    setDraft(rows=>rows.map((row,j)=>j===i?{...row,[key]:value}:row));
  }
  function shift(i,j){
    const list=[...draft];
    [list[i],list[j]]=[list[j],list[i]];
    setDraft(list);
  }
  async function save(){
    setBusy(true);setError('');
    try {
      const response=await fetch(`${apiBase}/api/loads/${encodeURIComponent(load.id)}/route`,{
        method:'PUT',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},
        body:JSON.stringify({snapshot,moves:draft})
      });
      const result=await response.json();
      if(!response.ok) throw new Error(result.error || 'Could not save route.');
      await onRefresh();
      dialog.current.close();
    } catch(e){setError(e.message);} finally {setBusy(false);}
  }
  return <section className="route-panel">
    <div className="route-line"><strong>Routing & Moves</strong>
      <button type="button" className="primary-btn" onClick={open}>Edit route · + Add Movement</button>
    </div>
    {moves.map(m=><div className="route-summary" key={m.id}>
      <b>{m.sequence} · {routeTypes[m.moveType] || m.moveType}</b> · {m.status} · {m.completedBy || m.driverId || 'Unassigned'}
      <div>{!isChassisMove(m.moveType) && m.origin + ' → '}{m.destination}</div>
      {m.chassisPickup && <div>Chassis Pickup · {m.chassisPickup}</div>}
      {m.chassisReturn && <div>Chassis Termination · {m.chassisReturn}</div>}
      {m.appointment && <time>{m.appointment.replace('T',' ')}</time>} {m.instructions}
      {m.completedAt && <div>{new Date(m.completedAt).toLocaleString()}</div>}
      {String(m.driverRate ?? '').trim() && <strong>${m.driverRate}</strong>}
      {(load.documents || []).filter(d=>d.moveId===m.id).map(d=><div key={d.id}>📎 {d.name}</div>)}
    </div>)}
    <dialog ref={dialog} className="route-dialog" aria-label="Routing and movements" onCancel={e=>{if(busy)e.preventDefault();}}>
      <div className="route-line"><h2>Routing & Moves · {load.containerNumber || load.id}</h2>
        <button type="button" disabled={busy} onClick={()=>dialog.current.close()}>Close</button></div>
      <p>Schedule in company local time. Only the first open move is active. Release each new assignment from Dispatch. A drop keeps the load open for pickup.</p>
      {history.map(m=><p key={m.id}>{m.status} · {routeTypes[m.moveType]} · {!isChassisMove(m.moveType) && m.origin + ' → '}{m.destination} · {m.completedBy || m.driverId} · ${m.driverRate}</p>)}
      <datalist id="route-addresses">{locations.map(l=><option key={l.id} value={formatAddress(l)}>{l.name}</option>)}</datalist>
      {draft.map((m,i)=>{
        const fixed=locked(m);
        const chassis=isChassisMove(m.moveType);
        const field=(key,label,type='text',disabled=false)=><label>{label}<input type={type} list={['origin','destination','chassisPickup','chassisReturn'].includes(key)?'route-addresses':undefined}
          disabled={busy || disabled} value={m[key] ?? ''} onChange={e=>change(i,key,e.target.value)}/></label>;
        return <fieldset key={m.id || 'new'+i} disabled={busy}>
          <legend>{i+1+history.length} · {fixed?'In progress':i===0?'Next move':'Planned'}</legend>
          <div className="route-line">
            <select aria-label="Movement type" value={m.moveType} onChange={e=>change(i,'moveType',e.target.value)}>
              {Object.entries(routeTypes).filter(([key])=>!isChassisMove(key) || (m.id && m.moveType===key)).map(([key,label])=><option key={key} value={key}>{label}</option>)}
            </select>
            <button type="button" disabled={!i || fixed || locked(draft[i-1])} onClick={()=>shift(i,i-1)}>↑ Up</button>
            <button type="button" disabled={i===draft.length-1 || fixed} onClick={()=>shift(i,i+1)}>↓ Down</button>
            {!m.id && !fixed && <button type="button" onClick={()=>setDraft(draft.filter((_,j)=>i!==j))}>Remove</button>}
          </div>
          <div className="route-fields">
            {!chassis && field('origin','From','text',fixed)}
            {field('destination',chassis ? routeTypes[m.moveType]+' location' : 'To')}
            <label>Driver<select disabled={fixed} value={m.driverId || ''} onChange={e=>change(i,'driverId',e.target.value)}>
              <option value="">Unassigned</option>{drivers.filter(d=>d.isActive!==0 || d.id===m.driverId).map(d=><option value={d.id} key={d.id}>{d.id} · {d.name}</option>)}
            </select></label>
            {field('driverRate','Pay ($) · 0 if included','text',fixed)}
            {field('appointment','Appointment','datetime-local')}{field('instructions','Driver instructions')}
          </div>
          {!chassis && <details className="route-chassis" key={m.id || 'draft-'+i}>
            <summary>Chassis directions · {m.chassisPickup || m.chassisReturn ? 'Added' : 'Optional'}</summary>
            <small>Only this driver sees the addresses you enter. No extra stop or confirmation.</small>
            <div className="route-fields">
              {field('chassisPickup','Chassis Pickup')}
              {field('chassisReturn','Chassis Termination / Return')}
            </div>
          </details>}
          {i>0 && !chassis && !isChassisMove(draft[i-1].moveType) && m.origin!==draft[i-1].destination && <small>Check handoff location. Previous stop ends at {draft[i-1].destination}.</small>}
        </fieldset>;
      })}
      <div className="route-line"><button type="button" disabled={busy} onClick={()=>setDraft([...draft,blank(draft.at(-1)?.destination)])}>+ Add Movement</button>
        <strong>Planned pay · ${draft.reduce((sum,m)=>sum+(Number(m.driverRate)||0),0).toFixed(2)}</strong>
        <button type="button" className="primary-btn" disabled={busy || !draft.length || demo || stale} onClick={save}>{busy?'Saving…':'Save route'}</button></div>
      {(error || stale || demo) && <p role="alert">{stale?'Route changed. Close and reopen to review.':demo?'Preview only in demo mode.':error}</p>}
    </dialog>
  </section>;
}
