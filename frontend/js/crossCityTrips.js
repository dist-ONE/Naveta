const STATION_BUFFER_SEC = 300;
const WALK_SPEED_M_S = 1.3;
const SHORT_WALK_M = 500;
const MAX_WALK_M = 5000;
const MAX_CANDIDATES = 24;
const MAX_TRIPS = 6;
const TRANSFER_PENALTY_SEC = 240;
const LATER_DEPARTURE_WEIGHT = 0.1;
const WALK_WEIGHT = 0.5;

const clockFormat = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Bucharest', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

export function formatClock(epochSec) {
    return clockFormat.format(new Date(epochSec * 1000));
}

export function formatDay(epochSec) {
    return new Date(epochSec * 1000).toLocaleDateString('en-CA', { timeZone: 'Europe/Bucharest' });
}

export function distanceMeters(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLon = (b.lon - a.lon) * rad;
    const h = Math.sin(dLat / 2) ** 2
        + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

const walkSeconds = (a, b) => distanceMeters(a, b) / WALK_SPEED_M_S;

function walkLeg(from, to, departureAt) {
    const seconds = walkSeconds(from, to);
    return {
        type: 'walk',
        route_name: 'Walk',
        alternative_lines: [],
        stops: [from, to],
        shape: [[from.lat, from.lon], [to.lat, to.lon]],
        departure_time: formatClock(departureAt),
        arrival_time: formatClock(departureAt + seconds),
        duration_minutes: Math.max(1, Math.round(seconds / 60))
    };
}

function walkPart(from, to, departureAt) {
    return {
        legs: [walkLeg(from, to, departureAt)],
        departureAt,
        arrivalAt: departureAt + walkSeconds(from, to),
        pair: null
    };
}

function transitPart(option, from, to, pair) {
    const departureAt = option.departure_at - walkSeconds(from, pair.board);
    return {
        legs: [
            walkLeg(from, pair.board, departureAt),
            ...option.legs,
            walkLeg(pair.alight, to, option.arrival_at)
        ],
        departureAt,
        arrivalAt: option.arrival_at + walkSeconds(pair.alight, to),
        pair
    };
}

const optionsOf = response => (response?.options?.length ? response.options : []);

async function planLocal(getRoute, area, from, to, departAt) {
    if (!area) return { legs: [], departureAt: departAt, arrivalAt: departAt, pair: null };

    const distance = distanceMeters(from, to);
    const onFoot = distance <= MAX_WALK_M ? walkPart(from, to, departAt) : null;
    if (distance <= SHORT_WALK_M) return onFoot;

    for (const board of area.stopsNear(from)) {
        for (const alight of area.stopsNear(to)) {
            if (String(board.id) === String(alight.id)) continue;
            if (distanceMeters(from, board) > MAX_WALK_M || distanceMeters(alight, to) > MAX_WALK_M) continue;
            const response = await getRoute(board.id, alight.id, area.city, {
                departAt: departAt + walkSeconds(from, board)
            }).catch(() => null);
            const options = optionsOf(response);
            if (!options.length) continue;
            const earliest = options.reduce((a, b) => (b.arrival_at < a.arrival_at ? b : a));
            const part = transitPart(earliest, from, to, { board, alight });
            return onFoot && onFoot.arrivalAt <= part.arrivalAt ? { ...onFoot, pair: part.pair } : part;
        }
    }
    return onFoot;
}

async function leaveLater(getRoute, area, from, to, part, deadline, now) {
    if (!area) return part;
    const latest = part.legs.length > 1 ? part : walkPart(from, to, deadline - walkSeconds(from, to));
    if (!part.pair) return latest;

    const { board, alight } = part.pair;
    const response = await getRoute(board.id, alight.id, area.city, {
        departAt: now + walkSeconds(from, board),
        arriveBy: deadline - walkSeconds(alight, to)
    }).catch(() => null);
    const later = optionsOf(response)
        .map(option => transitPart(option, from, to, part.pair))
        .filter(candidate => candidate.arrivalAt <= deadline && candidate.departureAt > latest.departureAt);
    return later.reduce((a, b) => (b.departureAt > a.departureAt ? b : a), latest);
}

function linesOf(legs) {
    return legs.filter(leg => leg.type === 'bus').map(leg => leg.route_name).join('->');
}

function tripScore(trip) {
    const legs = trip.parts.flatMap(part => part.legs);
    const rides = legs.filter(leg => leg.type === 'bus').length;
    const walkSec = legs.filter(leg => leg.type === 'walk').reduce((sum, leg) => sum + leg.duration_minutes * 60, 0);
    return trip.arrivalAt + rides * TRANSFER_PENALTY_SEC + walkSec * WALK_WEIGHT
        - trip.departureAt * LATER_DEPARTURE_WEIGHT;
}

export async function planCrossCityTrips({
    getRoute, intercityId, now, origin, destination, originStations, destinationStations,
    originArea = null, destinationArea = null
}) {
    const accessParts = await Promise.all(originStations.map(async station => ({
        station,
        part: await planLocal(getRoute, originArea, origin, station, now)
    })));

    const candidates = (await Promise.all(accessParts.filter(a => a.part).flatMap(({ station, part }) =>
        destinationStations
            .filter(target => String(target.id) !== String(station.id))
            .map(async target => {
                const response = await getRoute(station.id, target.id, intercityId, {
                    departAt: part.arrivalAt + (originArea ? STATION_BUFFER_SEC : 0)
                }).catch(() => null);
                return optionsOf(response)
                    .filter(option => linesOf(option.legs))
                    .map(option => ({ station, target, access: part, option }));
            })
    ))).flat();
    candidates.sort((a, b) => a.option.arrival_at - b.option.arrival_at);

    const egressCache = new Map();
    const complete = (await Promise.all(candidates.slice(0, MAX_CANDIDATES).map(async candidate => {
        const key = `${candidate.target.id}@${Math.round(candidate.option.arrival_at)}`;
        if (!egressCache.has(key)) {
            egressCache.set(key, planLocal(
                getRoute, destinationArea, candidate.target, destination, candidate.option.arrival_at
            ));
        }
        return { ...candidate, egress: await egressCache.get(key) };
    }))).filter(candidate => candidate.egress);

    const trips = await Promise.all(complete.map(async candidate => {
        const { station, option, egress } = candidate;
        const access = await leaveLater(
            getRoute, originArea, origin, station, candidate.access, option.departure_at - STATION_BUFFER_SEC, now
        );
        return {
            parts: [
                { city: originArea?.city, legs: access.legs },
                { city: intercityId, legs: option.legs },
                { city: destinationArea?.city, legs: egress.legs }
            ],
            departureAt: originArea ? access.departureAt : option.departure_at,
            arrivalAt: egress.arrivalAt
        };
    }));
    trips.sort((a, b) => tripScore(a) - tripScore(b));

    const byLines = new Map();
    for (const trip of trips) {
        const key = linesOf(trip.parts[1].legs);
        if (!byLines.has(key)) byLines.set(key, trip);
    }
    return [...byLines.values()].slice(0, MAX_TRIPS);
}
