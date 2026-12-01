/* ==========================================================================
   Google Drive sync — store owner pane (Settings → Integrations).
   Status / connect / disconnect / test row / event settings / export / log.
   Backend: /api/integrations/google/* — token kokhono ei pane e ashe na,
   shudhu connected email + sheet link.
   ========================================================================== */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const toast = (msg, type) => {
    if (typeof window.toast === "function") window.toast(msg, type === "err" ? "err" : "ok");
  };
  const api = (url, options) => window.ApiSession.request(url, options);

  const BADGE = {
    active: { text: "Active", cls: "gd-ok" },
    needs_reconnect: { text: "আবার Connect করুন", cls: "gd-err" },
    needs_attention: { text: "অ্যাটেনশন দরকার", cls: "gd-warn" },
  };

  function fmtTime(v) {
    if (!v) return "—";
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return String(v);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function resultEl(id) {
    return {
      ok(msg) {
        const el = $(id);
        if (!el) return;
        el.textContent = msg;
        el.className = "sst-result is-ok";
      },
      err(msg) {
        const el = $(id);
        if (!el) return;
        el.textContent = msg;
        el.className = "sst-result is-err";
      },
    };
  }

  async function fetchJson(url, options) {
    const res = await api(url, options);
    if (!res) throw new Error("Session shesh — abar login korun");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || "Request fail hoyeche");
    return data;
  }

  // callback theke fire ashar por ?google=ok|denied|error — ekbar dekhanoi, tarpor URL theke muche dei
  function handleCallbackParam() {
    let mode = "";
    try {
      mode = new URLSearchParams(location.search).get("google") || "";
    } catch {
      return;
    }
    if (!mode) return;
    if (mode === "ok") toast("Google connect hoyeche — order sync cholche", "ok");
    else if (mode === "denied") toast("Google connect deny kora hoyeche", "err");
    else toast("Google connect e kichhu bhul hoyeche — abar chesta korun", "err");
    try {
      const url = new URL(location.href);
      url.searchParams.delete("google");
      history.replaceState(null, "", url.pathname + url.search);
    } catch {
      /* ignore */
    }
  }

  function renderStatus(d) {
    const badge = $("gdBadge");
    if (!badge) return;
    if (!d.connected) {
      badge.textContent = "Connect kora nei";
      badge.className = "gd-badge gd-muted";
      $("gdNotConnected").hidden = false;
      $("gdConnected").hidden = true;
      $("gdSettingsCard").hidden = true;
      $("gdExportCard").hidden = true;
      $("gdLogCard").hidden = true;
      return;
    }

    const b = BADGE[d.status] || BADGE.active;
    badge.textContent = b.text;
    badge.className = "gd-badge " + b.cls;
    $("gdNotConnected").hidden = true;
    $("gdConnected").hidden = false;
    $("gdSettingsCard").hidden = false;
    $("gdExportCard").hidden = false;
    $("gdLogCard").hidden = false;

    const row = (label, valueHtml) =>
      `<div class="gd-meta-row"><span>${esc(label)}</span><b>${valueHtml}</b></div>`;
    const meta = $("gdMeta");
    meta.innerHTML =
      row("Google account", esc(d.email || "—")) +
      row(
        "Sheet",
        d.sheetUrl
          ? `<a href="${esc(d.sheetUrl)}" target="_blank" rel="noopener">Sheet e jaan</a>`
          : "Sheet nei"
      ) +
      row(
        "Last sync",
        d.lastSyncAt ? esc(fmtTime(d.lastSyncAt)) : "এখনও কিছু sync হয়নি"
      ) +
      row("Failed", d.failCount > 0 ? `<span class="gd-bad">${esc(d.failCount)}</span>` : "0");

    const att = $("gdAttention");
    if (d.status === "needs_attention" && d.attentionMessage) {
      att.hidden = false;
      att.innerHTML = `<strong>অ্যাটেনশন দরকার:</strong> ${esc(d.attentionMessage)}`;
    } else {
      att.hidden = true;
    }

    const acts = $("gdActions");
    const buttons = [];
    buttons.push(`<button class="pf-btn-sm" type="button" id="gdTestRowBtn">Test row</button>`);
    if (d.status === "needs_attention") {
      buttons.push(`<button class="pf-btn-sm" type="button" id="gdRepairBtn">Repair headers</button>`);
    }
    buttons.push(`<button class="pf-btn-sm pf-btn-danger" type="button" id="gdDisconnectBtn">Disconnect</button>`);
    acts.innerHTML = buttons.join("");

    const testBtn = $("gdTestRowBtn");
    if (testBtn) {
      testBtn.addEventListener("click", async () => {
        testBtn.disabled = true;
        try {
          const r = await fetchJson("/api/integrations/google/test-row", { method: "POST" });
          toast(`Test row sheet e add hoyeche (row ${r.rowIndex}) — Sheet khule dekhun`, "ok");
          loadStatus();
        } catch (err) {
          toast(err.message, "err");
        } finally {
          testBtn.disabled = false;
        }
      });
    }
    const repairBtn = $("gdRepairBtn");
    if (repairBtn) {
      repairBtn.addEventListener("click", async () => {
        repairBtn.disabled = true;
        try {
          const r = await fetchJson("/api/integrations/google/repair-headers", { method: "POST" });
          toast("Header thik hoyeche: " + (r.repaired || []).join(", "), "ok");
          loadStatus();
        } catch (err) {
          toast(err.message, "err");
        } finally {
          repairBtn.disabled = false;
        }
      });
    }
    const discBtn = $("gdDisconnectBtn");
    if (discBtn) {
      discBtn.addEventListener("click", async () => {
        if (!window.confirm("Google Drive sync bondho korben? Sheet ta apnar Drive e thekei jabe, shudhu app ar likhte parbe na.")) return;
        discBtn.disabled = true;
        try {
          await fetchJson("/api/integrations/google/disconnect", { method: "POST" });
          toast("Disconnect hoyeche", "ok");
          loadStatus();
        } catch (err) {
          toast(err.message, "err");
        } finally {
          discBtn.disabled = false;
        }
      });
    }

    renderSettings(d);
  }

  function renderSettings(d) {
    const ev = d.syncEvents || {};
    $("gdEventNewOrder").checked = ev.newOrder !== false;
    $("gdEventStatusChange").checked = ev.statusChange !== false;
    $("gdEventPayment").checked = ev.payment !== false;
    $("gdEventCourier").checked = ev.courier !== false;
    $("gdPhoneMasking").checked = !!d.phoneMasking;
  }

  async function loadStatus() {
    try {
      const d = await fetchJson("/api/integrations/google/status");
      renderStatus(d);
    } catch (err) {
      toast(err.message, "err");
    }
  }

  async function loadLog() {
    try {
      const d = await fetchJson("/api/integrations/google/log");
      const body = $("gdLogBody");
      if (!body) return;
      const rows = d.log || [];
      if (!rows.length) {
        body.innerHTML = '<tr><td colspan="5" class="gd-dim">Log nei</td></tr>';
        return;
      }
      body.innerHTML = rows
        .map((r) => {
          const ok = r.success !== false;
          return (
            `<tr><td class="gd-dim">${esc(fmtTime(r.createdAt))}</td>` +
            `<td>${esc(r.action || "")}</td>` +
            `<td class="gd-dim">${esc(r.orderId ? String(r.orderId).slice(-8) : "—")}</td>` +
            `<td>${esc(r.message || "")}</td>` +
            `<td class="${ok ? "gd-ok" : "gd-fail"}">${ok ? "✓" : "✗"}</td></tr>`
          );
        })
        .join("");
    } catch (err) {
      toast(err.message, "err");
    }
  }

  async function connect() {
    try {
      const url = new URL(location.href);
      url.searchParams.delete("google");
      const returnTo = url.origin + url.pathname + url.search;
      const d = await fetchJson(
        "/api/integrations/google/connect?returnTo=" + encodeURIComponent(returnTo)
      );
      if (!d.url) throw new Error("Connect URL pawa jayni");
      location.href = d.url;
    } catch (err) {
      toast(err.message, "err");
    }
  }

  async function saveSettings() {
    const result = resultEl("gdSaveSettingsResult");
    const btn = $("gdSaveSettingsBtn");
    btn.disabled = true;
    try {
      const d = await fetchJson("/api/integrations/google/settings", {
        method: "PATCH",
        body: JSON.stringify({
          syncEvents: {
            newOrder: $("gdEventNewOrder").checked,
            statusChange: $("gdEventStatusChange").checked,
            payment: $("gdEventPayment").checked,
            courier: $("gdEventCourier").checked,
          },
          phoneMasking: $("gdPhoneMasking").checked,
        }),
      });
      result.ok("Save hoyeche");
      renderStatus(d);
      setTimeout(() => result.ok(""), 2500);
    } catch (err) {
      result.err(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  async function exportRange() {
    const result = resultEl("gdExportResult");
    const from = $("gdExportFrom").value;
    const to = $("gdExportTo").value;
    if (!from || !to) {
      result.err("From ar To date din");
      return;
    }
    const btn = $("gdExportBtn");
    btn.disabled = true;
    try {
      const d = await fetchJson("/api/integrations/google/export", {
        method: "POST",
        body: JSON.stringify({ from, to }),
      });
      if (!d.total) {
        result.ok("Ei range e kono order nei");
      } else {
        result.ok(`${d.total} ta order — ${d.queued} ta queue e pathano (${d.skipped} ta agei synced)`);
      }
      loadLog();
    } catch (err) {
      result.err(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  function bind() {
    const pane = document.querySelector('.settings-pane[data-pane="google-drive"]');
    if (pane) {
      // ei pane er input/change FormGuard er settings draft e jabe na
      ["input", "change"].forEach((evt) => {
        pane.addEventListener(evt, (e) => e.stopPropagation());
      });
    }
    const menuBtn = document.querySelector('#settingsMenu .settings-menu-item[data-pane="google-drive"]');
    if (menuBtn) {
      menuBtn.addEventListener("click", () => {
        loadStatus();
        loadLog();
      });
    }
    $("gdConnectBtn").addEventListener("click", connect);
    $("gdSaveSettingsBtn").addEventListener("click", saveSettings);
    $("gdExportBtn").addEventListener("click", exportRange);
    $("gdRetryBtn").addEventListener("click", async () => {
      const btn = $("gdRetryBtn");
      btn.disabled = true;
      try {
        const d = await fetchJson("/api/integrations/google/retry", { method: "POST" });
        toast(d.queued ? `${d.queued} ta event abar queue e pathano hoyeche` : "Retry korar kichhu nei — shob fresh ache", "ok");
        loadLog();
      } catch (err) {
        toast(err.message, "err");
      } finally {
        btn.disabled = false;
      }
    });
    $("gdRefreshLogBtn").addEventListener("click", loadLog);

    // export date default: last 30 days
    const toInput = $("gdExportTo");
    const fromInput = $("gdExportFrom");
    const today = new Date();
    const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    toInput.value = iso(today);
    const fromDate = new Date(today.getTime() - 29 * 86400000);
    fromInput.value = iso(fromDate);
  }

  document.addEventListener("DOMContentLoaded", () => {
    handleCallbackParam();
    bind();
    loadStatus();
    loadLog();
  });
})();
