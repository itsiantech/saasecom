/* ==========================================================================
   Staff & Admin — the shop's admin accounts (owner hands out roles).
   Exposes window.staffPage = { open }.
   Needs dashboard.js globals: api, toast, esc, confirmDialog, canWrite.
   ========================================================================== */
(function () {
"use strict";

const api = window.api;
const toast = window.toast;
const esc = window.esc;

const ROOT = "staffRoot";
const OVERLAY = "staffOverlay";
const PW_OVERLAY = "staffPwOverlay";

const ICONS = {
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2 20 3l1 2-2 1 1 2-2 1-1 2-3-3"/></svg>',
  power: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 4v8"/><path d="M7.5 6.5a7 7 0 1 0 9 0"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M4 12.5 9.5 18 20 6.5"/></svg>',
};

// Bengali names for the module chips in the role legend
const MODULE_BN = {
  products: "পণ্য",
  categories: "ক্যাটাগরি",
  brands: "ব্র্যান্ড",
  pages: "পেজ",
  orders: "অর্ডার",
  customers: "ক্রেতা",
  settings: "সেটিংস",
  wholesale: "হোলসেল",
  partialPayment: "আংশিক পেমেন্ট",
  installments: "রিটেইল EMI",
  serverSideTracking: "সার্ভার ট্র্যাকিং",
  flashSales: "ফ্ল্যাশ সেল",
  coupons: "কুপন",
  supplierPortal: "সাপ্লায়ার",
  inventory: "ইনভেন্টরি",
  accounts: "হিসাব-নিকাশ",
  reports: "রিপোর্ট",
  productBuilder: "প্রোডাক্ট বিল্ডার",
  lensSelector: "লেনজ সিলেক্টর",
  books: "বই / ইবুক",
  googleDriveSync: "Google Drive",
  customDomain: "কাস্টম ডোমেইন",
  whiteLabelAdmin: "হোয়াইট-লেবেল অ্যাডমিন",
  analytics: "অ্যানালিটিক্স",
  apiAccess: "API অ্যাক্সেস",
  prioritySupport: "প্রায়োরিটি সাপোর্ট",
  staff: "স্টাফ অ্যাডমিন",
};

const state = {
  rows: [],
  roles: [],
  roleMap: {},
  canCreateManagers: true,
  actorKind: "owner",
  editing: null,
  pwTarget: null,
};

function $(id) {
  return document.getElementById(id);
}

function fmtDateTime(value) {
  if (!value) return "—";
  return new Date(value).toLocaleString("en-GB", {
    day: "numeric", month: "short", year: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
}

// Owner needs to read and send the temp password, so it stays visible
function tempPassword() {
  const alphabet = "abcdefghijkmnpqrstuvwxyz";
  const bytes = new Uint8Array(6);
  (window.crypto || window.msCrypto).getRandomValues(bytes);
  let letters = "";
  for (let i = 0; i < bytes.length; i++) letters += alphabet[bytes[i] % alphabet.length];
  const digits = String(100 + (Date.now() % 900));
  return letters + digits;
}

function open() {
  renderShell();
  loadAll();
}

function renderShell() {
  const root = $(ROOT);
  if (!root) return;
  root.innerHTML = `
    <div class="stf-wrap">
      <div class="stf-card">
        <div class="stf-card-head">
          <h3>রোল কী বোঝায়</h3>
          <span class="hint">রোল তিনটি স্থির — শুধু কার কোন রোল তাই বদলানো যায়</span>
        </div>
        <div class="stf-roles" id="stfRoles"><p class="stf-note">লোড হচ্ছে…</p></div>
      </div>

      <div class="stf-card">
        <div class="stf-card-head">
          <h3>সদস্য তালিকা</h3>
          <span class="hint" id="stfCount">—</span>
        </div>
        <div id="stfTableWrap" style="margin-top:16px;"><p class="stf-note">লোড হচ্ছে…</p></div>
        <p class="stf-note">
          দোকানের <b>মালিক</b> সব সময় পূর্ণ অ্যাক্সেস পান — তিনি তালিকায় দেখানো হয় না।
          নতুন সদস্যকে যে পাসওয়ার্ড দেবেন, সেটি দিয়ে লগইন করার পরে তাকে নিজের পাসওয়ার্ড বদলাতে হবে।
          সদস্য <i>admin.html</i> বা প্যানেল লগইনে নিজের email আর সেই পাসওয়ার্ড দিয়ে ঢুকবেন।
        </p>
      </div>
    </div>
  `;

  const addBtn = $("staffNewBtn");
  if (addBtn && !addBtn._bound) {
    addBtn._bound = true;
    addBtn.addEventListener("click", () => openForm(null));
  }
  const save = $("staffSave");
  if (save && !save._bound) {
    save._bound = true;
    $("staffForm").addEventListener("submit", submitForm);
    $("staffCancel").addEventListener("click", closeModal);
    $("sfRole").addEventListener("change", () => showRoleHint($("sfRole").value));
    $(OVERLAY).addEventListener("click", (e) => { if (e.target === $(OVERLAY)) closeModal(); });
  }
  copyFrom("sfPassword", "sfCopyBtn");
  copyFrom("staffPwInput", "staffPwCopy");
  if ($("staffPwOk") && !$("staffPwOk")._bound) {
    $("staffPwOk")._bound = true;
    $("staffPwOk").addEventListener("click", submitPw);
    $("staffPwCancel").addEventListener("click", closePwModal);
    $("staffPwOverlay").addEventListener("click", (e) => { if (e.target === $(PW_OVERLAY)) closePwModal(); });
  }
}

async function loadAll() {
  await Promise.all([loadRoles(), loadList()]);
}

async function loadRoles() {
  const box = $("stfRoles");
  if (!box) return;
  try {
    const res = await api("/api/staff/roles");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "রোল লোড হয়নি");
    state.roles = data.roles || [];
    state.canCreateManagers = data.canCreateManagers !== false;
    state.actorKind = data.actorKind || "owner";
    state.roleMap = {};
    state.roles.forEach((r) => { state.roleMap[r.key] = r; });
    renderRoles();
    fillRoleSelect();
    renderTable();
  } catch (err) {
    box.innerHTML = `<p class="stf-note">${esc(err.message)}</p>`;
  }
}

async function loadList() {
  const wrap = $("stfTableWrap");
  if (!wrap) return;
  wrap.innerHTML = '<p class="stf-note">লোড হচ্ছে…</p>';
  try {
    const res = await api("/api/staff");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "সদস্য তালিকা পাওয়া যায়নি");
    state.rows = Array.isArray(data) ? data : [];
    renderTable();
  } catch (err) {
    state.rows = [];
    wrap.innerHTML = `<p class="stf-note">${esc(err.message)}</p>`;
  }
}

function moduleChips(modules) {
  const keys = Object.keys(modules || {}).filter((k) => modules[k] !== "none");
  if (!keys.length) return '<span class="stf-mod">কিছুই না</span>';
  return keys
    .map((k) => `<span class="stf-mod ${esc(modules[k])}">${esc(MODULE_BN[k] || k)}${modules[k] === "read" ? " · শুধু দেখা" : ""}</span>`)
    .join("");
}

function renderRoles() {
  const box = $("stfRoles");
  if (!box) return;
  if (!state.roles.length) {
    box.innerHTML = '<p class="stf-note">কোনো রোল সংজ্ঞা পাওয়া যায়নি।</p>';
    return;
  }
  box.innerHTML = state.roles
    .map(
      (role) => `
      <div class="stf-role">
        <h4>${esc(role.bn)} <span>${esc(role.en)}</span></h4>
        <p>${esc(role.desc || "")}</p>
        <div class="stf-mods">${moduleChips(role.modules)}</div>
      </div>`
    )
    .join("");
}

/* ---------------------------- member table ---------------------------- */

function roleLabel(key) {
  const role = state.roleMap[key];
  return role ? role.bn : key;
}

// a manager may not edit, demote or delete another manager
function touchesManagerLocked(row) {
  return state.actorKind === "staff" && row.role === "manager";
}

function renderTable() {
  const wrap = $("stfTableWrap");
  const count = $("stfCount");
  if (!wrap) return;
  if (count) count.textContent = state.rows.length + " জন সদস্য";
  if (!state.rows.length) {
    wrap.innerHTML = '<p class="stf-note">এখনো কোনো সদস্য নেই — “নতুন সদস্য” থেকে প্রথম অ্যাডমিন অ্যাকাউন্টটি খুলুন।</p>';
    return;
  }
  const rows = state.rows
    .map((row) => {
      const locked = touchesManagerLocked(row);
      return `<tr>
        <td>
          <div class="stf-who">
            <div class="stf-avatar">${esc((row.name || "?")[0].toUpperCase())}</div>
            <div style="min-width:0;">
              <div class="stf-name">${esc(row.name)}</div>
              <div class="stf-email">${esc(row.email || "—")}</div>
            </div>
          </div>
        </td>
        <td><span class="stf-chip ${row.role === "manager" ? "warn" : ""}">${esc(roleLabel(row.role))}</span></td>
        <td>
          ${row.isActive ? '<span class="stf-chip on">সক্রিয়</span>' : '<span class="stf-chip off">নিষ্ক্রিয়</span>'}
          ${row.mustChangePassword ? '<span class="stf-chip warn">পাসওয়ার্ড বদলায়নি</span>' : ""}
        </td>
        <td class="stf-cell-date">${esc(fmtDateTime(row.lastLoginAt))}</td>
        <td>
          <div class="stf-row-actions">
            <button type="button" class="icon-btn edit" data-edit="${esc(row.id)}" title="নাম, email বা রোল বদলান"${locked ? " disabled" : ""}>${ICONS.edit}</button>
            <button type="button" class="icon-btn key" data-pw="${esc(row.id)}" title="নতুন পাসওয়ার্ড দিন"${locked ? " disabled" : ""}>${ICONS.key}</button>
            <button type="button" class="icon-btn off" data-toggle="${esc(row.id)}" title="${row.isActive ? "নিষ্ক্রিয় করুন" : "আবার সক্রিয় করুন"}"${locked ? " disabled" : ""}>${ICONS.power}</button>
            <button type="button" class="icon-btn del" data-del="${esc(row.id)}" title="অ্যাকাউন্ট মুছে ফেলুন"${locked ? " disabled" : ""}>${ICONS.trash}</button>
          </div>
        </td>
      </tr>`;
    })
    .join("");
  wrap.innerHTML = `<table class="stf-table">
    <thead><tr><th>সদস্য</th><th>রোল</th><th>অবস্থা</th><th>শেষ লগইন</th><th style="text-align:right;">কাজ</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>`;

  wrap.querySelectorAll("[data-edit]").forEach((btn) => {
    btn.addEventListener("click", () => openForm(state.rows.find((r) => r.id === btn.dataset.edit)));
  });
  wrap.querySelectorAll("[data-pw]").forEach((btn) => {
    btn.addEventListener("click", () => openPwModal(state.rows.find((r) => r.id === btn.dataset.pw)));
  });
  wrap.querySelectorAll("[data-toggle]").forEach((btn) => {
    btn.addEventListener("click", () => toggleActive(state.rows.find((r) => r.id === btn.dataset.toggle)));
  });
  wrap.querySelectorAll("[data-del]").forEach((btn) => {
    btn.addEventListener("click", () => removeMember(state.rows.find((r) => r.id === btn.dataset.del)));
  });
}

/* ------------------------------ add / edit ---------------------------- */

function fillRoleSelect() {
  const sel = $("sfRole");
  if (!sel) return;
  const keep = sel.value;
  const roles = state.roles.filter((r) => state.canCreateManagers || r.key !== "manager");
  sel.innerHTML = roles
    .map((r) => `<option value="${esc(r.key)}">${esc(r.bn)} — ${esc(r.en)}</option>`)
    .join("");
  if (keep && roles.some((r) => r.key === keep)) sel.value = keep;
  else if (!sel.value) sel.value = roles.length ? roles[roles.length - 1].key : "viewer";
  showRoleHint(sel.value);
}

function showRoleHint(key) {
  const hint = $("sfRoleHint");
  const role = state.roleMap[key];
  if (hint) hint.textContent = role ? role.desc : "";
}

function openForm(row) {
  state.editing = row;
  const title = $("staffModalTitle");
  if (title) title.textContent = row ? "সদস্য এডিট" : "নতুন সদস্য";
  $("sfName").value = row ? row.name || "" : "";
  $("sfEmail").value = row ? row.email || "" : "";
  fillRoleSelect();
  if (row) $("sfRole").value = row.role;
  $("sfRole").disabled = Boolean(row && touchesManagerLocked(row));
  const passField = $("sfPassField");
  if (passField) passField.hidden = Boolean(row);
  $("sfPassword").value = row ? "" : tempPassword();
  resetCopy($("sfCopyBtn"));
  $(OVERLAY).classList.add("open");
  $("sfName").focus();
}

function closeModal() {
  $(OVERLAY).classList.remove("open");
  state.editing = null;
}

async function submitForm(e) {
  e.preventDefault();
  const body = {
    name: $("sfName").value.trim(),
    email: $("sfEmail").value.trim(),
    role: $("sfRole").value,
  };
  const editing = state.editing;
  if (!editing) body.password = $("sfPassword").value;
  if (!body.name) return toast("নাম লিখুন", "err");
  if (!body.email) return toast("Email লিখুন", "err");

  const btn = $("staffSave");
  btn.disabled = true;
  try {
    const res = await api(editing ? "/api/staff/" + editing.id : "/api/staff", {
      method: editing ? "PUT" : "POST",
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "সেভ হয়নি");
    closeModal();
    toast(editing ? "সদস্য আপডেট হয়েছে" : "নতুন সদস্য তৈরি হয়েছে — পাসওয়ার্ডটি ওনাকে পাঠিয়ে দিন", "ok");
    await loadList();
  } catch (err) {
    toast(err.message, "err");
  } finally {
    btn.disabled = false;
  }
}

async function toggleActive(row) {
  if (!row) return;
  const btn = document.querySelector("[data-toggle='" + row.id + "']");
  if (btn) btn.disabled = true;
  try {
    const res = await api("/api/staff/" + row.id, {
      method: "PUT",
      body: JSON.stringify({ isActive: !row.isActive }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "পরিবর্তন হয়নি");
    toast(row.isActive ? "সদস্য নিষ্ক্রিয় — লগইন ও প্যানেল বন্ধ" : "সদস্য আবার সক্রিয়", "ok");
    await loadList();
  } catch (err) {
    toast(err.message, "err");
    if (btn) btn.disabled = false;
  }
}

async function removeMember(row) {
  if (!row) return;
  const ok = await window.confirmDialog({
    title: "অ্যাকাউন্ট মুছে ফেলবেন?",
    text: `"${row.name}" (${row.email}) আর প্যানেলে ঢুকতে পারবেন না। এটি ফেরত আসবে না।`,
    okLabel: "মুছে ফেলুন",
  });
  if (!ok) return;
  try {
    const res = await api("/api/staff/" + row.id, { method: "DELETE" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "ডিলিট হয়নি");
    toast("সদস্যের অ্যাকাউন্ট মুছে ফেলা হয়েছে", "ok");
    await loadList();
  } catch (err) {
    toast(err.message, "err");
  }
}

/* --------------------------- password reset --------------------------- */

function openPwModal(row) {
  if (!row) return;
  state.pwTarget = row;
  $("staffPwWho").textContent = row.name + " · " + (row.email || "") + " — " + roleLabel(row.role);
  $("staffPwInput").value = tempPassword();
  $(PW_OVERLAY).classList.add("open");
  $("staffPwInput").focus();
}

function closePwModal() {
  $(PW_OVERLAY).classList.remove("open");
  state.pwTarget = null;
}

async function submitPw() {
  const row = state.pwTarget;
  if (!row) return;
  const password = $("staffPwInput").value;
  const btn = $("staffPwOk");
  btn.disabled = true;
  try {
    const res = await api("/api/staff/" + row.id + "/password", { method: "PUT", body: JSON.stringify({ password }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "সেট হয়নি");
    closePwModal();
    toast(data.message || "নতুন পাসওয়ার্ড সেট হয়েছে", "ok");
    await loadList();
  } catch (err) {
    toast(err.message, "err");
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------- copy --------------------------------- */

function resetCopy(btn) {
  if (!btn) return;
  btn.classList.remove("done");
  btn.innerHTML = ICONS.copy + "<span>কপি</span>";
}

function copyFrom(inputId, btnId) {
  const input = $(inputId);
  const btn = $(btnId);
  if (!input || !btn) return;
  resetCopy(btn);
  if (btn._bound) return;
  btn._bound = true;
  btn.addEventListener("click", function () {
    const value = input.value;
    if (!value) return;
    copyText(value).then(function () {
      btn.classList.add("done");
      btn.innerHTML = ICONS.check + "<span>কপি হয়েছে</span>";
      setTimeout(function () { resetCopy(btn); }, 1800);
    }).catch(function () {
      toast("কপি করা যাচ্ছে না — লিখে নিন", "err");
    });
  });
}

function copyText(value) {
  if (navigator.clipboard && navigator.clipboard.writeText) return navigator.clipboard.writeText(value);
  return new Promise(function (resolve, reject) {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const done = document.execCommand("copy");
    document.body.removeChild(ta);
    done ? resolve() : reject(new Error("copy failed"));
  });
}

/* --------------------------- modal wiring ----------------------------- */

window.staffPage = { open };
})();
