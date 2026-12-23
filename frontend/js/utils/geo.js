export function fastDistance(p1, p2) {
    const latMid = (p1[0] + p2[0]) / 2.0;
    const mPerDegLat = 111320.0;
    const mPerDegLon = (40075000.0 * Math.cos((latMid * Math.PI) / 180.0)) / 360.0;
    const dx = (p2[1] - p1[1]) * mPerDegLon;
    const dy = (p2[0] - p1[0]) * mPerDegLat;
    return Math.sqrt(dx * dx + dy * dy);
}

export function projectPointOnSegment(p, a, b) {
    const dx = b[1] - a[1];
    const dy = b[0] - a[0];
    if (dx === 0 && dy === 0) return 0;

    const latMid = (a[0] + b[0]) / 2;
    const mPerDegLat = 111320;
    const mPerDegLon = 40075000 * Math.cos(latMid * Math.PI / 180) / 360;

    const px = (p[1] - a[1]) * mPerDegLon;
    const py = (p[0] - a[0]) * mPerDegLat;
    const sx = dx * mPerDegLon;
    const sy = dy * mPerDegLat;

    const dot = px * sx + py * sy;
    const lenSq = sx * sx + sy * sy;

    let param = lenSq === 0 ? 0 : dot / lenSq;
    if (isNaN(param)) param = 0;

    return Math.max(0, Math.min(1, param));
}

export function get1DRoutePosition(shape, distances, lat, lon, bearing = null) {
    let minDist = Infinity;
    let best1DDistance = 0;
    let bestDistToRoute = Infinity;

    for (let i = 0; i < shape.length - 1; i++) {
        const a = shape[i];
        const b = shape[i + 1];
        const p = [lat, lon];

        const t = projectPointOnSegment(p, a, b);
        const projLat = a[0] + t * (b[0] - a[0]);
        const projLon = a[1] + t * (b[1] - a[1]);

        const distToSegment = fastDistance(p, [projLat, projLon]);
        let penalty = 1;

        if (bearing !== null && bearing !== 0 && i < shape.length - 1) {
            const lat1 = a[0] * Math.PI / 180;
            const lon1 = a[1] * Math.PI / 180;
            const lat2 = b[0] * Math.PI / 180;
            const lon2 = b[1] * Math.PI / 180;

            const y = Math.sin(lon2 - lon1) * Math.cos(lat2);
            const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(lon2 - lon1);
            const segBearing = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;

            let diff = Math.abs(bearing - segBearing);
            if (diff > 180) diff = 360 - diff;
            if (diff > 90) penalty = 10;
        }

        if (distToSegment * penalty < minDist) {
            minDist = distToSegment * penalty;
            bestDistToRoute = distToSegment;
            const segLength = distances[i + 1] - distances[i];
            best1DDistance = distances[i] + (t * segLength);
        }
    }
    return { distance1D: best1DDistance, distToRoute: bestDistToRoute };
}

export function getCoordAtDistance(shape, distances, targetDist) {
    if (targetDist <= 0) return shape[0];
    if (targetDist >= distances[distances.length - 1]) return shape[shape.length - 1];

    let lower = 0;
    while (lower < distances.length - 2 && distances[lower + 1] <= targetDist) {
        lower++;
    }

    const startDist = distances[lower];
    const endDist = distances[lower + 1];
    const segLen = endDist - startDist;
    const alpha = segLen > 0 ? (targetDist - startDist) / segLen : 0;

    const a = shape[lower];
    const b = shape[lower + 1];
    return [
        a[0] + (b[0] - a[0]) * alpha,
        a[1] + (b[1] - a[1]) * alpha
    ];
}