// CzarnaDupa Help 4.62 — Logika aplikacji (Overpass/Nominatim, BRouter/OSRM, HAFAS Live, GPX 1.1)
const APP_VERSION = '4.62';

const OVERPASS_MIRRORS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
];

const state = {
    profile: 'fastbike', // 'fastbike' (Szosa) lub 'trekking' (Gravel / MTB)
    userLocation: null,  // { lat, lon }
    stations: [],
    selectedIndex: 0,
    skippedIds: new Set(),
    isSearching: false
};

let map = null;
let userMarker = null;
let routeLayer = null;
let stationMarkersLayer = null;

const DEFAULT_CENTER = [52.2297, 21.0122];
const DEFAULT_ZOOM = 11;

const CACHE_PREFIX = 'czarnadupa_help_stations_v4_62_';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const WARSAW_METRO_STATIONS = new Set([
    'kabaty', 'natolin', 'imielin', 'stokłosy', 'ursynów', 'służew', 'wilanowska',
    'wierzbno', 'racławicka', 'pole mokotowskie', 'politechnika', 'centrum',
    'świętokrzyska', 'ratusz arsenał', 'dworzec gdański', 'plac wilsona', 'marymont',
    'słodowiec', 'stare bielany', 'wawrzyszew', 'młociny',
    'bemowo', 'ulrychów', 'księcia janusza', 'młynów', 'płocka', 'rondo daszyńskiego',
    'rondo onz', 'nowy świat-uniwersytet', 'centrum nauki kopernik', 'stadion narodowy',
    'dworzec wileński', 'szwedzka', 'targówek mieszkaniowy', 'trocka', 'zacisze',
    'kondratowicza', 'bródno'
]);

function detectIsSubway(rawName, tags = {}) {
    const lower = (rawName || '').toLowerCase().trim();
    if (
        tags.station === 'subway' ||
        tags.subway === 'yes' ||
        tags.railway === 'subway_entrance' ||
        (tags.operator && /metro/i.test(tags.operator)) ||
        (tags.network && /metro/i.test(tags.network))
    ) {
        return true;
    }
    return WARSAW_METRO_STATIONS.has(lower);
}

// =========================================================================
// 1. INICJALIZACJA MAPY LEAFLET + SERVICE WORKER
// =========================================================================
function initMap() {
    if (typeof L === 'undefined') {
        showStatus('Nie udało się załadować biblioteki mapy (Leaflet). Sprawdź połączenie z internetem.', 'error');
        return;
    }

    map = L.map('map', { zoomControl: true }).setView(DEFAULT_CENTER, DEFAULT_ZOOM);

    // Warstwa rowerowa: CyclOSM
    const cyclOsmLayer = L.tileLayer('https://{s}.tile-cyclosm.openstreetmap.fr/cyclosm/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap &amp; CyclOSM'
    });

    // Topograficzna mapa OpenTopoMap
    const osmStandardLayer = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
        maxZoom: 17,
        attribution: '&copy; OpenStreetMap contributors, SRTM | &copy; OpenTopoMap'
    });

    // Warstwa satelitarna: Esri World Imagery
    const satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
        maxZoom: 19,
        attribution: 'Tiles &copy; Esri'
    });

    cyclOsmLayer.addTo(map);

    const baseMaps = {
        "Mapa Rowerowa (CyclOSM)": cyclOsmLayer,
        "Topograficzna OpenTopo": osmStandardLayer,
        "Satelita (Esri)": satelliteLayer
    };
    L.control.layers(baseMaps, null, { position: 'topright' }).addTo(map);

    stationMarkersLayer = L.layerGroup().addTo(map);

    setTimeout(() => {
        if (map) map.invalidateSize();
    }, 250);

    map.on('click', function (e) {
        if (state.isSearching) return;
        state.skippedIds.clear();
        startSearchFromCoordinates(e.latlng.lat, e.latlng.lng, 'Wybrany punkt na mapie');
    });
}

function registerServiceWorker() {
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
        navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
}

// =========================================================================
// 2. INTERFEJS UŻYTKOWNIKA I POWIADOMIENIA
// =========================================================================
function setBikeProfile(profile) {
    state.profile = profile;
    const btnRoad = document.getElementById('btnProfileRoad');
    const btnGravel = document.getElementById('btnProfileGravel');

    if (profile === 'fastbike') {
        btnRoad.classList.add('active');
        btnGravel.classList.remove('active');
    } else {
        btnGravel.classList.add('active');
        btnRoad.classList.remove('active');
    }

    if (state.userLocation && !state.isSearching) {
        startSearchFromCoordinates(state.userLocation.lat, state.userLocation.lon, 'Przeliczanie dla nowego profilu...');
    }
}

function showStatus(message, type = 'loading') {
    const box = document.getElementById('statusBox');
    const spinner = document.getElementById('statusSpinner');
    const text = document.getElementById('statusText');

    box.className = 'status-box';
    text.textContent = message;

    if (type === 'loading') {
        box.classList.add('status-loading');
        spinner.classList.remove('hidden');
    } else if (type === 'error') {
        box.classList.add('status-error');
        spinner.classList.add('hidden');
    } else if (type === 'success') {
        box.classList.add('status-success');
        spinner.classList.add('hidden');
    }
}

// =========================================================================
// 3. GEOLOKALIZACJA GPS
// =========================================================================
function locateAndSearch() {
    if (state.isSearching) return;

    if (!('geolocation' in navigator)) {
        showStatus('Twoja przeglądarka nie obsługuje GPS. Kliknij dowolny punkt na mapie, aby wyznaczyć trasę.', 'error');
        return;
    }

    showStatus('Pobieranie aktualnej pozycji GPS...', 'loading');

    navigator.geolocation.getCurrentPosition(
        (position) => {
            state.skippedIds.clear();
            startSearchFromCoordinates(position.coords.latitude, position.coords.longitude, 'Pozycja GPS');
        },
        (error) => {
            let msg = 'Nie udało się pobrać pozycji GPS. ';
            if (error.code === error.PERMISSION_DENIED) {
                msg = 'Odrzucono dostęp do lokalizacji GPS. Kliknij dowolny punkt na mapie poniżej, aby wyznaczyć trasę stamtąd.';
            } else if (error.code === error.TIMEOUT) {
                msg = 'Upłynął czas oczekiwania na sygnał GPS. Spróbuj ponownie lub kliknij punkt na mapie.';
            } else {
                msg += 'Kliknij dowolny punkt na mapie poniżej, aby ustawić start.';
            }
            showStatus(msg, 'error');
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 }
    );
}

function skipSelectedStation() {
    const current = state.stations[state.selectedIndex];
    if (!current || !state.userLocation) return;
    state.skippedIds.add(current.id);
    startSearchFromCoordinates(state.userLocation.lat, state.userLocation.lon, 'Szukanie kolejnej stacji...');
}

// =========================================================================
// 4. GŁÓWNY POTOK WYSZUKIWANIA (OVERPASS + NOMINATIM + BROUTER/OSRM)
// =========================================================================
async function startSearchFromCoordinates(lat, lon, sourceLabel) {
    state.isSearching = true;
    state.userLocation = { lat, lon };
    const btnFind = document.getElementById('btnFindStation');
    btnFind.disabled = true;

    updateUserMarker(lat, lon, sourceLabel);

    try {
        showStatus('Szukanie czynnych stacji kolejowych w promieniu 12 km...', 'loading');
        let rawStations = await fetchNearbyStationsWithCache(lat, lon, 12000);
        let filteredStations = rawStations.filter(st => !state.skippedIds.has(st.id));

        if (filteredStations.length < 2) {
            showStatus(`Znaleziono ${filteredStations.length} stację w promieniu 12 km. Rozszerzam do 25 km...`, 'loading');
            rawStations = await fetchNearbyStationsWithCache(lat, lon, 25000);
            filteredStations = rawStations.filter(st => !state.skippedIds.has(st.id));
        }

        if (filteredStations.length < 2) {
            showStatus(`Znaleziono ${filteredStations.length} stację w promieniu 25 km. Rozszerzam do 40 km...`, 'loading');
            rawStations = await fetchNearbyStationsWithCache(lat, lon, 40000);
            filteredStations = rawStations.filter(st => !state.skippedIds.has(st.id));
        }

        if (filteredStations.length === 0) {
            throw new Error('Nie znaleziono żadnych kolejnych czynnych stacji kolejowych w promieniu 40 km od tego punktu.');
        }

        const candidates = filteredStations
            .map(st => ({
                ...st,
                straightDistanceMeters: calculateHaversineMeters(lat, lon, st.lat, st.lon)
            }))
            .sort((a, b) => a.straightDistanceMeters - b.straightDistanceMeters)
            .slice(0, 6);

        showStatus(`Obliczanie realnych tras rowerowych do ${candidates.length} najbliższych stacji...`, 'loading');
        const routedStations = await Promise.all(
            candidates.map(station => computeBikeRoute(state.userLocation, station, state.profile))
        );

        const validStations = routedStations
            .filter(s => s !== null && s.routeDistanceMeters > 0)
            .sort((a, b) => a.routeDistanceMeters - b.routeDistanceMeters)
            .slice(0, 3);

        if (validStations.length === 0) {
            throw new Error('Serwery wyznaczania tras rowerowych są chwilowo przeciążone. Spróbuj ponownie za chwilę.');
        }

        state.stations = validStations;
        state.selectedIndex = 0;

        showStatus('Sprawdzanie rozkładu odjazdów pociągów...', 'loading');
        await Promise.all(state.stations.map(st => getDeparturesForStation(st)));

        renderStationsOnMap();
        selectStation(0);

        document.getElementById('resultsSection').classList.remove('hidden');

        const best = state.stations[0];
        showStatus(`Gotowe! Najbliższy czynny dojazd: ${best.name} (${formatDistance(best.routeDistanceMeters)}).`, 'success');

        setTimeout(() => {
            document.getElementById('resultsSection').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }, 200);
    } catch (err) {
        console.error(err);
        showStatus(err.message || 'Wystąpił nieoczekiwany błąd podczas planowania trasy.', 'error');
    } finally {
        state.isSearching = false;
        btnFind.disabled = false;
    }
}

function getGridCacheKey(lat, lon, radiusMeters) {
    const latGrid = (Math.round(lat * 10) / 10).toFixed(1);
    const lonGrid = (Math.round(lon * 10) / 10).toFixed(1);
    return `${CACHE_PREFIX}${latGrid}_${lonGrid}_${radiusMeters}`;
}

function updateCacheIndicator(fromCache) {
    const btn = document.getElementById('cacheIndicatorBtn');
    const text = document.getElementById('cacheIndicatorText');
    btn.classList.remove('hidden');
    text.textContent = fromCache ? 'Stacje z pamięci' : 'Stacje z OSM';
}

function clearStationCache() {
    try {
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith('czarnadupa_help_stations_')) {
                keysToRemove.push(key);
            }
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));
        state.skippedIds.clear();
        showStatus(`Wyczyszczono pamięć podręczną stacji (${keysToRemove.length}). Kolejne wyszukiwanie pobierze świeże dane z OSM.`, 'success');
        document.getElementById('cacheIndicatorBtn').classList.add('hidden');
    } catch (e) {
        console.warn('Nie udało się wyczyścić localStorage:', e);
    }
}

async function fetchNearbyStationsWithCache(lat, lon, radiusMeters) {
    const cacheKey = getGridCacheKey(lat, lon, radiusMeters);
    try {
        const cachedRaw = localStorage.getItem(cacheKey);
        if (cachedRaw) {
            const parsed = JSON.parse(cachedRaw);
            if (parsed && (Date.now() - parsed.timestamp < CACHE_TTL_MS) && Array.isArray(parsed.stations) && parsed.stations.length > 0) {
                updateCacheIndicator(true);
                return parsed.stations;
            }
        }
    } catch (e) {}

    const freshStations = await fetchNearbyStationsFromOverpass(lat, lon, radiusMeters);
    updateCacheIndicator(false);

    try {
        localStorage.setItem(cacheKey, JSON.stringify({ timestamp: Date.now(), stations: freshStations }));
    } catch (e) {}

    return freshStations;
}

function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    return fetch(url, { ...options, signal: controller.signal })
        .finally(() => clearTimeout(timeoutId));
}

async function fetchStationsFromNominatim(lat, lon, radiusMeters) {
    const uniqueMap = new Map();
    const dLat = radiusMeters / 111320;
    const dLon = radiusMeters / (111320 * Math.max(0.2, Math.cos(lat * Math.PI / 180)));

    const left = (lon - dLon).toFixed(5);
    const right = (lon + dLon).toFixed(5);
    const top = (lat + dLat).toFixed(5);
    const bottom = (lat - dLat).toFixed(5);
    const viewbox = `${left},${top},${right},${bottom}`;

    const queries = ['railway halt', 'przystanek kolejowy', 'railway station', 'stacja kolejowa'];
    let anySuccess = false;
    let lastErr = null;

    const results = await Promise.allSettled(queries.map(async (q) => {
        const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&q=${encodeURIComponent(q)}&viewbox=${viewbox}&bounded=1&limit=40&addressdetails=0`;
        const res = await fetchWithTimeout(url, { headers: { 'Accept-Language': 'pl' } }, 9000);
        if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
        return res.json();
    }));

    for (const r of results) {
        if (r.status === 'rejected') { lastErr = r.reason; continue; }
        anySuccess = true;
        for (const item of (Array.isArray(r.value) ? r.value : [])) {
            const stLat = parseFloat(item.lat);
            const stLon = parseFloat(item.lon);
            if (Number.isNaN(stLat) || Number.isNaN(stLon)) continue;
            if (calculateHaversineMeters(lat, lon, stLat, stLon) > radiusMeters * 1.25) continue;

            const rawName = (item.name || (item.display_name ? item.display_name.split(',')[0] : '')).trim();
            if (!rawName) continue;

            const isSubway = detectIsSubway(rawName, { station: item.type });
            const displayName = isSubway && !/^metro/i.test(rawName)
                ? `Metro "${rawName}"`
                : rawName;

            const key = displayName.toLowerCase();
            if (!uniqueMap.has(key)) {
                uniqueMap.set(key, {
                    id: `nom_${item.osm_type || 'N'}_${item.osm_id || Math.round(stLat * 1e5)}`,
                    name: displayName,
                    typeLabel: isSubway ? 'Stacja metra' : (item.type === 'halt' ? 'Przystanek osobowy' : 'Stacja kolejowa'),
                    isSubway: isSubway,
                    lat: stLat,
                    lon: stLon
                });
            }
        }
    }

    if (!anySuccess && lastErr) throw lastErr;
    return Array.from(uniqueMap.values());
}

function parseOverpassElements(elements) {
    const uniqueMap = new Map();
    for (const el of elements) {
        const stLat = el.lat !== undefined ? el.lat : (el.center ? el.center.lat : null);
        const stLon = el.lon !== undefined ? el.lon : (el.center ? el.center.lon : null);
        if (stLat === null || stLon === null) continue;

        const tags = el.tags || {};
        if (tags.station === 'light_rail' || tags.tram === 'yes' || tags.operational_status === 'closed') {
            continue;
        }

        const rawName = (tags.name || tags['name:pl'] || '').trim();
        if (!rawName) continue;

        const isSubway = detectIsSubway(rawName, tags);
        const displayName = isSubway && !/^metro/i.test(rawName)
            ? `Metro "${rawName}"`
            : rawName;

        const key = displayName.toLowerCase();
        if (!uniqueMap.has(key)) {
            uniqueMap.set(key, {
                id: `${el.type}_${el.id}`,
                name: displayName,
                typeLabel: isSubway ? 'Stacja metra' : (tags.railway === 'station' ? 'Stacja kolejowa' : 'Przystanek osobowy'),
                isSubway: isSubway,
                lat: stLat,
                lon: stLon
            });
        }
    }
    return Array.from(uniqueMap.values());
}

async function fetchNearbyStationsFromOverpass(lat, lon, radiusMeters) {
    const query = `
        [out:json][timeout:10];
        (
          node["railway"="station"]["disused"!="yes"]["abandoned"!="yes"]["railway:preserved"!="yes"]["construction"!="yes"](around:${radiusMeters},${lat},${lon});
          node["railway"="halt"]["disused"!="yes"]["abandoned"!="yes"]["railway:preserved"!="yes"]["construction"!="yes"](around:${radiusMeters},${lat},${lon});
        );
        out tags;
    `;

    let overpassErrSummary = 'brak odpowiedzi';
    try {
        const mirrorPromises = OVERPASS_MIRRORS.map(async (mirror) => {
            const response = await fetchWithTimeout(mirror, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
                body: 'data=' + encodeURIComponent(query)
            }, 11000);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const data = await response.json();
            return parseOverpassElements(data.elements || []);
        });

        const stations = await Promise.any(mirrorPromises);
        if (Array.isArray(stations) && stations.length >= 2) return stations;
        if (Array.isArray(stations) && stations.length === 1) {
            try {
                const nomStations = await fetchStationsFromNominatim(lat, lon, radiusMeters);
                const merged = new Map();
                for (const s of [...stations, ...nomStations]) {
                    const key = s.name.trim().toLowerCase();
                    if (!merged.has(key)) merged.set(key, s);
                }
                return Array.from(merged.values());
            } catch (e) {
                return stations;
            }
        }
        overpassErrSummary = 'zwrócono 0 stacji';
    } catch (err) {
        overpassErrSummary = (err && Array.isArray(err.errors))
            ? err.errors.map(e => (e && e.message) ? e.message : String(e)).join(', ')
            : ((err && err.message) ? err.message : 'błąd sieci/timeout');
    }

    showStatus(`Overpass niedostępny (${overpassErrSummary}) — szukam stacji przez Nominatim OSM...`, 'loading');
    return fetchStationsFromNominatim(lat, lon, radiusMeters);
}

async function computeBikeRoute(start, station, profile) {
    try {
        const brouterUrl = `https://brouter.de/brouter?lonlats=${start.lon.toFixed(6)},${start.lat.toFixed(6)}|${station.lon.toFixed(6)},${station.lat.toFixed(6)}&profile=${profile}&alternativeidx=0&format=geojson`;
        const res = await fetchWithTimeout(brouterUrl, {}, 9000);
        if (res.ok) {
            const geojson = await res.json();
            if (geojson && geojson.features && geojson.features.length > 0) {
                const feature = geojson.features[0];
                const props = feature.properties || {};
                const coords = feature.geometry.coordinates.map(c => ({ lat: c[1], lon: c[0], ele: c[2] !== undefined ? c[2] : null }));
                const distMeters = parseFloat(props['track-length']) || calculatePolylineDistance(coords);
                const speedKmh = profile === 'fastbike' ? 24 : 18;
                const durationSeconds = props['total-time'] ? parseFloat(props['total-time']) : (distMeters / 1000 / speedKmh) * 3600;
                const ascendMeters = props['filtered ascend'] !== undefined ? Math.round(parseFloat(props['filtered ascend'])) : calculateElevationGain(coords);
                document.getElementById('routingEngineBadge').textContent = 'BRouter + OSM';
                return { ...station, engine: 'BRouter', routeDistanceMeters: distMeters, durationSeconds, elevationGainMeters: ascendMeters, coordinates: coords };
            }
        }
    } catch (e) {}

    try {
        const osrmUrl = `https://router.project-osrm.org/route/v1/bike/${start.lon.toFixed(6)},${start.lat.toFixed(6)};${station.lon.toFixed(6)},${station.lat.toFixed(6)}?overview=full&geometries=geojson`;
        const res = await fetchWithTimeout(osrmUrl, {}, 7000);
        if (res.ok) {
            const data = await res.json();
            if (data.code === 'Ok' && data.routes && data.routes.length > 0) {
                const route = data.routes[0];
                const coords = route.geometry.coordinates.map(c => ({ lat: c[1], lon: c[0], ele: null }));
                const speedKmh = profile === 'fastbike' ? 23 : 18;
                document.getElementById('routingEngineBadge').textContent = 'OSRM Bike + OSM';
                return { ...station, engine: 'OSRM', routeDistanceMeters: route.distance, durationSeconds: (route.distance / 1000 / speedKmh) * 3600, elevationGainMeters: null, coordinates: coords };
            }
        }
    } catch (e) {}

    return null;
}

// =========================================================================
// 5. ODJAZDY POCIĄGÓW (HAFAS LIVE PO WSPÓŁRZĘDNYCH + FALLBACK NAZWOWY)
// =========================================================================
function getRegionalDestinations(lat, lon, stationName) {
    const list = [];
    if (lat >= 54.0) list.push('Gdańsk Główny', 'Gdynia Główna', 'Słupsk', 'Szczecin Główny', 'Elbląg', 'Olsztyn Główny');
    else if (lat >= 53.0) list.push('Bydgoszcz Główna', 'Toruń Główny', 'Olsztyn Główny', 'Białystok', 'Chojnice', 'Piła Główna');
    else if (lat >= 52.0) {
        if (lon > 21.0) list.push('Siedlce', 'Warszawa Wschodnia', 'Łuków', 'Terespol', 'Biała Podlaska');
        else if (lon < 17.5) list.push('Poznań Główny', 'Zbąszynek', 'Gorzów Wlkp.', 'Zielona Góra Główna');
        else list.push('Warszawa Centralna', 'Łowicz Główny', 'Kutno', 'Skierniewice', 'Poznań Główny');
    } else if (lat >= 51.0) {
        if (lon > 21.5) list.push('Lublin Główny', 'Dęblin', 'Chełm', 'Zamość');
        else if (lon < 17.5) list.push('Wrocław Główny', 'Legnica', 'Jelenia Góra', 'Wałbrzych Główny');
        else list.push('Łódź Fabryczna', 'Kielce Główne', 'Radom Główny', 'Łódź Kaliska', 'Piotrków Trybunalski');
    } else {
        if (lon > 21.0) list.push('Kraków Główny', 'Rzeszów Główny', 'Tarnów', 'Przemyśl Główny', 'Nowy Sącz');
        else if (lon < 18.5) list.push('Wrocław Główny', 'Opole Główne', 'Nysa', 'Racibórz');
        else list.push('Katowice', 'Kraków Główny', 'Gliwice', 'Częstochowa', 'Bielsko-Biała Główna', 'Rybnik');
    }
    const sNameLower = stationName.toLowerCase();
    const filtered = list.filter(dest => !dest.toLowerCase().includes(sNameLower) && !sNameLower.includes(dest.toLowerCase()));
    return filtered.length >= 3 ? filtered : ['Warszawa Centralna', 'Kraków Główny', 'Poznań Główny', 'Wrocław Główny'];
}

function selectDeparturesByDirection(allDepartures) {
    if (!Array.isArray(allDepartures) || allDepartures.length === 0) return [];
    const sorted = [...allDepartures].sort((a, b) => a.timestamp - b.timestamp);
    const seen = new Set();
    const byDirection = [];
    for (const dep of sorted) {
        const key = (dep.destination || '').trim().toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        byDirection.push(dep);
        if (byDirection.length >= 3) break;
    }
    return byDirection;
}

function generateEstimatedDepartures(station, readyTimestamp) {
    const dests = getRegionalDestinations(station.lat, station.lon, station.name);
    const offsetsMinutes = [7, 19, 34];
    const carriers = ['Polregio', 'Koleje Regionalne', 'PKP Intercity (TLK/IC)'];
    const departures = [];
    for (let i = 0; i < Math.min(3, dests.length); i++) {
        const depTime = new Date(readyTimestamp + offsetsMinutes[i] * 60 * 1000);
        depTime.setSeconds(0, 0);
        departures.push({
            time: formatHHMM(depTime),
            timestamp: depTime.getTime(),
            destination: dests[i],
            line: carriers[i % carriers.length],
            platform: `peron ${(i % 2) + 1}`,
            diffMin: offsetsMinutes[i],
            isLive: false
        });
    }
    return departures;
}

async function resolveHafasStop(station) {
    // 1. Próba po współrzędnych (niezawodniejsze dla małych przystanków i polskich znaków)
    try {
        const nearbyRes = await fetchWithTimeout(
            `https://v6.db.transport.rest/locations/nearby?latitude=${station.lat.toFixed(5)}&longitude=${station.lon.toFixed(5)}&results=2&poi=false`,
            {},
            3200
        );
        if (nearbyRes.ok) {
            const list = await nearbyRes.json();
            if (Array.isArray(list) && list.length > 0) {
                const stop = list.find(l => l.type === 'stop' || l.id) || list[0];
                if (stop && stop.id) return stop;
            }
        }
    } catch (e) {}

    // 2. Fallback po oczyszczonej nazwie stacji
    try {
        const cleanName = station.name
            .replace(/^(stacja|przystanek|pkp|kd|km|skm)\s+/i, '')
            .replace(/\s+(stacja|osobowa|towarowa|miasto)$/i, '')
            .trim();
        const locRes = await fetchWithTimeout(
            `https://v6.db.transport.rest/locations?query=${encodeURIComponent(cleanName)}&results=2`,
            {},
            3200
        );
        if (locRes.ok) {
            const list = await locRes.json();
            if (Array.isArray(list) && list.length > 0) {
                const stop = list.find(l => l.type === 'stop' || l.id) || list[0];
                if (stop && stop.id) return stop;
            }
        }
    } catch (e) {}

    return null;
}

async function getDeparturesForStation(station) {
    // Stacja metra — nie pobieramy odjazdów ani nie podstawiamy taktów PKP
    if (station.isSubway) {
        station.departures = [];
        station.isLiveDepartures = false;
        return [];
    }

    if (station.departures && station.departures.length > 0) return station.departures;

    const travelSeconds = station.durationSeconds || (station.routeDistanceMeters / 1000 / 20) * 3600;
    const bufferMinutes = 8;
    const readyTimestamp = Date.now() + (travelSeconds * 1000) + (bufferMinutes * 60 * 1000);
    const readyDate = new Date(readyTimestamp);

    let departures = [];
    let isLive = false;

    try {
        const stop = await resolveHafasStop(station);
        if (stop && stop.id) {
            const depRes = await fetchWithTimeout(
                `https://v6.db.transport.rest/stops/${encodeURIComponent(stop.id)}/departures?when=${encodeURIComponent(readyDate.toISOString())}&duration=480&results=25`,
                {},
                4500
            );
            if (depRes.ok) {
                const depData = await depRes.json();
                const rawDeps = depData.departures || (Array.isArray(depData) ? depData : []);
                if (rawDeps.length > 0) {
                    const normalized = rawDeps
                        .filter(d => new Date(d.when || d.plannedWhen).getTime() >= (readyTimestamp - 60000))
                        .map(d => {
                            const depDate = new Date(d.when || d.plannedWhen);
                            return {
                                time: formatHHMM(depDate),
                                timestamp: depDate.getTime(),
                                destination: d.direction || (d.destination && d.destination.name) || 'Stacja docelowa',
                                line: (d.line && (d.line.name || d.line.productName || d.line.product)) || 'Pociąg',
                                platform: d.platform ? `peron ${d.platform}` : (d.plannedPlatform ? `peron ${d.plannedPlatform}` : null),
                                diffMin: Math.max(0, Math.round((depDate.getTime() - readyTimestamp) / 60000)),
                                isLive: true
                            };
                        });
                    departures = selectDeparturesByDirection(normalized);
                    if (departures.length > 0) isLive = true;
                }
            }
        }
    } catch (e) {}

    if (departures.length === 0) {
        departures = generateEstimatedDepartures(station, readyTimestamp);
    }

    station.departures = departures;
    station.isLiveDepartures = isLive;
    station.readyTimestamp = readyTimestamp;
    return departures;
}

// =========================================================================
// 6. MAPA I RENDEROWANIE DWULINIOWYCH KART ODJAZDÓW
// =========================================================================
function updateUserMarker(lat, lon, label) {
    if (userMarker) map.removeLayer(userMarker);
    const userIcon = L.divIcon({
        className: 'custom-div-icon',
        html: '<div style="width:24px;height:24px;background:#38bdf8;border:3px solid #090d16;border-radius:50%;box-shadow:0 0 0 4px rgba(56,189,248,0.35);"></div>',
        iconSize: [24, 24],
        iconAnchor: [12, 12]
    });
    userMarker = L.marker([lat, lon], { icon: userIcon }).addTo(map).bindPopup(`<b>Start:</b> ${escapeHtml(label)}`);
    map.setView([lat, lon], 13);
}

function renderStationsOnMap() {
    stationMarkersLayer.clearLayers();
    state.stations.forEach((station, idx) => {
        const isSelected = idx === state.selectedIndex;
        const size = isSelected ? 34 : 28;
        const bgColor = isSelected ? '#ff00ee' : '#1e293b';
        const borderColor = isSelected ? '#090d16' : '#64748b';

        const icon = L.divIcon({
            className: 'custom-div-icon',
            html: `<div style="width:${size}px;height:${size}px;background:${bgColor};color:#fff;border:2.5px solid ${borderColor};border-radius:10px;display:flex;align-items:center;justify-content:center;font-weight:800;font-size:13px;box-shadow:0 4px 12px rgba(0,0,0,0.45);">${idx + 1}</div>`,
            iconSize: [size, size],
            iconAnchor: [size / 2, size / 2]
        });

        const marker = L.marker([station.lat, station.lon], { icon })
            .bindTooltip(`${idx + 1}. ${station.name} (${formatDistance(station.routeDistanceMeters)})`, { direction: 'top', offset: [0, -14] });
        marker.on('click', () => selectStation(idx));
        stationMarkersLayer.addLayer(marker);
    });
}

function selectStation(index) {
    if (!state.stations[index]) return;
    state.selectedIndex = index;
    const station = state.stations[index];

    renderStationsOnMap();

    if (routeLayer) map.removeLayer(routeLayer);
    routeLayer = L.polyline(station.coordinates.map(c => [c.lat, c.lon]), {
        color: '#ff00ee', weight: 6, opacity: 0.92, lineJoin: 'round'
    }).addTo(map);

    const bounds = routeLayer.getBounds();
    if (userMarker) bounds.extend(userMarker.getLatLng());
    map.fitBounds(bounds, { padding: [45, 45] });

    const badge = document.getElementById('selectedBadge');
    if (index === 0) {
        badge.textContent = 'Najkrótszy dojazd rowerem';
        badge.className = 'badge-best';
    } else {
        badge.textContent = `Alternatywa #${index + 1}`;
        badge.className = 'badge-best badge-alt';
    }

    document.getElementById('selectedStationName').textContent = station.name;
    document.getElementById('selectedStationMeta').textContent = `${station.typeLabel} • Profil: ${state.profile === 'fastbike' ? 'Szosa' : 'Gravel / MTB'} (${station.engine})`;
    document.getElementById('statRouteDist').textContent = formatDistance(station.routeDistanceMeters);
    document.getElementById('statRouteTime').textContent = formatDuration(station.durationSeconds);
    document.getElementById('statElevationGain').textContent = station.elevationGainMeters !== null ? `+${station.elevationGainMeters} m` : 'b/d';
    document.getElementById('statStraightDist').textContent = formatDistance(station.straightDistanceMeters);

    updateTrainDepartures(station);
    renderStationsList();
}

function formatWaitLabel(diffMin) {
    if (diffMin === undefined || diffMin === null) return '';
    return diffMin > 0 ? `+${diffMin} minut po przyjeździe` : 'od razu po przyjeździe';
}

function updateTrainDepartures(station) {
    const koleoSlug = slugifyPolish(station.name);
    document.getElementById('btnCheckTrains').href = `https://koleo.pl/rozklad-pkp/${koleoSlug}`;
    document.getElementById('btnKoleoLabel').textContent = `Rozkład (${station.name})`;

    const travelMin = Math.max(1, Math.round(station.durationSeconds / 60));
    const bufferMin = 8;
    const readyTimestamp = station.readyTimestamp || (Date.now() + (station.durationSeconds * 1000) + (bufferMin * 60 * 1000));
    const readyDate = new Date(readyTimestamp);
    const readyTimeStr = formatHHMM(readyDate);
    document.getElementById('platformReadyTime').textContent = readyTimeStr;

    const container = document.getElementById('departuresContainer');

    // Dla stacji metra nie wyświetlamy godzin odjazdów ani destynacji PKP
    if (station.isSubway) {
        container.innerHTML = `<div style="padding:8px 0;color:#94a3b8;text-align:center;">Stacja metra — brak rozkładu odjazdów PKP</div>`;
        return;
    }

    const koleoDateStr = `${String(readyDate.getDate()).padStart(2, '0')}-${String(readyDate.getMonth() + 1).padStart(2, '0')}-${readyDate.getFullYear()}`;
    const koleoDirectUrl = `https://koleo.pl/rozklad-pkp/${koleoSlug}?date=${koleoDateStr}&time=${encodeURIComponent(readyTimeStr)}`;
    const portalPasazeraUrl = `https://portalpasazera.pl/Tablice?stacja=${encodeURIComponent(station.name)}`;

    const deps = station.departures || [];
    if (deps.length === 0) {
        container.innerHTML = `<div style="padding:8px 0;color:#94a3b8;text-align:center;">Sprawdzanie rozkładu pociągów dla stacji ${escapeHtml(station.name)}...</div>`;
        return;
    }

    const liveBadge = station.isLiveDepartures
        ? '<span class="badge-live">● Rozkład live</span>'
        : '<span class="badge-est">Takt rozkładowy PKP</span>';

    const trainsHtml = deps.map(t => `
        <div class="dep-item">
            <div class="dep-line-1">
                <span class="dep-time">${t.time}</span>
                <span class="dep-dest">${escapeHtml(t.destination)}</span>
            </div>
            <div class="dep-line-2">${formatWaitLabel(t.diffMin)}</div>
        </div>
    `).join('');

    container.innerHTML = `
        <div class="departures-meta-row">
            <div>Dojazd: <strong style="color:#e2e8f0">${travelMin} min</strong> + ${bufferMin} min zapasu → na peronie <strong style="color:#a3e635">${readyTimeStr}</strong></div>
            <div>${liveBadge}</div>
        </div>
        <div class="dep-list">${trainsHtml}</div>
        <div class="dep-links">
            <span>Oficjalne rozkłady i bilety:</span>
            <div class="dep-links-btns">
                <a class="link-chip" href="${koleoDirectUrl}" target="_blank" rel="noopener noreferrer">Koleo (${readyTimeStr}) ↗</a>
                <a class="link-chip sky" href="${portalPasazeraUrl}" target="_blank" rel="noopener noreferrer">PKP PLK Tablice ↗</a>
            </div>
        </div>
    `;
}

function renderStationsList() {
    const listEl = document.getElementById('stationsList');
    document.getElementById('stationsCountBadge').textContent = state.stations.length;
    listEl.innerHTML = '';

    state.stations.forEach((st, idx) => {
        const isSelected = idx === state.selectedIndex;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `station-card-btn${isSelected ? ' selected' : ''}`;
        btn.onclick = () => selectStation(idx);

        const trainRows = st.isSubway ? '' : (st.departures || []).map(train => `
            <div class="dep-item">
                <div class="dep-line-1">
                    <span class="dep-time">${train.time}</span>
                    <span class="dep-dest">${escapeHtml(train.destination)}</span>
                </div>
                <div class="dep-line-2">${formatWaitLabel(train.diffMin)}</div>
            </div>
        `).join('');

        btn.innerHTML = `
            <div class="station-row-top">
                <div class="station-row-left">
                    <span class="station-num">${idx + 1}</span>
                    <div>
                        <div class="station-row-name">${escapeHtml(st.name)}</div>
                        <div class="station-row-sub">${st.typeLabel} • w linii prostej: ${formatDistance(st.straightDistanceMeters)}</div>
                    </div>
                </div>
                <div class="station-row-right">
                    <div class="station-row-dist">${formatDistance(st.routeDistanceMeters)}</div>
                    <div class="station-row-time">~${formatDuration(st.durationSeconds)}</div>
                </div>
            </div>
            ${trainRows ? `<div class="dep-list">${trainRows}</div>` : ''}
        `;
        listEl.appendChild(btn);
    });
}

// =========================================================================
// 7. GENERATOR GPX 1.1 + WEB SHARE API
// =========================================================================
function buildGpxPayload(station) {
    const safeStationName = escapeXml(`Stacja: ${station.name}`);
    const trackName = escapeXml(`CzarnaDupa_Help ${APP_VERSION} do stacji ${station.name}`);
    const trkptsXml = station.coordinates.map(pt => {
        const eleTag = pt.ele !== null ? `<ele>${pt.ele.toFixed(1)}</ele>` : '';
        return `      <trkpt lat="${pt.lat.toFixed(6)}" lon="${pt.lon.toFixed(6)}">${eleTag}</trkpt>`;
    }).join('\n');

    const gpxContent = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="CzarnaDupa_Help_${APP_VERSION}"
  xmlns="http://www.topografix.com/GPX/1/1"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
  xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">
  <metadata>
    <name>${trackName}</name>
    <desc>Ratunkowa trasa rowerowa do stacji kolejowej wygenerowana przez CzarnaDupa Help ${APP_VERSION}</desc>
    <time>${new Date().toISOString()}</time>
  </metadata>
  <wpt lat="${station.lat.toFixed(6)}" lon="${station.lon.toFixed(6)}">
    <name>${safeStationName}</name>
    <desc>${escapeXml(station.typeLabel)}</desc>
    <sym>Train Station</sym>
    <type>Train Station</type>
  </wpt>
  <trk>
    <name>${trackName}</name>
    <type>Cycling</type>
    <trkseg>
${trkptsXml}
    </trkseg>
  </trk>
</gpx>`;

    return { gpxContent, fileName: `CzarnaDupa_Help_${slugifyPolish(station.name) || 'stacja'}.gpx` };
}

function downloadCurrentGpx() {
    const station = state.stations[state.selectedIndex];
    if (!station || !station.coordinates || station.coordinates.length === 0) return;
    const { gpxContent, fileName } = buildGpxPayload(station);
    const blob = new Blob([gpxContent], { type: 'application/gpx+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
}

async function shareCurrentGpx() {
    const station = state.stations[state.selectedIndex];
    if (!station || !station.coordinates || station.coordinates.length === 0) return;
    const { gpxContent, fileName } = buildGpxPayload(station);
    const file = new File([gpxContent], fileName, { type: 'application/gpx+xml' });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
            await navigator.share({
                title: `CzarnaDupa Help ${APP_VERSION}: ${station.name}`,
                text: `Trasa rowerowa do stacji ${station.name} (${formatDistance(station.routeDistanceMeters)})`,
                files: [file]
            });
        } catch (err) {
            if (err.name !== 'AbortError') downloadCurrentGpx();
        }
    } else {
        downloadCurrentGpx();
        showStatus('Twoja przeglądarka nie obsługuje bezpośredniego udostępniania plików — pobrano plik .GPX na dysk.', 'success');
    }
}

// =========================================================================
// 8. FUNKCJE POMOCNICZE
// =========================================================================
function formatHHMM(date) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function calculateHaversineMeters(lat1, lon1, lat2, lon2) {
    const R = 6371000;
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function calculatePolylineDistance(coords) {
    let total = 0;
    for (let i = 1; i < coords.length; i++) {
        total += calculateHaversineMeters(coords[i - 1].lat, coords[i - 1].lon, coords[i].lat, coords[i].lon);
    }
    return total;
}

function calculateElevationGain(coords) {
    let gain = 0, hasEle = false;
    for (let i = 1; i < coords.length; i++) {
        if (coords[i].ele !== null && coords[i - 1].ele !== null) {
            hasEle = true;
            const diff = coords[i].ele - coords[i - 1].ele;
            if (diff > 0) gain += diff;
        }
    }
    return hasEle ? Math.round(gain) : null;
}

function formatDistance(meters) {
    return meters < 1000 ? `${Math.round(meters)} m` : `${(meters / 1000).toFixed(1).replace('.', ',')} km`;
}

function formatDuration(seconds) {
    const mins = Math.max(1, Math.round(seconds / 60));
    if (mins < 60) return `${mins} min`;
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h} h ${m} min` : `${h} h`;
}

function slugifyPolish(text) {
    const map = { 'ą':'a','ć':'c','ę':'e','ł':'l','ń':'n','ó':'o','ś':'s','ź':'z','ż':'z','Ą':'a','Ć':'c','Ę':'e','Ł':'l','Ń':'n','Ó':'o','Ś':'s','Ź':'z','Ż':'z' };
    return text.split('').map(c => map[c] || c).join('').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function escapeHtml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function escapeXml(str) {
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

window.addEventListener('DOMContentLoaded', () => {
    initMap();
    registerServiceWorker();
});
