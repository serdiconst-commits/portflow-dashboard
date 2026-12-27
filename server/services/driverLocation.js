import { dbGet } from './dbUtils.js';
import { liveFix } from '../../shared/driverLocation.js';

const active = `companyId=? AND driver=? AND COALESCE(isDriverReleased,1)=1
  AND COALESCE(deletedAt,'')='' AND LOWER(TRIM(COALESCE(status,''))) NOT IN
  ('completed','delivered','dropped','cancelled','canceled')`;

export async function driverLocationAccess(db,req) {
  try {
    const fix = await dbGet(db,`SELECT updatedAt FROM driver_locations
      WHERE companyId=? AND driverId=? AND userId=?`,
      [req.company.companyId, req.user.driverId, req.user.userId || req.user.id || '']);
    return liveFix(fix);
  } catch { return false; }
}

export function validateDriverFix(db) {
  return async (req,res,next) => {
    if (req.user.role !== 'driver' || !req.user.driverId) return res.sendStatus(403);
    const {latitude, longitude} = req.body || {};
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude))
      return res.status(400).json({error:'A phone location is required.'});
    try {
      const work = await dbGet(db,'SELECT 1 FROM loads WHERE '+active,[req.company.companyId,req.user.driverId]);
      if (!work) return res.status(409).json({error:'No active assignment.'});
      next();
    } catch { res.status(503).json({error:'Could not verify active assignment.'}); }
  };
}
