const { FieldValue } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PAYMENT_METHODS = new Set(["cash", "upi", "card", "other"]);

function readId(value, field) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new HttpsError("invalid-argument", `Choose a valid ${field}.`);
  }
  return value;
}

function readOptionalText(value, field, maxLength) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || value.trim().length > maxLength) {
    throw new HttpsError("invalid-argument", `Enter a valid ${field}.`);
  }
  return value.trim();
}

function makeBillNumber(saleId, now = new Date()) {
  const date = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(now).replace(/-/g, "");
  return `NH-${date}-${saleId.toUpperCase()}`;
}

async function completeLocalSale({ db, uid, email, data }) {
  const saleId = readId(data?.saleId, "bill");
  const locationId = readId(data?.locationId, "location");
  const items = data?.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 40) {
    throw new HttpsError("invalid-argument", "Add between 1 and 40 products to the bill.");
  }

  const quantities = new Map();
  for (const item of items) {
    const productId = readId(item?.productId, "product");
    const quantity = item?.quantity;
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999) {
      throw new HttpsError("invalid-argument", "Enter a valid product quantity.");
    }
    quantities.set(productId, (quantities.get(productId) || 0) + quantity);
  }
  if ([...quantities.values()].some(quantity => quantity > 999)) {
    throw new HttpsError("invalid-argument", "A product quantity cannot exceed 999.");
  }

  const paymentMethod = data.paymentMethod;
  if (!PAYMENT_METHODS.has(paymentMethod)) {
    throw new HttpsError("invalid-argument", "Choose a valid payment method.");
  }
  const customerName = readOptionalText(data.customerName, "customer name", 120);
  const notes = readOptionalText(data.notes, "notes", 500);
  const saleRef = db.collection("localSales").doc(saleId);
  const locationRef = db.collection("localLocations").doc(locationId);
  const productRefs = [...quantities.keys()].map(id => ({
    id,
    shop: locationRef.collection("products").doc(id),
    shared: db.collection("localProducts").doc(id)
  }));
  const stockRefs = [...quantities.keys()].map(id => locationRef.collection("stock").doc(id));

  return db.runTransaction(async transaction => {
    const existingSale = await transaction.get(saleRef);
    if (existingSale.exists) {
      const saved = existingSale.data();
      if (saved.locationId !== locationId) {
        throw new HttpsError("permission-denied", "This bill ID belongs to another franchise.");
      }
      const { createdAt, ...saleData } = saved;
      return {
        saleId,
        ...saleData,
        createdAtMillis: createdAt?.toMillis?.() || null,
        alreadyRecorded: true
      };
    }

    const locationSnapshot = await transaction.get(locationRef);
    if (!locationSnapshot.exists || locationSnapshot.data().active === false) {
      throw new HttpsError("failed-precondition", "This location is unavailable.");
    }

    const productSnapshots = [];
    const stockSnapshots = [];
    for (let index = 0; index < productRefs.length; index += 1) {
      const shopProduct = await transaction.get(productRefs[index].shop);
      const sharedProduct = await transaction.get(productRefs[index].shared);
      productSnapshots.push(shopProduct.exists
        ? { snapshot: shopProduct, source: "shop" }
        : { snapshot: sharedProduct, source: "shared" });
      stockSnapshots.push(await transaction.get(stockRefs[index]));
    }

    const saleItems = [];
    let totalPaise = 0;
    const now = new Date();
    const movementRefs = [];
    const stockChanges = [];
    for (let index = 0; index < productRefs.length; index += 1) {
      const { snapshot: productSnapshot, source: productSource } = productSnapshots[index];
      const stockSnapshot = stockSnapshots[index];
      const productId = productRefs[index].id;
      const product = productSnapshot.data();
      if (!productSnapshot.exists || !product || product.active === false) {
        throw new HttpsError("failed-precondition", "A product on this bill is unavailable.");
      }

      const quantity = quantities.get(productId);
      const balance = stockSnapshot.exists ? stockSnapshot.data().balance : 0;
      if (!Number.isSafeInteger(balance) || balance < quantity) {
        throw new HttpsError(
          "failed-precondition",
          `${product.name || "A product"} has only ${Number.isSafeInteger(balance) ? balance : 0} in stock at this location.`
        );
      }
      if (!Number.isSafeInteger(product.pricePaise) || product.pricePaise < 0) {
        throw new HttpsError("failed-precondition", `${product.name || "A product"} has an invalid selling price.`);
      }

      const lineTotalPaise = product.pricePaise * quantity;
      if (!Number.isSafeInteger(lineTotalPaise) || !Number.isSafeInteger(totalPaise + lineTotalPaise)) {
        throw new HttpsError("failed-precondition", "The bill total is too large.");
      }
      totalPaise += lineTotalPaise;
      saleItems.push({
        productId,
        name: String(product.name || ""),
        packSize: String(product.packSize || ""),
        photoUrl: String(product.photoUrl || ""),
        productSource,
        quantity,
        unitPricePaise: product.pricePaise,
        lineTotalPaise
      });

      const nextBalance = balance - quantity;
      stockChanges.push({
        ref: stockRefs[index],
        productId,
        productSource,
        productName: String(product.name || ""),
        packSize: String(product.packSize || ""),
        photoUrl: String(product.photoUrl || ""),
        balance: nextBalance,
        quantityDelta: -quantity,
        previousBalance: balance
      });
      movementRefs.push(db.collection("localStockMovements").doc(`sale_${saleId}_${productId}`));
    }

    const sale = {
      billNumber: makeBillNumber(saleId, now),
      locationId,
      locationName: locationSnapshot.data().name,
      items: saleItems,
      totalPaise,
      paymentMethod,
      customerName,
      notes,
      staffUid: uid,
      staffEmail: email || "",
      createdAt: now
    };

    transaction.create(saleRef, {
      ...sale,
      createdAt: FieldValue.serverTimestamp()
    });
    for (let index = 0; index < stockChanges.length; index += 1) {
      const change = stockChanges[index];
      transaction.set(change.ref, {
        productId: change.productId,
        balance: change.balance,
        updatedAt: FieldValue.serverTimestamp()
      });
      transaction.create(movementRefs[index], {
        type: "sale",
        saleId,
        billNumber: sale.billNumber,
        locationId,
        locationName: sale.locationName,
        productId: change.productId,
        productSource: change.productSource,
        productName: change.productName,
        packSize: change.packSize,
        photoUrl: change.photoUrl,
        quantityDelta: change.quantityDelta,
        previousBalance: change.previousBalance,
        newBalance: change.balance,
        staffUid: uid,
        staffEmail: email || "",
        createdAt: FieldValue.serverTimestamp()
      });
    }

    return { saleId, ...sale, createdAtMillis: now.getTime(), alreadyRecorded: false };
  });
}

async function recordLocalStockMovement({ db, uid, email, data }) {
  const movementId = readId(data?.movementId, "stock movement");
  const locationId = readId(data?.locationId, "location");
  const productId = readId(data?.productId, "product");
  const type = data?.type;
  const quantity = data?.quantity;
  if (!["count", "received"].includes(type)) {
    throw new HttpsError("invalid-argument", "Choose a valid stock action.");
  }
  if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 100000) {
    throw new HttpsError("invalid-argument", "Enter a valid stock quantity.");
  }
  if (type === "received" && quantity < 1) {
    throw new HttpsError("invalid-argument", "Received stock must be at least one unit.");
  }

  const locationRef = db.collection("localLocations").doc(locationId);
  const shopProductRef = locationRef.collection("products").doc(productId);
  const sharedProductRef = db.collection("localProducts").doc(productId);
  const stockRef = locationRef.collection("stock").doc(productId);
  const movementRef = db.collection("localStockMovements").doc(movementId);

  return db.runTransaction(async transaction => {
    const existingMovement = await transaction.get(movementRef);
    if (existingMovement.exists) {
      const saved = existingMovement.data();
      if (saved.locationId !== locationId || saved.productId !== productId) {
        throw new HttpsError("permission-denied", "This stock operation belongs to another franchise.");
      }
      const { createdAt, ...movementData } = saved;
      return {
        movementId,
        ...movementData,
        createdAtMillis: createdAt?.toMillis?.() || null,
        alreadyRecorded: true
      };
    }

    const locationSnapshot = await transaction.get(locationRef);
    const shopProductSnapshot = await transaction.get(shopProductRef);
    const sharedProductSnapshot = await transaction.get(sharedProductRef);
    const productSnapshot = shopProductSnapshot.exists ? shopProductSnapshot : sharedProductSnapshot;
    const productSource = shopProductSnapshot.exists ? "shop" : "shared";
    const stockSnapshot = await transaction.get(stockRef);
    if (!locationSnapshot.exists || locationSnapshot.data().active === false) {
      throw new HttpsError("failed-precondition", "This location is unavailable.");
    }
    if (!productSnapshot.exists || productSnapshot.data().active === false) {
      throw new HttpsError("failed-precondition", "This product is unavailable.");
    }

    const previousBalance = stockSnapshot.exists ? stockSnapshot.data().balance : 0;
    if (!Number.isSafeInteger(previousBalance) || previousBalance < 0) {
      throw new HttpsError("failed-precondition", "The current stock balance is invalid.");
    }
    const newBalance = type === "count" ? quantity : previousBalance + quantity;
    if (!Number.isSafeInteger(newBalance)) {
      throw new HttpsError("failed-precondition", "The resulting stock balance is too large.");
    }
    const movement = {
      type,
      locationId,
      locationName: locationSnapshot.data().name,
      productId,
      productSource,
      productName: productSnapshot.data().name,
      packSize: productSnapshot.data().packSize || "",
      photoUrl: productSnapshot.data().photoUrl || "",
      quantityDelta: newBalance - previousBalance,
      previousBalance,
      newBalance,
      countedQuantity: type === "count" ? quantity : null,
      receivedQuantity: type === "received" ? quantity : null,
      staffUid: uid,
      staffEmail: email || "",
      createdAt: new Date()
    };

    transaction.set(stockRef, {
      productId,
      balance: newBalance,
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.create(movementRef, {
      ...movement,
      createdAt: FieldValue.serverTimestamp()
    });
    return { movementId, ...movement, createdAtMillis: Date.now(), alreadyRecorded: false };
  });
}

async function initializeLocationProductCatalog({ db, locationId, uid }) {
  const validLocationId = readId(locationId, "location");
  if (typeof uid !== "string" || !uid) {
    throw new HttpsError("unauthenticated", "Sign in before initializing the shop catalog.");
  }
  const locationRef = db.collection("localLocations").doc(validLocationId);

  return db.runTransaction(async transaction => {
    const locationSnapshot = await transaction.get(locationRef);
    if (!locationSnapshot.exists || locationSnapshot.data().active === false) {
      throw new HttpsError("failed-precondition", "This location is unavailable.");
    }
    if (locationSnapshot.data().productCatalogInitializedAt) {
      return { alreadyInitialized: true, copiedCount: 0 };
    }

    const sharedSnapshot = await transaction.get(
      db.collection("localProducts").where("active", "==", true)
    );
    const shopSnapshot = await transaction.get(locationRef.collection("products"));
    if (sharedSnapshot.size > 200) {
      throw new HttpsError("failed-precondition", "The starter catalog is too large to copy safely.");
    }

    const existingIds = new Set(shopSnapshot.docs.map(doc => doc.id));
    let copiedCount = 0;
    for (const productSnapshot of sharedSnapshot.docs) {
      if (existingIds.has(productSnapshot.id)) continue;
      const product = productSnapshot.data();
      if (typeof product.name !== "string" || !product.name.trim() ||
          typeof product.packSize !== "string" ||
          !Number.isSafeInteger(product.pricePaise) || product.pricePaise < 0) {
        throw new HttpsError(
          "failed-precondition",
          `The starter product ${productSnapshot.id} has incomplete catalog details.`
        );
      }
      transaction.create(locationRef.collection("products").doc(productSnapshot.id), {
        name: product.name.trim().slice(0, 120),
        packSize: product.packSize.trim().slice(0, 60),
        pricePaise: product.pricePaise,
        photoUrl: typeof product.photoUrl === "string" ? product.photoUrl : "",
        photoPath: typeof product.photoPath === "string" ? product.photoPath : "",
        active: true,
        createdBy: uid,
        copiedFromMainOfficeProductId: productSnapshot.id,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp()
      });
      copiedCount += 1;
    }

    transaction.update(locationRef, {
      productCatalogInitializedAt: FieldValue.serverTimestamp(),
      productCatalogInitializedBy: uid
    });
    return { alreadyInitialized: false, copiedCount };
  });
}

async function recordDailyStockSnapshot({ db, locationId, date, period, scheduledAt = new Date() }) {
  const validLocationId = readId(locationId, "location");
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !["opening", "closing"].includes(period) ||
      !(scheduledAt instanceof Date) || Number.isNaN(scheduledAt.getTime())) {
    throw new HttpsError("invalid-argument", "Choose a valid daily stock snapshot.");
  }

  const locationRef = db.collection("localLocations").doc(validLocationId);
  const dailyRef = locationRef.collection("dailyStock").doc(date);
  return db.runTransaction(async transaction => {
    const locationSnapshot = await transaction.get(locationRef);
    if (!locationSnapshot.exists || locationSnapshot.data().active === false) {
      throw new HttpsError("failed-precondition", "This location is unavailable.");
    }
    const [productsSnapshot, stockSnapshot] = await Promise.all([
      transaction.get(locationRef.collection("products")),
      transaction.get(locationRef.collection("stock"))
    ]);
    const products = new Map(productsSnapshot.docs.map(doc => [doc.id, doc.data()]));
    const stock = new Map(stockSnapshot.docs.map(doc => [doc.id, doc.data()]));
    const productIds = new Set([...products.keys(), ...stock.keys()]);
    const items = {};
    for (const productId of productIds) {
      const product = products.get(productId) || {};
      const savedBalance = stock.get(productId)?.balance;
      if (savedBalance !== undefined && (!Number.isSafeInteger(savedBalance) || savedBalance < 0)) {
        throw new HttpsError("failed-precondition", `The stock balance for ${productId} is invalid.`);
      }
      const item = {
        productId,
        name: String(product.name || stock.get(productId)?.productName || "Product"),
        packSize: String(product.packSize || stock.get(productId)?.packSize || ""),
        quantity: savedBalance === undefined ? 0 : savedBalance,
        photoUrl: String(product.photoUrl || stock.get(productId)?.photoUrl || ""),
        active: product.active !== false
      };
      if (Number.isSafeInteger(product.pricePaise) && product.pricePaise >= 0) {
        item.pricePaise = product.pricePaise;
      }
      items[productId] = item;
    }

    const capturedAtField = `${period}RecordedAt`;
    const scheduledAtField = `${period}ScheduledFor`;
    transaction.set(dailyRef, {
      locationId: validLocationId,
      locationName: String(locationSnapshot.data().name || ""),
      date,
      [period]: items,
      [capturedAtField]: FieldValue.serverTimestamp(),
      [scheduledAtField]: scheduledAt,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    return { locationId: validLocationId, date, period, productCount: productIds.size };
  });
}

module.exports = {
  completeLocalSale,
  initializeLocationProductCatalog,
  recordDailyStockSnapshot,
  recordLocalStockMovement
};
