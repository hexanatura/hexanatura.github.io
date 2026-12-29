const { HttpsError } = require("firebase-functions/v2/https");

async function requireFranchiseLocationAccess({ db, uid, emailVerified, locationId, isAdmin }) {
  if (!uid) {
    throw new HttpsError("unauthenticated", "Sign in to access franchise business data.");
  }
  if (isAdmin) return;
  if (emailVerified !== true) {
    throw new HttpsError("permission-denied", "Verify your email before using franchise tools.");
  }

  const managerSnapshot = await db.collection("franchiseManagers").doc(uid).get();
  const manager = managerSnapshot.data();
  if (!managerSnapshot.exists || manager.status !== "active") {
    throw new HttpsError("permission-denied", "Approved franchise manager access is required.");
  }
  if (manager.locationId !== locationId) {
    throw new HttpsError("permission-denied", "You can only access your assigned franchise.");
  }
}

module.exports = { requireFranchiseLocationAccess };
