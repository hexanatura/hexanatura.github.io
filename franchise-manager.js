(function () {
    const auth = firebase.auth();
    const db = firebase.firestore();
    const functions = firebase.app().functions("asia-south1");
    const currency = new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" });
    const state = {
        user: null,
        access: null,
        products: [],
        stock: new Map(),
        sales: [],
        movements: [],
        cart: new Map(),
        pendingSale: null,
        stockEdit: null,
        retryAllowed: false,
        busy: false,
        demoMode: false,
        unsubscribe: []
    };
    let noticeTimer = null;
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
                if (snapshot.exists && snapshot.data().status === "active") {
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
        state.products = demoProducts.map(product => ({ ...product }));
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
        state.cart = new Map();
        state.pendingSale = null;
        state.stockEdit = null;
        state.retryAllowed = false;
        state.busy = false;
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
        state.user = user;
        state.access = null;
        state.products = [];
        state.stock = new Map();
        state.sales = [];
        state.movements = [];
        state.cart = new Map();
        state.pendingSale = null;
        state.retryAllowed = false;
        state.busy = false;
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
                window.location.replace("/dashboard.html");
                return;
            }
            if (access.status === "active" && access.locationId) {
                state.access = access;
                byId("accountLabel").textContent = `${access.locationName || "Assigned franchise"} · Franchise manager`;
                showSection("businessSection");
                restorePendingSale();
                startBusinessListeners();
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
            byId("accessHeading").textContent = "No shop access assigned";
            byId("accessMessage").textContent = "Ask the Natura owner to create your manager account and assign your franchise.";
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

    function startBusinessListeners() {
        const locationId = state.access.locationId;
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
            }),
            db.collection("localLocations").doc(locationId).onSnapshot(snapshot => {
                if (!snapshot.exists || snapshot.data().active === false) {
                    showNotice("Your assigned franchise location is unavailable. Contact the administrator.", "error");
                    return;
                }
                byId("accountLabel").textContent = `${snapshot.data().name || state.access.locationName || "Assigned franchise"} · Franchise manager`;
            }, error => showNotice("Could not load your assigned franchise: " + error.message, "error")),
            db.collection("localProducts").where("active", "==", true).onSnapshot(snapshot => {
                state.products = snapshot.docs
                    .map(doc => ({ id: doc.id, ...doc.data() }))
                    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
                renderAll();
            }, error => showNotice("Could not load the shared product catalog: " + error.message, "error")),
            db.collection("localLocations").doc(locationId).collection("stock").onSnapshot(snapshot => {
                state.stock = new Map(snapshot.docs.map(doc => [doc.id, doc.data()]));
                renderAll();
            }, error => showNotice("Could not load this franchise's stock: " + error.message, "error")),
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
        if (!state.products.length) {
            grid.append(node("div", "empty", "The shared product catalog has no active products yet."));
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
            const available = stockBalance(product.id) > 0;
            button.append(renderProductImage(product, "product-photo"));
            button.append(
                node("strong", "", product.name || "Product"),
                node("span", "muted", product.packSize || "Pack size not set"),
                node("span", "price", money(product.pricePaise)),
                node("span", "muted", `Stock here: ${stockBalance(product.id)}`),
                node("span", "product-cta", available ? "+ Add to bill" : "Out of stock")
            );
            button.disabled = state.busy || Boolean(state.pendingSale) || !available;
            grid.append(button);
        });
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
        const saleDisabled = !state.cart.size || (!state.demoMode && !navigator.onLine) || state.busy ||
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
            const countOperation = state.demoMode ? null : readPendingMovement(pendingMovementKey(product.id, "count"));
            const receiveOperation = state.demoMode ? null : readPendingMovement(pendingMovementKey(product.id, "received"));
            const actions = node("div", "stock-actions");
            const countButton = node("button", "secondary", countOperation ? "Retry count" : "Count stock");
            countButton.type = "button";
            countButton.classList.add("icon-button");
            countButton.prepend(icon("M4 12.5 9 17l11-11"));
            countButton.dataset.stockAction = "count";
            countButton.dataset.productId = product.id;
            countButton.disabled = state.busy || (!state.demoMode && !navigator.onLine);
            const receiveButton = node("button", "secondary", receiveOperation ? "Retry receipt" : "Receive stock");
            receiveButton.type = "button";
            receiveButton.classList.add("icon-button");
            receiveButton.prepend(icon("M12 5v14M5 12h14"));
            receiveButton.dataset.stockAction = "received";
            receiveButton.dataset.productId = product.id;
            receiveButton.disabled = state.busy || (!state.demoMode && !navigator.onLine);
            actions.append(countButton, receiveButton);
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

    function openStockDialog(productId, type) {
        if (state.busy) return;
        if (!state.demoMode) {
            const key = pendingMovementKey(productId, type);
            if (readPendingMovement(key)) {
                recordStock(productId, type);
                return;
            }
        }
        const product = state.products.find(item => item.id === productId);
        if (!product) return;
        state.stockEdit = { productId, type };
        byId("stockDialogTitle").textContent = type === "count" ? "Count physical stock" : "Receive stock";
        byId("stockDialogProduct").textContent = `${product.name || "Product"} · current balance ${stockBalance(productId)}`;
        byId("stockQuantityLabel").firstChild.textContent = type === "count" ? "Units counted" : "Units received";
        const quantity = byId("stockQuantity");
        quantity.min = type === "count" ? "0" : "1";
        quantity.value = type === "count" ? String(stockBalance(productId)) : "";
        byId("saveStockButton").textContent = type === "count" ? "Save count" : "Receive units";
        byId("stockDialog").showModal();
        quantity.focus();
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

    function renderAll() {
        renderProducts();
        renderCart();
        renderStock();
        renderHistory();
        renderMovements();
    }

    function addToCart(productId) {
        if (!state.access || state.pendingSale) return;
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
            if (!Number.isSafeInteger(quantity) || quantity < 0 || (type === "received" && quantity < 1)) {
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
                if (!Number.isSafeInteger(quantity) || quantity < 0 || (type === "received" && quantity < 1)) {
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
        byId("productGrid").addEventListener("click", event => {
            const button = event.target.closest("[data-add-product]");
            if (button) addToCart(button.dataset.addProduct);
        });
        byId("productSearch").addEventListener("input", renderProducts);
        byId("cart").addEventListener("click", event => {
            const button = event.target.closest("[data-cart-action]");
            if (button) changeCart(button.dataset.productId, button.dataset.cartAction);
        });
        byId("previewBillButton").addEventListener("click", previewBill);
        byId("mobilePreviewBillButton").addEventListener("click", previewBill);
        byId("finishSale").addEventListener("click", finishSale);
        byId("checkSaleStatus").addEventListener("click", checkSaleStatus);
        byId("stockList").addEventListener("click", event => {
            const button = event.target.closest("[data-stock-action]");
            if (button) openStockDialog(button.dataset.productId, button.dataset.stockAction);
        });
        byId("stockDialogForm").addEventListener("submit", event => {
            event.preventDefault();
            if (state.stockEdit) recordStock(state.stockEdit.productId, state.stockEdit.type);
        });
        byId("cancelStockButton").addEventListener("click", () => {
            byId("stockDialog").close();
            state.stockEdit = null;
        });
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
