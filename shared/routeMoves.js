export const routeTypes = {
  PICKUP_LOADED:'Pickup Loaded', PICKUP_EMPTY:'Pickup Empty', PRE_PULL:'Pre-Pull',
  DROP:'Drop Loaded', DROP_EMPTY:'Drop Empty', HOOK_LOADED:'Hook Loaded',
  HOOK_EMPTY:'Hook Empty', LIVE_DELIVERY:'Live Unload', LIVE_LOAD:'Live Load',
  DELIVERY:'Delivery', EXTRA_STOP:'Extra Stop', YARD_TRANSFER:'Yard Transfer',
  RETURN:'Return Empty', RETURN_LOADED:'Return Loaded', PICKUP_RETURN:'Pickup & Return',
  CHASSIS_PICKUP:'Chassis Pickup', CHASSIS_RETURN:'Chassis Termination', OTHER:'Other',
  EMPTY_YARD:'Empty to Yard', YARD_RETURN:'Yard to Return'
};
export const isRouteDrop = type => ['PRE_PULL','DROP','DROP_EMPTY','EMPTY_YARD'].includes(type);
export const finishedMove = move => ['Completed','Cancelled'].includes(move.status);
export const startedMove = move => Boolean(move.startedAt) || ['Arrived at Pickup','Loaded','In Transit'].includes(move.status);
export const routeSnapshot = load => JSON.stringify([
  load.routeRevision || '', load.status, load.driver || '', load.driverRate ?? '', Number(load.isDriverReleased ?? 1),
  (load.moves || []).map(m => [m.id,m.sequence,m.status,m.updatedAt,m.driverId,m.driverRate])
]);
export const isChassisMove = type => type === 'CHASSIS_PICKUP' || type === 'CHASSIS_RETURN';
export const chassisAction = type => type === 'CHASSIS_PICKUP' ? 'Pick up chassis' : 'Return chassis';
export const hasNextCargoMove = (moves, current) => moves.some(m =>
  m.sequence > current.sequence && !finishedMove(m) && !isChassisMove(m.moveType));
export const requiresMovePod = (type, hasNextCargo) =>
  !isChassisMove(type) && !isRouteDrop(type) && (!hasNextCargo || ['LIVE_DELIVERY','DELIVERY'].includes(type));
