const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const admin = require("firebase-admin");
const { getFirestore } = require("firebase-admin/firestore");
const { after, before, test } = require("node:test");
const { initializeTestEnvironment } = require("@firebase/rules-unit-testing");
const {
  completeLocalSale,
  initializeLocationProductCatalog,
  recordDailyStockSnapshot,
  recordLocalStockMovement
} = require("../localBusiness");
const { requireFranchiseLocationAccess } = require("../franchiseAuthorization");
const {
  assertManagerEmailAvailable,
  removeFranchiseManagerProfile
} = require("../franchiseManagerAccounts");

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

test("callable authorization enforces dashboard-provisioned managers' assigned location", async () => {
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
    locationId: "assigned-shop",
    isAdmin: false
  });
  await requireFranchiseLocationAccess({
    db,
    uid: "admin",
    locationId: "any-location",
    isAdmin: true
  });
  await assert.rejects(
    requireFranchiseLocationAccess({
      db,
      uid: "authorized-manager",
      locationId: "another-shop",
      isAdmin: false
    }),
    error => error.code === "permission-denied"
  );
  await assert.rejects(
    requireFranchiseLocationAccess({
      db,
      uid: "not-provisioned",
      locationId: "assigned-shop",
      isAdmin: false
    }),
    error => error.code === "permission-denied"
  );
  await assert.rejects(
    requireFranchiseLocationAccess({
      db,
      uid: "disabled-manager",
      locationId: "assigned-shop",
      isAdmin: false
    }),
    error => error.code === "permission-denied"
  );
});

test("manager email creation rejects duplicate profiles without case sensitivity", async () => {
  const existingRef = db.collection("franchiseManagers").doc(`duplicate-${crypto.randomBytes(6).toString("hex")}`);
  const legacyRef = db.collection("franchiseManagers").doc(`legacy-${crypto.randomBytes(6).toString("hex")}`);
  createdRefs.push(existingRef, legacyRef);
  await Promise.all([
    existingRef.set({ email: "Shop.Manager@example.com" }),
    legacyRef.set({ email: "legacy.manager@example.com", emailLowercase: "legacy.manager@example.com" })
  ]);

  await assert.rejects(
    assertManagerEmailAvailable(db, "shop.manager@example.com"),
    error => error.code === "already-exists"
  );
  await assert.rejects(
    assertManagerEmailAvailable(db, "legacy.manager@example.com"),
    error => error.code === "already-exists"
  );
  await assertManagerEmailAvailable(db, "another.manager@example.com");
});

test("removing a manager profile revokes franchise access", async () => {
  const uid = `removable-${crypto.randomBytes(6).toString("hex")}`;
  const managerRef = db.collection("franchiseManagers").doc(uid);
  createdRefs.push(managerRef);
  await managerRef.set({ email: "remove@example.com", status: "active", locationId: "shop-one" });

  await removeFranchiseManagerProfile(db, uid);
  assert.equal((await managerRef.get()).exists, false);
  await assert.rejects(
    requireFranchiseLocationAccess({ db, uid, locationId: "shop-one", isAdmin: false }),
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

test("shop-only products are priced and stocked independently from the shared catalog", async () => {
  const suffix = crypto.randomBytes(8).toString("hex");
  const locationId = `shop-${suffix}`;
  const productId = `shop-product-${suffix}`;
  const saleId = `sale-${suffix}`;
  const locationRef = db.collection("localLocations").doc(locationId);
  const shopProductRef = locationRef.collection("products").doc(productId);
  const sharedProductRef = db.collection("localProducts").doc(productId);
  const stockRef = locationRef.collection("stock").doc(productId);
  const saleRef = db.collection("localSales").doc(saleId);
  const movementRef = db.collection("localStockMovements").doc(`received-${suffix}`);
  createdRefs.push(locationRef, shopProductRef, sharedProductRef, stockRef, saleRef, movementRef);
  await Promise.all([
    locationRef.set({ name: "Product Shop", active: true }),
    shopProductRef.set({ name: "Shop-made Honey", packSize: "300 g", pricePaise: 15500, active: true }),
    sharedProductRef.set({ name: "Office Honey", packSize: "300 g", pricePaise: 9900, active: true }),
    stockRef.set({ balance: 5 })
  ]);

  const sale = await completeLocalSale({
    db,
    uid: "manager",
    email: "manager@example.test",
    data: {
      saleId,
      locationId,
      items: [{ productId, quantity: 2 }],
      paymentMethod: "cash"
    }
  });
  assert.equal(sale.totalPaise, 31000);
  assert.equal(sale.items[0].name, "Shop-made Honey");
  assert.equal(sale.items[0].productSource, "shop");
  assert.equal((await stockRef.get()).data().balance, 3);

  const received = await recordLocalStockMovement({
    db,
    uid: "manager",
    email: "manager@example.test",
    data: {
      movementId: `received-${suffix}`,
      locationId,
      productId,
      type: "received",
      quantity: 4
    }
  });
  assert.equal(received.productSource, "shop");
  assert.equal(received.productName, "Shop-made Honey");
  assert.equal((await stockRef.get()).data().balance, 7);
});

test("initializes each shop from the starter catalog once, then leaves its catalog independent", async () => {
  const suffix = crypto.randomBytes(8).toString("hex");
  const locationId = `seed-shop-${suffix}`;
  const productId = `starter-${suffix}`;
  const laterProductId = `later-${suffix}`;
  const locationRef = db.collection("localLocations").doc(locationId);
  const starterRef = db.collection("localProducts").doc(productId);
  const laterRef = db.collection("localProducts").doc(laterProductId);
  const copiedRef = locationRef.collection("products").doc(productId);
  const laterCopyRef = locationRef.collection("products").doc(laterProductId);
  createdRefs.push(locationRef, starterRef, laterRef, copiedRef, laterCopyRef);
  await Promise.all([
    locationRef.set({ name: "Seed Shop", active: true }),
    starterRef.set({
      name: "Starter Honey",
      packSize: "250 g",
      pricePaise: 12500,
      photoUrl: "https://example.test/starter.jpg",
      active: true
    })
  ]);

  const starterProducts = await db.collection("localProducts").where("active", "==", true).get();
  const first = await initializeLocationProductCatalog({ db, locationId, uid: "manager-one" });
  assert.deepEqual(first, { alreadyInitialized: false, copiedCount: starterProducts.size });
  assert.equal((await copiedRef.get()).data().pricePaise, 12500);
  await laterRef.set({ name: "Later Honey", packSize: "500 g", pricePaise: 21000, active: true });

  const repeat = await initializeLocationProductCatalog({ db, locationId, uid: "manager-one" });
  assert.deepEqual(repeat, { alreadyInitialized: true, copiedCount: 0 });
  assert.equal((await laterCopyRef.get()).exists, false);
});

test("records daily opening and closing stock without losing product history", async () => {
  const suffix = crypto.randomBytes(8).toString("hex");
  const locationId = `daily-shop-${suffix}`;
  const date = "2026-04-05";
  const locationRef = db.collection("localLocations").doc(locationId);
  const activeProductRef = locationRef.collection("products").doc(`active-${suffix}`);
  const removedProductRef = locationRef.collection("products").doc(`removed-${suffix}`);
  const unstockedProductRef = locationRef.collection("products").doc(`unstocked-${suffix}`);
  const activeStockRef = locationRef.collection("stock").doc(activeProductRef.id);
  const removedStockRef = locationRef.collection("stock").doc(removedProductRef.id);
  const dailyRef = locationRef.collection("dailyStock").doc(date);
  createdRefs.push(
    locationRef,
    activeProductRef,
    removedProductRef,
    unstockedProductRef,
    activeStockRef,
    removedStockRef,
    dailyRef
  );
  await Promise.all([
    locationRef.set({ name: "Daily Shop", active: true }),
    activeProductRef.set({ name: "Live Honey", packSize: "500 g", active: true }),
    removedProductRef.set({ name: "Removed Honey", packSize: "250 g", active: false }),
    unstockedProductRef.set({ name: "New Honey", packSize: "1 kg", active: true }),
    activeStockRef.set({ balance: 6 }),
    removedStockRef.set({ balance: 2 })
  ]);

  await recordDailyStockSnapshot({
    db,
    locationId,
    date,
    period: "opening",
    scheduledAt: new Date("2026-04-05T00:00:00+05:30")
  });
  await Promise.all([
    activeStockRef.update({ balance: 4 }),
    removedStockRef.update({ balance: 1 })
  ]);
  await recordDailyStockSnapshot({
    db,
    locationId,
    date,
    period: "closing",
    scheduledAt: new Date("2026-04-05T23:59:00+05:30")
  });

  const daily = (await dailyRef.get()).data();
  assert.equal(daily.opening[activeProductRef.id].quantity, 6);
  assert.equal(daily.closing[activeProductRef.id].quantity, 4);
  assert.equal(daily.opening[removedProductRef.id].quantity, 2);
  assert.equal(daily.closing[removedProductRef.id].quantity, 1);
  assert.equal(daily.opening[unstockedProductRef.id].quantity, 0);
  assert.equal(daily.closing[unstockedProductRef.id].quantity, 0);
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
    productRef.set({ name: "Honey", packSize: "500 g", pricePaise: 23000, active: true }),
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
