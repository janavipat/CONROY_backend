import { Router } from "express";
import multer from "multer";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { sharedRateLimit } from "../middleware/rateLimit.js";
import { requireAdmin } from "../middleware/adminAuth.js";
import { requireCustomer, requireSignedIn } from "../middleware/customerAuth.js";
import { getSettings, updateSettings } from "../controllers/settings.controller.js";
import {
  createShipmentAction,
  getShipmentForOrder,
  trackShipmentForOrder,
  drainShipmentJobs,
  checkServiceabilityAction,
  requestPickupAction,
  regenerateLabelAction,
  generateManifestAction,
  listShipmentRecoveryAction,
  listCouriersForOrder,
  assignAwbAction,
  recoverShipmentToDelhiveryAction,
} from "../controllers/shipping.controller.js";
import { runShipmentJobs } from "../controllers/jobs.controller.js";
import { courierEventsWebhook, delhiveryWebhook } from "../controllers/webhooks.controller.js";
import { mockShiprocketDocument } from "../controllers/devMock.controller.js";
import { submitChat, listChat, setChatStatus, deleteChat } from "../controllers/chat.controller.js";
import {
  listNotifications,
  markNotificationsRead,
} from "../controllers/notifications.controller.js";
import {
  listAddresses,
  createAddress,
  updateAddress,
  setDefaultAddress,
  deleteAddress,
} from "../controllers/address.controller.js";
import { getProduct, listProducts } from "../controllers/products.controller.js";
import {
  getCollection,
  listCollections,
  listAdminCollections,
  createCollection,
  updateCollection,
  deleteCollection,
  setCollectionProducts,
} from "../controllers/collections.controller.js";
import {
  submitContact,
  subscribeNewsletter,
  listContacts,
  setContactHandled,
  deleteContact,
} from "../controllers/engagement.controller.js";
import {
  trackVisit,
  getLiveVisitors,
  getOnlineCustomers,
  customerActivity,
  syncCustomerCart,
  trackLeave,
  recordPageView,
  recordCartAdd,
  getAnalytics,
  getAbandonedCustomers,
} from "../controllers/analytics.controller.js";
import { toggleLike, listLikes } from "../controllers/wishlist.controller.js";
import {
  whatsappHealth,
  whatsappTest,
  whatsappTemplates,
  whatsappNotifyTest,
  orderWhatsappLog,
} from "../controllers/whatsappHealth.controller.js";
import { ackStockAlert, getStockAlerts, putStockAlertThreshold } from "../controllers/stockAlerts.controller.js";
import { whatsappDeliveries, whatsappWebhookReceive, whatsappWebhookVerify } from "../controllers/whatsappWebhook.controller.js";
import {
  cancelOrder,
  createOrder,
  getOrder,
  listOrdersByPhone,
} from "../controllers/orders.controller.js";
import { createPaymentOrder, verifyPayment, razorpayWebhook } from "../controllers/payments.controller.js";
import { createReturn, listReturnsByPhone } from "../controllers/returns.controller.js";
import {
  applyOffer,
  createOffer,
  deleteOffer,
  getActiveOfferPublic,
  listOffers,
  setOfferActive,
  updateOffer,
} from "../controllers/offers.controller.js";
import {
  // login, register — commented out alongside their controller functions
  // (email + password auth, superseded by phone OTP).
  me,
  startPhoneOtp,
  verifyPhoneOtp,
  updateProfileName,
} from "../controllers/auth.controller.js";
import {
  createProduct,
  deleteProduct,
  getProductCollections,
  getStats,
  listAllOrders,
  getAdminOrder,
  deleteAdminOrder,
  cancelAdminOrder,
  listDeletedOrders,
  restoreAdminOrder,
  purgeAdminOrder,
  listAllReturns,
  listCustomers,
  getAccounts,
  listInventory,
  listSubscribers,
  updateInventory,
  updateProduct,
  updateReturnStatus,
  deleteReturn,
  uploadImage,
} from "../controllers/admin.controller.js";
import {
  createReview,
  listReviews,
  uploadReviewImage,
} from "../controllers/reviews.controller.js";

export const router = Router();

// In-memory upload (buffer is streamed to Supabase Storage, not saved to disk).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
});

// Catalog
router.get("/products", asyncHandler(listProducts));
router.get("/products/:handle", asyncHandler(getProduct));

// Reviews (ratings + feedback + photos)
router.get("/products/:handle/reviews", asyncHandler(listReviews));
router.post("/products/:handle/reviews", asyncHandler(createReview));
router.post("/reviews/upload", upload.single("file"), asyncHandler(uploadReviewImage));
router.get("/collections", asyncHandler(listCollections));
router.get("/collections/:handle", asyncHandler(getCollection));

// Engagement
router.post("/contact", asyncHandler(submitContact));
router.post("/newsletter", asyncHandler(subscribeNewsletter));

// Public store settings (homepage section visibility, payment methods, …)
router.get("/settings", asyncHandler(getSettings));

// Storefront chat widget
router.post("/chat", asyncHandler(submitChat));

// Saved delivery addresses (per customer, keyed by phone)
// Customer address book — identity comes from the signed session.
router.get("/addresses", requireCustomer("query.phone"), asyncHandler(listAddresses));
router.post("/addresses", requireCustomer("body.customerPhone"), asyncHandler(createAddress));
router.patch("/addresses/:id", requireCustomer("body.customerPhone"), asyncHandler(updateAddress));
router.post("/addresses/:id/default", requireCustomer("body.customerPhone"), asyncHandler(setDefaultAddress));
router.delete("/addresses/:id", requireCustomer("query.phone", "body.customerPhone"), asyncHandler(deleteAddress));

// Cron entrypoint — protected by CRON_SECRET (checked inside the handler,
// not requireAdmin, since Vercel Cron authenticates differently). GET, not
// POST: Vercel Cron Jobs always send a GET request, no way to configure that.
router.get("/jobs/shipment/run", asyncHandler(runShipmentJobs));

// Delhivery webhook — the path token is the auth (checked inside the handler).
router.post("/webhooks/delhivery/:token", asyncHandler(delhiveryWebhook));

// Shiprocket tracking webhook. Path deliberately avoids "sr", "kr",
// "shiprocket" and "kartrocket", which Shiprocket refuses in webhook URLs.
router.post("/webhooks/courier/ship-events", asyncHandler(courierEventsWebhook));
// WhatsApp delivery statuses (Meta "messages" webhook) — signature-verified.
router.get("/webhooks/whatsapp", whatsappWebhookVerify);
router.post("/webhooks/whatsapp", asyncHandler(whatsappWebhookReceive));
// Razorpay payment webhook (payment.captured / order.paid / payment.failed).
router.post("/webhooks/razorpay", asyncHandler(razorpayWebhook));
// Simulated Shiprocket label/manifest PDFs. 404 unless SHIPROCKET_MODE=mock
// outside production (checked inside the handler).
router.get("/dev/shiprocket-mock/:kind/:file", asyncHandler(mockShiprocketDocument));

// Analytics — public heartbeat from storefront visitors (live-visitor tracking)
router.post("/track", asyncHandler(trackVisit));
router.post("/track/leave", asyncHandler(trackLeave));
router.post("/analytics/pageview", asyncHandler(recordPageView));
router.post("/analytics/cart-add", asyncHandler(recordCartAdd));
router.post("/cart/sync", asyncHandler(syncCustomerCart));

// Wishlist / likes (public)
router.post("/wishlist/toggle", asyncHandler(toggleLike));
router.get("/wishlist", asyncHandler(listLikes));

// Orders
// Purchasing and cancelling need a signed-in customer in EVERY auth mode
// (requireSignedIn): no guest checkout, no acting for a phone number by name.
// Sign-in first, so the rate limit counts the session's phone.
router.post(
  "/orders",
  requireSignedIn("body.phone"),
  sharedRateLimit({ bucket: "order-create", windowSeconds: 60, max: 10 }),
  asyncHandler(createOrder),
);
router.get("/orders", requireCustomer("query.phone"), asyncHandler(listOrdersByPhone));
router.get("/orders/:id", requireCustomer(), asyncHandler(getOrder));
// Customer-initiated cancellation of an eligible order.
router.patch("/orders/:id/cancel", requireSignedIn("body.phone"), asyncHandler(cancelOrder));

// Payments (Razorpay online checkout: create order → verify signature → place)
router.post(
  "/payments/razorpay/order",
  requireSignedIn("body.phone"),
  sharedRateLimit({ bucket: "payment-create", windowSeconds: 60, max: 15 }),
  asyncHandler(createPaymentOrder),
);
router.post(
  "/payments/razorpay/verify",
  requireSignedIn("body.phone"),
  sharedRateLimit({ bucket: "payment-verify", windowSeconds: 60, max: 20 }),
  asyncHandler(verifyPayment),
);

// Returns / replacements (child records under an order)
router.post("/returns", requireCustomer(), asyncHandler(createReturn));
router.get("/returns", requireCustomer("query.phone"), asyncHandler(listReturnsByPhone));

// Offers — public: the active offer (for the announcement bar + promo popup)
router.get("/offers/active", asyncHandler(getActiveOfferPublic));
// Offers — public: preview/apply the active offer to a cart (+ optional code)
router.post("/offers/apply", asyncHandler(applyOffer));

// Auth — email + password, commented out in favor of phone OTP below.
// router.post("/auth/register", asyncHandler(register));
// router.post("/auth/login", asyncHandler(login));
router.get("/auth/me", asyncHandler(me));

// Phone OTP login
router.post(
  "/auth/phone/start",
  sharedRateLimit({
    bucket: "otp-start",
    windowSeconds: 600,
    max: 5,
    message: "Too many verification codes requested. Please wait a few minutes.",
  }),
  asyncHandler(startPhoneOtp),
);
router.post(
  "/auth/phone/verify",
  sharedRateLimit({ bucket: "otp-verify", windowSeconds: 600, max: 15 }),
  asyncHandler(verifyPhoneOtp),
);
router.patch("/auth/profile", requireCustomer("body.phone"), asyncHandler(updateProfileName));

// Admin — everything under /admin requires the admin key (x-admin-key header).
router.use("/admin", requireAdmin);
// Lightweight endpoint the frontend uses to validate the entered key.
router.get("/admin/verify", (_req, res) => res.json({ ok: true }));
router.put("/admin/settings", asyncHandler(updateSettings));
router.get("/admin/chat", asyncHandler(listChat));
router.patch("/admin/chat/:id", asyncHandler(setChatStatus));
router.delete("/admin/chat/:id", asyncHandler(deleteChat));

// Notifications — derived from existing records on read; nothing writes events.
router.get("/admin/notifications", asyncHandler(listNotifications));
router.post("/admin/notifications/read", asyncHandler(markNotificationsRead));
router.post("/admin/upload", upload.single("file"), asyncHandler(uploadImage));
router.post("/admin/products", asyncHandler(createProduct));
router.put("/admin/products/:handle", asyncHandler(updateProduct));
router.delete("/admin/products/:handle", asyncHandler(deleteProduct));
// Which collections a product belongs to — read by the product form so it can
// prefill its Collections checkboxes (writes go through the product payload).
router.get("/admin/products/:handle/collections", asyncHandler(getProductCollections));
// Inventory
router.get("/admin/inventory", asyncHandler(listInventory));
// Low-stock alerts on the dashboard (threshold is an admin setting, default 10).
router.get("/admin/stock-alerts", asyncHandler(getStockAlerts));
router.post("/admin/stock-alerts/:id/acknowledge", asyncHandler(ackStockAlert));
router.put("/admin/stock-alerts/threshold", asyncHandler(putStockAlertThreshold));
router.patch("/admin/inventory/:handle", asyncHandler(updateInventory));
// Collections
router.get("/admin/collections", asyncHandler(listAdminCollections));
router.post("/admin/collections", asyncHandler(createCollection));
router.put("/admin/collections/:handle", asyncHandler(updateCollection));
router.delete("/admin/collections/:handle", asyncHandler(deleteCollection));
router.put("/admin/collections/:handle/products", asyncHandler(setCollectionProducts));
router.get("/admin/stats", asyncHandler(getStats));
router.get("/admin/live", asyncHandler(getLiveVisitors));
router.get("/admin/live/customers", asyncHandler(getOnlineCustomers));
router.get("/admin/analytics", asyncHandler(getAnalytics));
router.get("/admin/abandoned", asyncHandler(getAbandonedCustomers));
router.get("/admin/whatsapp/health", asyncHandler(whatsappHealth));
router.post("/admin/whatsapp/test", asyncHandler(whatsappTest));
// Verifies each order/refund template against what Meta actually has approved
// (name, language, status, variable count) — a mismatch is otherwise only
// discovered when a real customer misses a real message.
router.get("/admin/whatsapp/templates", asyncHandler(whatsappTemplates));
router.get("/admin/whatsapp/deliveries", asyncHandler(whatsappDeliveries));
// Sends one lifecycle template with sample values, to any number.
router.post("/admin/whatsapp/notify-test", asyncHandler(whatsappNotifyTest));
router.get("/admin/orders", asyncHandler(listAllOrders));
router.get("/admin/orders/deleted", asyncHandler(listDeletedOrders));
router.get("/admin/orders/:id", asyncHandler(getAdminOrder));
router.delete("/admin/orders/:id", asyncHandler(deleteAdminOrder));
router.post("/admin/orders/:id/restore", asyncHandler(restoreAdminOrder));
router.delete("/admin/orders/:id/permanent", asyncHandler(purgeAdminOrder));
// Every WhatsApp message sent (or skipped, or failed) for one order.
router.get("/admin/orders/:id/notifications", asyncHandler(orderWhatsappLog));
router.get("/admin/orders/:orderId/shipment", asyncHandler(getShipmentForOrder));
router.get("/admin/orders/:orderId/shipment/track", asyncHandler(trackShipmentForOrder));
router.get("/admin/shipping/serviceability", asyncHandler(checkServiceabilityAction));
router.get("/admin/shipping/recovery", asyncHandler(listShipmentRecoveryAction));
router.post("/admin/orders/:orderId/shipment/recover-to-delhivery", asyncHandler(recoverShipmentToDelhiveryAction));
router.get("/admin/orders/:orderId/shipment/couriers", asyncHandler(listCouriersForOrder));
router.post("/admin/orders/:orderId/shipment/awb", asyncHandler(assignAwbAction));
router.post("/admin/orders/:orderId/shipment/pickup", asyncHandler(requestPickupAction));
router.post("/admin/orders/:orderId/shipment/label", asyncHandler(regenerateLabelAction));
router.post("/admin/orders/:orderId/shipment/manifest", asyncHandler(generateManifestAction));
router.post("/admin/shipments/drain", asyncHandler(drainShipmentJobs));
router.post("/admin/orders/:orderId/shipment", asyncHandler(createShipmentAction));
router.post("/admin/orders/:id/cancel", asyncHandler(cancelAdminOrder));
router.get("/admin/customers", asyncHandler(listCustomers));
router.get("/admin/customers/:phone/activity", asyncHandler(customerActivity));
router.get("/admin/accounts", asyncHandler(getAccounts));
router.get("/admin/subscribers", asyncHandler(listSubscribers));
router.get("/admin/contacts", asyncHandler(listContacts));
router.patch("/admin/contacts/:id", asyncHandler(setContactHandled));
router.delete("/admin/contacts/:id", asyncHandler(deleteContact));
router.get("/admin/returns", asyncHandler(listAllReturns));
router.patch("/admin/returns/:id", asyncHandler(updateReturnStatus));
router.delete("/admin/returns/:id", asyncHandler(deleteReturn));
router.get("/admin/offers", asyncHandler(listOffers));
router.post("/admin/offers", asyncHandler(createOffer));
router.put("/admin/offers/:id", asyncHandler(updateOffer));
router.patch("/admin/offers/:id/active", asyncHandler(setOfferActive));
router.delete("/admin/offers/:id", asyncHandler(deleteOffer));
