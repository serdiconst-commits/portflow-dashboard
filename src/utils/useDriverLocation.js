import { useEffect, useState } from 'react';
import { liveFix, locationLifetime } from '../../shared/driverLocation.js';

const off = { enabled:false, message:'' };
export function useDriverLocation(session, apiBase) {
  const [sharing, setSharing] = useState(null);
  const [state, setState] = useState(off);
  const enabled = Boolean(session && sharing === session);
  useEffect(() => {
    if (!session) { setSharing(null); setState(off); }
    if (!enabled) return;
    const geo = navigator.geolocation;
    if (!geo) {
      setState({message:'Location is unavailable on this device.'});
      setSharing(null);
      return;
    }
    let epoch = 0, busy = false, request, last = 0;
    const fail = message => {
      setState({message});
      setSharing(null);
    };
    const read = () => {
      if (busy || document.hidden) return;
      busy = true;
      const run = epoch;
      const valid = () => epoch === run && !document.hidden;
      const unavailable = error => {
        if (!valid()) return;
        busy = false;
        fail(error.code === 1 ? 'Allow location in phone or browser settings and try again.' :
          'Location unavailable. Check GPS and try again.');
      };
      try {
        geo.getCurrentPosition(async position => {
          if (!valid()) return;
          if (Date.now() - position.timestamp > 30_000) return unavailable({});
          const { latitude, longitude, accuracy } = position.coords;
          request = new AbortController();
          const controller = request;
          const timeout = setTimeout(() => controller.abort(), 10000);
          try {
            const response = await fetch(apiBase+'/api/driver-location',{
              method:'POST', signal:request.signal,
              headers:{Authorization:'Bearer '+session,'Content-Type':'application/json'},
              body:JSON.stringify({ latitude, longitude, accuracy, source:'driver-foreground' })
            });
            if (!response.ok || !(await response.json()).success) throw new Error();
            if (valid()) {
              last = Date.now();
              setState({session, updatedAt:new Date(last).toISOString(),message:'Sharing with Dispatch'});
            }
          } catch {
            if (valid()) fail('Location could not reach Dispatch. Check your connection and try again.');
          } finally {
            clearTimeout(timeout);
            if (valid()) busy = false;
          }
        }, unavailable, {enableHighAccuracy:true, maximumAge:5000, timeout:15000});
      } catch { unavailable({}); }
    };
    const pause = () => {
      epoch++;
      request?.abort();
      busy = false;
      last = 0;
    };
    const resume = () => {
      pause();
      setState({message:'Confirming location…'});
      if (!document.hidden) read();
    };
    resume();
    const timer = setInterval(() => {
      if (last && Date.now()-last >= locationLifetime) {
        pause();
        fail('Location expired. Share again to open active loads.');
      } else if (!document.hidden && Date.now()-last >= 20_000) read();
    }, 5000);
    document.addEventListener('visibilitychange',resume);
    return () => {
      pause();
      clearInterval(timer);
      document.removeEventListener('visibilitychange',resume);
    };
  },[session,enabled,apiBase]);
  return {
    enabled, live:enabled && state.session === session && liveFix(state) && !document.hidden,
    message:state.message,
    start:()=>setSharing(session), stop:()=>{setState(off);setSharing(null);}
  };
}
