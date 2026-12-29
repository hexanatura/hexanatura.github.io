const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const admin = require("firebase-admin");
const { getFirestore } = require("firebase-admin/firestore");
const { after, before, test } = require("node:test");
const { initializeTestEnvironment } = require("@firebase/rules-unit-testing");
const { completeLocalSale, recordLocalStockMovement } = require("../localBusiness");
const { requireFranchiseLocationAccess } = require("../franchiseAuthorization");

const testEnvironmentPromise = initializeTestEnvironment({
  projectId: process.env.GCLOUD_PROJECT || "demo-security-audit",
  firestore: {
    rules: fs.readFileSync(path.resolve(__dirname, "../../firestore.rules"), "utf8")
  }
});
const app = admin.initializeApp(
  { projectId: process.env.GCLOUD_PROJECT || "demo-security-audit" },
  `local-business-${process.pid}`
);
const db = getFirestore(app);
const createdRefs = [];
let testEnvironment;

before(async () => {
  testEnvironment = await testEnvironmentPromise;
  await testEnvironment.withSecurityRulesDisabled(async context => {
    await context.firestore().doc("admins/admin").set({ admin: true });
  });
});

after(async () => {
  await Promise.all(createdRefs.map(ref => ref.delete()));
  await testEnvironment?.cleanup();
  await app.delete();
});

test("callable authorization enforces a verified manager's single assigned location", async () => {
  const activeRef = db.collection("franchiseManagers").doc("authorized-manager");
  const disabledRef = db.collection("franchiseManagers").doc("disabled-manager");
  createdRefs.push(activeRef, disabledRef);
  await Promise.all([
    activeRef.set({ status: "active", locationId: "assigned-shop" }),
    disabledRef.set({ status: "disabled", locationId: "assigned-shop" })
  ]);

  await requireFranchiseLocationAccess({
    db,
    uid: "authorized-manager",
    emailVerified: true,
    locationId: "assigned-shop",
    isAdmin: false
  });
  await requireFranchiseLocationAccess({
    db,
    uid: "admin",
    emailVerified: false,
    locationId: "any-location",
    isAdmin: true
  });
  await assert.rejects(
    requireFranchiseLocationAccess({
      db,
      uid: "authorized-manager",
      emailVerified: true,
      locationId: "another-shop",
      isAdmin: false
    }),
    error => error.code === "permission-denied"
  );
  await assert.rejects(
    requireFranchiseLocationAccess({
      db,
      uid: "authorized-manager",
      emailVerified: false,
      locationId: "assigned-shop",
      isAdmin: false
    }),
    error => error.code === "permission-denied"
  );
  await assert.rejects(
    requireFranchiseLocationAccess({
      db,
      uid: "disabled-manager",
      emailVerified: true,
      locationId: "assigned-shop",
      isAdmin: false
    }),
    error => error.code === "permission-denied"
  );
});

test("local sale transaction prevents overselling and deduplicates retries", async () => {
  const suffix = crypto.randomBytes(8).toString("hex");
  const locationId = `shop-${suffix}`;
  const productId = `honey-${suffix}`;
  const saleIds = [`sale-a-${suffix}`, `sale-b-${suffix}`];
  const locationRef = db.collection("localLocations").doc(locationId);
  const productRef = db.collection("localProducts").doc(productId);
  const stockRef = locationRef.collection("stock").doc(productId);
  createdRefs.push(locationRef, productRef, stockRef);

  await Promise.all([
    locationRef.set({ name: "Test Shop", active: true }),
    productRef.set({ name: "Honey", packSize: "500 g", pricePaise: 23000, active: true }),
    stockRef.set({ balance: 1 })
  ]);

  const attempts = await Promise.allSettled(saleIds.map(saleId =>
    completeLocalSale({
      db,
      uid: "admin",
      email: "admin@example.test",
      data: {
        saleId,
        locationId,
        items: [{ productId, quantity: 1 }],
        paymentMethod: "cash"
      }
    })
  ));
  assert.equal(attempts.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(attempts.filter(result => result.status === "rejected").length, 1);

  const successfulSaleId = saleIds[attempts.findIndex(result => result.status === "fulfilled")];
  const savedSale = attempts.find(result => result.status === "fulfilled").value;
  assert.equal(savedSale.totalPaise, 23000);
  assert.equal((await stockRef.get()).data().balance, 0);

  const retryResult = await completeLocalSale({
    db,
    uid: "admin",
    email: "admin@example.test",
    data: {
      saleId: successfulSaleId,
      locationId,
      items: [{ productId, quantity: 1 }],
      paymentMethod: "cash"
    }
  });
  assert.equal(retryResult.alreadyRecorded, true);
  assert.equal((await stockRef.get()).data().balance, 0);
  await productRef.update({ pricePaise: 30000 });
  assert.equal((await db.collection("localSales").doc(successfulSaleId).get()).data().items[0].unitPricePaise, 23000);
  const movements = await db.collection("localStockMovements")
    .where("saleId", "==", successfulSaleId)
    .get();
  assert.equal(movements.size, 1);
  createdRefs.push(...movements.docs.map(doc => doc.ref), db.collection("localSales").doc(successfulSaleId));
});

test("physical counts set stock and receipts add to it exactly once", async () => {
  const suffix = crypto.randomBytes(8).toString("hex");
  const locationId = `outlet-${suffix}`;
  const productId = `honey-${suffix}`;
  const locationRef = db.collection("localLocations").doc(locationId);
  const productRef = db.collection("localProducts").doc(productId);
  const stockRef = locationRef.collection("stock").doc(productId);
  createdRefs.push(locationRef, productRef, stockRef);
  await Promise.all([
    locationRef.set({ name: "Test Outlet", active: true }),
    productRef.set({ name: "Honey", active: true }),
    stockRef.set({ balance: 18 })
  ]);

  const counted = await recordLocalStockMovement({
    db,
    uid: "admin",
    email: "admin@example.test",
    data: {
      movementId: `count-${suffix}`,
      locationId,
      productId,
      type: "count",
      quantity: 18
    }
  });
  assert.equal(counted.quantityDelta, 0);
  assert.equal(counted.newBalance, 18);

  await recordLocalStockMovement({
    db,
    uid: "admin",
    email: "admin@example.test",
    data: {
      movementId: `adjust-${suffix}`,
      locationId,
      productId,
      type: "count",
      quantity: 17
    }
  });
  const received = await recordLocalStockMovement({
    db,
    uid: "admin",
    email: "admin@example.test",
    data: {
      movementId: `received-${suffix}`,
      locationId,
      productId,
      type: "received",
      quantity: 5
    }
  });
  assert.equal(received.previousBalance, 17);
  assert.equal(received.newBalance, 22);

  const duplicateReceipt = await recordLocalStockMovement({
    db,
    uid: "admin",
    email: "admin@example.test",
    data: {
      movementId: `received-${suffix}`,
      locationId,
      productId,
      type: "received",
      quantity: 5
    }
  });
  assert.equal(duplicateReceipt.alreadyRecorded, true);
  assert.equal((await stockRef.get()).data().balance, 22);
  createdRefs.push(
    db.collection("localStockMovements").doc(`count-${suffix}`),
    db.collection("localStockMovements").doc(`adjust-${suffix}`),
    db.collection("localStockMovements").doc(`received-${suffix}`)
  );
});

test("shop sales reduce only that shop's local stock, not office or online stock", async () => {
  const suffix = crypto.randomBytes(8).toString("hex");
  const shopId = `shop-${suffix}`;
  const officeId = `office-${suffix}`;
  const productId = `honey-${suffix}`;
  const saleId = `sale-${suffix}`;
  const shopRef = db.collection("localLocations").doc(shopId);
  const officeRef = db.collection("localLocations").doc(officeId);
  const productRef = db.collection("localProducts").doc(productId);
  const onlineProductRef = db.collection("products").doc(productId);
  const shopStockRef = shopRef.collection("stock").doc(productId);
  const officeStockRef = officeRef.collection("stock").doc(productId);
  createdRefs.push(shopRef, officeRef, productRef, onlineProductRef, shopStockRef, officeStockRef);

  await Promise.all([
    shopRef.set({ name: "Shop", active: true }),
    officeRef.set({ name: "Office", active: true }),
    productRef.set({ name: "Honey", packSize: "500 g", pricePaise: 23000, active: true }),
    onlineProductRef.set({ stock: 75 }),
    shopStockRef.set({ balance: 20 }),
    officeStockRef.set({ balance: 8 })
  ]);
  createdRefs.push(db.collection("localSales").doc(saleId));

  const phoneOne = testEnvironment.authenticatedContext("admin").firestore();
  const phoneTwo = testEnvironment.authenticatedContext("admin").firestore();
  const watchBalance = (client, expectedInitial, expectedFinal) => {
    let resolveInitial;
    let rejectInitial;
    let resolveFinal;
    let rejectFinal;
    let unsubscribe;
    const initial = new Promise((resolve, reject) => {
      resolveInitial = resolve;
      rejectInitial = reject;
    });
    const updated = new Promise((resolve, reject) => {
      resolveFinal = resolve;
      rejectFinal = reject;
    });
    const timer = setTimeout(() => {
      unsubscribe?.();
      const error = new Error("A manager device did not receive the live stock update.");
      rejectInitial(error);
      rejectFinal(error);
    }, 5000);
    unsubscribe = client.collection("localLocations").doc(shopId)
      .collection("stock").doc(productId)
      .onSnapshot(snapshot => {
        const balance = snapshot.data()?.balance;
        if (balance === expectedInitial) {
          resolveInitial(balance);
        }
        if (balance === expectedFinal) {
          clearTimeout(timer);
          unsubscribe();
          resolveFinal(balance);
        }
      }, error => {
        clearTimeout(timer);
        unsubscribe?.();
        rejectInitial(error);
        rejectFinal(error);
      });
    return { initial, updated };
  };
  const phoneOneWatch = watchBalance(phoneOne, 20, 18);
  const phoneTwoWatch = watchBalance(phoneTwo, 20, 18);
  await Promise.all([phoneOneWatch.initial, phoneTwoWatch.initial]);

  const sale = await completeLocalSale({
    db,
    uid: "admin",
    email: "admin@example.test",
    data: {
      saleId,
      locationId: shopId,
      items: [{ productId, quantity: 2 }],
      paymentMethod: "upi"
    }
  });

  assert.equal(sale.totalPaise, 46000);
  assert.equal((await shopStockRef.get()).data().balance, 18);
  assert.equal((await officeStockRef.get()).data().balance, 8);
  assert.equal((await onlineProductRef.get()).data().stock, 75);
  assert.deepEqual(await Promise.all([phoneOneWatch.updated, phoneTwoWatch.updated]), [18, 18]);
  const saleMovements = await db.collection("localStockMovements").where("saleId", "==", saleId).get();
  assert.equal(saleMovements.size, 1);
  createdRefs.push(...saleMovements.docs.map(doc => doc.ref));
});
