(() => {
  const ROOT_ID = "localBusinessAdmin";
  const PERMISSIONS = [
    ["canSell", "Record sales"],
    ["canViewStock", "View stock"],
    ["canManageStock", "Adjust stock"],
    ["canViewSales", "View sales"],
    ["canViewReports", "View reports"],
    ["canManageProducts", "Manage products"]
  ];
  const DEFAULT_MANAGER_PERMISSIONS = {
    canSell: true,
    canViewStock: true,
    canManageStock: true,
    canViewSales: true,
    canViewReports: true,
    canManageProducts: false
  };

  const isMainOfficeLocation = location =>
    location?.locationType === "mainOffice" ||
    String(location?.name || "").trim().toLowerCase() === "main office";
  const isFranchiseStoreLocation = location =>
    Boolean(location) &&
    !isMainOfficeLocation(location) &&
    (location?.locationType === undefined ||
      location?.locationType === null ||
      location?.locationType === "franchiseStore");

  const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
  const validateManagerPassword = (password, required = false) => {
    if (password === "" && !required) return;
    if (typeof password !== "string" || password.length < 12 || password.length > 128 || !/[A-Z]/.test(password)) {
      throw new Error("Manager passwords must be 12-128 characters and include at least one uppercase letter.");
    }
  };
  const formatMoney = paise => new Intl.NumberFormat("en-IN", {
    style: "currency", currency: "INR", maximumFractionDigits: 2
  }).format((Number(paise) || 0) / 100);
  const toPaise = value => {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0 || amount > 1000000000) {
      throw new Error("Enter a valid non-negative price.");
    }
    return Math.round(amount * 100);
  };
  const dateValue = value => {
    if (!value) return null;
    if (typeof value.toDate === "function") return value.toDate();
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  };
  const formatDate = value => {
    const date = dateValue(value);
    return date ? new Intl.DateTimeFormat("en-IN", {
      dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata"
    }).format(date) : "-";
  };
  const makeId = () => crypto.randomUUID().replace(/-/g, "");
  const dateKeyInKolkata = () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  const csvCell = value => `"${String(value ?? "").replace(/"/g, '""')}"`;
  const moneyValue = paise => (Number(paise) || 0) / 100;
  const istRange = (startKey, endKey) => {
    const parse = key => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error("Choose a valid start and end date.");
      const [year, month, day] = key.split("-").map(Number);
      const utc = Date.UTC(year, month - 1, day);
      if (new Date(utc).toISOString().slice(0, 10) !== key) throw new Error("Choose a valid start and end date.");
      return utc - 330 * 60 * 1000;
    };
    const start = parse(startKey);
    const end = parse(endKey);
    if (start > end) throw new Error("The start date must be on or before the end date.");
    return {
      start: new Date(start),
      end: new Date(end + 24 * 60 * 60 * 1000)
    };
  };

  class LocalBusinessAdmin {
    constructor(root) {
      this.root = root;
      this.view = root.querySelector("#lbaView");
      this.activeView = "overview";
      this.selectedLocationId = "";
      this.products = [];
      this.locations = [];
      this.stock = new Map();
      this.sales = [];
      this.movements = [];
      this.transfers = [];
      this.managers = [];
      this.reports = [];
      this.disposers = [];
      this.onClick = event => this.handleClick(event).catch(error => {
        console.error("Local business action failed.", error);
        this.toast(error.message || "That action could not be completed.", true);
      });
      this.onSubmit = event => this.handleSubmit(event);
      this.onKeyDown = event => {
        if (event.key === "Escape" && this.root.querySelector("#lbaOverlay")?.classList.contains("lba-modal")) {
          this.closeModal();
        }
      };
      this.onChange = event => {
        if (event.target.id === "lbaInventoryLocation" || event.target.id === "lbaReportLocation") {
          this.selectedLocationId = event.target.value;
          this.render();
        } else if (event.target.name === "type" && event.target.closest('[data-form="movement"]')) {
          const form = event.target.closest("form");
          const input = form.querySelector('[name="quantity"]');
          const label = form.querySelector('[data-quantity-label]');
          const type = event.target.value;
          const count = type === "count";
          label.textContent = count ? "Counted stock on hand" : type === "damaged" ? "Damaged quantity" : type === "returned" ? "Returned quantity" : "Received quantity";
          input.value = count ? input.dataset.current : "1";
        } else if (event.target.name === "canViewStock" ||
            event.target.name === "canManageStock" ||
            event.target.name === "canManageProducts") {
          const form = event.target.form;
          const viewStock = form.elements.namedItem("canViewStock");
          const manageStock = form.elements.namedItem("canManageStock");
          const manageProducts = form.elements.namedItem("canManageProducts");
          if (event.target.name === "canViewStock" && !event.target.checked &&
              (manageStock.checked || manageProducts.checked)) {
            event.target.checked = true;
            this.toast("Keep View stock enabled to manage stock or products.", true);
          } else if (event.target.checked && event.target.name !== "canViewStock") {
            viewStock.checked = true;
          }
        }
      };
      this.root.addEventListener("click", this.onClick);
      this.root.addEventListener("submit", this.onSubmit);
      this.root.addEventListener("change", this.onChange);
      this.root.addEventListener("keydown", this.onKeyDown);
      this.disposers.push(() => this.root.removeEventListener("click", this.onClick));
      this.disposers.push(() => this.root.removeEventListener("submit", this.onSubmit));
      this.disposers.push(() => this.root.removeEventListener("change", this.onChange));
      this.disposers.push(() => this.root.removeEventListener("keydown", this.onKeyDown));
      this.load();
    }

    async load() {
      this.view.setAttribute("aria-busy", "true");
      try {
        if (!window.careerFunctions || !window.db) {
          const localFile = window.location.protocol === "file:";
          const localHost = ["localhost", "127.0.0.1"].includes(window.location.hostname);
          const dashboardUrl = localHost ? "dashboard.html?emulator=1" : "dashboard.html";
          this.view.innerHTML = `<section class="lba-card"><div class="lba-overline">Admin sign-in required</div>
            <h2>This workspace opens inside the dashboard</h2>
            <p class="lba-muted">${localFile
              ? "Open the project through a local HTTP server, sign in as an administrator, then choose Local Business from the dashboard."
              : "Sign in as an administrator in the dashboard, then choose Local Business from its navigation."}</p>
            ${localFile ? "" : `<a class="lba-button lba-primary" href="${dashboardUrl}">Open dashboard</a>`}
          </section>`;
          return;
        }
        await window.careerFunctions.httpsCallable("checkAdminAccess")();
        const db = window.db;
        const results = await Promise.all([
          db.collection("localProducts").get(),
          db.collection("localLocations").get(),
          db.collection("localSales").orderBy("createdAt", "desc").limit(150).get(),
          db.collection("localStockMovements").orderBy("createdAt", "desc").limit(150).get(),
          db.collection("localStockTransfers").orderBy("createdAt", "desc").limit(100).get(),
          db.collection("franchiseManagers").get(),
          db.collection("localDailyReports").orderBy("generatedAt", "desc").limit(60).get()
        ]);
        this.locations = results[1].docs.map(doc => ({ id: doc.id, ...doc.data() }));
        this.sales = results[2].docs.map(doc => ({ id: doc.id, ...doc.data() }));
        this.movements = results[3].docs.map(doc => ({ id: doc.id, ...doc.data() }));
        this.transfers = results[4].docs.map(doc => ({ id: doc.id, ...doc.data() }));
        this.managers = results[5].docs.map(doc => ({ id: doc.id, ...doc.data() }));
        this.reports = results[6].docs.map(doc => ({ id: doc.id, ...doc.data() }));
        const [stockResults, locationProductResults] = await Promise.all([
          Promise.all(this.locations.map(location =>
            db.collection("localLocations").doc(location.id).collection("stock").get()
          )),
          Promise.all(this.locations.map(location =>
            db.collection("localLocations").doc(location.id).collection("products").get()
          ))
        ]);
        this.stock = new Map(this.locations.map((location, index) => [
          location.id,
          new Map(stockResults[index].docs.map(doc => [doc.id, doc.data()]))
        ]));
        const productById = new Map(results[0].docs.map(doc => [doc.id, {
          id: doc.id, ...doc.data(), assignedLocationIds: Array.isArray(doc.data().assignedLocationIds)
            ? doc.data().assignedLocationIds.slice()
            : []
        }]));
        locationProductResults.forEach((snapshot, index) => snapshot.docs.forEach(doc => {
          const current = productById.get(doc.id);
          if (current) {
            if (!Array.isArray(results[0].docs.find(item => item.id === doc.id)?.data().assignedLocationIds) &&
                doc.data().active !== false && !current.assignedLocationIds.includes(this.locations[index].id)) {
              current.assignedLocationIds.push(this.locations[index].id);
            }
          } else {
            productById.set(doc.id, {
              id: doc.id,
              ...doc.data(),
              assignedLocationIds: doc.data().active === false ? [] : [this.locations[index].id]
            });
          }
        }));
        this.products = [...productById.values()];
        if (!this.locations.some(location => location.id === this.selectedLocationId && location.active !== false)) {
          this.selectedLocationId = "";
        }
        this.render();
      } catch (error) {
        console.error("Could not load local business administration data.", error);
        this.view.innerHTML = `<div class="lba-alert">Local business data could not be loaded. Verify administrator access and try again.</div>`;
        this.toast(error.message || "Could not load local business data.", true);
      } finally {
        this.view.setAttribute("aria-busy", "false");
      }
    }

    cleanup() {
      this.disposers.forEach(dispose => dispose());
      clearTimeout(this.toastTimer);
      this.closeModal();
    }

    render() {
      this.root.querySelectorAll("[data-view]").forEach(button => {
        if (button.dataset.view === this.activeView) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
      });
      const views = {
        overview: () => this.renderOverview(),
        inventory: () => this.renderInventory(),
        reports: () => this.renderReports(),
        team: () => this.renderTeam(),
        settings: () => this.renderSettings()
      };
      this.view.innerHTML = views[this.activeView]();
    }

    locationOptions(selected = "", includeInactive = false, franchiseStoresOnly = false) {
      const locations = this.locations.filter(location =>
        (includeInactive || location.active !== false) &&
        (!franchiseStoresOnly || isFranchiseStoreLocation(location))
      );
      return `<option value="">Choose a location</option>${locations.map(location =>
        `<option value="${escapeHtml(location.id)}" ${location.id === selected ? "selected" : ""}>${escapeHtml(location.name || "Unnamed location")}${isMainOfficeLocation(location) ? " (admin-only)" : ""}${location.active === false ? " (inactive)" : ""}</option>`
      ).join("")}`;
    }

    productOptions(selected = "") {
      return `<option value="">Choose a product</option>${this.products.filter(product => product.active !== false)
        .map(product => `<option value="${escapeHtml(product.id)}" ${product.id === selected ? "selected" : ""}>${escapeHtml(product.name)} | ${escapeHtml(product.packSize || "")}</option>`).join("")}`;
    }

    renderOverview() {
      const activeLocations = this.locations.filter(location => location.active !== false).length;
      const activeProducts = this.products.filter(product => product.active !== false).length;
      const activeManagers = this.managers.filter(manager => manager.status === "active").length;
      const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
      const todaysSales = this.sales.filter(sale => {
        const date = dateValue(sale.createdAt);
        return date && date.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }) === today;
      });
      const revenue = todaysSales.reduce((sum, sale) => sum + (sale.totalPaise || 0), 0);
      const latestSales = this.sales.slice(0, 6);
      return `<div class="lba-grid">
        <div class="lba-stat lba-col-3"><span>Active locations</span><strong>${activeLocations}</strong></div>
        <div class="lba-stat lba-col-3"><span>Active products</span><strong>${activeProducts}</strong></div>
        <div class="lba-stat lba-col-3"><span>Sales today | IST</span><strong>${todaysSales.length}</strong></div>
        <div class="lba-stat lba-col-3"><span>Collected today</span><strong>${formatMoney(revenue)}</strong></div>
        <section class="lba-card lba-col-8"><h2>Recent sales</h2>${latestSales.length ? this.salesTable(latestSales) : this.empty("No local sales have been recorded yet.")}</section>
        <section class="lba-card lba-col-4"><h2>Quick status</h2>
          <p><strong>${this.managers.length}</strong> team accounts <span class="lba-muted">(${activeManagers} active)</span></p>
          <p><strong>${this.transfers.filter(item => item.status === "pending" || item.status === "dispatched").length}</strong> transfers need attention</p>
          <p><strong>${this.reports.length}</strong> daily reports saved</p>
          <div class="lba-inline"><button class="lba-button lba-secondary" data-view="inventory">Review inventory</button><button class="lba-button lba-secondary" data-view="reports">Download reports</button></div>
        </section>
      </div>`;
    }

    renderProducts() {
      const rows = this.products.slice().sort((a, b) => String(a.name).localeCompare(String(b.name))).map(product => {
        const assigned = (product.assignedLocationIds || []).map(id => this.locations.find(location => location.id === id)?.name || id).join(", ");
        const photo = product.photoUrl
          ? `<img class="lba-product-photo" src="${escapeHtml(product.photoUrl)}" alt="${escapeHtml(product.name || "Product")}">`
          : `<span class="lba-product-photo" aria-hidden="true"></span>`;
        return `<tr><td><div class="lba-inline">${photo}<div><strong>${escapeHtml(product.name || "Unnamed")}</strong><div class="lba-muted">${escapeHtml(product.shortName || product.sku || "")}</div></div></div></td>
          <td>${escapeHtml(product.sku || "-")}</td><td>${escapeHtml(product.packSize || "-")}</td><td>${formatMoney(product.pricePaise)}</td>
          <td>${product.mrpPaise ? formatMoney(product.mrpPaise) : "-"}</td><td>${product.taxRateBps === undefined ? "Location default" : `${(product.taxRateBps / 100).toFixed(2)}%`}</td><td>${escapeHtml(product.category || "-")}</td>
          <td>${escapeHtml(assigned || "Not assigned")}</td><td><span class="lba-badge ${product.active === false ? "off" : ""}">${product.active === false ? "Inactive" : "Active"}</span></td>
          <td><div class="lba-inline"><button class="lba-button lba-secondary" data-action="edit-product" data-id="${escapeHtml(product.id)}">Edit</button>
          ${product.active === false ? "" : `<button class="lba-button lba-danger" data-action="archive-product" data-id="${escapeHtml(product.id)}">Deactivate</button>`}</div></td></tr>`;
      }).join("");
      return `<div class="lba-inline" style="justify-content:space-between;margin-bottom:14px"><div><h2 style="margin:0">Product catalog</h2><span class="lba-muted">Product history is preserved when a product is deactivated.</span></div><button class="lba-button lba-primary" data-action="add-product"><i class="fas fa-plus"></i> Add product</button></div>
        ${rows ? `<div class="lba-table-wrap"><table><thead><tr><th>Product</th><th>SKU</th><th>Pack</th><th>Sell price</th><th>MRP</th><th>Tax</th><th>Category</th><th>Locations</th><th>Status</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table></div>` : this.empty("Create the first local product to get started.")}`;
    }

    renderInventory() {
      const location = this.locations.find(item => item.id === this.selectedLocationId);
      const locationStock = this.stock.get(location?.id) || new Map();
      const inventoryProducts = location ? this.products.filter(product =>
        (product.assignedLocationIds || []).includes(location.id) ||
        locationStock.has(product.id)
      ) : [];
      const rows = inventoryProducts.map(product => {
        const id = product.id;
        const balance = locationStock.get(id) || { balance: 0 };
        return `<tr><td><strong>${escapeHtml(product.name || balance.productName || id)}</strong><div class="lba-muted">${escapeHtml(product.packSize || "")}</div></td>
          <td>${escapeHtml(product.sku || "-")}</td><td><strong>${Number(balance.balance) || 0}</strong></td>
          <td><button class="lba-button lba-secondary" data-action="adjust-stock" data-id="${escapeHtml(id)}" ${product.active === false ? "disabled" : ""}>Adjust</button></td></tr>`;
      }).join("");
      return `<div class="lba-inline" style="justify-content:space-between;margin-bottom:14px"><div><h2 style="margin:0">Inventory</h2><span class="lba-muted">Manage the product catalog, store stock and transfers in one place.</span></div><div class="lba-field"><label for="lbaInventoryLocation">Location</label><select id="lbaInventoryLocation">${this.locationOptions(this.selectedLocationId)}</select></div></div>
        <section class="lba-card"><h2>Current stock | ${escapeHtml(location?.name || "Select a location")}</h2>
          ${rows ? `<div class="lba-table-wrap"><table><thead><tr><th>Product</th><th>SKU</th><th>On hand</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : this.empty("Choose a location to view its inventory.")}</section>
        <section class="lba-card" style="margin-top:14px">${this.renderProducts()}</section>
        <section class="lba-card" style="margin-top:14px">${this.renderTransfers()}</section>`;
    }

    renderTransfers() {
      const rows = this.transfers.map(transfer => `<tr><td><strong>${escapeHtml(transfer.reference || transfer.id)}</strong><div class="lba-muted">${formatDate(transfer.createdAt)}</div></td>
        <td>${escapeHtml(transfer.sourceLocationName || "-")} to ${escapeHtml(transfer.destinationLocationName || "-")}</td>
        <td>${(transfer.items || []).map(item => `${escapeHtml(item.name)} x ${item.quantity}`).join("<br>")}</td>
        <td><span class="lba-badge ${transfer.status === "cancelled" ? "off" : ""}">${escapeHtml(transfer.status || "unknown")}</span></td>
        <td>${this.transferActions(transfer)}</td></tr>`).join("");
      return `<div class="lba-inline" style="justify-content:space-between;margin-bottom:14px"><div><h2 style="margin:0">Stock transfers</h2><span class="lba-muted">Dispatch reduces source stock; receipt adds destination stock.</span></div><button class="lba-button lba-primary" data-action="new-transfer"><i class="fas fa-arrow-right-arrow-left"></i> Create transfer</button></div>
        ${rows ? `<div class="lba-table-wrap"><table><thead><tr><th>Reference</th><th>Route</th><th>Items</th><th>Status</th><th>Next action</th></tr></thead><tbody>${rows}</tbody></table></div>` : this.empty("No stock transfers yet.")}`;
    }

    transferActions(transfer) {
      if (transfer.status === "pending") return `<div class="lba-inline"><button class="lba-button lba-primary" data-action="transfer" data-id="${escapeHtml(transfer.id)}" data-transfer-action="dispatch">Dispatch</button><button class="lba-button lba-danger" data-action="transfer" data-id="${escapeHtml(transfer.id)}" data-transfer-action="cancel">Cancel</button></div>`;
      if (transfer.status === "dispatched") return `<button class="lba-button lba-primary" data-action="transfer" data-id="${escapeHtml(transfer.id)}" data-transfer-action="receive">Receive</button>`;
      return `<span class="lba-muted">${transfer.status === "received" ? "Completed" : "-"}</span>`;
    }

    renderReports() {
      const today = dateKeyInKolkata();
      const locationFilter = `<div class="lba-field"><label for="lbaReportLocation">Location</label><select id="lbaReportLocation">${this.locationOptions(this.selectedLocationId, true)}</select></div>`;
      const reports = this.reports.filter(report => !this.selectedLocationId || report.locationId === this.selectedLocationId);
      const rows = reports.map(report => `<tr><td>${escapeHtml(report.date || "-")}</td><td>${escapeHtml(report.locationName || report.locationId || "-")}</td>
        <td>${Number(report.transactionCount) || 0}</td><td>${formatMoney(report.grossRevenuePaise)}</td><td>${formatMoney(report.taxPaise)}</td>
        <td>${formatMoney(report.netRevenuePaise)}</td><td>${Number(report.stockSummary?.discrepancyCount) || 0}</td>
        <td>Revision ${Number(report.revision) || 1}</td><td>${formatDate(report.generatedAt || report.revisedAt)}</td>
        <td><button class="lba-button lba-secondary" data-action="report-history" data-id="${escapeHtml(report.id)}">View history</button></td></tr>`).join("");
      return `<div class="lba-grid">
        <section class="lba-card lba-col-12"><h2>Download history</h2>
          <p class="lba-muted">Exports use India Standard Time and include all records for the selected store and date range.</p>
          <div class="lba-inline" style="align-items:flex-end">
            ${locationFilter}
            <div class="lba-field"><label for="lbaReportStart">From (IST)</label><input id="lbaReportStart" type="date" value="${today}"></div>
            <div class="lba-field"><label for="lbaReportEnd">To (IST)</label><input id="lbaReportEnd" type="date" value="${today}"></div>
            <button class="lba-button lba-primary" data-action="export-sales"><i class="fas fa-file-csv"></i> Download sales</button>
            <button class="lba-button lba-secondary" data-action="export-stock"><i class="fas fa-file-csv"></i> Download stock history</button>
          </div>
        </section>
        <section class="lba-card lba-col-12"><h2>Daily summaries</h2><p class="lba-muted">Previous-day summaries, scheduled at each location's configured IST time.</p>
          ${rows ? `<div class="lba-table-wrap"><table><thead><tr><th>Business date</th><th>Location</th><th>Sales</th><th>Gross</th><th>Tax</th><th>Net</th><th>Stock issues</th><th>Revision</th><th>Generated</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : this.empty("No daily reports have been generated.")}</section>
      </div>`;
    }

    renderTeam() {
      const assignableLocations = this.locations.filter(location =>
        location.active !== false && isFranchiseStoreLocation(location)
      );
      const rows = this.managers.map(manager => {
        const location = this.locations.find(item => item.id === manager.locationId);
        const needsReassignment = !location ||
          location.active === false ||
          !isFranchiseStoreLocation(location);
        return `<tr><td><strong>${escapeHtml(manager.displayName || "Manager")}</strong><div class="lba-muted">${escapeHtml(manager.email || "")}</div></td>
          <td>${escapeHtml(location?.name || manager.locationName || "Unassigned")}${needsReassignment ? ' <span class="lba-badge off">Reassignment required</span>' : ""}</td><td><span class="lba-badge ${manager.status !== "active" || needsReassignment ? "off" : ""}">${needsReassignment ? "Needs reassignment" : escapeHtml(manager.status || "unknown")}</span></td>
          <td><div class="lba-inline">
            <button class="lba-button lba-secondary" data-action="edit-manager" data-id="${escapeHtml(manager.id)}">Edit access</button>
            <button class="lba-button ${manager.status === "active" ? "lba-danger" : "lba-primary"}" data-action="manager-status" data-id="${escapeHtml(manager.id)}" data-status="${manager.status === "active" ? "disabled" : "active"}">${manager.status === "active" ? "Disable" : "Enable"}</button>
            <button class="lba-button lba-danger" data-action="manager-remove" data-id="${escapeHtml(manager.id)}">Remove access</button>
          </div></td></tr>`;
      }).join("");
      return `<div class="lba-inline" style="justify-content:space-between;margin-bottom:14px"><div><h2 style="margin:0">User management</h2><span class="lba-muted">Create the manager login here and assign it to one active Franchise Store. The assignment controls the store they can open in the POS.</span></div><button class="lba-button lba-primary" data-action="new-manager" ${assignableLocations.length ? "" : "disabled"}><i class="fas fa-user-plus"></i> Add manager</button></div>
        ${assignableLocations.length ? "" : '<div class="lba-alert" style="margin-bottom:14px">Create an active Franchise Store in Settings before adding or reassigning manager accounts. Main Office cannot be assigned to managers.</div>'}
        ${rows ? `<div class="lba-table-wrap"><table><thead><tr><th>Manager</th><th>Location</th><th>Status</th><th>Access</th></tr></thead><tbody>${rows}</tbody></table></div>` : this.empty("No manager accounts are provisioned.")}`;
    }

    renderSettings() {
      const rows = this.locations.map(location => {
        const reporting = location.reporting || {};
        return `<tr><td><strong>${escapeHtml(location.name || "Unnamed location")}</strong></td>
          <td><span class="lba-badge ${isMainOfficeLocation(location) ? "off" : ""}">${isMainOfficeLocation(location) ? "Main Office - no manager POS access" : "Franchise Store - manager assignable"}</span></td>
          <td>${escapeHtml(location.address || "-")}</td>
          <td><span class="lba-badge ${location.active === false ? "off" : ""}">${location.active === false ? "Inactive" : "Active"}</span></td>
          <td><span class="lba-badge ${reporting.enabled ? "" : "off"}">${reporting.enabled ? "Enabled" : "Disabled"}</span> <span class="lba-muted">${escapeHtml(reporting.dailyReportTime || "08:00")} IST</span></td>
          <td><div class="lba-inline"><button class="lba-button lba-secondary" data-action="edit-location" data-id="${escapeHtml(location.id)}">Edit location</button>
          <button class="lba-button lba-secondary" data-action="report-settings" data-id="${escapeHtml(location.id)}">Report schedule</button></div></td></tr>`;
      }).join("");
      const currentUser = firebase.auth().currentUser;
      const hasMainOffice = this.locations.some(isMainOfficeLocation);
      return `<div class="lba-grid">
        <section class="lba-card lba-col-12"><h2>Owner / Admin account</h2>
          <p><strong>${escapeHtml(currentUser?.email || "Signed-in administrator")}</strong></p>
          <p class="lba-muted">This account has full access to every tab and location. It is separate from Main Office, which is an inventory location and never an owner or administrator account.</p></section>
        <section class="lba-card lba-col-12"><div class="lba-inline" style="justify-content:space-between"><div><h2>Locations</h2><p class="lba-muted">Choose Franchise Store for every shop that needs a manager login. Then assign that store to the manager under User Management. Main Office is not assignable.</p></div><div class="lba-inline">${hasMainOffice ? "" : '<button class="lba-button lba-secondary" data-action="setup-main-office"><i class="fas fa-building"></i> Set up Main Office</button>'}<button class="lba-button lba-primary" data-action="add-location"><i class="fas fa-plus"></i> Add location</button></div></div>
          ${rows ? `<div class="lba-table-wrap"><table><thead><tr><th>Location</th><th>Role</th><th>Address</th><th>Status</th><th>Daily report</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : this.empty("No locations exist yet. Set up Main Office or add a Franchise Store.")}</section>
        <section class="lba-card lba-col-12"><h2>Daily reporting</h2>
          <p>Reports summarize the previous business day. The schedule uses India Standard Time and checks locations every five minutes. Each run is saved with a revision history; reports do not send per-sale notifications.</p></section>
        <section class="lba-card lba-col-12"><h2>Data boundaries</h2><p class="lba-muted">Local catalog, sales, transfers and reports are separate from online products and orders. Staff access is limited to the assigned location and permissions.</p></section>
      </div>`;
    }

    salesTable(sales) {
      const rows = sales.map(sale => `<tr><td><strong>${escapeHtml(sale.billNumber || sale.id)}</strong><div class="lba-muted">${formatDate(sale.createdAt)}</div></td>
        <td>${escapeHtml(sale.locationName || this.locations.find(item => item.id === sale.locationId)?.name || "-")}</td>
        <td>${(sale.items || []).map(item => `${escapeHtml(item.name)} x ${Number(item.quantity) || 0}`).join("<br>")}</td>
        <td>${escapeHtml((sale.paymentMethod || "-").toUpperCase())}</td><td><strong>${formatMoney(sale.totalPaise)}</strong></td></tr>`).join("");
      return `<div class="lba-table-wrap"><table><thead><tr><th>Bill / time</th><th>Location</th><th>Items</th><th>Payment</th><th>Total</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }

    empty(message) {
      return `<div class="lba-empty">${escapeHtml(message)}</div>`;
    }

    openModal(title, content) {
      const overlay = this.root.querySelector("#lbaOverlay");
      this.modalTrigger = document.activeElement;
      overlay.className = "lba-modal";
      overlay.innerHTML = `<section class="lba-dialog" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}"><header class="lba-dialog-head"><h2>${escapeHtml(title)}</h2><button class="lba-button lba-secondary" type="button" data-action="close-modal" aria-label="Close dialog">X</button></header>${content}</section>`;
      this.originalBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      overlay.querySelector("input,select,button")?.focus();
    }

    closeModal() {
      const overlay = this.root.querySelector("#lbaOverlay");
      if (overlay?.classList.contains("lba-modal")) {
        document.body.style.overflow = this.originalBodyOverflow || "";
        this.originalBodyOverflow = null;
      }
      overlay.className = "lba-hidden";
      overlay.innerHTML = "";
      if (this.modalTrigger?.isConnected) this.modalTrigger.focus();
      this.modalTrigger = null;
    }

    toast(message, error = false) {
      const element = this.root.querySelector("#lbaToast");
      element.textContent = message;
      element.classList.toggle("error", error);
      element.classList.remove("lba-hidden");
      clearTimeout(this.toastTimer);
      this.toastTimer = setTimeout(() => element.classList.add("lba-hidden"), 5000);
    }

    async handleClick(event) {
      const viewButton = event.target.closest("[data-view]");
      if (viewButton && this.root.contains(viewButton)) {
        this.activeView = viewButton.dataset.view;
        this.render();
        return;
      }
      if (event.target === this.root.querySelector("#lbaOverlay")) return this.closeModal();
      const button = event.target.closest("[data-action]");
      if (!button || !this.root.contains(button)) return;
      const action = button.dataset.action;
      try {
        if (action === "refresh") return this.load();
        if (action === "close-modal") return this.closeModal();
        if (action === "add-product") return this.openProductForm();
        if (action === "edit-product") return this.openProductForm(this.products.find(item => item.id === button.dataset.id));
        if (action === "archive-product") return this.archiveProduct(button.dataset.id);
        if (action === "add-location") return this.openLocationForm();
        if (action === "setup-main-office") return this.openLocationForm(null, "mainOffice");
        if (action === "edit-location") return this.openLocationForm(this.locations.find(item => item.id === button.dataset.id));
        if (action === "report-settings") return this.openReportSettings(this.locations.find(item => item.id === button.dataset.id));
        if (action === "adjust-stock") return this.openStockForm(button.dataset.id);
        if (action === "new-transfer") return this.openTransferForm();
        if (action === "transfer") return this.runTransfer(button.dataset.id, button.dataset.transferAction);
        if (action === "new-manager") return this.openManagerForm();
        if (action === "edit-manager") return this.openManagerForm(this.managers.find(item => item.id === button.dataset.id));
        if (action === "manager-status") return this.setManagerStatus(button.dataset.id, button.dataset.status);
        if (action === "manager-remove") return this.removeManager(button.dataset.id);
        if (action === "export-sales") return this.exportHistory("sales");
        if (action === "export-stock") return this.exportHistory("stock");
        if (action === "copy-password") return this.copyManagerPassword();
        if (action === "report-history") return this.openReportHistory(button.dataset.id);
      } catch (error) {
        console.error(`Local business action '${action}' failed.`, error);
        this.toast(error.message || "That action could not be completed.", true);
      }
    }

    openProductForm(product = null) {
      const selected = new Set(product?.assignedLocationIds || []);
      const locations = this.locations.filter(location => location.active !== false).map(location =>
        `<label class="lba-check"><input type="checkbox" name="assignedLocationIds" value="${escapeHtml(location.id)}" ${selected.has(location.id) ? "checked" : ""}> ${escapeHtml(location.name || "Unnamed location")}</label>`
      ).join("");
      this.openModal(product ? "Edit product" : "Add product", `<form class="lba-form" data-form="product" data-id="${escapeHtml(product?.id || "")}">
        <div class="lba-field"><label>Product name<input name="name" maxlength="120" required value="${escapeHtml(product?.name || "")}"></label></div>
        <div class="lba-field"><label>Short name<input name="shortName" maxlength="60" value="${escapeHtml(product?.shortName || "")}"></label></div>
        <div class="lba-field"><label>SKU<input name="sku" maxlength="40" value="${escapeHtml(product?.sku || "")}" required></label></div>
        <div class="lba-field"><label>Pack size<input name="packSize" maxlength="60" placeholder="500 g" required value="${escapeHtml(product?.packSize || "")}"></label></div>
        <div class="lba-field"><label>Selling price (INR)<input name="price" type="number" min="0" step="0.01" required value="${((product?.pricePaise || 0) / 100).toFixed(2)}"></label></div>
        <div class="lba-field"><label>MRP (INR)<input name="mrp" type="number" min="0" step="0.01" value="${((product?.mrpPaise || 0) / 100).toFixed(2)}"></label></div>
        <div class="lba-field"><label>Category<input name="category" maxlength="60" value="${escapeHtml(product?.category || "")}"></label></div>
        <div class="lba-field"><label>Tax rate (%)<input name="taxRate" type="number" min="0" max="100" step="0.01" placeholder="Use location default" value="${product?.taxRateBps === undefined ? "" : (product.taxRateBps / 100).toFixed(2)}"></label></div>
        <div class="lba-field full"><label>Product photo - upload or capture<input name="photo" type="file" accept="image/jpeg,image/png,image/webp" capture="environment"></label><span class="lba-muted">JPG, PNG or WebP; maximum 5 MB.</span></div>
        <div class="lba-field full"><label>Available at locations</label><div class="lba-checks">${locations || this.empty("Create a location first.")}</div></div>
        <label class="lba-check full"><input name="active" type="checkbox" ${product?.active === false ? "" : "checked"}> Product active</label>
        <div class="lba-inline full" style="justify-content:flex-end"><button class="lba-button lba-secondary" type="button" data-action="close-modal">Cancel</button><button class="lba-button lba-primary" type="submit">Save product</button></div>
      </form>`);
    }

    openReportSettings(location) {
      if (!location) throw new Error("Location not found.");
      const report = location.reporting || {};
      this.openModal(`Report settings | ${location.name || "Location"}`, `<form class="lba-form" data-form="reportSettings" data-id="${escapeHtml(location.id)}">
        <label class="lba-check full"><input name="reportEnabled" type="checkbox" ${report.enabled ? "checked" : ""}> Generate previous-day daily report</label>
        <div class="lba-field full"><label>Report time (IST)<input name="dailyReportTime" type="time" step="300" value="${escapeHtml(report.dailyReportTime || "08:00")}"></label></div>
        <p class="lba-muted full">Reports include sales, payments, stock movements and daily opening/closing snapshots when available. They are saved locally and are not emailed per sale.</p>
        <div class="lba-inline full" style="justify-content:flex-end"><button class="lba-button lba-secondary" type="button" data-action="close-modal">Cancel</button><button class="lba-button lba-primary" type="submit">Save report settings</button></div>
      </form>`);
    }

    openLocationForm(location = null, locationType = "franchiseStore") {
      const savedType = isMainOfficeLocation(location) ? "mainOffice" :
        location?.locationType || locationType;
      this.openModal(location ? "Edit location" : "Add location", `<form class="lba-form" data-form="location" data-id="${escapeHtml(location?.id || "")}">
        <div class="lba-field full"><label>Location role<select name="locationType" required>
          <option value="mainOffice" ${savedType === "mainOffice" ? "selected" : ""}>Main Office - no manager POS access</option>
          <option value="franchiseStore" ${savedType !== "mainOffice" ? "selected" : ""}>Franchise Store - manager login can be assigned</option>
        </select></label><span class="lba-muted">Select Franchise Store for any shop a manager will use. This only sets the location role; create or assign the manager separately under User Management. The Owner/Admin account is separate. Main Office must be named exactly "Main Office".</span></div>
        <div class="lba-field"><label>Location name<input name="name" maxlength="100" required value="${escapeHtml(location?.name || (savedType === "mainOffice" ? "Main Office" : ""))}"></label></div>
        <div class="lba-field"><label>Phone<input name="phone" maxlength="40" value="${escapeHtml(location?.phone || "")}"></label></div>
        <div class="lba-field full"><label>Address<textarea name="address" maxlength="300">${escapeHtml(location?.address || "")}</textarea></label></div>
        <div class="lba-field"><label>Default tax rate (%)<input name="taxRate" type="number" min="0" max="100" step="0.01" value="${((location?.taxRateBps || 0) / 100).toFixed(2)}"></label></div>
        <label class="lba-check full"><input name="active" type="checkbox" ${location?.active === false ? "" : "checked"}> Location active</label>
        <div class="lba-inline full" style="justify-content:flex-end"><button class="lba-button lba-secondary" type="button" data-action="close-modal">Cancel</button><button class="lba-button lba-primary" type="submit">Save location</button></div>
      </form>`);
    }

    openStockForm(productId) {
      const product = this.products.find(item => item.id === productId);
      const balance = this.stock.get(this.selectedLocationId)?.get(productId)?.balance || 0;
      this.openModal("Adjust stock", `<form class="lba-form" data-form="movement" data-id="${escapeHtml(productId)}">
        <div class="lba-field full"><label for="lbaMovementProduct">Product</label><input id="lbaMovementProduct" value="${escapeHtml(product?.name || productId)} | ${escapeHtml(product?.packSize || "")}" disabled></div>
        <div class="lba-field"><label>Location<select name="locationId" required>${this.locationOptions(this.selectedLocationId)}</select></label></div>
        <div class="lba-field"><label>Stock action<select name="type"><option value="count">Set counted stock</option><option value="received">Receive stock</option><option value="damaged">Record damaged stock</option><option value="returned">Record customer return</option></select></label></div>
        <div class="lba-field"><label for="lbaMovementQuantity" data-quantity-label>Counted stock on hand</label><input id="lbaMovementQuantity" name="quantity" type="number" min="0" max="100000" step="1" value="${Number(balance)}" data-current="${Number(balance)}" required></div>
        <div class="lba-field"><label>Reason / reference<input name="reason" maxlength="200" required placeholder="Invoice, count sheet, damage note"></label></div>
        <div class="lba-inline full" style="justify-content:flex-end"><button class="lba-button lba-secondary" type="button" data-action="close-modal">Cancel</button><button class="lba-button lba-primary" type="submit">Save adjustment</button></div>
      </form>`);
    }

    openTransferForm() {
      if (this.locations.filter(location => location.active !== false).length < 2) throw new Error("Create at least two active locations before transferring stock.");
      this.openModal("Create stock transfer", `<form class="lba-form" data-form="transfer">
        <div class="lba-field"><label>From location<select name="sourceLocationId" required>${this.locationOptions()}</select></label></div>
        <div class="lba-field"><label>To location<select name="destinationLocationId" required>${this.locationOptions()}</select></label></div>
        <div class="lba-field"><label>Product<select name="productId" required>${this.productOptions()}</select></label></div>
        <div class="lba-field"><label>Quantity<input name="quantity" type="number" min="1" max="100000" step="1" required></label></div>
        <div class="lba-field full"><label>Transfer reference<input name="reference" maxlength="120" required placeholder="TR-2026-001"></label></div>
        <div class="lba-inline full" style="justify-content:flex-end"><button class="lba-button lba-secondary" type="button" data-action="close-modal">Cancel</button><button class="lba-button lba-primary" type="submit">Create transfer</button></div>
      </form>`);
    }

    openManagerForm(manager = null) {
      const assignableLocations = this.locations.filter(location =>
        location.active !== false && isFranchiseStoreLocation(location)
      );
      if (!manager && !assignableLocations.length) throw new Error("Create an active Franchise Store before adding a manager. Main Office is admin-only.");
      const permissions = manager?.permissions || DEFAULT_MANAGER_PERMISSIONS;
      const permissionFields = PERMISSIONS.map(([key, label]) => `<label class="lba-check"><input name="${key}" type="checkbox" ${(manager ? permissions[key] === true : key !== "canManageProducts") ? "checked" : ""}> ${escapeHtml(label)}</label>`).join("");
      this.openModal(manager ? "Edit store access" : "Create store access", `<form class="lba-form" data-form="${manager ? "managerEdit" : "manager"}" data-id="${escapeHtml(manager?.id || "")}">
        <div class="lba-field"><label>Manager display name<input name="displayName" maxlength="100" required value="${escapeHtml(manager?.displayName || "")}"></label></div>
        <div class="lba-field"><label>Manager username (email)<input name="email" type="email" maxlength="254" required value="${escapeHtml(manager?.email || "")}"></label><span class="lba-muted">This email is the username they enter on the Franchise POS sign-in screen.</span></div>
        <div class="lba-field full"><label>Assigned Franchise Store<select name="locationId" required>${this.locationOptions(manager?.locationId || "", false, true)}</select></label><span class="lba-muted">This exact active store is linked to the manager's login. They sign in with the email and password above; Main Office cannot be assigned.</span></div>
        <div class="lba-field full"><label>${manager ? "New password (optional)" : "Password for this user"}<input name="password" type="password" autocomplete="new-password" minlength="12" maxlength="128" pattern="(?=.*[A-Z]).{12,128}" title="Use 12-128 characters and include at least one uppercase letter." ${manager ? "" : "required"}></label>
          <span class="lba-muted">${manager ? "Leave blank to keep the current password. New passwords need 12-128 characters and at least one uppercase letter." : "Use 12-128 characters and at least one uppercase letter. This password is not saved in the admin database."}</span></div>
        <div class="lba-field full"><label>Permissions</label><div class="lba-checks">${permissionFields}</div><span class="lba-muted">Stock or product management requires View stock.</span></div>
        <div class="lba-inline full" style="justify-content:flex-end"><button class="lba-button lba-secondary" type="button" data-action="close-modal">Cancel</button><button class="lba-button lba-primary" type="submit">${manager ? "Save access" : "Create account"}</button></div>
      </form>`);
    }

    async handleSubmit(event) {
      const form = event.target.closest("form[data-form]");
      if (!form || !this.root.contains(form)) return;
      event.preventDefault();
      const submit = form.querySelector('[type="submit"]');
      submit.disabled = true;
      try {
        const values = new FormData(form);
        const data = Object.fromEntries(values.entries());
        let credentials = null;
        if (form.dataset.form === "product") await this.saveProduct(form, values, data);
        if (form.dataset.form === "location") await this.saveLocation(form.dataset.id, data);
        if (form.dataset.form === "reportSettings") await this.saveReportSettings(form.dataset.id, data);
        if (form.dataset.form === "movement") await this.saveMovement(form.dataset.id, data);
        if (form.dataset.form === "transfer") await this.saveTransfer(data);
        if (form.dataset.form === "manager") credentials = await this.saveManager(data, values);
        if (form.dataset.form === "managerEdit") credentials = await this.updateManager(form.dataset.id, data, values);
        this.closeModal();
        await this.load();
        if (credentials) this.showManagerCredentials(credentials);
        else this.toast("Changes saved.");
      } catch (error) {
        console.error(`Local business form '${form.dataset.form}' failed.`, error);
        this.toast(error.message || "Changes could not be saved.", true);
        submit.disabled = false;
      }
    }

    async saveProduct(form, values, data) {
      const id = form.dataset.id || makeId();
      const existing = this.products.find(product => product.id === id);
      const sku = data.sku.trim();
      if (!data.name.trim() || !data.packSize.trim() || !sku) throw new Error("Enter a product name, SKU, and pack size.");
      if (this.products.some(product => product.id !== id && String(product.sku || "").trim().toLowerCase() === sku.toLowerCase())) {
        throw new Error("That SKU is already in use.");
      }
      const pricePaise = toPaise(data.price);
      const mrpPaise = data.mrp ? toPaise(data.mrp) : 0;
      if (mrpPaise && mrpPaise < pricePaise) throw new Error("MRP should be equal to or higher than the selling price.");
      const taxRateBps = data.taxRate === "" ? null : Math.round(Number(data.taxRate) * 100);
      if (taxRateBps !== null && (!Number.isSafeInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10000)) throw new Error("Tax must be between 0% and 100%.");
      let photoUrl = existing?.photoUrl || "";
      let photoPath = existing?.photoPath || "";
      const photo = values.get("photo");
      if (photo instanceof File && photo.size) {
        if (photo.size > 5 * 1024 * 1024 || !["image/jpeg", "image/png", "image/webp"].includes(photo.type)) {
          throw new Error("Choose a JPG, PNG or WebP image smaller than 5 MB.");
        }
        const extension = photo.type === "image/png" ? "png" : photo.type === "image/webp" ? "webp" : "jpg";
        photoPath = `local-products/${id}/photo.${extension}`;
        const imageRef = firebase.storage().ref(photoPath);
        await imageRef.put(photo, { contentType: photo.type });
        photoUrl = await imageRef.getDownloadURL();
      }
      const assignedLocationIds = values.getAll("assignedLocationIds").map(String);
      const product = {
        name: data.name.trim(),
        shortName: data.shortName.trim(),
        sku,
        packSize: data.packSize.trim(),
        category: data.category.trim(),
        pricePaise,
        mrpPaise,
        photoUrl,
        photoPath,
        active: data.active === "on",
        assignedLocationIds,
        createdAt: existing?.createdAt || firebase.firestore.FieldValue.serverTimestamp(),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        ...(existing?.createdBy ? { createdBy: existing.createdBy } : { createdBy: firebase.auth().currentUser.uid }),
        updatedBy: firebase.auth().currentUser.uid
      };
      if (taxRateBps !== null) product.taxRateBps = taxRateBps;
      const changes = this.locations.map(location => {
        const ref = window.db.collection("localLocations").doc(location.id).collection("products").doc(id);
        const assigned = assignedLocationIds.includes(location.id);
        const locationProduct = { ...product, active: product.active && assigned };
        if (!assigned) {
          locationProduct.deactivatedAt = firebase.firestore.FieldValue.serverTimestamp();
          locationProduct.deactivatedBy = firebase.auth().currentUser.uid;
        }
        return { ref, product: locationProduct };
      });
      const writes = [{ ref: window.db.collection("localProducts").doc(id), product }];
      writes.push(...changes);
      for (let offset = 0; offset < writes.length; offset += 400) {
        const batch = window.db.batch();
        writes.slice(offset, offset + 400).forEach(write => batch.set(write.ref, write.product, { merge: true }));
        await batch.commit();
      }
    }

    async archiveProduct(id) {
      const product = this.products.find(item => item.id === id);
      if (!product || !window.confirm(`Deactivate ${product.name}? Sales will stop, but its history and stock records remain.`)) return;
      const batch = window.db.batch();
      const now = firebase.firestore.FieldValue.serverTimestamp();
      batch.set(window.db.collection("localProducts").doc(id), {
        active: false, deactivatedAt: now, deactivatedBy: firebase.auth().currentUser.uid, updatedAt: now
      }, { merge: true });
      this.locations.forEach(location => batch.set(
        window.db.collection("localLocations").doc(location.id).collection("products").doc(id),
        { active: false, deactivatedAt: now, deactivatedBy: firebase.auth().currentUser.uid, updatedAt: now },
        { merge: true }
      ));
      await batch.commit();
      await this.load();
      this.toast("Product deactivated; its records were retained.");
    }

    async saveLocation(id, data) {
      const locationId = id || `loc_${makeId()}`;
      const name = data.name.trim();
      const locationType = data.locationType;
      if (!name) throw new Error("Enter a location name.");
      if (!["mainOffice", "franchiseStore"].includes(locationType)) throw new Error("Choose a valid location type.");
      const isOffice = locationType === "mainOffice";
      if (name.toLowerCase() === "main office" && !isOffice) {
        throw new Error("Use the Main Office location type for a location named Main Office.");
      }
      if (isOffice && name.toLowerCase() !== "main office") {
        throw new Error("The Main Office location must be named Main Office.");
      }
      if (isOffice && this.locations.some(location =>
        location.id !== locationId && isMainOfficeLocation(location)
      )) {
        throw new Error("A Main Office location already exists.");
      }
      if (isOffice && this.managers.some(manager => manager.locationId === locationId)) {
        throw new Error("Reassign all managers to a Franchise Store before making this location admin-only.");
      }
      const taxRateBps = Math.round(Number(data.taxRate || 0) * 100);
      if (!Number.isSafeInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10000) throw new Error("Tax must be between 0% and 100%.");
      const existing = this.locations.find(location => location.id === locationId);
      await window.db.collection("localLocations").doc(locationId).set({
        name,
        locationType,
        phone: data.phone.trim(),
        address: data.address.trim(),
        taxRateBps,
        active: data.active === "on",
        reporting: {
          enabled: existing?.reporting?.enabled === true,
          dailyReportTime: existing?.reporting?.dailyReportTime || "08:00"
        },
        createdAt: existing?.createdAt || firebase.firestore.FieldValue.serverTimestamp(),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        ...(existing?.createdBy ? {} : { createdBy: firebase.auth().currentUser.uid }),
        updatedBy: firebase.auth().currentUser.uid
      }, { merge: true });
    }

    async saveReportSettings(locationId, data) {
      const reportTime = data.dailyReportTime;
      const [hours, minutes] = String(reportTime).split(":").map(Number);
      if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours > 23 ||
          minutes > 59 || minutes % 5 !== 0) {
        throw new Error("Choose a report time on a five-minute interval.");
      }
      await window.db.collection("localLocations").doc(locationId).update({
        reporting: {
          enabled: data.reportEnabled === "on",
          dailyReportTime: reportTime
        },
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        updatedBy: firebase.auth().currentUser.uid
      });
    }

    async saveMovement(productId, data) {
      const callable = window.careerFunctions.httpsCallable("recordLocalStockMovement");
      await callable({
        movementId: makeId(),
        locationId: data.locationId,
        productId,
        type: data.type,
        quantity: Number(data.quantity),
        reason: data.reason.trim()
      });
    }

    async saveTransfer(data) {
      if (data.sourceLocationId === data.destinationLocationId) throw new Error("Choose different source and destination locations.");
      const transferId = makeId();
      await window.careerFunctions.httpsCallable("createLocalStockTransfer")({
        transferId,
        sourceLocationId: data.sourceLocationId,
        destinationLocationId: data.destinationLocationId,
        reference: data.reference.trim(),
        items: [{ productId: data.productId, quantity: Number(data.quantity) }]
      });
    }

    async runTransfer(transferId, action) {
      const labels = { dispatch: "Dispatch this transfer and reduce source stock?", receive: "Receive this transfer into destination stock?", cancel: "Cancel this pending transfer?" };
      if (!window.confirm(labels[action] || "Continue with this transfer action?")) return;
      await window.careerFunctions.httpsCallable("processLocalStockTransfer")({ transferId, action });
      await this.load();
      this.toast(`Transfer ${action} completed.`);
    }

    async saveManager(data, values) {
      const email = data.email.trim().toLowerCase();
      const password = data.password;
      validateManagerPassword(password, true);
      const result = await window.careerFunctions.httpsCallable("createFranchiseManagerAccount")({
        displayName: data.displayName.trim(),
        email,
        locationId: data.locationId,
        password,
        permissions: Object.fromEntries(PERMISSIONS.map(([key]) => [key, values.get(key) === "on"]))
      });
      return { email: result.data.email, displayName: result.data.displayName, locationName: result.data.locationName, password };
    }

    async updateManager(managerUid, data, values) {
      validateManagerPassword(data.password);
      const result = await window.careerFunctions.httpsCallable("updateFranchiseManagerAccount")({
        managerUid,
        displayName: data.displayName.trim(),
        email: data.email.trim().toLowerCase(),
        locationId: data.locationId,
        password: data.password,
        permissions: Object.fromEntries(PERMISSIONS.map(([key]) => [key, values.get(key) === "on"]))
      });
      return {
        email: result.data.email,
        displayName: result.data.displayName,
        locationName: result.data.locationName,
        password: data.password || ""
      };
    }

    showManagerCredentials(credentials) {
      this.openModal("Store access saved", `<div class="lba-grid">
        <p class="lba-muted lba-col-12">Share these sign-in details with the assigned store user. The password will not be available here after you close this window.</p>
        <div class="lba-card lba-col-12"><strong>${escapeHtml(credentials.displayName || "Store user")}</strong><p>${escapeHtml(credentials.locationName || "Store")}</p>
          <p><strong>Email:</strong> ${escapeHtml(credentials.email)}</p>
          ${credentials.password ? `<div class="lba-field"><label for="lbaCredentialPassword">Password</label><input id="lbaCredentialPassword" type="text" readonly value="${escapeHtml(credentials.password)}"></div>` : `<p class="lba-muted">Password unchanged.</p>`}
        </div>
        <div class="lba-inline lba-col-12" style="justify-content:flex-end">${credentials.password ? `<button class="lba-button lba-secondary" type="button" data-action="copy-password">Copy password</button>` : ""}<button class="lba-button lba-primary" type="button" data-action="close-modal">Done</button></div>
      </div>`);
    }

    async copyManagerPassword() {
      const input = this.root.querySelector("#lbaCredentialPassword");
      if (!input) return;
      try {
        await navigator.clipboard.writeText(input.value);
        this.toast("Password copied.");
      } catch (error) {
        input.focus();
        input.select();
        this.toast("Select and copy the password manually.", true);
      }
    }

    async setManagerStatus(managerUid, status) {
      if (!window.confirm(`${status === "disabled" ? "Disable" : "Enable"} this manager's access?`)) return;
      await window.careerFunctions.httpsCallable("setFranchiseManagerStatus")({ managerUid, status });
      await this.load();
      this.toast(`Manager access ${status}.`);
    }

    async removeManager(managerUid) {
      const manager = this.managers.find(item => item.id === managerUid);
      if (!manager || !window.confirm(`Remove ${manager.displayName || manager.email}'s local business access? Their sales and stock history will remain.`)) return;
      await window.careerFunctions.httpsCallable("removeFranchiseManagerAccount")({ managerUid });
      await this.load();
      this.toast("Manager access removed; historical records were retained.");
    }

    async openReportHistory(reportId) {
      const snapshot = await window.db.collection("localDailyReports").doc(reportId)
        .collection("revisions").orderBy("revision", "desc").get();
      const rows = snapshot.docs.map(doc => {
        const report = doc.data();
        return `<tr><td>${Number(report.revision) || 1}</td><td>${formatMoney(report.netRevenuePaise)}</td><td>${Number(report.transactionCount) || 0}</td>
          <td>${formatDate(report.revisedAt || report.generatedAt)}</td><td>${escapeHtml(report.reason || "Scheduled report")}</td></tr>`;
      }).join("");
      this.openModal("Daily report history", rows
        ? `<div class="lba-table-wrap"><table><thead><tr><th>Revision</th><th>Net revenue</th><th>Sales</th><th>Saved</th><th>Reason</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : this.empty("No saved revisions found."));
    }

    async exportHistory(kind) {
      if (!this.selectedLocationId) throw new Error("Choose a store before downloading a report.");
      const location = this.locations.find(item => item.id === this.selectedLocationId);
      if (!location) throw new Error("The selected store is unavailable.");
      const range = istRange(
        this.root.querySelector("#lbaReportStart")?.value || "",
        this.root.querySelector("#lbaReportEnd")?.value || ""
      );
      const collection = kind === "sales" ? "localSales" : "localStockMovements";
      const snapshot = await window.db.collection(collection)
        .where("locationId", "==", location.id)
        .where("createdAt", ">=", firebase.firestore.Timestamp.fromDate(range.start))
        .where("createdAt", "<", firebase.firestore.Timestamp.fromDate(range.end))
        .orderBy("createdAt", "asc")
        .get();
      const records = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      if (kind === "sales") this.downloadSalesCsv(records, location, range);
      else this.downloadStockCsv(records, location, range);
      this.toast(`${records.length} ${kind === "sales" ? "sales" : "stock movements"} exported.`);
    }

    downloadCsv(filename, headers, rows) {
      const contents = `\uFEFF${[headers, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n")}`;
      const url = URL.createObjectURL(new Blob([contents], { type: "text/csv;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    reportFilename(kind, location, range) {
      const safeName = String(location.name || "store").trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-|-$/g, "");
      const from = range.start.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
      const to = new Date(range.end.getTime() - 1).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
      return `${safeName || "store"}-${kind}-${from}-to-${to}.csv`;
    }

    downloadSalesCsv(sales, location, range) {
      const headers = [
        "Store", "Store ID", "Date/time (IST)", "Bill number", "Cashier UID", "Cashier email",
        "Customer", "Notes", "Product ID", "Product", "Pack size", "Quantity", "Unit price (INR)", "Line total (INR)",
        "Subtotal (INR)", "Tax (INR)", "Sale total (INR)", "Payment method", "Payments"
      ];
      const rows = [];
      sales.forEach(sale => {
        const items = Array.isArray(sale.items) && sale.items.length ? sale.items : [{}];
        const payments = (sale.paymentBreakdown || [{
          method: sale.paymentMethod || "other",
          amountPaise: sale.totalPaise || 0
        }]).map(payment => `${payment.method}:${formatMoney(payment.amountPaise)}`).join(" + ");
        items.forEach((item, index) => rows.push([
          sale.locationName || location.name || "",
          location.id,
          formatDate(sale.createdAt),
          sale.billNumber || sale.id,
          sale.staffUid || "",
          sale.staffEmail || "",
          sale.customerName || "",
          sale.notes || "",
          item.productId || "",
          item.name || "",
          item.packSize || "",
          Number(item.quantity) || 0,
          moneyValue(item.unitPricePaise).toFixed(2),
          moneyValue(item.lineTotalPaise ?? (Number(item.unitPricePaise) || 0) * (Number(item.quantity) || 0)).toFixed(2),
          index === 0 ? moneyValue(sale.subtotalPaise).toFixed(2) : "",
          index === 0 ? moneyValue(sale.taxPaise).toFixed(2) : "",
          index === 0 ? moneyValue(sale.totalPaise).toFixed(2) : "",
          sale.paymentMethod || "",
          payments
        ]));
      });
      this.downloadCsv(this.reportFilename("sales", location, range), headers, rows);
    }

    downloadStockCsv(movements, location, range) {
      const headers = [
        "Store", "Store ID", "Date/time (IST)", "Movement ID", "Action", "Product ID", "Product",
        "Pack size", "Quantity change", "Previous balance", "New balance", "Reason / reference",
        "Bill number", "Transfer reference", "Staff UID", "Staff email"
      ];
      const rows = movements.map(movement => [
        movement.locationName || location.name || "",
        location.id,
        formatDate(movement.createdAt),
        movement.id,
        movement.type || "",
        movement.productId || "",
        movement.productName || "",
        movement.packSize || "",
        Number(movement.quantityDelta) || 0,
        Number(movement.previousBalance) || 0,
        Number(movement.newBalance) || 0,
        movement.reason || "",
        movement.billNumber || "",
        movement.transferReference || "",
        movement.staffUid || "",
        movement.staffEmail || ""
      ]);
      this.downloadCsv(this.reportFilename("stock-history", location, range), headers, rows);
    }
  }

  const root = document.getElementById(ROOT_ID);
  if (root) window.localBusinessAdmin = new LocalBusinessAdmin(root);
})();