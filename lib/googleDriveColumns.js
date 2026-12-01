// Google Sheets sync — fixed default column set (schemaVersion 1).
// Sync engine shob somoy ei config theke pore, kono hardcoded position nei.
// Per-store customization pore add korle shudhu ekhane row barte hobe.
const GOOGLE_DRIVE_SCHEMA_VERSION = 1;

const GOOGLE_DRIVE_COLUMNS = [
  { key: "orderId", header: "Order ID" },
  { key: "date", header: "Date" },
  { key: "status", header: "Status" },
  { key: "customerName", header: "Customer name" },
  { key: "customerPhone", header: "Phone", sensitive: true },
  { key: "district", header: "District" },
  { key: "address", header: "Address", sensitive: true },
  { key: "items", header: "Items" },
  { key: "subtotal", header: "Subtotal" },
  { key: "shipping", header: "Delivery charge" },
  { key: "discount", header: "Discount" },
  { key: "total", header: "Total" },
  { key: "paymentMethod", header: "Payment method" },
  { key: "paymentStatus", header: "Payment status" },
  { key: "source", header: "Source" },
  { key: "customerNote", header: "Customer note" },
];

const GOOGLE_DRIVE_LOG_COLUMNS = [
  { key: "timestamp", header: "Timestamp" },
  { key: "event", header: "Event" },
  { key: "orderId", header: "Order ID" },
  { key: "message", header: "Message" },
];

function headersForVersion(version) {
  const v = Number(version) || GOOGLE_DRIVE_SCHEMA_VERSION;
  if (v !== GOOGLE_DRIVE_SCHEMA_VERSION) return [];
  return GOOGLE_DRIVE_COLUMNS.map((c) => c.header);
}

// Formula injection guard: = + - @ tab/CR diye shuru hole single quote diye
// plain text banano hoy. valueInputOption RAW use korar karone cell kokhono
// formula hisebe evaluate hobe na — quote ta sheet ei dekha jabe, setai icchakrito.
const INJECTION_RE = /^[=+\-@\t\r]/;

function sanitizeCell(value) {
  if (value === null || value === undefined) return "";
  let s = String(value);
  if (INJECTION_RE.test(s)) s = "'" + s;
  return s.slice(0, 50000);
}

// 0-based column index → A1 letter (0→A, 25→Z, 26→AA)
function columnLetter(index) {
  let n = Number(index) || 0;
  let s = "";
  n += 1;
  while (n > 0) {
    n -= 1;
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26);
  }
  return s;
}

function moneyText(n) {
  const v = Number(n) || 0;
  return String(Math.round(v * 100) / 100);
}

function fmtDate(d) {
  if (!d) return "";
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())} ${p(x.getHours())}:${p(
    x.getMinutes()
  )}`;
}

// Phone masking: 01712345678 → 017***678. Chhoto number hole shudhu ***.
function maskPhone(phone) {
  const s = String(phone || "").trim();
  if (s.length < 7) return s ? "***" : "";
  return s.slice(0, 3) + "***" + s.slice(-3);
}

function itemsText(order) {
  return (order.items || [])
    .map((it) => {
      const name = (it.product && it.product.name) || it.title || it.name || "Product";
      const qty = Number(it.quantity) || 0;
      return `${qty}x ${name}`;
    })
    .join(", ");
}

function subtotalOf(order) {
  return (order.items || []).reduce(
    (s, it) => s + (Number(it.price) || (Number(it.unitPrice) || 0) * (Number(it.quantity) || 0)),
    0
  );
}

function addressText(order) {
  return [order.address, order.thana, order.division, order.postCode]
    .map((v) => String(v || "").trim())
    .filter(Boolean)
    .join(", ");
}

// Ekta order → 16 keyed values (GOOGLE_DRIVE_COLUMNS er krom onujayi array).
// Column position kokhono ekhane dhora thake na — engine header map diye bosay.
// Sensitive field gulor masking dekhay: phoneMasking chaile phone mask hoy.
function rowByKey(order, options = {}) {
  const o = order || {};
  const values = {
    orderId: o.orderNumber || String(o._id || ""),
    date: fmtDate(o.createdAt),
    status: o.status || "",
    customerName: o.customerName || "",
    customerPhone: options.phoneMasking ? maskPhone(o.customerPhone) : o.customerPhone || "",
    district: o.district || "",
    address: addressText(o),
    items: itemsText(o),
    subtotal: moneyText(subtotalOf(o)),
    shipping: moneyText(o.shippingAmount),
    discount: moneyText(o.couponDiscount),
    total: moneyText(o.totalAmount),
    paymentMethod: o.paymentLabel || o.paymentMethod || "",
    paymentStatus: o.paymentStatus || "",
    source: o.orderSource || "",
    customerNote: o.orderNote || "",
  };
  return GOOGLE_DRIVE_COLUMNS.map((c) => sanitizeCell(values[c.key]));
}

module.exports = {
  GOOGLE_DRIVE_SCHEMA_VERSION,
  GOOGLE_DRIVE_COLUMNS,
  GOOGLE_DRIVE_LOG_COLUMNS,
  headersForVersion,
  sanitizeCell,
  columnLetter,
  moneyText,
  fmtDate,
  maskPhone,
  itemsText,
  subtotalOf,
  addressText,
  rowByKey,
};
