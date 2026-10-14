// app.config.js
//
// Layers push-notification config on top of app.json (Expo reads app.json
// first and passes it in as `config`). Kept separate so app.json stays the
// single place for everything else.
//
// ── What push needs, and where each piece comes from ────────────────────
//
//   iOS
//     • aps-environment entitlement → added by the expo-notifications plugin
//       below ("development"; Xcode flips it to production for store builds)
//     • APNs key → EAS manages it: `eas credentials` → iOS → Push Notifications
//
//   Android
//     • google-services.json → Firebase console → project settings → add an
//       Android app with package com.samdav.smilebabahub → download.
//       Either put it at ./google-services.json, or (better, keeps it out of
//       git) upload it as an EAS *file* environment variable named
//       GOOGLE_SERVICES_JSON. Without it, getExpoPushTokenAsync fails on
//       Android ("Default FirebaseApp is not initialized").
//     • FCM V1 service-account key → Firebase → Service accounts → Generate
//       key → `eas credentials` → Android → production → Google Service
//       Account → "FCM V1" → upload.
//
// After changing any of this you need a NEW native build (eas build), not
// an OTA update.

const fs = require("fs");
const path = require("path");

module.exports = ({ config }) => {
  const plugins = (config.plugins ?? []).filter(
    (p) => (Array.isArray(p) ? p[0] : p) !== "expo-notifications",
  );

  plugins.push([
    "expo-notifications",
    {
      icon: "./src/assets/images/notification-icon.png", // 96×96 white on transparent
      color: "#FFC105",
      defaultChannel: "default",
    },
  ]);

  // google-services.json: EAS file env var first, then a local file
  const localGs = path.join(__dirname, "google-services.json");
  const googleServicesFile =
    process.env.GOOGLE_SERVICES_JSON ??
    (fs.existsSync(localGs) ? "./google-services.json" : undefined);

  if (!googleServicesFile && process.env.EAS_BUILD_PLATFORM === "android") {
    console.warn(
      "\n⚠️  No google-services.json — Android push notifications will NOT work in this build.\n" +
        "   Add ./google-services.json or an EAS file env var GOOGLE_SERVICES_JSON.\n",
    );
  }

  return {
    ...config,
    plugins,
    android: {
      ...config.android,
      ...(googleServicesFile ? { googleServicesFile } : {}),
    },
  };
};
