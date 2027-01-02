const { HttpsError } = require("firebase-functions/v2/https");

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

async function assertManagerEmailAvailable(db, email, excludedUid = "") {
  const normalizedEmail = normalizeEmail(email);
  const snapshot = await db.collection("franchiseManagers")
    .select("email", "emailLowercase")
    .get();
  const duplicate = snapshot.docs.some(doc => {
    if (doc.id === excludedUid) return false;
    const data = doc.data();
    return normalizeEmail(data.emailLowercase || data.email) === normalizedEmail;
  });
  if (duplicate) {
    throw new HttpsError(
      "already-exists",
      "A manager profile for this email already exists. Manage or remove that profile instead of creating another."
    );
  }
}

async function removeFranchiseManagerProfile(db, managerUid) {
  if (typeof managerUid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(managerUid)) {
    throw new HttpsError("invalid-argument", "Choose a valid manager account.");
  }
  const managerRef = db.collection("franchiseManagers").doc(managerUid);
  const snapshot = await managerRef.get();
  if (!snapshot.exists) {
    throw new HttpsError("not-found", "This franchise manager account was not found.");
  }
  await managerRef.delete();
  return snapshot.data();
}

module.exports = {
  assertManagerEmailAvailable,
  removeFranchiseManagerProfile
};
