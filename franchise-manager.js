(function () {
    const auth = firebase.auth();
    const db = firebase.firestore();
    const storage = firebase.storage();
    const functions = firebase.app().functions("asia-south1");
    const currency = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
    const state = {
        user: null,
        access: null,
        products: [],
        shopProducts: [],
        stock: new Map(),
        sales: [],
        movements: [],
        dailyStock: [],
        cart: new Map(),
        pendingSale: null,
        stockEdit: null,
        removalProduct: null,
        retryAllowed: false,
        busy: false,
        productSaving: false,
        productDialogOpening: false,
        demoMode: false,
        productPhotoObjectUrl: null,
        adminLocationActivation: null,
        unsubscribe: []
    };
    let noticeTimer = null;
    let demoProductNumber = 1;
    const demoProducts = [
        {
            id: "demo-honey-500",
            name: "Natura AGMARK Honey",
            packSize: "500 g",
            pricePaise: 28000,
            photoUrl: "https://ik.imagekit.io/hexaanatura/Natura%20Agmark%20Honey%20500g?updatedAt=1766222498725&tr=w-660,q-75,f-auto",
            active: true
        },
        {
            id: "demo-honey-1kg",
            name: "Natura AGMARK Honey",
            packSize: "1 kg",
            pricePaise: 52000,
            photoUrl: "https://ik.imagekit.io/hexaanatura/Natura%20Agmark%20Honey%201kg?updatedAt=1766222517443&tr=w-660,q-75,f-auto",
            active: true
        },
        { id: "demo-gift-pack", name: "Honey Gift Pack", packSize: "250 g", pricePaise: 19500, active: true }
    ];
    let demoSaleNumber = 104;

    function byId(id) {
        return document.getElementById(id);
    }

    function node(tag, className, text) {
        const result = document.createElement(tag);
        if (className) result.className = className;
        if (text !== undefined) result.textContent = text;
        return result;
    }

    function icon(pathData) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("fill", "none");
        svg.setAttribute("stroke", "currentColor");
        svg.setAttribute("stroke-width", "1.8");
        svg.setAttribute("stroke-linecap", "round");
        svg.setAttribute("stroke-linejoin", "round");
        svg.setAttribute("aria-hidden", "true");
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("d", pathData);
        svg.append(path);
        return svg;
    }

    function money(paise) {
        return currency.format((Number(paise) || 0) / 100);
    }

    function dateText(value) {
        const date = value && typeof value.toDate === "function"
            ? value.toDate()
            : value instanceof Date
                ? value
                : value
                    ? new Date(value)
                    : null;
        return date && !Number.isNaN(date.getTime())
            ? date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })
            : "Just now";
    }

    function showNotice(message, kind) {
        const notice = byId("notice");
        window.clearTimeout(noticeTimer);
        notice.textContent = message || "";
        if (message) notice.dataset.kind = kind || "info";
        else notice.removeAttribute("data-kind");
        if (message && kind === "success") {
            noticeTimer = window.setTimeout(() => {
                if (notice.textContent === message) showNotice("");
            }, 3500);
        }
    }

    function hideReceipt() {
        const receipt = byId("receipt");
        receipt.hidden = true;
        receipt.replaceChildren();
    }

    function showSection(section) {
        ["authSection", "pendingSection", "businessSection"]
            .forEach(id => { byId(id).hidden = id !== section; });
    }

    function stopListeners() {
        state.unsubscribe.forEach(unsubscribe => unsubscribe());
        state.unsubscribe = [];
    }

    function watchAccessStatus() {
        const uid = state.user.uid;
        state.unsubscribe.push(
            db.collection("franchiseManagers").doc(uid).onSnapshot(snapshot => {
                const isActive = snapshot.exists && snapshot.data().status === "active";
                if (state.access?.role === "franchiseManager" && state.access.status === "active") {
                    if (!isActive) {
                        stopListeners();
                        state.access = null;
                        byId("accessHeading").textContent = snapshot.exists ? "Access disabled" : "Access removed";
                        byId("accessMessage").textContent = snapshot.exists
                            ? "Your franchise access was disabled. Contact the Natura administrator."
                            : "Your manager profile was removed. Contact the Natura administrator.";
                        showSection("pendingSection");
                    }
                    return;
                }
                if (isActive) {
                    handleAuthState(state.user);
                }
            }, error => {
                console.error("Could not refresh franchise manager access.", error);
                showNotice("Could not refresh your manager access.", "error");
            })
        );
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

    function pendingSaleKey() {
        return `naturaFranchisePendingSale:${state.user.uid}`;
    }

    function pendingMovementKey(productId, type) {
        return `naturaFranchiseMovement:${state.user.uid}:${state.access.locationId}:${productId}:${type}`;
    }

    function persistPendingSale() {
        if (state.pendingSale) localStorage.setItem(pendingSaleKey(), JSON.stringify(state.pendingSale));
        else if (state.user) localStorage.removeItem(pendingSaleKey());
    }

    function restorePendingSale() {
        const raw = localStorage.getItem(pendingSaleKey());
        if (!raw) return;
        try {
            const pending = JSON.parse(raw);
            if (typeof pending.saleId !== "string" ||
                pending.payload?.locationId !== state.access.locationId ||
                !Array.isArray(pending.payload.items)) {
                localStorage.removeItem(pendingSaleKey());
                return;
            }
            state.pendingSale = pending;
            state.cart = new Map(pending.payload.items.map(item => [item.productId, item.quantity]));
            byId("paymentMethod").value = pending.payload.paymentMethod || "cash";
            byId("customerName").value = pending.payload.customerName || "";
            byId("saleNotes").value = pending.payload.notes || "";
        } catch (error) {
            console.error("Could not restore the pending franchise bill.", error);
            localStorage.removeItem(pendingSaleKey());
        }
    }

    function startDemoPreview() {
        stopListeners();
        state.demoMode = true;
        state.user = null;
        state.access = { locationId: "demo-shop", locationName: "Sample franchise" };
        state.shopProducts = demoProducts.map(product => ({ ...product, source: "shop" }));
        state.products = [...state.shopProducts];
        state.stock = new Map([
            ["demo-honey-500", { balance: 12 }],
            ["demo-honey-1kg", { balance: 7 }],
            ["demo-gift-pack", { balance: 5 }]
        ]);
        state.sales = [
            {
                id: "DEMO-103",
                billNumber: "DEMO-103",
                createdAt: new Date(Date.now() - 60 * 60 * 1000),
                paymentMethod: "upi",
                totalPaise: 56000,
                items: [
                    {
                        productId: "demo-honey-500",
                        name: "Natura AGMARK Honey",
                        quantity: 2,
                        unitPricePaise: 28000,
                        lineTotalPaise: 56000
                    }
                ]
            },
            {
                id: "DEMO-102",
                billNumber: "DEMO-102",
                createdAt: new Date(Date.now() - 4 * 60 * 60 * 1000),
                paymentMethod: "cash",
                totalPaise: 71500,
                items: [
                    {
                        productId: "demo-honey-1kg",
                        name: "Natura AGMARK Honey",
                        quantity: 1,
                        unitPricePaise: 52000,
                        lineTotalPaise: 52000
                    },
                    {
                        productId: "demo-gift-pack",
                        name: "Honey Gift Pack",
                        quantity: 1,
                        unitPricePaise: 19500,
                        lineTotalPaise: 19500
                    }
                ]
            }
        ];
        state.movements = [
            {
                type: "received",
                productId: "demo-honey-500",
                productName: "Natura AGMARK Honey · 500 g",
                createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
                quantityDelta: 6,
                newBalance: 12
            },
            {
                type: "sale",
                productId: "demo-gift-pack",
                productName: "Honey Gift Pack",
                createdAt: new Date(Date.now() - 4 * 60 * 60 * 1000),
                quantityDelta: -1,
                newBalance: 5,
                billNumber: "DEMO-102"
            }
        ];
        state.dailyStock = [];
        state.removalProduct = null;
        state.cart = new Map();
        state.pendingSale = null;
        state.stockEdit = null;
        state.removalProduct = null;
        state.retryAllowed = false;
        state.busy = false;
        state.productSaving = false;
        byId("accountLabel").textContent = "Sample franchise · Demo preview";
        byId("signOutButton").hidden = true;
        byId("exitDemoButton").hidden = false;
        byId("demoBanner").hidden = false;
        byId("productSearch").value = "";
        byId("customerName").value = "";
        byId("saleNotes").value = "";
        byId("paymentMethod").value = "cash";
        hideReceipt();
        document.querySelectorAll(".tabs [data-view]").forEach(button =>
            button.setAttribute("aria-selected", String(button.dataset.view === "billing")));
        document.querySelectorAll(".panel[data-panel]").forEach(panel =>
            panel.classList.toggle("is-active", panel.dataset.panel === "billing"));
        showSection("businessSection");
        renderAll();
    }

    function exitDemoPreview() {
        if (byId("stockDialog").open) byId("stockDialog").close();
        if (byId("productDialog").open) byId("productDialog").close();
        if (byId("removeProductDialog").open) byId("removeProductDialog").close();
        state.demoMode = false;
        byId("demoBanner").hidden = true;
        byId("exitDemoButton").hidden = true;
        handleAuthState(auth.currentUser);
    }

    async function handleAuthState(user) {
        if (state.demoMode && !user) return;
        stopListeners();
        state.demoMode = false;
        byId("demoBanner").hidden = true;
        byId("exitDemoButton").hidden = true;
        byId("adminLocationBar").hidden = true;
        state.user = user;
        state.access = null;
        state.products = [];
        state.shopProducts = [];
        state.stock = new Map();
        state.sales = [];
        state.movements = [];
        state.dailyStock = [];
        state.cart = new Map();
        state.pendingSale = null;
        state.stockEdit = null;
        state.removalProduct = null;
        state.retryAllowed = false;
        state.busy = false;
        state.productSaving = false;
        hideReceipt();
        byId("notice").removeAttribute("data-kind");
        byId("signOutButton").hidden = !user;

        if (!user) {
            byId("accountLabel").textContent = "Sign in to your assigned franchise.";
            showSection("authSection");
            return;
        }

        byId("accountLabel").textContent = user.email || "Signed in";
        byId("authSection").hidden = true;
        try {
            const result = await functions.httpsCallable("getFranchiseManagerAccess")();
            const access = result.data || {};
            if (access.role === "admin") {
                state.access = { ...access, locationId: "", locationName: "", locations: [] };
                byId("accountLabel").textContent = "Owner · all locations";
                byId("adminLocationBar").hidden = false;
                showSection("businessSection");
                startBusinessListeners();
                renderAll();
                return;
            }
            if (access.status === "active" && access.locationId) {
                state.access = access;
                byId("adminLocationBar").hidden = true;
                await functions.httpsCallable("initializeFranchiseCatalog")({
                    locationId: access.locationId
                });
                byId("accountLabel").textContent = `${access.locationName || "Assigned franchise"} · Franchise manager`;
                showSection("businessSection");
                restorePendingSale();
                startBusinessListeners();
                watchAccessStatus();
                renderAll();
                return;
            }
            if (access.status === "disabled") {
                byId("accessHeading").textContent = "Access disabled";
                byId("accessMessage").textContent = "Your franchise access is currently disabled. Contact the Natura administrator.";
                showSection("pendingSection");
                watchAccessStatus();
                return;
            }
            byId("accessHeading").textContent = "Access not approved";
            byId("accessMessage").textContent = "The owner has not approved and assigned this account in the dashboard. Contact the Natura owner.";
            showSection("pendingSection");
            watchAccessStatus();
        } catch (error) {
            console.error("Franchise access verification failed.", error);
            showSection("pendingSection");
            byId("accessHeading").textContent = "Could not verify access";
            byId("accessMessage").textContent = "We could not verify your manager access. Check your connection and reload this page.";
            showNotice(error.message || "Franchise access could not be verified.", "error");
        }
    }

    async function activateAdminLocation(location) {
        if (state.adminLocationActivation) {
            await state.adminLocationActivation;
            if (state.access?.locationId === location.id) return true;
        }

        const activation = (async () => {
            if (state.pendingSale || state.cart.size) {
                byId("adminLocationSelect").value = state.access.locationId || "";
                showNotice("Finish or clear the current bill before switching locations.", "error");
                return false;
            }
            const uid = state.user.uid;
            state.access = {
                ...state.access,
                locationId: location.id,
                locationName: location.name || "Unnamed location"
            };
            localStorage.setItem("naturaFranchiseAdminLocation", location.id);
            state.products = [];
            state.shopProducts = [];
            state.stock = new Map();
            state.sales = [];
            state.movements = [];
            state.dailyStock = [];
            state.cart = new Map();
            hideReceipt();
            stopListeners();
            renderAll();

            try {
                await functions.httpsCallable("initializeFranchiseCatalog")({
                    locationId: location.id
                });
                if (state.user?.uid !== uid || state.access?.role !== "admin" ||
                    state.access.locationId !== location.id) return false;
                restorePendingSale();
                startBusinessListeners();
                renderAll();
                return true;
            } catch (error) {
                console.error("Could not initialize the selected location catalog.", error);
                showNotice(error.message || "Could not load the selected location.", "error");
                if (state.user?.uid === uid && state.access?.role === "admin") {
                    startBusinessListeners();
                    return true;
                }
                return false;
            }
        })();
        state.adminLocationActivation = activation;
        try {
            return await activation;
        } finally {
            if (state.adminLocationActivation === activation) {
                state.adminLocationActivation = null;
            }
        }
    }

    async function ensureMainOfficeLocation() {
        const snapshot = await db.collection("localLocations").get();
        const matches = snapshot.docs
            .map(doc => ({
                id: doc.id,
                ref: doc.ref,
                name: doc.data().name,
                active: doc.data().active
            }))
            .filter(location =>
                String(location.name || "").trim().toLowerCase() === "main office"
            );
        const existing = matches.find(location => location.active !== false) || matches[0];
        if (existing) {
            await existing.ref.set({
                locationType: "mainOffice",
                active: true,
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
            return { id: existing.id, name: existing.name };
        }

        const locationRef = db.collection("localLocations").doc("main-office");
        const reservedLocation = await locationRef.get();
        if (reservedLocation.exists &&
            String(reservedLocation.data().name || "").trim().toLowerCase() !== "main office") {
            throw new Error("The reserved Main Office location ID is already in use.");
        }
        await locationRef.set({
            name: "Main Office",
            locationType: "mainOffice",
            active: true,
            createdBy: state.user.uid,
            createdAt: firebase.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
        return { id: locationRef.id, name: "Main Office" };
    }

    async function createMainOfficeLocation() {
        if (state.access?.role !== "admin" || !state.user) return null;
        const button = byId("createMainOfficeButton");
        button.disabled = true;
        button.textContent = "Setting up…";
        try {
            const location = await ensureMainOfficeLocation();
            showNotice("Main Office is ready. You can now add products and manage its stock.", "success");
            return location;
        } catch (error) {
            console.error("Could not set up the Main Office location.", error);
            showNotice(error.message || "Could not set up Main Office. Please try again.", "error");
            return null;
        } finally {
            button.disabled = false;
            button.textContent = "Set up Main Office";
        }
    }

    function startBusinessListeners() {
        const locationId = state.access.locationId;
        if (state.access.role === "admin") {
            state.unsubscribe.push(
                db.collection("localLocations").onSnapshot(snapshot => {
                    const locations = snapshot.docs
                        .map(doc => ({ id: doc.id, ...doc.data() }))
                        .filter(location => location.active !== false)
                        .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
                    state.access.locations = locations;
                    const select = byId("adminLocationSelect");
                    select.replaceChildren();
                    const hasMainOffice = locations.some(location =>
                        location.locationType === "mainOffice" ||
                        String(location.name || "").trim().toLowerCase() === "main office");
                    byId("createMainOfficeButton").hidden = hasMainOffice;

                    if (!locations.length) {
                        select.add(new Option("No active locations", ""));
                        select.disabled = true;
                        byId("adminLocationEmpty").hidden = false;
                        state.access.locationId = "";
                        state.access.locationName = "";
                        state.products = [];
                        state.shopProducts = [];
                        state.stock = new Map();
                        state.sales = [];
                        state.movements = [];
                        state.dailyStock = [];
                        if (!state.pendingSale) state.cart = new Map();
                        byId("accountLabel").textContent = "Owner · all locations";
                        renderAll();
                        return;
                    }

                    select.disabled = false;
                    byId("adminLocationEmpty").hidden = true;
                    locations.forEach(location => {
                        select.add(new Option(location.name || "Unnamed location", location.id));
                    });
                    const savedLocationId = localStorage.getItem("naturaFranchiseAdminLocation");
                    const selected = locations.find(location => location.id === state.access.locationId) ||
                        locations.find(location => location.id === savedLocationId) ||
                        locations.find(location => location.locationType === "mainOffice" ||
                            String(location.name || "").trim().toLowerCase() === "main office") ||
                        locations[0];
                    select.value = selected.id;
                    if (selected.id !== state.access.locationId) {
                        void activateAdminLocation(selected);
                    }
                }, error => showNotice("Could not load active locations: " + error.message, "error"))
            );
        }
        if (!locationId) return;
        if (state.access.role !== "admin") {
            state.unsubscribe.push(
                db.collection("franchiseManagers").doc(state.user.uid).onSnapshot(snapshot => {
                    if (!snapshot.exists || snapshot.data().status !== "active") {
                        stopListeners();
                        state.access = null;
                        byId("accessHeading").textContent = "Access disabled";
                        byId("accessMessage").textContent = "Your franchise access is no longer active. Contact the Natura administrator.";
                        showSection("pendingSection");
                        return;
                    }
                    if (snapshot.data().locationId !== state.access.locationId) {
                        handleAuthState(state.user);
                    }
                }, error => {
                    console.error("Could not verify the current franchise assignment.", error);
                    stopListeners();
                    state.access = null;
                    byId("accessHeading").textContent = "Could not verify access";
                    byId("accessMessage").textContent = "Your franchise assignment could not be verified. Reload and sign in again.";
                    showSection("pendingSection");
                })
            );
        }
        state.unsubscribe.push(
            db.collection("localLocations").doc(locationId).onSnapshot(snapshot => {
                if (!snapshot.exists || snapshot.data().active === false) {
                    showNotice("Your assigned franchise location is unavailable. Contact the administrator.", "error");
                    return;
                }
                const roleLabel = state.access.role === "admin" ? "Owner" : "Franchise manager";
                byId("accountLabel").textContent = `${snapshot.data().name || state.access.locationName || "Assigned franchise"} · ${roleLabel}`;
            }, error => showNotice("Could not load your assigned franchise: " + error.message, "error")),
            db.collection("localLocations").doc(locationId).collection("products")
                .where("active", "==", true)
                .onSnapshot(snapshot => {
                    state.shopProducts = snapshot.docs
                        .map(doc => ({ id: doc.id, ...doc.data() }));
                    syncProducts();
                }, error => showNotice("Could not load this shop's products: " + error.message, "error")),
            db.collection("localLocations").doc(locationId).collection("stock").onSnapshot(snapshot => {
                state.stock = new Map(snapshot.docs.map(doc => [doc.id, doc.data()]));
                renderAll();
            }, error => showNotice("Could not load this franchise's stock: " + error.message, "error")),
            db.collection("localLocations").doc(locationId).collection("dailyStock")
                .orderBy("date", "desc")
                .limit(30)
                .onSnapshot(snapshot => {
                    state.dailyStock = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
                    renderDailyStock();
                }, error => showNotice("Could not load daily stock records: " + error.message, "error")),
            db.collection("localSales")
                .where("locationId", "==", locationId)
                .orderBy("createdAt", "desc")
                .limit(100)
                .onSnapshot(snapshot => {
                    state.sales = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
                    renderHistory();
                    renderMovements();
                }, error => showNotice("Could not load this franchise's sales history: " + error.message, "error")),
            db.collection("localStockMovements")
                .where("locationId", "==", locationId)
                .orderBy("createdAt", "desc")
                .limit(100)
                .onSnapshot(snapshot => {
                    state.movements = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
                    renderMovements();
                }, error => showNotice("Could not load this franchise's stock movements: " + error.message, "error"))
        );
    }

    function syncProducts() {
        state.products = [...state.shopProducts]
            .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
        renderAll();
    }

    function stockBalance(productId) {
        const balance = state.stock.get(productId)?.balance;
        return Number.isSafeInteger(balance) && balance >= 0 ? balance : 0;
    }

    function normalizePaymentMethod(value) {
        const method = String(value || "").toLowerCase();
        return ["cash", "upi", "card", "other"].includes(method) ? method : "other";
    }

    function renderPaymentOptions() {
        const selectedMethod = byId("paymentMethod").value;
        const disabled = Boolean(state.pendingSale) || state.busy;
        document.querySelectorAll("#paymentOptions [data-method]").forEach(button => {
            button.setAttribute("aria-pressed", String(button.dataset.method === selectedMethod));
            button.disabled = disabled;
        });
    }

    function renderProductImage(product, className) {
        const fallback = () => {
            const placeholder = node("div", `${className} photo-placeholder`, "🍯");
            placeholder.setAttribute("aria-hidden", "true");
            return placeholder;
        };
        const imageUrl = typeof product?.photoUrl === "string" ? product.photoUrl : "";
        let safeImageUrl = "";
        try {
            const parsed = new URL(imageUrl, window.location.origin);
            if (parsed.protocol === "https:" || parsed.origin === window.location.origin) safeImageUrl = parsed.href;
        } catch (_error) {
            safeImageUrl = "";
        }
        if (!safeImageUrl) return fallback();

        const image = node("img", className);
        image.src = safeImageUrl;
        image.alt = "";
        image.loading = "lazy";
        image.addEventListener("error", () => image.replaceWith(fallback()), { once: true });
        return image;
    }

    function renderProducts() {
        const grid = byId("productGrid");
        grid.replaceChildren();
        byId("addProductButton").disabled = state.busy || state.productSaving ||
            (!state.demoMode && !state.access?.locationId && state.access?.role !== "admin");
        if (!state.products.length) {
            grid.append(node("div", "empty", state.access?.locationId
                ? "This shop has no products yet. Add one to start selling."
                : "Select an active location to view its products."));
            return;
        }
        const searchTerm = byId("productSearch").value.trim().toLocaleLowerCase();
        const products = state.products.filter(product =>
            `${product.name || ""} ${product.packSize || ""}`.toLocaleLowerCase().includes(searchTerm));
        if (!products.length) {
            grid.append(node("div", "empty", "No products match that search."));
            return;
        }
        products.forEach(product => {
            const button = node("button", "product");
            button.type = "button";
            button.dataset.addProduct = product.id;
            const balance = stockBalance(product.id);
            const availability = balance === 0
                ? { level: "empty", text: "Out of stock", cta: "Out of stock" }
                : balance <= 3
                    ? { level: "low", text: `Low stock · ${balance} left`, cta: "+ Add to bill" }
                    : { level: "normal", text: `${balance} available`, cta: "+ Add to bill" };
            const photoFrame = node("div", "product-photo-frame");
            const stockStatus = node("span", "stock-status", availability.text);
            stockStatus.dataset.level = availability.level;
            photoFrame.append(renderProductImage(product, "product-photo"));
            button.append(photoFrame);
            button.append(
                node("strong", "", product.name || "Product"),
                node("span", "muted", product.packSize || "Pack size not set"),
                node("span", "price", money(product.pricePaise)),
                stockStatus,
                node("span", "product-cta", availability.cta)
            );
            button.disabled = state.busy || Boolean(state.pendingSale) ||
                !state.access?.locationId || balance === 0;
            const card = node("div", "product-card");
            const menu = node("button", "product-menu");
            menu.type = "button";
            menu.setAttribute("aria-label", `Remove ${product.name || "product"} from this shop`);
            menu.title = "Product options";
            menu.prepend(icon("M12 5h.01M12 12h.01M12 19h.01"));
            menu.dataset.removeProduct = product.id;
            menu.disabled = state.busy || Boolean(state.pendingSale) || state.productSaving;
            card.append(button, menu);
            grid.append(card);
        });
    }

    async function openProductDialog() {
        if (state.busy || state.productSaving || state.productDialogOpening || !state.access) return;
        state.productDialogOpening = true;
        try {
            if (!state.access.locationId) {
                if (state.access.role !== "admin") return;
                const location = await createMainOfficeLocation();
                if (!location) return;
                const activated = await activateAdminLocation(location);
                if (!activated || state.access?.locationId !== location.id) return;
            }
            byId("productDialogForm").reset();
            resetProductPhotoPreview();
            byId("productDialog").showModal();
            byId("shopProductName").focus();
        } finally {
            state.productDialogOpening = false;
        }
    }

    function openRemoveProductDialog(productId) {
        if (state.busy || state.pendingSale || state.productSaving) return;
        const product = state.products.find(item => item.id === productId);
        if (!product) return;
        state.removalProduct = product;
        byId("removeProductMessage").textContent =
            `${product.name || "This product"} will stop appearing for new sales. Past bills and daily stock records will be kept.`;
        byId("removeProductDialog").showModal();
    }

    async function removeProduct(event) {
        event.preventDefault();
        const product = state.removalProduct;
        if (!product || !state.access || state.busy || state.pendingSale) return;
        byId("confirmRemoveProduct").disabled = true;
        try {
            if (state.demoMode) {
                state.shopProducts = state.shopProducts.filter(item => item.id !== product.id);
                state.stock.delete(product.id);
            } else {
                await db.collection("localLocations")
                    .doc(state.access.locationId)
                    .collection("products")
                    .doc(product.id)
                    .update({
                        active: false,
                        removedBy: state.user.uid,
                        removedAt: firebase.firestore.FieldValue.serverTimestamp(),
                        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                    });
                state.shopProducts = state.shopProducts.filter(item => item.id !== product.id);
            }
            state.cart.delete(product.id);
            syncProducts();
            hideReceipt();
            byId("removeProductDialog").close();
            showNotice("Product removed from this shop. Past bills and daily stock records are preserved.", "success");
        } catch (error) {
            console.error("Could not remove the shop product.", error);
            showNotice(error.message || "Could not remove the product. Please try again.", "error");
        } finally {
            byId("confirmRemoveProduct").disabled = false;
        }
    }

    function resetProductPhotoPreview() {
        if (state.productPhotoObjectUrl) URL.revokeObjectURL(state.productPhotoObjectUrl);
        state.productPhotoObjectUrl = null;
        byId("shopProductPhotoPreview").hidden = true;
        byId("shopProductPhotoPreviewImage").removeAttribute("src");
        byId("shopProductPhotoPreviewName").textContent = "";
    }

    function previewProductPhoto() {
        resetProductPhotoPreview();
        const file = byId("shopProductPhoto").files?.[0];
        if (!file) return;
        state.productPhotoObjectUrl = URL.createObjectURL(file);
        byId("shopProductPhotoPreviewImage").src = state.productPhotoObjectUrl;
        byId("shopProductPhotoPreviewName").textContent = file.name;
        byId("shopProductPhotoPreview").hidden = false;
    }

    async function saveShopProduct(event) {
        event.preventDefault();
        if (!state.access?.locationId || (!state.demoMode && !state.user) ||
            state.busy || state.productSaving) return;
        const name = byId("shopProductName").value.trim();
        const packSize = byId("shopProductPack").value.trim();
        const rawPrice = byId("shopProductPrice").value.trim();
        const price = Number(rawPrice);
        const photo = byId("shopProductPhoto").files?.[0];
        if (!name || !packSize || !rawPrice || !Number.isFinite(price) || price < 0 || price > 1000000) {
            showNotice("Enter a product name, pack size, and a valid price.", "error");
            return;
        }
        if ((!state.demoMode && !photo) ||
            (photo && (!["image/jpeg", "image/png", "image/webp"].includes(photo.type) || photo.size > 5 * 1024 * 1024))) {
            showNotice("Choose a JPEG, PNG, or WebP product photo up to 5 MB.", "error");
            return;
        }

        if (state.demoMode) {
            const product = {
                id: `demo-shop-product-${demoProductNumber++}`,
                name,
                packSize,
                pricePaise: Math.round(price * 100),
                photoUrl: "",
                active: true
            };
            state.shopProducts.push(product);
            state.stock.set(product.id, { balance: 0 });
            byId("productDialog").close();
            byId("productDialogForm").reset();
            resetProductPhotoPreview();
            syncProducts();
            showNotice("Sample product added in this demo only. Set its starting stock in Update stock.", "success");
            return;
        }

        const locationId = state.access.locationId;
        const productRef = db.collection("localLocations").doc(locationId).collection("products").doc();
        const extension = photo.type === "image/png" ? "png" : photo.type === "image/webp" ? "webp" : "jpg";
        const photoPath = `franchise-products/${locationId}/${productRef.id}/photo.${extension}`;
        const photoRef = storage.ref(photoPath);
        let documentCreated = false;
        let uploadStarted = false;
        state.productSaving = true;
        const formControls = [...byId("productDialogForm").querySelectorAll("input, button")];
        formControls.forEach(control => { control.disabled = true; });
        showNotice("Adding this product to your shop…", "info");
        try {
            await productRef.set({
                name,
                packSize,
                pricePaise: Math.round(price * 100),
                photoPath,
                photoUrl: "",
                active: false,
                createdBy: state.user.uid,
                createdAt: firebase.firestore.FieldValue.serverTimestamp(),
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
            documentCreated = true;
            uploadStarted = true;
            await photoRef.put(photo, { contentType: photo.type });
            const photoUrl = await photoRef.getDownloadURL();
            await productRef.update({
                photoUrl,
                active: true,
                updatedAt: firebase.firestore.FieldValue.serverTimestamp()
            });
            byId("productDialog").close();
            byId("productDialogForm").reset();
            resetProductPhotoPreview();
            showNotice(`${name} added to this shop. Set its starting stock in Update stock.`, "success");
        } catch (error) {
            console.error("Could not add a shop-specific product.", error);
            if (documentCreated) {
                try {
                    const savedProduct = await productRef.get({ source: "server" });
                    if (savedProduct.exists && savedProduct.data().active === true) {
                        byId("productDialog").close();
                        byId("productDialogForm").reset();
                        resetProductPhotoPreview();
                        showNotice(`${name} was saved to this shop.`, "success");
                        return;
                    }
                } catch (verificationError) {
                    console.error("Could not verify the shop product after a failed save response.", verificationError);
                    showNotice("Could not confirm whether the product was saved. Refresh the catalog before trying again.", "error");
                    return;
                }
            }
            let cleanupFailed = false;
            if (uploadStarted) {
                try {
                    await photoRef.delete();
                } catch (cleanupError) {
                    if (cleanupError.code !== "storage/object-not-found") {
                        cleanupFailed = true;
                        console.error("Could not clean up the shop product photo upload.", cleanupError);
                    }
                }
            }
            if (documentCreated) {
                try {
                    await productRef.delete();
                } catch (cleanupError) {
                    cleanupFailed = true;
                    console.error("Could not clean up the incomplete shop product.", cleanupError);
                }
            }
            showNotice(cleanupFailed
                ? "The product could not be completed, and cleanup also failed. Contact the Natura administrator."
                : error.message || "Could not add this product. Please try again.", "error");
        } finally {
            state.productSaving = false;
            formControls.forEach(control => { control.disabled = false; });
        }
    }

    function renderCart() {
        const container = byId("cart");
        container.replaceChildren();
        let totalPaise = 0;
        if (!state.cart.size) {
            container.append(node("div", "empty", "Tap a product to start a bill."));
        }
        state.cart.forEach((quantity, productId) => {
            const product = state.products.find(item => item.id === productId);
            if (!product) return;
            const lineTotal = product.pricePaise * quantity;
            totalPaise += lineTotal;
            const row = node("div", "cart-line");
            const detail = node("div", "cart-detail");
            detail.append(
                node("strong", "", product.name || "Product"),
                node("div", "muted", `${product.packSize || ""} · ${money(product.pricePaise)} each`)
            );
            const controls = node("div", "cart-actions");
            [
                ["−", "decrease"],
                [String(quantity), "count"],
                ["+", "increase"],
                ["×", "remove"]
            ].forEach(([label, action]) => {
                const button = node("button", "small", label);
                button.type = "button";
                button.dataset.cartAction = action;
                button.dataset.productId = productId;
                button.disabled = state.busy || Boolean(state.pendingSale) || action === "count";
                controls.append(button);
            });
            row.append(renderProductImage(product, "item-photo"), detail, controls);
            container.append(row);
        });
        byId("billTotal").textContent = money(totalPaise);
        const itemCount = [...state.cart.values()].reduce((sum, quantity) => sum + quantity, 0);
        const itemLabel = `${itemCount} ${itemCount === 1 ? "item" : "items"}`;
        byId("cartItemCount").textContent = itemLabel;
        byId("mobileCartItemCount").textContent = itemLabel;
        byId("mobileBillTotal").textContent = money(totalPaise);
        byId("mobileCartBar").hidden = itemCount === 0;
        const saleDisabled = !state.cart.size || !state.access?.locationId ||
            (!state.demoMode && !navigator.onLine) || state.busy ||
            (Boolean(state.pendingSale) && !state.retryAllowed);
        byId("finishSale").disabled = saleDisabled;
        byId("mobileSellButton").disabled = saleDisabled;
        byId("previewBillButton").disabled = !state.cart.size || state.busy || Boolean(state.pendingSale);
        byId("mobilePreviewBillButton").disabled = !state.cart.size || state.busy || Boolean(state.pendingSale);
        byId("sellButtonText").textContent = state.pendingSale ? "Retry sell" : "Sell";
        byId("mobileSellButtonText").textContent = state.pendingSale ? "Retry sell" : "Sell";
        byId("checkSaleStatus").hidden = !state.pendingSale;
        byId("checkSaleStatus").disabled = state.busy || !navigator.onLine;
        ["paymentMethod", "customerName", "saleNotes"].forEach(id => {
            byId(id).disabled = Boolean(state.pendingSale) || state.busy;
        });
        renderPaymentOptions();
    }

    function renderStock() {
        const container = byId("stockList");
        container.replaceChildren();
        if (!state.products.length) {
            container.append(node("div", "empty", "There are no active products to stock."));
            return;
        }
        state.products.forEach(product => {
            const row = node("div", "stock-line");
            const detail = node("div", "stock-info");
            const balance = stockBalance(product.id);
            const balanceLabel = node("span", "stock-balance",
                balance === 0 ? "Out of stock" : `${balance} available`);
            balanceLabel.dataset.level = balance === 0 ? "empty" : balance <= 3 ? "low" : "normal";
            detail.append(
                node("strong", "", product.name || "Product"),
                node("span", "muted stock-pack", product.packSize || "Pack size not set"),
                balanceLabel
            );
            const actions = node("div", "stock-actions");
            const countOperation = state.demoMode ? null : readPendingMovement(pendingMovementKey(product.id, "count"));
            const receiveOperation = state.demoMode ? null : readPendingMovement(pendingMovementKey(product.id, "received"));
            const updateButton = node("button", "secondary", countOperation || receiveOperation ? "Retry saved update" : "Update stock");
            updateButton.type = "button";
            updateButton.classList.add("icon-button");
            updateButton.prepend(icon("M12 5v14M5 12h14"));
            updateButton.dataset.stockUpdate = product.id;
            updateButton.disabled = state.busy || (!state.demoMode && !navigator.onLine);
            actions.append(updateButton);
            row.append(renderProductImage(product, "item-photo"), detail, actions);
            container.append(row);
        });
    }

    function readPendingMovement(key) {
        const saved = localStorage.getItem(key);
        if (!saved) return null;
        try {
            const operation = JSON.parse(saved);
            if (typeof operation.movementId === "string" && Number.isSafeInteger(operation.quantity)) {
                return operation;
            }
        } catch (error) {
            console.error("Could not read the pending franchise stock operation.", error);
        }
        localStorage.removeItem(key);
        return null;
    }

    function openStockDialog(productId) {
        if (state.busy) return;
        const product = state.products.find(item => item.id === productId);
        if (!product) return;
        const countOperation = state.demoMode ? null : readPendingMovement(pendingMovementKey(productId, "count"));
        const receiveOperation = state.demoMode ? null : readPendingMovement(pendingMovementKey(productId, "received"));
        const pendingType = countOperation ? "count" : receiveOperation ? "received" : null;
        if (pendingType) {
            recordStock(productId, pendingType);
            return;
        }
        state.stockEdit = { productId };
        byId("stockDialogProduct").textContent = `${product.name || "Product"} · current balance ${stockBalance(productId)}`;
        byId("stockDialogTitle").textContent = "Update stock";
        byId("stockQuantity").value = String(stockBalance(productId));
        byId("stockQuantity").readOnly = false;
        byId("stockDialog").showModal();
        byId("stockQuantity").focus();
    }

    function renderHistory() {
        const container = byId("salesHistory");
        container.replaceChildren();
        if (!state.sales.length) {
            container.append(node("div", "empty", "No bills recorded for this franchise yet."));
            return;
        }
        state.sales.forEach(sale => {
            const row = node("div", "history-line");
            row.dataset.paymentMethod = normalizePaymentMethod(sale.paymentMethod);
            const heading = node("div", "history-heading");
            const details = node("div");
            const metadata = node("div", "history-meta muted");
            metadata.append(
                node("span", "", dateText(sale.createdAt || sale.createdAtMillis)),
                node("span", "", `${sale.items?.length || 0} product line(s)`)
            );
            if (sale.paymentMethod) {
                const payment = node("span", "payment-badge", String(sale.paymentMethod).toUpperCase());
                payment.dataset.method = normalizePaymentMethod(sale.paymentMethod);
                metadata.append(payment);
            }
            if (sale.customerName) metadata.append(node("span", "", sale.customerName));
            details.append(
                node("strong", "history-number", sale.billNumber || sale.id),
                metadata,
                node("span", "history-status", "Completed")
            );
            heading.append(details, node("strong", "history-total", money(sale.totalPaise)));
            row.append(heading);
            const items = node("div", "history-items");
            (sale.items || []).forEach(item => {
                const product = state.products.find(candidate => candidate.id === item.productId);
                const imageProduct = {
                    ...product,
                    name: item.name || product?.name || "Product",
                    photoUrl: item.photoUrl || product?.photoUrl || ""
                };
                const itemDetails = node("div", "history-item-name");
                const itemMeta = [
                    item.packSize || product?.packSize,
                    `${money(item.unitPricePaise)} each`
                ].filter(Boolean).join(" · ");
                itemDetails.append(
                    node("strong", "", `${imageProduct.name} × ${item.quantity}`),
                    node("span", "muted", itemMeta)
                );
                const itemRow = node("div", "history-item");
                itemRow.append(
                    renderProductImage(imageProduct, "item-photo"),
                    itemDetails,
                    node("strong", "history-item-price", money(item.lineTotalPaise))
                );
                items.append(itemRow);
            });
            row.append(items);
            container.append(row);
        });
    }

    function renderMovements() {
        const container = byId("movementList");
        container.replaceChildren();
        if (!state.movements.length) {
            container.append(node("div", "empty", "No stock movements recorded."));
            return;
        }
        state.movements.forEach(movement => {
            const product = state.products.find(candidate => candidate.id === movement.productId);
            const saleItem = state.sales
                .find(sale => sale.id === movement.saleId || sale.saleId === movement.saleId)
                ?.items?.find(item => item.productId === movement.productId);
            const imageProduct = {
                ...product,
                name: movement.productName || product?.name || saleItem?.name || movement.productId || "Product",
                photoUrl: movement.photoUrl || product?.photoUrl || saleItem?.photoUrl || ""
            };
            const type = movement.type === "count" ? "Physical count" :
                movement.type === "received" ? "Stock received" :
                    movement.type === "sale" ? "Sale" : "Stock update";
            const movementClass = movement.type === "sale" ? "movement-sale" :
                movement.type === "received" ? "movement-received" : "movement-other";
            const row = node("div", `movement-line ${movementClass}`);
            const details = node("div", "movement-copy");
            details.append(
                node("strong", "movement-heading", `${type} · ${imageProduct.name}`),
                node("span", "muted movement-meta", dateText(movement.createdAt || movement.createdAtMillis))
            );
            if (movement.billNumber) {
                details.append(node("span", "muted movement-meta", movement.billNumber));
            }
            const balance = node("div", "movement-balance");
            const deltaClass = movement.quantityDelta < 0 ? "negative" :
                movement.quantityDelta > 0 ? "positive" : "neutral";
            balance.append(
                node("strong", `movement-delta ${deltaClass}`, `${movement.quantityDelta > 0 ? "+" : ""}${movement.quantityDelta}`),
                node("span", "movement-on-hand", `${movement.newBalance} on hand`)
            );
            row.append(renderProductImage(imageProduct, "item-photo"), details, balance);
            container.append(row);
        });
    }

    function renderDailyStock() {
        const container = byId("dailyStockList");
        container.replaceChildren();
        if (!state.dailyStock.length) {
            container.append(node("div", "empty", "Daily records will appear after the first scheduled opening or closing snapshot."));
            return;
        }
        state.dailyStock.forEach(day => {
            const opening = day.opening || {};
            const closing = day.closing || {};
            const productIds = [...new Set([...Object.keys(opening), ...Object.keys(closing)])];
            const totalUnits = items => Object.values(items).reduce((total, item) => {
                if (!Number.isSafeInteger(item.quantity) || item.quantity < 0) return total;
                return total + item.quantity;
            }, 0);
            const card = node("article", "daily-stock-card");
            const heading = node("div", "daily-stock-heading");
            const date = new Date(`${day.date}T00:00:00+05:30`);
            heading.append(
                node("strong", "", Number.isNaN(date.getTime())
                    ? day.date
                    : date.toLocaleDateString("en-IN", { dateStyle: "full", timeZone: "Asia/Kolkata" })),
                node("span", "muted", `${productIds.length} product(s)`)
            );
            const totals = node("div", "daily-stock-totals");
            [
                ["Day start", opening],
                ["Day end", closing]
            ].forEach(([label, items]) => {
                const total = node("div", "daily-stock-total");
                total.append(node("span", "muted", label), node("strong", "", `${totalUnits(items)} units`));
                totals.append(total);
            });
            const products = node("div", "daily-stock-products");
            productIds
                .map(productId => ({
                    productId,
                    start: opening[productId],
                    end: closing[productId]
                }))
                .sort((a, b) => String(a.start?.name || a.end?.name || "").localeCompare(
                    String(b.start?.name || b.end?.name || "")
                ))
                .forEach(item => {
                    const row = node("div", "daily-stock-product");
                    const product = item.start || item.end || {};
                    row.append(
                        node("span", "", `${product.name || item.productId}${product.packSize ? ` · ${product.packSize}` : ""}`),
                        node("strong", "", `${item.start?.quantity ?? "—"} → ${item.end?.quantity ?? "—"}`)
                    );
                    products.append(row);
                });
            card.append(heading, totals, products);
            container.append(card);
        });
    }

    function renderAll() {
        renderProducts();
        renderCart();
        renderStock();
        renderHistory();
        renderMovements();
        renderDailyStock();
    }

    function addToCart(productId) {
        if (!state.access?.locationId || state.pendingSale) return;
        const product = state.products.find(item => item.id === productId);
        if (!product) return;
        const quantity = (state.cart.get(productId) || 0) + 1;
        if (quantity > stockBalance(productId)) {
            showNotice(`Only ${stockBalance(productId)} unit(s) are in stock at this franchise.`, "error");
            return;
        }
        hideReceipt();
        state.cart.set(productId, quantity);
        renderCart();
    }

    function changeCart(productId, action) {
        const quantity = state.cart.get(productId) || 0;
        hideReceipt();
        if (action === "remove" || (action === "decrease" && quantity <= 1)) {
            state.cart.delete(productId);
        } else if (action === "increase") {
            if (quantity >= stockBalance(productId)) {
                showNotice(`Only ${stockBalance(productId)} unit(s) are in stock at this franchise.`, "error");
                return;
            }
            state.cart.set(productId, quantity + 1);
        } else if (action === "decrease") {
            state.cart.set(productId, quantity - 1);
        }
        renderCart();
    }

    function renderReceipt(sale, previewOnly = false) {
        const receipt = byId("receipt");
        receipt.replaceChildren();
        receipt.hidden = false;
        receipt.classList.toggle("receipt-preview", previewOnly);
        const header = node("div", "receipt-header");
        const brand = node("div", "receipt-brand");
        brand.append(
            node("span", "receipt-brand-name", "NATURA HONEY"),
            node("h3", "receipt-title", previewOnly ? "Bill preview" : "Sales bill")
        );
        header.append(
            brand,
            node("span", "receipt-badge", previewOnly ? "PREVIEW ONLY" : state.demoMode ? "SAMPLE ONLY" : "COMPLETED")
        );
        receipt.append(header);

        const metadata = node("div", "receipt-meta");
        [
            ["Bill number", sale.billNumber || (previewOnly ? "Preview only" : sale.saleId || sale.id || "—")],
            ["Date", dateText(sale.createdAt || sale.createdAtMillis)],
            ["Shop", sale.locationName || state.access?.locationName || "Assigned shop"],
            ["Payment", String(sale.paymentMethod || "—").toUpperCase()]
        ].forEach(([label, value]) => {
            const field = node("div", "receipt-meta-item");
            const valueElement = node("span", label === "Payment" ? "receipt-value payment-badge" : "receipt-value", value);
            if (label === "Payment") valueElement.dataset.method = normalizePaymentMethod(sale.paymentMethod);
            field.append(node("span", "receipt-label", label), valueElement);
            metadata.append(field);
        });
        if (sale.customerName) {
            const customer = node("div", "receipt-meta-item");
            customer.append(
                node("span", "receipt-label", "Customer"),
                node("span", "receipt-value", sale.customerName)
            );
            metadata.append(customer);
        }
        receipt.append(metadata);

        const items = node("div", "receipt-items");
        (sale.items || []).forEach(item => {
            const detail = node("div");
            const itemMeta = [
                item.packSize,
                `${item.quantity} × ${money(item.unitPricePaise)} each`
            ].filter(Boolean).join(" · ");
            detail.append(
                node("span", "receipt-item-name", item.name || "Product"),
                node("span", "receipt-item-meta", itemMeta)
            );
            const row = node("div", "receipt-item");
            row.append(detail, node("strong", "receipt-item-total", money(item.lineTotalPaise)));
            items.append(row);
        });
        receipt.append(items);
        const total = node("div", "receipt-total");
        total.append(node("span", "", "Total paid"), node("strong", "", money(sale.totalPaise)));
        receipt.append(total);
        if (sale.notes) receipt.append(node("p", "receipt-note", sale.notes));
    }

    function cartItems() {
        return [...state.cart.entries()].flatMap(([productId, quantity]) => {
            const product = state.products.find(item => item.id === productId);
            if (!product) return [];
            return [{
                productId,
                name: product.name,
                packSize: product.packSize || "",
                photoUrl: product.photoUrl || "",
                quantity,
                unitPricePaise: product.pricePaise,
                lineTotalPaise: product.pricePaise * quantity
            }];
        });
    }

    function previewBill() {
        if (!state.cart.size || state.busy || state.pendingSale) return;
        const items = cartItems();
        if (items.length !== state.cart.size) {
            showNotice("A product is no longer available. Remove it from the bill and try again.", "error");
            return;
        }
        renderReceipt({
            billNumber: "Preview only",
            createdAt: new Date(),
            locationName: state.access.locationName,
            paymentMethod: byId("paymentMethod").value,
            customerName: byId("customerName").value.trim(),
            notes: byId("saleNotes").value.trim(),
            items,
            totalPaise: items.reduce((total, item) => total + item.lineTotalPaise, 0)
        }, true);
        byId("receipt").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }

    function finishSale() {
        hideReceipt();
        if (state.demoMode) {
            if (!state.cart.size || state.busy) return;
            const items = cartItems();
            if (items.length !== state.cart.size) {
                showNotice("A product is no longer available. Remove it from the bill and try again.", "error");
                return;
            }
            const saleId = `DEMO-${demoSaleNumber++}`;
            const sale = {
                saleId,
                billNumber: saleId,
                createdAt: new Date(),
                locationName: state.access.locationName,
                paymentMethod: byId("paymentMethod").value,
                customerName: byId("customerName").value.trim(),
                notes: byId("saleNotes").value.trim(),
                items,
                totalPaise: items.reduce((total, item) => total + item.lineTotalPaise, 0)
            };
            items.forEach(item => {
                const newBalance = stockBalance(item.productId) - item.quantity;
                state.stock.set(item.productId, { balance: newBalance });
                state.movements.unshift({
                    type: "sale",
                    productName: item.name,
                    createdAt: sale.createdAt,
                    quantityDelta: -item.quantity,
                    newBalance,
                    billNumber: sale.billNumber
                });
            });
            completeSale(sale, "Sample sale recorded in this demo only.");
            return;
        }
        if (!navigator.onLine || !state.cart.size || state.busy) {
            if (!navigator.onLine) showNotice("Reconnect before saving a bill. Offline sales are not queued.", "error");
            return;
        }
        if (state.pendingSale && !state.retryAllowed) return;
        if (!state.pendingSale) {
            if (cartItems().length !== state.cart.size) {
                showNotice("A product is no longer available. Remove it from the bill and try again.", "error");
                return;
            }
            state.pendingSale = {
                saleId: db.collection("localSales").doc().id,
                payload: {
                    locationId: state.access.locationId,
                    items: [...state.cart.entries()].map(([productId, quantity]) => ({ productId, quantity })),
                    paymentMethod: byId("paymentMethod").value,
                    customerName: byId("customerName").value.trim(),
                    notes: byId("saleNotes").value.trim()
                }
            };
            try {
                persistPendingSale();
            } catch (error) {
                state.pendingSale = null;
                showNotice("Could not save this bill safely on this device. Check device storage and try again.", "error");
                return;
            }
        }
        state.retryAllowed = false;
        state.busy = true;
        renderAll();
        showNotice("Saving bill and deducting stock together…", "info");
        functions.httpsCallable("completeLocalSale")({
            ...state.pendingSale.payload,
            saleId: state.pendingSale.saleId
        }).then(result => {
            completeSale(result.data);
        }).catch(async error => {
            console.error("Franchise bill save failed; verifying the same bill.", error);
            try {
                const snapshot = await db.collection("localSales").doc(state.pendingSale.saleId).get({ source: "server" });
                if (snapshot.exists) {
                    completeSale({ saleId: state.pendingSale.saleId, ...snapshot.data(), alreadyRecorded: true });
                } else if (isDefiniteError(error)) {
                    state.pendingSale = null;
                    persistPendingSale();
                    showNotice(`Bill not saved. ${error.message || "Check the bill and try again."} Your cart remains.`, "error");
                } else {
                    state.retryAllowed = true;
                    showNotice("Bill status is not confirmed. Retry the same bill; do not start a new one.", "error");
                }
            } catch (statusError) {
                console.error("Could not verify franchise bill status.", statusError);
                showNotice("Bill status is unknown. Keep this page open and check again when connected.", "error");
            }
        }).finally(() => {
            state.busy = false;
            renderAll();
        });
    }

    function completeSale(sale, successMessage = "Sale saved. Ready for the next order.") {
        if (!sale?.saleId) {
            showNotice("The bill may have saved, but its receipt is unavailable. Check Sales History.", "error");
            return;
        }
        const saleEntry = { ...sale, id: sale.saleId };
        state.sales = [
            saleEntry,
            ...state.sales.filter(item => item.id !== sale.saleId && item.saleId !== sale.saleId)
        ].slice(0, 100);
        state.pendingSale = null;
        state.retryAllowed = false;
        persistPendingSale();
        state.cart.clear();
        byId("customerName").value = "";
        byId("saleNotes").value = "";
        byId("paymentMethod").value = "cash";
        hideReceipt();
        renderAll();
        showNotice(successMessage, "success");
    }

    async function checkSaleStatus() {
        if (!state.pendingSale || !navigator.onLine || state.busy) return;
        state.busy = true;
        renderCart();
        try {
            const snapshot = await db.collection("localSales").doc(state.pendingSale.saleId).get({ source: "server" });
            if (snapshot.exists) {
                completeSale({ saleId: state.pendingSale.saleId, ...snapshot.data(), alreadyRecorded: true });
            } else {
                state.retryAllowed = true;
                showNotice("No saved bill was found. Retry the exact same bill safely.", "success");
            }
        } catch (error) {
            console.error("Could not check franchise bill status.", error);
            showNotice("Could not confirm bill status. Keep the bill open and check again when connected.", "error");
        } finally {
            state.busy = false;
            renderAll();
        }
    }

    async function recordStock(productId, type) {
        if (state.demoMode) {
            const quantity = Number(byId("stockQuantity").value);
            if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 100000 ||
                (type === "received" && quantity < 1)) {
                showNotice("Enter a valid whole-number quantity.", "error");
                return;
            }
            const currentBalance = stockBalance(productId);
            const newBalance = type === "count" ? quantity : currentBalance + quantity;
            state.stock.set(productId, { balance: newBalance });
            state.movements.unshift({
                type,
                productName: state.products.find(product => product.id === productId)?.name || "Sample product",
                createdAt: new Date(),
                quantityDelta: newBalance - currentBalance,
                newBalance
            });
            byId("stockDialog").close();
            state.stockEdit = null;
            renderAll();
            showNotice("Sample stock updated in this demo only. Nothing was saved.", "success");
            return;
        }
        if (!navigator.onLine || state.busy) {
            if (!navigator.onLine) showNotice("Reconnect before recording stock changes.", "error");
            return;
        }
        const key = pendingMovementKey(productId, type);
        let operation;
        try {
            const saved = localStorage.getItem(key);
            if (saved) {
                operation = JSON.parse(saved);
            } else {
                const quantity = Number(byId("stockQuantity").value);
                if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 100000 ||
                    (type === "received" && quantity < 1)) {
                    showNotice("Enter a valid whole-number quantity.", "error");
                    return;
                }
                operation = { movementId: db.collection("localStockMovements").doc().id, quantity };
                localStorage.setItem(key, JSON.stringify(operation));
            }
        } catch (error) {
            console.error("Could not persist franchise stock operation.", error);
            showNotice("Could not save a safe retry ID on this device. Check device storage and try again.", "error");
            return;
        }

        state.busy = true;
        renderAll();
        try {
            await functions.httpsCallable("recordLocalStockMovement")({
                movementId: operation.movementId,
                locationId: state.access.locationId,
                productId,
                type,
                quantity: operation.quantity
            });
            localStorage.removeItem(key);
            showNotice(type === "count" ? "Physical count saved for this franchise." : "Received stock added to this franchise.", "success");
        } catch (error) {
            console.error("Franchise stock movement failed.", error);
            if (isDefiniteError(error)) {
                localStorage.removeItem(key);
                showNotice(error.message || "Stock change was not saved.", "error");
            } else {
                showNotice("Stock change status is unknown. Retry the same operation to avoid duplicate stock changes.", "error");
            }
        } finally {
            state.busy = false;
            if (byId("stockDialog").open) byId("stockDialog").close();
            state.stockEdit = null;
            renderAll();
        }
    }

    function bind() {
        byId("signInForm").addEventListener("submit", async event => {
            event.preventDefault();
            try {
                await auth.signInWithEmailAndPassword(
                    byId("signInEmail").value.trim(),
                    byId("signInPassword").value
                );
            } catch (error) {
                console.error("Franchise manager sign-in failed.", error);
                showNotice("Email or password is not correct, or this account is unavailable.", "error");
            }
        });
        byId("resetPassword").addEventListener("click", async () => {
            const email = byId("signInEmail").value.trim();
            if (!email) {
                showNotice("Enter your email in the sign-in form first.", "error");
                return;
            }
            try {
                await auth.sendPasswordResetEmail(email, {
                    url: new URL("/franchise-manager.html", window.location.origin).toString()
                });
                showNotice("If an account exists for that email, a password reset email has been sent.", "success");
            } catch (error) {
                console.error("Password reset request failed.", error);
                showNotice("Could not send a password reset email. Check the email and try again.", "error");
            }
        });
        byId("signOutButton").addEventListener("click", () => auth.signOut().catch(error => {
            console.error("Franchise manager sign-out failed.", error);
            showNotice("Could not sign out. Please try again.", "error");
        }));
        byId("demoPreviewButton").addEventListener("click", startDemoPreview);
        byId("exitDemoButton").addEventListener("click", exitDemoPreview);
        byId("adminLocationSelect").addEventListener("change", event => {
            const location = state.access?.locations?.find(item => item.id === event.target.value);
            if (location) void activateAdminLocation(location);
        });
        byId("createMainOfficeButton").addEventListener("click", createMainOfficeLocation);
        byId("productGrid").addEventListener("click", event => {
            const removeButton = event.target.closest("[data-remove-product]");
            if (removeButton) {
                openRemoveProductDialog(removeButton.dataset.removeProduct);
                return;
            }
            const button = event.target.closest("[data-add-product]");
            if (button) addToCart(button.dataset.addProduct);
        });
        byId("addProductButton").addEventListener("click", openProductDialog);
        byId("productSearch").addEventListener("input", renderProducts);
        byId("shopProductPhoto").addEventListener("change", previewProductPhoto);
        byId("productDialogForm").addEventListener("submit", saveShopProduct);
        byId("cancelShopProductButton").addEventListener("click", () => {
            byId("productDialog").close();
            byId("productDialogForm").reset();
            resetProductPhotoPreview();
        });
        byId("productDialog").addEventListener("cancel", event => {
            if (state.productSaving) event.preventDefault();
        });
        byId("productDialog").addEventListener("close", resetProductPhotoPreview);
        byId("removeProductForm").addEventListener("submit", removeProduct);
        byId("cancelRemoveProduct").addEventListener("click", () => byId("removeProductDialog").close());
        byId("removeProductDialog").addEventListener("close", () => { state.removalProduct = null; });
        byId("cart").addEventListener("click", event => {
            const button = event.target.closest("[data-cart-action]");
            if (button) changeCart(button.dataset.productId, button.dataset.cartAction);
        });
        byId("previewBillButton").addEventListener("click", previewBill);
        byId("mobilePreviewBillButton").addEventListener("click", previewBill);
        byId("finishSale").addEventListener("click", finishSale);
        byId("checkSaleStatus").addEventListener("click", checkSaleStatus);
        byId("stockList").addEventListener("click", event => {
            const button = event.target.closest("[data-stock-update]");
            if (button) openStockDialog(button.dataset.stockUpdate);
        });
        byId("stockDialogForm").addEventListener("submit", event => {
            event.preventDefault();
            if (state.stockEdit) recordStock(state.stockEdit.productId, "count");
        });
        byId("cancelStockButton").addEventListener("click", () => {
            byId("stockDialog").close();
            state.stockEdit = null;
        });
        byId("stockDialog").addEventListener("close", () => { state.stockEdit = null; });
        byId("mobileSellButton").addEventListener("click", finishSale);
        byId("paymentOptions").addEventListener("click", event => {
            const button = event.target.closest("[data-method]");
            if (!button || button.disabled) return;
            hideReceipt();
            byId("paymentMethod").value = button.dataset.method;
            renderPaymentOptions();
        });
        ["customerName", "saleNotes"].forEach(id => {
            byId(id).addEventListener("input", hideReceipt);
        });
        document.querySelectorAll(".tabs [data-view]").forEach(button => {
            button.addEventListener("click", () => {
                document.querySelectorAll(".tabs [data-view]").forEach(tab =>
                    tab.setAttribute("aria-selected", String(tab === button)));
                document.querySelectorAll(".panel[data-panel]").forEach(panel =>
                    panel.classList.toggle("is-active", panel.dataset.panel === button.dataset.view));
            });
        });
        window.addEventListener("online", renderCart);
        window.addEventListener("offline", () => {
            renderCart();
            if (!state.demoMode) showNotice("You are offline. Bills and stock changes are not queued.", "error");
        });
        window.addEventListener("beforeunload", event => {
            if (!state.pendingSale) return;
            event.preventDefault();
            event.returnValue = "";
        });
    }

    bind();
    auth.onAuthStateChanged(handleAuthState);
})();
