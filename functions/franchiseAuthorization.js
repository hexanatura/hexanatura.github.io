const { HttpsError } = require("firebase-functions/v2/https");

const DEFAULT_MANAGER_PERMISSIONS = Object.freeze({
  canSell: true,
  canViewStock: true,
  canManageStock: true,
  canViewSales: true,
  canViewReports: true,
  canManageProducts: false
});

function isFranchiseStoreLocation(location) {
  if (!location || String(location.name || "").trim().toLowerCase() === "main office") {
    return false;
  }
  return location.locationType === undefined ||
    location.locationType === null ||
    location.locationType === "franchiseStore";
}

function getFranchiseManagerPermissions(manager) {
  if (!manager?.permissions || typeof manager.permissions !== "object") {
    return { ...DEFAULT_MANAGER_PERMISSIONS };
  }
  const permissions = Object.fromEntries(Object.keys(DEFAULT_MANAGER_PERMISSIONS).map(permission => [
    permission,
    manager.permissions[permission] === true
  ]));
  if (!permissions.canViewStock) {
    permissions.canManageStock = false;
    permissions.canManageProducts = false;
  }
  return permissions;
}

function assertManagerPermissionDependencies(permissions) {
  if ((permissions.canManageStock || permissions.canManageProducts) && !permissions.canViewStock) {
    throw new HttpsError(
      "invalid-argument",
      "Stock and product management also require permission to view stock."
    );
  }
  return permissions;
}

async function requireFranchiseLocationAccess({ db, uid, locationId, isAdmin, permission }) {
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in to access franchise business data.");
  }
  if (isAdmin) return;

  const managerSnapshot = await db.collection("franchiseManagers").doc(uid).get();
  const manager = managerSnapshot.data();
  if (!managerSnapshot.exists || manager.status !== "active") {
    throw new HttpsError("permission-denied", "Approved franchise manager access is required.");
  }
  if (manager.locationId !== locationId) {
    throw new HttpsError("permission-denied", "You can only access your assigned franchise.");
  }
  const locationSnapshot = await db.collection("localLocations").doc(locationId).get();
  if (!locationSnapshot.exists ||
      locationSnapshot.data().active === false ||
      !isFranchiseStoreLocation(locationSnapshot.data())) {
    throw new HttpsError("permission-denied", "Manager access is limited to active franchise store locations.");
  }
  if (permission && !getFranchiseManagerPermissions(manager)[permission]) {
    throw new HttpsError("permission-denied", "Your franchise account is not permitted to perform this action.");
  }
}

module.exports = {
  DEFAULT_MANAGER_PERMISSIONS,
  isFranchiseStoreLocation,
  getFranchiseManagerPermissions,
  assertManagerPermissionDependencies,
  requireFranchiseLocationAccess
};
