// cron/bookingExpiry.js
// Every 5 minutes: unpaid booking requests whose 15-minute payment hold has
// run out become "expired", so they stop showing as pending to hosts and
// guests. (Availability already ignores lapsed holds — nights are free for
// other guests the moment the hold ends.)

import cron from "node-cron";
import { expireStaleBookings } from "../controllers/bookingController.js";
import { expireUnpaidGlobalOrders } from "../controllers/globalOrderController.js";

export function startBookingExpiryCron() {
  cron.schedule("*/5 * * * *", () => {
    expireStaleBookings().catch((e) => console.error("[cron bookingExpiry]", e.message));
    // Global checkouts never paid within 2 h → cancelled
    expireUnpaidGlobalOrders().catch((e) => console.error("[cron globalExpiry]", e.message));
  });
}
