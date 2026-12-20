const { setGlobalOptions } = require("firebase-functions");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");

const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");

const { Resend } = require("resend");

// Initialize Firebase Admin
initializeApp();

const db = getFirestore();
const auth = getAuth();

// Load the Resend API key from Firebase Secrets
const resendApiKey = defineSecret("RESEND_API_KEY");

// Limit simultaneous function instances
setGlobalOptions({ maxInstances: 10 });

const escapeHtml = (value) =>
    String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");

// Send an email whenever a new announcement is created
exports.sendAnnouncementEmail = onDocumentCreated(
    {
        document: "clubs/{clubId}/announcements/{announcementId}",
        secrets: [resendApiKey],
    },
    async (event) => {
        const { clubId } = event.params;

        // Get the announcement data
        const announcement = event.data.data();

        // Get the club document (one Firestore document read)
        const clubRef = db.collection("clubs").doc(clubId);
        const clubSnap = await clubRef.get();

        if (!clubSnap.exists) {
            logger.warn("Club document not found:", clubId);
            return;
        }

        const club = clubSnap.data();
        const senderName = club.memberNames?.[announcement.createdByUid];

        // Get approved members
        const memberUIDs = club.memberUIDs || [];

        // Exclude the announcement author and members who opted out
        const optedOutUIDs = club.announcementEmailOptOutUIDs || [];

        const recipientUIDs = [...new Set(memberUIDs)].filter(
        (uid) =>
            uid !== announcement.createdByUid &&
            !optedOutUIDs.includes(uid)
        );

        if (recipientUIDs.length === 0) {
            logger.info("No email recipients for this announcement.");
            return;
        }

        // Initialize Resend
        const resend = new Resend(resendApiKey.value());

        // Firebase Auth getUsers supports up to 1,000 users per request
        const authUsers = [];

        for (let i = 0; i < recipientUIDs.length; i += 1000) {
            const batch = recipientUIDs.slice(i, i + 1000);

            const result = await auth.getUsers(
                batch.map((uid) => ({ uid }))
            );

            authUsers.push(...result.users);
        }

        const clubName = club.name || club.clubName || "your club";
        const title = announcement.title || "New announcement";
        const content = announcement.content || "";

        // Send one email per member so recipients cannot see each other's addresses
        for (const user of authUsers) {
            if (!user.email) continue;

            try {
                const { error } = await resend.emails.send({
                    from: `${clubName} <announcements@club-connect.org>`,
                    to: user.email,
                    subject: `${title}`,
                    html: `
                        <div style="margin: 0; padding: 0; font-family: Arial, sans-serif; font-size: 15px; line-height: 1.5; color: #333333; white-space: pre-wrap;">${escapeHtml(content)}</div>
                        <table style="width: 100%; border-collapse: collapse; margin-top: 24px;">
                            <tr>
                                <td style="border-top: 0px solid #eeeeee; padding-top: 0px;">
                                    <span style="font-size: 12px; color: #999999; display: inline-block; margin-left: -1px;">Sent by ${escapeHtml(senderName || clubName)} via Club Connect</span>
                                </td>
                            </tr>
                        </table>
                    `,
                    text: `${content}\n\nSent by ${senderName || clubName} via Club Connect`,
                });

                if (error) {
                    logger.error("Failed to send an announcement email.", error);
                }
            } catch (error) {
                logger.error("Error sending an announcement email.", error);
            }
        }

        logger.info(
            `Processed announcement emails for club ${clubId}.`
        );
    }
);