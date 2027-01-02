const { FieldValue } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const crypto = require("node:crypto");

const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PAYMENT_METHODS = new Set(["cash", "upi", "card", "other"]);
const STOCK_MOVEMENT_TYPES = new Set(["count", "received", "damaged", "returned"]);
const TRANSFER_ACTIONS = new Set(["dispatch", "receive", "cancel"]);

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

function hashRequest(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function readPaymentBreakdown(value, paymentMethod) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length < 1 || value.length > PAYMENT_METHODS.size) {
    throw new HttpsError("invalid-argument", "Enter a valid payment breakdown.");
  }
  const methods = new Set();
  const payments = value.map(payment => {
    const method = payment?.method;
    const amountPaise = payment?.amountPaise;
    if (!PAYMENT_METHODS.has(method) || methods.has(method) ||
        !Number.isSafeInteger(amountPaise) || amountPaise < 1) {
      throw new HttpsError("invalid-argument", "Enter valid, unique payment methods and amounts.");
    }
    methods.add(method);
    return { method, amountPaise };
  });
  if ((payments.length === 1 && paymentMethod !== payments[0].method) ||
      (payments.length > 1 && paymentMethod !== "split")) {
    throw new HttpsError("invalid-argument", "Choose a payment type that matches the payment breakdown.");
  }
  return payments;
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
  if (!PAYMENT_METHODS.has(paymentMethod) && paymentMethod !== "split") {
    throw new HttpsError("invalid-argument", "Choose a valid payment method.");
  }
  const requestedPayments = readPaymentBreakdown(data.paymentBreakdown, paymentMethod);
  if (paymentMethod === "split" && !requestedPayments) {
    throw new HttpsError("invalid-argument", "Enter payment amounts for each split method.");
  }
  const customerName = readOptionalText(data.customerName, "customer name", 120);
  const notes = readOptionalText(data.notes, "notes", 500);
  const requestHash = hashRequest({
    uid,
    locationId,
    items: [...quantities.entries()].sort(([a], [b]) => a.localeCompare(b)),
    paymentMethod,
    paymentBreakdown: requestedPayments,
    customerName,
    notes
  });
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
      if (saved.locationId !== locationId || saved.staffUid !== uid) {
        throw new HttpsError("permission-denied", "This bill ID belongs to another user or franchise.");
      }
      if (saved.requestHash && saved.requestHash !== requestHash) {
        throw new HttpsError("already-exists", "This bill ID was already used for a different sale.");
      }
      const saleData = { ...saved };
      delete saleData.createdAt;
      delete saleData.requestHash;
      return {
        saleId,
        ...saleData,
        createdAtMillis: saved.createdAt?.toMillis?.() || null,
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
    let subtotalPaise = 0;
    const taxableSubtotals = new Map();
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
      if (!Number.isSafeInteger(lineTotalPaise) || !Number.isSafeInteger(subtotalPaise + lineTotalPaise)) {
        throw new HttpsError("failed-precondition", "The bill total is too large.");
      }
      subtotalPaise += lineTotalPaise;
      const locationTaxRateBps = locationSnapshot.data().taxRateBps === undefined
        ? 0
        : locationSnapshot.data().taxRateBps;
      const taxRateBps = product.taxRateBps === undefined ? locationTaxRateBps : product.taxRateBps;
      if (!Number.isSafeInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10000) {
        throw new HttpsError("failed-precondition", `${product.name || "A product"} has an invalid tax rate.`);
      }
      taxableSubtotals.set(taxRateBps, (taxableSubtotals.get(taxRateBps) || 0) + lineTotalPaise);
      saleItems.push({
        productId,
        name: String(product.name || ""),
        packSize: String(product.packSize || ""),
        photoUrl: String(product.photoUrl || ""),
        productSource,
        quantity,
        unitPricePaise: product.pricePaise,
        lineTotalPaise,
        taxRateBps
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

    const taxRateBps = locationSnapshot.data().taxRateBps === undefined
      ? 0
      : locationSnapshot.data().taxRateBps;
    if (!Number.isSafeInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10000) {
      throw new HttpsError("failed-precondition", "The tax configuration for this location is invalid.");
    }
    const taxPaise = [...taxableSubtotals.entries()].reduce((total, [rateBps, taxableSubtotal]) =>
      total + Number((BigInt(taxableSubtotal) * BigInt(rateBps) + 5000n) / 10000n), 0);
    const totalPaise = subtotalPaise + taxPaise;
    if (!Number.isSafeInteger(totalPaise)) {
      throw new HttpsError("failed-precondition", "The bill total is too large.");
    }
    const paymentBreakdown = requestedPayments || [{ method: paymentMethod, amountPaise: totalPaise }];
    const paidPaise = paymentBreakdown.reduce((sum, payment) => sum + payment.amountPaise, 0);
    if (!Number.isSafeInteger(paidPaise) || paidPaise !== totalPaise) {
      throw new HttpsError("invalid-argument", "Payment amounts must equal the final bill amount.");
    }

    const sale = {
      requestHash,
      billNumber: makeBillNumber(saleId, now),
      locationId,
      locationName: locationSnapshot.data().name,
      items: saleItems,
      subtotalPaise,
      taxRateBps,
      taxPaise,
      totalPaise,
      paymentMethod,
      paymentBreakdown,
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

    const { requestHash: saleRequestHash, ...saleData } = sale;
    return { saleId, ...saleData, createdAtMillis: now.getTime(), alreadyRecorded: false };
  });
}

async function recordLocalStockMovement({ db, uid, email, data }) {
  const movementId = readId(data?.movementId, "stock movement");
  const locationId = readId(data?.locationId, "location");
  const productId = readId(data?.productId, "product");
  const type = data?.type;
  const quantity = data?.quantity;
  const reason = readOptionalText(data?.reason, "stock movement reason", 200);
  if (!STOCK_MOVEMENT_TYPES.has(type)) {
    throw new HttpsError("invalid-argument", "Choose a valid stock action.");
  }
  if (!reason) {
    throw new HttpsError("invalid-argument", "Enter a reason or reference for this stock movement.");
  }
  if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 100000) {
    throw new HttpsError("invalid-argument", "Enter a valid stock quantity.");
  }
  if (type !== "count" && quantity < 1) {
    throw new HttpsError("invalid-argument", "Enter at least one unit for this stock movement.");
  }
  const requestHash = hashRequest({ uid, locationId, productId, type, quantity, reason });

  const locationRef = db.collection("localLocations").doc(locationId);
  const shopProductRef = locationRef.collection("products").doc(productId);
  const sharedProductRef = db.collection("localProducts").doc(productId);
  const stockRef = locationRef.collection("stock").doc(productId);
  const movementRef = db.collection("localStockMovements").doc(movementId);

  return db.runTransaction(async transaction => {
    const existingMovement = await transaction.get(movementRef);
    if (existingMovement.exists) {
      const saved = existingMovement.data();
      if (saved.locationId !== locationId || saved.productId !== productId || saved.staffUid !== uid) {
        throw new HttpsError("permission-denied", "This stock operation belongs to another user or franchise.");
      }
      if (saved.requestHash && saved.requestHash !== requestHash) {
        throw new HttpsError("already-exists", "This movement ID was already used for a different stock change.");
      }
      const movementData = { ...saved };
      delete movementData.createdAt;
      delete movementData.requestHash;
      return {
        movementId,
        ...movementData,
        createdAtMillis: saved.createdAt?.toMillis?.() || null,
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
    const newBalance = type === "count" ? quantity :
      type === "damaged" ? previousBalance - quantity : previousBalance + quantity;
    if (newBalance < 0) {
      throw new HttpsError("failed-precondition", "Damaged stock cannot exceed the current location balance.");
    }
    if (!Number.isSafeInteger(newBalance)) {
      throw new HttpsError("failed-precondition", "The resulting stock balance is too large.");
    }
    const movement = {
      requestHash,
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
      reason,
      countedQuantity: type === "count" ? quantity : null,
      receivedQuantity: type === "received" || type === "returned" ? quantity : null,
      damagedQuantity: type === "damaged" ? quantity : null,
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
    const { requestHash: movementRequestHash, ...movementData } = movement;
    return { movementId, ...movementData, createdAtMillis: Date.now(), alreadyRecorded: false };
  });
}

function readTransferItems(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 40) {
    throw new HttpsError("invalid-argument", "Add between 1 and 40 products to the transfer.");
  }
  const items = new Map();
  for (const entry of value) {
    const productId = readId(entry?.productId, "product");
    const quantity = entry?.quantity;
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100000) {
      throw new HttpsError("invalid-argument", "Enter a valid whole-number transfer quantity.");
    }
    const total = (items.get(productId) || 0) + quantity;
    if (!Number.isSafeInteger(total) || total > 100000) {
      throw new HttpsError("invalid-argument", "A product transfer quantity is too large.");
    }
    items.set(productId, total);
  }
  return [...items.entries()].map(([productId, quantity]) => ({ productId, quantity }));
}

async function createLocalStockTransfer({ db, uid, email, data }) {
  const transferId = readId(data?.transferId, "transfer");
  const sourceLocationId = readId(data?.sourceLocationId, "source location");
  const destinationLocationId = readId(data?.destinationLocationId, "destination location");
  if (sourceLocationId === destinationLocationId) {
    throw new HttpsError("invalid-argument", "Choose different source and destination locations.");
  }
  const reference = readOptionalText(data?.reference, "transfer reference", 120);
  if (!reference) {
    throw new HttpsError("invalid-argument", "Enter a transfer reference.");
  }
  const items = readTransferItems(data?.items);
  const requestHash = hashRequest({
    uid,
    sourceLocationId,
    destinationLocationId,
    reference,
    items: items.slice().sort((a, b) => a.productId.localeCompare(b.productId))
  });
  const transferRef = db.collection("localStockTransfers").doc(transferId);
  const sourceRef = db.collection("localLocations").doc(sourceLocationId);
  const destinationRef = db.collection("localLocations").doc(destinationLocationId);

  return db.runTransaction(async transaction => {
    const existing = await transaction.get(transferRef);
    if (existing.exists) {
      const saved = existing.data();
      if (saved.createdBy !== uid) {
        throw new HttpsError("permission-denied", "This transfer ID belongs to another administrator.");
      }
      if (saved.requestHash !== requestHash) {
        throw new HttpsError("already-exists", "This transfer ID was already used for a different request.");
      }
      return { transferId, status: saved.status, alreadyRecorded: true };
    }

    const [source, destination] = await Promise.all([
      transaction.get(sourceRef),
      transaction.get(destinationRef)
    ]);
    if (!source.exists || source.data().active === false ||
        !destination.exists || destination.data().active === false) {
      throw new HttpsError("failed-precondition", "Choose two active locations for this transfer.");
    }

    const products = [];
    for (const item of items) {
      const locationProduct = await transaction.get(
        sourceRef.collection("products").doc(item.productId)
      );
      const catalogProduct = await transaction.get(
        db.collection("localProducts").doc(item.productId)
      );
      const productSnapshot = locationProduct.exists ? locationProduct : catalogProduct;
      if (!productSnapshot.exists || productSnapshot.data().active === false) {
        throw new HttpsError("failed-precondition", "A product in this transfer is unavailable.");
      }
      const product = productSnapshot.data();
      products.push({
        productId: item.productId,
        name: String(product.name || "Product"),
        packSize: String(product.packSize || ""),
        photoUrl: String(product.photoUrl || ""),
        quantity: item.quantity
      });
    }

    transaction.create(transferRef, {
      sourceLocationId,
      sourceLocationName: String(source.data().name || ""),
      destinationLocationId,
      destinationLocationName: String(destination.data().name || ""),
      items: products,
      reference,
      status: "pending",
      requestHash,
      createdBy: uid,
      createdByEmail: email || "",
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    return { transferId, status: "pending", alreadyRecorded: false };
  });
}

async function processLocalStockTransfer({ db, uid, email, data }) {
  const transferId = readId(data?.transferId, "transfer");
  const action = data?.action;
  if (!TRANSFER_ACTIONS.has(action)) {
    throw new HttpsError("invalid-argument", "Choose a valid transfer action.");
  }
  const transferRef = db.collection("localStockTransfers").doc(transferId);
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(transferRef);
    if (!snapshot.exists) {
      throw new HttpsError("not-found", "This stock transfer was not found.");
    }
    const transfer = snapshot.data();
    const alreadyDone = action === "dispatch"
      ? ["dispatched", "received"].includes(transfer.status)
      : action === "receive"
        ? transfer.status === "received"
        : transfer.status === "cancelled";
    if (alreadyDone) {
      return { transferId, status: transfer.status, alreadyProcessed: true };
    }

    if (action === "cancel") {
      if (transfer.status !== "pending") {
        throw new HttpsError("failed-precondition", "Only a pending transfer can be cancelled.");
      }
      transaction.update(transferRef, {
        status: "cancelled",
        cancelledAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        updatedBy: uid
      });
      return { transferId, status: "cancelled", alreadyProcessed: false };
    }

    const requiredStatus = action === "dispatch" ? "pending" : "dispatched";
    if (transfer.status !== requiredStatus) {
      throw new HttpsError(
        "failed-precondition",
        action === "dispatch"
          ? "Only a pending transfer can be dispatched."
          : "Dispatch this transfer before receiving it."
      );
    }
    const locationId = action === "dispatch"
      ? transfer.sourceLocationId
      : transfer.destinationLocationId;
    const locationRef = db.collection("localLocations").doc(locationId);
    const location = await transaction.get(locationRef);
    if (!location.exists) {
      throw new HttpsError("failed-precondition", "The transfer location no longer exists.");
    }
    const items = Array.isArray(transfer.items) ? transfer.items : [];
    const stockSnapshots = [];
    for (const item of items) {
      stockSnapshots.push(await transaction.get(
        locationRef.collection("stock").doc(item.productId)
      ));
    }

    const changes = items.map((item, index) => {
      const previousBalance = stockSnapshots[index].exists
        ? stockSnapshots[index].data().balance
        : 0;
      if (!Number.isSafeInteger(previousBalance) || previousBalance < 0) {
        throw new HttpsError("failed-precondition", "A transfer stock balance is invalid.");
      }
      if (action === "dispatch" && previousBalance < item.quantity) {
        throw new HttpsError(
          "failed-precondition",
          `${item.name || "A product"} has only ${previousBalance} units available at the source.`
        );
      }
      const quantityDelta = action === "dispatch" ? -item.quantity : item.quantity;
      const newBalance = previousBalance + quantityDelta;
      if (!Number.isSafeInteger(newBalance) || newBalance < 0) {
        throw new HttpsError("failed-precondition", "A resulting transfer balance is invalid.");
      }
      return { ...item, previousBalance, newBalance, quantityDelta };
    });
    const sourceLocationName = transfer.sourceLocationName || "";
    const destinationLocationName = transfer.destinationLocationName || "";
    const counterparty = action === "dispatch" ? destinationLocationName : sourceLocationName;
    for (const change of changes) {
      const movementId = `transfer_${transferId}_${change.productId}_${action === "dispatch" ? "out" : "in"}`;
      const movementRef = db.collection("localStockMovements").doc(movementId);
      transaction.set(locationRef.collection("stock").doc(change.productId), {
        productId: change.productId,
        balance: change.newBalance,
        updatedAt: FieldValue.serverTimestamp()
      });
      transaction.create(movementRef, {
        type: action === "dispatch" ? "transfer_out" : "transfer_in",
        transferId,
        transferReference: transfer.reference,
        locationId,
        locationName: String(location.data().name || ""),
        counterpartyLocationId: action === "dispatch"
          ? transfer.destinationLocationId
          : transfer.sourceLocationId,
        counterpartyLocationName: counterparty,
        productId: change.productId,
        productName: change.name || "Product",
        packSize: change.packSize || "",
        photoUrl: change.photoUrl || "",
        quantityDelta: change.quantityDelta,
        previousBalance: change.previousBalance,
        newBalance: change.newBalance,
        reason: `Transfer ${transfer.reference} ${action === "dispatch" ? "to" : "from"} ${counterparty}`,
        staffUid: uid,
        staffEmail: email || "",
        createdAt: FieldValue.serverTimestamp()
      });
    }
    const status = action === "dispatch" ? "dispatched" : "received";
    transaction.update(transferRef, {
      status,
      [action === "dispatch" ? "dispatchedAt" : "receivedAt"]: FieldValue.serverTimestamp(),
      [action === "dispatch" ? "dispatchedBy" : "receivedBy"]: uid,
      updatedAt: FieldValue.serverTimestamp(),
      updatedBy: uid
    });
    return { transferId, status, alreadyProcessed: false };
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
  createLocalStockTransfer,
  initializeLocationProductCatalog,
  processLocalStockTransfer,
  recordDailyStockSnapshot,
  recordLocalStockMovement
};
