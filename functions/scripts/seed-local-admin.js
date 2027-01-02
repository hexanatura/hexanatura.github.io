const crypto = require("node:crypto");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");

const PROJECT_ID = "demo-franchise-pos";

async function seedLocalAdmin() {
  const expectedEmulators = {
    FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
    FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080"
  };
  if (process.env.GCLOUD_PROJECT !== PROJECT_ID ||
      Object.entries(expectedEmulators).some(([key, host]) => process.env[key] !== host)) {
    throw new Error("Refusing to seed credentials: run against the demo-franchise-pos Auth and Firestore emulators only.");
  }

  const app = initializeApp({ projectId: PROJECT_ID }, `local-admin-seed-${process.pid}`);
  try {
    const auth = getAuth(app);
    const db = getFirestore(app);
    const email = (process.env.LOCAL_ADMIN_EMAIL || "owner@local.test").trim().toLowerCase();
    const password = crypto.randomBytes(24).toString("base64url");
    let user;

    try {
      user = await auth.getUserByEmail(email);
      user = await auth.updateUser(user.uid, { password, emailVerified: true, disabled: false });
    } catch (error) {
      if (error.code !== "auth/user-not-found") throw error;
      user = await auth.createUser({
        email,
        password,
        emailVerified: true,
        displayName: "Local Business Owner"
      });
    }

    const adminRef = db.collection("admins").doc(user.uid);
    const existingAdmin = await adminRef.get();
    await adminRef.set({
      admin: true,
      email,
      localDemo: true,
      createdAt: existingAdmin.exists
        ? existingAdmin.data().createdAt || FieldValue.serverTimestamp()
        : FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });

    console.log("Local emulator admin account is ready.");
    console.log(`Email: ${email}`);
    console.log(`Password: ${password}`);
    console.log("This random password is shown once; rerunning the script replaces it.");
  } finally {
    await app.delete();
  }
}

seedLocalAdmin().catch(error => {
  console.error("Could not seed the local emulator admin account.", error);
  process.exitCode = 1;
});
