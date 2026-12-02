/* ==========================================================================
   Pages (CMS) — "Page List" + "Add New Page" with a self-hosted TinyMCE.
   Exposes window.pagesPage = { open, edit, newPage }.
   Uses dashboard.js globals: ApiSession, toast, esc, confirmDialog, canWrite,
   switchView. Row/table chrome reuses the product-catalog (pc-*) classes so
   the screen looks native to the panel.
   ========================================================================== */
(function () {
  "use strict";

  const TINY_SRC = "/js/vendor/tinymce/tinymce.min.js";
  const TINY_BASE = "/js/vendor/tinymce";

  const ICONS = {
    search:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
    trash:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/></svg>',
    restore:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M4 12.5 9.5 18 20 6.5"/></svg>',
    image:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.8"/><path d="m4 18 5-5 4 3 3-2 4 4"/></svg>',
  };

  const TABS = [
    { key: "", label: "All", count: "all" },
    { key: "published", label: "Published", count: "published" },
    { key: "draft", label: "Draft", count: "draft" },
    { key: "trashed", label: "Trash", count: "trashed" },
  ];

  const state = {
    tab: "",
    search: "",
    rows: [],
    counts: { all: 0, draft: 0, published: 0, trashed: 0 },
    sel: new Set(),
    storeUrl: null,
    loaded: false,
    loading: false,
    form: null,
    formPending: false,
    searching: false,
    file: null,
    imageRemoved: false,
    editor: null,
    tinyLoading: null,
  };

  function $(id) {
    return document.getElementById(id);
  }

  async function call(method, url, data) {
    const opts = { method };
    if (data !== undefined && data !== null) opts.body = data;
    const res = await window.ApiSession.request(url, opts);
    if (!res) throw new Error("Session shesh — abar login korun");
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.message || "Request fail (" + res.status + ")");
    }
    return res.json();
  }

  function fmtDate(value) {
    if (!value) return "—";
    const d = new Date(value);
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  }

  function writable() {
    return typeof window.canWrite !== "function" || window.canWrite("pages");
  }

  // "" means "no storefront origin known yet" — a relative /page/x would open
  // on the panel host, where Express has no such route.
  function siteUrl(slug) {
    if (!slug || !state.storeUrl) return "";
    return state.storeUrl + "/page/" + encodeURIComponent(slug);
  }

  async function loadStoreUrl() {
    if (state.storeUrl !== null) return;
    try {
      const store = await call("GET", "/api/stores/current");
      state.storeUrl = String((store && store.storefrontUrl) || "").replace(/\/$/, "");
    } catch {
      state.storeUrl = "";
    }
  }

  /* ---------------------------------------------------------------- *
   * Page List
   * ---------------------------------------------------------------- */
  async function loadList() {
    state.loading = true;
    renderList();
    const q = [];
    if (state.tab) q.push("status=" + encodeURIComponent(state.tab));
    if (state.search) q.push("search=" + encodeURIComponent(state.search));
    try {
      const data = await call("GET", "/api/pages" + (q.length ? "?" + q.join("&") : ""));
      state.rows = data.pages || [];
      state.counts = Object.assign({ all: 0, draft: 0, published: 0, trashed: 0 }, data.counts || {});
      state.loaded = true;
    } catch (err) {
      state.rows = [];
      window.toast(err.message, "err");
    }
    state.loading = false;
    renderList();
  }

  function pill(row) {
    if (row.status === "published") return '<span class="pg-pill pub">Published</span>';
    if (row.status === "trashed") return '<span class="pg-pill trash">Trashed</span>';
    return '<span class="pg-pill draft">Draft</span>';
  }

  function thumb(row) {
    if (row.image) {
      return '<span class="pc-thumb pg-thumb"><img src="' + window.esc(row.image) + '" alt="" /></span>';
    }
    return '<span class="pc-thumb pg-thumb pg-thumb-empty">' + ICONS.image + "</span>";
  }

  function bulkBar() {
    if (!writable() || !state.sel.size) return "";
    const n = state.sel.size;
    const inTrash = state.tab === "trashed";
    const btns = inTrash
      ? '<button type="button" data-bulk="restore">' + ICONS.restore + " Restore</button>" +
        '<button type="button" class="danger" data-bulk="permanent">' + ICONS.trash + " Delete forever</button>"
      : '<button type="button" data-bulk="publish">' + ICONS.check + " Publish</button>" +
        '<button type="button" data-bulk="draft">Make draft</button>' +
        '<button type="button" class="danger" data-bulk="trash">' + ICONS.trash + " Trash</button>";
    return (
      '<div class="pc-bulk-bar">' +
      '<span class="pc-bulk-count">' + n + " টা নির্বাচিত</span>" +
      btns +
      '<button type="button" data-bulk="clear">বাতিল</button>' +
      "</div>"
    );
  }

  function rowHtml(row) {
    const trashed = row.status === "trashed";
    const acts = writable()
      ? '<div class="pc-row-actions">' +
        (trashed
          ? '<button type="button" class="icon-btn edit" data-restore="' + row._id + '" title="Restore" aria-label="Restore">' + ICONS.restore + "</button>"
          : '<button type="button" class="icon-btn edit" data-edit="' + row._id + '" title="Edit" aria-label="Edit">' + ICONS.edit + "</button>") +
        (trashed
          ? '<button type="button" class="icon-btn del" data-permanent="' + row._id + '" title="Delete forever" aria-label="Delete forever">' + ICONS.trash + "</button>"
          : '<button type="button" class="icon-btn del" data-trash="' + row._id + '" title="Trash" aria-label="Trash">' + ICONS.trash + "</button>") +
        "</div>"
      : "";
    return (
      '<tr data-row="' + row._id + '">' +
      '<td class="pg-check">' +
      (writable()
        ? '<input type="checkbox" data-select="' + row._id + '" aria-label="Select ' + window.esc(row.title || row.slug) + '" ' +
          (state.sel.has(row._id) ? "checked" : "") + " />"
        : "") +
      "</td>" +
      "<td>" + thumb(row) + "</td>" +
      "<td>" +
      '<div class="pg-title">' + window.esc(row.title || "(untitled)") + "</div>" +
      '<div class="pg-slug">/page/' + window.esc(row.slug || "—") + "</div>" +
      (row.description ? '<div class="pg-excerpt">' + window.esc(row.description) + "</div>" : "") +
      "</td>" +
      "<td>" + pill(row) + "</td>" +
      '<td class="stf-cell-date">' + fmtDate(row.updatedAt) + "</td>" +
      '<td class="pg-actions">' +
      // a draft or trashed page 404s on the storefront, so offer the link only
      // where it resolves
      (row.status === "published" && siteUrl(row.slug)
        ? '<a class="icon-btn" href="' + window.esc(siteUrl(row.slug)) + '" target="_blank" rel="noopener" title="সাইটে দেখুন" aria-label="View on site">' +
          ICONS.eye + "</a>"
        : "") +
      acts +
      "</td>" +
      "</tr>"
    );
  }

  function renderList() {
    const root = $("pagesRoot");
    if (!root) return;
    const chips = TABS.map(
      (t) =>
        '<button type="button" class="pc-chip" data-tab="' + t.key + '" aria-pressed="' +
        (state.tab === t.key ? "true" : "false") + '">' + t.label +
        ' <span class="pg-count">' + (state.counts[t.count] || 0) + "</span></button>"
    ).join("");

    const body = state.loading
      ? '<div class="pc-empty">লোড হচ্ছে…</div>'
      : state.rows.length
        ? '<div class="pc-table-wrap"><table class="pc-table pg-table"><thead><tr>' +
          '<th class="pg-check">' +
          (writable() ? '<input type="checkbox" id="pgSelectAll" aria-label="Select all" />' : "") +
          "</th><th>ছবি</th><th>পেজ</th><th>অবস্থা</th><th>হালনাগাদ</th><th></th>" +
          "</tr></thead><tbody>" +
          state.rows.map(rowHtml).join("") +
          "</tbody></table></div>"
        : '<div class="pc-empty">' +
          (state.search
            ? "এই নামে কোনো পেজ নেই"
            : state.tab
              ? "এই তালিকায় এখনো পেজ নেই"
              : "এখনো কোনো পেজ তৈরি হয়নি") +
          (writable() && !state.tab && !state.search
            ? '<div class="pg-empty-act"><button type="button" class="btn-gold" data-new>প্রথম পেজ তৈরি করুন</button></div>'
            : "") +
          "</div>";

    root.innerHTML =
      '<div class="pg-wrap">' +
      '<div class="pc-filter-bar">' +
      chips +
      '<label class="pc-search">' + ICONS.search +
      '<input type="search" id="pgSearch" placeholder="নাম বা স্লাগ খুঁজুন…" value="' + window.esc(state.search) + '" />' +
      "</label>" +
      "</div>" +
      bulkBar() +
      body +
      "</div>";

    bindList(root);
  }

  function bindList(root) {
    root.querySelectorAll("[data-tab]").forEach((b) => {
      b.addEventListener("click", () => {
        state.tab = b.dataset.tab;
        state.sel.clear();
        loadList();
      });
    });

    const search = $("pgSearch");
    if (search) {
      search.oninput = () => {
        state.search = search.value.trim();
        state.searching = true;
        clearTimeout(search._t);
        search._t = setTimeout(loadList, 300);
      };
      // typing must not blur/re-render the whole list on every key
      search.onkeydown = (e) => {
        if (e.key === "Enter") e.preventDefault();
      };
    }

    root.querySelectorAll("[data-select]").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) state.sel.add(cb.dataset.select);
        else state.sel.delete(cb.dataset.select);
        syncSelection();
      });
    });

    const all = $("pgSelectAll");
    if (all) {
      all.checked = state.rows.length > 0 && state.rows.every((r) => state.sel.has(r._id));
      all.addEventListener("change", () => {
        state.rows.forEach((r) => (all.checked ? state.sel.add(r._id) : state.sel.delete(r._id)));
        renderList();
      });
    }

    root.querySelectorAll("[data-new]").forEach((b) => b.addEventListener("click", newPage));

    root.querySelectorAll("[data-edit]").forEach((b) =>
      b.addEventListener("click", () => edit(b.dataset.edit))
    );
    root.querySelectorAll("[data-trash]").forEach((b) =>
      b.addEventListener("click", () => trashOne(b.dataset.trash))
    );
    root.querySelectorAll("[data-restore]").forEach((b) =>
      b.addEventListener("click", () => restoreOne(b.dataset.restore))
    );
    root.querySelectorAll("[data-permanent]").forEach((b) =>
      b.addEventListener("click", () => permanentOne(b.dataset.permanent))
    );
    root.querySelectorAll("[data-bulk]").forEach((b) =>
      b.addEventListener("click", () => runBulk(b.dataset.bulk))
    );

    // row click (except controls) opens the editor — same feel as the catalog
    root.querySelectorAll("tr[data-row]").forEach((tr) => {
      tr.addEventListener("click", (e) => {
        if (!writable() || e.target.closest("input, button, a, label")) return;
        edit(tr.dataset.row);
      });
    });

    // the list re-renders on every debounced keystroke — put the caret back
    if (state.searching) {
      state.searching = false;
      const el = $("pgSearch");
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }
  }

  function syncSelection() {
    const bar = document.querySelector("#pagesRoot .pc-bulk-bar");
    const count = bar && bar.querySelector(".pc-bulk-count");
    if (!state.sel.size) {
      if (bar) bar.remove();
      return;
    }
    if (!bar) {
      renderList();
      return;
    }
    if (count) count.textContent = state.sel.size + " টা নির্বাচিত";
  }

  async function runBulk(action) {
    if (action === "clear") {
      state.sel.clear();
      renderList();
      return;
    }
    const n = state.sel.size;
    if (!n) return;
    if (action === "permanent") {
      const ok = await window.confirmDialog({
        title: "পেজ স্থায়ীভাবে মুছে ফেলবেন?",
        text: n + " টা পেজ আর ফেরত পাওয়া যাবে না।",
        okLabel: "হ্যাঁ, মুছুন",
        okClass: "btn-gold",
      });
      if (!ok) return;
    }
    try {
      const res = await call("POST", "/api/pages/bulk", JSON.stringify({ action, ids: [...state.sel] }));
      state.sel.clear();
      window.toast((res.affected || 0) + " টা পেজে '" + action + "' হয়েছে", "ok");
      loadList();
    } catch (err) {
      window.toast(err.message, "err");
    }
  }

  async function trashOne(id) {
    try {
      await call("DELETE", "/api/pages/" + id);
      state.sel.delete(id);
      window.toast("ট্র্যাশে নেওয়া হয়েছে", "ok");
      loadList();
    } catch (err) {
      window.toast(err.message, "err");
    }
  }

  async function restoreOne(id) {
    try {
      await call("PATCH", "/api/pages/" + id + "/restore");
      window.toast("পেজ ফিরিয়ে আনা হয়েছে", "ok");
      loadList();
    } catch (err) {
      window.toast(err.message, "err");
    }
  }

  async function permanentOne(id) {
    const ok = await window.confirmDialog({
      title: "স্থায়ীভাবে মুছে ফেলবেন?",
      text: "পেজটি আর ফেরত পাওয়া যাবে না।",
      okLabel: "হ্যাঁ, মুছুন",
    });
    if (!ok) return;
    try {
      await call("DELETE", "/api/pages/" + id + "/permanent");
      state.sel.delete(id);
      window.toast("মুছে ফেলা হয়েছে", "ok");
      loadList();
    } catch (err) {
      window.toast(err.message, "err");
    }
  }

  /* ---------------------------------------------------------------- *
   * Add / edit form
   * ---------------------------------------------------------------- */
  function blankForm() {
    return {
      _id: null, title: "", slug: "", description: "", image: "", body: "",
      status: "draft", metaTitle: "", metaDescription: "", noIndex: false,
    };
  }

  function newPage() {
    state.form = blankForm();
    state.formPending = true;
    state.file = null;
    state.imageRemoved = false;
    window.switchView("add-page");
  }

  async function edit(id) {
    try {
      const data = await call("GET", "/api/pages/" + id);
      if (!data.page) throw new Error("Page pawa jayni");
      state.form = data.page;
      state.formPending = true;
      state.file = null;
      state.imageRemoved = false;
      window.switchView("add-page");
    } catch (err) {
      window.toast(err.message, "err");
    }
  }

  function formHtml() {
    const f = state.form || blankForm();
    const editing = !!f._id;
    const img = state.file ? URL.createObjectURL(state.file) : f.image;
    return (
      '<form class="cat-form pg-form" id="pageForm" novalidate>' +
      '<div class="pg-layout">' +
      '<div class="pg-main">' +
      '<div class="cat-form-head">' +
      "<h3>" + (editing ? "Edit Page" : "Add New Page") + "</h3>" +
      (editing ? '<button type="button" class="cat-reset" id="pgResetBtn">রিসেট</button>' : "") +
      "</div>" +

      '<div class="field"><label for="pgTitle">Title</label>' +
      '<input id="pgTitle" type="text" maxlength="200" placeholder="যেমন: About Us" value="' + window.esc(f.title) + '" /></div>' +

      '<div class="field"><label for="pgSlug">Slug</label>' +
      '<input id="pgSlug" type="text" maxlength="200" placeholder="auto-generated if empty" value="' + window.esc(f.slug) + '" />' +
      '<p class="hint">ঠিকানা: /page/&lt;slug&gt; — ফাঁকা রাখলে নাম থেকে তৈরি হবে, কপি হলে -2, -3 বসবে।</p></div>' +

      '<div class="field"><label for="pgDesc">Description</label>' +
      '<textarea id="pgDesc" rows="2" maxlength="500" placeholder="ছোট বিবরণ (মেটা ও লিস্টে দেখানো হয়)">' +
      window.esc(f.description) + "</textarea></div>" +

      '<div class="field"><label for="pageBodyInput">কনটেন্ট</label>' +
      '<textarea id="pageBodyInput">' + window.esc(f.body) + "</textarea>" +
      '<p class="hint">টেক্সট, ছবি, ভিডিও (YouTube/Vimeo), টেবিল — সব এখান থেকেই।</p></div>' +
      "</div>" /* /pg-main */ +

      '<aside class="pg-side">' +
      '<div class="pg-card">' +
      "<h4>প্রকাশ</h4>" +
      '<div class="pg-status-row">' +
      '<label class="switch" title="Published">' +
      '<input type="checkbox" id="pgPublish" ' + (f.status === "published" ? "checked" : "") + " />" +
      "<span class=\"slider\"></span></label>" +
      '<span class="pg-status-text" id="pgStatusText">' +
      (f.status === "published" ? "Published — সাইটে দেখা যাচ্ছে" : "Draft — শুধু অ্যাডমিনে") +
      "</span></div>" +
      '<div class="pg-form-foot">' +
      '<button type="submit" class="btn-gold" id="pgSaveBtn">সেভ করুন</button>' +
      '<button type="button" class="btn-ghost" id="pgCancelBtn">বাতিল</button>' +
      "</div>" +
      "</div>" /* /card */ +

      '<div class="pg-card">' +
      "<h4>ছবি</h4>" +
      '<div class="img-uploader">' +
      '<div class="img-preview" id="pgImagePreview">' +
      (img ? '<img src="' + window.esc(img) + '" alt="" />' : "<span>No image</span>") +
      "</div>" +
      '<div class="img-actions">' +
      '<button type="button" class="btn-ghost sm" id="pgImageBtn">Upload</button>' +
      '<button type="button" class="btn-ghost sm danger" id="pgImageRemove"' + (img ? "" : " hidden") + ">Remove</button>" +
      "</div>" +
      '<input type="file" id="pgImageInput" accept="image/*" hidden />' +
      "</div>" +
      '<p class="hint">পেজের হেডার/কার্ডে এই ছবি দেখানো হয় (JPG/PNG/WebP)।</p>' +
      "</div>" /* /card */ +

      '<div class="pg-card">' +
      "<h4>SEO</h4>" +
      '<div class="field"><label for="pgMetaTitle">Meta title</label>' +
      '<input id="pgMetaTitle" type="text" maxlength="120" placeholder="ফাঁকা থাকলে পেজের নাম" value="' +
      window.esc(f.metaTitle) + '" /></div>' +
      '<div class="field"><label for="pgMetaDesc">Meta description</label>' +
      '<textarea id="pgMetaDesc" rows="3" maxlength="300">' + window.esc(f.metaDescription) + "</textarea></div>" +
      '<div class="field pg-noindex"><label class="switch">' +
      '<input type="checkbox" id="pgNoIndex" ' + (f.noIndex ? "checked" : "") + " /><span class=\"slider\"></span></label>" +
      "<span>Search engine থেকে লুকান (noindex)</span></div>" +
      "</div>" /* /card */ +

      (editing
        ? '<div class="pg-card"><h4>ঠিকানা</h4>' +
          // same rule as the list: a draft or trashed row 404s on the site
          (f.status === "published" && siteUrl(f.slug)
            ? '<a class="pg-view-link" href="' + window.esc(siteUrl(f.slug)) + '" target="_blank" rel="noopener">' +
              ICONS.eye + " সাইটে দেখুন</a>"
            : '<p class="hint">' +
              (f.status === "published"
                ? "Store Settings এ সাইটের ঠিকানা (storefront URL) দিলে এখান থেকে খোলা যাবে।"
                : "Publish করলে পেজটি সাইটে দেখা যাবে।") +
              "</p>") +
          '<div class="pg-slug">/page/' + window.esc(f.slug || "") + "</div></div>"
        : "") +
      "</aside>" /* /pg-side */ +
      "</div>" /* /pg-layout */ +
      "</form>"
    );
  }

  function renderForm() {
    const root = $("pageFormRoot");
    if (!root) return;
    const heading = $("pageFormHeading");
    if (heading) heading.textContent = state.form && state.form._id ? "Edit Page" : "Add New Page";
    destroyEditor();
    root.innerHTML = formHtml();
    bindForm(root);
    mountEditor();
  }

  function bindForm(root) {
    const form = $("pageForm");
    if (!form) return;

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      save();
    });
    const cancel = $("pgCancelBtn");
    if (cancel) cancel.addEventListener("click", backToList);
    const reset = $("pgResetBtn");
    if (reset) reset.addEventListener("click", () => renderForm());

    const pub = $("pgPublish");
    if (pub) {
      pub.addEventListener("change", () => {
        const t = $("pgStatusText");
        if (t) t.textContent = pub.checked ? "Published — সাইটে দেখা যাচ্ছে" : "Draft — শুধু অ্যাডমিনে";
      });
    }

    const title = $("pgTitle");
    const slug = $("pgSlug");
    if (title && slug) {
      title.addEventListener("blur", () => {
        if (slug.value.trim() || !title.value.trim()) return;
        slug.placeholder = "auto: " + title.value.trim().toLowerCase().replace(/[^\u0980-\u09ff\w]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
      });
    }

    const btn = $("pgImageBtn");
    const input = $("pgImageInput");
    if (btn && input) {
      btn.addEventListener("click", () => input.click());
      input.addEventListener("change", () => {
        const file = input.files && input.files[0];
        if (!file) return;
        state.file = file;
        state.imageRemoved = false;
        $("pgImagePreview").innerHTML = '<img src="' + URL.createObjectURL(file) + '" alt="" />';
        const rm = $("pgImageRemove");
        if (rm) rm.hidden = false;
      });
    }
    const rm = $("pgImageRemove");
    if (rm) {
      rm.addEventListener("click", () => {
        state.file = null;
        state.imageRemoved = true;
        $("pgImagePreview").innerHTML = "<span>No image</span>";
        rm.hidden = true;
        const input2 = $("pgImageInput");
        if (input2) input2.value = "";
      });
    }
  }

  function bodyHtml() {
    if (state.editor && !state.editor.removed) return state.editor.getContent();
    const ta = $("pageBodyInput");
    return ta ? ta.value : "";
  }

  async function save() {
    const f = state.form || blankForm();
    const title = ($("pgTitle") || {}).value || "";
    if (!title.trim()) {
      window.toast("টাইটেল দিতে হবে", "err");
      ($("pgTitle") || {}).focus && $("pgTitle").focus();
      return;
    }
    const fd = new FormData();
    fd.append("title", title);
    fd.append("slug", ($("pgSlug") || {}).value || "");
    fd.append("description", ($("pgDesc") || {}).value || "");
    fd.append("body", bodyHtml());
    fd.append("metaTitle", ($("pgMetaTitle") || {}).value || "");
    fd.append("metaDescription", ($("pgMetaDesc") || {}).value || "");
    fd.append("noIndex", ($("pgNoIndex") || {}).checked ? "true" : "false");
    fd.append("status", ($("pgPublish") || {}).checked ? "published" : "draft");
    if (state.file) fd.append("image", state.file);
    if (state.imageRemoved) fd.append("imageRemove", "true");

    const btn = $("pgSaveBtn");
    if (btn) btn.disabled = true;
    try {
      const data = f._id
        ? await call("PUT", "/api/pages/" + f._id, fd)
        : await call("POST", "/api/pages", fd);
      state.form = data.page || state.form;
      state.file = null;
      state.imageRemoved = false;
      window.toast(f._id ? "পেজ আপডেট হয়েছে" : "পেজ তৈরি হয়েছে", "ok");
      await loadList();
      renderForm();
    } catch (err) {
      window.toast(err.message, "err");
    }
    if (btn) btn.disabled = false;
  }

  function backToList() {
    destroyEditor();
    state.form = null;
    window.switchView("pages");
  }

  /* ---------------------------------------------------------------- *
   * TinyMCE — loaded on first use so the panel boots without it
   * ---------------------------------------------------------------- */
  function loadTiny() {
    if (window.tinymce) return Promise.resolve();
    if (state.tinyLoading) return state.tinyLoading;
    state.tinyLoading = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = TINY_SRC;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        state.tinyLoading = null;
        reject(new Error("Editor লোড হয়নি"));
      };
      document.head.appendChild(s);
    });
    return state.tinyLoading;
  }

  /* TinyMCE 7 calls this as (blobInfo, progress) and takes the *resolved
   * value* as the image URL — the old (blobInfo, success, failure, progress)
   * callback form is gone. Returning nothing left src undefined, so the dialog
   * answered with a raw validation dump instead of inserting the image.
   * A rejected message is what the "Upload" tab alert shows. */
  async function uploadTinyImage(blobInfo) {
    const fd = new FormData();
    fd.append("image", blobInfo.blob(), blobInfo.filename());
    const data = await call("POST", "/api/pages/upload", fd);
    if (!data || !data.location) throw new Error("ছবি ওঠেনি");
    return data.location;
  }

  async function mountEditor() {
    const ta = $("pageBodyInput");
    if (!ta) return;
    if (!writable()) {
      ta.setAttribute("readonly", "readonly");
      return;
    }
    try {
      await loadTiny();
    } catch {
      // no editor is worse than a plain textarea — keep the field usable
      window.toast("Editor লোড হয়নি — সাধারণ টেক্সট বক্স চালু রইল", "err");
      return;
    }
    if (!$("pageBodyInput")) return; // view changed while loading
    window.tinymce
      .init({
        selector: "#pageBodyInput",
        base_url: TINY_BASE,
        suffix: ".min",
        skin_url: TINY_BASE + "/skins/ui/oxide",
        content_css: TINY_BASE + "/skins/content/default/content.min.css",
        height: 560,
        branding: false,
        promotion: false,
        menubar: false,
        statusbar: true,
        resize: "vertical",
        plugins:
          "advlist autolink link image media table lists code searchreplace visualblocks preview wordcount anchor quickbars charmap insertdatetime",
        toolbar:
          "undo redo | blocks fontfamily fontsize | bold italic underline strikethrough forecolor backcolor | " +
          "alignleft aligncenter alignright alignjustify | bullist numlist outdent indent blockquote | " +
          "table image media link anchor | searchreplace charmap insertdatetime visualblocks preview code removeformat",
        toolbar_mode: "sliding",
        content_style:
          "body{font-family:Inter,system-ui,'Noto Sans Bengali',sans-serif;font-size:15px;line-height:1.75;color:#1c1c1c}" +
          "img,iframe,table{max-width:100%}iframe{border:0}",
        quickbars_selection_toolbar: "bold italic forecolor backcolor | quicklink blockquote | alignleft aligncenter alignright",
        quickbars_insert_toolbar: "image media table | quicklink",
        image_caption: true,
        media_live_embeds: true,
        paste_data_images: true,
        automatic_uploads: true,
        images_upload_handler: uploadTinyImage,
        // keep "/uploads/x.png" relative — TinyMCE would otherwise rewrite it
        // against base_url and the storefront proxy would miss it.
        convert_urls: false,
        entity_encoding: "raw",
      })
      .then(function (eds) {
        state.editor = Array.isArray(eds) ? eds[0] : eds;
      })
      .catch(function () {
        state.editor = null;
      });
  }

  function destroyEditor() {
    if (!window.tinymce) {
      state.editor = null;
      return;
    }
    try {
      window.tinymce.remove("#pageBodyInput");
    } catch {
      /* editor never mounted */
    }
    state.editor = null;
  }

  /* ---------------------------------------------------------------- *
   * entry point (dashboard.js switchView)
   * ---------------------------------------------------------------- */
  async function open(mode) {
    if (mode === "form") {
      // the "সাইটে দেখুন" link needs the storefront origin, and a fresh load
      // that lands straight on this view has not fetched it yet
      await loadStoreUrl();
      // nav click means "a blank page"; only edit()/newPage() carry a form over
      if (!state.formPending || !state.form) state.form = blankForm();
      state.formPending = false;
      renderForm();
      return;
    }
    destroyEditor();
    renderList();
    await loadStoreUrl();
    loadList();
  }

  window.pagesPage = { open, edit, newPage };
})();
