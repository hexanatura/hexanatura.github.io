const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const admin = require("firebase-admin");
const { getFirestore } = require("firebase-admin/firestore");
const {
  buildLocalDailyReport,
  dateKeyInKolkata,
  generateReportsAtConfiguredTime,
  previousDateKeyInKolkata,
  rangeForDate,
  reviseLocalDailyReportForSale
} = require("../localBusinessReports");

test("daily reports summarize local revenue, payment types, products, and stock reconciliation", () => {
  const report = buildLocalDailyReport({
    date: "2026-06-15",
    locationId: "shop-one",
    locationName: "Shop One",
    opening: { honey: { name: "Honey", quantity: 10 } },
    closing: { honey: { name: "Honey", quantity: 8 } },
    sales: [{
      totalPaise: 10700,
      subtotalPaise: 10000,
      taxPaise: 700,
      paymentMethod: "split",
      paymentBreakdown: [
        { method: "cash", amountPaise: 5000 },
        { method: "upi", amountPaise: 5700 }
      ],
      items: [{
        productId: "honey",
        name: "Honey",
        packSize: "500 g",
        quantity: 2,
        unitPricePaise: 5000,
        lineTotalPaise: 10000
      }]
    }],
    movements: [{
      productId: "honey",
      type: "sale",
      quantityDelta: -2
    }]
  });

  assert.equal(report.transactionCount, 1);
  assert.equal(report.unitsSold, 2);
  assert.equal(report.grossRevenuePaise, 10000);
  assert.equal(report.taxPaise, 700);
  assert.equal(report.netRevenuePaise, 10000);
  assert.equal(report.totalCollectedPaise, 10700);
  assert.deepEqual(report.paymentTotalsPaise, { cash: 5000, upi: 5700, card: 0, other: 0 });
  assert.equal(report.productSales[0].revenuePaise, 10000);
  assert.equal(report.stockSummary.discrepancyCount, 0);
});

test("report date windows and scheduled business dates follow Asia/Kolkata", () => {
  const scheduledAt = new Date("2026-06-15T20:00:00.000Z");
  assert.equal(dateKeyInKolkata(scheduledAt), "2026-06-16");
  assert.equal(previousDateKeyInKolkata(scheduledAt), "2026-06-15");

  const range = rangeForDate("2026-06-15");
  assert.equal(range.start.toISOString(), "2026-06-14T18:30:00.000Z");
  assert.equal(range.end.toISOString(), "2026-06-15T18:30:00.000Z");
  assert.throws(() => rangeForDate("2026-02-30"), /valid calendar date/);
});

if (process.env.FIRESTORE_EMULATOR_HOST) {
  test("scheduled reports are idempotent and delayed sales create auditable revisions", async () => {
    const suffix = crypto.randomBytes(7).toString("hex");
    const app = admin.initializeApp(
      { projectId: process.env.GCLOUD_PROJECT || "demo-security-audit" },
      `local-report-${process.pid}-${suffix}`
    );
    const db = getFirestore(app);
    const locationId = `report-shop-${suffix}`;
    const productId = `report-honey-${suffix}`;
    const firstSaleId = `report-sale-one-${suffix}`;
    const delayedSaleId = `report-sale-two-${suffix}`;
    const reportId = `2026-06-15_${locationId}`;
    const locationRef = db.collection("localLocations").doc(locationId);
    const productRef = locationRef.collection("products").doc(productId);
    const stockRef = locationRef.collection("stock").doc(productId);
    const dailyStockRef = locationRef.collection("dailyStock").doc("2026-06-15");
    const firstSaleRef = db.collection("localSales").doc(firstSaleId);
    const delayedSaleRef = db.collection("localSales").doc(delayedSaleId);
    const firstMovementRef = db.collection("localStockMovements").doc(`report-movement-one-${suffix}`);
    const delayedMovementRef = db.collection("localStockMovements").doc(`report-movement-two-${suffix}`);
    const reportRef = db.collection("localDailyReports").doc(reportId);
    try {
      await Promise.all([
        locationRef.set({
          name: "Report Shop",
          active: true,
          reporting: { enabled: true, dailyReportTime: "08:00" }
        }),
        productRef.set({ name: "Honey", packSize: "500 g", active: true }),
        stockRef.set({ balance: 4 }),
        dailyStockRef.set({
          opening: { [productId]: { name: "Honey", quantity: 5 } },
          closing: { [productId]: { name: "Honey", quantity: 4 } }
        }),
        firstSaleRef.set({
          locationId,
          totalPaise: 10500,
          subtotalPaise: 10000,
          taxPaise: 500,
          paymentMethod: "cash",
          createdAt: new Date("2026-06-15T12:00:00.000Z"),
          items: [{
            productId,
            name: "Honey",
            packSize: "500 g",
            quantity: 1,
            unitPricePaise: 10000,
            lineTotalPaise: 10000
          }]
        }),
        firstMovementRef.set({ locationId, productId, type: "sale", quantityDelta: -1, createdAt: new Date("2026-06-15T12:00:00.000Z") })
      ]);

      const scheduledAt = new Date("2026-06-16T02:30:00.000Z");
      const generated = await generateReportsAtConfiguredTime({ db, scheduledAt });
      assert.equal(generated.date, "2026-06-15");
      assert.equal(generated.time, "08:00");
      assert.equal(generated.created.length, 1);
      assert.equal(generated.created[0].transactionCount, 1);
      const duplicate = await generateReportsAtConfiguredTime({ db, scheduledAt });
      assert.equal(duplicate.created.length, 0);

      await Promise.all([
        stockRef.set({ balance: 2 }),
        dailyStockRef.set({
          closing: { [productId]: { name: "Honey", quantity: 2 } }
        }, { merge: true }),
        delayedSaleRef.set({
          locationId,
          totalPaise: 20000,
          subtotalPaise: 19000,
          taxPaise: 1000,
          paymentMethod: "upi",
          createdAt: new Date("2026-06-15T14:00:00.000Z"),
          items: [{
            productId,
            name: "Honey",
            packSize: "500 g",
            quantity: 2,
            unitPricePaise: 9500,
            lineTotalPaise: 19000
          }]
        }),
        delayedMovementRef.set({ locationId, productId, type: "sale", quantityDelta: -2, createdAt: new Date("2026-06-15T14:00:00.000Z") })
      ]);

      const revised = await reviseLocalDailyReportForSale({
        db,
        saleId: delayedSaleId,
        sale: (await delayedSaleRef.get()).data()
      });
      assert.deepEqual(revised, { revised: true, revision: 2 });
      const duplicateRevision = await reviseLocalDailyReportForSale({
        db,
        saleId: delayedSaleId,
        sale: (await delayedSaleRef.get()).data()
      });
      assert.equal(duplicateRevision.revised, false);
      const currentReport = (await reportRef.get()).data();
      assert.equal(currentReport.transactionCount, 2);
      assert.equal(currentReport.netRevenuePaise, 29000);
      assert.equal(currentReport.revision, 2);
      assert.equal((await reportRef.collection("revisions").get()).size, 2);
    } finally {
      const revisionSnapshots = await reportRef.collection("revisions").get();
      const eventSnapshots = await reportRef.collection("revisionEvents").get();
      await Promise.all([
        ...revisionSnapshots.docs.map(doc => doc.ref.delete()),
        ...eventSnapshots.docs.map(doc => doc.ref.delete()),
        locationRef.delete(),
        productRef.delete(),
        stockRef.delete(),
        dailyStockRef.delete(),
        firstSaleRef.delete(),
        delayedSaleRef.delete(),
        firstMovementRef.delete(),
        delayedMovementRef.delete(),
        reportRef.delete()
      ]);
      await app.delete();
    }
  });
}
