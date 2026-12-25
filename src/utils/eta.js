const EARTH_RADIUS_KM = 6371;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/**
 * Computes Haversine distance in kilometers between two lat/lng points.
 */
export function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_KM * c * 100) / 100;
}

/**
 * Estimates delivery travel time in minutes from restaurant to user coordinates.
 * Uses ~22 km/h urban courier speed + 4 min pickup/handoff buffer (min 5 min).
 */
export function estimateTravelMinutes(userLat, userLng, restLat, restLng) {
  if (
    userLat == null ||
    userLng == null ||
    restLat == null ||
    restLng == null
  ) {
    return 12;
  }
  const km = haversineKm(userLat, userLng, restLat, restLng);
  const rideMinutes = (km / 22) * 60;
  return Math.max(5, Math.round(rideMinutes + 4));
}

/**
 * Total Delivery ETA = prep_minutes + distance-based travel_minutes.
 */
export function calculateEtaMinutes({ prepMinutes, userLat, userLng, restLat, restLng }) {
  const travelMinutes = estimateTravelMinutes(userLat, userLng, restLat, restLng);
  return {
    distance_km:
      userLat != null && userLng != null ? haversineKm(userLat, userLng, restLat, restLng) : null,
    travel_minutes: travelMinutes,
    prep_minutes: Number(prepMinutes || 15),
    eta_minutes: Number(prepMinutes || 15) + travelMinutes,
  };
}
