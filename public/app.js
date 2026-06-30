/* =========================================================
   Territory Marker — client (auth + live location + API)
   ========================================================= */

let CONFIG = { points: { poop: 5, urine: 2, vomit: 7 }, dailyLimits: { poop: 4, urine: 10, vomit: 3 } };
const EMOJI = { poop: "💩", urine: "💧", vomit: "🤮" };
const LABEL = { poop: "Poop", urine: "Urine", vomit: "Vomit" };
const CELL_LAT_DEG = 5 / 111320;

let user = null;            // username, from the server (cookie session)
let cells = {};
let remaining = {};
let pendingType = null;
let pendingPhoto = null;

/* ---------- API ---------- */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    headers: opts.body ? { "Content-Type": "application/json" } : undefined,
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/* ---------- Grid math (mirrors the server) ---------- */
function cellIdFor(lat, lng) {
  const latIdx = Math.floor(lat / CELL_LAT_DEG);
  const centerLat = (latIdx + 0.5) * CELL_LAT_DEG;
  const cellLngDeg = 5 / (111320 * Math.cos((centerLat * Math.PI) / 180));
  const lngIdx = Math.floor(lng / cellLngDeg);
  return `${latIdx}:${lngIdx}`;
}
function cellBounds(id) {
  const [latIdx, lngIdx] = id.split(":").map(Number);
  const south = latIdx * CELL_LAT_DEG;
  const north = south + CELL_LAT_DEG;
  const centerLat = (latIdx + 0.5) * CELL_LAT_DEG;
  const cellLngDeg = 5 / (111320 * Math.cos((centerLat * Math.PI) / 180));
  const west = lngIdx * cellLngDeg;
  const east = west + cellLngDeg;
  return [[south, west], [north, east]];
}
function cellCenter(id) {
  const b = cellBounds(id);
  return [(b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2];
}

/* ---------- Ownership ---------- */
function tally(cell) {
  const totals = {}, counts = {};
  for (const d of cell.deposits) {
    totals[d.user] = (totals[d.user] || 0) + d.points;
    counts[d.type] = (counts[d.type] || 0) + 1;
  }
  let owner = null, best = -1;
  for (const [u, p] of Object.entries(totals)) if (p > best) { best = p; owner = u; }
  let domType = "poop", domN = -1;
  for (const [t, n] of Object.entries(counts)) if (n > domN) { domN = n; domType = t; }
  return { owner, ownerPoints: best, totals, domType };
}

const PALETTE = ["#ff5d5d","#ffb020","#34d399","#60a5fa","#c084fc","#f472b6","#22d3ee","#a3e635","#fb923c","#e879f9"];
function colorFor(name) {
  let h = 0;
  for (let i = 0; i < (name || "").length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

/* =========================================================
   Map
   ========================================================= */
const map = L.map("map", { zoomControl: true }).setView([20, 0], 3);
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 22, attribution: "&copy; OpenStreetMap contributors"
}).addTo(map);

const cellLayer = L.layerGroup().addTo(map);
let claimPin = null;
let selectedRect = null;
let selectedCellId = null;

async function refreshCells() {
  const { ok, data } = await api("/api/cells");
  if (ok) { cells = data.cells || {}; renderCells(); }
}
function renderCells() {
  cellLayer.clearLayers();
  for (const [id, cell] of Object.entries(cells)) {
    if (!cell.deposits.length) continue;
    const { owner, ownerPoints, domType } = tally(cell);
    const color = colorFor(owner);
    const rect = L.rectangle(cellBounds(id), { color, weight: 2, fillColor: color, fillOpacity: 0.35 }).addTo(cellLayer);
    attachPopup(rect, id, cell, owner, ownerPoints);
    const icon = L.divIcon({ className: "cell-marker", html: EMOJI[domType], iconSize: [24, 24] });
    const m = L.marker(cellCenter(id), { icon }).addTo(cellLayer);
    attachPopup(m, id, cell, owner, ownerPoints);
  }
}
function attachPopup(layer, id, cell, owner, ownerPoints) {
  const rows = Object.entries(tally(cell).totals)
    .sort((a, b) => b[1] - a[1])
    .map(([u, p]) => `<div class="row"><span>${u === owner ? "👑 " : ""}${escapeHtml(u)}</span><b>${p} pts</b></div>`)
    .join("");
  const byType = ["poop","urine","vomit"]
    .map(t => `${EMOJI[t]} ${cell.deposits.filter(d => d.type === t).length}`).join(" &nbsp; ");
  const lastPhoto = [...cell.deposits].reverse().find(d => d.hasPhoto);
  const imgSlot = lastPhoto ? `<img data-photo="${lastPhoto.id}" alt="proof"/>` : "";
  layer.bindPopup(`<div class="popup">
      <h4>Owned by ${escapeHtml(owner)} <span style="color:var(--muted)">(${ownerPoints} pts)</span></h4>
      <div class="row" style="color:var(--muted)">${byType}</div>
      <hr style="border-color:var(--line);opacity:.4"/>
      ${rows}${imgSlot}
    </div>`, { maxWidth: 260 });
  layer.on("popupopen", async (e) => {
    const img = e.popup.getElement().querySelector("img[data-photo]");
    if (img && !img.src) {
      const { ok, data } = await api(`/api/photo/${img.dataset.photo}`);
      if (ok && data.photo) img.src = data.photo;
    }
  });
}

/* =========================================================
   Live "you are here" dot (Google-Maps style) + claim pin
   ========================================================= */
let meMarker = null;
let accuracyCircle = null;
let watchId = null;
let hasCentredOnce = false;

function startLocationWatch() {
  if (!navigator.geolocation) { flash("Geolocation not supported by this browser"); return; }
  if (!window.isSecureContext && location.hostname !== "localhost") {
    flash("Location needs HTTPS — it'll work once deployed. Tap the map to drop a pin meanwhile.");
  }
  if (watchId !== null) return;
  watchId = navigator.geolocation.watchPosition(onPosition, onPositionError, {
    enableHighAccuracy: true, maximumAge: 5000, timeout: 15000,
  });
}
function onPosition(pos) {
  const { latitude: lat, longitude: lng, accuracy } = pos.coords;
  const icon = L.divIcon({ className: "", html: `<div class="me-pulse"></div><div class="me-dot"></div>`, iconSize: [18, 18], iconAnchor: [9, 9] });
  if (!meMarker) {
    meMarker = L.marker([lat, lng], { icon, interactive: false, zIndexOffset: 1000 }).addTo(map);
    accuracyCircle = L.circle([lat, lng], { radius: accuracy, color: "#2b8cff", weight: 1, fillColor: "#2b8cff", fillOpacity: 0.08 }).addTo(map);
  } else {
    meMarker.setLatLng([lat, lng]);
    accuracyCircle.setLatLng([lat, lng]).setRadius(accuracy);
  }
  if (!hasCentredOnce) {
    hasCentredOnce = true;
    map.setView([lat, lng], 19);
    if (!claimPin) placePin(lat, lng, false); // drop the claim pin at first fix
  }
}
function onPositionError(err) {
  if (err.code === 1) flash("Location permission denied — tap the map to drop a pin instead.");
  else flash("Couldn't get your location — tap the map to drop a pin instead.");
}

/* =========================================================
   The draggable claim pin
   ========================================================= */
function placePin(lat, lng, openPanel = true) {
  if (!user) { openAuth(); return; }
  const icon = L.divIcon({ className: "claim-pin", html: "📍", iconSize: [30, 30], iconAnchor: [15, 30] });
  if (!claimPin) {
    claimPin = L.marker([lat, lng], { icon, draggable: true }).addTo(map);
    claimPin.on("drag", () => updateSelection(claimPin.getLatLng()));
    claimPin.on("dragend", () => updateSelection(claimPin.getLatLng()));
  } else {
    claimPin.setLatLng([lat, lng]);
  }
  updateSelection({ lat, lng });
  if (openPanel) { show("claimPanel"); hide("boardPanel"); }
}
function updateSelection({ lat, lng }) {
  selectedCellId = cellIdFor(lat, lng);
  if (selectedRect) selectedRect.remove();
  selectedRect = L.rectangle(cellBounds(selectedCellId), {
    color: "#ffffff", weight: 2, dashArray: "6 4", fillOpacity: 0.08
  }).addTo(map);
  $("#claimCoords").textContent = `📍 ${lat.toFixed(5)}, ${lng.toFixed(5)}`;
}
map.on("click", (e) => placePin(e.latlng.lat, e.latlng.lng));

/* ---------- Claim panel ---------- */
document.querySelectorAll(".type").forEach(btn => {
  btn.addEventListener("click", () => {
    if (btn.classList.contains("disabled")) { flash(`No ${btn.dataset.type} left today`); return; }
    document.querySelectorAll(".type").forEach(b => b.classList.remove("sel"));
    btn.classList.add("sel");
    pendingType = btn.dataset.type;
    $("#submitClaim").disabled = false;
  });
});
$("#photoInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  pendingPhoto = await shrinkImage(file);
  $("#photoPreview").src = pendingPhoto;
  $("#photoPreview").classList.remove("hidden");
});
$("#submitClaim").addEventListener("click", async () => {
  if (!claimPin || !pendingType) return;
  const { lat, lng } = claimPin.getLatLng();
  $("#submitClaim").disabled = true;
  const { ok, status, data } = await api("/api/deposit", {
    method: "POST",
    body: JSON.stringify({ lat, lng, type: pendingType, photo: pendingPhoto }),
  });
  if (!ok) {
    flash(data.error || "Something went wrong");
    if (status === 401) openAuth();
    if (status === 429 && data.remaining) { remaining = data.remaining; updateTypeButtons(); }
    return;
  }
  remaining = data.remaining;
  flash(`${EMOJI[pendingType]} ${LABEL[pendingType]} marked! +${CONFIG.points[pendingType]} pts`);
  pendingType = null; pendingPhoto = null;
  document.querySelectorAll(".type").forEach(b => b.classList.remove("sel"));
  $("#photoPreview").classList.add("hidden");
  $("#photoInput").value = "";
  updateTypeButtons();
  await refreshCells();
  if (!$("#boardPanel").classList.contains("hidden")) await loadBoard();
});

/* ---------- Daily limits ---------- */
async function refreshQuota() {
  if (!user) return;
  const { ok, data } = await api("/api/quota");
  if (ok) { remaining = data.remaining; updateTypeButtons(); }
}
function updateTypeButtons() {
  document.querySelectorAll(".type").forEach(btn => {
    const t = btn.dataset.type;
    const left = remaining[t] ?? CONFIG.dailyLimits[t];
    btn.querySelector(".left").textContent = `${left} left`;
    const out = left <= 0;
    btn.classList.toggle("disabled", out);
    if (out && btn.classList.contains("sel")) {
      btn.classList.remove("sel"); pendingType = null; $("#submitClaim").disabled = true;
    }
  });
}

/* =========================================================
   Search (Nominatim)
   ========================================================= */
let searchTimer = null;
$("#searchInput").addEventListener("input", (e) => {
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  if (q.length < 3) { hide("searchResults"); return; }
  searchTimer = setTimeout(() => doSearch(q), 350);
});
$("#searchBtn").addEventListener("click", () => doSearch($("#searchInput").value.trim()));
$("#searchInput").addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(e.target.value.trim()); });
async function doSearch(q) {
  if (!q) return;
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=6&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, { headers: { "Accept-Language": "en" } });
    const list = await res.json();
    const ul = $("#searchResults");
    ul.innerHTML = "";
    if (!list.length) { ul.innerHTML = "<li class='muted'>No results</li>"; show("searchResults"); return; }
    list.forEach(r => {
      const li = document.createElement("li");
      li.textContent = r.display_name;
      li.addEventListener("click", () => {
        map.flyTo([+r.lat, +r.lon], 19);
        hide("searchResults");
        $("#searchInput").value = r.display_name.split(",")[0];
      });
      ul.appendChild(li);
    });
    show("searchResults");
  } catch (_) { flash("Search failed — check your connection"); }
}
document.addEventListener("click", (e) => { if (!e.target.closest(".search")) hide("searchResults"); });

/* ---------- Locate button: recentre on the live dot ---------- */
$("#locateBtn").addEventListener("click", () => {
  hasCentredOnce = false;       // allow re-centring on next fix
  startLocationWatch();
  if (meMarker) map.flyTo(meMarker.getLatLng(), 19);
});

/* =========================================================
   Leaderboard
   ========================================================= */
let boardSort = "squares";
let boardData = [];
async function loadBoard() {
  const { ok, data } = await api("/api/leaderboard");
  if (ok) boardData = data.leaderboard;
  renderBoard();
}
$("#boardBtn").addEventListener("click", async () => {
  hide("claimPanel");
  if ($("#boardPanel").classList.contains("hidden")) { await loadBoard(); show("boardPanel"); }
  else hide("boardPanel");
});
document.querySelectorAll(".tab").forEach(t => t.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach(x => x.classList.remove("active"));
  t.classList.add("active"); boardSort = t.dataset.sort; renderBoard();
}));
function renderBoard() {
  const rows = [...boardData].sort((a, b) =>
    boardSort === "squares" ? b.squares - a.squares || b.points - a.points
                            : b.points - a.points || b.squares - a.squares);
  const listEl = $("#boardList");
  listEl.innerHTML = rows.length ? "" : "<li class='muted'>No territory claimed yet. Be the first 💩</li>";
  rows.forEach((s, i) => {
    const li = document.createElement("li");
    if (user && s.name === user) li.classList.add("me");
    const medal = ["🥇","🥈","🥉"][i] || (i + 1);
    li.innerHTML = `
      <div class="rank">${medal}</div>
      <div class="who"><span class="dot" style="background:${colorFor(s.name)}"></span>${escapeHtml(s.name)}</div>
      <div class="stat"><b>${s.squares}</b> sq<br><span class="muted">${s.points} pts</span></div>`;
    listEl.appendChild(li);
  });
}

/* =========================================================
   Auth (login / register)
   ========================================================= */
let authMode = "login"; // or "register"
$("#meBtn").addEventListener("click", async () => {
  if (user) {
    await api("/api/logout", { method: "POST" });
    location.reload();
  } else { openAuth(); }
});
function openAuth() {
  authMode = "login";
  applyAuthMode();
  $("#authError").classList.add("hidden");
  show("authModal");
  $("#authUser").focus();
}
function applyAuthMode() {
  const reg = authMode === "register";
  $("#authTitle").textContent = reg ? "💩 Create your account" : "💩 Welcome — log in";
  $("#authSubmit").textContent = reg ? "Create account" : "Log in";
  $("#authSwitchText").textContent = reg ? "Already have an account?" : "New here?";
  $("#authSwitch").textContent = reg ? "Log in" : "Create an account";
}
$("#authSwitch").addEventListener("click", (e) => {
  e.preventDefault();
  authMode = authMode === "login" ? "register" : "login";
  applyAuthMode();
  $("#authError").classList.add("hidden");
});
$("#authPass").addEventListener("keydown", (e) => { if (e.key === "Enter") submitAuth(); });
$("#authSubmit").addEventListener("click", submitAuth);
async function submitAuth() {
  const username = $("#authUser").value.trim();
  const password = $("#authPass").value;
  if (!username || !password) return showAuthError("Enter a username and password");
  const { ok, data } = await api(`/api/${authMode}`, {
    method: "POST", body: JSON.stringify({ username, password }),
  });
  if (!ok) return showAuthError(data.error || "Something went wrong");
  user = data.username;
  hide("authModal");
  onLoggedIn();
}
function showAuthError(msg) { const el = $("#authError"); el.textContent = msg; el.classList.remove("hidden"); }

/* =========================================================
   Helpers
   ========================================================= */
function $(s) { return document.querySelector(s); }
function show(id) { $("#" + id).classList.remove("hidden"); }
function hide(id) { $("#" + id).classList.add("hidden"); }
document.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => hide(b.dataset.close)));
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;" }[c]));
}
let flashTimer = null;
function flash(msg) {
  let el = $("#flash");
  if (!el) {
    el = document.createElement("div");
    el.id = "flash";
    el.style.cssText = "position:absolute;z-index:3000;left:50%;top:18px;transform:translateX(-50%);" +
      "background:#1b1f29;color:#fff;padding:10px 16px;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.5);" +
      "font-size:14px;font-weight:600;transition:opacity .3s;text-align:center;max-width:90vw";
    document.body.appendChild(el);
  }
  el.textContent = msg; el.style.opacity = "1";
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => { el.style.opacity = "0"; }, 2800);
}
function shrinkImage(file) {
  return new Promise((resolve) => {
    const img = new Image(); const reader = new FileReader();
    reader.onload = () => { img.src = reader.result; };
    img.onload = () => {
      const max = 800; let { width, height } = img;
      if (width > max || height > max) { const r = Math.min(max / width, max / height); width = Math.round(width * r); height = Math.round(height * r); }
      const canvas = document.createElement("canvas");
      canvas.width = width; canvas.height = height;
      canvas.getContext("2d").drawImage(img, 0, 0, width, height);
      resolve(canvas.toDataURL("image/jpeg", 0.7));
    };
    reader.readAsDataURL(file);
  });
}

/* =========================================================
   Boot
   ========================================================= */
async function onLoggedIn() {
  $("#meName").textContent = user;
  $("#meBtn").title = "Log out";
  $("#meDot").style.background = colorFor(user);
  await refreshQuota();
  updateTypeButtons();
  startLocationWatch(); // asks permission, then shows the live blue dot
}
async function init() {
  const cfg = await api("/api/config");
  if (cfg.ok) CONFIG = cfg.data;
  await refreshCells();
  const me = await api("/api/me");
  if (me.ok) { user = me.data.username; await onLoggedIn(); }
  else { openAuth(); }
  setInterval(refreshCells, 12000);
}
init();
