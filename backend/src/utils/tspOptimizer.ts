import type {
  Budget,
  DayPlan,
  Location,
  RouteSegment,
  StopItem,
  TransportMode,
  TripParty,
} from '../../../shared/protocol.ts';
import { isValidCoord } from './amapNormalize.ts';
import { partyHeadcount, partyRoomCount } from './party.ts';

export function haversineMeters(a: Location, b: Location): number {
  if (!isValidCoord(a) || !isValidCoord(b)) return 0;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h =
    sinLat * sinLat +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * sinLng * sinLng;
  return Math.round(2 * R * Math.asin(Math.min(1, Math.sqrt(h))));
}

function totalPathLength(stops: StopItem[]): number {
  let sum = 0;
  for (let i = 0; i < stops.length - 1; i++) {
    sum += haversineMeters(stops[i].location, stops[i + 1].location);
  }
  return sum;
}

export function optimizeDayStopsIfDetour(
  stops: StopItem[],
  hotelLocation?: Location
): StopItem[] {
  if (stops.length < 3) return stops;

  const breakfasts = stops.filter(
    (s) => s.kind === 'meal' && s.meal_type === 'breakfast'
  );
  const dinners = stops.filter(
    (s) => s.kind === 'meal' && s.meal_type === 'dinner'
  );
  const middlePool = stops.filter(
    (s) =>
      !(s.kind === 'meal' && (s.meal_type === 'breakfast' || s.meal_type === 'dinner'))
  );

  if (middlePool.length < 2) return stops;

  const remaining = [...middlePool];
  const orderedMiddle: StopItem[] = [];
  let cursor: Location =
    breakfasts[breakfasts.length - 1]?.location ??
    (isValidCoord(hotelLocation) ? hotelLocation : remaining[0].location);

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < remaining.length; i++) {
      const d = haversineMeters(cursor, remaining[i].location);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const picked = remaining.splice(bestIdx, 1)[0];
    orderedMiddle.push(picked);
    cursor = picked.location;
  }

  const candidate = [...breakfasts, ...orderedMiddle, ...dinners];
  const origLen = totalPathLength(stops);
  const optLen = totalPathLength(candidate);

  if (optLen > 0 && origLen > optLen * 1.22) {
    const defaultTimes = ['09:00', '11:45', '13:30', '15:30', '18:00', '20:00'];
    return candidate.map((s, idx) => ({
      ...s,
      start_time: defaultTimes[idx] ?? s.start_time,
    }));
  }

  return stops;
}

/**
 * 单人票价/车费估算：
 * - 打车/自驾按车计（riders 不影响），公共交通（地铁/公交/综合公共交通）按人头乘 riders
 */
function estimateModeMetersCost(mode: TransportMode, meters: number, riders = 1): number {
  const km = Math.max(0, meters) / 1000;
  const people = Math.max(1, Math.round(riders));
  if (mode === 'driving') {
    return Math.max(14, Math.round(10 + km * 2.5));
  }
  if (mode === 'subway' || mode === 'transit') {
    return Math.max(3, Math.round(2 + km * 0.35)) * people;
  }
  if (mode === 'bus') {
    return Math.max(2, Math.round(2 + km * 0.22)) * people;
  }
  return 0;
}

function estimateSegmentCost(
  seg: RouteSegment,
  dayMode: TransportMode,
  riders = 1
): number {
  const segMode = seg.mode || dayMode;
  const totalDist = Number.isFinite(seg.distance) ? Math.max(0, seg.distance) : 0;

  // 若是“公共交通至枢纽站 + 最后一程打车接驳”联程方案，分别计算公共交通段与末段打车费
  if (segMode !== 'driving' && Array.isArray(seg.steps) && seg.steps.length > 1) {
    const relayDriveMeters = seg.steps
      .filter((st) => st.kind === 'driving')
      .reduce((acc, st) => acc + (Number.isFinite(st.distance) ? Math.max(0, st.distance!) : 0), 0);
    if (relayDriveMeters > 0) {
      const transitMeters = Math.max(0, totalDist - relayDriveMeters);
      return (
        estimateModeMetersCost(segMode, transitMeters, riders) +
        estimateModeMetersCost('driving', relayDriveMeters)
      );
    }
  }

  return estimateModeMetersCost(segMode, totalDist, riders);
}

function estimateDayTransportCost(day: DayPlan, riders = 1): number {
  if (day.stops.length === 0) return 0;
  const dayMode: TransportMode = day.transportation || 'driving';
  const segs = day.route_segments ?? [];

  if (segs.length > 0) {
    return segs.reduce((sum, seg) => sum + estimateSegmentCost(seg, dayMode, riders), 0);
  }

  if (day.stops.length < 2) {
    return dayMode === 'driving' ? 20 : dayMode === 'walking' ? 0 : 4 * Math.max(1, riders);
  }
  let approxSum = 0;
  for (let i = 0; i < day.stops.length - 1; i++) {
    const d = Math.round(
      haversineMeters(day.stops[i].location, day.stops[i + 1].location) * 1.28
    );
    approxSum += estimateModeMetersCost(dayMode, d, riders);
  }
  return approxSum;
}

export function computeAuthoritativeBudget(
  days: DayPlan[],
  intercityCost = 0,
  party?: TripParty
): Budget {
  const headcount = partyHeadcount(party);
  const rooms = partyRoomCount(party);
  let totalAttractions = 0;
  let totalMeals = 0;
  let totalHotels = 0;
  let estimatedTransport = 0;

  for (const day of days) {
    if (day.hotel && Number.isFinite(day.hotel.price_per_night)) {
      // 房价按房间计：按同行人数折算房间数后乘算，而不是固定 1 间
      totalHotels += Math.max(0, Math.round(day.hotel.price_per_night)) * rooms;
    }

    for (const stop of day.stops) {
      const unitCost = Number.isFinite(stop.cost) ? Math.max(0, Math.round(stop.cost)) : 0;
      // 门票与人均餐费都要乘同行人数（高德只给单一标价时按该标价全额计，不做儿童/老人票档臆造）
      if (stop.kind === 'meal') {
        totalMeals += unitCost * headcount;
      } else {
        totalAttractions += unitCost * headcount;
      }
    }

    estimatedTransport += estimateDayTransportCost(day, headcount);
  }

  const safeIntercity = Number.isFinite(intercityCost)
    ? Math.max(0, Math.round(intercityCost))
    : 0;

  return {
    total_attractions: totalAttractions,
    total_hotels: totalHotels,
    total_meals: totalMeals,
    total_transportation: estimatedTransport,
    ...(safeIntercity > 0 ? { total_intercity: safeIntercity } : {}),
    total:
      totalAttractions +
      totalHotels +
      totalMeals +
      estimatedTransport +
      safeIntercity,
  };
}
