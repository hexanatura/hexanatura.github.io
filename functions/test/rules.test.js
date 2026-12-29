const fs = require("node:fs");
const path = require("node:path");
const { after, before, describe, it } = require("node:test");
require("firebase/compat/app");
require("firebase/compat/firestore");
require("firebase/compat/storage");
const {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment
} = require("@firebase/rules-unit-testing");

const projectId = "demo-security-audit";
const firestoreRules = fs.readFileSync(
  path.resolve(__dirname, "../../firestore.rules"),
  "utf8"
);
const storageRules = fs.readFileSync(
  path.resolve(__dirname, "../../storage.rules"),
  "utf8"
);

let environment;

before(async () => {
  environment = await initializeTestEnvironment({
    projectId,
    firestore: { rules: firestoreRules },
    storage: { rules: storageRules }
  });

  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await Promise.all([
      db.doc("users/alice").set({ displayName: "Alice" }),
      db.doc("users/bob").set({ displayName: "Bob" }),
      db.doc("users/bob/orders/private-order").set({ paymentStatus: "paid" }),
      db.doc("orders/private-order").set({ paymentStatus: "paid" }),
      db.doc("tempOrders/checkout").set({ paymentStatus: "paid" }),
      db.doc("careerApplications/private-application").set({ name: "Private" }),
      db.doc("admins/admin").set({ admin: true }),
      db.doc("admins/alice").set({ admin: false }),
      db.doc("franchiseManagers/manager-one").set({
        status: "active",
        locationId: "shop-one",
        locationName: "Shop One"
      }),
      db.doc("franchiseManagers/manager-two").set({
        status: "active",
        locationId: "shop-two",
        locationName: "Shop Two"
      }),
      db.doc("franchiseManagers/disabled-manager").set({
        status: "disabled",
        locationId: "shop-one"
      }),
      db.doc("localLocations/shop-one").set({ name: "Shop One", active: true }),
      db.doc("localLocations/shop-two").set({ name: "Shop Two", active: true }),
      db.doc("localProducts/active-product").set({ name: "Honey", active: true }),
      db.doc("localProducts/inactive-product").set({ name: "Old Honey", active: false }),
      db.doc("localSales/sale-shop-one").set({ locationId: "shop-one", totalPaise: 100 }),
      db.doc("localSales/sale-shop-two").set({ locationId: "shop-two", totalPaise: 200 }),
      db.doc("localStockMovements/movement-shop-one").set({ locationId: "shop-one", productId: "active-product" }),
      db.doc("localStockMovements/movement-shop-two").set({ locationId: "shop-two", productId: "active-product" }),
      db.doc("localLocations/shop-one/stock/active-product").set({ balance: 3 }),
      db.doc("localLocations/shop-two/stock/active-product").set({ balance: 8 }),
      db.doc("reviews/approved").set({ reviewText: "Approved", status: "approved" }),
      db.doc("reviews/pending").set({ reviewText: "Pending", status: "pending" }),
      db.doc("contactSubmissions/message").set({ message: "Private" })
    ]);
  });
  await environment.withSecurityRulesDisabled(async (context) => {
    await context.storage()
      .ref("career-applications/private-resume.txt")
      .putString("private resume");
    await context.storage()
      .ref("local-products/active-product/photo.png")
      .putString("aGVsbG8=", "base64", { contentType: "image/png" });
  });
});

after(async () => {
  await environment?.cleanup();
});

describe("Firestore security rules", () => {
  it("denies anonymous access to private user and order data", async () => {
    const db = environment.unauthenticatedContext().firestore();
    await assertFails(db.doc("users/alice").get());
    await assertFails(db.doc("orders/private-order").get());
    await assertFails(db.doc("tempOrders/checkout").get());
    await assertFails(db.doc("careerApplications/anonymous-create").set({ name: "Anonymous" }));
    await assertSucceeds(db.doc("reviews/approved").get());
    await assertFails(db.doc("reviews/pending").get());
  });

  it("allows users to read only their own records", async () => {
    const db = environment.authenticatedContext("alice").firestore();
    await assertSucceeds(db.doc("users/alice").get());
    await assertFails(db.doc("users/bob").get());
    await assertFails(db.doc("users/bob/orders/private-order").get());
  });

  it("denies users from modifying another user's records", async () => {
    const db = environment.authenticatedContext("alice").firestore();
    await assertFails(db.doc("users/alice").update({ admin: true }));
    await assertFails(db.doc("users/bob").set({ displayName: "Changed" }));
    await assertFails(db.doc("users/bob/addresses/forged").set({ name: "Changed" }));
    await assertFails(db.doc("users/bob/orders/forged").set({ paymentStatus: "paid" }));
  });

  it("restricts admin-only data to users with an admin record", async () => {
    const userDb = environment.authenticatedContext("alice").firestore();
    const adminDb = environment.authenticatedContext("admin").firestore();
    await assertFails(userDb.doc("careerApplications/private-application").get());
    await assertFails(userDb.doc("orders/private-order").get());
    await assertFails(userDb.doc("admins/admin").get());
    await assertSucceeds(adminDb.doc("careerApplications/private-application").get());
    await assertSucceeds(adminDb.doc("orders/private-order").get());
    await assertSucceeds(adminDb.doc("admins/admin").get());
  });

  it("keeps local catalog writes and sales creation server-only", async () => {
    const userDb = environment.authenticatedContext("alice").firestore();
    const adminDb = environment.authenticatedContext("admin").firestore();
    await assertFails(userDb.doc("localProducts/honey-500g").get());
    await assertFails(userDb.doc("localProducts/honey-500g").set({ name: "Honey" }));
    await assertSucceeds(adminDb.doc("localProducts/honey-500g").set({ name: "Local Honey" }));
    await assertSucceeds(adminDb.doc("localLocations/shop-one").set({ name: "Shop One" }));
    await assertFails(adminDb.doc("localSales/bill-one").set({ totalPaise: 100 }));
    await assertFails(adminDb.doc("localLocations/shop-one/stock/honey-500g").set({ balance: 3 }));
  });

  it("limits franchise managers to their assigned location and shared active catalog", async () => {
    const managerDb = environment.authenticatedContext("manager-one", { email_verified: true }).firestore();
    const otherManagerDb = environment.authenticatedContext("manager-two", { email_verified: true }).firestore();
    const unverifiedDb = environment.authenticatedContext("manager-one", { email_verified: false }).firestore();
    const disabledDb = environment.authenticatedContext("disabled-manager", { email_verified: true }).firestore();

    await assertSucceeds(managerDb.doc("localLocations/shop-one").get());
    await assertFails(managerDb.doc("localLocations/shop-two").get());
    await assertSucceeds(managerDb.doc("localLocations/shop-one/stock/active-product").get());
    await assertFails(managerDb.doc("localLocations/shop-two/stock/active-product").get());
    await assertSucceeds(managerDb.doc("localProducts/active-product").get());
    await assertFails(managerDb.doc("localProducts/inactive-product").get());
    await assertSucceeds(managerDb.doc("localSales/sale-shop-one").get());
    await assertFails(managerDb.doc("localSales/sale-shop-two").get());
    await assertSucceeds(managerDb.doc("localStockMovements/movement-shop-one").get());
    await assertFails(managerDb.doc("localStockMovements/movement-shop-two").get());

    await assertSucceeds(managerDb.collection("localSales").where("locationId", "==", "shop-one").get());
    await assertFails(managerDb.collection("localSales").where("locationId", "==", "shop-two").get());
    await assertSucceeds(otherManagerDb.doc("localLocations/shop-two").get());
    await assertFails(managerDb.doc("localLocations/shop-one").update({ name: "Changed" }));
    await assertFails(managerDb.doc("localLocations/shop-one/stock/active-product").set({ balance: 999 }));
    await assertFails(managerDb.doc("localProducts/active-product").update({ pricePaise: 1 }));
    await assertFails(managerDb.doc("localSales/forged").set({ locationId: "shop-one" }));
    await assertFails(managerDb.doc("franchiseManagers/manager-one").update({ locationId: "shop-two" }));
    await assertFails(managerDb.doc("franchiseManagers/forged-manager").set({
      uid: "forged-manager",
      status: "active",
      locationId: "shop-two"
    }));
    await assertSucceeds(managerDb.doc("franchiseManagers/manager-one").get());
    await assertFails(managerDb.doc("franchiseManagers/manager-two").get());
    await assertFails(managerDb.doc("franchiseManagers/manager-one").delete());
    await assertFails(managerDb.doc("admins/admin").get());
    await assertFails(managerDb.doc("orders/private-order").get());
    await assertFails(unverifiedDb.doc("localLocations/shop-one").get());
    await assertFails(disabledDb.doc("localLocations/shop-one").get());
  });

  it("limits notification device tokens to their authenticated admin owner", async () => {
    const userDb = environment.authenticatedContext("alice").firestore();
    const adminDb = environment.authenticatedContext("admin").firestore();
    await assertFails(userDb.doc("managerNotificationDevices/alice-phone").set({
      uid: "alice",
      token: "not-an-admin-token",
      updatedAt: new Date()
    }));
    await assertSucceeds(adminDb.doc("managerNotificationDevices/admin-phone").set({
      uid: "admin",
      token: "admin-device-token",
      updatedAt: new Date()
    }));
    await assertFails(adminDb.doc("managerNotificationDevices/other-admin-phone").set({
      uid: "alice",
      token: "forged-token",
      updatedAt: new Date()
    }));
  });

  it("prevents clients from creating paid or temporary orders", async () => {
    const db = environment.authenticatedContext("alice").firestore();
    await assertFails(db.doc("orders/forged").set({ paymentStatus: "paid" }));
    await assertFails(db.doc("tempOrders/forged").set({ paymentStatus: "paid" }));
    await assertFails(db.doc("users/alice/orders/forged").set({ paymentStatus: "paid" }));
  });

  it("allows only admins to create reviews and contact records", async () => {
    const userDb = environment.authenticatedContext("alice").firestore();
    const adminDb = environment.authenticatedContext("admin").firestore();
    await assertFails(userDb.doc("reviews/forged").set({ reviewText: "Fake" }));
    await assertFails(userDb.doc("contactSubmissions/forged").set({ message: "Spam" }));
    await assertSucceeds(adminDb.doc("reviews/admin-created").set({ reviewText: "Valid" }));
    await assertSucceeds(adminDb.doc("contactSubmissions/admin-created").set({ message: "Valid" }));
    await assertFails(userDb.doc("activities/forged").set({
      type: "PROMO_USED",
      timestamp: Date.now()
    }));
    await assertSucceeds(adminDb.doc("activities/admin-created").set({
      type: "PROMO_USED",
      timestamp: Date.now()
    }));
  });
});

describe("Storage security rules", () => {
  it("denies client uploads for anonymous and authenticated users", async () => {
    const anonymousStorage = environment.unauthenticatedContext().storage();
    const userStorage = environment.authenticatedContext("alice").storage();
    await assertFails(anonymousStorage.ref("career-applications/resume.txt").putString("file"));
    await assertFails(userStorage.ref("career-applications/resume.txt").putString("file"));
    await assertFails(anonymousStorage.ref("career-applications/private-resume.txt").getDownloadURL());
    await assertFails(userStorage.ref("career-applications/private-resume.txt").getDownloadURL());
  });

  it("allows only admins to upload local product photos", async () => {
    const adminStorage = environment.authenticatedContext("admin").storage();
    const userStorage = environment.authenticatedContext("alice").storage();
    const managerStorage = environment.authenticatedContext("manager-one", { email_verified: true }).storage();
    const unverifiedStorage = environment.authenticatedContext("manager-one", { email_verified: false }).storage();
    await assertSucceeds(managerStorage.ref("local-products/active-product/photo.png").getDownloadURL());
    await assertFails(unverifiedStorage.ref("local-products/active-product/photo.png").getDownloadURL());
    await assertSucceeds(adminStorage.ref("local-products/honey/photo.png").putString(
      "aGVsbG8=",
      "base64",
      { contentType: "image/png" }
    ));
    await assertFails(userStorage.ref("local-products/honey/photo.png").putString(
      "aGVsbG8=",
      "base64",
      { contentType: "image/png" }
    ));
    await assertFails(adminStorage.ref("local-products/honey/document.txt").putString(
      "aGVsbG8=",
      "base64",
      { contentType: "text/plain" }
    ));
  });
});
