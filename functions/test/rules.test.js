const fs = require("node:fs");
const path = require("node:path");
const { after, before, describe, it } = require("node:test");
const firebase = require("firebase/compat/app");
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
      db.doc("securityReports/2026-04-04").set({
        reportDate: "2026-04-04",
        adminAccessDenied: 1
      }),
      db.doc("securityDailyActivity/2026-04-04").set({
        adminAccessDenied: 1
      }),
      db.doc("securityAccessRateLimits/test-limit").set({
        lastRecordedAt: new Date()
      }),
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
      db.doc("franchiseManagers/office-manager").set({
        status: "active",
        locationId: "main-office",
        permissions: { canManageProducts: true, canViewStock: true }
      }),
      db.doc("franchiseManagers/legacy-office-manager").set({
        status: "active",
        locationId: "legacy-main-office"
      }),
      db.doc("franchiseManagers/product-manager").set({
        status: "active",
        locationId: "shop-one",
        permissions: { canManageProducts: true, canSell: true, canViewStock: true }
      }),
      db.doc("franchiseManagers/invalid-manager").set({
        status: "active",
        locationId: "shop-one",
        permissions: {
          canSell: false,
          canViewStock: false,
          canManageStock: true,
          canViewSales: false,
          canViewReports: false,
          canManageProducts: true
        }
      }),
      db.doc("franchiseManagers/restricted-manager").set({
        status: "active",
        locationId: "shop-one",
        permissions: {
          canSell: true,
          canViewStock: false,
          canManageStock: false,
          canViewSales: false,
          canViewReports: false,
          canManageProducts: false
        }
      }),
      db.doc("franchiseManagers/disabled-manager").set({
        status: "disabled",
        locationId: "shop-one"
      }),
      db.doc("localLocations/shop-one").set({ name: "Shop One", active: true }),
      db.doc("localLocations/shop-two").set({ name: "Shop Two", active: true }),
      db.doc("localLocations/main-office").set({
        name: "Main Office",
        locationType: "mainOffice",
        active: true
      }),
      db.doc("localLocations/legacy-main-office").set({ name: "Main Office", active: true }),
      db.doc("localLocations/shop-one/products/shop-product").set({
        name: "Shop Honey",
        packSize: "250 g",
        pricePaise: 12000,
        photoPath: "franchise-products/shop-one/shop-product/photo.png",
        photoUrl: "",
        active: true,
        createdBy: "manager-one"
      }),
      db.doc("localLocations/shop-one/products/upload-product").set({
        name: "Upload Honey",
        packSize: "250 g",
        pricePaise: 12000,
        photoPath: "franchise-products/shop-one/upload-product/photo.png",
        photoUrl: "",
        active: false,
        createdBy: "product-manager"
      }),
      db.doc("localLocations/shop-one/products/invalid-manager-product").set({
        name: "Invalid Permission Honey",
        packSize: "250 g",
        pricePaise: 12000,
        photoPath: "franchise-products/shop-one/invalid-manager-product/photo.png",
        photoUrl: "",
        active: false,
        createdBy: "invalid-manager"
      }),
      db.doc("localLocations/shop-two/products/other-shop-product").set({
        name: "Other Shop Honey",
        active: true,
        createdBy: "manager-two"
      }),
      db.doc("localLocations/main-office/products/office-upload").set({
        name: "Office Honey",
        packSize: "250 g",
        pricePaise: 12000,
        photoPath: "franchise-products/main-office/office-upload/photo.png",
        photoUrl: "",
        active: false,
        createdBy: "office-manager"
      }),
      db.doc("localProducts/active-product").set({
        name: "Honey",
        packSize: "500 g",
        pricePaise: 23000,
        photoUrl: "",
        active: true
      }),
      db.doc("localProducts/inactive-product").set({ name: "Old Honey", active: false }),
      db.doc("localSales/sale-shop-one").set({ locationId: "shop-one", totalPaise: 100 }),
      db.doc("localSales/sale-shop-two").set({ locationId: "shop-two", totalPaise: 200 }),
      db.doc("localStockMovements/movement-shop-one").set({ locationId: "shop-one", productId: "active-product" }),
      db.doc("localStockMovements/movement-shop-two").set({ locationId: "shop-two", productId: "active-product" }),
      db.doc("localLocations/shop-one/stock/active-product").set({ balance: 3 }),
      db.doc("localLocations/shop-two/stock/active-product").set({ balance: 8 }),
      db.doc("localLocations/shop-one/dailyStock/2026-04-05").set({
        locationId: "shop-one",
        date: "2026-04-05",
        opening: {},
        closing: {}
      }),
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
    await assertFails(userDb.doc("securityReports/2026-04-04").get());
    await assertFails(userDb.doc("orders/private-order").get());
    await assertFails(userDb.doc("admins/admin").get());
    await assertSucceeds(adminDb.doc("careerApplications/private-application").get());
    await assertSucceeds(adminDb.doc("securityReports/2026-04-04").get());
    await assertFails(adminDb.doc("securityReports/2026-04-04").update({ adminAccessDenied: 0 }));
    await assertFails(adminDb.doc("securityDailyActivity/2026-04-04").get());
    await assertFails(adminDb.doc("securityAccessRateLimits/test-limit").get());
    await assertSucceeds(adminDb.doc("orders/private-order").get());
    await assertSucceeds(adminDb.doc("admins/admin").get());
    await assertSucceeds(adminDb.collection("localLocations").get());
    await assertSucceeds(adminDb.doc("localLocations/main-office").get());
    await assertSucceeds(adminDb.doc("localLocations/shop-one/dailyStock/2026-04-05").get());
    await assertSucceeds(adminDb.doc("localDailyReports/2026-04-05_shop-one").get());
    await assertSucceeds(adminDb.doc("localStockTransfers/transfer-one").get());
    await assertFails(adminDb.doc("localDailyReports/2026-04-05_shop-one").set({ netRevenuePaise: 1 }));
    await assertFails(adminDb.doc("localStockTransfers/transfer-one").set({ status: "received" }));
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

  it("allows owner-approved managers without email verification only their assigned shop", async () => {
    const managerDb = environment.authenticatedContext("manager-one", { email_verified: false }).firestore();
    const otherManagerDb = environment.authenticatedContext("manager-two", { email_verified: true }).firestore();
    const officeManagerDb = environment.authenticatedContext("office-manager").firestore();
    const legacyOfficeManagerDb = environment.authenticatedContext("legacy-office-manager").firestore();
    const unprovisionedDb = environment.authenticatedContext("alice", { email_verified: false }).firestore();
    const disabledDb = environment.authenticatedContext("disabled-manager", { email_verified: true }).firestore();
    const restrictedDb = environment.authenticatedContext("restricted-manager").firestore();

    await assertSucceeds(managerDb.doc("localLocations/shop-one").get());
    await assertFails(managerDb.doc("localLocations/shop-two").get());
    await assertFails(officeManagerDb.doc("localLocations/main-office").get());
    await assertFails(officeManagerDb.doc("localLocations/main-office/products/office-upload").get());
    await assertFails(legacyOfficeManagerDb.doc("localLocations/legacy-main-office").get());
    await assertSucceeds(managerDb.doc("localLocations/shop-one/stock/active-product").get());
    await assertFails(managerDb.doc("localLocations/shop-two/stock/active-product").get());
    await assertSucceeds(managerDb.doc("localLocations/shop-one/products/shop-product").get());
    await assertFails(managerDb.doc("localLocations/shop-two/products/other-shop-product").get());
    await assertSucceeds(managerDb.collection("localLocations/shop-one/products").where("active", "==", true).get());
    await assertFails(managerDb.doc("localProducts/active-product").get());
    await assertFails(managerDb.doc("localProducts/inactive-product").get());
    await assertSucceeds(managerDb.doc("localLocations/shop-one/dailyStock/2026-04-05").get());
    await assertFails(managerDb.doc("localLocations/shop-two/dailyStock/2026-04-05").get());
    await assertSucceeds(managerDb.doc("localSales/sale-shop-one").get());
    await assertFails(managerDb.doc("localSales/sale-shop-two").get());
    await assertSucceeds(managerDb.doc("localStockMovements/movement-shop-one").get());
    await assertFails(managerDb.doc("localStockMovements/movement-shop-two").get());
    await assertFails(managerDb.doc("localDailyReports/2026-04-05_shop-one").get());
    await assertFails(managerDb.doc("localStockTransfers/transfer-one").get());

    await assertSucceeds(managerDb.collection("localSales").where("locationId", "==", "shop-one").get());
    await assertFails(managerDb.collection("localSales").where("locationId", "==", "shop-two").get());
    await assertSucceeds(otherManagerDb.doc("localLocations/shop-two").get());
    await assertFails(managerDb.doc("localLocations/shop-one").update({ name: "Changed" }));
    await assertFails(managerDb.doc("localLocations/shop-one/stock/active-product").set({ balance: 999 }));
    await assertFails(managerDb.doc("localLocations/shop-one/products/shop-product").update({ pricePaise: 1 }));
    await assertFails(managerDb.doc("localLocations/shop-one/products/unauthorized").set({}));
    await assertFails(managerDb.doc("localLocations/shop-two/hiddenProducts/shared_active-product").set({
      productId: "active-product",
      source: "shared",
      createdBy: "manager-one",
      createdAt: new Date()
    }));
    await assertFails(managerDb.doc("localProducts/active-product").get());
    await assertFails(managerDb.doc("localLocations/shop-one/dailyStock/2026-04-05").update({ opening: {} }));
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
    await assertFails(unprovisionedDb.doc("localLocations/shop-one").get());
    await assertFails(disabledDb.doc("localLocations/shop-one").get());
    await assertSucceeds(restrictedDb.doc("localLocations/shop-one").get());
    await assertSucceeds(restrictedDb.doc("localLocations/shop-one/products/shop-product").get());
    await assertFails(restrictedDb.doc("localLocations/shop-one/stock/active-product").get());
    await assertFails(restrictedDb.doc("localSales/sale-shop-one").get());
    await assertFails(restrictedDb.doc("localStockMovements/movement-shop-one").get());
  });

  it("allows managers to create and archive products only in their assigned shop", async () => {
    const managerDb = environment.authenticatedContext("product-manager", { email_verified: false }).firestore();
    const invalidManagerDb = environment.authenticatedContext("invalid-manager").firestore();
    const productId = "manager-created-product";
    const productRef = managerDb.doc(`localLocations/shop-one/products/${productId}`);
    await assertSucceeds(productRef.set({
      name: "Manager Honey",
      packSize: "300 g",
      pricePaise: 15000,
      photoPath: `franchise-products/shop-one/${productId}/photo.jpg`,
      photoUrl: "",
      active: false,
      createdBy: "product-manager",
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }));
    await assertSucceeds(productRef.update({
      photoUrl: `https://firebasestorage.googleapis.com/v0/b/demo-security-audit.appspot.com/o/franchise-products%2Fshop-one%2F${productId}%2Fphoto.jpg?alt=media&token=sample-token`,
      active: true,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }));
    await assertFails(productRef.update({ pricePaise: 1 }));
    await environment.withSecurityRulesDisabled(async context => {
      await context.firestore().doc(`localLocations/shop-one/stock/${productId}`).set({ balance: 2 });
    });
    const archive = {
      active: false,
      removedBy: "product-manager",
      removedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    await assertFails(productRef.update(archive));
    await environment.withSecurityRulesDisabled(async context => {
      await context.firestore().doc(`localLocations/shop-one/stock/${productId}`).update({ balance: 0 });
    });
    await assertSucceeds(productRef.update(archive));
    await assertFails(productRef.delete());
    await assertFails(productRef.update({
      active: true,
      removedBy: "manager-one",
      removedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }));
    await assertFails(managerDb.doc("localLocations/shop-two/products/forged").set({
      name: "Wrong Shop",
      packSize: "300 g",
      pricePaise: 15000,
      photoPath: "franchise-products/shop-two/forged/photo.jpg",
      photoUrl: "",
      active: false,
      createdBy: "product-manager",
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }));
    await assertFails(invalidManagerDb.doc("localLocations/shop-one/products/invalid-manager-created").set({
      name: "Invalid Permission Product",
      packSize: "250 g",
      pricePaise: 12000,
      photoPath: "franchise-products/shop-one/invalid-manager-created/photo.png",
      photoUrl: "",
      active: false,
      createdBy: "invalid-manager",
      createdAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    }));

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
    const managerStorage = environment.authenticatedContext("manager-one", { email_verified: false }).storage();
    await assertSucceeds(managerStorage.ref("local-products/active-product/photo.png").getDownloadURL());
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

  it("scopes franchise product photo uploads to an incomplete product in the manager's shop", async () => {
    const managerStorage = environment.authenticatedContext("product-manager", { email_verified: false }).storage();
    const officeManagerStorage = environment.authenticatedContext("office-manager").storage();
    const invalidManagerStorage = environment.authenticatedContext("invalid-manager").storage();
    const otherManagerStorage = environment.authenticatedContext("manager-two").storage();
    const ownPhoto = managerStorage.ref("franchise-products/shop-one/upload-product/photo.png");
    await assertSucceeds(ownPhoto.putString("aGVsbG8=", "base64", { contentType: "image/png" }));
    await assertSucceeds(ownPhoto.getDownloadURL());
    await assertFails(officeManagerStorage.ref("franchise-products/main-office/office-upload/photo.png")
      .putString("aGVsbG8=", "base64", { contentType: "image/png" }));
    await assertFails(otherManagerStorage.ref("franchise-products/shop-one/upload-product/other.png")
      .putString("aGVsbG8=", "base64", { contentType: "image/png" }));
    await assertFails(managerStorage.ref("franchise-products/shop-two/other-shop-product/photo.png")
      .putString("aGVsbG8=", "base64", { contentType: "image/png" }));
    await assertFails(invalidManagerStorage.ref("franchise-products/shop-one/invalid-manager-product/photo.png")
      .putString("aGVsbG8=", "base64", { contentType: "image/png" }));
  });
});
