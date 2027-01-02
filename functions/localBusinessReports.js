const { FieldValue } = require("firebase-admin/firestore");

const TIME_ZONE = "Asia/Kolkata";
const PAYMENT_METHODS = ["cash", "upi", "card", "other"];

function dateKeyInKolkata(value) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(value);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function previousDateKeyInKolkata(value) {
  const [year, month, day] = dateKeyInKolkata(value).split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
}

function rangeForDate(date) {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new TypeError("A daily report requires a YYYY-MM-DD date.");
  }
  const [year, month, day] = date.split("-").map(Number);
  const normalized = new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
  if (normalized !== date) throw new TypeError("The report date is not a valid calendar date.");
  const start = new Date(Date.UTC(year, month - 1, day) - 330 * 60 * 1000);
  return { start, end: new Date(start.getTime() + 24 * 60 * 60 * 1000) };
}

function buildLocalDailyReport({ date, locationId, locationName, opening = {}, closing = {}, sales = [], movements = [] }) {
  const paymentTotalsPaise = Object.fromEntries(PAYMENT_METHODS.map(method => [method, 0]));
  const productTotals = new Map();
  let grossRevenuePaise = 0;
  let taxPaise = 0;
  let totalCollectedPaise = 0;
  let unitsSold = 0;

  sales.forEach(sale => {
    const total = Number.isSafeInteger(sale.totalPaise) ? sale.totalPaise : 0;
    totalCollectedPaise += total;
    grossRevenuePaise += Number.isSafeInteger(sale.subtotalPaise) ? sale.subtotalPaise : total;
    taxPaise += Number.isSafeInteger(sale.taxPaise) ? sale.taxPaise : 0;
    const payments = Array.isArray(sale.paymentBreakdown) && sale.paymentBreakdown.length
      ? sale.paymentBreakdown
      : [{ method: sale.paymentMethod, amountPaise: total }];
    payments.forEach(payment => {
      if (PAYMENT_METHODS.includes(payment.method) && Number.isSafeInteger(payment.amountPaise)) {
        paymentTotalsPaise[payment.method] += payment.amountPaise;
      }
    });
    (sale.items || []).forEach(item => {
      const quantity = Number.isSafeInteger(item.quantity) ? item.quantity : 0;
      unitsSold += quantity;
      const current = productTotals.get(item.productId) || {
        productId: item.productId,
        name: item.name || "Product",
        packSize: item.packSize || "",
        quantity: 0,
        revenuePaise: 0
      };
      current.quantity += quantity;
      current.revenuePaise += Number.isSafeInteger(item.lineTotalPaise)
        ? item.lineTotalPaise
        : (Number(item.unitPricePaise) || 0) * quantity;
      productTotals.set(item.productId, current);
    });
  });

  const movementTotals = {
    stockAdded: 0,
    stockTransferredIn: 0,
    stockTransferredOut: 0,
    returned: 0,
    damaged: 0,
    countAdjustments: 0
  };
  const netMovementByProduct = new Map();
  movements.forEach(movement => {
    const delta = Number.isSafeInteger(movement.quantityDelta) ? movement.quantityDelta : 0;
    netMovementByProduct.set(
      movement.productId,
      (netMovementByProduct.get(movement.productId) || 0) + delta
    );
    if (movement.type === "received" && delta > 0) movementTotals.stockAdded += delta;
    if (movement.type === "transfer_in" && delta > 0) movementTotals.stockTransferredIn += delta;
    if (movement.type === "transfer_out" && delta < 0) movementTotals.stockTransferredOut += Math.abs(delta);
    if (movement.type === "returned" && delta > 0) movementTotals.returned += delta;
    if (movement.type === "damaged" && delta < 0) movementTotals.damaged += Math.abs(delta);
    if (movement.type === "count") movementTotals.countAdjustments += delta;
  });

  const discrepancies = [];
  Object.entries(opening).forEach(([productId, item]) => {
    const openingQuantity = Number.isSafeInteger(item?.quantity) ? item.quantity : 0;
    const closingQuantity = Number.isSafeInteger(closing[productId]?.quantity)
      ? closing[productId].quantity
      : 0;
    const expectedQuantity = openingQuantity + (netMovementByProduct.get(productId) || 0);
    if (expectedQuantity !== closingQuantity) {
      discrepancies.push({
        productId,
        name: closing[productId]?.name || item?.name || "Product",
        expectedQuantity,
        closingQuantity,
        difference: closingQuantity - expectedQuantity
      });
    }
  });

  return {
    date,
    timeZone: TIME_ZONE,
    locationId,
    locationName,
    transactionCount: sales.length,
    unitsSold,
    grossRevenuePaise,
    taxPaise,
    refundsPaise: 0,
    netRevenuePaise: grossRevenuePaise,
    totalCollectedPaise,
    paymentTotalsPaise,
    productSales: [...productTotals.values()].sort((a, b) => b.revenuePaise - a.revenuePaise),
    stockSummary: {
      opening,
      closing,
      ...movementTotals,
      discrepancyCount: discrepancies.length,
      discrepancies
    },
    pendingSyncCount: 0,
    pendingOfflineTransactions: false
  };
}

async function loadReportData({ db, location, date }) {
  const { start, end } = rangeForDate(date);
  const locationRef = db.collection("localLocations").doc(location.id);
  const [salesSnapshot, movementSnapshot, stockSnapshot, productsSnapshot, dailySnapshot] = await Promise.all([
    db.collection("localSales")
      .where("locationId", "==", location.id)
      .where("createdAt", ">=", start)
      .where("createdAt", "<", end)
      .orderBy("createdAt", "asc")
      .get(),
    db.collection("localStockMovements")
      .where("locationId", "==", location.id)
      .where("createdAt", ">=", start)
      .where("createdAt", "<", end)
      .orderBy("createdAt", "asc")
      .get(),
    locationRef.collection("stock").get(),
    locationRef.collection("products").get(),
    locationRef.collection("dailyStock").doc(date).get()
  ]);
  const products = new Map(productsSnapshot.docs.map(doc => [doc.id, doc.data()]));
  const currentStock = new Map(stockSnapshot.docs.map(doc => [doc.id, doc.data()]));
  const savedClosing = dailySnapshot.data()?.closing || {};
  const closing = {};
  for (const productId of new Set([...products.keys(), ...currentStock.keys()])) {
    const product = products.get(productId) || {};
    closing[productId] = {
      productId,
      name: String(product.name || "Product"),
      packSize: String(product.packSize || ""),
      quantity: Number.isSafeInteger(savedClosing[productId]?.quantity)
        ? savedClosing[productId].quantity
        : Number.isSafeInteger(currentStock.get(productId)?.balance)
          ? currentStock.get(productId).balance
          : 0
    };
  }
  return {
    opening: dailySnapshot.data()?.opening || {},
    closing,
    sales: salesSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() })),
    movements: movementSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
  };
}

function dailyReportRef(db, date, locationId) {
  return db.collection("localDailyReports").doc(`${date}_${locationId}`);
}

async function generateLocalDailyReport({ db, location, date, scheduledAt = new Date() }) {
  const data = await loadReportData({ db, location, date });
  const report = buildLocalDailyReport({
    date,
    locationId: location.id,
    locationName: location.name || "",
    ...data
  });
  const reportRef = dailyReportRef(db, date, location.id);
  return db.runTransaction(async transaction => {
    const existing = await transaction.get(reportRef);
    if (existing.exists) return { created: false, report: existing.data() };
    const saved = {
      ...report,
      revision: 1,
      generatedAt: FieldValue.serverTimestamp(),
      scheduledAt,
      source: "scheduled"
    };
    transaction.create(reportRef, saved);
    transaction.create(reportRef.collection("revisions").doc("000001"), {
      ...report,
      revision: 1,
      generatedAt: FieldValue.serverTimestamp(),
      source: "scheduled"
    });
    return { created: true, report: saved };
  });
}

async function generateReportsAtConfiguredTime({ db, scheduledAt = new Date() }) {
  const date = previousDateKeyInKolkata(scheduledAt);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone: TIME_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(scheduledAt);
  const locations = await db.collection("localLocations").where("active", "==", true).get();
  const created = [];
  const failures = [];
  for (const snapshot of locations.docs) {
    const location = { id: snapshot.id, ...snapshot.data() };
    const reporting = location.reporting || {};
    if (reporting.enabled !== true || reporting.dailyReportTime !== time) continue;
    try {
      const result = await generateLocalDailyReport({ db, location, date, scheduledAt });
      if (result.created) created.push(result.report);
    } catch (error) {
      console.error(`Could not generate the local daily report for location ${location.id}.`, error);
      failures.push(error);
    }
  }
  if (failures.length) throw failures[0];
  return { date, time, created };
}

async function reviseLocalDailyReportForSale({ db, saleId, sale }) {
  if (!sale?.locationId || !sale?.createdAt) return { revised: false };
  const createdAt = typeof sale.createdAt.toDate === "function"
    ? sale.createdAt.toDate()
    : new Date(sale.createdAt);
  if (Number.isNaN(createdAt.getTime())) return { revised: false };
  const date = dateKeyInKolkata(createdAt);
  const reportRef = dailyReportRef(db, date, sale.locationId);
  const locationSnapshot = await db.collection("localLocations").doc(sale.locationId).get();
  if (!locationSnapshot.exists) return { revised: false };
  let reportSnapshot = await reportRef.get();
  if (!reportSnapshot.exists) {
    const now = new Date();
    const currentTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: TIME_ZONE,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23"
    }).format(now);
    const reportTime = locationSnapshot.data().reporting?.dailyReportTime;
    const reportIsDue = locationSnapshot.data().active === true &&
      locationSnapshot.data().reporting?.enabled === true &&
      previousDateKeyInKolkata(now) === date &&
      typeof reportTime === "string" &&
      /^\d{2}:\d{2}$/.test(reportTime) &&
      currentTime >= reportTime;
    if (!reportIsDue) return { revised: false };
    await generateLocalDailyReport({
      db,
      location: { id: sale.locationId, ...locationSnapshot.data() },
      date,
      scheduledAt: now
    });
    reportSnapshot = await reportRef.get();
  }
  if (!reportSnapshot.exists) return { revised: false };
  const reportData = await loadReportData({
    db,
    location: { id: sale.locationId, ...locationSnapshot.data() },
    date
  });
  const revisedReport = buildLocalDailyReport({
    date,
    locationId: sale.locationId,
    locationName: locationSnapshot.data().name || "",
    ...reportData
  });
  const eventRef = reportRef.collection("revisionEvents").doc(`sale_${saleId}`);
  return db.runTransaction(async transaction => {
    const [existingEvent, currentReport] = await Promise.all([
      transaction.get(eventRef),
      transaction.get(reportRef)
    ]);
    if (existingEvent.exists) {
      return { revised: false, revision: currentReport.data()?.revision || 1 };
    }
    if (!currentReport.exists) return { revised: false };
    const revision = (currentReport.data().revision || 1) + 1;
    const revisionRef = reportRef.collection("revisions").doc(String(revision).padStart(6, "0"));
    transaction.create(eventRef, {
      saleId,
      revision,
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.create(revisionRef, {
      ...revisedReport,
      revision,
      reason: "A sale synchronized after the scheduled report was created.",
      saleId,
      revisedAt: FieldValue.serverTimestamp()
    });
    transaction.update(reportRef, {
      ...revisedReport,
      revision,
      revisedAt: FieldValue.serverTimestamp(),
      lastRevisionReason: "A delayed sale synchronized."
    });
    return { revised: true, revision };
  });
}

module.exports = {
  buildLocalDailyReport,
  dateKeyInKolkata,
  generateLocalDailyReport,
  generateReportsAtConfiguredTime,
  previousDateKeyInKolkata,
  rangeForDate,
  reviseLocalDailyReportForSale
};