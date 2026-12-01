const TOKEN_KEY = "luxe_token";
const token = localStorage.getItem(TOKEN_KEY);
const LOGIN_URL = "/admin-login.html";

if (!token) location.href = LOGIN_URL;

const $ = (id) => document.getElementById(id);

/* ---------- helpers ---------- */
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function api(url, options = {}) {
  let res;
  try {
    res = await fetch(url, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
        ...(options.headers || {}),
      },
    });
  } catch {
    throw new Error("সার্ভারের সাথে যোগাযোগ হচ্ছে না — সার্ভার চালু আছে কিনা দেখুন");
  }
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const html = typeof data === "string" && /^\s*</.test(data);
    throw new Error(html ? "সার্ভার এই অনুরোধ চিনছে না — সার্ভার রিস্টার্ট করুন" : (data && data.message) || "Request fail hoyeche");
  }
  return data;
}

function toast(text, type) {
  const el = $("toast");
  if (!el) return;
  el.textContent = text;
  el.className = "toast show " + (type || "");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("show"), 3000);
}

const fmtLimit = (n) => (n === 0 ? "∞" : Number(n || 0).toLocaleString("en-IN"));

/* ---------- session / guard ---------- */
(async function init() {
  let me;
  try {
    me = await api("/api/auth/me");
  } catch {
    localStorage.removeItem(TOKEN_KEY);
    location.href = LOGIN_URL;
    return;
  }

  $("uName").textContent = me.name;
  $("uEmail").textContent = me.email;
  $("avatar").textContent = (me.name || "A")[0].toUpperCase();

  if (me.role !== "superadmin") {
    document.body.innerHTML =
      '<div style="min-height:100vh;display:grid;place-items:center;text-align:center;padding:24px;">' +
      '<div><h1 style="font-size:28px;">403 — অনুমতি নেই</h1>' +
      '<p style="color:#98917f;margin:12px 0 24px;">এই পেজে শুধু Super Admin ঢুকতে পারবেন।<br>' +
      'এখন <strong style="color:#e8e2d5;">' + esc(me.email || me.name) + '</strong> (' + esc(me.role) + ') দিয়ে লগ-ইন করা আছে।</p>' +
      '<a id="switchSuperAdmin" href="' + LOGIN_URL + '" style="display:inline-block;padding:10px 20px;border:1px solid #d4af7a;border-radius:999px;color:#d4af7a;text-decoration:none;font-size:14px;">Super Admin দিয়ে লগ-ইন করুন</a>' +
      '<div style="margin-top:16px;"><a href="/dashboard.html" style="color:#98917f;font-size:13px;">← ড্যাশবোর্ডে ফিরুন</a></div></div>';
    document.getElementById("switchSuperAdmin").addEventListener("click", () => {
      localStorage.removeItem(TOKEN_KEY);
    });
    return;
  }

  await Promise.all([loadStats(), loadPlans(), loadFeatures(), loadStores(), loadSaas(), loadTheme(), loadLanding(), loadPayments(), loadBillingSettings(), loadGoogleDriveStatus(), loadAddonsAdmin()]);
})();

/* ---------- feature registry (same list the backend enforces) ---------- */
let features = [];
let featureByKey = {};
const FEATURE_GROUP_ORDER = ["core", "sales", "marketing", "operations", "advanced"];

async function loadFeatures() {
  try {
    features = await api("/api/admin/features");
    featureByKey = {};
    features.forEach((f) => (featureByKey[f.key] = f));
    ["planFeatures", "storeFeatures", "approveFeatures"].forEach((id) => {
      const el = $(id);
      if (el && !el._pickerReady) initPicker(el, planDefaultKeys(null));
    });
  } catch (e) {
    toast(e.message, "err");
  }
}

function pickerGroups() {
  return FEATURE_GROUP_ORDER.map((key) => ({
    key,
    name: (features.find((f) => f.group === key) || {}).groupBn || key,
    items: features.filter((f) => f.group === key),
  })).filter((g) => g.items.length);
}

function planDefaultKeys(plan) {
  return features
    .filter((f) => {
      const raw = plan && plan.features ? plan.features[f.key] : undefined;
      return raw === undefined || raw === null ? f.legacy === true : raw === true;
    })
    .map((f) => f.key);
}

function pickerHTML(selected) {
  const set = selected instanceof Set ? selected : new Set(selected || []);
  return pickerGroups()
    .map((g) => {
      const on = g.items.filter((f) => set.has(f.key)).length;
      return (
        '<div class="fp-group" data-group="' + esc(g.key) + '">' +
        '<div class="fp-head"><span class="n">' + esc(g.name) + '</span>' +
        '<span class="c" data-group-count>' + on + " / " + g.items.length + "</span></div>" +
        '<div class="fp-grid">' +
        g.items
          .map((f) => {
            const parent = f.requires && featureByKey[f.requires] ? featureByKey[f.requires].bn : "";
            return (
              '<label class="fp-item" data-fp-item="' + esc(f.key) + '">' +
              '<input type="checkbox" data-feature="' + esc(f.key) + '"' + (set.has(f.key) ? " checked" : "") + " />" +
              "<span>" + esc(f.bn) + "<small>" + esc(f.en) + "</small></span>" +
              (parent ? '<em title="আগে চালু করতে হবে">' + esc(parent) + " লাগবে</em>" : "") +
              "</label>"
            );
          })
          .join("") +
        "</div></div>"
      );
    })
    .join("");
}

function initPicker(el, selected) {
  el._pickerReady = true;
  el.innerHTML = pickerHTML(selected);
  const totalEl = $(el.id + "Total");

  const sync = () => {
    el.querySelectorAll(".fp-item").forEach((item) => {
      const def = featureByKey[item.dataset.fpItem];
      const cb = item.querySelector("input[data-feature]");
      let locked = false;
      if (def && def.requires) {
        const parent = el.querySelector('input[data-feature="' + def.requires + '"]');
        if (parent && !parent.checked) {
          if (cb.checked) cb.checked = false;
          locked = true;
        }
      }
      item.classList.toggle("off", locked);
      cb.disabled = locked;
    });
    el.querySelectorAll("[data-group]").forEach((g) => {
      const boxes = g.querySelectorAll("input[data-feature]");
      const on = Array.from(boxes).filter((c) => c.checked).length;
      const count = g.querySelector("[data-group-count]");
      if (count) count.textContent = on + " / " + boxes.length;
    });
    if (totalEl) {
      const on = el.querySelectorAll("input[data-feature]:checked").length;
      totalEl.textContent = on + " / " + features.length + " মডিউল চালু";
    }
  };

  el.addEventListener("change", sync);
  el.getSelected = () =>
    Array.from(el.querySelectorAll("input[data-feature]:checked")).map((c) => c.dataset.feature);
  el.setSelected = (keys) => {
    const set = new Set(keys || []);
    el.querySelectorAll("input[data-feature]").forEach((c) => {
      c.checked = set.has(c.dataset.feature);
    });
    sync();
  };
  sync();
  return el;
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-picker][data-pick]");
  if (!btn) return;
  const el = $(btn.dataset.picker);
  if (!el || !el.setSelected) return;
  const mode = btn.dataset.pick;
  if (mode === "all") el.setSelected(features.map((f) => f.key));
  else if (mode === "core") el.setSelected(features.filter((f) => f.group === "core").map((f) => f.key));
  else el.setSelected([]);
});

/* ---------- stats ---------- */
async function loadStats() {
  try {
    const s = await api("/api/admin/stats");
    $("stStores").textContent = s.stores;
    $("stUsers").textContent = s.users;
    $("stProducts").textContent = s.products;
    trashCount = Number(s.trashedStores) || 0;
    $("storeTrashBtn").textContent = storeView === "trashed" ? "← সক্রিয় দোকান" : "ট্র্যাশ (" + trashCount + ")";
  } catch (e) {
    toast(e.message, "err");
  }
}

/* ---------- plans ---------- */
let plans = [];

async function loadPlans() {
  try {
    plans = await api("/api/admin/plans");
    $("planCount").textContent = plans.length + " টি প্ল্যান";
    $("stPlans").textContent = plans.length;
    renderPlans();
  } catch (e) {
    toast(e.message, "err");
  }
}

function renderPlans() {
  const tbody = $("planBody");
  if (!plans.length) {
    tbody.innerHTML = '<tr><td colspan="6"><div class="empty">কোনো প্ল্যান নেই — "নতুন প্ল্যান" চাপুন</div></td></tr>';
    return;
  }

  tbody.innerHTML = plans
    .map((p) => {
      const limits = [
        "প্রোডাক্ট " + fmtLimit(p.limits?.products),
        "অর্ডার " + fmtLimit(p.limits?.orders),
        "স্টোরেজ " + fmtLimit(p.limits?.storageMB) + "MB",
        "স্টাফ " + fmtLimit(p.limits?.staffMembers),
      ].join(" · ");
      const trial = p.trialDays > 0 ? p.trialDays + " দিন" : "—";
      return `
      <tr>
        <td><div class="p-name">${esc(p.name)}</div><div class="muted" style="font-size:12px;">${esc(p.slug)}</div></td>
        <td style="color:var(--gold);font-weight:600;white-space:nowrap;">৳ ${Number(p.price || 0)}<span class="muted" style="font-weight:400;font-size:12px;"> /মাস</span></td>
        <td>${trial}</td>
        <td class="muted" style="font-size:12px;">${esc(limits)}</td>
        <td><span class="badge ${p.active ? "on" : "off"}">${p.active ? "সক্রিয়" : "নিষ্ক্রিয়"}</span></td>
        <td>
          <div class="row-actions">
            <button class="icon-btn edit" title="Edit" onclick="openPlanEdit('${p._id}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
            </button>
            <button class="icon-btn del" title="Delete" onclick="deletePlan('${p._id}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>
            </button>
          </div>
        </td>
      </tr>`;
    })
    .join("");
}

/* ---------- plan modal ---------- */
const overlay = $("modalOverlay");
let editingPlanId = null;

const PLAN_CYCLE_PREVIEW = [
  { label: "১ মাস", months: 1 },
  { label: "৩ মাস", months: 3 },
  { label: "৬ মাস", months: 6 },
  { label: "১ বছর", months: 12 },
  { label: "২ বছর", months: 24 },
];

function renderCyclePreview() {
  const el = $("planCyclePreview");
  if (!el) return;
  const monthly = Number($("fPrice").value) || 0;
  el.innerHTML =
    "মেয়াদভিত্তিক মোট: " +
    PLAN_CYCLE_PREVIEW.map(
      (c) => `<span>${c.label} <b>৳ ${(monthly * c.months).toLocaleString("en-IN")}</b></span>`
    ).join("");
}

function openPlanAdd() {
  editingPlanId = null;
  $("modalTitle").textContent = "নতুন প্ল্যান";
  $("planForm").reset();
  $("fPlanId").value = "";
  $("fActive").checked = true;
  $("planMsg").textContent = "";
  const picker = $("planFeatures");
  if (picker && picker.setSelected) picker.setSelected(planDefaultKeys(null));
  renderCyclePreview();
  overlay.classList.add("open");
  $("fPlanName").focus();
}

function openPlanEdit(id) {
  const p = plans.find((x) => x._id === id);
  if (!p) return;
  editingPlanId = id;
  $("modalTitle").textContent = "প্ল্যান এডিট — " + p.name;
  $("fPlanName").value = p.name || "";
  $("fPlanSlug").value = p.slug || "";
  $("fPrice").value = p.price || 0;
  $("fDuration").value = p.durationDays || 30;
  $("fTrial").value = p.trialDays || 0;
  $("fOrder").value = p.order || 0;
  $("fProducts").value = p.limits?.products ?? "";
  $("fOrders").value = p.limits?.orders ?? "";
  $("fStorage").value = p.limits?.storageMB ?? "";
  $("fStaff").value = p.limits?.staffMembers ?? "";
  // legacy plans predate the module keys and keep them on until saved explicitly
  const picker = $("planFeatures");
  if (picker && picker.setSelected) picker.setSelected(planDefaultKeys(p));
  $("fActive").checked = p.active !== false;
  $("planMsg").textContent = "";
  renderCyclePreview();
  overlay.classList.add("open");
}

function closePlanModal() {
  overlay.classList.remove("open");
}

$("addPlanBtn").addEventListener("click", openPlanAdd);
$("cancelPlanBtn").addEventListener("click", closePlanModal);
$("fPrice").addEventListener("input", renderCyclePreview);
overlay.addEventListener("click", (e) => { if (e.target === overlay) closePlanModal(); });

$("planForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("savePlanBtn");
  const msg = $("planMsg");

  const body = {
    name: $("fPlanName").value.trim(),
    slug: $("fPlanSlug").value.trim(),
    price: Number($("fPrice").value) || 0,
    durationDays: Number($("fDuration").value) || 30,
    trialDays: Number($("fTrial").value) || 0,
    order: Number($("fOrder").value) || 0,
    limits: {
      products: Number($("fProducts").value) || 0,
      orders: Number($("fOrders").value) || 0,
      storageMB: Number($("fStorage").value) || 0,
      staffMembers: Number($("fStaff").value) || 0,
    },
    features: Object.fromEntries(
      features.map((f) => [f.key, $("planFeatures").getSelected().includes(f.key)])
    ),
    active: $("fActive").checked,
  };
  if (!body.name) { msg.textContent = "প্ল্যানের নাম লিখুন"; msg.className = "msg err"; return; }
  if (!features.length) { msg.textContent = "ফিচার লিস্ট লোড হয়নি — পেজ রিফ্রেশ করুন"; msg.className = "msg err"; return; }

  btn.disabled = true;
  btn.textContent = "সেভ হচ্ছে...";
  try {
    if (editingPlanId) {
      await api("/api/plans/" + editingPlanId, { method: "PUT", body: JSON.stringify(body) });
      toast("প্ল্যান আপডেট হয়েছে", "ok");
    } else {
      await api("/api/plans", { method: "POST", body: JSON.stringify(body) });
      toast("নতুন প্ল্যান তৈরি হয়েছে", "ok");
    }
    closePlanModal();
    await loadPlans();
  } catch (err) {
    msg.textContent = err.message;
    msg.className = "msg err";
  } finally {
    btn.disabled = false;
    btn.textContent = "সেভ করুন";
  }
});

async function deletePlan(id) {
  if (!confirm("এই প্ল্যানটি ডিলিট করবেন? এটা ফেরত আসবে না।")) return;
  try {
    await api("/api/plans/" + id, { method: "DELETE" });
    toast("প্ল্যান ডিলিট হয়েছে", "ok");
    await loadPlans();
  } catch (e) {
    toast(e.message, "err");
  }
}

/* ---------- stores ---------- */
let stores = [];
let storeView = "active";
let trashCount = 0;

function renderStoreChrome() {
  const trashed = storeView === "trashed";
  $("storeTitle").textContent = trashed ? "ট্র্যাশ" : "সব দোকান";
  $("storeCount").textContent = stores.length + " টি দোকান" + (trashed ? " ট্র্যাশে" : "");
  $("storeTrashBtn").textContent = trashed ? "← সক্রিয় দোকান" : "ট্র্যাশ (" + trashCount + ")";
  $("storeTrashBtn").classList.toggle("on", trashed);
  $("addStoreBtn").style.display = trashed ? "none" : "";
  $("storeHead").innerHTML = trashed
    ? "<tr><th>দোকান</th><th>মালিক</th><th>ট্র্যাশ হয়েছে</th><th>অ্যাকশন</th></tr>"
    : "<tr><th>দোকান</th><th>মালিক</th><th>বর্তমান প্ল্যান</th><th>পেমেন্ট</th><th>প্ল্যান বদলান</th></tr>";
}

async function loadStores() {
  try {
    const url = "/api/admin/stores" + (storeView === "trashed" ? "?status=trashed" : "");
    stores = await api(url);
    renderStoreChrome();
    renderStores();
  } catch (e) {
    toast(e.message, "err");
  }
}

function bnShortDate(value) {
  if (!value) return "—";
  return new Date(value).toLocaleDateString("bn-BD", { day: "numeric", month: "short", year: "numeric" });
}

function storeIsBanned(s) {
  return Boolean(s && (s.status === "suspended" || (s.billing && s.billing.status === "suspended")));
}

function renderStores() {
  const tbody = $("storeBody");
  if (!stores.length) {
    const msg = storeView === "trashed" ? "ট্র্যাশ খালি" : "কোনো দোকান নেই";
    tbody.innerHTML = '<tr><td colspan="' + (storeView === "trashed" ? 4 : 5) + '"><div class="empty">' + msg + "</div></td></tr>";
    return;
  }

  tbody.innerHTML = stores
    .map((s) => {
      const owner = s.owner ? s.owner.name + " · " + s.owner.email : "—";
      const shop = `<div class="p-name">${esc(s.name)}</div><div class="muted" style="font-size:12px;">/${esc(s.slug)}</div>`;

      if (storeView === "trashed") {
        const when = s.deletedAt ? new Date(s.deletedAt).toLocaleDateString("bn-BD", { day: "numeric", month: "short", year: "numeric" }) : "—";
        return `
        <tr>
          <td>${shop}</td>
          <td class="muted" style="font-size:12px;">${esc(owner)}</td>
          <td><span class="badge off">${esc(when)}</span></td>
          <td>
            <div class="row-actions">
              <button class="icon-btn edit" title="পুনরুদ্ধার" onclick="restoreStore('${s._id}')">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>
              </button>
              <button class="icon-btn del" title="স্থায়ীভাবে মুছুন" onclick="openPurgeStore('${s._id}')">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>
              </button>
            </div>
          </td>
        </tr>`;
      }

      const current = s.plan && typeof s.plan === "object" ? s.plan.slug : (s.plan || "");
      const planLabel = s.plan && typeof s.plan === "object" ? (s.plan.name || s.plan.slug) : s.plan;
      const opts = plans
        .map((p) => `<option value="${esc(p.slug)}" ${p.slug === current ? "selected" : ""}>${esc(p.name)}</option>`)
        .join("");
      const mods = s.access && s.access.features
        ? Object.values(s.access.features).filter(Boolean).length
        : 0;
      const bl = s.billing || null;
      const banned = storeIsBanned(s);
      const overdue = !banned && bl && bl.banDate && new Date(bl.banDate).getTime() < Date.now();
      const payBadge = !bl
        ? '<span class="badge off">—</span>'
        : banned
        ? '<span class="badge ban">ব্যানড</span>'
        : overdue
        ? '<span class="badge due">ডেডলাইন পার</span>'
        : '<span class="badge on">স্বাভাবিক</span>';
      const dueText = bl && bl.dueDate ? "ডিউ " + bnShortDate(bl.dueDate) : "ডিউ ঠিক হয়নি";
      const banText = bl && bl.banDate ? "ব্যান " + bnShortDate(bl.banDate) : "";
      return `
      <tr>
        <td>${shop}</td>
        <td class="muted" style="font-size:12px;">${esc(owner)}</td>
        <td>${planLabel ? '<span class="badge on">' + esc(planLabel) + "</span>" : '<span class="badge off">—</span>'}
          <div class="muted" style="font-size:11px;margin-top:4px;">${mods} মডিউল</div></td>
        <td>${payBadge}
          <div class="muted" style="font-size:11px;margin-top:4px;">${esc(dueText)}</div>
          ${banText ? '<div class="muted" style="font-size:11px;">' + esc(banText) + "</div>" : ""}</td>
        <td>
          <div class="row-actions">
            <button class="icon-btn edit" title="পেমেন্ট ডেডলাইন ও ব্যান" onclick="openStoreBilling('${s._id}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 9h18M8 3v4M16 3v4"/></svg>
            </button>
            ${banned
              ? `<button class="icon-btn edit" title="আনব্যান করুন" onclick="unbanStore('${s._id}')">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/></svg>
                </button>`
              : `<button class="icon-btn del" title="ব্যান করুন" onclick="banStore('${s._id}')">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>
                </button>`}
            <select class="plan-select" data-store="${s._id}">${opts}</select>
            <button class="icon-btn edit" title="বদলান" onclick="changeStorePlan('${s._id}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
            </button>
            <button class="icon-btn" title="ফিচার অ্যাক্সেস" onclick="openStoreAccess('${s._id}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2L20 3"/><path d="M16 7l3 3"/><path d="M18.5 4.5l2 2"/></svg>
            </button>
            <a class="icon-btn" title="এই দোকানের Store Settings" href="/settings.html?store=${encodeURIComponent(s.slug)}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09a1.7 1.7 0 0 0-1.11-1.55 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 8.89a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 8.96 4.5a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.7 1.7 0 0 0-.34 1.87V9a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z"/></svg>
            </a>
            <button class="icon-btn del" title="ট্র্যাশে ফেলুন" onclick="openTrashStore('${s._id}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>
            </button>
          </div>
        </td>
      </tr>`;
    })
    .join("");
}

/* ---------- trash / restore / permanent delete ---------- */
const storeActionOverlay = $("storeActionOverlay");
let storeAction = null;

function openStoreAction({ id, mode, title, sub, submitLabel, confirmSlug }) {
  storeAction = { id, mode, confirmSlug: confirmSlug || "" };
  $("storeActionTitle").textContent = title;
  $("storeActionSub").textContent = sub;
  $("storeActionMsg").textContent = "";
  $("storeActionConfirmField").style.display = confirmSlug ? "" : "none";
  $("storeActionConfirmWord").textContent = confirmSlug || "";
  $("storeActionConfirmInput").value = "";
  const btn = $("storeActionSubmit");
  btn.textContent = submitLabel;
  btn.disabled = false;
  storeActionOverlay.classList.add("open");
  if (confirmSlug) $("storeActionConfirmInput").focus();
}

function closeStoreAction() {
  storeActionOverlay.classList.remove("open");
  storeAction = null;
}

function openTrashStore(id) {
  const s = stores.find((row) => row._id === id);
  if (!s) return;
  openStoreAction({
    id,
    mode: "trash",
    title: "ট্র্যাশে ফেলুন",
    sub: `"${s.name}" (/${s.slug}) ট্র্যাশে গেলে দোকান ও স্টোরফ্রন্ট বন্ধ হয়ে যাবে। ডেটা মুছবে না — ট্র্যাশ থেকে যেকোনো সময় পুনরুদ্ধার করা যাবে।`,
    submitLabel: "ট্র্যাশে ফেলুন",
  });
}

function openPurgeStore(id) {
  const s = stores.find((row) => row._id === id);
  if (!s) return;
  openStoreAction({
    id,
    mode: "purge",
    title: "স্থায়ীভাবে মুছুন",
    sub: `"${s.name}" (/${s.slug}) এর সব প্রোডাক্ট, অর্ডার, কাস্টমার, সেটিংস স্থায়ীভাবে মুছে যাবে। এটি ফেরানো যাবে না — নিশ্চিত হলে নিচে "${s.slug}" লিখুন।`,
    submitLabel: "স্থায়ীভাবে মুছুন",
    confirmSlug: s.slug,
  });
}

$("storeActionCancel").addEventListener("click", closeStoreAction);
$("storeActionConfirmInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    $("storeActionSubmit").click();
  }
});
storeActionOverlay.addEventListener("click", (e) => {
  if (e.target === storeActionOverlay) closeStoreAction();
});

$("storeActionSubmit").addEventListener("click", async () => {
  if (!storeAction) return;
  const { id, mode, confirmSlug } = storeAction;
  const msg = $("storeActionMsg");
  const btn = $("storeActionSubmit");
  msg.textContent = "";
  if (mode === "purge") {
    if ($("storeActionConfirmInput").value.trim().toLowerCase() !== confirmSlug.toLowerCase()) {
      msg.textContent = "নাম মেলেনি — ঠিক \"" + confirmSlug + "\" লিখুন";
      msg.className = "msg err";
      return;
    }
  }
  btn.disabled = true;
  try {
    if (mode === "trash") {
      await api("/api/admin/stores/" + id + "/trash", { method: "POST" });
      toast("দোকান ট্র্যাশে গেছে", "ok");
    } else {
      await api("/api/admin/stores/" + id, { method: "DELETE" });
      toast("দোকান স্থায়ীভাবে মুছে গেছে", "ok");
    }
    closeStoreAction();
    await Promise.all([loadStores(), loadStats()]);
  } catch (e) {
    msg.textContent = e.message;
    msg.className = "msg err";
  } finally {
    btn.disabled = false;
  }
});

async function restoreStore(id) {
  try {
    await api("/api/admin/stores/" + id + "/restore", { method: "POST" });
    toast("দোকান পুনরুদ্ধার হয়েছে", "ok");
    await Promise.all([loadStores(), loadStats()]);
  } catch (e) {
    toast(e.message, "err");
  }
}

$("storeTrashBtn").addEventListener("click", async () => {
  storeView = storeView === "trashed" ? "active" : "trashed";
  await loadStores();
});

async function changeStorePlan(storeId) {
  const sel = document.querySelector(`.plan-select[data-store="${storeId}"]`);
  if (!sel) return;
  try {
    await api("/api/admin/stores/" + storeId + "/plan", {
      method: "PUT",
      body: JSON.stringify({ planSlug: sel.value }),
    });
    toast("দোকানের প্ল্যান বদলেছে", "ok");
    await loadStores();
  } catch (e) {
    toast(e.message, "err");
  }
}

/* ---------- per-store payment deadline / ban ---------- */
let billingPolicy = { autoBan: false, defaultGraceDays: 7 };
const billingOverlay = $("billingOverlay");
let billingStoreId = null;

function toDateInput(value) {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() + "-" + m + "-" + day;
}

function graceOrDefault(raw) {
  if (raw !== "" && raw !== null && raw !== undefined && Number.isFinite(Number(raw))) {
    return Math.max(0, Math.min(90, Math.round(Number(raw))));
  }
  const fallback = Number(billingPolicy.defaultGraceDays);
  return Number.isFinite(fallback) ? fallback : 7;
}

function updateBanPreview() {
  const el = $("blBanDate");
  if (!el) return;
  const dueInput = $("blDueDate").value;
  if (!dueInput) {
    el.textContent = "ডিউ তারিখ দিন — তখনই গ্রেসসহ ব্যানের দিন হিসাব হবে।";
    el.className = "bl-ban-date";
    return;
  }
  const due = new Date(dueInput + "T00:00:00");
  const grace = graceOrDefault($("blGraceDays").value.trim());
  const ban = new Date(due.getTime() + grace * 86400000);
  const isDefault = $("blGraceDays").value.trim() === "";
  el.textContent = "ডেডলাইন: " + bnShortDate(ban) + " — এই দিন পার হলে ব্যান হবে" + (isDefault ? " (প্ল্যাটফর্ম ডিফল্ট " + grace + " দিন)" : "");
  el.className = "bl-ban-date" + (ban.getTime() < Date.now() ? " hot" : "");
}

function openStoreBilling(id) {
  const s = stores.find((row) => row._id === id);
  if (!s) return;
  billingStoreId = id;
  const bl = s.billing || {};
  const banned = storeIsBanned(s);
  $("blStoreName").textContent = s.name + " (/" + s.slug + ")";
  const reason =
    bl.suspendReason === "manual"
      ? "সুপার অ্যাডমিনের ব্যান"
      : bl.suspendReason === "payment"
      ? "ডেডলাইন পার হওয়ায় অটো ব্যান"
      : "ব্যানড";
  $("blStatusLine").textContent = banned
    ? "অবস্থা: " + reason + (bl.suspendedAt ? " — " + bnShortDate(bl.suspendedAt) : "")
    : "অবস্থা: " +
      (!s.billing
        ? "সাবস্ক্রিপশন নেই"
        : bl.status === "past_due"
        ? "বকেয়া (past due)"
        : bl.status === "trial"
        ? "ট্রায়াল"
        : "সক্রিয়");
  $("blDueDate").value = toDateInput(bl.dueDate);
  $("blGraceDays").value = bl.graceIsOverride ? bl.graceDays : "";
  $("blGraceDays").placeholder = "ডিফল্ট " + graceOrDefault(null) + " দিন";
  $("blNote").value = "";
  $("blMsg").textContent = "";
  $("blMsg").className = "msg";
  $("blBanBtn").textContent = banned ? "আনব্যান করুন" : "এখনই ব্যান করুন";
  $("blBanBtn").dataset.mode = banned ? "unban" : "ban";
  updateBanPreview();
  billingOverlay.classList.add("open");
}

function closeStoreBilling() {
  billingOverlay.classList.remove("open");
  billingStoreId = null;
}

function syncStoreBilling(id, data) {
  const s = stores.find((row) => row._id === id);
  if (!s) return;
  if (data && data.billing) s.billing = data.billing;
  if (data && data.store && data.store.status) s.status = data.store.status;
  else if (data && data.billing && data.billing.status === "suspended") s.status = "suspended";
  else if (data && data.billing && data.billing.status === "active") s.status = "active";
  renderStores();
}

async function banStore(id) {
  if (!confirm("এই দোকান ব্যান করবেন? দোকানফ্রন্ট ও মালিকের অ্যাডমিন বন্ধ হয়ে যাবে।")) return;
  try {
    const data = await api("/api/admin/stores/" + id + "/ban", { method: "POST", body: JSON.stringify({}) });
    syncStoreBilling(id, data);
    toast(data.message || "দোকান ব্যান করা হয়েছে", "ok");
  } catch (e) {
    toast(e.message, "err");
  }
}

async function unbanStore(id) {
  if (!confirm("দোকানটি আবার চালু করবেন? দোকানফ্রন্ট ও অ্যাডমিন আবার কাজ করবে।")) return;
  try {
    const data = await api("/api/admin/stores/" + id + "/unban", { method: "POST", body: JSON.stringify({}) });
    syncStoreBilling(id, data);
    toast(data.message || "দোকান আবার চালু হয়েছে", "ok");
  } catch (e) {
    toast(e.message, "err");
  }
}

$("blDueDate").addEventListener("change", updateBanPreview);
$("blGraceDays").addEventListener("input", updateBanPreview);
$("blCancelBtn").addEventListener("click", closeStoreBilling);
billingOverlay.addEventListener("click", (e) => {
  if (e.target === billingOverlay) closeStoreBilling();
});

$("blSaveBtn").addEventListener("click", async () => {
  if (!billingStoreId) return;
  const btn = $("blSaveBtn");
  const graceRaw = $("blGraceDays").value.trim();
  btn.disabled = true;
  try {
    const data = await api("/api/admin/stores/" + billingStoreId + "/billing", {
      method: "PUT",
      body: JSON.stringify({
        dueDate: $("blDueDate").value || null,
        graceDays: graceRaw === "" ? null : Number(graceRaw),
        note: $("blNote").value.trim(),
      }),
    });
    syncStoreBilling(billingStoreId, data);
    toast(data.message || "পেমেন্টের তারিখ সেভ হয়েছে", "ok");
    closeStoreBilling();
  } catch (e) {
    $("blMsg").textContent = e.message;
    $("blMsg").className = "msg err";
  } finally {
    btn.disabled = false;
  }
});

$("blBanBtn").addEventListener("click", async () => {
  if (!billingStoreId) return;
  const id = billingStoreId;
  if ($("blBanBtn").dataset.mode === "unban") {
    await unbanStore(id);
    closeStoreBilling();
    return;
  }
  if (!confirm("এই দোকান এখনই ব্যান করবেন? দোকানফ্রন্ট ও মালিকের অ্যাডমিন বন্ধ হয়ে যাবে।")) return;
  const btn = $("blBanBtn");
  btn.disabled = true;
  try {
    const data = await api("/api/admin/stores/" + id + "/ban", {
      method: "POST",
      body: JSON.stringify({ note: $("blNote").value.trim() }),
    });
    syncStoreBilling(id, data);
    toast(data.message || "দোকান ব্যান করা হয়েছে", "ok");
    closeStoreBilling();
  } catch (e) {
    $("blMsg").textContent = e.message;
    $("blMsg").className = "msg err";
  } finally {
    btn.disabled = false;
  }
});

/* ---------- new store (superadmin) ---------- */
const storeOverlay = $("storeOverlay");

function planBySlug(slug) {
  return plans.find((p) => p.slug === String(slug || "").toLowerCase()) || null;
}

function openStoreModal() {
  $("storeMsg").textContent = "";
  $("sOwnerEmail").value = "";
  $("sStoreName").value = "";
  $("sStoreSlug").value = "";
  const sel = $("sStorePlan");
  sel.innerHTML = plans
    .map((p) => '<option value="' + esc(p.slug) + '">' + esc(p.name) + (p.active === false ? " (নিষ্ক্রিয়)" : "") + "</option>")
    .join("");
  const picker = $("storeFeatures");
  if (picker && picker.setSelected) picker.setSelected(planDefaultKeys(planBySlug(sel.value)));
  storeOverlay.classList.add("open");
  $("sOwnerEmail").focus();
}

function closeStoreModal() {
  storeOverlay.classList.remove("open");
}

$("addStoreBtn").addEventListener("click", openStoreModal);
$("storeCancelBtn").addEventListener("click", closeStoreModal);
storeOverlay.addEventListener("click", (e) => {
  if (e.target === storeOverlay) closeStoreModal();
});

$("sStorePlan").addEventListener("change", () => {
  const picker = $("storeFeatures");
  if (picker && picker.setSelected) picker.setSelected(planDefaultKeys(planBySlug($("sStorePlan").value)));
});

$("storeForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const btn = $("storeSaveBtn");
  const msg = $("storeMsg");
  const body = {
    email: $("sOwnerEmail").value.trim(),
    name: $("sStoreName").value.trim(),
    slug: $("sStoreSlug").value.trim(),
    planSlug: $("sStorePlan").value,
    features: $("storeFeatures").getSelected(),
  };
  if (!body.email) { msg.textContent = "মালিকের ইমেইল দিন"; msg.className = "msg err"; return; }
  if (!body.name) { msg.textContent = "দোকানের নাম দিন"; msg.className = "msg err"; return; }

  btn.disabled = true;
  btn.textContent = "তৈরি হচ্ছে...";
  try {
    await api("/api/admin/stores", { method: "POST", body: JSON.stringify(body) });
    toast("স্টোর তৈরি হয়েছে", "ok");
    closeStoreModal();
    await Promise.all([loadStores(), loadStats()]);
  } catch (err) {
    msg.textContent = err.message;
    msg.className = "msg err";
  } finally {
    btn.disabled = false;
    btn.textContent = "স্টোর তৈরি";
  }
});

/* ---------- payment approve (with access picker) ---------- */
const approveOverlay = $("approveOverlay");
let approveRow = null;

function openApprove(row) {
  approveRow = row;
  $("approveMsg").textContent = "";
  $("approveSub").textContent =
    row.invoiceNo + " · " + (row.storeName || "") + " · " + (row.planName || row.planSlug || "");
  const picker = $("approveFeatures");
  if (picker && picker.setSelected) picker.setSelected(planDefaultKeys(planBySlug(row.planSlug)));
  approveOverlay.classList.add("open");
}

function closeApprove() {
  approveOverlay.classList.remove("open");
  approveRow = null;
}

$("approveCancelBtn").addEventListener("click", closeApprove);
approveOverlay.addEventListener("click", (e) => {
  if (e.target === approveOverlay) closeApprove();
});

$("approveSaveBtn").addEventListener("click", async () => {
  if (!approveRow) return;
  const btn = $("approveSaveBtn");
  const msg = $("approveMsg");
  btn.disabled = true;
  btn.textContent = "অনুমোদন হচ্ছে...";
  try {
    const out = await api("/api/admin/billing/payments/" + approveRow.id + "/approve", {
      method: "PUT",
      body: JSON.stringify({ features: $("approveFeatures").getSelected() }),
    });
    toast(
      out.slugAdjusted
        ? "অনুমোদিত — ঠিকানাটি নেওয়া ছিল, /" + out.storeSlug + " দেওয়া হয়েছে"
        : "পেমেন্ট অনুমোদিত হয়েছে",
      "ok"
    );
    closeApprove();
    await Promise.all([loadPayments(), loadStores(), loadStats()]);
  } catch (err) {
    msg.textContent = err.message;
    msg.className = "msg err";
    btn.disabled = false;
    btn.textContent = "অনুমোদন করুন";
  }
});

/* ---------- per-store feature access ---------- */
const accessOverlay = $("accessOverlay");
let accessStoreId = null;
let accessPlan = null;

function planFeatureOn(plan, def) {
  if (!plan || !plan.features) return false;
  const raw = plan.features[def.key];
  return raw === undefined || raw === null ? def.legacy === true : raw === true;
}

const ACCESS_PILL = {
  plan: { cls: "plan", text: "প্ল্যানে আছে" },
  granted: { cls: "grant", text: "বাড়তি" },
  blocked: { cls: "block", text: "বন্ধ" },
  none: { cls: "none", text: "প্ল্যানে নেই" },
};

function accessSource(def, modes, seen) {
  const mode = modes[def.key] || "inherit";
  if (mode === "block") return "blocked";
  if (def.requires) {
    const parent = featureByKey[def.requires];
    if (parent) {
      const stack = seen || new Set();
      if (stack.has(def.key)) return "none";
      stack.add(def.key);
      const parentSource = accessSource(parent, modes, stack);
      if (parentSource !== "plan" && parentSource !== "granted") return "none";
    }
  }
  if (mode === "grant") return "granted";
  return planFeatureOn(accessPlan, def) ? "plan" : "none";
}

function refreshAccessState() {
  const list = $("accessList");
  const modes = {};
  list.querySelectorAll("select[data-key]").forEach((sel) => {
    modes[sel.dataset.key] = sel.value;
  });

  let granted = 0;
  let blocked = 0;
  let effective = 0;
  list.querySelectorAll("[data-access-row]").forEach((row) => {
    const def = featureByKey[row.dataset.accessRow];
    if (!def) return;
    const source = accessSource(def, modes);
    if (source === "granted") granted += 1;
    if (source === "blocked") blocked += 1;
    if (source === "plan" || source === "granted") effective += 1;
    const pill = row.querySelector(".access-pill");
    const meta = ACCESS_PILL[source] || ACCESS_PILL.none;
    pill.className = "access-pill " + meta.cls;
    pill.textContent = meta.text;
  });
  $("accessTotal").textContent =
    "কার্যকর " + effective + " / " + features.length + " মডিউল · " + granted + " বাড়তি · " + blocked + " বন্ধ";
}

// per-store add-on switches — checked = ei dokane menu dekhabe
function accessAddonHTML(s) {
  const active = addonsList.filter((a) => a.status === "active");
  if (!active.length) return "";
  const disabled = new Set(s.disabledAddons || []);
  return (
    '<div class="access-group"><div class="fp-head"><span class="n">অ্যাড-অন</span></div>' +
    active
      .map(
        (a) =>
          '<label class="access-row" style="cursor:pointer;">' +
          '<div class="nm"><b>' + esc(a.name) + "</b><small>" + esc(a.key) + " · v" + esc(a.version) + "</small></div>" +
          '<input type="checkbox" data-addon="' + esc(a.key) + '"' + (disabled.has(a.key) ? "" : " checked") +
          ' aria-label="' + esc(a.name) + '" style="width:16px;height:16px;accent-color:var(--gold);" />' +
          "</label>"
      )
      .join("") +
    "</div>"
  );
}

function openStoreAccess(storeId) {
  const s = stores.find((row) => row._id === storeId);
  if (!s) return;
  accessStoreId = storeId;
  accessPlan = s.plan && typeof s.plan === "object" ? s.plan : null;
  $("accessStoreName").textContent = s.name;
  $("accessMsg").textContent = "";
  const granted = new Set((s.access && s.access.overrides && s.access.overrides.granted) || []);
  const revoked = new Set((s.access && s.access.overrides && s.access.overrides.revoked) || []);

  $("accessList").innerHTML = pickerGroups()
    .map((g) => {
      const rows = g.items
        .map((f) => {
          const mode = granted.has(f.key) ? "grant" : revoked.has(f.key) ? "block" : "inherit";
          const dep =
            f.requires && featureByKey[f.requires]
              ? " · " + esc(featureByKey[f.requires].bn) + " আগে লাগবে"
              : "";
          return (
            '<div class="access-row" data-access-row="' + esc(f.key) + '">' +
            '<div class="nm"><b>' + esc(f.bn) + "</b><small>" + esc(f.en) + dep + "</small></div>" +
            '<span class="access-pill"></span>' +
            '<select data-key="' + esc(f.key) + '" data-mode="' + mode + '" aria-label="' + esc(f.bn) + '">' +
            '<option value="inherit">প্ল্যান অনুযায়ী</option>' +
            '<option value="grant">বাড়তি অ্যাক্সেস</option>' +
            '<option value="block">বন্ধ</option>' +
            "</select></div>"
          );
        })
        .join("");
      return '<div class="access-group"><div class="fp-head"><span class="n">' + esc(g.name) + "</span></div>" + rows + "</div>";
    })
    .join("") + accessAddonHTML(s);

  $("accessList").querySelectorAll("select").forEach((sel) => {
    sel.value = sel.dataset.mode;
  });
  refreshAccessState();
  accessOverlay.classList.add("open");
}

function closeAccessModal() {
  accessOverlay.classList.remove("open");
}

$("accessList").addEventListener("change", refreshAccessState);
document.querySelectorAll("[data-access-all]").forEach((btn) => {
  btn.addEventListener("click", () => {
    $("accessList").querySelectorAll("select").forEach((sel) => {
      sel.value = btn.dataset.accessAll;
    });
    refreshAccessState();
  });
});

$("accessCancelBtn").addEventListener("click", closeAccessModal);
accessOverlay.addEventListener("click", (e) => {
  if (e.target === accessOverlay) closeAccessModal();
});

$("accessSaveBtn").addEventListener("click", async () => {
  if (!accessStoreId) return;
  const btn = $("accessSaveBtn");
  const granted = [];
  const revoked = [];
  $("accessList").querySelectorAll("select").forEach((sel) => {
    if (sel.value === "grant") granted.push(sel.dataset.key);
    else if (sel.value === "block") revoked.push(sel.dataset.key);
  });
  btn.disabled = true;
  btn.textContent = "সেভ হচ্ছে...";
  try {
    await api("/api/admin/stores/" + accessStoreId + "/features", {
      method: "PATCH",
      body: JSON.stringify({ granted, revoked }),
    });
    const addonBoxes = $("accessList").querySelectorAll("input[data-addon]");
    if (addonBoxes.length) {
      const disabled = [];
      addonBoxes.forEach((cb) => {
        if (!cb.checked) disabled.push(cb.dataset.addon);
      });
      await api("/api/admin/stores/" + accessStoreId + "/addons", {
        method: "PATCH",
        body: JSON.stringify({ disabled }),
      });
    }
    toast("ফিচার অ্যাক্সেস আপডেট হয়েছে", "ok");
    closeAccessModal();
    await loadStores();
    await loadAddonsAdmin();
  } catch (e) {
    $("accessMsg").textContent = e.message;
    $("accessMsg").className = "msg err";
  } finally {
    btn.disabled = false;
    btn.textContent = "সেভ করুন";
  }
});

/* ---------- add-ons / plugins ---------- */
let addonsList = [];

async function loadAddonsAdmin() {
  try {
    addonsList = await api("/api/admin/addons");
    renderAddons();
  } catch (e) {
    toast(e.message, "err");
  }
}

function renderAddons() {
  $("addonCount").textContent = addonsList.length + " টি অ্যাড-অন";
  const tbody = $("addonBody");
  if (!addonsList.length) {
    tbody.innerHTML = '<tr><td colspan="5"><div class="empty">কোনো অ্যাড-অন নেই — zip আপলোড করুন</div></td></tr>';
    return;
  }
  tbody.innerHTML = addonsList
    .map((a) => {
      const on = a.status === "active";
      const icon = a.icon
        ? '<img src="' + esc(a.icon) + '" alt="" style="width:22px;height:22px;object-fit:contain;border-radius:5px;flex:0 0 auto;" />'
        : "";
      return `
      <tr>
        <td><div class="p-name" style="display:flex;align-items:center;gap:8px;">${icon}<span>${esc(a.name)}</span></div>
          <div class="muted" style="font-size:12px;">${esc(a.key)}${a.nameEn ? " · " + esc(a.nameEn) : ""}</div></td>
        <td><span class="badge off">${esc(a.version)}</span></td>
        <td>${on ? esc(String(a.enabledStores)) + " দোকানে" : "—"}</td>
        <td><span class="badge ${on ? "on" : "off"}">${on ? "চালু" : "বন্ধ"}</span></td>
        <td>
          <div class="row-actions">
            <a class="icon-btn" title="পেজ প্রিভিউ (নতুন ট্যাব)" href="${esc(a.entry)}" target="_blank" rel="noopener">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>
            </a>
            <button class="icon-btn ${on ? "del" : "edit"}" title="${on ? "সব দোকানে বন্ধ করুন" : "চালু করুন"}" onclick="toggleAddon('${a.id}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18.36 6.64a9 9 0 1 1-12.72 0"/><path d="M12 2v10"/></svg>
            </button>
            <button class="icon-btn del" title="মুছে ফেলুন" onclick="deleteAddon('${a.id}')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>
            </button>
          </div>
        </td>
      </tr>`;
    })
    .join("");
}

async function toggleAddon(id) {
  const a = addonsList.find((x) => x.id === id);
  if (!a) return;
  try {
    await api("/api/admin/addons/" + id, {
      method: "PATCH",
      body: JSON.stringify({ status: a.status === "active" ? "disabled" : "active" }),
    });
    toast(a.status === "active" ? "অ্যাড-অন বন্ধ হয়েছে" : "অ্যাড-অন চালু হয়েছে", "ok");
    await loadAddonsAdmin();
  } catch (e) {
    toast(e.message, "err");
  }
}

async function deleteAddon(id) {
  const a = addonsList.find((x) => x.id === id);
  if (!a) return;
  if (!confirm('"' + a.name + '" মুছে ফেলবেন? সব দোকানের মেনু থেকে সরে যাবে, ফাইলও ডিলিট হবে।')) return;
  try {
    await api("/api/admin/addons/" + id, { method: "DELETE" });
    toast("অ্যাড-অন মুছে ফেলা হয়েছে", "ok");
    await loadAddonsAdmin();
  } catch (e) {
    toast(e.message, "err");
  }
}

$("addonZipInput").addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const label = $("addonUploadLabel");
  label.textContent = "আপলোড হচ্ছে...";
  label.style.pointerEvents = "none";
  try {
    const form = new FormData();
    form.append("zip", file);
    const res = await fetch("/api/admin/addons/upload", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
      body: form,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.message) || "আপলোড ব্যর্থ হয়েছে");
    toast('"' + data.name + '" আপলোড হয়েছে', "ok");
    await loadAddonsAdmin();
  } catch (err) {
    toast(err.message, "err");
  } finally {
    label.textContent = "+ আপলোড (zip)";
    label.style.pointerEvents = "";
  }
});

/* ---------- settings (SaaS toggle) ---------- */
async function loadSaas() {
  try {
    const res = await fetch("/api/admin/settings/saas");
    const { saasEnabled } = await res.json();
    $("saasToggle").checked = !!saasEnabled;
  } catch { /* ignore */ }
}

$("saasToggle").addEventListener("change", async (e) => {
  try {
    const res = await fetch("/api/admin/settings/saas", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ enabled: e.target.checked }),
    });
    const data = await res.json();
    $("saasToggle").checked = !!data.saasEnabled;
    toast("SaaS মোড " + (data.saasEnabled ? "চালু" : "বন্ধ") + " হয়েছে", "ok");
  } catch (err) {
    toast(err.message, "err");
    e.target.checked = !e.target.checked;
  }
});

/* ---------- settings (Google Drive sync OAuth status) ---------- */
const gdEsc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function renderGoogleDriveStatus(d) {
  const row = (label, ok, detail) =>
    `<p class="count" style="display:flex;justify-content:space-between;gap:14px;margin:0;padding:7px 0;border-bottom:1px solid var(--line, #1d3149);">
      <span>${gdEsc(label)}</span><b style="color:${ok ? "#4ade80" : "#fbbf24"}">${gdEsc(detail)}</b></p>`;
  $("googleDriveGrid").innerHTML =
    row("Google Client ID", d.clientIdConfigured, d.clientIdConfigured ? "ঠিক আছে" : "পাওয়া যায়নি") +
    row("Google Client Secret (env)", d.clientSecretConfigured, d.clientSecretConfigured ? "সেট করা আছে" : "পাওয়া যায়নি") +
    `<p class="count" style="display:flex;justify-content:space-between;gap:14px;margin:0;padding:7px 0;border-bottom:1px solid var(--line, #1d3149);">
      <span>Redirect URI</span><code style="color:var(--muted, #8aa0b6);font-size:12px;text-align:right">${gdEsc(d.redirectUri || "APP_URL সেট না থাকায় বানানো যায়নি")}</code></p>`;
}

async function loadGoogleDriveStatus() {
  try {
    const res = await fetch("/api/admin/settings/google-drive", {
      headers: { Authorization: "Bearer " + token },
    });
    renderGoogleDriveStatus(await res.json());
  } catch { /* ignore */ }
}

/* ---------- admin design colors ---------- */
const THEME_CACHE_KEY = "luxe_admin_theme_vars";

const THEME_FIELDS = [
  { group: "বডি ও কার্ড", items: [
    { key: "bg", label: "বডি ব্যাকগ্রাউন্ড" },
    { key: "panel", label: "কার্ড / প্যানেল ব্যাকগ্রাউন্ড" },
    { key: "line", label: "বর্ডার / লাইন" },
  ]},
  { group: "সাইডবার", items: [
    { key: "sideBg", label: "সাইডবার ব্যাকগ্রাউন্ড" },
    { key: "sideText", label: "সাইডবার টেক্সট" },
    { key: "sideMenu", label: "মেনু কালার (আইডল)" },
    { key: "sideHover", label: "মেনু হোভার" },
  ]},
  { group: "টেক্সট", items: [
    { key: "text", label: "মূল টেক্সট" },
    { key: "muted", label: "সেকেন্ডারি টেক্সট" },
  ]},
  { group: "অ্যাকসেন্ট ও বাটন", items: [
    { key: "accent", label: "অ্যাকসেন্ট (অ্যাকটিভ মেনু)" },
    { key: "icon", label: "আইকন কালার" },
    { key: "btnBg", label: "বাটন কালার" },
  ]},
];

const THEME_PRESETS = {
  "মিডনাইট ব্লু (ডিফল্ট)": {
    bg: "#070d17", panel: "#0e1a29", line: "#1d3149", sideBg: "#091320", sideText: "#e6eef7",
    sideMenu: "#93a8bd", sideHover: "#ffffff", text: "#e6eef7", muted: "#8aa0b6",
    accent: "#4d8dff", icon: "#8aa0b6", btnBg: "#4d8dff",
  },
  "ডার্ক গোল্ড (আগের)": {
    bg: "#0a0a10", panel: "#12121b", line: "#232330", sideBg: "#0e0e16", sideText: "#ece9e2",
    sideMenu: "#98917f", sideHover: "#ece9e2", text: "#ece9e2", muted: "#98917f",
    accent: "#d4af7a", icon: "#98917f", btnBg: "#d4af7a",
  },
  "লাইট": {
    bg: "#f6f4ef", panel: "#ffffff", line: "#e2ddd2", sideBg: "#ffffff", sideText: "#1d1b16",
    sideMenu: "#6b6558", sideHover: "#1d1b16", text: "#1d1b16", muted: "#6f6a5e",
    accent: "#a2743a", icon: "#6f6a5e", btnBg: "#a2743a",
  },
  "ইমারেল্ড": {
    bg: "#06110d", panel: "#0b1f18", line: "#1c3a2e", sideBg: "#081813", sideText: "#e5f2ea",
    sideMenu: "#8aab9b", sideHover: "#ffffff", text: "#e5f2ea", muted: "#8aab9b",
    accent: "#3fbf87", icon: "#8aab9b", btnBg: "#3fbf87",
  },
};

const THEME_DEFAULT = { ...THEME_PRESETS["মিডনাইট ব্লু (ডিফল্ট)"] };
const THEME_KEY_LIST = THEME_FIELDS.reduce((keys, group) => keys.concat(group.items.map((f) => f.key)), []);
let adminTheme = { ...THEME_DEFAULT };
let activePreset = "মিডনাইট ব্লু (ডিফল্ট)";

function matchPreset(theme) {
  return Object.keys(THEME_PRESETS).find((name) =>
    THEME_KEY_LIST.every((key) => String(THEME_PRESETS[name][key]).toLowerCase() === String(theme[key] || "").toLowerCase())
  ) || null;
}

function hexRgb(hex) {
  const h = String(hex || "").replace("#", "");
  const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
  if (Number.isNaN(n)) return { r: 0, g: 0, b: 0 };
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function themeMix(a, b, t) {
  const A = hexRgb(a);
  const B = hexRgb(b);
  const to = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");
  return "#" + to(A.r + (B.r - A.r) * t) + to(A.g + (B.g - A.g) * t) + to(A.b + (B.b - A.b) * t);
}

function themeRgba(hex, alpha) {
  const c = hexRgb(hex);
  return "rgba(" + c.r + "," + c.g + "," + c.b + "," + alpha + ")";
}

function themeLum(hex) {
  const c = hexRgb(hex);
  const f = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}

function themeRatio(a, b) {
  const l1 = themeLum(a);
  const l2 = themeLum(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

function themeVars(theme) {
  const t = theme;
  const btnText = themeRatio(t.btnBg, "#ffffff") >= themeRatio(t.btnBg, "#17110a") ? "#ffffff" : "#17110a";
  return {
    "--bg": t.bg,
    "--bg-2": themeMix(t.panel, t.bg, 0.35),
    "--panel": t.panel,
    "--panel-2": themeMix(t.panel, t.text, 0.04),
    "--line": t.line,
    "--line-soft": themeMix(t.line, t.panel, 0.45),
    "--gold": t.accent,
    "--gold-2": themeMix(t.accent, "#000000", 0.18),
    "--gold-soft": themeRgba(t.accent, 0.12),
    "--text": t.text,
    "--muted": t.muted,
    "--side-bg": t.sideBg,
    "--side-text": t.sideText,
    "--side-menu": t.sideMenu,
    "--side-hover": t.sideHover,
    "--side-hover-bg": themeRgba(t.sideHover, 0.08),
    "--icon": t.icon,
    "--btn-bg": t.btnBg,
    "--btn-text": btnText,
    "--input-bg": themeMix(t.panel, t.text, 0.06),
    "--row-hover": themeRgba(t.accent, 0.045),
    "--accent-glow": themeRgba(t.accent, 0.14),
  };
}

function applyTheme(theme) {
  const vars = themeVars(theme);
  const root = document.documentElement;
  Object.keys(vars).forEach((key) => root.style.setProperty(key, vars[key]));
  try { localStorage.setItem(THEME_CACHE_KEY, JSON.stringify(vars)); } catch { /* storage off */ }
  renderThemeChecks(theme);
}

function renderThemeChecks(theme) {
  const el = $("themeChecks");
  if (!el) return;
  const checks = [
    ["টেক্সট / বডি", theme.text, theme.bg, 4.5],
    ["টেক্সট / কার্ড", theme.text, theme.panel, 4.5],
    ["সেকেন্ডারি / কার্ড", theme.muted, theme.panel, 3],
    ["মেনু / সাইডবার", theme.sideMenu, theme.sideBg, 3.5],
  ];
  el.innerHTML = checks
    .map(([label, fg, bg, min]) => {
      const r = themeRatio(fg, bg);
      const ok = r >= min;
      return '<span class="theme-chip ' + (ok ? "ok" : "warn") + '">' + esc(label) + " · " + r.toFixed(1) + ":1</span>";
    })
    .join("");
}

function syncThemeInputs() {
  document.querySelectorAll(".theme-sw input[data-key]").forEach((el) => {
    el.value = adminTheme[el.dataset.key];
    el.closest(".theme-sw").style.background = adminTheme[el.dataset.key];
  });
  document.querySelectorAll(".theme-hex[data-key]").forEach((el) => {
    if (document.activeElement !== el) el.value = adminTheme[el.dataset.key].toUpperCase();
  });
  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.preset === activePreset);
  });
}

function buildThemeControls() {
  const groups = $("themeGroups");
  if (groups) {
    groups.innerHTML = THEME_FIELDS.map((group) =>
      '<div class="theme-group"><div class="theme-group-title">' + esc(group.group) + "</div>" +
      group.items.map((f) =>
        '<div class="theme-row">' +
          '<span class="theme-sw"><input type="color" data-key="' + f.key + '" aria-label="' + esc(f.label) + '" /></span>' +
          '<label for="theme-hex-' + f.key + '">' + esc(f.label) + "</label>" +
          '<input class="theme-hex" id="theme-hex-' + f.key + '" data-key="' + f.key + '" type="text" maxlength="7" spellcheck="false" />' +
        "</div>"
      ).join("") + "</div>"
    ).join("");

    groups.querySelectorAll(".theme-sw input").forEach((el) => {
      el.addEventListener("input", () => setThemeColor(el.dataset.key, el.value));
    });
    groups.querySelectorAll(".theme-hex").forEach((el) => {
      el.addEventListener("input", () => {
        const v = el.value.trim().replace(/^([0-9a-f]{6})$/i, "#$1");
        if (/^#[0-9a-f]{6}$/i.test(v)) setThemeColor(el.dataset.key, v);
      });
    });
  }

  const presets = $("themePresets");
  if (presets) {
    presets.innerHTML = Object.keys(THEME_PRESETS)
      .map((name) => '<button class="preset-btn" type="button" data-preset="' + esc(name) + '">' + esc(name) + "</button>")
      .join("");
    presets.querySelectorAll(".preset-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        activePreset = btn.dataset.preset;
        adminTheme = { ...THEME_PRESETS[activePreset] };
        applyTheme(adminTheme);
        syncThemeInputs();
        themeNote("প্রিসেট বাছা হয়েছে — সেভ করলে থেকে যাবে", "");
      });
    });
  }

  const saveBtn = $("themeSaveBtn");
  if (saveBtn) saveBtn.addEventListener("click", saveTheme);
  const resetBtn = $("themeResetBtn");
  if (resetBtn) resetBtn.addEventListener("click", () => {
    activePreset = "মিডনাইট ব্লু (ডিফল্ট)";
    adminTheme = { ...THEME_DEFAULT };
    applyTheme(adminTheme);
    syncThemeInputs();
    themeNote("ডিফল্টে ফেরানো হলো — সেভ চাপো", "");
  });
}

function setThemeColor(key, value) {
  adminTheme[key] = String(value).toLowerCase();
  activePreset = null;
  applyTheme(adminTheme);
  syncThemeInputs();
  themeNote("সেভ হয়নি", "");
}

let themeNoteTimer;
function themeNote(text, type) {
  const el = $("themeNote");
  if (!el) return;
  el.textContent = text;
  el.className = "theme-note " + (type || "");
  clearTimeout(themeNoteTimer);
  themeNoteTimer = setTimeout(() => { el.textContent = ""; el.className = "theme-note"; }, 2800);
}

async function loadTheme() {
  try {
    const data = await api("/api/admin/settings/theme");
    adminTheme = { ...THEME_DEFAULT, ...(data && data.theme) };
    activePreset = matchPreset(adminTheme);
    applyTheme(adminTheme);
  } catch {
    applyTheme(adminTheme);
  }
  buildThemeControls();
  syncThemeInputs();
}

async function saveTheme() {
  const btn = $("themeSaveBtn");
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = "সেভ হচ্ছে...";
  try {
    const data = await api("/api/admin/settings/theme", {
      method: "PUT",
      body: JSON.stringify({ theme: adminTheme }),
    });
    adminTheme = { ...THEME_DEFAULT, ...(data && data.theme) };
    activePreset = matchPreset(adminTheme);
    applyTheme(adminTheme);
    syncThemeInputs();
    themeNote("কালার সেভ হয়েছে", "ok");
  } catch (err) {
    themeNote(err.message, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "সেভ করুন";
  }
}

/* ---------- landing page branding ---------- */

function imageNode(src) {
  const img = document.createElement("img");
  img.src = src;
  img.alt = "";
  return img;
}

function setPreview(el, url, fallback) {
  if (!el) return;
  if (url) {
    el.classList.add("has-image");
    el.textContent = "";
    el.appendChild(imageNode(url));
  } else {
    el.classList.remove("has-image");
    el.textContent = fallback;
  }
}

function renderLanding(branding) {
  const b = branding || {};
  const name = b.name || "LUXE";
  $("lbName").value = b.name || "";
  $("lbTitle").value = b.title || "";
  $("lbFooterLeft").value = b.footerLeft || "";
  $("lbCopyright").value = b.copyright || "";
  $("lbFooterRight").value = b.footerRight || "";
  setPreview($("lbLogoPreview"), b.logo, name + ".");
  setPreview($("lbFaviconPreview"), b.favicon, "—");
  $("lbLogoRemove").disabled = !b.logo;
  $("lbFaviconRemove").disabled = !b.favicon;
  if (window.PlatformBrand) window.PlatformBrand.apply({ ...b, name });

  // the "view landing" button must leave the api/admin host
  const landingLink = document.querySelector(".sb-bottom .sb-ghost");
  if (landingLink) {
    const host = location.hostname;
    const isIP = /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
    const labels = host.split(".");
    if (!isIP && labels.length > 2) landingLink.href = "https://" + labels.slice(1).join(".");
  }
}

let landingNoteTimer;
function landingNote(text, type) {
  const el = $("landingNote");
  if (!el) return;
  el.textContent = text;
  el.className = "theme-note " + (type || "");
  clearTimeout(landingNoteTimer);
  landingNoteTimer = setTimeout(() => { el.textContent = ""; el.className = "theme-note"; }, 3000);
}

async function loadLanding() {
  try {
    const data = await api("/api/admin/settings/landing");
    renderLanding(data && data.branding);
  } catch (err) {
    toast(err.message, "err");
  }
}

async function saveLanding() {
  const btn = $("landingSaveBtn");
  if (!btn) return;
  btn.disabled = true;
  btn.textContent = "সেভ হচ্ছে...";
  try {
    const data = await api("/api/admin/settings/landing", {
      method: "PUT",
      body: JSON.stringify({
        branding: {
          name: $("lbName").value,
          title: $("lbTitle").value,
          footerLeft: $("lbFooterLeft").value,
          copyright: $("lbCopyright").value,
          footerRight: $("lbFooterRight").value,
        },
      }),
    });
    renderLanding(data && data.branding);
    landingNote("ব্র্যান্ডিং সেভ হয়েছে — লগ-ইন/পোর্টাল/অ্যাডমিন পেজে দেখাবে", "ok");
  } catch (err) {
    landingNote(err.message, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "ব্র্যান্ডিং সেভ";
  }
}

async function uploadLandingImage(field, file) {
  const input = field === "logo" ? $("lbLogoInput") : $("lbFaviconInput");
  if (!file) return;
  const form = new FormData();
  form.append(field, file);
  landingNote("আপলোড হচ্ছে...", "");
  try {
    let res;
    try {
      res = await fetch("/api/admin/settings/landing/" + field, {
        method: "POST",
        headers: { Authorization: "Bearer " + token },
        body: form,
      });
    } catch {
      throw new Error("সার্ভারের সাথে যোগাযোগ হচ্ছে না — সার্ভার চালু আছে কিনা দেখুন");
    }
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch {
      data = { message: /^\s*</.test(text) ? "সার্ভার এই অনুরোধ চিনছে না — সার্ভার রিস্টার্ট করুন" : "" };
    }
    if (!res.ok) throw new Error(data.message || "আপলোড হয়নি");
    renderLanding(data.branding);
    landingNote(field === "logo" ? "লোগো আপলোড হয়েছে" : "ফ্যাভিকন আপলোড হয়েছে", "ok");
  } catch (err) {
    landingNote(err.message, "err");
  } finally {
    if (input) input.value = "";
  }
}

async function removeLandingImage(field) {
  try {
    const data = await api("/api/admin/settings/landing/" + field, { method: "DELETE" });
    renderLanding(data.branding);
    landingNote(field === "logo" ? "লোগো সরানো হয়েছে" : "ফ্যাভিকন সরানো হয়েছে", "ok");
  } catch (err) {
    landingNote(err.message, "err");
  }
}

$("landingSaveBtn").addEventListener("click", saveLanding);
$("lbLogoInput").addEventListener("change", (e) => {
  uploadLandingImage("logo", e.target.files && e.target.files[0]);
});
$("lbFaviconInput").addEventListener("change", (e) => {
  uploadLandingImage("favicon", e.target.files && e.target.files[0]);
});
$("lbLogoRemove").addEventListener("click", () => removeLandingImage("logo"));
$("lbFaviconRemove").addEventListener("click", () => removeLandingImage("favicon"));

/* ---------- platform payments ---------- */
const PAY_STATUS = {
  pending: { label: "অপেক্ষমাণ", cls: "warn" },
  approved: { label: "অনুমোদিত", cls: "on" },
  rejected: { label: "বাতিল", cls: "rejected" },
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function fmtDate(value) {
  const d = value ? new Date(value) : null;
  if (!d || isNaN(d)) return "—";
  return d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear();
}

const num = (n) => Number(n || 0).toLocaleString("en-IN");

let payRows = [];
let payStatus = "pending";
let payQuery = "";
let payDebounce;

async function loadPayments() {
  const params = new URLSearchParams();
  if (payStatus) params.set("status", payStatus);
  if (payQuery) params.set("q", payQuery);
  try {
    const data = await api("/api/admin/billing/payments?" + params.toString());
    payRows = data.payments || [];
    renderPayments(data.counts || {});
  } catch (e) {
    toast(e.message, "err");
  }
}

function renderPayments(counts) {
  $("payCount").textContent =
    "যাচাইয়ের অপেক্ষায় " + num(counts.pending) + " টি · অনুমোদিত " + num(counts.approved) + " টি";

  const tbody = $("payBody");
  if (!payRows.length) {
    tbody.innerHTML = '<tr><td colspan="8"><div class="empty">এই তালিকায় কোনো পেমেন্ট নেই</div></td></tr>';
    return;
  }

  tbody.innerHTML = payRows
    .map((row) => {
      const st = PAY_STATUS[row.status] || { label: row.status, cls: "off" };
      const owner = row.user ? row.user.name + (row.user.email ? " · " + row.user.email : "") : "—";
      const storeLine = row.storeSlug ? "/" + row.storeSlug : "অনুমোদনের পর তৈরি হবে";
      const actions = [
        '<a class="btn-mini link" href="' + esc(row.invoiceUrl) + '" target="_blank" rel="noopener">ইনভয়েস</a>',
        '<a class="btn-mini link" href="' + esc(row.invoiceUrl) + '" target="_blank" rel="noopener">ডাউনলোড</a>',
      ];
      if (row.status === "pending") {
        actions.push('<button class="btn-mini ok" type="button" data-approve="' + esc(row.id) + '">অনুমোদন</button>');
        actions.push('<button class="btn-mini no" type="button" data-reject="' + esc(row.id) + '">বাতিল</button>');
      }

      return `
      <tr>
        <td>
          <div class="pay-inv">${esc(row.invoiceNo)}</div>
          <div class="pay-when">${esc(fmtDate(row.invoiceDate))}</div>
        </td>
        <td>
          <div class="pay-store">${esc(row.storeName)}</div>
          <div class="pay-sub">${esc(storeLine)}</div>
          <div class="pay-sub" title="${esc(owner)}">${esc(owner)}</div>
        </td>
        <td>
          <div>${esc(row.planName || "—")}</div>
          <div class="pay-sub">${row.kind === "existing" ? "আপগ্রেড" : "নতুন দোকান"}</div>
        </td>
        <td class="pay-amount">৳ ${num(row.amount)}</td>
        <td class="pay-method">${esc(row.methodLabel || row.method)}
          <small>${row.gateway === "paygate" ? "PayGate · " : ""}${esc(row.trxid || "—")}</small>
        </td>
        <td>
          <span class="badge ${st.cls}">${esc(st.label)}</span>
          <div class="pay-sub">${esc(fmtDate(row.nextDueDate))}</div>
        </td>
        <td><div class="pay-actions">${actions.join("")}</div></td>
      </tr>`;
    })
    .join("");
}

$("payTabs").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-status]");
  if (!btn) return;
  payStatus = btn.dataset.status;
  document.querySelectorAll(".pay-tab").forEach((t) => t.classList.toggle("on", t === btn));
  loadPayments();
});

$("paySearch").addEventListener("input", (e) => {
  const value = e.target.value.trim();
  clearTimeout(payDebounce);
  payDebounce = setTimeout(() => {
    payQuery = value;
    loadPayments();
  }, 350);
});

$("payBody").addEventListener("click", async (e) => {
  const approveBtn = e.target.closest("[data-approve]");
  if (approveBtn) {
    const row = payRows.find((r) => r.id === approveBtn.dataset.approve);
    if (row) openApprove(row);
    return;
  }

  const rejectBtn = e.target.closest("[data-reject]");
  if (rejectBtn) openReject(rejectBtn.dataset.reject);
});

/* ---------- reject modal ---------- */
let rejectId = null;

function openReject(id) {
  const row = payRows.find((r) => r.id === id);
  rejectId = id;
  $("rejectSub").textContent = row ? row.invoiceNo + " · " + row.storeName + " · ৳ " + num(row.amount) : "";
  $("rejectReason").value = "";
  $("rejectMsg").textContent = "";
  $("rejectMsg").className = "msg";
  $("rejectOverlay").classList.add("open");
  $("rejectReason").focus();
}

function closeReject() {
  $("rejectOverlay").classList.remove("open");
  rejectId = null;
}

$("rejectCancelBtn").addEventListener("click", closeReject);
$("rejectOverlay").addEventListener("click", (e) => {
  if (e.target === $("rejectOverlay")) closeReject();
});

$("rejectSubmitBtn").addEventListener("click", async () => {
  if (!rejectId) return;
  const reason = $("rejectReason").value.trim();
  const msg = $("rejectMsg");
  if (reason.length < 3) {
    msg.textContent = "বাতিলের কারণ লিখুন";
    msg.className = "msg err";
    return;
  }

  const btn = $("rejectSubmitBtn");
  btn.disabled = true;
  try {
    await api("/api/admin/billing/payments/" + rejectId + "/reject", {
      method: "PUT",
      body: JSON.stringify({ reason }),
    });
    toast("পেমেন্ট বাতিল হয়েছে", "ok");
    closeReject();
    await loadPayments();
  } catch (err) {
    msg.textContent = err.message;
    msg.className = "msg err";
  } finally {
    btn.disabled = false;
  }
});

/* ---------- payment settings ---------- */
const BILLING_CARDS = [
  {
    id: "bkash",
    title: "বিকাশ",
    fields: [
      { key: "number", label: "নম্বর", placeholder: "01XXXXXXXXX" },
      { key: "accountName", label: "অ্যাকাউন্টের নাম", placeholder: "আপনার নাম" },
      { key: "instructions", label: "ইন্সট্রাকশন (কাস্টমার যা পড়বে)", textarea: true, placeholder: "সেন্ড মানি করে ট্রানজেকশন আইডি দিন" },
    ],
  },
  {
    id: "nagad",
    title: "নগদ",
    fields: [
      { key: "number", label: "নম্বর", placeholder: "01XXXXXXXXX" },
      { key: "accountName", label: "অ্যাকাউন্টের নাম", placeholder: "আপনার নাম" },
      { key: "instructions", label: "ইন্সট্রাকশন (কাস্টমার যা পড়বে)", textarea: true },
    ],
  },
  {
    id: "bank",
    title: "ব্যাংক ট্রান্সফার",
    fields: [
      { key: "bankName", label: "ব্যাংকের নাম", placeholder: "Islami Bank" },
      { key: "accountName", label: "অ্যাকাউন্টের নাম" },
      { key: "accountNumber", label: "অ্যাকাউন্ট নম্বর" },
      { key: "branch", label: "শাখা" },
      { key: "routingNumber", label: "রাউটিং নম্বর" },
      { key: "instructions", label: "ইন্সট্রাকশন (কাস্টমার যা পড়বে)", textarea: true },
    ],
  },
  {
    id: "qr",
    title: "বাংলা QR",
    fields: [
      { key: "accountName", label: "অ্যাকাউন্টের নাম" },
      { key: "imageUrl", label: "QR ছবি (আপলোড বা লিংক)", placeholder: "/uploads/..." },
      { key: "instructions", label: "ইন্সট্রাকশন (কাস্টমার যা পড়বে)", textarea: true },
    ],
    qr: true,
  },
];

function bmField(id, f, value) {
  const attrs =
    ' data-field="' + f.key + '" placeholder="' + esc(f.placeholder || "") + '" spellcheck="false"';
  const control = f.textarea
    ? '<textarea' + attrs + ">" + esc(value) + "</textarea>"
    : '<input type="text"' + attrs + ' value="' + esc(value) + '" />';
  return '<div class="field"><label>' + esc(f.label) + "</label>" + control + "</div>";
}

function billingCard(m, data) {
  const on = Boolean(data.enabled);
  const qr = m.qr
    ? '<div class="bm-qr">' +
      (data.imageUrl
        ? '<img id="bmQrImg" src="' + esc(data.imageUrl) + '" alt="QR" />'
        : '<div class="bm-qr-empty" id="bmQrImg">QR<br />নেই</div>') +
      '<div><input type="file" id="bmQrFile" accept="image/*" style="font-size:12px;width:100%;" />' +
      '<p class="billing-hint" style="margin-top:6px;">QR ছবি আপলোড করুন (20MB এর নিচে) — অথবা নিচে লিংক বসান</p></div>' +
      "</div>"
    : "";

  return (
    '<div class="bm-card' + (on ? " on" : "") + '" data-card="' + m.id + '">' +
      '<div class="bm-head"><h4><span class="bm-dot"></span>' + esc(m.title) + "</h4>" +
        '<label class="switch"><input type="checkbox" data-method="' + m.id + '"' + (on ? " checked" : "") + ' /><span class="slider"></span></label>' +
      "</div>" +
      '<div class="bm-fields">' +
        qr +
        m.fields.map((f) => bmField(m.id, f, data[f.key] || "")).join("") +
      "</div>" +
    "</div>"
  );
}

function billingApiCard(api) {
  const on = Boolean(api.enabled);
  const field = (key, label, value, placeholder, hint) =>
    '<div class="field"><label>' + esc(label) + "</label>" +
    '<input type="text" data-api="' + key + '" value="' + esc(value) + '" placeholder="' + esc(placeholder || "") + '" spellcheck="false" />' +
    (hint ? '<p class="billing-hint">' + esc(hint) + "</p>" : "") +
    "</div>";

  return (
    '<div class="bm-card api' + (on ? " on" : "") + '" data-card="api">' +
      '<div class="bm-head"><h4><span class="bm-dot"></span>PayGate (bKash / Nagad অটো)</h4>' +
        '<label class="switch"><input type="checkbox" data-method="api"' + (on ? " checked" : "") + ' /><span class="slider"></span></label>' +
      "</div>" +
      '<div class="bm-fields">' +
        '<p class="billing-hint">কাস্টমার PayGate-এর হোস্টেড পেজ থেকে টাকা পাঠালে SMS মিলিয়ে পেমেন্ট নিজেই অনুমোদিত হয় — TRXID লিখতে হয় না।</p>' +
        field("baseUrl", "PayGate ঠিকানা", api.baseUrl, "https://pay.amarbazaar.bd") +
        '<div class="bm-2">' +
          field("publicKey", "Public key (pk_…)", api.publicKey, "••••", "চেকআউট তৈরি করতে লাগে") +
          field("secretKey", "Webhook secret (whsec_…)", api.secretKey, "••••", "ওয়েবুক স্বাক্ষর যাচাই করতে লাগে") +
        "</div>" +
        '<div class="field"><label>Webhook URL — PayGate app-এ এটি বসান</label>' +
          '<div class="bm-2" style="align-items:center;">' +
            '<input type="text" id="bmWebhookUrl" value="' + esc(location.origin + "/api/webhooks/paygate") + '" readonly spellcheck="false" />' +
            '<button type="button" class="btn ghost" id="bmWebhookCopy">কপি</button>' +
          "</div>" +
          '<p class="billing-hint">প্যানেলটি যে ঠিকানায় খোলা আছে সেই দোকান-ঠিকানা এখানে বসে; মূল প্ল্যাটফর্ম ঠিকানাটিই দিন।</p>' +
        "</div>" +
        '<div class="field"><label>নোট</label><textarea data-api="note">' + esc(api.note || "") + "</textarea></div>" +
      "</div>" +
    "</div>"
  );
}

function renderBilling(settings) {
  $("bManualOn").checked = settings.manualEnabled !== false;
  const grace = Number(settings.defaultGraceDays);
  billingPolicy = {
    autoBan: settings.autoBan === true,
    defaultGraceDays: Number.isFinite(grace) ? Math.min(90, Math.max(0, Math.round(grace))) : 7,
  };
  $("bAutoBan").checked = billingPolicy.autoBan;
  $("bGraceDays").value = billingPolicy.defaultGraceDays;
  $("billingGrid").innerHTML =
    BILLING_CARDS.map((m) => billingCard(m, settings[m.id] || {})).join("") + billingApiCard(settings.api || {});
  const file = $("bmQrFile");
  if (file) file.addEventListener("change", uploadQr);
  const copyHook = $("bmWebhookCopy");
  if (copyHook) {
    copyHook.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText($("bmWebhookUrl").value);
        copyHook.textContent = "✓";
        setTimeout(() => (copyHook.textContent = "কপি"), 1400);
      } catch {
        billingNote("কপি করা যায়নি — লিংকটি হাতে কপি করুন", "err");
      }
    });
  }
}

function collectBilling() {
  const graceRaw = $("bGraceDays").value.trim();
  const grace = graceRaw === "" ? 7 : Number(graceRaw);
  const out = {
    manualEnabled: $("bManualOn").checked,
    autoBan: $("bAutoBan").checked,
    defaultGraceDays: Number.isFinite(grace) ? Math.min(90, Math.max(0, Math.round(grace))) : 7,
    api: {
      enabled: Boolean(document.querySelector('[data-method="api"]').checked),
      provider: "paygate",
      sandbox: false,
    },
  };
  ["baseUrl", "publicKey", "secretKey", "note"].forEach((key) => {
    out.api[key] = document.querySelector('[data-api="' + key + '"]').value;
  });

  BILLING_CARDS.forEach((m) => {
    const card = document.querySelector('[data-card="' + m.id + '"]');
    const row = { enabled: Boolean(card.querySelector('[data-method="' + m.id + '"]').checked) };
    m.fields.forEach((f) => {
      row[f.key] = card.querySelector('[data-field="' + f.key + '"]').value;
    });
    out[m.id] = row;
  });

  return out;
}

async function uploadQr(e) {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append("image", file);
  try {
    const res = await fetch("/api/settings/upload", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
      body: fd,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.path) throw new Error((data && data.message) || "ছবি আপলোড হয়নি");
    const input = document.querySelector('[data-field="imageUrl"]');
    if (input) input.value = data.path;
    const img = $("bmQrImg");
    if (img && img.tagName === "IMG") img.src = data.path;
    else renderBilling(collectBilling());
    billingNote("QR আপলোড হয়েছে — সেভ চাপুন", "ok");
  } catch (err) {
    toast(err.message, "err");
  }
}

$("billingGrid").addEventListener("change", (e) => {
  const sw = e.target.closest("[data-method]");
  if (!sw) return;
  const card = sw.closest(".bm-card");
  if (card) card.classList.toggle("on", sw.checked);
});

let billingNoteTimer;
function billingNote(text, type) {
  const el = $("billingNote");
  if (!el) return;
  el.textContent = text;
  el.className = "theme-note " + (type || "");
  clearTimeout(billingNoteTimer);
  billingNoteTimer = setTimeout(() => {
    el.textContent = "";
    el.className = "theme-note";
  }, 3000);
}

async function loadBillingSettings() {
  try {
    const data = await api("/api/admin/billing/settings");
    renderBilling(data.settings || {});
  } catch (e) {
    toast(e.message, "err");
  }
}

$("billingSaveBtn").addEventListener("click", async () => {
  const btn = $("billingSaveBtn");
  btn.disabled = true;
  btn.textContent = "সেভ হচ্ছে...";
  try {
    const data = await api("/api/admin/billing/settings", {
      method: "PUT",
      body: JSON.stringify({ settings: collectBilling() }),
    });
    renderBilling(data.settings || {});
    billingNote("পেমেন্ট সেটিংস সেভ হয়েছে", "ok");
  } catch (err) {
    billingNote(err.message, "err");
  } finally {
    btn.disabled = false;
    btn.textContent = "সেভ করুন";
  }
});

/* ---------- misc ---------- */
$("logoutBtn").addEventListener("click", () => {
  localStorage.removeItem(TOKEN_KEY);
  location.href = "/admin-login.html";
});

const sidebar = $("sidebar");
const sbOverlay = $("sbOverlay");
document.querySelector(".menu-btn")?.addEventListener("click", () => {
  sidebar.classList.add("open");
  sbOverlay.classList.add("show");
});
sbOverlay.addEventListener("click", () => {
  sidebar.classList.remove("open");
  sbOverlay.classList.remove("show");
});
