(function () {
  const app = window.franchiseFirebaseApp || firebase.app();
  const auth = app.auth();
  const db = app.firestore();
  const storage = app.storage();
  const functions = app.functions("asia-south1");
  const currency = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
  const splitPaymentError = "Split payment amounts must be at least two methods and equal the payable total.";
  const defaultPermissions = {
    canSell: true,
    canViewStock: true,
    canManageStock: true,
    canViewSales: true,
    canViewReports: true,
    canManageProducts: false
  };
  const paymentMethodLabels = Object.freeze({
    cash: "Cash",
    upi: "UPI",
    card: "Card",
    other: "Other",
    split: "Split"
  });
  const stockActionDetails = Object.freeze({
    count: {
      quantityLabel: "Current count",
      help: "Enter the total quantity physically on hand. This replaces the current count.",
      reason: "Physical stock count"
    },
    received: {
      quantityLabel: "Units received",
      help: "Enter the number of units added to available stock.",
      reason: "Stock received"
    },
    damaged: {
      quantityLabel: "Units damaged",
      help: "Enter the number of units removed from saleable stock.",
      reason: "Stock marked damaged"
    },
    returned: {
      quantityLabel: "Units returned",
      help: "Enter the number of returned units added back to available stock.",
      reason: "Stock returned"
    }
  });
  const state = {
    user: null,
    access: null,
    adminLocations: [],
    requestedLocationId: "",
    pendingAuthNotice: "",
    permissions: {},
    location: null,
    products: [],
    stock: new Map(),
    sales: [],
    movements: [],
    cart: new Map(),
    pendingSale: null,
    retryAllowed: false,
    busy: false,
    fresh: { location: false, products: false, stock: false },
    lastSyncedAt: null,
    unsubscribers: [],
    selectedStockProduct: null,
    stockActionActiveValue: "count",
    productImageFile: null,
    productImagePreviewUrl: null,
    noticeTimer: null
  };

  function byId(id) {
    return document.getElementById(id);
  }

  function money(paise) {
    return currency.format((Number(paise) || 0) / 100);
  }

  function dateFrom(value) {
    if (value && typeof value.toDate === "function") return value.toDate();
    const seconds = Number(value?._seconds ?? value?.seconds);
    if (Number.isFinite(seconds)) {
      const nanoseconds = Number(value?._nanoseconds ?? value?.nanoseconds) || 0;
      return new Date(seconds * 1000 + nanoseconds / 1000000);
    }
    if (value instanceof Date) return value;
    if (typeof value === "number") return new Date(value);
    if (typeof value === "string") return new Date(value);
    return null;
  }

  function dateText(value) {
    const date = dateFrom(value);
    return date && !Number.isNaN(date.getTime())
      ? date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })
      : "Date unavailable";
  }

  function shortReference(value) {
    const reference = String(value || "");
    const bill = reference.match(/^(NH-\d{8}-)(.+)$/);
    if (bill && bill[2].length > 8) return `${bill[1]}…${bill[2].slice(-6)}`;
    if (reference.length > 20) return `${reference.slice(0, 9)}…${reference.slice(-6)}`;
    return reference;
  }

  function dateKey(date) {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(date);
  }

  function node(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  }

  function safeImageUrl(value) {
    try {
      const url = new URL(value);
      return url.protocol === "https:" ? url.href : "";
    } catch (error) {
      return "";
    }
  }

  function setProductNotice(message, kind) {
    const target = byId("productNotice");
    target.textContent = message || "";
    target.hidden = !message;
    if (message) target.dataset.kind = kind || "info";
    else target.removeAttribute("data-kind");
  }

  function resetProductForm() {
    byId("productForm").reset();
    state.productImageFile = null;
    if (state.productImagePreviewUrl) {
      URL.revokeObjectURL(state.productImagePreviewUrl);
      state.productImagePreviewUrl = null;
    }
    byId("productPhotoPreview").textContent = "Choose an image or take a photo";
    byId("productPhotoStatus").textContent = "JPG, PNG or WebP, up to 5 MB.";
    setProductNotice("");
  }

  function openProductDialog() {
    if (!state.permissions.canManageProducts) return;
    resetProductForm();
    byId("productDialog").showModal();
  }

  function closeProductDialog() {
    if (state.busy) return;
    byId("productDialog").close();
  }

  function selectProductPhoto(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
    if (!extensions[file.type] || file.size < 1 || file.size > 5 * 1024 * 1024) {
      setProductNotice("Choose a JPG, PNG or WebP image no larger than 5 MB.", "error");
      event.target.value = "";
      return;
    }
    const otherInput = byId(event.target.id === "productPhotoUpload" ? "productPhotoCamera" : "productPhotoUpload");
    otherInput.value = "";
    if (state.productImagePreviewUrl) URL.revokeObjectURL(state.productImagePreviewUrl);
    state.productImageFile = file;
    state.productImagePreviewUrl = URL.createObjectURL(file);
    const preview = node("img");
    preview.src = state.productImagePreviewUrl;
    preview.alt = "Selected product photo preview";
    byId("productPhotoPreview").replaceChildren(preview);
    byId("productPhotoStatus").textContent = `${file.name} · ${(file.size / 1024 / 1024).toFixed(2)} MB`;
    setProductNotice("");
  }

  async function saveNewProduct(event) {
    event.preventDefault();
    if (!state.permissions.canManageProducts || state.busy) return;
    if (!navigator.onLine || !state.fresh.location) {
      setProductNotice("Reconnect and wait for the shop to sync before adding a product.", "error");
      return;
    }

    const name = byId("newProductName").value.trim();
    const packSize = byId("newProductPackSize").value.trim();
    const priceValue = Number(byId("newProductPrice").value);
    const pricePaise = Math.round(priceValue * 100);
    const file = state.productImageFile;
    const extensions = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
    if (!name || name.length > 120 || !packSize || packSize.length > 60 ||
        !Number.isSafeInteger(pricePaise) || pricePaise < 0 || pricePaise > 100000000) {
      setProductNotice("Enter a product name, pack size, and a valid price.", "error");
      return;
    }
    if (!file || !extensions[file.type] || file.size < 1 || file.size > 5 * 1024 * 1024) {
      setProductNotice("Upload or take a JPG, PNG or WebP product photo up to 5 MB.", "error");
      return;
    }

    const locationId = state.access.locationId;
    const productRef = db.collection("localLocations").doc(locationId)
      .collection("products").doc();
    const photoPath = `franchise-products/${locationId}/${productRef.id}/photo.${extensions[file.type]}`;
    const photoRef = storage.ref(photoPath);
    let documentCreated = false;
    let imageUploaded = false;
    let productActivated = false;
    let activationUncertain = false;
    let photoUrl = "";
    state.busy = true;
    byId("saveProduct").disabled = true;
    byId("chooseProductPhoto").disabled = true;
    byId("captureProductPhoto").disabled = true;
    byId("cancelProduct").disabled = true;
    byId("closeProductDialog").disabled = true;
    setProductNotice("Saving product and uploading photo…", "info");
    try {
      await productRef.set({
        name,
        packSize,
        pricePaise,
        photoPath,
        photoUrl: "",
        active: false,
        createdBy: state.user.uid,
        createdAt: firebase.firestore.FieldValue.serverTimestamp(),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      });
      documentCreated = true;
      await photoRef.put(file, { contentType: file.type });
      imageUploaded = true;
      photoUrl = await photoRef.getDownloadURL();
      try {
        await productRef.update({
          photoUrl,
          active: true,
          updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
        productActivated = true;
      } catch (error) {
        try {
          const current = await productRef.get();
          productActivated = current.exists &&
            current.data().active === true &&
            current.data().photoUrl === photoUrl;
        } catch (readError) {
          activationUncertain = true;
          console.error("Could not confirm whether the uploaded product became active.", readError);
          throw error;
        }
        if (!productActivated) throw error;
      }
    } catch (error) {
      console.error("Could not add the franchise product.", error);
      let cleanupComplete = true;
      if (documentCreated && !productActivated && !activationUncertain) {
        if (imageUploaded) {
          try {
            await photoRef.delete();
          } catch (cleanupError) {
            cleanupComplete = false;
            console.error("Could not remove the incomplete product photo.", cleanupError);
          }
        }
        if (cleanupComplete) {
          try {
            await productRef.delete();
          } catch (cleanupError) {
            cleanupComplete = false;
            console.error("Could not remove the incomplete product record.", cleanupError);
          }
        }
      }
      if (activationUncertain) {
        setProductNotice("The upload may have completed, but its status could not be confirmed. Check the product list before trying again.", "error");
      } else if (!cleanupComplete) {
        setProductNotice("The product is not available for sale, but cleanup did not finish. Contact the Natura administrator.", "error");
      } else if (error.code === "permission-denied" || error.code === "storage/unauthorized") {
        setProductNotice("Your account is not permitted to add products or upload photos for this shop.", "error");
      } else {
        setProductNotice(error.message || "Could not add the product. Check your connection and try again.", "error");
      }
      return;
    } finally {
      state.busy = false;
      byId("saveProduct").disabled = false;
      byId("chooseProductPhoto").disabled = false;
      byId("captureProductPhoto").disabled = false;
      byId("cancelProduct").disabled = false;
      byId("closeProductDialog").disabled = false;
      renderAll();
    }

    byId("productDialog").close();
    notice("Product added to this shop.", "success");
  }

  function notice(message, kind) {
    const target = byId("notice");
    const authTarget = byId("authNotice");
    const activeTarget = byId("posPanel").hidden ? authTarget : target;
    window.clearTimeout(state.noticeTimer);
    [target, authTarget].forEach(item => {
      item.hidden = item !== activeTarget || !message;
      item.textContent = item === activeTarget ? message || "" : "";
      if (item === activeTarget && message) item.dataset.kind = kind || "info";
      else item.removeAttribute("data-kind");
    });
    if (message && kind === "success") {
      state.noticeTimer = window.setTimeout(() => notice(""), 4000);
    }
  }

  function clearSplitPaymentError() {
    if (byId("notice").textContent === splitPaymentError) notice("");
  }

  function stopListeners() {
    state.unsubscribers.forEach(unsubscribe => unsubscribe());
    state.unsubscribers = [];
  }

  function clearLocationData() {
    state.access = null;
    state.adminLocations = [];
    state.permissions = {};
    state.location = null;
    state.products = [];
    state.stock = new Map();
    state.sales = [];
    state.movements = [];
    state.cart.clear();
    state.fresh = { location: false, products: false, stock: false };
    byId("adminLocationPicker").hidden = true;
    byId("adminSetupNotice").hidden = true;
    byId("posTabs").hidden = false;
    renderAll();
  }

  function pendingKey() {
    return state.user && state.access?.locationId
      ? `naturaFranchisePendingSale:${state.user.uid}:${state.access.locationId}`
      : "";
  }

  function restorePendingSale() {
    const key = pendingKey();
    if (!key) return;
    let raw = localStorage.getItem(key);
    const oldKey = `naturaFranchisePendingSale:${state.user.uid}`;
    if (!raw) {
      const oldRaw = localStorage.getItem(oldKey);
      if (oldRaw) {
        try {
          const oldPending = JSON.parse(oldRaw);
          if (oldPending.payload?.locationId === state.access.locationId) {
            raw = oldRaw;
            localStorage.setItem(key, raw);
            localStorage.removeItem(oldKey);
          } else if (state.access.role !== "admin") {
            raw = oldRaw;
          }
        } catch {
          raw = oldRaw;
        }
      }
    }
    if (!raw) return;
    try {
      const pending = JSON.parse(raw);
      if (typeof pending.saleId !== "string" ||
          pending.payload?.locationId !== state.access.locationId ||
          !Array.isArray(pending.payload.items) ||
          !pending.payload.items.length) {
        state.pendingSale = { invalid: true };
        notice("A saved bill could not be verified. Do not clear browser data; contact the Natura administrator.", "error");
        return;
      }
      state.pendingSale = pending;
      state.cart = new Map(pending.payload.items.map(item => [item.productId, item.quantity]));
      byId("paymentMethod").value = pending.payload.paymentMethod || "cash";
      if (pending.payload.paymentBreakdown) {
        pending.payload.paymentBreakdown.forEach(payment => {
          const input = document.querySelector(`[data-payment-amount="${payment.method}"]`);
          if (input) input.value = (payment.amountPaise / 100).toFixed(2);
        });
      }
      updateSplitFields();
    } catch (error) {
      console.error("Could not read the saved bill state.", error);
      state.pendingSale = { invalid: true };
      notice("A saved bill could not be read. Do not clear browser data; contact the Natura administrator.", "error");
    }
  }

  function persistPendingSale() {
    if (!state.pendingSale || state.pendingSale.invalid) return false;
    localStorage.setItem(pendingKey(), JSON.stringify(state.pendingSale));
    return true;
  }

  function removePendingSale() {
    try {
      localStorage.removeItem(pendingKey());
      state.pendingSale = null;
      state.retryAllowed = false;
      return true;
    } catch (error) {
      console.error("Could not clear the completed bill state.", error);
      notice("The sale was saved, but this device could not clear its retry record. Recheck Sales History before starting another bill.", "error");
      return false;
    }
  }

  function isOnlineAndFresh() {
    return navigator.onLine &&
      state.fresh.location &&
      state.fresh.products &&
      (!state.permissions.canViewStock || state.fresh.stock);
  }

  function updateConnection() {
    const online = navigator.onLine;
    const status = byId("connectionStatus");
    status.textContent = !online ? "Offline - sales paused" :
      state.pendingSale ? "Pending Sync" :
        isOnlineAndFresh() ? "Online" : "Checking sync";
    status.classList.toggle("offline", !online);
    byId("pendingLabel").textContent = `Pending sync: ${state.pendingSale ? 1 : 0}`;
    byId("syncLabel").textContent = state.lastSyncedAt
      ? `Last synced ${dateText(state.lastSyncedAt)}`
      : "Waiting for server sync";
    renderCart();
  }

  function managerAccessFailure(message) {
    stopListeners();
    clearLocationData();
    byId("posPanel").hidden = true;
    byId("authPanel").hidden = false;
    state.pendingAuthNotice = message;
    void auth.signOut().catch(error => {
      console.error("Could not sign out after franchise access changed.", error);
      notice(message, "error");
    });
  }

  async function loadFranchiseStoreOptions() {
    const select = byId("loginLocation");
    try {
      const response = await functions.httpsCallable("getFranchiseStoreOptions")();
      const locations = response.data?.locations || [];
      select.replaceChildren(new Option("Choose your store", ""));
      locations.forEach(location => {
        const option = new Option(location.name, location.id);
        select.add(option);
      });
      if (!locations.length) {
        select.add(new Option("No active franchise stores available", ""));
        notice("No Franchise Stores are listed. Owner/Admin accounts can still sign in and access active locations.", "info");
      }
    } catch (error) {
      console.error("Could not load franchise store options.", error);
      select.replaceChildren(new Option("Stores unavailable", ""));
      notice("Could not load the store list. You can still sign in; your assigned location will be checked securely.", "info");
    }
  }

  function subscribeToAccess() {
    const managerRef = db.collection("franchiseManagers").doc(state.user.uid);
    state.unsubscribers.push(managerRef.onSnapshot(snapshot => {
      const profile = snapshot.data();
      if (!snapshot.exists || profile.status !== "active" ||
          profile.locationId !== state.access.locationId) {
        managerAccessFailure("Franchise access changed or was disabled. Sign in again or contact the Natura administrator.");
        return;
      }
      const permissions = { ...defaultPermissions, ...(profile.permissions || {}) };
      if (!permissions.canViewStock) {
        permissions.canManageStock = false;
        permissions.canManageProducts = false;
      }
      if (JSON.stringify(permissions) !== JSON.stringify(state.permissions)) {
        void handleAuthState(state.user);
      }
    }, error => {
      console.error("Could not refresh the franchise access profile.", error);
      managerAccessFailure("Could not verify access changes. Reconnect and sign in again.");
    }));
  }

  function startLocationListeners() {
    const locationId = state.access.locationId;
    const locationRef = db.collection("localLocations").doc(locationId);
    state.unsubscribers.push(
      locationRef.onSnapshot({ includeMetadataChanges: true }, snapshot => {
        if (!snapshot.exists || snapshot.data().active === false) {
          managerAccessFailure("Your assigned location is unavailable. Contact the Natura administrator.");
          return;
        }
        state.location = { id: snapshot.id, ...snapshot.data() };
        state.fresh.location = !snapshot.metadata.fromCache;
        state.lastSyncedAt = state.fresh.location ? new Date() : state.lastSyncedAt;
        byId("locationName").textContent = state.location.name || state.access.locationName || "Assigned location";
        updateConnection();
      }, error => {
        console.error("Could not load the assigned location.", error);
        notice("Could not load your assigned location.", "error");
      })
    );

    if (state.permissions.canSell || state.permissions.canViewStock) {
      state.unsubscribers.push(
        locationRef.collection("products").where("active", "==", true)
          .onSnapshot({ includeMetadataChanges: true }, snapshot => {
            state.products = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
              .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
            state.fresh.products = !snapshot.metadata.fromCache;
            if (state.fresh.products) state.lastSyncedAt = new Date();
            renderAll();
          }, error => {
            console.error("Could not load assigned products.", error);
            notice("Could not load products for this location.", "error");
          })
      );
    } else {
      state.fresh.products = true;
    }

    if (state.permissions.canViewStock) {
      state.unsubscribers.push(
        locationRef.collection("stock").onSnapshot({ includeMetadataChanges: true }, snapshot => {
          state.stock = new Map(snapshot.docs.map(doc => [doc.id, doc.data()]));
          state.fresh.stock = !snapshot.metadata.fromCache;
          if (state.fresh.stock) state.lastSyncedAt = new Date();
          renderAll();
        }, error => {
          console.error("Could not load assigned stock.", error);
          notice("Could not load stock for this location.", "error");
        })
      );
    } else {
      state.fresh.stock = true;
    }

    if (state.permissions.canViewSales || state.permissions.canViewReports) {
      state.unsubscribers.push(
        db.collection("localSales").where("locationId", "==", locationId)
          .orderBy("createdAt", "desc").limit(500)
          .onSnapshot(snapshot => {
            state.sales = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            renderSales();
          }, error => {
            console.error("Could not load location sales.", error);
            notice("Could not load sales history for this location.", "error");
          })
      );
    }

    if (state.permissions.canViewStock || state.permissions.canViewReports) {
      state.unsubscribers.push(
        db.collection("localStockMovements").where("locationId", "==", locationId)
          .orderBy("createdAt", "desc").limit(500)
          .onSnapshot(snapshot => {
            state.movements = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
            renderMovements();
          }, error => {
            console.error("Could not load location stock history.", error);
            notice("Could not load stock history for this location.", "error");
          })
      );
    }
    if (state.access.role !== "admin") subscribeToAccess();
    updateConnection();
  }

  async function activateAdminLocation(location) {
    if (state.access?.role !== "admin" || !state.user || !location) return;
    if (state.pendingSale || state.cart.size) {
      byId("adminLocationSelect").value = state.access.locationId || "";
      notice("Finish or clear the current bill before switching locations.", "error");
      return;
    }

    const uid = state.user.uid;
    stopListeners();
    state.access = {
      ...state.access,
      locationId: location.id,
      locationName: location.name || "Unnamed location"
    };
    state.products = [];
    state.stock = new Map();
    state.sales = [];
    state.movements = [];
    state.cart.clear();
    state.pendingSale = null;
    state.retryAllowed = false;
    state.fresh = { location: false, products: false, stock: false };
    state.lastSyncedAt = null;
    byId("adminLocationSelect").value = location.id;
    byId("locationName").textContent = location.name || "Unnamed location";
    byId("adminSetupNotice").hidden = true;
    byId("posTabs").hidden = false;
    localStorage.setItem("naturaFranchiseAdminLocation", location.id);
    renderAll();

    restorePendingSale();
    try {
      if (state.permissions.canSell) {
        await functions.httpsCallable("initializeFranchiseCatalog")({ locationId: location.id });
      }
    } catch (error) {
      console.error("Could not initialize the selected admin location catalog.", error);
      notice(error.message || "Could not initialize this location's catalog.", "error");
    }
    if (state.user?.uid !== uid ||
        state.access?.role !== "admin" ||
        state.access.locationId !== location.id) return;
    startLocationListeners();
  }

  async function handleAuthState(user) {
    stopListeners();
    state.pendingSale = null;
    state.retryAllowed = false;
    clearLocationData();
    state.user = user;
    byId("authPanel").hidden = false;
    byId("posPanel").hidden = true;
    if (!user) {
      byId("loginForm").hidden = false;
      byId("resetPassword").hidden = false;
      byId("authChecking").hidden = true;
      notice(state.pendingAuthNotice || "");
      state.pendingAuthNotice = "";
      return;
    }
    byId("loginForm").hidden = true;
    byId("resetPassword").hidden = true;
    byId("authChecking").hidden = false;
    state.pendingAuthNotice = "";
    notice("");
    byId("userLabel").textContent = user.displayName || user.email || "Signed in";
    const requestedLocationId = state.requestedLocationId;
    try {
      const response = await functions.httpsCallable("getFranchiseManagerAccess")(
        requestedLocationId ? { locationId: requestedLocationId } : {}
      );
      if (auth.currentUser?.uid !== user.uid || state.user?.uid !== user.uid) return;
      const access = response.data || {};
      if (access.role === "admin" && access.status === "active") {
        const snapshot = await db.collection("localLocations").get();
        if (auth.currentUser?.uid !== user.uid || state.user?.uid !== user.uid) return;
        state.adminLocations = snapshot.docs
          .map(doc => ({ id: doc.id, ...doc.data() }))
          .filter(location => location.active !== false)
          .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
        state.access = {
          ...access,
          locationId: "",
          locationName: "",
          locations: state.adminLocations
        };
        state.permissions = { ...defaultPermissions, canManageProducts: true };
        byId("adminLocationPicker").hidden = !state.adminLocations.length;
        byId("adminLocationSelect").replaceChildren(
          ...state.adminLocations.map(location => new Option(location.name || "Unnamed location", location.id))
        );
        byId("authPanel").hidden = true;
        byId("posPanel").hidden = false;
        byId("authChecking").hidden = true;
        byId("userLabel").textContent = "Owner/Admin - all locations";
        applyPermissions();

        if (!state.adminLocations.length) {
          byId("locationName").textContent = "No active locations";
          byId("adminSetupNotice").hidden = false;
          byId("posTabs").hidden = true;
          updateConnection();
          return;
        }

        const savedLocationId = localStorage.getItem("naturaFranchiseAdminLocation");
        const selected = state.adminLocations.find(location => location.id === requestedLocationId) ||
          state.adminLocations.find(location => location.id === savedLocationId) ||
          state.adminLocations.find(location =>
            location.locationType === "mainOffice" ||
            String(location.name || "").trim().toLowerCase() === "main office"
          ) ||
          state.adminLocations[0];
        state.requestedLocationId = "";
        await activateAdminLocation(selected);
        return;
      }
      if (access.role !== "franchiseManager" || access.status !== "active" || !access.locationId) {
        state.pendingAuthNotice = access.status === "disabled"
          ? "Franchise access is disabled. Contact the Natura administrator."
          : "This POS is only available to an approved franchise account.";
        await auth.signOut();
        return;
      }
      if (requestedLocationId && access.locationId !== requestedLocationId) {
        state.pendingAuthNotice = "The selected store does not match this account. Choose the assigned store and try again.";
        state.requestedLocationId = "";
        await auth.signOut();
        return;
      }
      state.requestedLocationId = "";
      state.access = access;
      state.permissions = { ...defaultPermissions, ...(access.permissions || {}) };
      byId("posPanel").hidden = false;
      byId("authPanel").hidden = true;
      byId("authChecking").hidden = true;
      byId("adminSetupNotice").hidden = true;
      byId("posTabs").hidden = false;
      applyPermissions();
      restorePendingSale();
      if (state.permissions.canSell) {
        await functions.httpsCallable("initializeFranchiseCatalog")({ locationId: access.locationId });
      }
      if (auth.currentUser?.uid !== user.uid || state.user?.uid !== user.uid) return;
      startLocationListeners();
    } catch (error) {
      if (auth.currentUser?.uid !== user.uid || state.user?.uid !== user.uid) return;
      console.error("Franchise POS access could not be verified.", error);
      stopListeners();
      clearLocationData();
      byId("posPanel").hidden = true;
      byId("authPanel").hidden = false;
      if (requestedLocationId && String(error.code || "").endsWith("permission-denied")) {
        state.pendingAuthNotice = "The selected store does not match this account. Choose the assigned store and try again.";
        state.requestedLocationId = "";
        await auth.signOut();
        return;
      }
      state.pendingAuthNotice = "Could not verify franchise access. Reconnect and sign in again.";
      state.requestedLocationId = "";
      await auth.signOut();
    }
  }

  function applyPermissions() {
    byId("addProduct").hidden = !state.permissions.canManageProducts;
    byId("stockTab").hidden = !state.permissions.canViewStock && !state.permissions.canManageStock;
    byId("stockHistoryTab").hidden = !state.permissions.canViewStock;
    byId("salesHistoryTab").hidden = !state.permissions.canViewSales;
    byId("historyTab").hidden = !state.permissions.canViewStock && !state.permissions.canViewSales;
    byId("reportsTab").hidden = !state.permissions.canViewReports;
    byId("stockHistoryPanel").hidden = !state.permissions.canViewStock;
    byId("salesHistoryPanel").hidden = !state.permissions.canViewSales;
    setHistoryView(state.permissions.canViewStock ? "stockHistory" : "salesHistory");
    document.querySelector('[data-panel="sale"]').hidden = !state.permissions.canSell;
    if (!state.permissions.canSell) {
      document.querySelector('[data-view="sale"]').hidden = true;
      const firstAllowed = [
        state.permissions.canViewStock || state.permissions.canManageStock ? "stock" : "",
        state.permissions.canViewStock || state.permissions.canViewSales ? "history" : "",
        state.permissions.canViewReports ? "reports" : ""
      ].find(Boolean);
      if (firstAllowed) setView(firstAllowed);
    } else {
      document.querySelector('[data-view="sale"]').hidden = false;
      setView("sale");
    }
  }

  function setView(view) {
    document.querySelectorAll(".tabs [data-view]").forEach(button => {
      button.setAttribute("aria-selected", String(button.dataset.view === view));
    });
    document.querySelectorAll(".view[data-panel]").forEach(panel => {
      panel.classList.toggle("active", panel.dataset.panel === view);
    });
    if (view === "reports") runReport();
  }

  function setHistoryView(view) {
    document.querySelectorAll("[data-history-view]").forEach(button => {
      button.setAttribute("aria-pressed", String(button.dataset.historyView === view));
    });
    document.querySelectorAll("[data-history-panel]").forEach(panel => {
      if (!panel.hidden || panel.dataset.historyPanel === view) {
        panel.hidden = panel.dataset.historyPanel !== view;
      }
    });
  }

  function stockBalance(productId) {
    const value = state.stock.get(productId)?.balance;
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  function taxTotal(subtotalPaise) {
    const rate = state.location?.taxRateBps === undefined ? 0 : state.location.taxRateBps;
    if (!Number.isSafeInteger(rate) || rate < 0 || rate > 10000) return null;
    return Number((BigInt(subtotalPaise) * BigInt(rate) + 5000n) / 10000n);
  }

  function renderProducts() {
    const grid = byId("productGrid");
    grid.replaceChildren();
    const search = byId("productSearch").value.trim().toLocaleLowerCase();
    const products = state.products.filter(product =>
      `${product.name || ""} ${product.packSize || ""}`.toLocaleLowerCase().includes(search));
    if (!products.length) {
      grid.append(node("div", "empty", "No active products are assigned to this location."));
      return;
    }
    products.forEach(product => {
      const button = node("button", "product");
      button.type = "button";
      button.dataset.productId = product.id;
      const url = safeImageUrl(product.photoUrl);
      if (url) {
        const image = node("img");
        image.src = url;
        image.alt = "";
        image.loading = "lazy";
        image.addEventListener("error", () => image.replaceWith(node("div", "photo-placeholder", "Natura")));
        button.append(image);
      } else {
        button.append(node("div", "photo-placeholder", "Natura"));
      }
      button.append(
        node("strong", "", product.name || "Product"),
        node("span", "muted", product.packSize || "Pack size not set"),
        node("span", "price", money(product.pricePaise)),
        node("span", "availability", state.permissions.canViewStock
          ? `${stockBalance(product.id)} available`
          : "Tap to add")
      );
      const quantity = state.cart.get(product.id) || 0;
      if (quantity) button.append(node("span", "quantity", String(quantity)));
      const hasStock = !state.permissions.canViewStock || stockBalance(product.id) > quantity;
      button.disabled = !state.permissions.canSell || state.busy ||
        Boolean(state.pendingSale) || !isOnlineAndFresh() || !hasStock;
      grid.append(button);
    });
  }

  function cartSubtotal() {
    let subtotal = 0;
    state.cart.forEach((quantity, productId) => {
      const product = state.products.find(item => item.id === productId);
      if (product && Number.isSafeInteger(product.pricePaise)) {
        subtotal += product.pricePaise * quantity;
      }
    });
    return subtotal;
  }

  function renderCart() {
    const cart = byId("cart");
    cart.replaceChildren();
    let count = 0;
    state.cart.forEach((quantity, productId) => {
      const product = state.products.find(item => item.id === productId);
      if (!product) return;
      count += quantity;
      const row = node("div", "cart-row");
      const details = node("div");
      details.append(
        node("strong", "", `${product.name || "Product"} x ${quantity}`),
        node("span", "muted", `${product.packSize || ""} · ${money(product.pricePaise * quantity)}`)
      );
      const actions = node("div", "cart-actions");
      [["-", "decrease"], ["+", "increase"], ["Remove", "remove"]].forEach(([label, action]) => {
        const buttonClass = action === "increase"
          ? "small positive"
          : action === "decrease" || action === "remove"
            ? "small negative"
            : "small";
        const button = node("button", buttonClass, label);
        button.type = "button";
        button.dataset.cartAction = action;
        button.dataset.productId = productId;
        button.setAttribute("aria-label", action === "increase"
          ? `Increase ${product.name || "product"} quantity`
          : action === "decrease"
            ? `Decrease ${product.name || "product"} quantity`
            : `Remove ${product.name || "product"} from bill`);
        button.disabled = Boolean(state.pendingSale) || state.busy;
        actions.append(button);
      });
      row.append(details, actions);
      cart.append(row);
    });
    if (!state.cart.size) cart.append(node("div", "empty", "Tap a product to start a bill."));
    const subtotal = cartSubtotal();
    const tax = taxTotal(subtotal);
    const total = subtotal + (tax || 0);
    byId("subtotal").textContent = money(subtotal);
    byId("taxTotal").textContent = tax === null ? "Configuration error" : money(tax);
    byId("billTotal").textContent = tax === null ? "Configuration error" : money(total);
    byId("mobileTotal").textContent = tax === null ? "Configuration error" : money(total);
    byId("mobileCount").textContent = `${count} ${count === 1 ? "item" : "items"}`;
    byId("mobileCart").hidden = !state.cart.size;
    byId("addProduct").disabled = state.busy;
    const canSubmit = state.permissions.canSell && state.cart.size > 0 &&
      isOnlineAndFresh() && tax !== null && !state.busy &&
      (!state.pendingSale || state.retryAllowed);
    byId("completeSale").disabled = !canSubmit;
    const previewComplete = byId("previewCompleteSale");
    if (previewComplete) previewComplete.disabled = !canSubmit;
    byId("previewBill").disabled = !state.cart.size || Boolean(state.pendingSale) || state.busy;
    byId("clearBill").disabled = !state.cart.size || Boolean(state.pendingSale) || state.busy;
    updateSplitFields();
    document.querySelectorAll("[data-payment-amount]").forEach(input => {
      input.disabled = Boolean(state.pendingSale) || state.busy;
    });
    const pending = Boolean(state.pendingSale);
    byId("checkSaleStatus").hidden = !pending || state.pendingSale.invalid;
    byId("checkSaleStatus").disabled = !navigator.onLine || state.busy;
    byId("completeSale").textContent = pending
      ? state.retryAllowed ? "Retry Same Bill" : "Bill Status Unknown"
      : "Complete Sale";
    if (state.pendingSale?.invalid) {
      byId("completeSale").disabled = true;
    }
    if (tax === null) {
      byId("completeSale").disabled = true;
    }
  }

  function updateSplitFields() {
    const split = byId("paymentMethod").value === "split";
    document.querySelectorAll("[data-payment-method]").forEach(button => {
      button.setAttribute("aria-pressed", String(button.dataset.paymentMethod === byId("paymentMethod").value));
      button.disabled = Boolean(state.pendingSale) || state.busy;
    });
    byId("splitFields").hidden = !split;
  }

  function readPayments(totalPaise) {
    const method = byId("paymentMethod").value;
    if (method !== "split") return { paymentMethod: method, paymentBreakdown: undefined };
    const paymentBreakdown = [];
    document.querySelectorAll("[data-payment-amount]").forEach(input => {
      const amount = Number(input.value);
      if (!Number.isFinite(amount) || amount < 0) return;
      const amountPaise = Math.round(amount * 100);
      if (amountPaise > 0) paymentBreakdown.push({ method: input.dataset.paymentAmount, amountPaise });
    });
    if (paymentBreakdown.length < 2 ||
        paymentBreakdown.reduce((sum, item) => sum + item.amountPaise, 0) !== totalPaise) {
      throw new Error(splitPaymentError);
    }
    return { paymentMethod: "split", paymentBreakdown };
  }

  function currentItems() {
    return [...state.cart.entries()].map(([productId, quantity]) => ({ productId, quantity }));
  }

  function renderReceipt(sale, previewOnly) {
    const receipt = byId("receipt");
    byId("previewDialogEyebrow").textContent = previewOnly ? "Review before saving" : "Completed sale";
    byId("previewDialogTitle").textContent = previewOnly ? "Bill preview" : "Sale receipt";
    receipt.replaceChildren();
    receipt.hidden = false;
    receipt.dataset.state = previewOnly ? "preview" : "completed";
    const wordmark = node("div", "receipt-wordmark");
    wordmark.append(node("span", "", "NATURA HONEY"));
    const masthead = node("div", "receipt-masthead");
    masthead.append(
      wordmark,
      node("span", "receipt-stamp", previewOnly ? "Preview · Not saved" : "Sale saved")
    );
    const location = node("section", "receipt-store");
    location.append(
      node("span", "receipt-label", "Store location"),
      node("strong", "receipt-store-name", sale.locationName || state.location?.name || "Assigned location")
    );

    const saleDate = dateFrom(sale.createdAtMillis ?? sale.createdAt ?? new Date());
    const dateIsValid = saleDate && !Number.isNaN(saleDate.getTime());
    const dateLabel = dateIsValid
      ? new Intl.DateTimeFormat("en-IN", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        timeZone: "Asia/Kolkata"
      }).format(saleDate)
      : "Unavailable";
    const timeLabel = dateIsValid
      ? `${new Intl.DateTimeFormat("en-IN", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: true,
        timeZone: "Asia/Kolkata"
      }).format(saleDate)} IST`
      : "Unavailable";
    const cashier = state.user?.displayName || state.user?.email || "Franchise user";
    const meta = node("div", "receipt-meta");
    [
      ["Date", dateLabel],
      ["Time", timeLabel],
      ["Bill number", sale.billNumber || (previewOnly ? "Assigned on completion" : "Unavailable")],
      ["Cashier", cashier]
    ].forEach(([label, value]) => {
      const field = node("div", "receipt-meta-cell");
      field.append(node("span", "receipt-label", label), node("strong", "", value));
      meta.append(field);
    });

    const items = sale.items || [];
    const unitCount = items.reduce((sum, item) =>
      sum + (Number.isSafeInteger(item.quantity) && item.quantity > 0 ? item.quantity : 0), 0);
    const itemsHeading = node("div", "receipt-items-heading");
    itemsHeading.append(
      node("h3", "", "Items"),
      node("span", "receipt-items-count", `${items.length} ${items.length === 1 ? "product" : "products"} · ${unitCount} ${unitCount === 1 ? "unit" : "units"}`)
    );
    const itemList = node("div", "receipt-items");
    items.forEach(item => {
      const name = item.name || "Product";
      const product = state.products.find(current => current.id === item.productId);
      const imageUrl = safeImageUrl(item.photoUrl || product?.photoUrl);
      const imageFrame = node("div", "receipt-item-photo");
      if (imageUrl) {
        const image = node("img");
        image.src = imageUrl;
        image.alt = `${name} product`;
        image.loading = "lazy";
        image.addEventListener("error", () => {
          image.replaceWith(node("span", "receipt-item-placeholder", name.charAt(0).toLocaleUpperCase()));
        });
        imageFrame.append(image);
      } else {
        imageFrame.append(node("span", "receipt-item-placeholder", name.charAt(0).toLocaleUpperCase()));
      }

      const description = node("div");
      description.append(
        node("strong", "receipt-item-name", name)
      );
      const packSize = node("div", "receipt-pack-size");
      packSize.append(
        node("span", "receipt-label", "Pack size"),
        node("strong", "", item.packSize || "Not specified")
      );
      description.append(packSize);

      const itemMain = node("div", "receipt-item-main");
      itemMain.append(imageFrame, description);
      const lineTotalPaise = Number.isSafeInteger(item.lineTotalPaise)
        ? item.lineTotalPaise
        : (Number(item.unitPricePaise) || 0) * (Number(item.quantity) || 0);
      const pricing = node("div", "receipt-item-pricing");
      [
        ["Quantity", String(item.quantity ?? 0)],
        ["Unit price", money(item.unitPricePaise)],
        ["Line total", money(lineTotalPaise)]
      ].forEach(([label, value]) => {
        const field = node("div", "receipt-price-cell");
        field.append(node("span", "receipt-label", label), node("strong", "", value));
        pricing.append(field);
      });

      const row = node("section", "receipt-item");
      row.append(itemMain, pricing);
      itemList.append(row);
    });

    const subtotalPaise = Number.isSafeInteger(sale.subtotalPaise)
      ? sale.subtotalPaise
      : Number(sale.totalPaise) || 0;
    const totals = node("div", "receipt-summary");
    [
      ["Subtotal", money(subtotalPaise)],
      ["Tax", money(sale.taxPaise || 0)]
    ].forEach(([label, value]) => {
      const row = node("div", "receipt-summary-row");
      row.append(node("span", "", label), node("strong", "", value));
      totals.append(row);
    });

    const payment = node("div", "receipt-payment");
    payment.append(node("span", "receipt-label", "Payment method"));
    const paymentMethods = node("div", "receipt-payment-methods");
    const paymentBreakdown = sale.paymentBreakdown?.length
      ? sale.paymentBreakdown
      : [{ method: sale.paymentMethod || "", amountPaise: null }];
    paymentBreakdown.forEach(entry => {
      const knownMethod = Object.prototype.hasOwnProperty.call(paymentMethodLabels, entry.method);
      const method = knownMethod ? entry.method : "other";
      const badge = node("span", `receipt-payment-method payment-${method}`);
      badge.append(node("span", "", paymentMethodLabels[entry.method] || "Other"));
      if (Number.isSafeInteger(entry.amountPaise)) {
        badge.append(node("strong", "", money(entry.amountPaise)));
      }
      paymentMethods.append(badge);
    });
    payment.append(paymentMethods);
    const total = node("div", "receipt-total");
    total.append(node("span", "", "TOTAL"), node("strong", "", money(sale.totalPaise)));
    receipt.append(
      masthead,
      node("p", "receipt-company", "Hexa Apiarium Pvt. Ltd."),
      location,
      meta,
      itemsHeading,
      itemList,
      totals,
      payment,
      total,
      node("p", "receipt-thanks", "Thank you for choosing Natura Honey.")
    );
    const actions = byId("receiptActions");
    actions.replaceChildren();
    const print = node("button", previewOnly ? "secondary" : "", previewOnly ? "Print Preview" : "Print / Save PDF");
    print.type = "button";
    print.addEventListener("click", () => window.print());
    actions.append(print);
    if (previewOnly) {
      const complete = node("button", "", "Complete Sale");
      complete.id = "previewCompleteSale";
      complete.type = "button";
      complete.disabled = byId("completeSale").disabled;
      complete.addEventListener("click", finishSale);
      actions.append(complete);
    }
    if (navigator.share && !previewOnly) {
      const share = node("button", "secondary", "Share Receipt");
      share.type = "button";
      share.addEventListener("click", async () => {
        try {
          await navigator.share({ title: "Natura Honey receipt", text: receipt.innerText });
        } catch (error) {
          if (error.name !== "AbortError") {
            console.error("Receipt sharing failed.", error);
            notice("Could not share the receipt.", "error");
          }
        }
      });
      actions.append(share);
    }
    const dialog = byId("previewDialog");
    if (!dialog.open) dialog.showModal();
  }

  function showPreview() {
    if (!state.cart.size || state.pendingSale) return;
    const items = state.products.flatMap(product => {
      const quantity = state.cart.get(product.id) || 0;
      if (!quantity) return [];
      return [{
        productId: product.id,
        name: product.name,
        packSize: product.packSize || "",
        photoUrl: product.photoUrl || "",
        quantity,
        unitPricePaise: product.pricePaise,
        lineTotalPaise: product.pricePaise * quantity
      }];
    });
    if (items.length !== state.cart.size) {
      notice("A product is no longer available. Review this bill before continuing.", "error");
      return;
    }
    let payments;
    try {
      const tax = taxTotal(cartSubtotal());
      if (tax === null) throw new Error("The location tax configuration is invalid. Contact the Natura administrator.");
      payments = readPayments(cartSubtotal() + tax);
    } catch (error) {
      notice(error.message, "error");
      return;
    }
    renderReceipt({
      ...payments,
      locationName: state.location?.name,
      items,
      subtotalPaise: cartSubtotal(),
      taxPaise: taxTotal(cartSubtotal()),
      totalPaise: cartSubtotal() + taxTotal(cartSubtotal())
    }, true);
  }

  function clearBill() {
    if (state.pendingSale || state.busy) return;
    state.cart.clear();
    document.querySelectorAll("[data-payment-amount]").forEach(input => { input.value = ""; });
    byId("paymentMethod").value = "cash";
    byId("receipt").hidden = true;
    renderAll();
  }

  function isDefiniteError(error) {
    return new Set([
      "functions/failed-precondition",
      "functions/invalid-argument",
      "functions/permission-denied",
      "functions/unauthenticated",
      "functions/not-found",
      "functions/already-exists"
    ]).has(error?.code);
  }

  async function recoverSaleStatus(error) {
    if (!state.pendingSale || state.pendingSale.invalid) return;
    try {
      const response = await functions.httpsCallable("checkLocalSaleStatus")({
        saleId: state.pendingSale.saleId,
        locationId: state.access.locationId
      });
      if (response.data?.exists) {
        completeSale(response.data.sale);
      } else if (isDefiniteError(error)) {
        const oldPending = state.pendingSale;
        if (removePendingSale()) {
          state.cart = new Map(oldPending.payload.items.map(item => [item.productId, item.quantity]));
          notice(`Bill was not saved. ${error.message || "Check the bill and try again."}`, "error");
        }
      } else {
        state.retryAllowed = true;
        notice("No saved bill was found. Retry the same bill when online; the same bill ID prevents duplicate stock deductions.", "error");
      }
    } catch (statusError) {
      console.error("Could not verify the pending bill status.", statusError);
      notice("Bill status is unknown. Keep this bill open and check again when online.", "error");
    }
    renderAll();
  }

  async function finishSale() {
    if (!state.permissions.canSell || !state.cart.size || !isOnlineAndFresh() || state.busy) {
      if (!navigator.onLine) notice("Reconnect before completing a sale. No transaction has been saved yet.", "error");
      return;
    }
    if (state.pendingSale && !state.retryAllowed) return;
    const button = byId("completeSale");
    if (button.disabled && !state.retryAllowed) return;
    state.busy = true;
    renderCart();
    try {
      if (!state.pendingSale) {
        const subtotalPaise = cartSubtotal();
        const taxPaise = taxTotal(subtotalPaise);
        if (taxPaise === null) throw new Error("The location tax configuration is invalid. Contact the Natura administrator.");
        const totalPaise = subtotalPaise + taxPaise;
        const payment = readPayments(totalPaise);
        const pending = {
          saleId: db.collection("localSales").doc().id,
          payload: {
            locationId: state.access.locationId,
            items: currentItems(),
            paymentMethod: payment.paymentMethod,
            ...(payment.paymentBreakdown ? { paymentBreakdown: payment.paymentBreakdown } : {})
          }
        };
        localStorage.setItem(pendingKey(), JSON.stringify(pending));
        state.pendingSale = pending;
      }
      state.retryAllowed = false;
      renderCart();
      notice("Saving sale and deducting stock atomically...", "info");
      const response = await functions.httpsCallable("completeLocalSale")({
        ...state.pendingSale.payload,
        saleId: state.pendingSale.saleId
      });
      completeSale(response.data);
    } catch (error) {
      console.error("Franchise sale submission failed.", error);
      if (error instanceof Error && !error.code) {
        notice(error.message, "error");
        if (state.pendingSale && !state.pendingSale.invalid) {
          try {
            persistPendingSale();
          } catch (storageError) {
            console.error("Could not persist a pending bill.", storageError);
            notice("This device could not preserve the bill retry record. Keep this page open and reconnect before retrying.", "error");
          }
        }
      } else {
        await recoverSaleStatus(error);
      }
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  function completeSale(sale) {
    if (!sale?.saleId) {
      notice("Sale status could not be confirmed. Check Sales History before starting another bill.", "error");
      return;
    }
    const previousCart = state.cart;
    if (!removePendingSale()) {
      state.cart = previousCart;
      return;
    }
    state.cart = new Map();
    document.querySelectorAll("[data-payment-amount]").forEach(input => { input.value = ""; });
    byId("paymentMethod").value = "cash";
    state.sales = [{ id: sale.saleId, ...sale }, ...state.sales.filter(item => item.id !== sale.saleId)].slice(0, 500);
    renderReceipt(sale, false);
    notice(`Sale ${sale.billNumber || sale.saleId} saved; stock was updated by the server.`, "success");
    renderAll();
  }

  async function checkSaleStatus() {
    if (!state.pendingSale || state.pendingSale.invalid || !navigator.onLine || state.busy) return;
    state.busy = true;
    renderCart();
    try {
      const response = await functions.httpsCallable("checkLocalSaleStatus")({
        saleId: state.pendingSale.saleId,
        locationId: state.access.locationId
      });
      if (response.data?.exists) completeSale(response.data.sale);
      else {
        state.retryAllowed = true;
        notice("No saved bill was found. Retry the exact same bill to avoid duplicate stock deductions.", "success");
      }
    } catch (error) {
      console.error("Could not check the saved bill.", error);
      notice("Could not verify bill status. Keep this bill open and retry when connected.", "error");
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  function addToCart(productId) {
    if (state.pendingSale || state.busy || !state.permissions.canSell) return;
    const product = state.products.find(item => item.id === productId);
    if (!product) return;
    const next = (state.cart.get(productId) || 0) + 1;
    if (state.permissions.canViewStock && next > stockBalance(productId)) {
      notice(`Only ${stockBalance(productId)} unit(s) are available at this location.`, "error");
      return;
    }
    state.cart.set(productId, next);
    byId("receipt").hidden = true;
    renderAll();
  }

  function changeCart(productId, action) {
    if (state.pendingSale || state.busy) return;
    const quantity = state.cart.get(productId) || 0;
    if (action === "remove" || (action === "decrease" && quantity <= 1)) {
      state.cart.delete(productId);
    } else if (action === "increase") {
      if (state.permissions.canViewStock && quantity >= stockBalance(productId)) {
        notice(`Only ${stockBalance(productId)} unit(s) are available at this location.`, "error");
        return;
      }
      state.cart.set(productId, quantity + 1);
    } else if (action === "decrease") {
      state.cart.set(productId, quantity - 1);
    }
    renderAll();
  }

  function renderStock() {
    const list = byId("stockList");
    list.replaceChildren();
    state.products.forEach(product => {
      const row = node("div", "list-row stock-row");
      const details = node("div", "stock-details");
      details.append(
        node("strong", "", product.name || "Product"),
        node("span", "muted", `${product.packSize || ""} · ${state.permissions.canViewStock ? `${stockBalance(product.id)} on hand` : "quantity restricted"}`)
      );
      const controls = node("div", "stock-actions");
      if (state.permissions.canManageStock) {
        const update = node("button", "secondary", "Adjust stock");
        update.type = "button";
        update.dataset.stockProduct = product.id;
        update.disabled = !navigator.onLine || !state.fresh.stock || state.busy;
        controls.append(update);
      }
      if (state.permissions.canManageProducts) {
        const remove = node("button", "stock-remove", "");
        remove.type = "button";
        remove.dataset.removeProduct = product.id;
        remove.title = "Remove product from this shop";
        remove.setAttribute("aria-label", `Remove ${product.name || "product"} from this shop`);
        remove.disabled = !navigator.onLine || !state.fresh.location || state.busy || Boolean(state.pendingSale);
        remove.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6m4-6v6M5 7l1 13h12l1-13M9 7V4h6v3"/></svg>';
        controls.append(remove);
      }
      row.append(details);
      if (controls.childElementCount) row.append(controls);
      else row.classList.add("stock-row-readonly");
      list.append(row);
    });
    if (!state.products.length) list.append(node("div", "empty", "No assigned products."));
  }

  async function removeProduct(productId) {
    if (!state.permissions.canManageProducts || state.busy || state.pendingSale) return;
    const product = state.products.find(item => item.id === productId);
    if (!product) return;
    if (state.cart.has(productId)) {
      notice("Remove this product from the current bill before archiving it.", "error");
      return;
    }
    if (state.permissions.canViewStock && stockBalance(productId) > 0) {
      notice("Set this product's stock to zero before removing it from the shop.", "error");
      return;
    }
    const confirmed = window.confirm(
      `Remove ${product.name || "this product"} from this shop? Its stock must be zero. It will no longer be sold, and existing sales and stock history will be kept.`
    );
    if (!confirmed) return;

    state.busy = true;
    renderStock();
    try {
      await db.collection("localLocations").doc(state.access.locationId)
        .collection("products").doc(productId).update({
          active: false,
          removedBy: state.user.uid,
          removedAt: firebase.firestore.FieldValue.serverTimestamp(),
          updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        });
      notice("Product removed from the active shop catalog. Its sales and history remain saved.", "success");
    } catch (error) {
      console.error("Could not remove the franchise product.", error);
      notice(error.code === "permission-denied"
        ? "Could not remove this product. Confirm its stock is zero and that you have product-management permission."
        : error.message || "Could not remove the product. Check your connection and try again.", "error");
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  function movementLabel(movement) {
    return ({
      sale: "Sale",
      count: "Physical count",
      received: "Stock received",
      damaged: "Damaged stock",
      returned: "Stock returned"
    })[movement.type] || "Stock movement";
  }

  function renderMovements() {
    const list = byId("movementList");
    list.replaceChildren();
    const term = byId("movementSearch").value.trim().toLocaleLowerCase();
    const typeFilter = byId("movementType").value;
    const movements = state.movements.filter(movement => {
      const product = state.products.find(item => item.id === movement.productId);
      const text = `${movementLabel(movement)} ${movement.productName || product?.name || ""} ${movement.staffEmail || ""}`.toLocaleLowerCase();
      return (!term || text.includes(term)) && (!typeFilter || movement.type === typeFilter);
    });
    movements.forEach(movement => {
      const row = node("div", "movement-row");
      const details = node("div", "movement-details");
      details.append(
        node("strong", "", `${movementLabel(movement)} · ${movement.productName || "Product"}`),
        node("span", "muted", dateText(movement.createdAt)),
        node("span", "muted", movement.staffEmail || "Staff")
      );
      const balance = node("div", "movement-balance");
      const deltaClass = movement.quantityDelta > 0
        ? "movement-positive"
        : movement.quantityDelta < 0
          ? "movement-negative"
          : "";
      balance.append(
        node("strong", deltaClass, `${movement.quantityDelta > 0 ? "+" : ""}${movement.quantityDelta}`),
        node("span", "", `${movement.newBalance} on hand`)
      );
      row.append(details, balance);
      list.append(row);
    });
    if (!movements.length) list.append(node("div", "empty", "No matching stock movements are available."));
  }

  function renderSales() {
    const list = byId("salesList");
    list.replaceChildren();
    const term = byId("salesSearch").value.trim().toLocaleLowerCase();
    const sales = state.sales.filter(sale => {
      const paymentMethods = Array.isArray(sale.paymentBreakdown)
        ? sale.paymentBreakdown.map(payment => payment.method).join(" ")
        : "";
      const text = `${sale.billNumber || sale.id} ${sale.paymentMethod || ""} ${paymentMethods} ${(sale.items || []).map(item => item.name).join(" ")}`.toLocaleLowerCase();
      return !term || text.includes(term);
    });
    sales.forEach(sale => {
      const row = node("div", "list-row sale-row");
      const details = node("div", "sale-details");
      const reference = sale.billNumber || sale.id;
      const referenceLabel = shortReference(reference);
      const title = node("strong", "", referenceLabel);
      title.title = reference;
      title.setAttribute("aria-label", reference);
      details.append(title, node("span", "sale-meta", `${dateText(sale.createdAt)} · ${(sale.items || []).length} line(s)`));
      const payments = node("div", "payment-history");
      const paymentRows = Array.isArray(sale.paymentBreakdown) && sale.paymentBreakdown.length
        ? sale.paymentBreakdown
        : [{ method: sale.paymentMethod || "other" }];
      paymentRows.forEach(payment => {
        const method = Object.prototype.hasOwnProperty.call(paymentMethodLabels, payment.method)
          ? payment.method
          : "other";
        const amount = Number.isSafeInteger(payment.amountPaise) ? ` · ${money(payment.amountPaise)}` : "";
        payments.append(node("span", `payment-badge payment-${method}`, `${paymentMethodLabels[method]}${amount}`));
      });
      details.append(payments);
      const actions = node("div", "sale-actions");
      actions.append(node("strong", "", money(sale.totalPaise)));
      const receipt = node("button", "secondary", "Receipt");
      receipt.type = "button";
      receipt.addEventListener("click", () => renderReceipt(sale, false));
      actions.append(receipt);
      row.append(details, actions);
      list.append(row);
    });
    if (!sales.length) list.append(node("div", "empty", "No matching completed sales."));
  }

  function openStockDialog(productId) {
    const product = state.products.find(item => item.id === productId);
    if (!product || !state.permissions.canManageStock) return;
    closeStockActionMenu(false);
    state.selectedStockProduct = productId;
    byId("stockDialogProduct").textContent = state.permissions.canViewStock
      ? `${product.name} · current stock ${stockBalance(productId)}`
      : `${product.name} · current stock quantity is restricted`;
    byId("stockAction").value = "count";
    syncStockActionPicker();
    byId("stockQuantity").value = state.permissions.canViewStock ? String(stockBalance(productId)) : "";
    updateStockActionHelp();
    byId("stockDialog").showModal();
  }

  function updateStockActionHelp() {
    const type = byId("stockAction").value;
    const action = stockActionDetails[type] || stockActionDetails.count;
    byId("stockQuantityLabel").childNodes[0].textContent = action.quantityLabel;
    byId("stockActionHelp").textContent = action.help;
    byId("stockQuantity").min = type === "count" ? "0" : "1";
  }

  function stockActionOptions() {
    return [...byId("stockActionOptions").querySelectorAll("[data-stock-action-option]")];
  }

  function setActiveStockAction(value) {
    const option = stockActionOptions().find(item => item.dataset.stockActionOption === value);
    if (!option) return;
    state.stockActionActiveValue = value;
    byId("stockActionTrigger").setAttribute("aria-activedescendant", option.id);
    stockActionOptions().forEach(item => {
      item.dataset.active = String(item === option);
    });
  }

  function syncStockActionPicker() {
    const select = byId("stockAction");
    const selected = select.options[select.selectedIndex];
    if (selected) byId("stockActionValue").textContent = selected.textContent;
    stockActionOptions().forEach(option => {
      option.setAttribute("aria-selected", String(option.dataset.stockActionOption === select.value));
    });
    setActiveStockAction(select.value);
  }

  function openStockActionMenu() {
    const picker = byId("stockActionPicker");
    const options = byId("stockActionOptions");
    picker.dataset.open = "true";
    options.hidden = false;
    options.style.maxHeight = "";
    const dialog = byId("stockDialog");
    const triggerRect = byId("stockActionTrigger").getBoundingClientRect();
    const dialogRect = dialog.getBoundingClientRect();
    const spaceAbove = triggerRect.top - dialogRect.top - 12;
    const spaceBelow = dialogRect.bottom - triggerRect.bottom - 12;
    const menuHeight = Math.min(options.scrollHeight, 240, window.innerHeight * 0.35);
    const placement = spaceBelow >= menuHeight + 8 || spaceBelow >= spaceAbove ? "below" : "above";
    const availableSpace = placement === "below" ? spaceBelow : spaceAbove;
    picker.dataset.placement = placement;
    options.style.maxHeight = `${Math.max(96, Math.min(menuHeight, availableSpace - 8))}px`;
    byId("stockActionTrigger").setAttribute("aria-expanded", "true");
    setActiveStockAction(byId("stockAction").value);
  }

  function closeStockActionMenu(restoreFocus) {
    const picker = byId("stockActionPicker");
    const options = byId("stockActionOptions");
    if (!picker || !options) return;
    delete picker.dataset.open;
    delete picker.dataset.placement;
    options.hidden = true;
    options.style.maxHeight = "";
    byId("stockActionTrigger").setAttribute("aria-expanded", "false");
    if (restoreFocus) byId("stockActionTrigger").focus();
  }

  function chooseStockAction(value) {
    const select = byId("stockAction");
    if (![...select.options].some(option => option.value === value)) return;
    select.value = value;
    syncStockActionPicker();
    closeStockActionMenu(true);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function moveStockActionActive(direction) {
    const options = stockActionOptions();
    const currentIndex = options.findIndex(option =>
      option.dataset.stockActionOption === state.stockActionActiveValue);
    const nextIndex = (currentIndex + direction + options.length) % options.length;
    setActiveStockAction(options[nextIndex].dataset.stockActionOption);
  }

  function handleStockActionKeydown(event) {
    const expanded = byId("stockActionTrigger").getAttribute("aria-expanded") === "true";
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!expanded) openStockActionMenu();
      else moveStockActionActive(event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      if (!expanded) openStockActionMenu();
      const options = stockActionOptions();
      setActiveStockAction(options[event.key === "Home" ? 0 : options.length - 1].dataset.stockActionOption);
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (expanded) chooseStockAction(state.stockActionActiveValue);
      else openStockActionMenu();
      return;
    }
    if (event.key === "Escape" && expanded) {
      event.preventDefault();
      event.stopPropagation();
      closeStockActionMenu(true);
    }
  }

  function changeStockAction() {
    const type = byId("stockAction").value;
    byId("stockQuantity").value = type === "count" && state.permissions.canViewStock
      ? String(stockBalance(state.selectedStockProduct))
      : "";
    updateStockActionHelp();
  }

  async function recordStock(event) {
    event.preventDefault();
    if (!navigator.onLine || !state.fresh.stock || state.busy || !state.selectedStockProduct) {
      notice("Reconnect and wait for current stock to sync before recording a movement.", "error");
      return;
    }
    const type = byId("stockAction").value;
    const quantity = Number(byId("stockQuantity").value);
    if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 100000 ||
        (type !== "count" && quantity < 1)) {
      notice("Enter a valid whole-number quantity for this stock action.", "error");
      return;
    }
    const reason = stockActionDetails[type]?.reason;
    if (!reason) {
      notice("Choose a valid stock action.", "error");
      return;
    }
    const productId = state.selectedStockProduct;
    const key = `naturaFranchiseMovement:${state.user.uid}:${state.access.locationId}:${productId}:${type}`;
    let operation;
    try {
      operation = JSON.parse(localStorage.getItem(key) || "null");
      if (!operation) {
        operation = { movementId: db.collection("localStockMovements").doc().id, quantity, reason };
        localStorage.setItem(key, JSON.stringify(operation));
      } else if (operation.quantity !== quantity || operation.reason !== reason) {
        notice("A previous stock update has an uncertain status. Retry that same movement before entering another.", "error");
        return;
      }
    } catch (error) {
      console.error("Could not preserve a stock movement retry record.", error);
      notice("This device could not preserve a safe retry ID. No stock change was submitted.", "error");
      return;
    }
    state.busy = true;
    renderStock();
    try {
      await functions.httpsCallable("recordLocalStockMovement")({
        movementId: operation.movementId,
        locationId: state.access.locationId,
        productId,
        type,
        quantity: operation.quantity,
        reason: operation.reason
      });
      localStorage.removeItem(key);
      byId("stockDialog").close();
      notice("Stock movement saved and added to permanent history.", "success");
    } catch (error) {
      console.error("Stock movement submission failed.", error);
      if (isDefiniteError(error)) {
        localStorage.removeItem(key);
        notice(error.message || "Stock movement was not saved.", "error");
      } else {
        notice("Stock movement status is unknown. Retry the same movement ID when online.", "error");
      }
    } finally {
      state.busy = false;
      renderAll();
    }
  }

  function parseReportRange() {
    const startText = byId("reportStart").value;
    const endText = byId("reportEnd").value;
    if (!startText || !endText || startText > endText) throw new Error("Choose a valid report date range.");
    const startDate = new Date(`${startText}T00:00:00+05:30`);
    const endDate = new Date(`${endText}T23:59:59.999+05:30`);
    if ((endDate - startDate) / 86400000 > 366) throw new Error("Report date ranges cannot exceed 366 days.");
    return { startDate, endDate, startText, endText };
  }

  async function runReport() {
    if (!state.permissions.canViewReports || !state.access || !navigator.onLine) {
      notice("Reconnect to generate a report for your assigned location.", "error");
      return;
    }
    try {
        const range = parseReportRange();
      byId("runReport").disabled = true;
      const locationId = state.access.locationId;
      const salesQuery = db.collection("localSales")
        .where("locationId", "==", locationId)
        .where("createdAt", ">=", firebase.firestore.Timestamp.fromDate(range.startDate))
        .where("createdAt", "<=", firebase.firestore.Timestamp.fromDate(range.endDate))
        .orderBy("createdAt")
        .limit(1000);
      const movementsQuery = db.collection("localStockMovements")
        .where("locationId", "==", locationId)
        .where("createdAt", ">=", firebase.firestore.Timestamp.fromDate(range.startDate))
        .where("createdAt", "<=", firebase.firestore.Timestamp.fromDate(range.endDate))
        .orderBy("createdAt")
        .limit(1000);
      const [salesSnapshot, movementSnapshot] = await Promise.all([
        salesQuery.get({ source: "server" }),
        movementsQuery.get({ source: "server" })
      ]);
      const sales = salesSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      const movements = movementSnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      renderReport(sales, movements, range, sales.length === 1000 || movements.length === 1000);
    } catch (error) {
      console.error("Location report generation failed.", error);
      notice(error.message || "Could not generate the report.", "error");
    } finally {
      byId("runReport").disabled = false;
    }
  }

  function renderReport(sales, movements, range, capped) {
    const output = byId("reportOutput");
    output.replaceChildren();
    const total = sales.reduce((sum, sale) => sum + (Number(sale.totalPaise) || 0), 0);
    const methods = new Map();
    const products = new Map();
    sales.forEach(sale => {
      (sale.paymentBreakdown || [{ method: sale.paymentMethod || "other", amountPaise: sale.totalPaise || 0 }])
        .forEach(payment => methods.set(payment.method, (methods.get(payment.method) || 0) + payment.amountPaise));
      (sale.items || []).forEach(item => {
        const current = products.get(item.productId) || { name: item.name || item.productId, quantity: 0, totalPaise: 0 };
        current.quantity += Number(item.quantity) || 0;
        current.totalPaise += Number(item.lineTotalPaise) || 0;
        products.set(item.productId, current);
      });
    });
    const grid = node("div", "summary-grid");
    [
      ["Transactions", String(sales.length)],
      ["Sales", money(total)],
      ["Cash", money(methods.get("cash") || 0)],
      ["UPI", money(methods.get("upi") || 0)],
      ["Card", money(methods.get("card") || 0)],
      ["Other", money(methods.get("other") || 0)],
      ["Stock movements", String(movements.length)]
    ].forEach(([label, value]) => {
      const metric = node("div", "metric");
      metric.append(node("span", "", label), node("strong", "", value));
      grid.append(metric);
    });
    output.append(node("p", "muted", `${range.startText} through ${range.endText} · ${state.location?.name || "Assigned location"}`), grid);
    const productHeading = node("h3", "", "Product-wise sales");
    output.append(productHeading);
    const productList = node("div", "list");
    [...products.values()].sort((a, b) => b.totalPaise - a.totalPaise).forEach(product => {
      const row = node("div", "list-row");
      row.append(node("span", "", `${product.name} · ${product.quantity} sold`), node("strong", "", money(product.totalPaise)));
      productList.append(row);
    });
    if (!products.size) productList.append(node("div", "empty", "No product sales in this period."));
    output.append(productList);
    if (capped) output.append(node("p", "notice", "Report is capped at 1,000 sales or movements. Narrow the date range for complete totals."));
  }

  function csvCell(value) {
    let text = String(value ?? "");
    if (/^[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }

  async function exportReport() {
    try {
      if (!state.permissions.canViewReports || !navigator.onLine) {
        notice("Reconnect and verify report access before exporting.", "error");
        return;
      }
      const range = parseReportRange();
      const snapshot = await db.collection("localSales")
        .where("locationId", "==", state.access.locationId)
        .where("createdAt", ">=", firebase.firestore.Timestamp.fromDate(range.startDate))
        .where("createdAt", "<=", firebase.firestore.Timestamp.fromDate(range.endDate))
        .orderBy("createdAt")
        .limit(1000)
        .get({ source: "server" });
      if (snapshot.size === 1000) {
        notice("CSV export is capped at 1,000 sales. Narrow the date range before exporting.", "error");
        return;
      }
      const rows = [["Bill number", "Date", "Products", "Subtotal (paise)", "Tax (paise)", "Total (paise)", "Payment", "Cashier"]];
      snapshot.docs.forEach(doc => {
        const sale = doc.data();
        rows.push([
          sale.billNumber || doc.id,
          dateText(sale.createdAt),
          (sale.items || []).map(item => `${item.name} x${item.quantity}`).join("; "),
          sale.subtotalPaise ?? sale.totalPaise,
          sale.taxPaise || 0,
          sale.totalPaise,
          (sale.paymentBreakdown || []).map(item => `${item.method}:${item.amountPaise}`).join(" + ") || sale.paymentMethod,
          sale.staffEmail || ""
        ]);
      });
      const blob = new Blob([rows.map(row => row.map(csvCell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = node("a");
      link.href = url;
      link.download = `natura-sales-${range.startText}-${range.endText}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error("Could not export the location report.", error);
      notice(error.message || "Could not export the report.", "error");
    }
  }

  function printReport() {
    document.body.classList.add("report-print");
    window.addEventListener("afterprint", () => document.body.classList.remove("report-print"), { once: true });
    window.print();
  }

  function renderAll() {
    renderProducts();
    renderCart();
    renderStock();
    renderMovements();
    renderSales();
    updateConnection();
  }

  function bind() {
    byId("adminLocationSelect").addEventListener("change", event => {
      const location = state.adminLocations.find(item => item.id === event.target.value);
      if (location) {
        void activateAdminLocation(location).catch(error => {
          console.error("Could not switch the admin POS location.", error);
          notice(error.message || "Could not switch locations.", "error");
        });
      }
    });
    byId("loginForm").addEventListener("submit", async event => {
      event.preventDefault();
      byId("loginButton").disabled = true;
      try {
        state.requestedLocationId = byId("loginLocation").value;
        await auth.signInWithEmailAndPassword(byId("loginEmail").value.trim(), byId("loginPassword").value);
      } catch (error) {
        state.requestedLocationId = "";
        console.error("Franchise sign-in failed.", error);
        notice("Email or password is not correct, or this account is unavailable.", "error");
      } finally {
        byId("loginButton").disabled = false;
      }
    });
    byId("resetPassword").addEventListener("click", async () => {
      const email = byId("loginEmail").value.trim();
      if (!email) {
        notice("Enter your email address first.", "error");
        return;
      }
      try {
        const actionUrl = new URL("/franchise-pos.html", window.location.origin);
        if (["localhost", "127.0.0.1"].includes(window.location.hostname) &&
            new URLSearchParams(window.location.search).get("emulator") === "1") {
          actionUrl.searchParams.set("emulator", "1");
        }
        await auth.sendPasswordResetEmail(email, { url: actionUrl.toString() });
        notice("If an account exists for that email, a password reset email has been sent.", "success");
      } catch (error) {
        console.error("Password reset failed.", error);
        notice("Could not send the password reset email. Check Firebase Auth email settings.", "error");
      }
    });
    byId("signOut").addEventListener("click", async () => {
      stopListeners();
      clearLocationData();
      try {
        await auth.signOut();
      } catch (error) {
        console.error("Franchise sign-out failed.", error);
        notice("Could not sign out. Retry while online.", "error");
      }
    });
    document.querySelectorAll(".tabs [data-view]").forEach(button =>
      button.addEventListener("click", () => setView(button.dataset.view)));
    document.querySelectorAll("[data-history-view]").forEach(button =>
      button.addEventListener("click", () => setHistoryView(button.dataset.historyView)));
    byId("addProduct").addEventListener("click", openProductDialog);
    byId("closeProductDialog").addEventListener("click", closeProductDialog);
    byId("cancelProduct").addEventListener("click", closeProductDialog);
    byId("productDialog").addEventListener("cancel", event => {
      if (state.busy) event.preventDefault();
    });
    byId("productDialog").addEventListener("close", resetProductForm);
    byId("productForm").addEventListener("submit", saveNewProduct);
    byId("chooseProductPhoto").addEventListener("click", () => byId("productPhotoUpload").click());
    byId("captureProductPhoto").addEventListener("click", () => byId("productPhotoCamera").click());
    byId("productPhotoUpload").addEventListener("change", selectProductPhoto);
    byId("productPhotoCamera").addEventListener("change", selectProductPhoto);
    byId("closePreview").addEventListener("click", () => {
      const dialog = byId("previewDialog");
      if (dialog.open) dialog.close();
    });
    byId("productGrid").addEventListener("click", event => {
      const button = event.target.closest("[data-product-id]");
      if (button) addToCart(button.dataset.productId);
    });
    byId("productSearch").addEventListener("input", renderProducts);
    byId("cart").addEventListener("click", event => {
      const button = event.target.closest("[data-cart-action]");
      if (button) changeCart(button.dataset.productId, button.dataset.cartAction);
    });
    byId("paymentOptions").addEventListener("click", event => {
      const button = event.target.closest("[data-payment-method]");
      if (!button || state.pendingSale || state.busy) return;
      byId("paymentMethod").value = button.dataset.paymentMethod;
      updateSplitFields();
      clearSplitPaymentError();
      byId("receipt").hidden = true;
    });
    document.querySelectorAll("[data-payment-amount]").forEach(input =>
      input.addEventListener("input", () => {
        clearSplitPaymentError();
        byId("receipt").hidden = true;
      }));
    byId("clearBill").addEventListener("click", clearBill);
    byId("previewBill").addEventListener("click", showPreview);
    byId("completeSale").addEventListener("click", finishSale);
    byId("checkSaleStatus").addEventListener("click", checkSaleStatus);
    byId("stockList").addEventListener("click", event => {
      const remove = event.target.closest("[data-remove-product]");
      if (remove) {
        void removeProduct(remove.dataset.removeProduct);
        return;
      }
      const button = event.target.closest("[data-stock-product]");
      if (button) openStockDialog(button.dataset.stockProduct);
    });
    byId("stockForm").addEventListener("submit", recordStock);
    byId("stockAction").addEventListener("change", changeStockAction);
    byId("stockActionTrigger").addEventListener("click", () => {
      if (byId("stockActionTrigger").getAttribute("aria-expanded") === "true") {
        closeStockActionMenu(false);
      } else {
        openStockActionMenu();
      }
    });
    byId("stockActionTrigger").addEventListener("keydown", handleStockActionKeydown);
    window.addEventListener("resize", () => {
      if (byId("stockActionTrigger").getAttribute("aria-expanded") === "true") {
        openStockActionMenu();
      }
    });
    byId("stockActionOptions").addEventListener("click", event => {
      const option = event.target.closest("[data-stock-action-option]");
      if (option) chooseStockAction(option.dataset.stockActionOption);
    });
    document.addEventListener("click", event => {
      if (!byId("stockActionPicker").contains(event.target)) closeStockActionMenu(false);
    });
    byId("stockDialog").addEventListener("close", () => closeStockActionMenu(false));
    byId("cancelStock").addEventListener("click", () => byId("stockDialog").close());
    byId("movementSearch").addEventListener("input", renderMovements);
    byId("movementType").addEventListener("change", renderMovements);
    byId("salesSearch").addEventListener("input", renderSales);
    byId("runReport").addEventListener("click", runReport);
    byId("exportReport").addEventListener("click", exportReport);
    byId("printReport").addEventListener("click", printReport);
    window.addEventListener("online", updateConnection);
    window.addEventListener("offline", () => {
      updateConnection();
      notice("Offline. Billing and stock updates are paused until the server reconnects.", "error");
    });
    window.addEventListener("beforeunload", event => {
      if (state.pendingSale && !state.pendingSale.invalid) {
        event.preventDefault();
        event.returnValue = "";
      }
    });
  }

  function initializePwa() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/service-worker.js").catch(error => {
        console.error("Could not register the POS app shell.", error);
      });
    }
  }

  const today = dateKey(new Date());
  byId("reportStart").value = today;
  byId("reportEnd").value = today;
  bind();
  void loadFranchiseStoreOptions();
  initializePwa();
  auth.onAuthStateChanged(handleAuthState);
})();
