const EARTH_RADIUS_KM = 6371;
const ROAD_WINDING_FACTOR = 1.3; // straight-line distance underestimates real routes

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}

export function routeDistanceKm(lat1, lng1, lat2, lng2) {
  return Math.max(0.3, haversineKm(lat1, lng1, lat2, lng2) * ROAD_WINDING_FACTOR);
}

// Demo-friendly trip duration: fast enough to see the whole ride lifecycle
// in a test session, but still scales with distance.
const AVG_SPEED_KMH = 90;
export function tripDurationSeconds(distanceKm) {
  const seconds = (distanceKm / AVG_SPEED_KMH) * 3600;
  return Math.min(90, Math.max(20, Math.round(seconds)));
}

export const DRIVER_ARRIVING_SECONDS = 8;
