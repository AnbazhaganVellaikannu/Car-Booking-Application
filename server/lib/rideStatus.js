import { DRIVER_ARRIVING_SECONDS, tripDurationSeconds } from './geo.js';

// Ride lifecycle is derived from timestamps rather than a background job, so
// it survives server restarts and needs no cron/worker process.
export function derivePhase(ride) {
  if (ride.status === 'cancelled') return 'cancelled';
  if (ride.status === 'completed') return 'completed';
  if (!ride.matched_at) return 'searching';

  const elapsedSec = (Date.now() - new Date(ride.matched_at).getTime()) / 1000;
  const tripSec = tripDurationSeconds(Number(ride.distance_km));

  if (elapsedSec < DRIVER_ARRIVING_SECONDS) return 'driver_assigned';
  if (elapsedSec < DRIVER_ARRIVING_SECONDS + tripSec) return 'in_progress';
  return 'arrived';
}

export function rideProgress(ride) {
  const phase = derivePhase(ride);
  const tripSec = tripDurationSeconds(Number(ride.distance_km));
  let fraction = 0;
  if (ride.matched_at) {
    const elapsedSec = (Date.now() - new Date(ride.matched_at).getTime()) / 1000;
    if (phase === 'driver_assigned') fraction = elapsedSec / DRIVER_ARRIVING_SECONDS;
    else if (phase === 'in_progress') fraction = (elapsedSec - DRIVER_ARRIVING_SECONDS) / tripSec;
    else if (phase === 'arrived' || phase === 'completed') fraction = 1;
  }
  return { phase, fraction: Math.min(1, Math.max(0, fraction)) };
}
