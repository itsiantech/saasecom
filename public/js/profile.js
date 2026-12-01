/* ==========================================================================
   Profile ও নিরাপত্তা — যার লগইন, সে-ই নিজের পাসওয়ার্ড ও email বদলায়।
   Owner ও staff দুটোতেই একই API: POST /api/auth/change-password,
   PATCH /api/auth/profile (email বদলাতে বর্তমান পাসওয়ার্ড লাগে)।
   Needs dashboard.js globals: api, toast.  Exposes window.profileCard.
   ========================================================================== */
(function () {
"use strict";

const api = window.api;
const toast = window.toast;

const OVERLAY = "profileOverlay";
let forced = false;

function $(id) {
  return document.getElementById(id);
}

const ROLE_BN = { manager: "ম্যানেজার", editor: "এডিটর", viewer: "ভিউয়ার" };

function whoText(me) {
  const label =
    me.type === "superadmin" ? "সুপার অ্যাডমিন"
    : me.type === "owner" ? "দোকানের মালিক"
    : me.type === "staff" ? "সদস্য · " + (ROLE_BN[me.role] || me.role || "")
    : "অ্যাকাউন্ট";
  return label + " · " + (me.email || "—");
}

function open(opts) {
  forced = Boolean(opts && opts.forced);
  const me = window.panelMe || {};
  $("pfTitle").textContent = forced ? "নিজের পাসওয়ার্ড সেট করুন" : "আমার অ্যাকাউন্ট";
  $("pfSub").textContent = whoText(me);
  $("pfForceNote").hidden = !forced;
  $("pfMailSep").hidden = forced;
  $("pfMailForm").hidden = forced;
  $("pfPassCancel").hidden = forced;
  $("pfCurrent").value = "";
  $("pfNext").value = "";
  $("pfNext2").value = "";
  $("pfName").value = me.name || "";
  $("pfEmail").value = me.email || "";
  $("pfMailPw").value = "";
  $("pfMailPwWrap").hidden = true;
  $(OVERLAY).classList.add("open");
  $("pfCurrent").focus();
}

function close() {
  if (forced) return;
  $(OVERLAY).classList.remove("open");
}

async function savePassword(e) {
  e.preventDefault();
  const current = $("pfCurrent").value;
  const next = $("pfNext").value;
  const again = $("pfNext2").value;
  if (next !== again) return toast("নতুন পাসওয়ার্ড দুটি মিলছে না", "err");
  const btn = $("pfPassSave");
  btn.disabled = true;
  try {
    const res = await api("/api/auth/change-password", {
      method: "POST",
      noRetry: true,
      body: JSON.stringify({ currentPassword: current, newPassword: next }),
    });
    if (!res) throw new Error("Session shesh — page reload kore abar korun");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "পাসওয়ার্ড বদলায়নি");
    toast(data.message || "পাসওয়ার্ড বদলে গেছে", "ok");
    $("pfCurrent").value = $("pfNext").value = $("pfNext2").value = "";
    if (forced) {
      // the panel was frozen until this change — load it properly now
      window.panelMe = Object.assign({}, window.panelMe, { mustChangePassword: false });
      location.reload();
      return;
    }
  } catch (err) {
    toast(err.message, "err");
  } finally {
    btn.disabled = false;
  }
}

async function saveProfile(e) {
  e.preventDefault();
  const me = window.panelMe || {};
  const name = $("pfName").value.trim();
  const email = $("pfEmail").value.trim();
  if (!name) return toast("নাম ফাঁকা রাখবেন না", "err");
  const body = { name: name };
  if (email && email !== (me.email || "")) {
    body.email = email;
    body.currentPassword = $("pfMailPw").value;
    if (!body.currentPassword) return toast("Email বদলাতে বর্তমান পাসওয়ার্ডটি দিন", "err");
  }
  const btn = $("pfMailSave");
  btn.disabled = true;
  try {
    const res = await api("/api/auth/profile", {
      method: "PATCH",
      noRetry: true,
      body: JSON.stringify(body),
    });
    if (!res) throw new Error("Session shesh — page reload kore abar korun");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "সেভ হয়নি");
    const user = data.user || {};
    window.panelMe = Object.assign({}, me, { name: user.name || name, email: user.email || me.email });
    $("uName").textContent = window.panelMe.name;
    $("uEmail").textContent = window.panelMe.email;
    $("avatar").textContent = (window.panelMe.name || "A")[0].toUpperCase();
    $("pfEmail").value = window.panelMe.email;
    $("pfMailPw").value = "";
    $("pfMailPwWrap").hidden = true;
    toast("অ্যাকাউন্ট আপডেট হয়েছে", "ok");
  } catch (err) {
    toast(err.message, "err");
  } finally {
    btn.disabled = false;
  }
}

function wire() {
  if (wire._done) return;
  wire._done = true;
  const trigger = $("profileBtn");
  if (trigger) trigger.addEventListener("click", () => { closeUserMenu(); open(); });
  $("pfPassForm").addEventListener("submit", savePassword);
  $("pfMailForm").addEventListener("submit", saveProfile);
  $("pfPassCancel").addEventListener("click", close);
  $("pfEmail").addEventListener("input", function () {
    const me = window.panelMe || {};
    $("pfMailPwWrap").hidden = this.value.trim() === (me.email || "");
  });
  $(OVERLAY).addEventListener("click", function (e) {
    if (e.target === $(OVERLAY)) close();
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && !forced) close();
  });
}

function closeUserMenu() {
  const panel = document.getElementById("userDockPanel");
  const btn = document.getElementById("userDockBtn");
  if (panel) panel.hidden = true;
  if (btn) btn.setAttribute("aria-expanded", "false");
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", wire);
} else {
  wire();
}

window.profileCard = { open: open, close: close };
})();
