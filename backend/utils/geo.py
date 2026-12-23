import math

def fast_distance(p1, p2):
    lat_mid = (p1[0] + p2[0]) / 2.0
    m_per_deg_lat = 111320.0
    m_per_deg_lon = (40075000.0 * math.cos(math.radians(lat_mid))) / 360.0
    dx = (p2[1] - p1[1]) * m_per_deg_lon
    dy = (p2[0] - p1[0]) * m_per_deg_lat
    return math.sqrt(dx*dx + dy*dy)

def project_point_on_segment(p, a, b):
    dx = b[1] - a[1]
    dy = b[0] - a[0]
    if dx == 0 and dy == 0: return 0.0

    lat_mid = (a[0] + b[0]) / 2.0
    m_per_deg_lat = 111320.0
    m_per_deg_lon = (40075000.0 * math.cos(math.radians(lat_mid))) / 360.0

    px = (p[1] - a[1]) * m_per_deg_lon
    py = (p[0] - a[0]) * m_per_deg_lat
    sx = dx * m_per_deg_lon
    sy = dy * m_per_deg_lat

    dot = (px * sx) + (py * sy)
    len_sq = (sx * sx) + (sy * sy)

    if len_sq == 0: return 0.0
    param = dot / len_sq
    return max(0.0, min(1.0, param))

def get_1d_route_position(shape_points, distances, lat, lon, bearing=None):
    min_dist = 999999.0
    best_1d_dist = 0.0
    best_dist_to_route = 999999.0

    p = (lat, lon)
    for i in range(len(shape_points) - 1):
        a = shape_points[i]
        b = shape_points[i+1]
        
        t = project_point_on_segment(p, a, b)
        proj_lat = a[0] + t * (b[0] - a[0])
        proj_lon = a[1] + t * (b[1] - a[1])
        
        dist_to_segment = fast_distance(p, (proj_lat, proj_lon))
        penalty = 1.0
        
        if bearing is not None and bearing != 0 and i < len(shape_points) - 1:
            lat1, lon1 = math.radians(a[0]), math.radians(a[1])
            lat2, lon2 = math.radians(b[0]), math.radians(b[1])
            
            y = math.sin(lon2 - lon1) * math.cos(lat2)
            x = math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(lon2 - lon1)
            seg_bearing = (math.degrees(math.atan2(y, x)) + 360) % 360
            
            diff = abs(bearing - seg_bearing)
            if diff > 180: diff = 360 - diff
            if diff > 90: penalty = 10.0
        
        if dist_to_segment * penalty < min_dist:
            min_dist = dist_to_segment * penalty
            seg_length = distances[i+1] - distances[i]
            best_1d_dist = distances[i] + (t * seg_length)
            best_dist_to_route = dist_to_segment
            
    return best_1d_dist, best_dist_to_route

def infer_actual_direction(lat, lon, shape_points):
    """Infers whether a vehicle is closer to the start (Tur) or end (Retur) of a shape."""
    if not shape_points or len(shape_points) < 2:
        return 0
    start_pt = shape_points[0]
    end_pt = shape_points[-1]
    
    d_start = (lat - start_pt[0])**2 + (lon - start_pt[1])**2
    d_end = (lat - end_pt[0])**2 + (lon - end_pt[1])**2
    
    return 1 if d_end < d_start else 0