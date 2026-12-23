import { DEFAULT_CITY, INTERCITY_ID, WS_BASE, classifyRoute } from './config.js';
import { TransitAPI } from './api.js';
import { get1DRoutePosition, getCoordAtDistance } from './utils/geo.js';
import { t, translateCategory, translateStatus } from './i18n.js';

const SPAWN_BATCH_SIZE = 45;
const SIM_FRAME_INTERVAL_MS = 32;
const MAX_CONCURRENT_OSRM = 4;
const MAX_CONCURRENT_SHAPES = 4;
const CITY_ZOOM_THRESHOLD = 11;
const CITY_ENTER_RADIUS_M = 22000;
const CITY_STAY_RADIUS_M = 35000;

function drawRoundedRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.lineTo(x + w - radius, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
    ctx.lineTo(x + w, y + h - radius);
    ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
    ctx.lineTo(x + radius, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
    ctx.lineTo(x, y + radius);
    ctx.quadraticCurveTo(x, y, x + radius, y);
    ctx.closePath();
}

const CanvasVehicleLayer = L.Layer.extend({
    initialize(engine) {
        this.engine = engine;
        this._canvas = null;
        this._ctx = null;
        this._center = null;
        this._zoom = null;
    },

    onAdd(map) {
        this._map = map;
        this._canvas = L.DomUtil.create('canvas', 'leaflet-zoom-animated');
        this._canvas.style.pointerEvents = 'none';
        const pane = map.getPane('busPane') || map.getPanes().overlayPane;
        pane.appendChild(this._canvas);

        map.on('viewreset resize zoomend', this._reset, this);
        map.on('move', this._onMove, this);
        if (map._zoomAnimated) {
            map.on('zoomanim', this._onAnimZoom, this);
        }
        this._reset();
    },

    onRemove(map) {
        map.off('viewreset resize zoomend', this._reset, this);
        map.off('move', this._onMove, this);
        if (map._zoomAnimated) {
            map.off('zoomanim', this._onAnimZoom, this);
        }
        if (this._canvas && this._canvas.parentNode) {
            this._canvas.parentNode.removeChild(this._canvas);
        }
        this._canvas = null;
        this._ctx = null;
    },

    _onAnimZoom(ev) {
        if (!this._map || !this._canvas || !this._center) return;
        const scale = this._map.getZoomScale(ev.zoom, this._zoom);
        const position = L.DomUtil.getPosition(this._canvas);
        const viewHalf = this._map.getSize().multiplyBy(0.5);
        const currentCenterPoint = this._map.project(this._center, ev.zoom);
        const destCenterPoint = this._map.project(ev.center, ev.zoom);
        const centerOffset = destCenterPoint.subtract(currentCenterPoint);
        const topLeftOffset = viewHalf.multiplyBy(-scale).add(position).add(viewHalf).subtract(centerOffset);
        L.DomUtil.setTransform(this._canvas, topLeftOffset, scale);
    },

    _onMove() {
        if (!this._map || !this._canvas) return;
        const topLeft = this._map.containerPointToLayerPoint([0, 0]);
        L.DomUtil.setPosition(this._canvas, topLeft);
        this._center = this._map.getCenter();
        this._zoom = this._map.getZoom();
        this._redraw();
    },

    _reset() {
        if (!this._map || !this._canvas) return;
        const size = this._map.getSize();
        const topLeft = this._map.containerPointToLayerPoint([0, 0]);
        L.DomUtil.setPosition(this._canvas, topLeft);
        this._center = this._map.getCenter();
        this._zoom = this._map.getZoom();

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const targetW = Math.round(size.x * dpr);
        const targetH = Math.round(size.y * dpr);
        if (this._canvas.width !== targetW || this._canvas.height !== targetH) {
            this._canvas.width = targetW;
            this._canvas.height = targetH;
            this._canvas.style.width = `${size.x}px`;
            this._canvas.style.height = `${size.y}px`;
        }

        this._ctx = this._canvas.getContext('2d');
        this._ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this._redraw();
    },

    _redraw() {
        if (!this._map || !this._ctx) return;
        this.engine.drawVehiclesOnCanvas(this._ctx, this._map.getSize());
    }
});

export class TransitMapEngine {
    constructor(callbacks = {}) {
        this.callbacks = callbacks;
        this.map = null;
        this.vehicleCanvasLayer = null;
        this.stopLayer = null;
        this.stopRenderer = null;
        this.routeLinesLayer = null;
        this.plannerLayer = null;
        this.cityMarkersLayer = null;

        this.currentCity = DEFAULT_CITY;
        this.citiesList = [];
        this.isTransitioningCity = false;
        this.transitionFallbackTimer = null;

        this.activeBuses = new Map();
        this.vehicleHitBoxes = [];
        this.hoveredBusId = null;
        this.hoverTooltip = null;
        this._hoverRafPending = false;

        this.pendingBusQueue = [];
        this.pendingBusMap = new Map();
        this.isDrainingQueue = false;
        this._emitSummaryTimer = null;

        this.stopMarkers = new Map();
        this.plannerStopMarkers = [];
        this.stopSpatialGrid = new Map();
        this.shapeCache = new Map();
        this.shapeRequests = new Map();
        this.globalStops = [];

        this.currentRouteFilter = null;
        this.allowedRoutesSet = null;
        this.routeFilteredStopIds = null;
        this.plannerAllowedStopIds = null;
        this.showStopsEnabled = true;
        this.showIntercityRides = false;
        this.directionFilter = 'all';
        this.selectedStopId = null;
        this.selectedBusId = null;
        this.followedBusId = null;
        this.pickMode = null;
        this.lastFeatureClickTime = 0;
        this.lastSimRenderTime = 0;
        this.isMapMoving = false;
        this.isZoomAnimating = false;
        this.activeOsrmCount = 0;
        this.activeShapeCount = 0;
        this.shapeWaitQueue = [];
        this.ws = null;
        this.reconnectTimer = null;
    }

    getActiveFeedCity() {
        return this.currentCity || INTERCITY_ID;
    }

    init(containerId = 'map', initialCenter = [46.7712, 23.6236], initialZoom = 13) {
        this.map = L.map(containerId, {
            zoomControl: false
        }).setView(initialCenter, initialZoom);

        const mapEl = document.getElementById(containerId);
        if (mapEl && typeof ResizeObserver !== 'undefined') {
            this._mapResizeObserver = new ResizeObserver(() => {
                if (this.map) {
                    this.map.invalidateSize({ animate: false });
                }
            });
            this._mapResizeObserver.observe(mapEl);
        }
        requestAnimationFrame(() => {
            if (this.map) this.map.invalidateSize({ animate: false });
        });
        setTimeout(() => {
            if (this.map) this.map.invalidateSize({ animate: false });
        }, 250);

        L.control.zoom({ position: 'bottomright' }).addTo(this.map);

        L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
            maxZoom: 19,
            attribution: '© OpenStreetMap'
        }).addTo(this.map);

        this.map.createPane('routePane');
        this.map.getPane('routePane').style.zIndex = 350;

        this.map.createPane('stopPane');
        this.map.getPane('stopPane').style.zIndex = 400;

        this.map.createPane('busPane');
        this.map.getPane('busPane').style.zIndex = 450;

        this.map.createPane('cityPane');
        this.map.getPane('cityPane').style.zIndex = 500;

        this.stopRenderer = L.canvas({ pane: 'stopPane' });
        this.routeLinesLayer = L.layerGroup().addTo(this.map);
        this.plannerLayer = L.layerGroup().addTo(this.map);
        this.stopLayer = L.layerGroup().addTo(this.map);
        this.vehicleCanvasLayer = new CanvasVehicleLayer(this).addTo(this.map);
        this.cityMarkersLayer = L.layerGroup().addTo(this.map);

        this.hoverTooltip = L.tooltip({
            direction: 'top',
            offset: [0, -18],
            className: 'leaflet-tooltip'
        });

        this.map.on('movestart zoomstart', () => {
            this.isMapMoving = true;
            this._hideVehicleTooltip();
        });

        this.map.on('zoomanim', () => {
            this.isZoomAnimating = true;
        });

        this.map.on('moveend zoomend', () => {
            this.isMapMoving = false;
            this.isZoomAnimating = false;
            this.requestCanvasRedraw();
            this.evaluateZoomCityState();
        });

        this.map.on('zoomend', () => this.updateStopMarkerSizes());

        this.map.on('mousemove', (e) => {
            if (this.isMapMoving || this._hoverRafPending) return;
            this._hoverRafPending = true;
            requestAnimationFrame(() => {
                this._hoverRafPending = false;
                this._handleCanvasHover(e.containerPoint);
            });
        });

        this.map.on('click', (e) => {
            if (this.pickMode && this.callbacks.onMapPinPicked) {
                const mode = this.pickMode;
                this.pickMode = null;
                this.callbacks.onMapPinPicked(mode, e.latlng.lat, e.latlng.lng);
                return;
            }

            const clickedBus = this._hitTestVehicle(e.containerPoint);
            if (clickedBus) {
                this.lastFeatureClickTime = performance.now();
                this.selectedBusId = clickedBus.id;
                this.requestCanvasRedraw();
                if (this.callbacks.onBusClicked) {
                    this.callbacks.onBusClicked(this.serializeBus(clickedBus));
                }
                return;
            }

            if (performance.now() - this.lastFeatureClickTime < 180) {
                return;
            }
            if (this.callbacks.onMapBackgroundClick) {
                this.callbacks.onMapBackgroundClick();
            }
        });

        this.map.on('dragstart', () => {
            this.followedBusId = null;
            this._clearTransitionLock();
        });

        requestAnimationFrame((t) => this.simulateTravel(t));
    }

    _hitTestVehicle(pt) {
        if (!pt || this.vehicleHitBoxes.length === 0) return null;
        for (let i = this.vehicleHitBoxes.length - 1; i >= 0; i--) {
            const hb = this.vehicleHitBoxes[i];
            if (Math.abs(pt.x - hb.x) <= hb.halfW && Math.abs(pt.y - hb.y) <= hb.halfH) {
                return hb.busData;
            }
        }
        return null;
    }

    _hideVehicleTooltip() {
        if (this.hoveredBusId && this.map && this.hoverTooltip) {
            this.map.removeLayer(this.hoverTooltip);
        }
        this.hoveredBusId = null;
        if (this.map) {
            this.map.getContainer().style.cursor = this.pickMode ? 'crosshair' : '';
        }
    }

    _handleCanvasHover(pt) {
        if (!this.map) return;
        const hit = this._hitTestVehicle(pt);
        if (!hit) {
            this._hideVehicleTooltip();
            return;
        }

        this.map.getContainer().style.cursor = 'pointer';
        const modeSuffix = hit.isSimulated ? ` (${t('scheduledLabel')})` : '';
        this.hoverTooltip
            .setLatLng([hit.lat, hit.lon])
            .setContent(`<b>${t('linePrefix')} ${hit.displayName}</b> • ${hit.dirText}${modeSuffix}`);

        if (this.hoveredBusId !== hit.id) {
            this.hoveredBusId = hit.id;
            this.hoverTooltip.addTo(this.map);
        }
    }

    requestCanvasRedraw() {
        if (this.vehicleCanvasLayer && !this.isZoomAnimating) {
            this.vehicleCanvasLayer._redraw();
        }
    }

    drawVehiclesOnCanvas(ctx, size) {
        ctx.clearRect(0, 0, size.x, size.y);
        this.vehicleHitBoxes = [];
        if (!this.map || this.activeBuses.size === 0) return;

        if (!this.currentCity && !this.showIntercityRides && !this.currentRouteFilter && !this.hasActivePlannerRoute()) {
            return;
        }

        const zoom = this.map.getZoom();
        const isCompact = zoom <= 8;
        const pad = 45;
        let selectedBusToDraw = null;

        this.activeBuses.forEach((busData) => {
            if (busData.isHidden) return;
            if (!this.isBusVisibleByFilter(busData.displayName, busData.directionId)) return;

            if (this.selectedBusId === busData.id) {
                selectedBusToDraw = busData;
                return;
            }

            const pt = this.map.latLngToContainerPoint([busData.lat, busData.lon]);
            if (pt.x < -pad || pt.x > size.x + pad || pt.y < -pad || pt.y > size.y + pad) {
                return;
            }

            const dims = this._drawSingleVehicle(ctx, busData, pt.x, pt.y, isCompact, false);
            this.vehicleHitBoxes.push({
                x: pt.x,
                y: pt.y,
                halfW: dims.halfW,
                halfH: dims.halfH,
                busData
            });
        });

        if (selectedBusToDraw) {
            const pt = this.map.latLngToContainerPoint([selectedBusToDraw.lat, selectedBusToDraw.lon]);
            const dims = this._drawSingleVehicle(ctx, selectedBusToDraw, pt.x, pt.y, false, true);
            this.vehicleHitBoxes.push({
                x: pt.x,
                y: pt.y,
                halfW: dims.halfW,
                halfH: dims.halfH,
                busData: selectedBusToDraw
            });
        }
    }

    _drawSingleVehicle(ctx, busData, cx, cy, isCompact, isSelected) {
        const isRetur = Number(busData.directionId) === 1;
        const bgColor = busData.isStale ? '#64748b' : busData.color;
        const label = busData.displayName;

        if (isCompact) {
            const w = Math.max(32, Math.min(54, label.length * 6.5 + 14));
            const h = 20;
            const x = cx - w / 2;
            const y = cy - h / 2;

            ctx.save();
            drawRoundedRect(ctx, x, y, w, h, 6);
            ctx.fillStyle = bgColor;
            ctx.fill();

            ctx.lineWidth = 1.5;
            ctx.strokeStyle = isRetur ? '#fde68a' : '#ffffff';
            if (busData.isSimulated) ctx.setLineDash([3, 2]);
            ctx.stroke();
            ctx.setLineDash([]);

            ctx.fillStyle = '#ffffff';
            ctx.font = "800 10px 'Barlow', 'IBM Plex Sans', sans-serif";
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(label, cx, cy + 0.5);
            ctx.restore();

            return { halfW: w / 2 + 2, halfH: h / 2 + 2 };
        }

        const scale = isSelected ? 1.16 : 1.0;
        const boxW = 36 * scale;
        const boxH = 34 * scale;
        const x = cx - boxW / 2;
        const y = cy - boxH / 2 + 2;

        ctx.save();

        if (isSelected) {
            drawRoundedRect(ctx, x - 3, y - 3, boxW + 6, boxH + 6, 11);
            ctx.fillStyle = 'rgba(251, 191, 36, 0.45)';
            ctx.fill();
        }

        ctx.strokeStyle = bgColor;
        ctx.fillStyle = bgColor;
        ctx.lineWidth = 2;
        if (busData.vehicleType === 'trolley') {
            ctx.beginPath();
            ctx.moveTo(cx - 7, y);
            ctx.lineTo(cx - 3, y - 4);
            ctx.moveTo(cx + 7, y);
            ctx.lineTo(cx + 3, y - 4);
            ctx.stroke();
        } else if (busData.vehicleType === 'tram' || busData.vehicleType === 'train') {
            ctx.beginPath();
            ctx.moveTo(cx - 5, y);
            ctx.lineTo(cx, y - 4);
            ctx.lineTo(cx + 5, y);
            ctx.stroke();
        }

        drawRoundedRect(ctx, x, y, boxW, boxH, 8 * scale);
        ctx.fillStyle = bgColor;
        ctx.fill();

        ctx.lineWidth = isSelected ? 2.5 : 2;
        ctx.strokeStyle = isSelected ? '#fbbf24' : (isRetur ? '#fde68a' : '#ffffff');
        if (busData.isSimulated && !isSelected) ctx.setLineDash([4, 2.5]);
        ctx.stroke();
        ctx.setLineDash([]);

        const winPad = 3.5 * scale;
        const winW = boxW - winPad * 2;
        const winH = 16.5 * scale;
        drawRoundedRect(ctx, x + winPad, y + 3.5 * scale, winW, winH, 4 * scale);
        ctx.fillStyle = '#ffffff';
        ctx.fill();

        const len = label.length;
        const fontPx = Math.round((len <= 3 ? 11.5 : (len <= 5 ? 9.0 : 7.5)) * scale);
        ctx.fillStyle = '#0f172a';
        ctx.font = `800 ${fontPx}px 'Barlow', 'IBM Plex Sans', sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, cx, y + 3.5 * scale + winH / 2 + 0.5);

        const dotColor = busData.isSimulated
            ? '#38bdf8'
            : (busData.isStale ? '#cbd5e1' : (busData.isAtStation ? '#fde047' : '#34d399'));
        const dotY = y + boxH - 6.5 * scale;
        ctx.fillStyle = dotColor;
        ctx.beginPath();
        ctx.arc(x + 8.5 * scale, dotY, 2.1 * scale, 0, Math.PI * 2);
        ctx.arc(x + boxW - 8.5 * scale, dotY, 2.1 * scale, 0, Math.PI * 2);
        ctx.fill();

        const badgeR = 7.2 * scale;
        const bx = x + boxW - 1;
        const by = y + 1;
        ctx.beginPath();
        ctx.arc(bx, by, badgeR, 0, Math.PI * 2);
        ctx.fillStyle = isRetur ? '#d97706' : '#059669';
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();

        ctx.fillStyle = '#ffffff';
        ctx.font = `800 ${Math.round(8.5 * scale)}px 'Barlow', 'IBM Plex Sans', sans-serif`;
        ctx.fillText(isRetur ? 'R' : 'T', bx, by + 0.5);

        ctx.restore();
        return { halfW: boxW / 2 + 4, halfH: boxH / 2 + 5 };
    }

    _beginTransitionLock() {
        this.isTransitioningCity = true;
        if (this.transitionFallbackTimer) {
            clearTimeout(this.transitionFallbackTimer);
        }
        this.map.once('moveend', () => {
            this._clearTransitionLock();
        });
        this.transitionFallbackTimer = setTimeout(() => {
            this._clearTransitionLock();
        }, 1300);
    }

    _clearTransitionLock() {
        this.isTransitioningCity = false;
        if (this.transitionFallbackTimer) {
            clearTimeout(this.transitionFallbackTimer);
            this.transitionFallbackTimer = null;
        }
    }

    setCities(citiesList) {
        this.citiesList = Array.isArray(citiesList)
            ? citiesList.filter(c => !c.is_intercity && c.id !== INTERCITY_ID)
            : [];
        if (!this.currentCity) {
            this.renderCityMarkers();
        }
    }

    renderCityMarkers() {
        if (!this.cityMarkersLayer || !this.map) return;
        this.cityMarkersLayer.clearLayers();

        this.citiesList.forEach(city => {
            if (city.is_intercity || city.id === INTERCITY_ID) return;
            if (!Array.isArray(city.center) || city.center.length < 2) return;

            const isReady = Boolean(city.is_ready);
            const hasLive = Boolean(city.has_live_tracking);
            const dotClass = !isReady ? 'city-hub-dot-off' : (hasLive ? '' : 'city-hub-dot-sched');
            const badgeText = !isReady ? t('notBuilt') : (hasLive ? 'LIVE' : 'ORAR');

            const icon = L.divIcon({
                className: 'custom-city-marker',
                html: `<div class="city-hub-pill ${isReady ? '' : 'city-hub-disabled'}">
                    <span class="city-hub-dot ${dotClass}"></span>
                    <span>${city.name}</span>
                    <span style="font-size:9px;opacity:0.75;font-weight:800;letter-spacing:0.04em;">${badgeText}</span>
                </div>`,
                iconSize: [0, 0],
                iconAnchor: [0, 0]
            });

            const marker = L.marker([city.center[0], city.center[1]], {
                icon,
                pane: 'cityPane'
            });

            marker.on('click', (e) => {
                this.lastFeatureClickTime = performance.now();
                L.DomEvent.stopPropagation(e);
                if (!isReady) return;
                if (this.callbacks.onCityMarkerClicked) {
                    this.callbacks.onCityMarkerClicked(city.id);
                }
            });

            marker.addTo(this.cityMarkersLayer);
        });
    }

    clearCityMarkers() {
        if (this.cityMarkersLayer) {
            this.cityMarkersLayer.clearLayers();
        }
    }

    _findBestCityForViewport() {
        if (!this.map || this.citiesList.length === 0) return null;
        const center = this.map.getCenter();
        const bounds = this.map.getBounds();

        let bestCity = null;
        let bestDist = Infinity;

        for (const city of this.citiesList) {
            if (!city.is_ready || !Array.isArray(city.center) || city.center.length < 2) continue;
            const dist = this.map.distance(center, [city.center[0], city.center[1]]);
            const inView = bounds.contains([city.center[0], city.center[1]]);
            if ((inView || dist <= CITY_ENTER_RADIUS_M) && dist < bestDist) {
                bestDist = dist;
                bestCity = city;
            }
        }
        return bestCity;
    }

    hasActivePlannerRoute() {
        return Boolean(this.plannerLayer && this.plannerLayer.getLayers().length > 0);
    }

    evaluateZoomCityState() {
        if (!this.map || this.isTransitioningCity || this.followedBusId || this.hasActivePlannerRoute()) return;
        const zoom = this.map.getZoom();

        if (zoom < CITY_ZOOM_THRESHOLD) {
            if (this.currentCity && this.callbacks.onExitCityOverview) {
                this.callbacks.onExitCityOverview();
            }
            return;
        }

        const matchedCity = this._findBestCityForViewport();

        if (!this.currentCity) {
            if (matchedCity && this.callbacks.onEnterCityFromZoom) {
                this.callbacks.onEnterCityFromZoom(matchedCity.id);
            }
            return;
        }

        if (matchedCity && matchedCity.id !== this.currentCity) {
            if (this.callbacks.onEnterCityFromZoom) {
                this.callbacks.onEnterCityFromZoom(matchedCity.id);
            }
            return;
        }

        if (!matchedCity) {
            const currObj = this.citiesList.find(c => c.id === this.currentCity);
            if (currObj && Array.isArray(currObj.center) && currObj.center.length >= 2) {
                const center = this.map.getCenter();
                const bounds = this.map.getBounds();
                const distToCurrent = this.map.distance(center, [currObj.center[0], currObj.center[1]]);
                const currentInView = bounds.contains([currObj.center[0], currObj.center[1]]);
                if (!currentInView && distToCurrent > CITY_STAY_RADIUS_M && this.callbacks.onExitCityOverview) {
                    this.callbacks.onExitCityOverview();
                }
            }
        }
    }

    closeWebSocket() {
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.ws) {
            this.ws.onclose = null;
            this.ws.onerror = null;
            this.ws.close();
            this.ws = null;
        }
    }

    switchCity(cityConfig, { fly = true, zoomOut = false } = {}) {
        this.closeWebSocket();
        this._hideVehicleTooltip();

        this.activeBuses.clear();
        this.vehicleHitBoxes = [];
        this.pendingBusQueue = [];
        this.pendingBusMap.clear();
        this.isDrainingQueue = false;
        this.shapeWaitQueue = [];
        this.requestCanvasRedraw();

        this.stopLayer.clearLayers();
        this.stopMarkers.clear();
        this.stopSpatialGrid.clear();
        this.globalStops = [];

        this.clearAllSelections();

        if (!cityConfig) {
            this.currentCity = null;
            this.renderCityMarkers();

            if (zoomOut && this.map) {
                const coords = this.citiesList
                    .filter(c => Array.isArray(c.center) && c.center.length >= 2)
                    .map(c => c.center);
                this._beginTransitionLock();
                if (coords.length >= 2) {
                    this.map.fitBounds(coords, { padding: [70, 70], maxZoom: 7 });
                } else {
                    this.map.flyTo([46.2, 25.5], 7, { duration: 0.8 });
                }
            }

            this.connectWebSocket(INTERCITY_ID);
            return;
        }

        const nextCity = cityConfig.id || DEFAULT_CITY;
        this.currentCity = nextCity;
        this.clearCityMarkers();

        if (fly && this.map && Array.isArray(cityConfig.center) && cityConfig.center.length >= 2) {
            this._beginTransitionLock();
            this.map.flyTo(cityConfig.center, cityConfig.zoom || 13, { duration: 0.9 });
        }

        this.connectWebSocket(nextCity);
    }

    getBaseStopRadius() {
        if (!this.map) return 4;
        const z = this.map.getZoom();
        if (z <= 8) return 4.5;
        if (z <= 12) return 2.5;
        if (z === 13) return 3.5;
        if (z === 14) return 4.2;
        if (z === 15) return 4.8;
        return 5.2;
    }

    updateStopMarkerSizes() {
        const baseR = this.getBaseStopRadius();
        const baseWeight = this.map.getZoom() <= 13 ? 1.5 : 2;
        this.stopMarkers.forEach((marker, sId) => {
            if (String(sId) === String(this.selectedStopId)) {
                marker.setStyle({ radius: baseR + 2.5, weight: 2.5 });
            } else {
                marker.setStyle({ radius: baseR, weight: baseWeight });
            }
        });

        if (Array.isArray(this.plannerStopMarkers) && this.plannerStopMarkers.length > 0) {
            const z = this.map.getZoom();
            const keyR = z <= 8 ? 5 : (z <= 11 ? 6 : 7);
            const midR = z <= 8 ? 2.5 : (z <= 11 ? 3.5 : 4.5);
            for (const item of this.plannerStopMarkers) {
                item.marker.setRadius(item.isKey ? keyR : midR);
            }
        }
    }

    _rebuildStopSpatialGrid(stops) {
        this.stopSpatialGrid.clear();
        const cellSize = 0.025;
        for (let i = 0; i < stops.length; i++) {
            const s = stops[i];
            const gx = Math.floor(s.lat / cellSize);
            const gy = Math.floor(s.lon / cellSize);
            const key = `${gx}:${gy}`;
            let bucket = this.stopSpatialGrid.get(key);
            if (!bucket) {
                bucket = [];
                this.stopSpatialGrid.set(key, bucket);
            }
            bucket.push(s);
        }
    }

    _getStopsInBounds(bounds) {
        if (this.stopSpatialGrid.size === 0) return this.globalStops;
        const cellSize = 0.025;
        const minGx = Math.floor(bounds.minLat / cellSize);
        const maxGx = Math.floor(bounds.maxLat / cellSize);
        const minGy = Math.floor(bounds.minLon / cellSize);
        const maxGy = Math.floor(bounds.maxLon / cellSize);
        const result = [];
        for (let gx = minGx; gx <= maxGx; gx++) {
            for (let gy = minGy; gy <= maxGy; gy++) {
                const bucket = this.stopSpatialGrid.get(`${gx}:${gy}`);
                if (bucket) {
                    for (let i = 0; i < bucket.length; i++) result.push(bucket[i]);
                }
            }
        }
        return result;
    }

    findStopsAlongPoly(polyPoints) {
        if (!polyPoints || polyPoints.length < 2 || this.globalStops.length === 0) return [];
        const distances = [0];
        let total = 0;
        let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;

        for (let i = 0; i < polyPoints.length; i++) {
            const pt = polyPoints[i];
            if (pt[0] < minLat) minLat = pt[0];
            if (pt[0] > maxLat) maxLat = pt[0];
            if (pt[1] < minLon) minLon = pt[1];
            if (pt[1] > maxLon) maxLon = pt[1];
            if (i < polyPoints.length - 1) {
                total += this.map.distance(pt, polyPoints[i + 1]);
                distances.push(total);
            }
        }

        const pad = 0.005;
        const candidateStops = this._getStopsInBounds({
            minLat: minLat - pad,
            maxLat: maxLat + pad,
            minLon: minLon - pad,
            maxLon: maxLon + pad
        });

        const matched = [];
        for (const stop of candidateStops) {
            const { distance1D, distToRoute } = get1DRoutePosition(polyPoints, distances, stop.lat, stop.lon, null);
            if (distToRoute <= 250) {
                matched.push({ dist: distance1D, stop });
            }
        }
        matched.sort((a, b) => a.dist - b.dist);
        return matched.map(m => m.stop);
    }

    findActiveRoutesPassingStop(stopObj) {
        if (!stopObj) return [];
        const foundRoutes = new Set();
        this.activeBuses.forEach((busData) => {
            if (!busData.displayName || busData.displayName === 'Unknown') return;
            if (busData.shapeData && busData.shapeData.shape && busData.shapeData.distances) {
                const b = busData.shapeData.bounds;
                if (b && (stopObj.lat < b.minLat || stopObj.lat > b.maxLat || stopObj.lon < b.minLon || stopObj.lon > b.maxLon)) {
                    return;
                }
                const { distToRoute } = get1DRoutePosition(
                    busData.shapeData.shape,
                    busData.shapeData.distances,
                    stopObj.lat,
                    stopObj.lon,
                    null
                );
                if (distToRoute <= 120) {
                    foundRoutes.add(busData.displayName);
                }
            }
        });
        return Array.from(foundRoutes);
    }

    _acquireShapeSlot() {
        if (this.activeShapeCount < MAX_CONCURRENT_SHAPES) {
            this.activeShapeCount++;
            return Promise.resolve();
        }
        return new Promise((resolve) => {
            this.shapeWaitQueue.push(resolve);
        });
    }

    _releaseShapeSlot() {
        const next = this.shapeWaitQueue.shift();
        if (next) {
            next();
        } else {
            this.activeShapeCount = Math.max(0, this.activeShapeCount - 1);
        }
    }

    async getShapeCached(shapeId) {
        if (!shapeId) return null;
        const feedCity = this.getActiveFeedCity();
        const cacheKey = `${feedCity}:${shapeId}`;
        if (this.shapeCache.has(cacheKey)) return this.shapeCache.get(cacheKey);
        if (this.shapeRequests.has(cacheKey)) return this.shapeRequests.get(cacheKey);

        const requestPromise = (async () => {
            await this._acquireShapeSlot();
            try {
                if (this.shapeCache.has(cacheKey)) return this.shapeCache.get(cacheKey);
                if (this.getActiveFeedCity() !== feedCity) return null;

                const data = await TransitAPI.getShape(shapeId, feedCity);
                if (!data || !data.shape || data.shape.length === 0) return null;

                const shape = data.shape;
                const distances = data.distances;
                const total = data.totalLength;

                let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
                for (let i = 0; i < shape.length; i++) {
                    const pt = shape[i];
                    if (pt[0] < minLat) minLat = pt[0];
                    if (pt[0] > maxLat) maxLat = pt[0];
                    if (pt[1] < minLon) minLon = pt[1];
                    if (pt[1] > maxLon) maxLon = pt[1];
                }

                const pad = 0.003;
                const bounds = {
                    minLat: minLat - pad,
                    maxLat: maxLat + pad,
                    minLon: minLon - pad,
                    maxLon: maxLon + pad
                };

                const candidateStops = this.getActiveFeedCity() === feedCity ? this._getStopsInBounds(bounds) : [];
                const shapeStops = [];
                for (let i = 0; i < candidateStops.length; i++) {
                    const stop = candidateStops[i];
                    if (
                        stop.lat < bounds.minLat || stop.lat > bounds.maxLat ||
                        stop.lon < bounds.minLon || stop.lon > bounds.maxLon
                    ) {
                        continue;
                    }
                    const { distance1D, distToRoute } = get1DRoutePosition(shape, distances, stop.lat, stop.lon, null);
                    if (distToRoute < 60) {
                        shapeStops.push(distance1D);
                    }
                }

                shapeStops.sort((a, b) => a - b);
                const cacheData = { shape, distances, totalLength: total, stops: shapeStops, bounds };
                this.shapeCache.set(cacheKey, cacheData);
                return cacheData;
            } catch {
                return null;
            } finally {
                this._releaseShapeSlot();
                this.shapeRequests.delete(cacheKey);
            }
        })();

        this.shapeRequests.set(cacheKey, requestPromise);
        return requestPromise;
    }

    renderStopsList(rawStops) {
        if (!Array.isArray(rawStops) || rawStops.length === 0) return [];

        const normalizedStops = rawStops
            .map((s, idx) => ({
                id: String(s.id !== undefined && s.id !== null ? s.id : (s.stop_id !== undefined ? s.stop_id : idx)),
                name: s.name || s.stop_name || `Station ${idx + 1}`,
                lat: Number(s.lat !== undefined ? s.lat : s.stop_lat),
                lon: Number(s.lon !== undefined ? s.lon : s.stop_lon)
            }))
            .filter(s => !isNaN(s.lat) && !isNaN(s.lon));

        if (normalizedStops.length === this.globalStops.length && this.stopMarkers.size === normalizedStops.length) {
            return normalizedStops;
        }

        this.stopLayer.clearLayers();
        this.stopMarkers.clear();
        this.globalStops = normalizedStops;
        this._rebuildStopSpatialGrid(normalizedStops);

        const baseR = this.getBaseStopRadius();
        const isOverview = !this.currentCity;

        normalizedStops.forEach(stop => {
            const marker = L.circleMarker([stop.lat, stop.lon], {
                renderer: this.stopRenderer,
                radius: baseR,
                fillColor: isOverview ? "#4f46e5" : "#ffffff",
                color: isOverview ? "#ffffff" : "#0f172a",
                weight: 2,
                fillOpacity: 1.0,
                pane: 'stopPane'
            });

            marker.bindTooltip(`<b>🚏 ${stop.name}</b>`, { direction: 'top', offset: [0, -5] });

            marker.on('click', (e) => {
                this.lastFeatureClickTime = performance.now();
                L.DomEvent.stopPropagation(e);
                if (e.originalEvent) L.DomEvent.stopPropagation(e.originalEvent);

                if (this.pickMode && this.callbacks.onMapPinPicked) {
                    const mode = this.pickMode;
                    this.pickMode = null;
                    this.callbacks.onMapPinPicked(mode, stop.lat, stop.lon);
                    return;
                }

                if (this.callbacks.onStopClicked) {
                    this.callbacks.onStopClicked(stop);
                }
            });

            this.stopMarkers.set(String(stop.id), marker);
        });

        this.applyStopVisibility();
        return normalizedStops;
    }

    async loadAndRenderStops(preloadedStops = null, city = this.getActiveFeedCity()) {
        if (!city) return [];
        if (Array.isArray(preloadedStops) && preloadedStops.length > 0 && this.getActiveFeedCity() === city) {
            this.renderStopsList(preloadedStops);
        }

        try {
            const rawStops = await TransitAPI.getStops(city);
            if (this.getActiveFeedCity() !== city) return this.globalStops;
            return this.renderStopsList(rawStops);
        } catch (err) {
            console.error(`[${city}] Failed to load stops:`, err);
            return this.globalStops;
        }
    }

    highlightStop(stopId) {
        const baseR = this.getBaseStopRadius();
        const isOverview = !this.currentCity;
        if (this.selectedStopId && this.stopMarkers.has(String(this.selectedStopId))) {
            const prev = this.stopMarkers.get(String(this.selectedStopId));
            prev.setStyle({
                radius: baseR,
                fillColor: isOverview ? "#4f46e5" : "#ffffff",
                color: isOverview ? "#ffffff" : "#0f172a",
                weight: 2
            });
        }
        this.selectedStopId = stopId ? String(stopId) : null;
        if (this.selectedStopId && this.stopMarkers.has(this.selectedStopId)) {
            const curr = this.stopMarkers.get(this.selectedStopId);
            curr.setStyle({ radius: baseR + 2.5, fillColor: "#f59e0b", color: "#0f172a", weight: 2.5 });
            curr.bringToFront();
        }
    }

    async drawRouteLines(routeName, clearFirst = true, fitBounds = false) {
        if (clearFirst) this.routeLinesLayer.clearLayers();
        if (!routeName) return [];
        const feedCity = this.getActiveFeedCity();

        try {
            const shapes = await TransitAPI.getRouteShapes(routeName, feedCity);
            if (this.getActiveFeedCity() !== feedCity) return [];

            const bounds = [];
            const routeMeta = classifyRoute(routeName, null, '', feedCity);
            const filterActiveForRoute = this.currentRouteFilter &&
                this.currentRouteFilter.toLowerCase() === String(routeName).trim().toLowerCase();

            const visibleShapes = shapes.filter(shapeObj => {
                if (!filterActiveForRoute || this.directionFilter === 'all') return true;
                const isRetur = Number(shapeObj.direction_id) === 1;
                return this.directionFilter === 'retur' ? isRetur : !isRetur;
            });

            visibleShapes.forEach(shapeObj => {
                const isRetur = Number(shapeObj.direction_id) === 1;
                const lineColor = isRetur ? '#d97706' : routeMeta.color;

                L.polyline(shapeObj.shape, {
                    color: '#ffffff',
                    weight: 8,
                    opacity: 0.92,
                    lineCap: 'round',
                    pane: 'routePane'
                }).addTo(this.routeLinesLayer);

                L.polyline(shapeObj.shape, {
                    color: lineColor,
                    weight: 4.5,
                    opacity: 0.95,
                    dashArray: isRetur ? '2, 8' : null,
                    lineCap: 'round',
                    pane: 'routePane'
                }).addTo(this.routeLinesLayer);

                if (shapeObj.shape && shapeObj.shape.length) {
                    bounds.push(...shapeObj.shape);
                }
            });

            if (fitBounds && bounds.length > 0) {
                this._beginTransitionLock();
                this.map.fitBounds(bounds, { padding: [50, 50], maxZoom: 15 });
            }

            if (visibleShapes.length > 0) {
                return this.findStopsAlongPoly(visibleShapes[0].shape);
            }
            if (shapes.length > 0) {
                return this.findStopsAlongPoly(shapes[0].shape);
            }
            return [];
        } catch (err) {
            console.error("Error drawing route shapes:", err);
            return [];
        }
    }

    async setDirectionFilter(dir) {
        this.directionFilter = dir || 'all';
        if (this.currentRouteFilter) {
            await this.drawRouteLines(this.currentRouteFilter, true, false);
        }
        this.applyRouteVisibility();
    }

    applyStopVisibility() {
        if (!this.map) return;

        if (this.plannerAllowedStopIds !== null) {
            if (!this.map.hasLayer(this.stopLayer)) {
                this.map.addLayer(this.stopLayer);
            }
            this.stopMarkers.forEach((marker, stopId) => {
                if (this.plannerAllowedStopIds.has(String(stopId))) {
                    if (!this.stopLayer.hasLayer(marker)) marker.addTo(this.stopLayer);
                } else {
                    if (this.stopLayer.hasLayer(marker)) this.stopLayer.removeLayer(marker);
                }
            });
            return;
        }

        if (!this.showStopsEnabled) {
            if (this.map.hasLayer(this.stopLayer)) {
                this.map.removeLayer(this.stopLayer);
            }
            return;
        }

        if (!this.currentCity && !this.showIntercityRides && !this.routeFilteredStopIds) {
            if (this.map.hasLayer(this.stopLayer)) {
                this.map.removeLayer(this.stopLayer);
            }
            return;
        }

        if (!this.map.hasLayer(this.stopLayer)) {
            this.map.addLayer(this.stopLayer);
        }

        if (this.routeFilteredStopIds) {
            this.stopMarkers.forEach((marker, stopId) => {
                if (this.routeFilteredStopIds.has(String(stopId))) {
                    if (!this.stopLayer.hasLayer(marker)) marker.addTo(this.stopLayer);
                } else {
                    if (this.stopLayer.hasLayer(marker)) this.stopLayer.removeLayer(marker);
                }
            });
        } else {
            this.stopMarkers.forEach((marker) => {
                if (!this.stopLayer.hasLayer(marker)) marker.addTo(this.stopLayer);
            });
        }
    }

    setIntercityRidesVisibility(visible) {
        this.showIntercityRides = Boolean(visible);
        this._hideVehicleTooltip();
        if (this.showIntercityRides) {
            this.activeBuses.forEach((busData) => {
                if (busData.needsPathHydration && busData._lastRawBus) {
                    this.updateBusPath(busData, busData._lastRawBus, [busData.lat, busData.lon]);
                }
            });
        }
        this.applyStopVisibility();
        this.requestCanvasRedraw();
    }

    setPlannerAllowedStops(stopIdsArray) {
        if (!stopIdsArray || !Array.isArray(stopIdsArray) || stopIdsArray.length === 0) {
            this.plannerAllowedStopIds = null;
        } else {
            this.plannerAllowedStopIds = new Set(stopIdsArray.map(id => String(id)));
        }
        this.applyStopVisibility();
    }

    async setRouteFilter(routeName, explicitStopsList = null) {
        this.currentRouteFilter = routeName ? String(routeName).trim() : null;
        this.allowedRoutesSet = null;
        this.plannerAllowedStopIds = null;

        if (!this.currentRouteFilter) {
            this.routeLinesLayer.clearLayers();
            this.routeFilteredStopIds = null;
        } else {
            const matchedStops = explicitStopsList && explicitStopsList.length > 0
                ? explicitStopsList
                : await this.drawRouteLines(this.currentRouteFilter, true, true);
            this.routeFilteredStopIds = new Set(matchedStops.map(s => String(s.id)));
        }

        this.applyStopVisibility();
        this.applyRouteVisibility();
    }

    setAllowedRoutes(routeNamesArray) {
        this.currentRouteFilter = null;
        if (!routeNamesArray || !Array.isArray(routeNamesArray)) {
            this.allowedRoutesSet = null;
        } else {
            this.allowedRoutesSet = new Set(
                routeNamesArray.map(r => String(r).trim().toLowerCase()).filter(Boolean)
            );
        }
        this.applyRouteVisibility();
    }

    clearAllSelections() {
        this.currentRouteFilter = null;
        this.allowedRoutesSet = null;
        this.routeFilteredStopIds = null;
        this.plannerAllowedStopIds = null;
        this.plannerStopMarkers = [];
        this.directionFilter = 'all';

        this.selectedBusId = null;
        this.followedBusId = null;
        this.highlightStop(null);
        this.routeLinesLayer.clearLayers();
        this.plannerLayer.clearLayers();

        this.applyStopVisibility();
        this.applyRouteVisibility();
    }

    isBusVisibleByFilter(displayName, directionId = 0) {
        if (this.directionFilter === 'tur' && Number(directionId) !== 0) return false;
        if (this.directionFilter === 'retur' && Number(directionId) !== 1) return false;

        const nameLower = String(displayName || '').trim().toLowerCase();
        if (this.currentRouteFilter) {
            return nameLower === this.currentRouteFilter.toLowerCase();
        }
        if (this.allowedRoutesSet !== null) {
            return this.allowedRoutesSet.has(nameLower);
        }
        return true;
    }

    applyRouteVisibility() {
        this.requestCanvasRedraw();
    }

    async setupOffRoute(busData, bus, cLat, cLon) {
        busData.is1D = false;
        if (this.activeOsrmCount < MAX_CONCURRENT_OSRM) {
            this.activeOsrmCount++;
            try {
                busData.offRoutePath = await TransitAPI.getRoadPathOSRM(cLat, cLon, bus.lat, bus.lon);
            } finally {
                this.activeOsrmCount--;
            }
        } else {
            busData.offRoutePath = [[cLat, cLon], [bus.lat, bus.lon]];
        }

        let totalDistance = 0;
        let distances = [0];
        for (let i = 0; i < busData.offRoutePath.length - 1; i++) {
            totalDistance += this.map.distance(busData.offRoutePath[i], busData.offRoutePath[i + 1]);
            distances.push(totalDistance);
        }
        busData.offRouteDistances = distances;
        busData.offRouteTotalDistance = totalDistance;
        busData.offRouteStartTime = performance.now();
    }

    updateBusPath(busData, bus, currentPos) {
        const cLat = currentPos.lat !== undefined ? currentPos.lat : currentPos[0];
        const cLon = currentPos.lng !== undefined ? currentPos.lng : currentPos[1];

        busData._lastRawBus = bus;
        if (!this.currentCity && !this.showIntercityRides && !this.currentRouteFilter && !this.hasActivePlannerRoute()) {
            busData.needsPathHydration = true;
            return;
        }
        busData.needsPathHydration = false;

        if (busData.isHidden) {
            busData.isHidden = false;
            this.requestCanvasRedraw();
        }

        this.getShapeCached(bus.shape_id).then(async (shapeData) => {
            if (!this.activeBuses.has(busData.id)) return;

            if (shapeData && shapeData.shape.length > 0) {
                const currentUnixTime = Math.floor(Date.now() / 1000);
                let dataAgeSec = currentUnixTime - bus.timestamp;
                if (dataAgeSec < 0) dataAgeSec = 0;
                if (dataAgeSec > 20) dataAgeSec = 20;

                const { distance1D, distToRoute } = get1DRoutePosition(
                    shapeData.shape,
                    shapeData.distances,
                    bus.lat,
                    bus.lon,
                    bus.bearing
                );

                if (distToRoute > 400) {
                    await this.setupOffRoute(busData, bus, cLat, cLon);
                } else {
                    busData.is1D = true;
                    busData.shapeData = shapeData;
                    busData.lastGpsDistance = distance1D;
                    busData.targetDistance = distance1D + (busData.speed_m_s * dataAgeSec);

                    if (busData.currentDistance === undefined || Math.abs(busData.targetDistance - busData.currentDistance) > 500) {
                        busData.currentDistance = busData.targetDistance;
                    }
                }
            } else {
                await this.setupOffRoute(busData, bus, cLat, cLon);
            }
        }).catch(async () => {
            if (this.activeBuses.has(busData.id)) {
                await this.setupOffRoute(busData, bus, cLat, cLon);
            }
        });
    }

    refreshBusIcons() {
        const feedCity = this.getActiveFeedCity();
        this.activeBuses.forEach((busData) => {
            const meta = classifyRoute(busData.displayName, null, '', feedCity);
            busData.color = meta.color;
            busData.vehicleType = meta.type;
        });
        this.requestCanvasRedraw();
        this.scheduleEmitBusSummary(true);
    }

    setUserGpsLocation(lat, lon) {
        if (this.userGpsMarker) {
            this.map.removeLayer(this.userGpsMarker);
        }
        const gpsIcon = L.divIcon({
            className: 'user-gps-marker',
            html: `<div class="gps-dot-outer"><div class="gps-dot-inner"></div></div>`,
            iconSize: [22, 22],
            iconAnchor: [11, 11]
        });
        this.userGpsMarker = L.marker([lat, lon], {
            icon: gpsIcon,
            pane: 'busPane'
        }).bindTooltip(`<b>${t('yourGpsTooltip')}</b>`, { direction: 'top', offset: [0, -8] }).addTo(this.map);
    }

    spawnBusEntity(bus, busId, currentTime) {
        if (this.activeBuses.has(busId)) return;

        const feedCity = this.getActiveFeedCity();
        const displayName = bus.route_name ? String(bus.route_name) : String(busId);
        const directionId = Number(bus.direction_id) === 1 ? 1 : 0;
        const isSimulated = Boolean(bus.is_simulated);
        const speedKmh = Math.round((bus.speed_m_s || 0) * 3.6);
        const dirText = directionId === 1 ? "Retur" : "Tur";
        const vehicleCode = bus.vehicle_id ? bus.vehicle_id : "N/A";
        const meta = classifyRoute(displayName, bus.route_type ?? null, '', feedCity);

        const newBusData = {
            id: busId,
            lat: bus.lat,
            lon: bus.lon,
            targetLat: bus.lat,
            targetLon: bus.lon,
            timestamp: bus.timestamp,
            speed_m_s: (bus.speed_m_s > 0) ? bus.speed_m_s : 5,
            speedKmh,
            lastMovedTime: currentTime,
            lastFrameTime: currentTime,
            stopTimer: 0,
            lastStoppedDist: -100,
            is1D: false,
            isHidden: false,
            needsPathHydration: false,
            _lastRawBus: bus,
            isSimulated,
            isStale: false,
            isAtStation: false,
            color: meta.color,
            vehicleType: meta.type,
            displayName,
            vehicleCode,
            directionId,
            dirText,
            statusText: isSimulated ? "Scheduled" : "Moving"
        };

        this.activeBuses.set(busId, newBusData);
        this.updateBusPath(newBusData, bus, [bus.lat, bus.lon]);
    }

    scheduleSpawnDrain() {
        if (this.isDrainingQueue) return;
        this.isDrainingQueue = true;
        const drainFeedCity = this.getActiveFeedCity();

        const drainStep = () => {
            if (this.getActiveFeedCity() !== drainFeedCity || this.pendingBusQueue.length === 0) {
                this.isDrainingQueue = false;
                this.requestCanvasRedraw();
                this.scheduleEmitBusSummary(true);
                return;
            }

            const now = performance.now();
            const batch = this.pendingBusQueue.splice(0, SPAWN_BATCH_SIZE);
            for (let i = 0; i < batch.length; i++) {
                const { busId, bus } = batch[i];
                this.pendingBusMap.delete(busId);
                this.spawnBusEntity(bus, busId, now);
            }

            this.requestCanvasRedraw();
            this.scheduleEmitBusSummary(false);
            requestAnimationFrame(drainStep);
        };

        requestAnimationFrame(drainStep);
    }

    scheduleEmitBusSummary(immediate = false) {
        if (immediate) {
            if (this._emitSummaryTimer) {
                clearTimeout(this._emitSummaryTimer);
                this._emitSummaryTimer = null;
            }
            this.emitBusSummary();
            return;
        }
        if (this._emitSummaryTimer) return;
        this._emitSummaryTimer = setTimeout(() => {
            this._emitSummaryTimer = null;
            this.emitBusSummary();
        }, 350);
    }

    connectWebSocket(feedCity = this.getActiveFeedCity()) {
        if (!feedCity) return;
        const wsUrl = `${WS_BASE}/ws/live_buses?city=${encodeURIComponent(feedCity)}`;
        const socket = new WebSocket(wsUrl);
        this.ws = socket;

        socket.onopen = () => {
            if (this.ws !== socket) return;
            if (this.callbacks.onConnectionChange) this.callbacks.onConnectionChange(true);
        };

        socket.onmessage = (event) => {
            if (this.ws !== socket) return;
            try {
                const data = JSON.parse(event.data);
                if (!data || !Array.isArray(data.buses)) return;
                if (data.city && data.city !== this.getActiveFeedCity()) return;

                const currentActiveIds = new Set();
                const currentTime = performance.now();
                const freshNewBuses = [];
                const viewport = this.map ? this.map.getBounds().pad(0.25) : null;

                data.buses.forEach(bus => {
                    const busId = (bus.vehicle_id && bus.vehicle_id !== "") ? bus.vehicle_id : bus.trip_id;
                    if (!busId) return;

                    currentActiveIds.add(busId);
                    const displayName = bus.route_name ? String(bus.route_name) : String(busId);
                    const directionId = Number(bus.direction_id) === 1 ? 1 : 0;
                    const isSimulated = Boolean(bus.is_simulated);
                    const speedKmh = Math.round((bus.speed_m_s || 0) * 3.6);
                    const dirText = directionId === 1 ? "Retur" : "Tur";
                    const vehicleCode = bus.vehicle_id ? bus.vehicle_id : "N/A";
                    const meta = classifyRoute(displayName, bus.route_type ?? null, '', this.getActiveFeedCity());

                    const busData = this.activeBuses.get(busId);

                    if (busData) {
                        if (busData.targetLat !== bus.lat || busData.targetLon !== bus.lon) {
                            busData.lastMovedTime = currentTime;
                        }

                        const timeSinceLastMove = currentTime - (busData.lastMovedTime || currentTime);
                        const isStale = !isSimulated && timeSinceLastMove > 420000;
                        const isStopped = !isSimulated && timeSinceLastMove > 300000;

                        let isAtStation = false;
                        if (isStopped && !isStale && busData.is1D) {
                            for (const stop of this.globalStops) {
                                if (Math.abs(busData.lat - stop.lat) < 0.0004 && Math.abs(busData.lon - stop.lon) < 0.0005) {
                                    isAtStation = true;
                                    break;
                                }
                            }
                        }

                        const statusText = isSimulated
                            ? "Scheduled"
                            : (isStale ? "Signal Lost" : (isAtStation ? "At Station" : (isStopped ? "In Traffic" : "Moving")));

                        busData.directionId = directionId;
                        busData.dirText = dirText;
                        busData.isSimulated = isSimulated;
                        busData.isStale = isStale;
                        busData.isAtStation = isAtStation;
                        busData.color = meta.color;
                        busData.vehicleType = meta.type;

                        if (busData.targetLat !== bus.lat || busData.targetLon !== bus.lon) {
                            busData.displayName = displayName;
                            busData.vehicleCode = vehicleCode;
                            busData.statusText = statusText;
                            busData.targetLat = bus.lat;
                            busData.targetLon = bus.lon;
                            busData.timestamp = bus.timestamp;
                            busData.speed_m_s = (bus.speed_m_s !== null && bus.speed_m_s !== undefined) ? bus.speed_m_s : 5;
                            busData.speedKmh = speedKmh;

                            this.updateBusPath(busData, bus, [busData.lat, busData.lon]);
                        }
                    } else if (this.pendingBusMap.has(busId)) {
                        this.pendingBusMap.get(busId).bus = bus;
                    } else {
                        const inView = viewport ? viewport.contains([bus.lat, bus.lon]) : true;
                        const entry = { busId, bus, inView };
                        this.pendingBusMap.set(busId, entry);
                        freshNewBuses.push(entry);
                    }
                });

                if (freshNewBuses.length > 0) {
                    freshNewBuses.sort((a, b) => (a.inView === b.inView ? 0 : (a.inView ? -1 : 1)));
                    this.pendingBusQueue.push(...freshNewBuses);
                    this.scheduleSpawnDrain();
                }

                for (const activeId of this.activeBuses.keys()) {
                    if (!currentActiveIds.has(activeId)) {
                        this.activeBuses.delete(activeId);
                    }
                }

                if (this.pendingBusQueue.length > 0) {
                    this.pendingBusQueue = this.pendingBusQueue.filter(item => {
                        if (!currentActiveIds.has(item.busId)) {
                            this.pendingBusMap.delete(item.busId);
                            return false;
                        }
                        return true;
                    });
                }

                this.requestCanvasRedraw();
                this.scheduleEmitBusSummary(true);
            } catch (err) {
                console.error("Error parsing WebSocket feed:", err);
            }
        };

        socket.onclose = () => {
            if (this.ws !== socket) return;
            if (this.callbacks.onConnectionChange) this.callbacks.onConnectionChange(false);
            const activeTarget = this.getActiveFeedCity();
            if (activeTarget) {
                this.reconnectTimer = setTimeout(() => this.connectWebSocket(activeTarget), 5000);
            }
        };

        socket.onerror = () => {
            if (this.ws === socket) socket.close();
        };
    }

    serializeBus(b) {
        const meta = classifyRoute(b.displayName, null, '', this.getActiveFeedCity());
        const rawStatus = b.isSimulated ? "Scheduled (Timetable)" : (b.stopTimer > 0 ? "Boarding" : b.statusText);
        return {
            id: b.id,
            routeName: b.displayName,
            category: translateCategory(meta.category),
            rawCategory: meta.category,
            color: meta.color,
            vehicleCode: b.vehicleCode,
            directionId: b.directionId,
            direction: b.dirText,
            speedKmh: b.speedKmh || Math.round((b.speed_m_s || 0) * 3.6),
            status: translateStatus(rawStatus),
            isSimulated: Boolean(b.isSimulated),
            lat: b.lat,
            lon: b.lon
        };
    }

    emitBusSummary() {
        if (!this.callbacks.onBusesUpdated) return;
        const list = [];
        this.activeBuses.forEach(b => {
            if (!b.isHidden) list.push(this.serializeBus(b));
        });
        this.pendingBusQueue.forEach(item => {
            const b = item.bus;
            const displayName = b.route_name ? String(b.route_name) : String(item.busId);
            const directionId = Number(b.direction_id) === 1 ? 1 : 0;
            const isSimulated = Boolean(b.is_simulated);
            const meta = classifyRoute(displayName, b.route_type ?? null, '', this.getActiveFeedCity());
            const rawStatus = isSimulated ? "Scheduled (Timetable)" : "Moving";
            list.push({
                id: item.busId,
                routeName: displayName,
                category: translateCategory(meta.category),
                rawCategory: meta.category,
                color: meta.color,
                vehicleCode: b.vehicle_id || "N/A",
                directionId,
                direction: directionId === 1 ? "Retur" : "Tur",
                speedKmh: Math.round((b.speed_m_s || 0) * 3.6),
                status: translateStatus(rawStatus),
                isSimulated,
                lat: b.lat,
                lon: b.lon
            });
        });
        this.callbacks.onBusesUpdated(list);
    }

    simulateTravel(currentTime) {
        const elapsed = currentTime - this.lastSimRenderTime;
        if (elapsed < SIM_FRAME_INTERVAL_MS) {
            requestAnimationFrame((t) => this.simulateTravel(t));
            return;
        }
        this.lastSimRenderTime = currentTime;

        if (this.activeBuses.size === 0 || this.isZoomAnimating) {
            requestAnimationFrame((t) => this.simulateTravel(t));
            return;
        }

        let anyMoved = false;

        this.activeBuses.forEach((busData) => {
            const deltaTime = currentTime - (busData.lastFrameTime || currentTime);
            busData.lastFrameTime = currentTime;

            const timeSinceLastMove = currentTime - (busData.lastMovedTime || currentTime);
            if (!busData.isSimulated && timeSinceLastMove > 300000) return;

            if (busData.isHidden || !this.isBusVisibleByFilter(busData.displayName, busData.directionId)) {
                return;
            }

            if (busData.is1D && busData.shapeData) {
                const speed = busData.speed_m_s !== undefined ? busData.speed_m_s : 5;
                const deltaSec = deltaTime / 1000;
                let visualSpeed = speed;

                busData.targetDistance += (speed * deltaSec);
                if (busData.targetDistance > busData.shapeData.totalLength) {
                    busData.targetDistance = busData.shapeData.totalLength;
                }

                if (busData.stopTimer > 0) {
                    busData.stopTimer -= deltaTime;
                    visualSpeed = 0;
                } else {
                    let distDiff = busData.targetDistance - busData.currentDistance;
                    if (distDiff > 400) {
                        busData.currentDistance = busData.targetDistance;
                        visualSpeed = speed;
                    } else if (distDiff > 100) {
                        visualSpeed = speed * 1.5;
                    } else if (distDiff > 20) {
                        visualSpeed = speed * 1.2;
                    } else if (distDiff < -15) {
                        visualSpeed = 0;
                    } else {
                        visualSpeed = speed;
                    }

                    if (busData.lastGpsDistance !== undefined && busData.currentDistance >= busData.lastGpsDistance) {
                        if (visualSpeed > speed) visualSpeed = speed;
                    }

                    const nextDistance = busData.currentDistance + (visualSpeed * deltaSec);
                    let crossedStop = false;

                    if (busData.shapeData.stops) {
                        for (let sDist of busData.shapeData.stops) {
                            if (sDist > busData.currentDistance && sDist <= nextDistance) {
                                if (Math.abs(busData.lastStoppedDist - sDist) > 50) {
                                    busData.currentDistance = sDist;
                                    busData.stopTimer = distDiff > 100 ? 3000 : 12000;
                                    busData.lastStoppedDist = sDist;
                                    crossedStop = true;
                                    visualSpeed = 0;
                                    break;
                                }
                            }
                        }
                    }

                    if (!crossedStop) {
                        busData.currentDistance = nextDistance;
                    }

                    if (busData.currentDistance > busData.shapeData.totalLength) {
                        busData.currentDistance = busData.shapeData.totalLength;
                    }

                    const newCoord = getCoordAtDistance(
                        busData.shapeData.shape,
                        busData.shapeData.distances,
                        busData.currentDistance
                    );
                    busData.lat = newCoord[0];
                    busData.lon = newCoord[1];
                    anyMoved = true;
                }

                busData.speedKmh = Math.round(visualSpeed * 3.6);
            } else if (!busData.is1D && busData.offRoutePath && busData.offRouteDistances) {
                if (busData.offRoutePath.length < 2) {
                    if (busData.offRoutePath.length === 1) {
                        busData.lat = busData.offRoutePath[0][0];
                        busData.lon = busData.offRoutePath[0][1];
                        anyMoved = true;
                    }
                    return;
                }

                const speed = busData.speed_m_s || 5;
                const timeSinceStart = currentTime - busData.offRouteStartTime;
                let targetDistance = (timeSinceStart / 1000) * speed;
                if (targetDistance > busData.offRouteTotalDistance) targetDistance = busData.offRouteTotalDistance;

                let lowerIndex = 0;
                while (lowerIndex < busData.offRouteDistances.length - 2 && busData.offRouteDistances[lowerIndex + 1] <= targetDistance) {
                    lowerIndex++;
                }

                const segmentStartDist = busData.offRouteDistances[lowerIndex];
                const segmentLength = busData.offRouteDistances[lowerIndex + 1] - segmentStartDist;
                let alpha = segmentLength > 0 ? (targetDistance - segmentStartDist) / segmentLength : 0;
                alpha = Math.max(0, Math.min(1, alpha));

                const a = busData.offRoutePath[lowerIndex];
                const b = busData.offRoutePath[lowerIndex + 1];
                busData.lat = a[0] + (b[0] - a[0]) * alpha;
                busData.lon = a[1] + (b[1] - a[1]) * alpha;
                anyMoved = true;
            }

            if (this.followedBusId === busData.id && !this.isMapMoving) {
                this.map.panTo([busData.lat, busData.lon], { animate: false });
            }
        });

        if (anyMoved) {
            this.requestCanvasRedraw();
        }

        requestAnimationFrame((t) => this.simulateTravel(t));
    }

    drawPlannerPath(legsOrStops, destCoord = null, originCoord = null, allowedStopIds = null) {
        this.plannerLayer.clearLayers();
        this.plannerStopMarkers = [];
        if (!legsOrStops || legsOrStops.length === 0) {
            this.setPlannerAllowedStops(null);
            return;
        }

        const LEG_PALETTE = ['#059669', '#0284c7', '#4f46e5', '#d97706', '#e11d48'];
        const allBoundsPts = [];
        const collectedStopIds = new Set(Array.isArray(allowedStopIds) ? allowedStopIds.map(String) : []);
        const z = this.map ? this.map.getZoom() : 10;
        const keyR = z <= 8 ? 5 : (z <= 11 ? 6 : 7);
        const midR = z <= 8 ? 2.5 : (z <= 11 ? 3.5 : 4.5);

        const isLegs = legsOrStops[0] && Array.isArray(legsOrStops[0].stops);
        const legs = isLegs ? legsOrStops : [{
            type: 'bus',
            route_name: 'Route',
            stops: legsOrStops,
            shape: legsOrStops.map(s => [s.lat, s.lon])
        }];

        let busLegIndex = 0;

        legs.forEach((leg, legIdx) => {
            (leg.stops || []).forEach(st => {
                if (st && st.id !== undefined && st.id !== null) {
                    collectedStopIds.add(String(st.id));
                }
            });

            const pts = (leg.shape && leg.shape.length >= 2)
                ? leg.shape
                : (leg.stops || []).map(s => [s.lat, s.lon]).filter(p => p[0] && p[1]);

            if (pts.length < 2) return;
            allBoundsPts.push(...pts);

            if (leg.type === 'walk') {
                L.polyline(pts, {
                    color: '#ffffff',
                    weight: 7,
                    opacity: 0.9,
                    pane: 'routePane'
                }).addTo(this.plannerLayer);

                L.polyline(pts, {
                    color: '#475569',
                    weight: 4,
                    dashArray: '6, 8',
                    opacity: 0.95,
                    pane: 'routePane'
                }).addTo(this.plannerLayer);
            } else {
                const segColor = leg.color || LEG_PALETTE[busLegIndex % LEG_PALETTE.length];
                leg.color = segColor;
                busLegIndex++;

                L.polyline(pts, {
                    color: '#ffffff',
                    weight: 10,
                    opacity: 0.95,
                    pane: 'routePane'
                }).addTo(this.plannerLayer);

                L.polyline(pts, {
                    color: segColor,
                    weight: 6,
                    opacity: 1.0,
                    pane: 'routePane'
                }).addTo(this.plannerLayer);

                (leg.stops || []).forEach((st, stIdx) => {
                    if (!st.lat || !st.lon) return;
                    const isFirstOverall = (legIdx === 0 && stIdx === 0);
                    const isLastOverall = (legIdx === legs.length - 1 && stIdx === leg.stops.length - 1);
                    const isTransferNode = (stIdx === 0 && legIdx > 0) || (stIdx === leg.stops.length - 1 && legIdx < legs.length - 1);
                    const isKey = isFirstOverall || isLastOverall || isTransferNode;

                    const marker = L.circleMarker([st.lat, st.lon], {
                        radius: isKey ? keyR : midR,
                        fillColor: isFirstOverall ? '#10b981' : (isLastOverall ? '#f59e0b' : (isTransferNode ? '#ffffff' : segColor)),
                        color: '#0f172a',
                        weight: isKey ? 2.5 : 1.5,
                        fillOpacity: 1,
                        pane: 'stopPane'
                    }).bindTooltip(
                        isTransferNode
                            ? `<b>🔄 ${st.name}</b><br>${t('linePrefix')} ${leg.route_name}`
                            : `<b>🚏 ${st.name}</b> (${t('linePrefix')} ${leg.route_name})`,
                        { direction: 'top', offset: [0, -5] }
                    ).addTo(this.plannerLayer);

                    this.plannerStopMarkers.push({ marker, isKey });
                });
            }
        });

        this.setPlannerAllowedStops(Array.from(collectedStopIds));

        const firstLeg = legs[0];
        const firstStop = firstLeg && firstLeg.stops && firstLeg.stops.length > 0
            ? firstLeg.stops[0]
            : null;

        if (originCoord && Array.isArray(originCoord) && originCoord.length >= 2) {
            if (firstStop && firstStop.lat && firstStop.lon) {
                const walkStartM = this.map.distance(originCoord, [firstStop.lat, firstStop.lon]);
                if (walkStartM > 35) {
                    L.polyline([originCoord, [firstStop.lat, firstStop.lon]], {
                        color: '#2563eb',
                        weight: 4,
                        dashArray: '5, 7',
                        pane: 'routePane'
                    }).addTo(this.plannerLayer);
                }
            }

            L.circleMarker(originCoord, {
                radius: 7.5,
                fillColor: '#10b981',
                color: '#ffffff',
                weight: 2.5,
                fillOpacity: 1,
                pane: 'busPane'
            }).bindTooltip(`<b>🟢 ${t('startFrom').replace(':', '')}</b>`, { direction: 'top', offset: [0, -6] }).addTo(this.plannerLayer);

            allBoundsPts.push(originCoord);
        }

        const lastLeg = legs[legs.length - 1];
        const lastStop = lastLeg && lastLeg.stops && lastLeg.stops.length > 0
            ? lastLeg.stops[lastLeg.stops.length - 1]
            : null;

        if (destCoord && Array.isArray(destCoord) && destCoord.length >= 2) {
            if (lastStop && lastStop.lat && lastStop.lon) {
                const walkEndM = this.map.distance([lastStop.lat, lastStop.lon], destCoord);
                if (walkEndM > 35) {
                    L.polyline([[lastStop.lat, lastStop.lon], destCoord], {
                        color: '#0f172a',
                        weight: 4,
                        dashArray: '6, 8',
                        pane: 'routePane'
                    }).addTo(this.plannerLayer);
                }
            }

            L.circleMarker(destCoord, {
                radius: 7.5,
                fillColor: '#e11d48',
                color: '#ffffff',
                weight: 2.5,
                fillOpacity: 1,
                pane: 'busPane'
            }).bindTooltip(`<b>🏁 ${t('arriveLabel').replace(':', '')}</b>`, { direction: 'top', offset: [0, -6] }).addTo(this.plannerLayer);

            allBoundsPts.push(destCoord);
        }

        if (allBoundsPts.length > 0) {
            this._beginTransitionLock();
            this.map.fitBounds(allBoundsPts, { padding: [60, 60], maxZoom: 15 });
        }
    }

    flyTo(lat, lon, zoom = 16) {
        this._beginTransitionLock();
        this.map.flyTo([lat, lon], zoom, { duration: 0.7 });
    }
}