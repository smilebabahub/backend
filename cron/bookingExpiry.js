// cron/bookingExpiry.js
// Hourly: cancel unpaid bookings whose 30-minute payment hold lapsed more
// than a day ago. Availability already ignores lapsed holds — this just
// tidies them so guests and hosts don't see stale "pending" requests.

import cron from "node-cron";
import { expireStaleBookings } from "../controllers/bookingController.js";

export function startBookingExpiryCron() {
  cron.schedule("17 * * * *", () => {
    expireStaleBookings().catch((e) => console.error("[cron bookingExpiry]", e.message));
  });
}
