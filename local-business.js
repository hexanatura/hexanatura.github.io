(function () {
    const currency = new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: "INR"
    });

    function element(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined) node.textContent = text;
        return node;
    }

    function money(paise) {
        return currency.format((Number(paise) || 0) / 100);
    }

    function timestampText(value) {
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

    function makePhoto(source, className) {
        if (source) {
            const image = element("img", className);
            image.src = source;
            image.alt = "";
            image.loading = "lazy";
            image.addEventListener("error", () => {
                const fallback = element("div", className + " lb-product-photo-placeholder", "🍯");
                image.replaceWith(fallback);
            }, { once: true });
            return image;
        }
        return element("div", className + " lb-product-photo-placeholder", "🍯");
    }

    function normalizePaymentMethod(value) {
        const method = String(value || "").toLowerCase();
        return ["cash", "upi", "card", "other"].includes(method) ? method : "other";
    }

    function paymentBadge(value) {
        const method = normalizePaymentMethod(value);
        const badge = element("span", "lb-payment-badge", String(value || "Other").toUpperCase());
        badge.dataset.method = method;
        return badge;
    }

    class LocalBusinessManager {
        constructor() {
            this.db = window.db;
            this.functions = window.careerFunctions;
            this.storage = firebase.storage();
            this.user = firebase.auth().currentUser;
            this.allLocations = [];
            this.locations = [];
            this.products = [];
            this.franchiseManagers = [];
            this.stock = new Map();
            this.sales = [];
            this.movements = [];
            this.cart = new Map();
            this.selectedLocationId = localStorage.getItem("naturaLocalLocation") || "";
            this.activeView = "billing";
            this.editingProductId = null;
            this.productPhotoObjectUrl = null;
            this.receiptSale = null;
            this.pendingSale = null;
            this.pendingSaleRetryAllowed = false;
            this.saleRequestInFlight = false;
            this.statusRequestInFlight = false;
            this.managerCreationInFlight = false;
            this.locationCreationInFlight = false;
            this.pendingStockMovements = new Map();
            this.unsubscribers = [];
            this.bind();
            this.listenForLocations();
            this.listenForProducts();
            this.listenForManagerAccess();
            this.updateConnectionStatus();
        }

        bind() {
            document.querySelectorAll("#localBusinessApp [data-view]").forEach(button => {
                button.addEventListener("click", () => this.setView(button.dataset.view));
            });
            document.getElementById("lb-location").addEventListener("change", event => {
                this.setLocation(event.target.value);
            });
            document.getElementById("lb-add-location").addEventListener("click", () => {
                const error = document.getElementById("lb-location-error");
                error.hidden = true;
                error.textContent = "";
                document.getElementById("lb-location-dialog").showModal();
                document.getElementById("lb-location-name").focus();
            });
            document.getElementById("lb-location-cancel").addEventListener("click", () => {
                document.getElementById("lb-location-dialog").close();
            });
            document.getElementById("lb-location-name").addEventListener("input", () => {
                const error = document.getElementById("lb-location-error");
                error.hidden = true;
                error.textContent = "";
            });
            document.getElementById("lb-location-form").addEventListener("submit", event => {
                event.preventDefault();
                this.addLocation();
            });
            document.getElementById("lb-add-product").addEventListener("click", () => {
                this.setView("products");
                document.getElementById("lb-product-name").focus();
            });
            document.getElementById("lb-payment-options").addEventListener("click", event => {
                const button = event.target.closest("[data-method]");
                if (!button || button.disabled) return;
                document.getElementById("lb-payment").value = button.dataset.method;
                this.renderPaymentOptions();
            });
            document.getElementById("lb-product-photo").addEventListener("change", event => {
                this.previewProductPhoto(event.target.files[0] || null);
            });
            document.getElementById("lb-billing-products").addEventListener("click", event => {
                const button = event.target.closest("[data-add-product]");
                if (button) this.addToCart(button.dataset.addProduct);
            });
            document.getElementById("lb-cart").addEventListener("click", event => {
                const button = event.target.closest("[data-cart-action]");
                if (button) this.changeCartQuantity(button.dataset.productId, button.dataset.cartAction);
            });
            document.getElementById("lb-finish").addEventListener("click", () => this.finishSale());
            document.getElementById("lb-check-status").addEventListener("click", () => this.checkUncertainSale());
            document.getElementById("lb-stock-list").addEventListener("click", event => {
                const button = event.target.closest("[data-stock-action]");
                if (button) this.updateStock(button.dataset.productId, button.dataset.stockAction);
            });
            document.getElementById("lb-product-form").addEventListener("submit", event => {
                event.preventDefault();
                this.saveProduct();
            });
            document.getElementById("lb-product-cancel").addEventListener("click", () => this.resetProductForm());
            document.getElementById("lb-catalog-list").addEventListener("click", event => {
                const button = event.target.closest("[data-edit-product]");
                if (button) this.editProduct(button.dataset.editProduct);
            });
            document.getElementById("lb-history-list").addEventListener("click", event => {
                const card = event.target.closest("[data-sale-id]");
                if (card) this.showHistoryReceipt(card.dataset.saleId);
            });
            document.getElementById("lb-manager-form").addEventListener("submit", event => {
                event.preventDefault();
                this.createManager();
            });
            document.getElementById("lb-franchise-managers").addEventListener("click", event => {
                const statusButton = event.target.closest("[data-manager-status]");
                const resetButton = event.target.closest("[data-manager-reset]");
                const removeButton = event.target.closest("[data-manager-remove]");
                if (statusButton) this.setManagerStatus(statusButton.dataset.managerUid, statusButton.dataset.managerStatus, statusButton);
                else if (resetButton) this.sendManagerSetupEmail(resetButton.dataset.managerReset, true, resetButton);
                else if (removeButton) this.removeManagerAccount(removeButton.dataset.managerRemove, removeButton);
            });
            this.onOnline = () => this.updateConnectionStatus();
            this.onOffline = () => this.updateConnectionStatus();
            window.addEventListener("online", this.onOnline);
            window.addEventListener("offline", this.onOffline);
            this.onDashboardNavigation = event => {
                if (!this.pendingSale || !event.target.closest(".menu-item")) return;
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation();
                this.showNotice("Resolve the current bill before leaving this screen. Check its save status or retry the same bill.", "error");
            };
            this.onBeforeUnload = event => {
                if (!this.pendingSale) return;
                event.preventDefault();
                event.returnValue = "";
            };
            document.getElementById("sidebar").addEventListener("click", this.onDashboardNavigation, true);
            window.addEventListener("beforeunload", this.onBeforeUnload);
        }

        addListener(unsubscribe) {
            this.unsubscribers.push(unsubscribe);
        }

        listenForLocations() {
            this.addListener(this.db.collection("localLocations").onSnapshot(snapshot => {
                this.allLocations = snapshot.docs
                    .map(doc => ({ id: doc.id, ...doc.data() }))
                    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
                this.locations = this.allLocations
                    .filter(location => location.active !== false);
                this.renderLocationOptions();
                const selectedExists = this.locations.some(location => location.id === this.selectedLocationId);
                if (!selectedExists) {
                    this.selectedLocationId = this.locations[0]?.id || "";
                    localStorage.setItem("naturaLocalLocation", this.selectedLocationId);
                    this.bindLocationListeners();
                }
                this.renderManagerAccess();
                this.renderAll();
            }, error => this.showNotice("Could not load locations: " + error.message, "error")));
        }

        listenForProducts() {
            this.addListener(this.db.collection("localProducts").onSnapshot(snapshot => {
                this.products = snapshot.docs
                    .map(doc => ({ id: doc.id, ...doc.data() }))
                    .filter(product => product.active !== false)
                    .sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
                this.renderAll();
            }, error => this.showNotice("Could not load the local catalog: " + error.message, "error")));
        }

        listenForManagerAccess() {
            this.addListener(this.db.collection("franchiseManagers").onSnapshot(snapshot => {
                this.franchiseManagers = snapshot.docs
                    .map(doc => ({ id: doc.id, ...doc.data() }))
                    .sort((a, b) => String(a.displayName || a.email || "").localeCompare(String(b.displayName || b.email || "")));
                this.renderManagerAccess();
            }, error => this.showNotice("Could not load franchise manager accounts: " + error.message, "error")));
        }

        renderManagerAccess() {
            const managersContainer = document.getElementById("lb-franchise-managers");
            if (!managersContainer) return;
            managersContainer.replaceChildren();

            const createButton = document.getElementById("lb-manager-create");
            if (createButton && !this.managerCreationInFlight) {
                createButton.disabled = this.locations.length === 0;
            }
            const locationHelp = document.getElementById("lb-manager-location-help");
            if (locationHelp) locationHelp.hidden = this.locations.length > 0;

            if (!this.franchiseManagers.length) {
                managersContainer.append(element("div", "lb-empty", "No manager logins have been created yet."));
                return;
            }
            const emailCounts = new Map();
            this.franchiseManagers.forEach(manager => {
                const email = String(manager.emailLowercase || manager.email || "").trim().toLowerCase();
                if (email) emailCounts.set(email, (emailCounts.get(email) || 0) + 1);
            });
            this.franchiseManagers.forEach(manager => {
                const row = element("article", "lb-manager-card");
                const details = element("div", "lb-manager-details");
                const email = String(manager.emailLowercase || manager.email || "").trim().toLowerCase();
                const status = String(manager.status || "unknown").toLowerCase();
                details.append(
                    element("h3", "", manager.displayName || "Franchise manager"),
                    element("p", "lb-manager-meta", `${email || "No email"} · ${manager.locationName || manager.locationId || "No location"}`)
                );
                const statusBadge = element("span", "lb-manager-status", status);
                statusBadge.dataset.status = status;
                details.append(statusBadge);
                if (emailCounts.get(email) > 1) {
                    details.append(element(
                        "p",
                        "lb-duplicate-warning",
                        `Duplicate profile: ${emailCounts.get(email)} records use this email. Remove the obsolete entry.`
                    ));
                    details.append(element("p", "lb-manager-id", `Record ending ${manager.id.slice(-6)}`));
                }

                const actions = element("div", "lb-manager-actions");
                const active = status === "active";
                const toggle = element("button", active ? "lb-secondary" : "lb-primary",
                    active ? "Disable access" : "Enable access");
                toggle.type = "button";
                toggle.dataset.managerUid = manager.id;
                toggle.dataset.managerStatus = active ? "disabled" : "active";
                const reset = element("button", "lb-secondary", "Send setup email");
                reset.type = "button";
                reset.dataset.managerUid = manager.id;
                reset.dataset.managerReset = manager.email || "";
                reset.disabled = !manager.email;
                const remove = element("button", "lb-danger", "Remove access");
                remove.type = "button";
                remove.dataset.managerRemove = manager.id;
                remove.dataset.managerUid = manager.id;
                actions.append(reset, toggle, remove);
                row.append(details, actions);
                managersContainer.append(row);
            });
        }

        renderManagerLocationOptions() {
            const select = document.getElementById("lb-manager-location");
            if (!select) return;
            const selectedLocationId = select.value;
            select.replaceChildren(new Option("Select an active location", ""));
            this.locations.forEach(location => {
                select.add(new Option(location.name || "Unnamed location", location.id));
            });
            select.value = this.locations.some(location => location.id === selectedLocationId)
                ? selectedLocationId
                : "";
            select.disabled = this.locations.length === 0;
            const createButton = document.getElementById("lb-manager-create");
            if (createButton && !this.managerCreationInFlight) {
                createButton.disabled = this.locations.length === 0;
            }
        }

        async createManager() {
            const nameInput = document.getElementById("lb-manager-name");
            const emailInput = document.getElementById("lb-manager-email");
            const locationInput = document.getElementById("lb-manager-location");
            const name = nameInput.value.trim();
            const email = emailInput.value.trim().toLowerCase();
            const locationId = locationInput.value;
            if (!name || !email || !locationId) {
                this.showNotice("Enter the manager details and choose an active franchise.", "error");
                return;
            }
            if (this.managerCreationInFlight) return;
            const existingManager = this.franchiseManagers.find(manager =>
                String(manager.emailLowercase || manager.email || "").trim().toLowerCase() === email
            );
            if (existingManager) {
                this.showNotice(
                    "A manager profile for this email already exists. Manage its access below or remove it before creating another.",
                    "error"
                );
                return;
            }
            const button = document.getElementById("lb-manager-create");
            this.managerCreationInFlight = true;
            button.disabled = true;
            button.setAttribute("aria-busy", "true");
            button.textContent = "Creating manager…";
            try {
                await this.functions.httpsCallable("createFranchiseManagerAccount")({
                    displayName: name,
                    email,
                    locationId
                });
                document.getElementById("lb-manager-form").reset();
                this.renderManagerLocationOptions();
                try {
                    await this.sendManagerSetupEmail(email, false);
                    this.showNotice(`Manager login created and a password setup email was sent to ${email}.`, "success");
                } catch (emailError) {
                    console.error("Manager login was created, but the setup email failed.", emailError);
                    this.showNotice(`Manager login created, but the setup email could not be sent. Use “Send setup email” for ${email} to retry.`, "error");
                }
            } catch (error) {
                console.error("Franchise manager account creation failed.", error);
                this.showNotice(error.message || "Could not create the manager login.", "error");
            } finally {
                this.managerCreationInFlight = false;
                button.removeAttribute("aria-busy");
                button.disabled = this.locations.length === 0;
                button.textContent = "Create manager login";
            }
        }

        async sendManagerSetupEmail(email, showResult = true, button = null) {
            if (!email) throw new Error("This manager has no email address.");
            if (button?.disabled) return false;
            if (button) {
                button.disabled = true;
                button.setAttribute("aria-busy", "true");
            }
            try {
                await firebase.auth().sendPasswordResetEmail(email, {
                    url: new URL("/franchise-manager.html", window.location.origin).toString()
                });
                if (showResult) this.showNotice(`Password setup email sent to ${email}.`, "success");
            } catch (error) {
                console.error("Manager password setup email failed.", error);
                if (showResult) {
                    this.showNotice("Could not send the setup email. Check Firebase Auth email settings and try again.", "error");
                    return false;
                }
                throw error;
            } finally {
                if (button?.isConnected) {
                    button.disabled = false;
                    button.removeAttribute("aria-busy");
                }
            }
            return true;
        }

        async setManagerStatus(managerUid, status, button = null) {
            if (button?.disabled) return;
            if (button) {
                button.disabled = true;
                button.setAttribute("aria-busy", "true");
            }
            try {
                await this.functions.httpsCallable("setFranchiseManagerStatus")({ managerUid, status });
                this.showNotice(status === "active" ? "Franchise manager access enabled." : "Franchise manager access disabled.", "success");
            } catch (error) {
                console.error("Franchise manager access update failed.", error);
                this.showNotice(error.message || "Could not update franchise manager access.", "error");
            } finally {
                if (button?.isConnected) {
                    button.disabled = false;
                    button.removeAttribute("aria-busy");
                }
            }
        }

        async removeManagerAccount(managerUid, button) {
            const manager = this.franchiseManagers.find(item => item.id === managerUid);
            if (!manager || button.disabled) return;
            const label = manager.displayName || manager.email || "this manager";
            if (!window.confirm(
                `Remove ${label}'s franchise access? This removes the manager profile and immediately blocks franchise access. Their Firebase sign-in account is kept and can be assigned again later.`
            )) return;
            button.disabled = true;
            button.setAttribute("aria-busy", "true");
            button.textContent = "Removing…";
            try {
                await this.functions.httpsCallable("removeFranchiseManagerAccount")({ managerUid });
                this.showNotice("Franchise manager access removed. Their sign-in account was kept.", "success");
            } catch (error) {
                console.error("Franchise manager access removal failed.", error);
                this.showNotice(error.message || "Could not remove franchise manager access.", "error");
            } finally {
                if (button.isConnected) {
                    button.disabled = false;
                    button.removeAttribute("aria-busy");
                    button.textContent = "Remove access";
                }
            }
        }

        setLocation(locationId) {
            if (!this.locations.some(location => location.id === locationId)) return;
            this.selectedLocationId = locationId;
            localStorage.setItem("naturaLocalLocation", locationId);
            this.bindLocationListeners();
            this.renderAll();
        }

        bindLocationListeners() {
            this.unsubscribers.splice(2).forEach(unsubscribe => unsubscribe());
            this.stock = new Map();
            this.sales = [];
            this.movements = [];
            if (!this.selectedLocationId) {
                this.renderAll();
                return;
            }

            const locationRef = this.db.collection("localLocations").doc(this.selectedLocationId);
            this.addListener(locationRef.collection("stock").onSnapshot(snapshot => {
                this.stock = new Map(snapshot.docs.map(doc => [doc.id, doc.data()]));
                this.renderAll();
            }, error => this.showNotice("Could not load location stock: " + error.message, "error")));
            this.addListener(this.db.collection("localSales")
                .where("locationId", "==", this.selectedLocationId)
                .orderBy("createdAt", "desc")
                .limit(100)
                .onSnapshot(snapshot => {
                    this.sales = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
                    this.renderHistory();
                }, error => this.showNotice("Could not load sales history: " + error.message, "error")));
            this.addListener(this.db.collection("localStockMovements")
                .orderBy("createdAt", "desc")
                .limit(100)
                .onSnapshot(snapshot => {
                    this.movements = snapshot.docs
                        .map(doc => ({ id: doc.id, ...doc.data() }))
                        .filter(movement => movement.locationId === this.selectedLocationId);
                    this.renderMovements();
                }, error => this.showNotice("Could not load stock movements: " + error.message, "error")));
        }

        renderLocationOptions() {
            const select = document.getElementById("lb-location");
            select.replaceChildren();
            if (!this.locations.length) {
                select.add(new Option("Add a location to begin", ""));
                select.disabled = true;
                this.renderManagerLocationOptions();
                return;
            }
            select.disabled = false;
            this.locations.forEach(location => {
                select.add(new Option(location.name || "Unnamed location", location.id));
            });
            select.value = this.selectedLocationId;
            this.renderManagerLocationOptions();
        }

        renderAll() {
            const location = this.locations.find(item => item.id === this.selectedLocationId);
            const notice = document.getElementById("lb-notice");
            if (!location) {
                this.showNotice("Add an office, shop, or outlet location before recording sales or stock.", "info");
            } else if (notice.dataset.kind === "info" &&
                notice.textContent.startsWith("Add an office")) {
                this.showNotice("");
            }
            this.renderProducts();
            this.renderCart();
            this.renderStock();
            this.renderCatalog();
            this.renderHistory();
            this.renderMovements();
        }

        setView(view) {
            this.activeView = view;
            document.querySelectorAll("#localBusinessApp [data-view]").forEach(button => {
                button.setAttribute("aria-selected", String(button.dataset.view === view));
            });
            document.querySelectorAll("#localBusinessApp [data-panel]").forEach(panel => {
                panel.classList.toggle("is-active", panel.dataset.panel === view);
            });
            if (view === "history") this.renderHistory();
        }

        showNotice(message, kind) {
            const notice = document.getElementById("lb-notice");
            notice.textContent = message || "";
            if (message) notice.dataset.kind = kind || "info";
            else notice.removeAttribute("data-kind");
        }

        updateConnectionStatus() {
            if (!navigator.onLine) {
                this.showNotice("You are offline. Bills and stock changes are not queued; reconnect before saving.", "error");
            } else if (document.getElementById("lb-notice").textContent.startsWith("You are offline")) {
                this.showNotice("Connection restored. Live location stock and sales are updating.", "success");
            }
            this.renderCart();
        }

        stockBalance(productId) {
            const balance = this.stock.get(productId)?.balance;
            return Number.isSafeInteger(balance) && balance >= 0 ? balance : 0;
        }

        renderProducts() {
            const grid = document.getElementById("lb-billing-products");
            grid.replaceChildren();
            if (!this.products.length) {
                grid.append(element("div", "lb-empty", "No local products yet. Add them in Local Products."));
                return;
            }
            this.products.forEach(product => {
                const button = element("button", "lb-product-card");
                button.type = "button";
                button.dataset.addProduct = product.id;
                const content = element("div", "lb-product-card-content");
                content.append(
                    element("strong", "", product.name || "Product"),
                    element("span", "", product.packSize || "Pack size not set"),
                    element("span", "lb-price", money(product.pricePaise)),
                    element("span", "lb-stock-badge", `Stock here: ${this.stockBalance(product.id)}`)
                );
                button.append(makePhoto(product.photoUrl, ""), content);
                button.disabled = !this.selectedLocationId ||
                    this.stockBalance(product.id) < 1 ||
                    Boolean(this.pendingSale);
                grid.append(button);
            });
        }

        addToCart(productId) {
            if (!this.selectedLocationId) {
                this.showNotice("Select a location before billing.", "error");
                return;
            }
            const product = this.products.find(item => item.id === productId);
            if (!product) return;
            const nextQuantity = (this.cart.get(productId) || 0) + 1;
            if (nextQuantity > this.stockBalance(productId)) {
                this.showNotice(`Only ${this.stockBalance(productId)} unit(s) are currently shown in stock here.`, "error");
                return;
            }
            this.cart.set(productId, nextQuantity);
            this.showNotice("");
            this.renderCart();
        }

        changeCartQuantity(productId, action) {
            const quantity = this.cart.get(productId) || 0;
            if (action === "remove" || (action === "decrease" && quantity <= 1)) {
                this.cart.delete(productId);
            } else if (action === "increase") {
                if (quantity >= this.stockBalance(productId)) {
                    this.showNotice(`Only ${this.stockBalance(productId)} unit(s) are currently shown in stock here.`, "error");
                    return;
                }
                this.cart.set(productId, quantity + 1);
            } else if (action === "decrease") {
                this.cart.set(productId, quantity - 1);
            }
            this.renderCart();
        }

        renderCart() {
            const cart = document.getElementById("lb-cart");
            cart.replaceChildren();
            let totalPaise = 0;
            if (!this.cart.size) {
                cart.className = "lb-cart-empty";
                cart.textContent = "Tap products to start a bill.";
            } else {
                cart.className = "";
                this.cart.forEach((quantity, productId) => {
                    const product = this.products.find(item => item.id === productId);
                    if (!product) return;
                    const lineTotal = (Number(product.pricePaise) || 0) * quantity;
                    totalPaise += lineTotal;
                    const row = element("div", "lb-bill-row");
                    const name = element("div", "lb-bill-name");
                    name.append(
                        element("strong", "", product.name || "Product"),
                        element("small", "", `${product.packSize || ""} · ${money(product.pricePaise)} each`)
                    );
                    const controls = element("div", "lb-quantity-controls");
                    const less = element("button", "lb-secondary", "−");
                    less.type = "button";
                    less.setAttribute("aria-label", `Decrease ${product.name}`);
                    less.dataset.cartAction = "decrease";
                    less.dataset.productId = productId;
                    const count = element("strong", "", String(quantity));
                    const more = element("button", "lb-secondary", "+");
                    more.type = "button";
                    more.setAttribute("aria-label", `Increase ${product.name}`);
                    more.dataset.cartAction = "increase";
                    more.dataset.productId = productId;
                    const remove = element("button", "lb-danger", "×");
                    remove.type = "button";
                    remove.setAttribute("aria-label", `Remove ${product.name}`);
                    remove.dataset.cartAction = "remove";
                    remove.dataset.productId = productId;
                    less.disabled = Boolean(this.pendingSale);
                    more.disabled = Boolean(this.pendingSale);
                    remove.disabled = Boolean(this.pendingSale);
                    controls.append(less, count, more, remove);
                    row.append(name, controls);
                    cart.append(row);
                });
            }
            document.getElementById("lb-total").textContent = money(totalPaise);
            const finish = document.getElementById("lb-finish");
            finish.disabled = !this.cart.size ||
                !this.selectedLocationId ||
                !navigator.onLine ||
                this.saleRequestInFlight ||
                (Boolean(this.pendingSale) && !this.pendingSaleRetryAllowed);
            finish.textContent = this.pendingSale ? "Retry Same Bill" : "Finish Bill";
            const checkStatus = document.getElementById("lb-check-status");
            checkStatus.hidden = !this.pendingSale;
            checkStatus.disabled = this.saleRequestInFlight || this.statusRequestInFlight || !navigator.onLine;
            ["lb-payment", "lb-customer", "lb-notes"].forEach(id => {
                document.getElementById(id).disabled = Boolean(this.pendingSale);
            });
            this.renderPaymentOptions();
            document.getElementById("lb-location").disabled = Boolean(this.pendingSale) || !this.locations.length;
        }

        renderPaymentOptions() {
            const selectedMethod = document.getElementById("lb-payment").value;
            const disabled = Boolean(this.pendingSale);
            document.querySelectorAll("#lb-payment-options [data-method]").forEach(button => {
                button.setAttribute("aria-pressed", String(button.dataset.method === selectedMethod));
                button.disabled = disabled;
            });
        }

        async finishSale() {
            if (!navigator.onLine || !this.cart.size || !this.selectedLocationId) {
                this.updateConnectionStatus();
                return;
            }
            const button = document.getElementById("lb-finish");
            if (button.disabled) return;
            const isRetry = Boolean(this.pendingSale);
            if (this.pendingSale && !this.pendingSaleRetryAllowed) return;
            if (!this.pendingSale) {
                this.pendingSale = {
                    saleId: this.db.collection("localSales").doc().id,
                    payload: {
                        locationId: this.selectedLocationId,
                        items: [...this.cart.entries()].map(([productId, quantity]) => ({ productId, quantity })),
                        paymentMethod: document.getElementById("lb-payment").value,
                        customerName: document.getElementById("lb-customer").value.trim(),
                        notes: document.getElementById("lb-notes").value.trim()
                    }
                };
            }
            this.pendingSaleRetryAllowed = false;
            this.saleRequestInFlight = true;
            this.renderCart();
            button.disabled = true;
            button.textContent = "Saving bill…";
            this.showNotice(isRetry
                ? "Retrying the same bill safely…"
                : "Saving bill and deducting stock together…", "info");

            try {
                const result = await this.functions.httpsCallable("completeLocalSale")({
                    ...this.pendingSale.payload,
                    saleId: this.pendingSale.saleId
                });
                this.completeSale(result.data);
            } catch (error) {
                console.error("Local bill save failed; checking its server status.", error);
                await this.resolveSaleFailure(this.pendingSale.saleId, error);
            } finally {
                this.saleRequestInFlight = false;
                button.textContent = "Finish Bill";
                this.renderCart();
            }
        }

        async resolveSaleFailure(saleId, error) {
            try {
                const snapshot = await this.db.collection("localSales").doc(saleId).get({ source: "server" });
                if (snapshot.exists) {
                    this.completeSale({ saleId, ...snapshot.data(), alreadyRecorded: true });
                    return;
                }
                const definiteFailureCodes = new Set([
                    "functions/failed-precondition",
                    "functions/invalid-argument",
                    "functions/permission-denied",
                    "functions/unauthenticated",
                    "functions/not-found",
                    "functions/already-exists"
                ]);
                if (definiteFailureCodes.has(error?.code)) {
                    this.pendingSale = null;
                    this.pendingSaleRetryAllowed = false;
                    this.renderCart();
                    this.showNotice(`Bill not saved. ${error?.message || "Check the bill and try again."} Your cart is still here.`, "error");
                    return;
                }
                this.pendingSaleRetryAllowed = true;
                const message = error?.message || "The bill was not saved.";
                this.showNotice(`No saved bill was found. ${message} Retry the same bill to avoid duplicate stock deductions.`, "error");
            } catch (statusError) {
                console.error("Could not verify local bill status.", statusError);
                this.pendingSaleRetryAllowed = false;
                this.showNotice("Bill save status is unknown. Keep this bill open and check again when connected; do not start a new bill yet.", "error");
            }
        }

        async checkUncertainSale() {
            if (!this.pendingSale || !navigator.onLine) {
                this.showNotice("Reconnect before checking the bill status.", "error");
                return;
            }
            const checkButton = document.getElementById("lb-check-status");
            this.statusRequestInFlight = true;
            checkButton.disabled = true;
            try {
                const snapshot = await this.db.collection("localSales").doc(this.pendingSale.saleId).get({ source: "server" });
                if (snapshot.exists) {
                    this.completeSale({ saleId: this.pendingSale.saleId, ...snapshot.data(), alreadyRecorded: true });
                } else {
                    this.pendingSaleRetryAllowed = true;
                    this.showNotice("No saved bill was found. Retry the same bill safely; its unique bill ID prevents a second deduction.", "success");
                }
            } catch (error) {
                console.error("Could not verify local bill status.", error);
                this.showNotice("Still unable to confirm whether the bill saved. Keep it open and check again when connected.", "error");
            } finally {
                this.statusRequestInFlight = false;
                checkButton.disabled = false;
                this.renderCart();
            }
        }

        completeSale(sale) {
            if (!sale || !sale.saleId) {
                this.pendingSale = null;
                this.pendingSaleRetryAllowed = false;
                this.showNotice("The bill was saved but the receipt could not be displayed. Check Sales History.", "error");
                return;
            }
            this.pendingSale = null;
            this.pendingSaleRetryAllowed = false;
            this.cart.clear();
            document.getElementById("lb-customer").value = "";
            document.getElementById("lb-notes").value = "";
            this.receiptSale = sale;
            this.renderReceipt(sale, document.getElementById("lb-receipt"));
            document.getElementById("lb-receipt").classList.add("is-visible");
            this.showNotice(`Bill ${sale.billNumber || sale.saleId} saved; stock updated for this location.`, "success");
            this.renderCart();
        }

        renderReceipt(sale, container) {
            container.replaceChildren();
            container.classList.add("is-visible");
            container.append(element("h3", "", "Bill " + (sale.billNumber || sale.saleId)));
            container.append(element("p", "", `${sale.locationName || "Location"} · ${timestampText(sale.createdAt || sale.createdAtMillis)}`));
            (sale.items || []).forEach(item => {
                container.append(element("p", "", `${item.name || "Product"} (${item.packSize || ""}) × ${item.quantity} @ ${money(item.unitPricePaise)} each · ${money(item.lineTotalPaise)}`));
            });
            const payment = element("p", "lb-receipt-payment", "Payment: ");
            payment.append(paymentBadge(sale.paymentMethod));
            container.append(payment);
            container.append(element("p", "", `Total: ${money(sale.totalPaise)}`));
            if (sale.customerName) container.append(element("p", "", "Customer: " + sale.customerName));
            if (sale.notes) container.append(element("p", "", "Notes: " + sale.notes));
        }

        renderStock() {
            const container = document.getElementById("lb-stock-list");
            container.replaceChildren();
            if (!this.selectedLocationId) {
                container.append(element("div", "lb-empty", "Add or select a location to manage stock."));
                return;
            }
            if (!this.products.length) {
                container.append(element("div", "lb-empty", "Add local products before counting stock."));
                return;
            }
            this.products.forEach(product => {
                const row = element("div", "lb-stock-row");
                const summary = element("div");
                summary.append(
                    element("h3", "", product.name || "Product"),
                    element("p", "", `${product.packSize || ""} · Previous balance: ${this.stockBalance(product.id)}`)
                );
                const countLabel = element("label", "lb-stock-action", "Morning physical count");
                const countInput = element("input");
                countInput.type = "number";
                countInput.min = "0";
                countInput.step = "1";
                const countOperation = this.pendingStockMovements.get(this.stockOperationKey(product.id, "count"));
                countInput.value = String(countOperation?.quantity ?? this.stockBalance(product.id));
                countInput.dataset.countFor = product.id;
                countInput.disabled = Boolean(countOperation);
                countLabel.append(countInput);
                const receiveLabel = element("label", "lb-stock-action", "Units received");
                const receiveInput = element("input");
                receiveInput.type = "number";
                receiveInput.min = "1";
                receiveInput.step = "1";
                receiveInput.placeholder = "e.g. 5";
                receiveInput.dataset.receiveFor = product.id;
                const receivedOperation = this.pendingStockMovements.get(this.stockOperationKey(product.id, "received"));
                receiveInput.value = receivedOperation ? String(receivedOperation.quantity) : "";
                receiveInput.disabled = Boolean(receivedOperation);
                receiveLabel.append(receiveInput);
                const actions = element("div", "lb-stock-actions");
                const countButton = element("button", "", countOperation ? "Retry same count" : "Save count");
                countButton.type = "button";
                countButton.dataset.stockAction = "count";
                countButton.dataset.productId = product.id;
                countButton.disabled = Boolean(countOperation?.inFlight);
                const receiveButton = element("button", "lb-secondary", receivedOperation ? "Retry same receipt" : "Add received");
                receiveButton.type = "button";
                receiveButton.dataset.stockAction = "received";
                receiveButton.dataset.productId = product.id;
                receiveButton.disabled = Boolean(receivedOperation?.inFlight);
                actions.append(countButton, receiveButton);
                row.append(summary, countLabel, receiveLabel, actions);
                container.append(row);
            });
        }

        async updateStock(productId, type) {
            if (!navigator.onLine) {
                this.updateConnectionStatus();
                return;
            }
            const key = this.stockOperationKey(productId, type);
            let operation = this.pendingStockMovements.get(key);
            if (!operation) {
                const selector = type === "count" ? `[data-count-for="${productId}"]` : `[data-receive-for="${productId}"]`;
                const input = document.querySelector(selector);
                const quantity = Number(input?.value);
                if (!Number.isSafeInteger(quantity) || quantity < 0 || (type === "received" && quantity < 1)) {
                    this.showNotice("Enter a valid whole-number quantity.", "error");
                    return;
                }
                operation = {
                    movementId: this.db.collection("localStockMovements").doc().id,
                    quantity,
                    inFlight: false
                };
                this.pendingStockMovements.set(key, operation);
            }
            if (operation.inFlight) return;
            operation.inFlight = true;
            this.renderStock();
            try {
                await this.functions.httpsCallable("recordLocalStockMovement")({
                    movementId: operation.movementId,
                    locationId: this.selectedLocationId,
                    productId,
                    type,
                    quantity: operation.quantity
                });
                this.pendingStockMovements.delete(key);
                this.showNotice(type === "count" ? "Physical count saved and balance adjusted." : "Received stock added to this location.", "success");
            } catch (error) {
                console.error("Local stock movement failed.", error);
                if (String(error?.code || "").startsWith("functions/") &&
                    !["functions/unavailable", "functions/deadline-exceeded", "functions/internal", "functions/unknown"].includes(error.code)) {
                    this.pendingStockMovements.delete(key);
                    this.showNotice(error.message || "Stock change could not be saved.", "error");
                } else {
                    this.showNotice("Could not confirm this stock change. Press the retry button to safely repeat the same operation.", "error");
                }
            } finally {
                operation.inFlight = false;
                this.renderStock();
            }
        }

        stockOperationKey(productId, type) {
            return `${this.selectedLocationId}:${productId}:${type}`;
        }

        renderMovements() {
            const container = document.getElementById("lb-movements");
            if (!container) return;
            container.replaceChildren();
            if (!this.movements.length) {
                container.append(element("div", "lb-empty", "No stock movements recorded for this location."));
                return;
            }
            this.movements.forEach(movement => {
                const movementClass = movement.type === "sale" ? "lb-movement-sale" :
                    movement.type === "received" ? "lb-movement-received" : "lb-movement-other";
                const row = element("div", `lb-movement ${movementClass}`);
                const type = movement.type === "count" ? "Morning count" :
                    movement.type === "received" ? "Stock received" :
                        movement.type === "sale" ? `Sale ${movement.billNumber || ""}` : "Stock adjustment";
                const staff = movement.staffEmail || "Staff";
                const deltaClass = movement.quantityDelta < 0 ? "negative" :
                    movement.quantityDelta > 0 ? "positive" : "neutral";
                row.append(
                    element("span", "", `${type}: ${movement.productName || movement.productId} · ${staff} · ${timestampText(movement.createdAt)}`),
                    element("strong", `lb-movement-delta ${deltaClass}`, `${movement.quantityDelta > 0 ? "+" : ""}${movement.quantityDelta} → ${movement.newBalance}`)
                );
                container.append(row);
            });
        }

        renderCatalog() {
            const container = document.getElementById("lb-catalog-list");
            container.replaceChildren();
            if (!this.products.length) {
                container.append(element("div", "lb-empty", "No local products yet."));
                return;
            }
            this.products.forEach(product => {
                const row = element("div", "lb-catalog-card");
                const content = element("div");
                content.append(
                    element("h3", "", product.name || "Product"),
                    element("p", "", `${product.packSize || ""} · ${money(product.pricePaise)}`)
                );
                const edit = element("button", "lb-secondary", "Edit");
                edit.type = "button";
                edit.dataset.editProduct = product.id;
                row.append(makePhoto(product.photoUrl, ""), content, edit);
                container.append(row);
            });
        }

        previewProductPhoto(file) {
            if (this.productPhotoObjectUrl) {
                URL.revokeObjectURL(this.productPhotoObjectUrl);
                this.productPhotoObjectUrl = null;
            }
            const existingPhotoUrl = this.products.find(product => product.id === this.editingProductId)?.photoUrl;
            const imageUrl = file ? URL.createObjectURL(file) : existingPhotoUrl || "";
            const preview = document.getElementById("lb-product-photo-preview");
            const image = document.getElementById("lb-product-photo-preview-image");
            const name = document.getElementById("lb-product-photo-preview-name");
            if (!imageUrl) {
                image.removeAttribute("src");
                name.textContent = "";
                preview.hidden = true;
                return;
            }
            if (file) this.productPhotoObjectUrl = imageUrl;
            image.src = imageUrl;
            image.onerror = () => {
                preview.hidden = true;
                this.showNotice("Could not display this product photo. Choose another image.", "error");
            };
            name.textContent = file?.name || "Current product image";
            preview.hidden = false;
        }

        editProduct(productId) {
            const product = this.products.find(item => item.id === productId);
            if (!product) return;
            this.editingProductId = productId;
            document.getElementById("lb-product-name").value = product.name || "";
            document.getElementById("lb-product-pack").value = product.packSize || "";
            document.getElementById("lb-product-price").value = (Number(product.pricePaise) / 100).toFixed(2);
            document.getElementById("lb-product-photo").value = "";
            this.previewProductPhoto(null);
            document.getElementById("lb-product-form-title").textContent = "Edit local product";
            document.getElementById("lb-product-save").textContent = "Save changes";
            document.getElementById("lb-product-cancel").hidden = false;
            document.getElementById("lb-product-name").focus();
        }

        resetProductForm() {
            this.editingProductId = null;
            document.getElementById("lb-product-form").reset();
            this.previewProductPhoto(null);
            document.getElementById("lb-product-form-title").textContent = "Add a local product";
            document.getElementById("lb-product-save").textContent = "Save product";
            document.getElementById("lb-product-cancel").hidden = true;
        }

        async saveProduct() {
            if (!navigator.onLine) {
                this.updateConnectionStatus();
                return;
            }
            const name = document.getElementById("lb-product-name").value.trim();
            const packSize = document.getElementById("lb-product-pack").value.trim();
            const price = Number(document.getElementById("lb-product-price").value);
            const pricePaise = Math.round(price * 100);
            const file = document.getElementById("lb-product-photo").files[0];
            const existingPhotoUrl = this.products.find(product => product.id === this.editingProductId)?.photoUrl;
            if (!name || !packSize || !Number.isSafeInteger(pricePaise) || pricePaise < 0) {
                this.showNotice("Enter a product name, pack size, and valid price.", "error");
                return;
            }
            if (!file && !existingPhotoUrl) {
                this.showNotice("Choose a product photo before saving this new product.", "error");
                return;
            }
            if (file && (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024)) {
                this.showNotice("Choose a JPEG, PNG, or WebP photo up to 5 MB.", "error");
                return;
            }
            const saveButton = document.getElementById("lb-product-save");
            saveButton.disabled = true;
            let photoUrl = this.products.find(product => product.id === this.editingProductId)?.photoUrl || "";
            let photoPath = this.products.find(product => product.id === this.editingProductId)?.photoPath || "";
            const productId = this.editingProductId || this.db.collection("localProducts").doc().id;
            try {
                if (file) {
                    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                    photoPath = `local-products/${productId}/${suffix}`;
                    const imageRef = this.storage.ref(photoPath);
                    await imageRef.put(file, { contentType: file.type });
                    photoUrl = await imageRef.getDownloadURL();
                }
                const productRef = this.db.collection("localProducts").doc(productId);
                const product = {
                    name,
                    packSize,
                    pricePaise,
                    photoUrl,
                    photoPath,
                    active: true,
                    updatedAt: firebase.firestore.FieldValue.serverTimestamp()
                };
                if (!this.editingProductId) {
                    product.createdAt = firebase.firestore.FieldValue.serverTimestamp();
                }
                await productRef.set(product, { merge: true });
                this.resetProductForm();
                this.showNotice("Local product saved.", "success");
            } catch (error) {
                console.error("Local product could not be saved.", error);
                this.showNotice(error.message || "Local product could not be saved.", "error");
            } finally {
                saveButton.disabled = false;
            }
        }

        async addLocation() {
            const nameInput = document.getElementById("lb-location-name");
            const name = nameInput.value.trim();
            if (!name || this.locationCreationInFlight) return;
            const normalizedName = name.toLocaleLowerCase();
            if (this.allLocations.some(location => String(location.name || "").trim().toLocaleLowerCase() === normalizedName)) {
                const error = document.getElementById("lb-location-error");
                error.textContent = "A location with this name already exists. Choose it from the location list or use a different name.";
                error.hidden = false;
                nameInput.focus();
                return;
            }
            const button = document.querySelector("#lb-location-form button[type='submit']");
            button.disabled = true;
            button.setAttribute("aria-busy", "true");
            button.textContent = "Saving location…";
            this.locationCreationInFlight = true;
            try {
                const ref = this.db.collection("localLocations").doc();
                await ref.set({
                    name,
                    nameLowercase: normalizedName,
                    active: true,
                    createdAt: firebase.firestore.FieldValue.serverTimestamp(),
                    createdBy: this.user?.uid || ""
                });
                const location = { id: ref.id, name, nameLowercase: normalizedName, active: true };
                this.allLocations.push(location);
                this.locations.push(location);
                this.allLocations.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
                this.locations.sort((a, b) => String(a.name || "").localeCompare(String(b.name || "")));
                document.getElementById("lb-location-dialog").close();
                nameInput.value = "";
                this.selectedLocationId = ref.id;
                localStorage.setItem("naturaLocalLocation", ref.id);
                this.renderLocationOptions();
                this.bindLocationListeners();
                this.renderAll();
                this.showNotice(`${name} added as a stock location.`, "success");
            } catch (error) {
                console.error("Location could not be saved:", error.code || "unknown");
                const inlineError = document.getElementById("lb-location-error");
                inlineError.textContent = "Location could not be saved. Check the details and try again.";
                inlineError.hidden = false;
            } finally {
                this.locationCreationInFlight = false;
                button.disabled = false;
                button.removeAttribute("aria-busy");
                button.textContent = "Add location";
            }
        }

        renderHistory() {
            const container = document.getElementById("lb-history-list");
            if (!container) return;
            container.replaceChildren();
            if (!this.selectedLocationId) {
                container.append(element("div", "lb-empty", "Add or select a location to view sales."));
                return;
            }
            if (!this.sales.length) {
                container.append(element("div", "lb-empty", "No local bills recorded at this location yet."));
                return;
            }
            this.sales.forEach(sale => {
                const card = element("div", "lb-history-card");
                card.dataset.saleId = sale.id;
                const header = element("div", "lb-history-header");
                header.append(
                    element("h3", "", sale.billNumber || sale.id),
                    element("strong", "", money(sale.totalPaise))
                );
                const metadata = element("div", "lb-history-meta");
                metadata.append(
                    element("span", "", timestampText(sale.createdAt || sale.createdAtMillis)),
                    element("span", "", `${sale.items?.length || 0} product line(s)`),
                    paymentBadge(sale.paymentMethod)
                );
                card.append(header, metadata);
                container.append(card);
            });
        }

        showHistoryReceipt(saleId) {
            const sale = this.sales.find(item => item.id === saleId);
            if (!sale) return;
            this.renderReceipt({ ...sale, saleId }, document.getElementById("lb-history-receipt"));
        }

        cleanup() {
            this.unsubscribers.forEach(unsubscribe => unsubscribe());
            this.unsubscribers = [];
            window.removeEventListener("online", this.onOnline);
            window.removeEventListener("offline", this.onOffline);
            document.getElementById("sidebar")?.removeEventListener("click", this.onDashboardNavigation, true);
            window.removeEventListener("beforeunload", this.onBeforeUnload);
        }
    }

    window.LocalBusinessManager = LocalBusinessManager;
    window.localBusinessManager = new LocalBusinessManager();
})();
