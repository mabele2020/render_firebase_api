import express from "express";
import { auth, db } from "../firebase.js";
import { FieldValue } from "firebase-admin/firestore";

const router = express.Router();

router.post("/create-staff", async (req, res) => {
    let userRecord = null;

    try {
        const {
            email,
            password,
            staffData,
            adminIdToken
        } = req.body;

        // Validate required fields
        if (!adminIdToken) {
            return res.status(401).json({
                success: false,
                error: "Authentication token required."
            });
        }

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                error: "Email and password are required."
            });
        }

        // Verify admin token
        const decodedToken = await auth.verifyIdToken(adminIdToken);
        const adminUid = decodedToken.uid;

        // Check admin document
        const adminDoc = await db
            .collection("users")
            .doc(adminUid)
            .get();

        if (!adminDoc.exists) {
            return res.status(404).json({
                success: false,
                error: "Admin profile not found."
            });
        }

        if (adminDoc.data().role !== "admin") {
            return res.status(403).json({
                success: false,
                error: "Unauthorized."
            });
        }

        // Check if email already exists
        try {
            await auth.getUserByEmail(email);

            return res.status(409).json({
                success: false,
                error: "Email is already registered."
            });

        } catch (error) {
            if (error.code !== "auth/user-not-found") {
                throw error;
            }
        }

        // Create Authentication user
        userRecord = await auth.createUser({
            email,
            password,
            displayName:
                staffData.fullName ||
                staffData.username ||
                email
        });

        console.log("Authentication user created:", userRecord.uid);

        // Save Firestore profile
        await db.collection("users")
            .doc(userRecord.uid)
            .set({
                id: userRecord.uid,
                uid: userRecord.uid,

                email,

                fullName: staffData.fullName ?? "",
                username: staffData.username ?? "",
                phoneNumber: staffData.phoneNumber ?? "",
                location: staffData.location ?? "",
                profilePicture: staffData.profilePicture ?? "",
                shopId: staffData.shopId ?? null,

                role: "staff",

                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp()
            });

        console.log("Firestore profile created:", userRecord.uid);

        return res.status(201).json({
            success: true,
            uid: userRecord.uid,
            message: "Staff created successfully."
        });

    } catch (error) {

        console.error("Create staff error:", error);

        // Roll back Authentication user if Firestore write failed
        if (userRecord) {
            try {
                await auth.deleteUser(userRecord.uid);
                console.log("Rolled back Authentication user.");
            } catch (rollbackError) {
                console.error("Rollback failed:", rollbackError);
            }
        }

        return res.status(500).json({
            success: false,
            error: error.message || "Failed to create staff."
        });
    }
});

export default router;
