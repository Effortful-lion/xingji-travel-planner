import type {
  Budget,
  DayPlan,
  RouteSegment,
  SelectedTrainTicket,
  TransportMode,
  TripParty,
  TripPlan,
} from '@/types/protocol';
import { estimateDistanceMeters, isValidGcj02 } from '@/utils/geo';

/** 预算折算用的总人数（门票/餐饮/公共交通按此乘算），缺省按 1 人 */
export function partyHeadcount(party?: TripParty): number {
  if (!party) return 1;
  const total = (party.adults || 0) + (party.children || 0) + (party.seniors || 0);
  return Math.max(1, Math.min(30, Math.round(total)));
}

/** 住宿房间数：按 2 人 1 间，12 岁以下儿童默认与成人同住不单独占床 */
export function partyRoomCount(party?: TripParty): number {
  if (!party) return 1;
  const agedChildren =
    party.child_ages?.filter((a) => Number.isFinite(a) && a >= 12).length ?? 0;
  const bedUsers =
    (party.adults || 0) + (party.seniors || 0) + Math.min(party.children || 0, agedChildren);
  return Math.max(1, Math.ceil(bedUsers / 2));
}

/** 给用户看的人数说明，如 "2 成人 + 1 儿童" */
export function describeParty(party?: TripParty): string {
  if (!party) return '';
  const parts: string[] = [];
  if (party.adults) parts.push(`${party.adults} 成人`);
  if (party.children) parts.push(`${party.children} 儿童`);
  if (party.seniors) parts.push(`${party.seniors} 老人`);
  return parts.join(' + ');
}

/**
 * 单人票价/车费估算（与后端 tspOptimizer 保持一致）：
 * 打车/自驾按车计，地铁/公交/综合公共交通按人头乘 riders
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
    const a = day.stops[i].location;
    const b = day.stops[i + 1].location;
    const d =
      isValidGcj02(a) && isValidGcj02(b)
        ? Math.round(estimateDistanceMeters(a, b) * 1.28)
        : 0;
    approxSum += estimateModeMetersCost(dayMode, d, riders);
  }
  return approxSum;
}

export function sumIntercityTicketCost(tickets?: {
  outbound?: SelectedTrainTicket | null;
  return?: SelectedTrainTicket | null;
}): number {
  if (!tickets) return 0;
  const outCost =
    tickets.outbound && Number.isFinite(tickets.outbound.seat_cost)
      ? Math.max(0, Math.round(tickets.outbound.seat_cost * 10) / 10)
      : 0;
  const retCost =
    tickets.return && Number.isFinite(tickets.return.seat_cost)
      ? Math.max(0, Math.round(tickets.return.seat_cost * 10) / 10)
      : 0;
  return Math.round(outCost + retCost);
}

/**
 * 边界 #15：本地预算一致性纯函数重算（与后端 computeAuthoritativeBudget 严格对齐，
 * 支持枢纽联程分段计费、跨城火车票计入总预算，并按同行人数折算门票/餐饮/住宿/公共交通）
 */
export function recalculateBudget(
  days: DayPlan[],
  intercityTickets?: {
    outbound?: SelectedTrainTicket | null;
    return?: SelectedTrainTicket | null;
  },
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
      totalHotels += Math.max(0, Math.round(day.hotel.price_per_night)) * rooms;
    }
    for (const stop of day.stops) {
      const isFreeAttraction =
        stop.kind !== 'meal' &&
        /(免费公立|免费开放|免门票|免票|免费参观)/.test(stop.description || '');
      const unitCost =
        isFreeAttraction || !Number.isFinite(stop.cost)
          ? 0
          : Math.max(0, Math.round(stop.cost));
      if (stop.kind === 'meal') {
        totalMeals += unitCost * headcount;
      } else {
        totalAttractions += unitCost * headcount;
      }
    }
    estimatedTransport += estimateDayTransportCost(day, headcount);
  }

  // 跨城火车票按人头计价（席别票价为单人价）
  const intercityTotal = sumIntercityTicketCost(intercityTickets) * headcount;

  return {
    total_attractions: totalAttractions,
    total_hotels: totalHotels,
    total_meals: totalMeals,
    total_transportation: estimatedTransport,
    ...(intercityTotal > 0 ? { total_intercity: intercityTotal } : {}),
    total:
      totalAttractions +
      totalHotels +
      totalMeals +
      estimatedTransport +
      intercityTotal,
  };
}

export function recalculatePlanBudget(
  plan: Pick<
    TripPlan,
    'days' | 'selected_outbound_train' | 'selected_return_train' | 'party'
  >
): Budget {
  return recalculateBudget(
    plan.days,
    {
      outbound: plan.selected_outbound_train,
      return: plan.selected_return_train,
    },
    plan.party
  );
}
