import fs from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { getDatabase } from "firebase-admin/database";

let serviceAccount;

try {
    const secretPath = "/etc/secrets/firebase-admin-key.json";
    const fileContent = fs.readFileSync(secretPath, "utf8");
    serviceAccount = JSON.parse(fileContent);
    console.log("✅ Loaded Firebase credentials from secrets.");
} catch (e) {
    try {
        const localPath = "./serviceAccountKey.json";
        const fileContent = fs.readFileSync(localPath, "utf8");
        serviceAccount = JSON.parse(fileContent);
        console.log("✅ Loaded Firebase credentials from local file.");
    } catch (err) {
        console.error("❌ Firebase Admin credentials not found.");
        process.exit(1);
    }
}
const app = initializeApp({
    credential: cert(serviceAccount),
    databaseURL:
        "https://stockflow-16991-default-rtdb.firebaseio.com/",
});
const db = getFirestore(app);
const auth = getAuth(app);
const rtdb = getDatabase(app);

export {
    app,
    db,
    auth,
    rtdb,
};
