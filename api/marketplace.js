import { createClient } from "@supabase/supabase-js";
import { createCipheriv, createDecipheriv, createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { Resend } from "resend";
import { buildMarketplaceEmail, buildMarketplaceGuestEmail, buildMarketplaceProductUpdateEmail } from "./_marketplaceEmail.js";
import { fetchPremblySession, findPremblySession, hasPremblyWidgetConfiguration, premblyClientConfiguration, premblySessionId, premblySessionReference, premblyWidgetOutcome } from './_marketplaceVerification.js';
import { validateMarketplaceFile, createUploadUrl, verifyUploadedFile, createDownloadUrl } from './_marketplaceStorage.js';
import { scanMarketplaceAsset, checkMarketplaceAssetScan, supportsAutomaticMediaReview } from './_marketplaceScanner.js';
import { requireVerifiedClerkUser, requireVerifiedClerkAdmin } from "./_clerkAuth.js";
import { verifyFlutterwaveReference } from "./_walletFundingWebhook.js";
import { rejectDisallowedOrigin } from "./_httpSecurity.js";
import { getSavedPurchaseCode, savePurchaseCode } from './_savedPurchaseCode.js';
import { computeMarketplaceTrustScore } from "../shared/marketplaceTrust.js";
import { encryptMarketplaceAdToken, sendMarketplacePurchaseEvents } from "./_marketplaceAds.js";
import {
  MarketplaceReferralError,
  ensureOpenReferralAgreement,
  normalizeMarketplaceReferralCode,
  resolveMarketplaceReferral,
} from './_marketplaceReferral.js';

const text = (value) => String(value || "").trim();
const slugify = (value) => text(value).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 72);
const isUrl = (value) => {
  try { const url = new URL(text(value)); return url.protocol === 'https:' && !url.username && !url.password && text(value).length <= 2048; }
  catch { return false; }
};
const isEmail = (value) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text(value)) && text(value).length <= 254;
const idempotencyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/;
// Launch mode is deliberately frictionless: a completed, validated upload is
// ready to sell immediately. Set this variable to "false" only if Plugsy
// deliberately returns to manual/third-party file review in future.
const automaticallyApproveUploads = () => text(process.env.MARKETPLACE_AUTO_APPROVE_UPLOADS).toLowerCase() !== 'false';
const marketplaceRulesVersion = "marketplace-rules-v1";
const verificationConsentVersion = "seller-identity-v2-2026-10-02";
const SELLER_MILESTONE_DEFINITIONS = [
  {
    code: 'sales_10000000',
    target: 10_000_000,
    metric: 'sales',
    label: '₦10,000,000 total sales',
    reward: 'Plugsy T-shirt + ₦20,000 reward',
    cashReward: 20_000,
  },
  {
    code: 'sales_50000000',
    target: 50_000_000,
    metric: 'sales',
    label: '₦50,000,000 total sales',
    reward: 'Plugsy Bronze Award + ₦100,000 reward',
    cashReward: 100_000,
  },
  {
    code: 'volume_100000000',
    target: 100_000_000,
    metric: 'volume',
    label: '₦100,000,000 total volume',
    reward: 'Verification + ₦150,000 reward + Silver Medal Award',
    cashReward: 150_000,
  },
];
const milestoneMetricValue = (milestone, totals) =>
  milestone.metric === 'volume' ? Number(totals?.grossVolume || 0) : Number(totals?.sellerRevenue || 0);
const listingFields = "id,seller_id,title,slug,summary,description,category,price,sale_price,sale_ends_at,currency,cover_image_url,delivery_label,visibility,status,resale_policy,resale_commission_percent,published_at,created_at,updated_at";
const ownerListingFields = `${listingFields},delivery_url,private_access_token,terms_version,delivery_asset_id`;

const activeSale = (listing, now = Date.now()) => {
  const normalPrice = Number(listing?.price || 0);
  const salePrice = Number(listing?.sale_price);
  const endsAt = Date.parse(listing?.sale_ends_at || "");
  const active = Number.isFinite(salePrice) && salePrice > 0 && salePrice < normalPrice && Number.isFinite(endsAt) && endsAt > now;
  return {
    active,
    normalPrice,
    effectivePrice: active ? salePrice : normalPrice,
    salePrice: active ? salePrice : null,
    saleEndsAt: active ? listing.sale_ends_at : null,
  };
};

const getClient = () => {
  const url = text(process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL);
  const key = text(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!url || !key) throw new Error("MARKETPLACE_CONFIG_REQUIRED");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false }, db: { schema: "public" } });
};

async function loadListingDeliveries(supabase, listingId) {
  const { data, error } = await supabase.from('marketplace_listing_deliveries')
    .select('id,kind,asset_id,delivery_url,label,description,sort_order,created_at,updated_at')
    .eq('listing_id', listingId).order('sort_order', { ascending: true }).order('created_at', { ascending: true });
  if (error && error.code !== '42P01') throw error;
  return data || [];
}

async function queueProductUpdateNotifications(supabase, listingId, title) {
  const [{ data: orders, error: orderError }, { data: guestOrders, error: guestError }] = await Promise.all([
    supabase.from('marketplace_orders').select('buyer_id').eq('listing_id', listingId).eq('payment_status', 'paid'),
    supabase.from('marketplace_guest_orders').select('buyer_email').eq('listing_id', listingId).eq('payment_status', 'paid'),
  ]);
  if (orderError || guestError) throw orderError || guestError;
  const buyerIds = [...new Set((orders || []).map((row) => text(row.buyer_id)).filter(Boolean))];
  let profiles = [];
  if (buyerIds.length) {
    const result = await supabase.from('profiles').select('clerk_id,email').in('clerk_id', buyerIds);
    if (result.error) throw result.error;
    profiles = result.data || [];
  }
  const rows = [
    ...profiles.filter((profile) => isEmail(profile.email)).map((profile) => ({ listing_id: listingId, buyer_id: profile.clerk_id, title, message: `The seller updated ${title}. You can download the latest version from your Plugsy library.` })),
    ...(guestOrders || []).filter((row) => isEmail(row.buyer_email)).map((row) => ({ listing_id: listingId, buyer_email: row.buyer_email, title, message: `The seller updated ${title}. Open your original Plugsy delivery email to download the latest version.` })),
  ];
  if (!rows.length) return 0;
  const { error } = await supabase.from('marketplace_product_update_notifications').insert(rows);
  if (error && error.code !== '42P01') throw error;
  return rows.length;
}

const readBody = (req) => {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body !== "string") return {};
  try { return JSON.parse(req.body); } catch { return {}; }
};

const send = (res, status, code, error, extra = {}) =>
  res.status(status).json({ success: false, code, error, ...extra });

const purchaseFailure = (error) => {
  const message = text(error?.message || error).toUpperCase();
  const known = {
    INSUFFICIENT_FUNDS: [402, "INSUFFICIENT_WALLET_FUNDS", "Your Plugsy Wallet balance is too low for this purchase. Fund your wallet and try again."],
    LISTING_NOT_AVAILABLE: [409, "PRODUCT_UNAVAILABLE", "This product is no longer available. Refresh the page and choose another product."],
    SELF_PURCHASE_NOT_ALLOWED: [400, "SELF_PURCHASE_NOT_ALLOWED", "You cannot buy your own product."],
    SELLER_VERIFICATION_REQUIRED: [409, "SELLER_NOT_READY", "This seller is not yet approved to receive marketplace purchases."],
    SELLER_PLAN_EXPIRED: [409, "SELLER_PLAN_EXPIRED", "This seller's public marketplace access has expired."],
    PRIVATE_LISTING_ACCESS_DENIED: [403, "PRIVATE_PRODUCT_ACCESS_DENIED", "This private product link is not valid."],
    FILE_NOT_READY: [409, "PRODUCT_FILE_UNAVAILABLE", "The seller's product file is still under security review. Please try again later."],
    DELIVERY_REQUIRED: [409, "PRODUCT_DELIVERY_UNAVAILABLE", "This product is missing its delivery setup. Please contact the seller."],
    PROFILE_NOT_FOUND: [409, "WALLET_PROFILE_UNAVAILABLE", "Your wallet is still being set up. Refresh once, then try again."],
    IDEMPOTENCY_KEY_REUSED: [409, "PURCHASE_RETRY_CONFLICT", "This purchase is already being processed. Please check My library before trying again."],
  };
  for (const [match, value] of Object.entries(known)) if (message.includes(match)) return value;
  return [409, "MARKETPLACE_PURCHASE_FAILED", "This purchase could not be completed. Your wallet was not charged twice."];
};

export const trustScoreForSeller = (seller) => {
  return computeMarketplaceTrustScore({
    completedOrders: seller?.completed_orders_count,
    upheldDisputes: seller?.upheld_disputes_count,
  });
};

export const canPublishPublicly = (seller, now = Date.now()) => seller?.verification_status === 'verified' && seller?.public_selling_enabled === true && seller?.marketplace_restricted !== true && Date.parse(seller?.public_plan_expires_at || '') > now;

export const publicListing = (listing, seller) => ({
  ...(() => {
    const sale = activeSale(listing);
    return { price: sale.effectivePrice, originalPrice: sale.active ? sale.normalPrice : null, salePrice: sale.salePrice, saleEndsAt: sale.saleEndsAt };
  })(),
  id: listing.id,
  sellerId: listing.seller_id,
  title: listing.title,
  slug: listing.slug,
  summary: listing.summary,
  description: listing.description,
  category: listing.category,
  currency: listing.currency || "NGN",
  coverImageUrl: listing.cover_image_url || null,
  deliveryLabel: listing.delivery_label || "Open product",
  resalePolicy: listing.resale_policy,
  resaleCommissionPercent: listing.resale_commission_percent === null ? null : Number(listing.resale_commission_percent),
  fee: seller ? (() => {
    const premium = seller.public_selling_enabled === true && Date.parse(seller.public_plan_expires_at || "") > Date.now();
    const percent = premium ? 3 : 6;
    const paidBy = seller.marketplace_fee_paid_by === "seller" ? "seller" : "buyer";
    const sale = activeSale(listing);
    const amount = Math.round(sale.effectivePrice * percent) / 100;
    return { percent, paidBy, amount, total: sale.effectivePrice + (paidBy === "buyer" ? amount : 0) };
  })() : null,
  publishedAt: listing.published_at || null,
  seller: seller ? {
    trustScore: trustScoreForSeller(seller),
    verified: seller.verification_status === "verified",
    completedOrders: Number(seller.completed_orders_count || 0),
    id: seller.user_id,
    name: seller.display_name || "Plugsy creator",
    username: seller.username || null,
    avatar: seller.avatar_url || null,
    adPixels: seller.ad_pixels || null,
  } : { trustScore: null, verified: false, completedOrders: 0 },
});

const publicContactMethods = (row) => ({
  plugsyInbox: row?.plugsy_inbox_enabled !== false,
  whatsappUrl: text(row?.whatsapp_url) || null,
  telegramUrl: text(row?.telegram_url) || null,
});

async function loadSellerContactPreferences(supabase, sellerId) {
  const { data, error } = await supabase.from('marketplace_seller_contact_preferences')
    .select('plugsy_inbox_enabled,whatsapp_url,telegram_url,updated_at')
    .eq('seller_id', sellerId).maybeSingle();
  // The marketplace remains available until this additive migration has run.
  if (error && !['42P01', 'PGRST205'].includes(error.code)) throw error;
  return publicContactMethods(data);
}

async function loadRelatedProducts(supabase, listing, seller) {
  const { data: links, error } = await supabase.from('marketplace_listing_related_products')
    .select('related_listing_id,sort_order').eq('listing_id', listing.id)
    .order('sort_order', { ascending: true }).limit(2);
  if (error && !['42P01', 'PGRST205'].includes(error.code)) throw error;
  const ids = (links || []).map((row) => row.related_listing_id).filter(Boolean);
  if (!ids.length) return [];
  const { data: listings, error: listingError } = await supabase.from('marketplace_listings').select(listingFields)
    .in('id', ids).eq('seller_id', listing.seller_id).eq('visibility', 'public').eq('status', 'published');
  if (listingError) throw listingError;
  const byId = new Map((listings || []).map((item) => [item.id, item]));
  return ids.map((id) => byId.get(id)).filter(Boolean).map((item) => publicListing(item, seller));
}

export const allowedListingPayload = (body) => {
  const title = text(body.title);
  const summary = text(body.summary);
  const description = text(body.description);
  const category = text(body.category).toLowerCase();
  const price = Number(body.price);
  const rawSalePrice = body.salePrice;
  const rawSaleEndsAt = text(body.saleEndsAt);
  const salePrice = rawSalePrice === "" || rawSalePrice === null || rawSalePrice === undefined ? null : Number(rawSalePrice);
  const saleEndsAt = rawSaleEndsAt ? new Date(rawSaleEndsAt) : null;
  const coverImageUrl = text(body.coverImageUrl);
  const deliveryUrl = text(body.deliveryUrl);
  const deliveryLabel = text(body.deliveryLabel) || "Open product";
  const visibility = text(body.visibility || "private");
  const resalePolicy = text(body.resalePolicy || "not_allowed");
  const resaleCommissionPercent = body.resaleCommissionPercent === "" || body.resaleCommissionPercent === null || body.resaleCommissionPercent === undefined
    ? null
    : Number(body.resaleCommissionPercent);
  if (title.length < 3 || title.length > 100) return { error: "Use a listing title between 3 and 100 characters." };
  if (summary.length > 220 || description.length > 8000) return { error: "Your listing text is too long." };
  if (description.length < 20) return { error: "Add a product description of at least 20 characters so buyers know exactly what they will receive." };
  if (!/^[a-z0-9_-]{2,48}$/.test(category)) return { error: "Choose a valid category." };
  if (!Number.isFinite(price) || price < 100 || price > 10_000_000) return { error: "Set a price between ₦100 and ₦10,000,000." };
  if ((salePrice === null) !== !rawSaleEndsAt) return { error: "Add both a sale price and an end date, or leave both blank." };
  if (salePrice !== null && (!Number.isFinite(salePrice) || salePrice < 100 || salePrice >= price)) return { error: "Your sale price must be at least ₦100 and lower than the normal price." };
  if (saleEndsAt && (!Number.isFinite(saleEndsAt.getTime()) || saleEndsAt.getTime() <= Date.now())) return { error: "Choose a future date and time for your sale to end." };
  if (coverImageUrl && !isUrl(coverImageUrl)) return { error: "Cover image must be a secure URL." };
  if (deliveryUrl && !isUrl(deliveryUrl)) return { error: "Delivery link must be a secure URL." };
  if (deliveryLabel.length < 2 || deliveryLabel.length > 80) return { error: "Delivery label must be between 2 and 80 characters." };
  if (!['private', 'public'].includes(visibility)) return { error: "Choose private or public visibility." };
  if (!['not_allowed', 'fixed_percent', 'approval_required'].includes(resalePolicy)) return { error: "Choose a valid resale policy." };
  if (resalePolicy === 'fixed_percent' && (!Number.isFinite(resaleCommissionPercent) || resaleCommissionPercent < 1 || resaleCommissionPercent > 80)) {
    return { error: "Fixed resale commission must be between 1% and 80%." };
  }
  return {
    payload: {
      title, summary, description, category, price, sale_price: salePrice, sale_ends_at: saleEndsAt ? saleEndsAt.toISOString() : null, cover_image_url: coverImageUrl || null,
      delivery_url: deliveryUrl || null, delivery_label: deliveryLabel, visibility, resale_policy: resalePolicy,
      resale_commission_percent: resalePolicy === 'fixed_percent' ? resaleCommissionPercent : null,
    },
  };
};

async function requireActor(req, res) {
  return requireVerifiedClerkUser(req, res);
}

async function hasAcceptedMarketplaceRules(supabase, userId) {
  const { data, error } = await supabase
    .from("marketplace_user_rule_acceptances")
    .select("rules_version")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return data?.rules_version === marketplaceRulesVersion;
}

async function marketplaceOnboarding(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const supabase = getClient();
  const { data, error } = await supabase
    .from("marketplace_user_rule_acceptances")
    .select("rules_version,accepted_at")
    .eq("user_id", actor.userId)
    .maybeSingle();
  if (error) {
    // Rules acknowledgement must never make the live marketplace unusable.
    // During a schema-cache refresh or partial migration, keep the customer in
    // the marketplace and let a later visit retry the acknowledgement lookup.
    console.error("[marketplace-onboarding] lookup unavailable", error.code || error.message);
    return res.status(200).json({ success: true, accepted: true, acceptedAt: null, rulesVersion: marketplaceRulesVersion, persistencePending: true });
  }
  return res.status(200).json({ success: true, accepted: data?.rules_version === marketplaceRulesVersion, acceptedAt: data?.accepted_at || null, rulesVersion: marketplaceRulesVersion });
}

async function acceptMarketplaceOnboarding(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = readBody(req);
  if (body.rulesAccepted !== true) return send(res, 400, "MARKETPLACE_RULES_REQUIRED", "Read and acknowledge the Marketplace rules to continue.");
  const supabase = getClient();
  const now = new Date().toISOString();
  const { error } = await supabase.from("marketplace_user_rule_acceptances").upsert({
    user_id: actor.userId,
    rules_version: marketplaceRulesVersion,
    accepted_at: now,
    updated_at: now,
  }, { onConflict: "user_id" });
  if (error) {
    console.error("[marketplace-onboarding] save unavailable", error.code || error.message);
    return res.status(200).json({ success: true, accepted: true, rulesVersion: marketplaceRulesVersion, persistencePending: true });
  }
  return res.status(200).json({ success: true, accepted: true, rulesVersion: marketplaceRulesVersion, persistencePending: false });
}

async function loadSellers(supabase, sellerIds) {
  const ids = [...new Set(sellerIds.map(text).filter(Boolean))];
  if (!ids.length) return new Map();
  const [sellerResult, profileResult, adResult, restrictionResult] = await Promise.all([
    supabase
      .from("marketplace_seller_profiles")
      .select("user_id,trust_score,verification_status,public_selling_enabled,public_plan_expires_at,marketplace_fee_paid_by,completed_orders_count,upheld_disputes_count")
      .in("user_id", ids),
    supabase
      .from("profile_directory_v1")
      .select("clerk_id,username,full_name,profile_pic_url,image_url")
      .in("clerk_id", ids),
    supabase.from("marketplace_ad_integrations").select("seller_id,meta_pixel_id,tiktok_pixel_id").in("seller_id", ids),
    supabase.from("marketplace_seller_restrictions").select("seller_id,reason,expires_at").in("seller_id", ids).eq("status", "active").gt("expires_at", new Date().toISOString()),
  ]);
  // Ad integrations decorate cards but are not required to browse or buy.
  // Never let a missing/stale optional ad table blank the live marketplace.
  const adsUnavailable = Boolean(adResult.error);
  if (adsUnavailable) console.error("[marketplace-browse] optional ad pixels unavailable", adResult.error.code || adResult.error.message);
  if (sellerResult.error || profileResult.error) throw sellerResult.error || profileResult.error;
  const profiles = new Map((profileResult.data || []).map((profile) => [profile.clerk_id, profile]));
  const adPixels = new Map((adsUnavailable ? [] : adResult.data || []).map((row) => [row.seller_id, { metaPixelId: row.meta_pixel_id || null, tiktokPixelId: row.tiktok_pixel_id || null }]));
  // Restrictions are an additive safety layer. During the short period before
  // its migration is applied, Marketplace remains available rather than
  // blanking live listings because a newly-added table is not yet visible.
  const restrictions = new Map((restrictionResult.error ? [] : restrictionResult.data || []).map((row) => [row.seller_id, row]));
  return new Map((sellerResult.data || []).map((seller) => {
    const profile = profiles.get(seller.user_id);
    return [seller.user_id, {
      ...seller,
      display_name: profile?.full_name || profile?.username || "Plugsy creator",
      username: profile?.username || null,
      avatar_url: profile?.profile_pic_url || profile?.image_url || null,
      ad_pixels: adPixels.get(seller.user_id) || null,
      marketplace_restricted: restrictions.has(seller.user_id),
      marketplace_restriction: restrictions.get(seller.user_id) || null,
    }];
  }));
}

async function liftExpiredSellerRestrictions(supabase) {
  const now = new Date().toISOString();
  const { data: expired, error } = await supabase.from('marketplace_seller_restrictions')
    .select('id,seller_id,public_selling_was_enabled')
    .eq('status', 'active').lte('expires_at', now).limit(100);
  if (error) {
    if (!['42P01', 'PGRST205'].includes(error.code)) console.error('[marketplace] restriction expiry check unavailable', error.code || error.message);
    return;
  }
  for (const restriction of expired || []) {
    const { data: lifted, error: liftError } = await supabase.from('marketplace_seller_restrictions')
      .update({ status: 'lifted', lifted_at: now, lift_note: 'Restriction ended automatically.', updated_at: now })
      .eq('id', restriction.id).eq('status', 'active').select('id').maybeSingle();
    if (liftError || !lifted) continue;
    if (restriction.public_selling_was_enabled) {
      await supabase.from('marketplace_seller_profiles').update({ public_selling_enabled: true, updated_at: now }).eq('user_id', restriction.seller_id);
    }
  }
}

async function followedSellers(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const supabase = getClient();
  const { data, error } = await supabase
    .from('marketplace_seller_follows')
    .select('seller_id')
    .eq('follower_id', actor.userId)
    .order('created_at', { ascending: false });
  if (error) throw error;
  return res.status(200).json({ success: true, sellerIds: (data || []).map((row) => row.seller_id) });
}

async function setSellerFollow(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = readBody(req);
  const sellerId = text(body.sellerId);
  const follow = body.follow === true;
  if (!/^user_[A-Za-z0-9]+$/.test(sellerId)) return send(res, 400, 'SELLER_ID_INVALID', 'Choose a valid seller.');
  if (sellerId === actor.userId) return send(res, 400, 'SELF_FOLLOW_NOT_ALLOWED', 'You cannot follow your own store.');
  const supabase = getClient();
  const { data: seller, error: sellerError } = await supabase
    .from('marketplace_seller_profiles')
    .select('user_id')
    .eq('user_id', sellerId)
    .maybeSingle();
  if (sellerError) throw sellerError;
  if (!seller) return send(res, 404, 'SELLER_NOT_FOUND', 'This seller is no longer available.');
  if (follow) {
    const { error } = await supabase.from('marketplace_seller_follows')
      .upsert({ follower_id: actor.userId, seller_id: sellerId }, { onConflict: 'follower_id,seller_id', ignoreDuplicates: true });
    if (error) throw error;
  } else {
    const { error } = await supabase.from('marketplace_seller_follows')
      .delete().eq('follower_id', actor.userId).eq('seller_id', sellerId);
    if (error) throw error;
  }
  return res.status(200).json({ success: true, following: follow, sellerId });
}

async function creatorProfile(req, res) {
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || "localhost"}`);
  const sellerId = text(req.query?.sellerId || url.searchParams.get("sellerId"));
  if (!/^user_[A-Za-z0-9]+$/.test(sellerId)) return send(res, 404, "CREATOR_NOT_FOUND", "This creator is unavailable.");
  const supabase = getClient();
  const sellers = await loadSellers(supabase, [sellerId]);
  const seller = sellers.get(sellerId);
  if (!seller) return send(res, 404, "CREATOR_NOT_FOUND", "This creator is unavailable.");
  const [{ data: listings, error: listingError }, { count, error: followerError }, { data: followingRows, error: followingError }, reviewResult] = await Promise.all([
    supabase.from("marketplace_listings").select(listingFields).eq("seller_id", sellerId).eq("visibility", "public").eq("status", "published").order("published_at", { ascending: false }).limit(48),
    supabase.from("marketplace_seller_follows").select("seller_id", { count: "exact", head: true }).eq("seller_id", sellerId),
    supabase.from("marketplace_seller_follows").select("seller_id").eq("follower_id", sellerId).order("created_at", { ascending: false }).limit(12),
    supabase.from("marketplace_product_reviews").select("id,buyer_id,rating,body,seller_response,created_at").eq("seller_id", sellerId).eq("status", "published").order("created_at", { ascending: false }).limit(50),
  ]);
  if (listingError || followerError || followingError) throw listingError || followerError || followingError;
  if (reviewResult.error && !["42P01", "PGRST205"].includes(reviewResult.error.code)) throw reviewResult.error;
  const followingIds = (followingRows || []).map((row) => row.seller_id);
  const followingCreators = await loadSellers(supabase, followingIds);
  const reviewRows = reviewResult.data || [];
  const reviewerIds = [...new Set(reviewRows.map((review) => text(review.buyer_id)).filter(Boolean))];
  const { data: reviewerProfiles, error: reviewerError } = reviewerIds.length
    ? await supabase.from("profile_directory_v1").select("clerk_id,username,full_name,profile_pic_url,image_url").in("clerk_id", reviewerIds)
    : { data: [], error: null };
  if (reviewerError) throw reviewerError;
  const reviewerById = new Map((reviewerProfiles || []).map((profile) => [profile.clerk_id, profile]));
  const ratings = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  reviewRows.forEach((review) => { ratings[review.rating] = (ratings[review.rating] || 0) + 1; });
  const reviewSummary = { count: reviewRows.length, average: reviewRows.length ? reviewRows.reduce((sum, review) => sum + Number(review.rating || 0), 0) / reviewRows.length : null, ratings };
  return res.status(200).json({
    success: true,
    creator: {
      id: sellerId,
      name: seller.display_name || "Plugsy creator",
      username: seller.username || null,
      avatar: seller.avatar_url || null,
      verified: seller.verification_status === "verified",
      trustScore: trustScoreForSeller(seller),
      completedOrders: Number(seller.completed_orders_count || 0),
      followers: Number(count || 0),
      following: followingIds.length,
    },
    listings: (listings || []).filter((listing) => canPublishPublicly(seller)).map((listing) => publicListing(listing, seller)),
    reviewSummary,
    reviews: reviewRows.map((review) => {
      const buyer = reviewerById.get(review.buyer_id);
      return { id: review.id, rating: review.rating, body: review.body, sellerResponse: review.seller_response || null, createdAt: review.created_at, buyer: { name: buyer?.full_name || buyer?.username || "Verified buyer", avatar: buyer?.profile_pic_url || buyer?.image_url || null } };
    }),
    followingCreators: followingIds.map((id) => {
      const creator = followingCreators.get(id);
      return creator ? { id, name: creator.display_name || "Plugsy creator", username: creator.username || null, avatar: creator.avatar_url || null, verified: creator.verification_status === "verified" } : null;
    }).filter(Boolean),
  });
}

async function followingFeed(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const supabase = getClient();
  const { data: follows, error: followError } = await supabase.from("marketplace_seller_follows").select("seller_id").eq("follower_id", actor.userId).order("created_at", { ascending: false }).limit(100);
  if (followError) throw followError;
  const sellerIds = (follows || []).map((row) => row.seller_id);
  if (!sellerIds.length) return res.status(200).json({ success: true, listings: [] });
  const { data, error } = await supabase.from("marketplace_listings").select(listingFields).in("seller_id", sellerIds).eq("visibility", "public").eq("status", "published").order("published_at", { ascending: false }).limit(48);
  if (error) throw error;
  const sellers = await loadSellers(supabase, sellerIds);
  return res.status(200).json({ success: true, listings: (data || []).filter((listing) => canPublishPublicly(sellers.get(listing.seller_id))).map((listing) => publicListing(listing, sellers.get(listing.seller_id))) });
}

async function listingComments(req, res) {
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || "localhost"}`);
  const listingId = text(req.query?.listingId || url.searchParams.get("listingId"));
  if (!/^[0-9a-f-]{36}$/i.test(listingId)) return send(res, 400, "COMMENT_LISTING_INVALID", "Choose a valid product.");
  const supabase = getClient();
  if (req.method === "GET") {
    const { data, error } = await supabase.from("marketplace_listing_comments").select("id,author_id,body,created_at").eq("listing_id", listingId).order("created_at", { ascending: false }).limit(100);
    if (error) throw error;
    const authorIds = [...new Set((data || []).map((comment) => comment.author_id))];
    const { data: profiles, error: profileError } = authorIds.length ? await supabase.from("profile_directory_v1").select("clerk_id,username,full_name,profile_pic_url,image_url").in("clerk_id", authorIds) : { data: [], error: null };
    if (profileError) throw profileError;
    const profileById = new Map((profiles || []).map((profile) => [profile.clerk_id, profile]));
    return res.status(200).json({ success: true, comments: (data || []).map((comment) => {
      const author = profileById.get(comment.author_id);
      return { id: comment.id, body: comment.body, createdAt: comment.created_at, author: { id: comment.author_id, name: author?.full_name || author?.username || "Plugsy member", username: author?.username || null, avatar: author?.profile_pic_url || author?.image_url || null } };
    }) });
  }
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = text(readBody(req).body);
  if (body.length < 1 || body.length > 800) return send(res, 400, "COMMENT_INVALID", "Write a comment between 1 and 800 characters.");
  const { data: listing, error: listingError } = await supabase.from("marketplace_listings").select("id,seller_id,visibility,status").eq("id", listingId).maybeSingle();
  if (listingError) throw listingError;
  if (!listing || listing.visibility !== "public" || listing.status !== "published") return send(res, 404, "COMMENT_PRODUCT_UNAVAILABLE", "Comments are only available on live Marketplace products.");
  const sellers = await loadSellers(supabase, [listing.seller_id]);
  if (!canPublishPublicly(sellers.get(listing.seller_id))) return send(res, 404, "COMMENT_PRODUCT_UNAVAILABLE", "Comments are only available on live Marketplace products.");
  const { data, error } = await supabase.from("marketplace_listing_comments").insert({ listing_id: listingId, author_id: actor.userId, body }).select("id,body,created_at").single();
  if (error) throw error;
  return res.status(201).json({ success: true, comment: { id: data.id, body: data.body, createdAt: data.created_at, author: { id: actor.userId, name: actor.name || "Plugsy member", username: null, avatar: null } } });
}

const reviewPayload = (body) => {
  const rating = Number(body?.rating);
  const review = text(body?.body);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5 || review.length < 2 || review.length > 1200) return null;
  return { rating, body: review };
};

async function productReviews(req, res) {
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || "localhost"}`);
  const listingId = text(req.query?.listingId || url.searchParams.get("listingId"));
  if (!/^[0-9a-f-]{36}$/i.test(listingId)) return send(res, 400, "REVIEW_LISTING_INVALID", "Choose a valid product.");
  const supabase = getClient();
  const { data, error } = await supabase.from("marketplace_product_reviews")
    .select("id,buyer_id,rating,body,seller_response,created_at")
    .eq("listing_id", listingId).eq("status", "published").order("created_at", { ascending: false }).limit(50);
  if (error && !["42P01", "PGRST205"].includes(error.code)) throw error;
  const rows = data || [];
  const buyerIds = [...new Set(rows.map((review) => text(review.buyer_id)).filter(Boolean))];
  const { data: profiles, error: profileError } = buyerIds.length
    ? await supabase.from("profile_directory_v1").select("clerk_id,username,full_name,profile_pic_url,image_url").in("clerk_id", buyerIds)
    : { data: [], error: null };
  if (profileError) throw profileError;
  const profileById = new Map((profiles || []).map((profile) => [profile.clerk_id, profile]));
  const reviews = rows.map((review) => {
    const buyer = profileById.get(review.buyer_id);
    return { id: review.id, rating: review.rating, body: review.body, sellerResponse: review.seller_response || null, createdAt: review.created_at, buyer: { name: buyer?.full_name || buyer?.username || "Verified buyer", avatar: buyer?.profile_pic_url || buyer?.image_url || null } };
  });
  const average = reviews.length ? reviews.reduce((sum, review) => sum + Number(review.rating), 0) / reviews.length : null;
  const ratings = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  reviews.forEach((review) => { ratings[review.rating]++; });
  return res.status(200).json({ success: true, reviews, summary: { count: reviews.length, average, ratings } });
}

async function submitProductReview(req, res, guest = false) {
  const body = readBody(req);
  const payload = reviewPayload(body);
  if (!payload) return send(res, 400, "REVIEW_INVALID", "Choose a rating and write a review between 2 and 1,200 characters.");
  const supabase = getClient();
  let reviewRow;
  let existingReviewQuery;
  if (guest) {
    const deliveryToken = text(body.deliveryToken);
    if (!/^[a-f0-9]{32}$/i.test(deliveryToken)) return send(res, 404, "REVIEW_PURCHASE_NOT_FOUND", "This review link is unavailable.");
    const { data: purchase, error } = await supabase.from("marketplace_guest_orders").select("id,listing_id,seller_id").eq("delivery_token", deliveryToken).eq("payment_status", "paid").maybeSingle();
    if (error) throw error;
    if (!purchase) return send(res, 403, "REVIEW_PURCHASE_REQUIRED", "Only confirmed buyers can review this product.");
    reviewRow = { listing_id: purchase.listing_id, seller_id: purchase.seller_id, guest_order_id: purchase.id, reviewer_key: `guest:${purchase.id}`, ...payload };
    existingReviewQuery = supabase.from("marketplace_product_reviews").select("id,rating,body,seller_response,created_at").eq("guest_order_id", purchase.id).maybeSingle();
  } else {
    const actor = await requireActor(req, res);
    if (!actor) return;
    const orderId = text(body.orderId);
    if (!/^[0-9a-f-]{36}$/i.test(orderId)) return send(res, 400, "REVIEW_ORDER_INVALID", "Choose a valid purchase.");
    const { data: purchase, error } = await supabase.from("marketplace_orders").select("id,listing_id,seller_id,buyer_id").eq("id", orderId).eq("buyer_id", actor.userId).eq("payment_status", "paid").maybeSingle();
    if (error) throw error;
    if (!purchase) return send(res, 403, "REVIEW_PURCHASE_REQUIRED", "Only confirmed buyers can review this product.");
    const { data: entitlement, error: entitlementError } = await supabase.from("marketplace_entitlements").select("id").eq("order_id", purchase.id).eq("buyer_id", actor.userId).eq("access_status", "active").maybeSingle();
    if (entitlementError) throw entitlementError;
    if (!entitlement) return send(res, 403, "REVIEW_PURCHASE_REQUIRED", "Refunded or revoked purchases cannot be reviewed.");
    reviewRow = { listing_id: purchase.listing_id, seller_id: purchase.seller_id, order_id: purchase.id, buyer_id: actor.userId, reviewer_key: `account:${actor.userId}`, ...payload };
    existingReviewQuery = supabase.from("marketplace_product_reviews").select("id,rating,body,seller_response,created_at").eq("listing_id", purchase.listing_id).eq("buyer_id", actor.userId).maybeSingle();
  }
  const { data: existingReview, error: existingReviewError } = await existingReviewQuery;
  if (existingReviewError && !["42P01", "PGRST205"].includes(existingReviewError.code)) throw existingReviewError;
  if (existingReview) return res.status(200).json({ success: true, alreadyReviewed: true, review: existingReview });
  const { data, error } = await supabase.from("marketplace_product_reviews")
    .insert({ ...reviewRow, status: "published", updated_at: new Date().toISOString() })
    .select("id,rating,body,seller_response,created_at").single();
  if (error) throw error;
  // Guest purchasers do not have a Plugsy profile, while audit_events requires
  // a real profile actor. Their verified review is still stored against the
  // paid guest order; only account-buyer reviews are added to the audit log.
  if (!guest) {
    await supabase.from("marketplace_audit_events").insert({ actor_id: reviewRow.buyer_id, action: "product_review_submitted", entity_id: data.id, details: { listing_id: reviewRow.listing_id, rating: payload.rating, guest: false } });
  }
  return res.status(200).json({ success: true, review: data });
}

async function browse(req, res) {
  const supabase = getClient();
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || "localhost"}`);
  const category = text(req.query?.category || url.searchParams.get("category")).toLowerCase();
  const queryText = text(req.query?.q || url.searchParams.get("q"));
  const requestedLimit = Number(req.query?.limit || url.searchParams.get("limit") || 24);
  const limit = Math.max(1, Math.min(48, Number.isFinite(requestedLimit) ? requestedLimit : 24));
  let query = supabase.from("marketplace_listings").select(listingFields)
    .eq("status", "published").eq("visibility", "public").order("published_at", { ascending: false }).limit(limit);
  if (category && /^[a-z0-9_-]{2,48}$/.test(category)) query = query.eq("category", category);
  if (queryText) query = query.ilike('title', `%${queryText.slice(0, 60).replace(/[\\%_]/g, '\\$&')}%`);
  const { data, error } = await query;
  if (error) throw error;
  const sellers = await loadSellers(supabase, (data || []).map((listing) => listing.seller_id));
  return res.status(200).json({ success: true, listings: (data || []).filter(listing => canPublishPublicly(sellers.get(listing.seller_id))).map((listing) => publicListing(listing, sellers.get(listing.seller_id))) });
}

async function privateListing(req, res) {
  const supabase = getClient();
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || "localhost"}`);
  const accessToken = text(req.query?.accessToken || url.searchParams.get("accessToken"));
  if (!/^[a-f0-9]{32}$/i.test(accessToken)) return send(res, 404, "PRIVATE_LISTING_NOT_FOUND", "This private product link is unavailable.");
  const { data: listing, error } = await supabase.from("marketplace_listings").select(listingFields)
    .eq("private_access_token", accessToken).eq("visibility", "private").eq("status", "published").maybeSingle();
  if (error) throw error;
  if (!listing) return send(res, 404, "PRIVATE_LISTING_NOT_FOUND", "This private product link is unavailable.");
  const sellers = await loadSellers(supabase, [listing.seller_id]);
  const seller = sellers.get(listing.seller_id);
  const contactMethods = await loadSellerContactPreferences(supabase, listing.seller_id);
  return res.status(200).json({ success: true, listing: { ...publicListing(listing, seller), privateAccessToken: accessToken, contactMethods } });
}

async function productListing(req,res) {
  const url=new URL(req.originalUrl||req.url,`http://${req.headers?.host||'localhost'}`);
  const id=text(req.query?.id||url.searchParams.get('id'));
  if(!/^[0-9a-f-]{36}$/i.test(id)) return send(res,404,'PRODUCT_NOT_FOUND','This product is unavailable.');
  const supabase=getClient();
  const {data,error}=await supabase.from('marketplace_listings').select(listingFields).eq('id',id).eq('visibility','public').eq('status','published').maybeSingle(); if(error) throw error;
  if(!data) return send(res,404,'PRODUCT_NOT_FOUND','This product is unavailable.');
  const sellers=await loadSellers(supabase,[data.seller_id]);
  const seller = sellers.get(data.seller_id);
  if(!canPublishPublicly(seller)) return send(res,404,'PRODUCT_NOT_FOUND','This product is unavailable.');
  const [contactMethods, relatedProducts] = await Promise.all([
    loadSellerContactPreferences(supabase, data.seller_id),
    loadRelatedProducts(supabase, data, seller),
  ]);
  return res.status(200).json({success:true,listing:{ ...publicListing(data, seller), contactMethods, relatedProducts }});
}

async function sellerWorkspace(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const supabase = getClient();
  const [{ data: listings, error: listingError }, { data: seller, error: sellerError }, { data: sales, error: salesError }, { data: guestSales, error: guestSalesError }] = await Promise.all([
    supabase.from("marketplace_listings").select(ownerListingFields).eq("seller_id", actor.userId).order("updated_at", { ascending: false }),
    supabase.from("marketplace_seller_profiles").select("verification_status,verification_provider,verification_reference,updated_at,public_selling_enabled,public_plan_expires_at,marketplace_fee_paid_by,trust_score,total_sales_count,completed_orders_count,upheld_disputes_count").eq("user_id", actor.userId).maybeSingle(),
    // The workspace is a sales ledger, not a checkout-attempt log. Pending or
    // failed checkouts must never look like revenue or a completed sale.
    supabase.from("marketplace_orders").select("id,order_reference,listing_id,buyer_id,amount,seller_amount,platform_fee,reseller_amount,payment_status,funds_status,hold_expires_at,payout_available_at,created_at,updated_at").eq("seller_id", actor.userId).eq("payment_status", "paid").order("created_at", { ascending: false }).limit(250),
    supabase.from("marketplace_guest_orders").select("id,order_reference,listing_id,buyer_email,amount,seller_amount,platform_fee,payment_status,funds_status,hold_expires_at,payout_available_at,created_at,updated_at").eq("seller_id", actor.userId).eq("payment_status", "paid").order("created_at", { ascending: false }).limit(250),
  ]);
  if (listingError || sellerError || salesError || guestSalesError) throw listingError || sellerError || salesError || guestSalesError;
  // Keep the existing workspace usable while the trial/renewal migration is
  // being rolled out. PostgREST rejects a select containing unknown columns,
  // so optional billing preferences are loaded separately.
  let sellerBilling = { premium_features_ready: false };
  const billingResult = await supabase.from("marketplace_seller_profiles")
    .select("premium_trial_claimed_at,premium_auto_renew,premium_plan_code,premium_renewal_failure")
    .eq("user_id", actor.userId).maybeSingle();
  if (!billingResult.error) sellerBilling = { ...(billingResult.data || {}), premium_features_ready: true };
  const buyerIds = [...new Set((sales || []).map((sale) => text(sale.buyer_id)).filter(Boolean))];
  let buyers = new Map();
  if (buyerIds.length) {
    const { data: profiles, error: profileError } = await supabase
      .from("profile_directory_v1")
      .select("clerk_id,username,full_name,profile_pic_url,image_url")
      .in("clerk_id", buyerIds);
    if (profileError) throw profileError;
    buyers = new Map((profiles || []).map((profile) => [profile.clerk_id, profile]));
  }
  const listingNames = new Map((listings || []).map((listing) => [listing.id, listing.title]));
  const safeSales = (sales || []).map((sale) => ({
    ...sale,
    product_title: listingNames.get(sale.listing_id) || "Digital product",
    buyer: buyers.has(sale.buyer_id) ? {
      id: sale.buyer_id,
      name: buyers.get(sale.buyer_id).full_name || buyers.get(sale.buyer_id).username || "Plugsy buyer",
      username: buyers.get(sale.buyer_id).username || null,
      avatar: buyers.get(sale.buyer_id).profile_pic_url || buyers.get(sale.buyer_id).image_url || null,
    } : { id: sale.buyer_id, name: "Plugsy buyer", username: null, avatar: null },
  }));
  const safeGuestSales = (guestSales || []).map((sale) => ({
    ...sale,
    buyer_id: null,
    guest: true,
    product_title: listingNames.get(sale.listing_id) || "Digital product",
    buyer: { id: null, name: sale.buyer_email || "Guest buyer", username: null, avatar: null },
  }));
  const allSales = [...safeSales, ...safeGuestSales].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  const totalSalesValue = allSales.reduce((sum, sale) => sum + Number(sale.seller_amount || 0), 0);
  const totalGrossVolume = allSales.reduce((sum, sale) => sum + Number(sale.amount || 0), 0);
  const sellerTotalsSnapshot = { sellerRevenue: totalSalesValue, grossVolume: totalGrossVolume };
  const reachedMilestones = SELLER_MILESTONE_DEFINITIONS.filter((milestone) => milestoneMetricValue(milestone, sellerTotalsSnapshot) >= milestone.target);
  const milestoneWrite = reachedMilestones.length
    ? await supabase.from('marketplace_seller_milestones').upsert(
      reachedMilestones.map((milestone) => ({
        seller_id: actor.userId,
        milestone_code: milestone.code,
        target_amount: milestone.target,
        reward_summary: milestone.reward,
        cash_reward_amount: milestone.cashReward,
        fulfilment_status: 'pending_review',
      })),
      { onConflict: 'seller_id,milestone_code', ignoreDuplicates: true },
    )
    : { error: null };
  // Milestones must never interrupt a seller's workspace while the additive
  // migration is being rolled out.
  if (milestoneWrite.error && !['42P01', 'PGRST205', '42703', 'PGRST204'].includes(milestoneWrite.error.code)) throw milestoneWrite.error;
  const [milestoneResult, restrictionResult] = await Promise.all([
    supabase.from('marketplace_seller_milestones').select('milestone_code,target_amount,reward_summary,cash_reward_amount,fulfilment_status,reached_at,fulfilled_at,fulfilment_note').eq('seller_id', actor.userId).order('target_amount', { ascending: true }),
    supabase.from('marketplace_seller_restrictions').select('id,reason,starts_at,expires_at,status').eq('seller_id', actor.userId).eq('status', 'active').gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (milestoneResult.error && !['42P01', 'PGRST205', '42703', 'PGRST204'].includes(milestoneResult.error.code)) throw milestoneResult.error;
  if (restrictionResult.error && !['42P01', 'PGRST205'].includes(restrictionResult.error.code)) throw restrictionResult.error;
  const sellerListings = (listings || []).filter((listing) => listing.status !== 'archived');
  const relatedProductsPromise = sellerListings.length
    ? supabase.from('marketplace_listing_related_products').select('listing_id,related_listing_id,sort_order').in('listing_id', sellerListings.map((listing) => listing.id))
    : Promise.resolve({ data: [], error: null });
  const [deliveryResults, contactPreferencesResult, relatedResult] = await Promise.all([
    Promise.all(sellerListings.map((listing) => loadListingDeliveries(supabase, listing.id))),
    loadSellerContactPreferences(supabase, actor.userId),
    relatedProductsPromise,
  ]);
  if (relatedResult.error && !['42P01', 'PGRST205'].includes(relatedResult.error.code)) throw relatedResult.error;
  const relatedByListing = new Map();
  for (const row of relatedResult.data || []) {
    const list = relatedByListing.get(row.listing_id) || [];
    list.push(row);
    relatedByListing.set(row.listing_id, list);
  }
  const listingsWithDeliveries = sellerListings.map((listing, index) => ({
    ...listing,
    delivery_items: deliveryResults[index] || [],
    related_listing_ids: (relatedByListing.get(listing.id) || []).sort((a, b) => a.sort_order - b.sort_order).map((row) => row.related_listing_id),
  }));
  const pendingSince = Date.parse(seller?.updated_at || '');
  const verificationRetryAvailable = seller?.verification_status === 'pending'
    && ['prembly', 'prembly_widget'].includes(seller?.verification_provider)
    && (!Number.isFinite(pendingSince) || pendingSince <= Date.now() - 5 * 60_000);
  const milestoneRows = milestoneResult.error ? [] : milestoneResult.data || [];
  const mappedMilestones = SELLER_MILESTONE_DEFINITIONS.map((milestone) => {
    const row = milestoneRows.find((entry) => entry.milestone_code === milestone.code);
    const currentValue = milestoneMetricValue(milestone, sellerTotalsSnapshot);
    const reached = Boolean(row) || currentValue >= milestone.target;
    return {
      ...milestone,
      currentValue,
      reached,
      reachedAt: row?.reached_at || null,
      fulfilmentStatus: reached ? (row?.fulfilment_status || 'pending_review') : 'locked',
      fulfilledAt: row?.fulfilled_at || null,
      fulfilmentNote: row?.fulfilment_note || null,
    };
  });
  const [leaderboardOrders, leaderboardGuestOrders] = await Promise.all([
    supabase.from('marketplace_orders').select('seller_id,amount').eq('payment_status', 'paid').limit(5000),
    supabase.from('marketplace_guest_orders').select('seller_id,amount').eq('payment_status', 'paid').limit(5000),
  ]);
  const leaderboardTotals = new Map();
  for (const order of [...(leaderboardOrders.error ? [] : leaderboardOrders.data || []), ...(leaderboardGuestOrders.error ? [] : leaderboardGuestOrders.data || [])]) {
    const current = leaderboardTotals.get(order.seller_id) || { sellerId: order.seller_id, volume: 0, sales: 0 };
    current.volume += Number(order.amount || 0); current.sales += 1; leaderboardTotals.set(order.seller_id, current);
  }
  const leaders = [...leaderboardTotals.values()].sort((a, b) => b.volume - a.volume).slice(0, 5);
  const leaderProfiles = leaders.length ? await supabase.from('profile_directory_v1').select('clerk_id,full_name,username,profile_pic_url,image_url').in('clerk_id', leaders.map((leader) => leader.sellerId)) : { data: [], error: null };
  const leaderProfileMap = new Map((leaderProfiles.error ? [] : leaderProfiles.data || []).map((profile) => [profile.clerk_id, profile]));
  const leaderboard = leaders.map((leader, index) => { const profile = leaderProfileMap.get(leader.sellerId); return { ...leader, rank: index + 1, name: profile?.full_name || profile?.username || 'Plugsy seller', avatar: profile?.profile_pic_url || profile?.image_url || null, isCurrentSeller: leader.sellerId === actor.userId }; });
  return res.status(200).json({ success: true, seller: { ...(seller || { verification_status: "unverified", public_selling_enabled: false, total_sales_count: 0, completed_orders_count: 0, upheld_disputes_count: 0 }), ...sellerBilling, contact_preferences: contactPreferencesResult, verification_retry_available: verificationRetryAvailable, trust_score: trustScoreForSeller(seller), marketplace_restriction: restrictionResult.data || null }, listings: listingsWithDeliveries, sales: allSales, leaderboard, milestoneSummary: { totalSalesValue, totalGrossVolume, milestones: mappedMilestones, next: mappedMilestones.find((milestone) => !milestone.reached) || null } });
}

async function sellerAdIntegrations(req, res, method) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const supabase = getClient();
  if (method === "GET") {
    const { data, error } = await supabase.from("marketplace_ad_integrations")
      .select("meta_pixel_id,tiktok_pixel_id,meta_access_token_encrypted,tiktok_access_token_encrypted,updated_at")
      .eq("seller_id", actor.userId).maybeSingle();
    if (error) throw error;
    return res.status(200).json({ success: true, integrations: {
      metaPixelId: data?.meta_pixel_id || "", tiktokPixelId: data?.tiktok_pixel_id || "",
      metaTokenConnected: Boolean(data?.meta_access_token_encrypted), tiktokTokenConnected: Boolean(data?.tiktok_access_token_encrypted), updatedAt: data?.updated_at || null,
    } });
  }
  const body = readBody(req);
  const metaPixelId = text(body.metaPixelId);
  const tiktokPixelId = text(body.tiktokPixelId);
  if ((metaPixelId && !/^\d{5,30}$/.test(metaPixelId)) || (tiktokPixelId && !/^[A-Za-z0-9_-]{5,80}$/.test(tiktokPixelId))) return send(res, 400, "AD_PIXEL_ID_INVALID", "Enter a valid Meta Pixel ID and/or TikTok Pixel ID.");
  const metaToken = text(body.metaAccessToken);
  const tiktokToken = text(body.tiktokAccessToken);
  if (metaToken.length > 4096 || tiktokToken.length > 4096) return send(res, 400, "AD_TOKEN_INVALID", "An access token is too long.");
  if ((metaToken || tiktokToken) && !/^[a-f0-9]{64}$/i.test(text(process.env.MARKETPLACE_ADS_ENCRYPTION_KEY))) return send(res, 503, "AD_ENCRYPTION_CONFIG_REQUIRED", "Secure ad-token storage is not configured yet.");
  const { data: current, error: currentError } = await supabase.from("marketplace_ad_integrations")
    .select("meta_access_token_encrypted,tiktok_access_token_encrypted").eq("seller_id", actor.userId).maybeSingle();
  if (currentError) throw currentError;
  const row = {
    seller_id: actor.userId, meta_pixel_id: metaPixelId || null, tiktok_pixel_id: tiktokPixelId || null, updated_at: new Date().toISOString(),
    meta_access_token_encrypted: body.removeMetaToken === true ? null : metaToken ? encryptMarketplaceAdToken(metaToken) : current?.meta_access_token_encrypted || null,
    tiktok_access_token_encrypted: body.removeTiktokToken === true ? null : tiktokToken ? encryptMarketplaceAdToken(tiktokToken) : current?.tiktok_access_token_encrypted || null,
  };
  const { error } = await supabase.from("marketplace_ad_integrations").upsert(row, { onConflict: "seller_id" });
  if (error) throw error;
  return res.status(200).json({ success: true, integrations: {
    metaPixelId, tiktokPixelId, metaTokenConnected: Boolean(row.meta_access_token_encrypted), tiktokTokenConnected: Boolean(row.tiktok_access_token_encrypted), updatedAt: row.updated_at,
  } });
}

async function updateSellerFeePolicy(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const feePaidBy = text(readBody(req).feePaidBy).toLowerCase();
  if (!['buyer', 'seller'].includes(feePaidBy)) return send(res, 400, 'FEE_POLICY_INVALID', 'Choose whether the marketplace fee is paid by you or your buyer.');
  const supabase = getClient();
  const { data, error } = await supabase.from('marketplace_seller_profiles')
    .upsert({ user_id: actor.userId, marketplace_fee_paid_by: feePaidBy, updated_at: new Date().toISOString() }, { onConflict: 'user_id' })
    .select('marketplace_fee_paid_by')
    .single();
  if (error) throw error;
  return res.status(200).json({ success: true, feePaidBy: data.marketplace_fee_paid_by });
}

async function updateSellerContactPreferences(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = readBody(req);
  const plugsyInbox = body.plugsyInbox !== false;
  const whatsappUrl = text(body.whatsappUrl);
  const telegramUrl = text(body.telegramUrl);
  const validWhatsapp = !whatsappUrl || /^https:\/\/(wa\.me|api\.whatsapp\.com|chat\.whatsapp\.com)\//i.test(whatsappUrl);
  const validTelegram = !telegramUrl || /^https:\/\/(t\.me|telegram\.me)\//i.test(telegramUrl);
  if (!validWhatsapp || !validTelegram || whatsappUrl.length > 2048 || telegramUrl.length > 2048) {
    return send(res, 400, 'CONTACT_METHOD_INVALID', 'Use a valid WhatsApp or Telegram link, or leave it blank.');
  }
  if (!plugsyInbox && !whatsappUrl && !telegramUrl) {
    return send(res, 400, 'CONTACT_METHOD_REQUIRED', 'Keep Plugsy Inbox on or add at least one contact link.');
  }
  const supabase = getClient();
  const { data, error } = await supabase.from('marketplace_seller_contact_preferences').upsert({
    seller_id: actor.userId,
    plugsy_inbox_enabled: plugsyInbox,
    whatsapp_url: whatsappUrl || null,
    telegram_url: telegramUrl || null,
    updated_at: new Date().toISOString(),
  }, { onConflict: 'seller_id' }).select('plugsy_inbox_enabled,whatsapp_url,telegram_url,updated_at').single();
  if (error) throw error;
  return res.status(200).json({ success: true, preferences: publicContactMethods(data) });
}

async function setRelatedProducts(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = readBody(req);
  const listingId = text(body.listingId);
  const relatedIds = [...new Set((Array.isArray(body.relatedListingIds) ? body.relatedListingIds : []).map(text).filter(Boolean))];
  if (!/^[0-9a-f-]{36}$/i.test(listingId) || relatedIds.length > 2 || relatedIds.some((id) => !/^[0-9a-f-]{36}$/i.test(id) || id === listingId)) {
    return send(res, 400, 'RELATED_PRODUCTS_INVALID', 'Choose up to two other products from your library.');
  }
  const supabase = getClient();
  const { data: ownerListing, error: ownerError } = await supabase.from('marketplace_listings').select('id').eq('id', listingId).eq('seller_id', actor.userId).maybeSingle();
  if (ownerError) throw ownerError;
  if (!ownerListing) return send(res, 404, 'LISTING_NOT_FOUND', 'That product was not found.');
  if (relatedIds.length) {
    const { data: related, error: relatedError } = await supabase.from('marketplace_listings').select('id').eq('seller_id', actor.userId).in('id', relatedIds);
    if (relatedError) throw relatedError;
    if ((related || []).length !== relatedIds.length) return send(res, 400, 'RELATED_PRODUCTS_INVALID', 'Related products must belong to your own library.');
  }
  const { error: clearError } = await supabase.from('marketplace_listing_related_products').delete().eq('listing_id', listingId);
  if (clearError && !['42P01', 'PGRST205'].includes(clearError.code)) throw clearError;
  if (relatedIds.length) {
    const { error: insertError } = await supabase.from('marketplace_listing_related_products').insert(relatedIds.map((relatedListingId, sortOrder) => ({ listing_id: listingId, related_listing_id: relatedListingId, sort_order: sortOrder })));
    if (insertError) throw insertError;
  }
  return res.status(200).json({ success: true, relatedListingIds: relatedIds });
}

async function createListing(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = readBody(req);
  const parsed = allowedListingPayload(body);
  if (parsed.error) return send(res, 400, "LISTING_INVALID", parsed.error);
  const supabase = getClient();
  if (!await hasAcceptedMarketplaceRules(supabase, actor.userId)) return send(res, 403, "MARKETPLACE_RULES_REQUIRED", "Read and acknowledge the Marketplace rules before creating a product.");
  const baseSlug = slugify(parsed.payload.title) || "plugsy-product";
  const slug = `${baseSlug}-${randomUUID().slice(0, 8)}`;
  const { data, error } = await supabase.from("marketplace_listings").insert({ seller_id: actor.userId, slug, ...parsed.payload, status: "draft" }).select(ownerListingFields).single();
  if (error) throw error;
  await supabase.from("marketplace_seller_profiles").upsert({ user_id: actor.userId }, { onConflict: "user_id", ignoreDuplicates: true });
  return res.status(201).json({ success: true, listing: data });
}

async function updateListing(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = readBody(req);
  const listingId = text(body.listingId);
  if (!/^[0-9a-f-]{36}$/i.test(listingId)) return send(res, 400, "LISTING_ID_INVALID", "Choose a valid listing.");
  const parsed = allowedListingPayload(body);
  if (parsed.error) return send(res, 400, "LISTING_INVALID", parsed.error);
  const supabase = getClient();
  const { data, error } = await supabase.from("marketplace_listings")
    .update({ ...parsed.payload, status: "draft", updated_at: new Date().toISOString() })
    .eq("id", listingId).eq("seller_id", actor.userId).select(ownerListingFields).maybeSingle();
  if (error) throw error;
  if (!data) return send(res, 404, "LISTING_NOT_FOUND", "That listing was not found.");
  try {
    await queueProductUpdateNotifications(supabase, listingId, data.title);
    await flushProductUpdateEmails(supabase);
  } catch (notificationError) {
    console.error('[marketplace] product update notifications pending', notificationError?.message || notificationError);
  }
  return res.status(200).json({ success: true, listing: data });
}

async function publishListing(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = readBody(req);
  const listingId = text(body.listingId);
  const nextStatus = text(body.status || "published");
  if (!/^[0-9a-f-]{36}$/i.test(listingId) || !['published', 'paused', 'archived'].includes(nextStatus)) return send(res, 400, "PUBLISH_REQUEST_INVALID", "Use a valid listing and status.");
  const supabase = getClient();
  const { data: listing, error: listingError } = await supabase.from("marketplace_listings").select("id,visibility,delivery_url,delivery_asset_id,description,title").eq("id", listingId).eq("seller_id", actor.userId).maybeSingle();
  if (listingError) throw listingError;
  if (!listing) return send(res, 404, "LISTING_NOT_FOUND", "That listing was not found.");
  if (nextStatus === 'published' && text(listing.description).length < 20) return send(res, 400, "PRODUCT_DESCRIPTION_REQUIRED", "Add a clear product description of at least 20 characters before publishing.");
  const deliveryItems = nextStatus === 'published' ? await loadListingDeliveries(supabase, listingId) : [];
  if (nextStatus === 'published' && !listing.delivery_url && !listing.delivery_asset_id && !deliveryItems.length) return send(res, 400, "DELIVERY_REQUIRED", "Add a delivery link or upload a product file before publishing.");
  // Repair uploads that completed before automatic acceptance was enabled.
  // Only completed/quarantined files are promoted; an upload still in progress
  // never becomes downloadable through this path.
  if (nextStatus === 'published' && automaticallyApproveUploads()) {
    const assetIds = [...new Set([
      listing.delivery_asset_id,
      ...deliveryItems.filter((item) => item.kind === 'file').map((item) => item.asset_id),
    ].filter(Boolean))];
    if (assetIds.length) {
      const { error: acceptanceError } = await supabase
        .from('marketplace_assets')
        .update({ status: 'clean', scan_reference: 'automatic_acceptance:validated_upload', scanned_at: new Date().toISOString() })
        .in('id', assetIds)
        .eq('seller_id', actor.userId)
        .eq('status', 'quarantined');
      if (acceptanceError) throw acceptanceError;
    }
  }
  if (nextStatus === 'published' && listing.delivery_asset_id) {
    let {data:asset,error}=await supabase.from('marketplace_assets').select('*').eq('id',listing.delivery_asset_id).eq('seller_id',actor.userId).maybeSingle();
    if(error) throw error;
    if (asset?.status === 'quarantined' && text(asset.scan_reference).startsWith('virustotal_private:')) {
      try {
        const scan = await checkMarketplaceAssetScan(asset.scan_reference);
        if (scan.state === 'clean' || scan.state === 'rejected') {
          const { error: reviewError } = await supabase.from('marketplace_assets').update({ status: scan.state, scanned_at: new Date().toISOString() }).eq('id', listing.delivery_asset_id).eq('status', 'quarantined');
          if (reviewError) throw reviewError;
          asset = { ...asset, status: scan.state };
        } else if (scan.state === 'manual') {
          const { error: reviewError } = await supabase.from('marketplace_assets').update({ scan_reference: `manual_review:${scan.reason || 'scanner_check'}` }).eq('id', listing.delivery_asset_id).eq('status', 'quarantined');
          if (reviewError) throw reviewError;
          asset = { ...asset, scan_reference: `manual_review:${scan.reason || 'scanner_check'}` };
        }
      } catch (scanError) { console.error('[marketplace] scan status check deferred', scanError?.message || scanError); }
    }
    if (asset?.status === 'quarantined' && supportsAutomaticMediaReview(asset.content_type)) {
      try {
        const scan = await scanMarketplaceAsset(asset);
        const scanReference = `media_signature:${scan.analysisId || asset.id}`;
        if (scan.state === 'clean' || scan.state === 'rejected') {
          const { error: reviewError } = await supabase.from('marketplace_assets').update({ status: scan.state, scan_reference: scanReference, scanned_at: new Date().toISOString() }).eq('id', asset.id).eq('status', 'quarantined');
          if (reviewError) throw reviewError;
          asset = { ...asset, status: scan.state, scan_reference: scanReference };
        }
      } catch (scanError) { console.error('[marketplace] existing media review deferred', scanError?.message || scanError); }
    }
    if (asset?.status === 'rejected') return send(res,422,'FILE_REJECTED','This product file did not pass the Marketplace security scan. Upload a different file.');
    if(asset?.status!=='clean') {
      const automaticScan = text(asset?.scan_reference).startsWith('virustotal_private:');
      return send(res,409,'FILE_REVIEW_REQUIRED',automaticScan ? 'Plugsy is still scanning this file. Wait a moment, then activate the link again.' : 'Your uploaded file is awaiting Plugsy security review. You can activate its private link as soon as the review is complete.');
    }
  }
  if (nextStatus === 'published' && deliveryItems.some((item) => item.kind === 'file' && item.asset_id && item.asset_id !== listing.delivery_asset_id)) {
    const assetIds = deliveryItems.filter((item) => item.kind === 'file' && item.asset_id).map((item) => item.asset_id);
    const { data: storedAssets, error: assetsError } = await supabase.from('marketplace_assets').select('*').in('id', assetIds).eq('seller_id', actor.userId);
    if (assetsError) throw assetsError;
    const assets = await Promise.all((storedAssets || []).map(async (asset) => {
      if (asset.status !== 'quarantined' || !supportsAutomaticMediaReview(asset.content_type)) return asset;
      try {
        const scan = await scanMarketplaceAsset(asset);
        if (scan.state !== 'clean' && scan.state !== 'rejected') return asset;
        const scanReference = `media_signature:${scan.analysisId || asset.id}`;
        const { error: reviewError } = await supabase.from('marketplace_assets').update({ status: scan.state, scan_reference: scanReference, scanned_at: new Date().toISOString() }).eq('id', asset.id).eq('status', 'quarantined');
        if (reviewError) throw reviewError;
        return { ...asset, status: scan.state, scan_reference: scanReference };
      } catch (scanError) {
        console.error('[marketplace] existing course media review deferred', scanError?.message || scanError);
        return asset;
      }
    }));
    const rejected = (assets || []).find((asset) => asset.status === 'rejected');
    if (rejected) return send(res, 422, 'FILE_REJECTED', 'One of the product files did not pass the Marketplace security scan. Remove it or upload a different file.');
    if ((assets || []).some((asset) => asset.status !== 'clean')) return send(res, 409, 'FILE_REVIEW_REQUIRED', 'All uploaded product files must pass Plugsy security review before any sales link can be activated.');
  }
  if (nextStatus === 'published' && listing.visibility === 'public') {
    const { data: seller, error } = await supabase.from("marketplace_seller_profiles").select("public_selling_enabled,verification_status,public_plan_expires_at").eq("user_id", actor.userId).maybeSingle();
    if (error) throw error;
    if (!seller?.public_selling_enabled || seller.verification_status !== 'verified' || !seller.public_plan_expires_at || new Date(seller.public_plan_expires_at).getTime() <= Date.now()) return send(res, 403, "PUBLIC_SELLER_PLAN_REQUIRED", "Public marketplace publishing will open after your seller plan and verification are approved.");
  }
  const { data, error } = await supabase.from("marketplace_listings")
    .update({ status: nextStatus, published_at: nextStatus === 'published' ? new Date().toISOString() : null, updated_at: new Date().toISOString() })
    .eq("id", listingId).eq("seller_id", actor.userId).select(ownerListingFields).single();
  if (error) throw error;
  return res.status(200).json({ success: true, listing: data });
}

async function purchase(req, res) {
  if (process.env.MARKETPLACE_PAYMENTS_ENABLED !== 'true') return send(res, 403, "MARKETPLACE_PREVIEW", "Marketplace is in preview. Purchases are not enabled yet.");
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = readBody(req);
  const listingId = text(body.listingId);
  const idempotencyKey = text(req.headers?.["idempotency-key"] || body.idempotencyKey);
  if (body.acceptedTermsVersion !== 'marketplace-v1') return send(res, 400, "BUYER_TERMS_REQUIRED", "Accept the marketplace buyer-protection terms before purchasing.");
  if (!/^[0-9a-f-]{36}$/i.test(listingId) || !idempotencyPattern.test(idempotencyKey)) return send(res, 400, "PURCHASE_REQUEST_INVALID", "The marketplace purchase request is invalid.");
  const supabase = getClient();
  if (!await hasAcceptedMarketplaceRules(supabase, actor.userId)) return send(res, 403, "MARKETPLACE_RULES_REQUIRED", "Read and acknowledge the Marketplace rules before purchasing.");
  let resellerUserId = null;
  let referral = null;
  const explicitReferralCode = normalizeMarketplaceReferralCode(body.referralCode || body.resellerCode);
  const automaticReferralCode = body.referralOptOut === true || explicitReferralCode
    ? ''
    : await getSavedPurchaseCode(supabase, actor.userId);
  const referralCode = explicitReferralCode || automaticReferralCode;
  if (referralCode) {
    try {
      referral = await resolveMarketplaceReferral(supabase, { listingId, buyerUserId: actor.userId, code: referralCode });
      await ensureOpenReferralAgreement(supabase, referral);
      resellerUserId = referral.referrerUserId;
    } catch (referralError) {
      if (explicitReferralCode && referralError instanceof MarketplaceReferralError) {
        return send(res, 400, referralError.code, referralError.message);
      }
      if (!(referralError instanceof MarketplaceReferralError)) throw referralError;
    }
  }
  const { data, error } = await supabase.rpc("marketplace_create_wallet_order_v1", {
    p_actor_user_id: actor.userId,
    p_actor_email: actor.email,
    p_listing_id: listingId,
    p_idempotency_key: idempotencyKey,
    p_private_access_token: text(body.privateAccessToken) || null,
    p_reseller_user_id: resellerUserId,
  });
  if (error || !data?.success) {
    const [status, code, message] = purchaseFailure(error || data?.error);
    return send(res, status, code, message);
  }
  if (body.adMarketingConsent === true) {
    try {
      const [{ data: listing }, { data: order }] = await Promise.all([
        supabase.from("marketplace_listings").select("id,seller_id,title,currency").eq("id", listingId).maybeSingle(),
        supabase.from("marketplace_orders").select("order_reference,amount").eq("order_reference", data.reference).maybeSingle(),
      ]);
      if (listing && order?.order_reference) await sendMarketplacePurchaseEvents(supabase, {
        sellerId: listing.seller_id, listing, reference: order.order_reference, amount: Number(order.amount), currency: listing.currency || "NGN",
        email: actor.email, sourceUrl: `${text(process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL || "https://www.plugsy.ng").replace(/\/$/, "")}/marketplace/product/${listing.id}`,
        userAgent: text(req.headers?.["user-agent"]), ip: text(req.headers?.["x-forwarded-for"] || req.headers?.["x-real-ip"]).split(",")[0].trim(),
      });
    } catch (trackingError) { console.error("[marketplace] wallet purchase event pending", trackingError?.message || trackingError); }
  }
  if (referral?.personalCode && explicitReferralCode) {
    try { await savePurchaseCode(supabase, actor.userId, referral.code); }
    catch (saveError) { console.error('[marketplace] saved referral preference pending', saveError?.message || saveError); }
  }
  // A receipt is helpful, but an email-provider delay must never make a paid
  // wallet purchase look unsuccessful or trigger a second charge attempt.
  try { await flushMarketplaceEmails(supabase); }
  catch (emailError) { console.error("[marketplace] receipt email pending", emailError?.message || emailError); }
  return res.status(200).json({ success: true, purchase: data, referral: referral ? {
    code: referral.code,
    name: referral.referrerName,
    commissionPercent: referral.commissionPercent,
  } : null });
}

async function marketplaceReferral(req, res, action) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = readBody(req);
  const listingId = text(body.listingId);
  if (!/^[0-9a-f-]{36}$/i.test(listingId)) return send(res, 400, 'REFERRAL_PRODUCT_INVALID', 'Choose a valid product.');
  const supabase = getClient();
  try {
    if (action === 'validate-referral') {
      const referral = await resolveMarketplaceReferral(supabase, {
        listingId,
        buyerUserId: actor.userId,
        code: body.code,
      });
      return res.status(200).json({
        success: true,
        referral: {
          code: referral.code,
          name: referral.referrerName,
          commissionPercent: referral.commissionPercent,
        },
      });
    }

    const { data: profile, error } = await supabase.from('profiles')
      .select('purchase_code')
      .eq('clerk_id', actor.userId)
      .maybeSingle();
    if (error) throw error;
    if (!profile?.purchase_code) return send(res, 409, 'PURCHASE_CODE_UNAVAILABLE', 'Your Plugsy purchase code is still being prepared.');
    const referral = await resolveMarketplaceReferral(supabase, {
      listingId,
      code: profile.purchase_code,
    });
    if (referral.referrerUserId !== actor.userId) return send(res, 403, 'REFERRAL_LINK_FORBIDDEN', 'This referral link is not available for your account.');
    await ensureOpenReferralAgreement(supabase, referral);
    const path = referral.listing.visibility === 'private'
      ? `/marketplace/private/${referral.listing.private_access_token}`
      : `/marketplace/product/${referral.listing.id}`;
    return res.status(200).json({
      success: true,
      referral: {
        code: referral.code,
        commissionPercent: referral.commissionPercent,
        path: `${path}?ref=${encodeURIComponent(referral.code)}`,
      },
    });
  } catch (error) {
    if (error instanceof MarketplaceReferralError) return send(res, 400, error.code, error.message);
    throw error;
  }
}

async function sendGuestReceipt(supabase, order) {
  if (!text(process.env.RESEND_API_KEY) || order.receipt_email_sent_at) return;
  const resend = new Resend(process.env.RESEND_API_KEY);
  const result = await resend.emails.send(buildMarketplaceGuestEmail({
    recipient: order.buyer_email, title: order.listing_snapshot?.title || "Digital product", amount: order.amount,
    reference: order.order_reference, deliveryToken: order.delivery_token,
  }), { idempotencyKey: `marketplace-guest-receipt:${order.order_reference}` });
  if (result.error) throw new Error(result.error.name || "GUEST_RECEIPT_FAILED");
  const { error } = await supabase.from("marketplace_guest_orders").update({ receipt_email_sent_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", order.id).is("receipt_email_sent_at", null);
  if (error) throw error;
}

async function finalizeGuestCheckout(reference) {
  const supabase = getClient();
  const { data: pending, error: pendingError } = await supabase.from("marketplace_guest_orders").select("*").eq("order_reference", reference).maybeSingle();
  if (pendingError) throw pendingError;
  if (!pending) throw new Error("GUEST_ORDER_NOT_FOUND");
  let fulfilled = pending;
  if (pending.payment_status !== "paid") {
    const verified = await verifyFlutterwaveReference(reference);
    const provider = verified?.data;
    const status = text(provider?.status).toLowerCase();
    const providerEmail = text(provider?.customer?.email || provider?.customer?.email_address).toLowerCase();
    const providerAmount = Number(provider?.amount);
    const providerCurrency = text(provider?.currency).toUpperCase();
    const providerId = text(provider?.id || provider?.flw_ref || provider?.transaction_id);
    if (verified?.status !== "success" || status !== "successful" || provider?.tx_ref !== reference || providerCurrency !== "NGN" || providerAmount !== Number(pending.amount) || !providerId || (providerEmail && providerEmail !== text(pending.buyer_email).toLowerCase())) throw new Error("GUEST_PAYMENT_NOT_CONFIRMED");
    const { data, error } = await supabase.rpc("marketplace_fulfill_guest_checkout_v1", { p_reference: reference, p_provider_transaction_id: providerId });
    if (error || !data?.success) throw error || new Error("GUEST_FULFILLMENT_FAILED");
    const { data: refreshed, error: refreshError } = await supabase.from("marketplace_guest_orders").select("*").eq("order_reference", reference).single();
    if (refreshError) throw refreshError;
    fulfilled = refreshed;
  }
  try { await sendGuestReceipt(supabase, fulfilled); } catch (error) { console.error("[marketplace] guest receipt pending", error?.message || error); }
  if (fulfilled.ad_marketing_consent === true) {
    try {
      const [{ data: listing }, { data: pixels }] = await Promise.all([
        supabase.from("marketplace_listings").select("id,seller_id,title,currency").eq("id", fulfilled.listing_id).maybeSingle(),
        supabase.from("marketplace_ad_integrations").select("meta_pixel_id,tiktok_pixel_id").eq("seller_id", fulfilled.seller_id).maybeSingle(),
      ]);
      if (listing) await sendMarketplacePurchaseEvents(supabase, {
        sellerId: fulfilled.seller_id, listing: { ...listing, title: fulfilled.listing_snapshot?.title || listing.title },
        reference: fulfilled.order_reference, amount: Number(fulfilled.amount), currency: listing.currency || "NGN", email: fulfilled.buyer_email,
        sourceUrl: `${text(process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL || "https://www.plugsy.ng").replace(/\/$/, "")}/marketplace/product/${listing.id}`,
      });
      fulfilled.ad_tracking = { metaPixelId: pixels?.meta_pixel_id || "", tiktokPixelId: pixels?.tiktok_pixel_id || "", listingId: fulfilled.listing_id, title: fulfilled.listing_snapshot?.title || listing?.title || "Digital product", amount: Number(fulfilled.amount), currency: listing?.currency || "NGN" };
    } catch (trackingError) { console.error("[marketplace] guest purchase event pending", trackingError?.message || trackingError); }
  }
  return fulfilled;
}

export async function processMarketplaceGuestPaymentWebhook(event) {
  const eventName = text(event?.event || event?.["event.type"] || event?.type).toLowerCase();
  const eventData = event?.data || {};
  const metadata = eventData.meta || eventData.metadata || event?.meta || {};
  const reference = text(eventData.tx_ref || eventData.reference);
  if (eventName !== "charge.completed" || text(metadata?.type) !== "marketplace_guest_checkout" || !/^mkt_guest_[A-Za-z0-9_-]{20,100}$/.test(reference)) return { handled: false };
  try {
    const order = await finalizeGuestCheckout(reference);
    return { handled: true, status: 200, body: { received: true, fulfilled: true, reference: order.order_reference } };
  } catch (error) {
    console.error("[marketplace] guest webhook pending review", { reference, message: error?.message || error });
    return { handled: true, status: 200, body: { received: true, fulfilled: false, pending: true, reference } };
  }
}

async function guestCheckout(req, res) {
  if (process.env.MARKETPLACE_PAYMENTS_ENABLED !== "true" || process.env.MARKETPLACE_GUEST_CHECKOUT_ENABLED !== "true") return send(res, 403, "MARKETPLACE_PREVIEW", "Guest checkout is not enabled yet.");
  const body = readBody(req);
  const listingId = text(body.listingId);
  const email = text(body.email).toLowerCase();
  if (!/^[0-9a-f-]{36}$/i.test(listingId) || !isEmail(email)) return send(res, 400, "GUEST_CHECKOUT_INVALID", "Enter a valid product and email address.");
  const secret = text(process.env.FLUTTERWAVE_SECRET_KEY);
  if (!secret) return send(res, 503, "PAYMENT_CONFIG_REQUIRED", "Guest checkout is temporarily unavailable.");
  const reference = `mkt_guest_${randomUUID().replaceAll("-", "")}`;
  const supabase = getClient();
  const { data, error } = await supabase.rpc("marketplace_create_guest_checkout_v1", { p_listing_id: listingId, p_email: email, p_reference: reference, p_private_access_token: text(body.privateAccessToken) || null });
  if (error || !data?.success) return send(res, 409, "GUEST_CHECKOUT_UNAVAILABLE", "This product is not available for guest checkout.");
  if (body.adMarketingConsent === true) {
    const { error: consentError } = await supabase.from("marketplace_guest_orders").update({ ad_marketing_consent: true }).eq("order_reference", reference).eq("payment_status", "pending");
    if (consentError) console.error("[marketplace] guest ad-consent save failed", consentError.message || consentError);
  }
  const siteUrl = text(process.env.NEXT_PUBLIC_SITE_URL || process.env.SITE_URL || "https://www.plugsy.ng").replace(/\/$/, "");
  const response = await fetch("https://api.flutterwave.com/v3/payments", { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: JSON.stringify({ tx_ref: reference, amount: Number(data.amount), currency: "NGN", redirect_url: `${siteUrl}/marketplace/guest-checkout?reference=${encodeURIComponent(reference)}`, customer: { email }, customizations: { title: "Plugsy Marketplace", description: "Guest marketplace purchase" }, meta: { type: "marketplace_guest_checkout", listingId } }) });
  const provider = await response.json().catch(() => null);
  if (!response.ok || provider?.status !== "success" || !provider?.data?.link) {
    await supabase.from("marketplace_guest_orders").update({ payment_status: "failed", updated_at: new Date().toISOString() }).eq("order_reference", reference).eq("payment_status", "pending");
    return send(res, 502, "GUEST_CHECKOUT_UNAVAILABLE", "Flutterwave could not start this checkout.");
  }
  return res.status(200).json({ success: true, authorizationUrl: provider.data.link });
}

async function verifyGuestCheckout(req, res) {
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || "localhost"}`);
  const body = req.method === "POST" ? readBody(req) : {};
  const reference = text(body.reference || req.query?.reference || url.searchParams.get("reference"));
  if (!/^mkt_guest_[A-Za-z0-9_-]{20,100}$/.test(reference)) return send(res, 400, "GUEST_REFERENCE_INVALID", "This checkout link is invalid.");
  try {
    const order = await finalizeGuestCheckout(reference);
    return res.status(200).json({ success: true, pending: false, deliveryToken: order.delivery_token, receiptSent: Boolean(order.receipt_email_sent_at), adTracking: order.ad_tracking || null });
  } catch (error) {
    if (text(error?.message).includes("NOT_CONFIRMED")) return res.status(200).json({ success: false, pending: true, error: "Payment confirmation is still processing." });
    throw error;
  }
}

async function resolveDeliveryItems(supabase, listingId, snapshot) {
  const rows = listingId ? await loadListingDeliveries(supabase, listingId) : [];
  const source = rows.length ? rows : (snapshot?.delivery_asset_id ? [{ kind: 'file', asset_id: snapshot.delivery_asset_id, label: snapshot.delivery_label || 'Download product' }] : snapshot?.delivery_url ? [{ kind: 'link', delivery_url: snapshot.delivery_url, label: snapshot.delivery_label || 'Open product' }] : []);
  const deliveries = [];
  for (const row of source) {
    if (row.kind === 'link') { if (isUrl(row.delivery_url)) deliveries.push({ id: row.id || row.delivery_url, label: row.label, description: row.description || '', kind: 'link', deliveryUrl: row.delivery_url }); continue; }
    const { data: asset, error } = await supabase.from('marketplace_assets').select('id,object_key,status,original_name,content_type,actual_size,expected_size').eq('id', row.asset_id).maybeSingle();
    if (error) throw error;
    if (!asset) continue;
    if (asset.status !== 'clean') continue;
    deliveries.push({ id: row.id || asset.id, label: row.label || asset.original_name, description: row.description || '', kind: 'file', contentType: asset.content_type || '', sizeBytes: Number(asset.actual_size || asset.expected_size || 0) || null, deliveryUrl: await createDownloadUrl(asset), originalName: asset.original_name });
  }
  return deliveries;
}

async function guestDelivery(req, res) {
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || "localhost"}`);
  const token = text(req.query?.token || url.searchParams.get("token"));
  if (!/^[a-f0-9]{32}$/i.test(token)) return send(res, 404, "GUEST_DELIVERY_NOT_FOUND", "This delivery link is unavailable.");
  const supabase = getClient();
  const { data: order, error } = await supabase.from("marketplace_guest_orders").select("id,listing_id,listing_snapshot").eq("delivery_token", token).eq("payment_status", "paid").maybeSingle();
  if (error) throw error;
  if (!order) return send(res, 404, "GUEST_DELIVERY_NOT_FOUND", "This delivery link is unavailable.");
  const deliveries = await resolveDeliveryItems(supabase, order.listing_id, order.listing_snapshot);
  if (!deliveries.length) return send(res, 404, "GUEST_DELIVERY_NOT_FOUND", "This product delivery is temporarily unavailable.");
  const { data: review, error: reviewError } = await supabase.from("marketplace_product_reviews").select("id,rating,body,seller_response,created_at").eq("guest_order_id", order.id).maybeSingle();
  if (reviewError && !["42P01", "PGRST205"].includes(reviewError.code)) throw reviewError;
  return res.status(200).json({ success: true, title: order.listing_snapshot?.title || "Digital product", deliveries, deliveryUrl: deliveries[0].deliveryUrl, deliveryLabel: deliveries[0].label, review: review || null });
}

async function library(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const supabase = getClient();
  const { data, error } = await supabase.from("marketplace_entitlements")
    .select("id,access_status,granted_at,order:marketplace_orders!inner(id,order_reference,amount,payment_status,funds_status,hold_expires_at,created_at),listing:marketplace_listings!inner(id,title,slug,summary,category,cover_image_url,delivery_label)")
    .eq("buyer_id", actor.userId)
    .eq("access_status", "active")
    .eq("order.payment_status", "paid")
    .order("granted_at", { ascending: false });
  if (error) throw error;
  const listingIds = [...new Set((data || []).map((entry) => entry.listing?.id).filter(Boolean))];
  const { data: reviews, error: reviewError } = listingIds.length
    ? await supabase.from("marketplace_product_reviews").select("id,listing_id,rating,body,seller_response,created_at").eq("buyer_id", actor.userId).eq("status", "published").in("listing_id", listingIds)
    : { data: [], error: null };
  if (reviewError && !["42P01", "PGRST205"].includes(reviewError.code)) throw reviewError;
  const reviewByListing = new Map((reviews || []).map((review) => [review.listing_id, review]));
  return res.status(200).json({ success: true, entitlements: (data || []).map((entry) => ({ ...entry, review: reviewByListing.get(entry.listing?.id) || null })) });
}

async function delivery(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || "localhost"}`);
  const orderId = text(req.query?.orderId || url.searchParams.get("orderId"));
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) return send(res, 400, "ORDER_ID_INVALID", "Choose a valid marketplace order.");
  const supabase = getClient();
  const { data, error } = await supabase.from("marketplace_entitlements")
    .select("access_status,order:marketplace_orders!inner(id,buyer_id,listing_id,payment_status,listing_snapshot)")
    .eq("order_id", orderId).eq("buyer_id", actor.userId).maybeSingle();
  if (error) throw error;
  const order = Array.isArray(data?.order) ? data.order[0] : data?.order;
  if (!data || data.access_status !== 'active' || order?.payment_status !== 'paid') return send(res, 404, "DELIVERY_NOT_AVAILABLE", "Your product delivery is not available.");
  const deliveries = await resolveDeliveryItems(supabase, order.listing_id, order.listing_snapshot);
  if (!deliveries.length) return send(res,409,'FILE_NOT_READY','This product delivery is temporarily unavailable.');
  return res.status(200).json({ success: true, deliveries, deliveryUrl: deliveries[0].deliveryUrl, deliveryLabel: deliveries[0].label });
}

async function openDispute(req, res) {
  const actor = await requireActor(req, res);
  if (!actor) return;
  const body = readBody(req);
  const orderId = text(body.orderId);
  const reasonCode = text(body.reasonCode);
  const description = text(body.description);
  if (!/^[0-9a-f-]{36}$/i.test(orderId) || !['not_as_described', 'unavailable', 'misleading', 'duplicate_charge', 'other'].includes(reasonCode) || description.length < 10 || description.length > 3000) {
    return send(res, 400, "DISPUTE_INVALID", "Give a valid order, issue type and clear description.");
  }
  const supabase = getClient();
  const { data, error } = await supabase.rpc("marketplace_open_dispute_v1", {
    p_actor_user_id: actor.userId, p_order_id: orderId, p_reason_code: reasonCode, p_description: description,
  });
  if (error) return send(res, 409, "DISPUTE_UNAVAILABLE", "A report already exists, or this order is outside the 10-hour protection window.");
  return res.status(201).json({ success: true, dispute: data });
}

async function beginSellerVerification(req, res) {
  const actor = await requireActor(req, res); if (!actor) return;
  const body = readBody(req);
  if (body.accepted !== true || body.adultConfirmed !== true || text(body.consentVersion) !== verificationConsentVersion) {
    return send(res, 400, 'VERIFICATION_CONSENT_REQUIRED', 'Read and accept the current seller identity notice before continuing.');
  }
  if (!hasPremblyWidgetConfiguration()) return send(res, 503, 'PREMBLY_CONFIG_REQUIRED', 'Seller verification is not configured yet.');
  const supabase = getClient();
  const { data: seller, error } = await supabase.from('marketplace_seller_profiles')
    .select('user_id,verification_status,verification_provider,updated_at,public_selling_enabled,public_plan_expires_at')
    .eq('user_id', actor.userId).maybeSingle();
  if (error) throw error;
  if (seller?.verification_status === 'verified') return res.status(200).json({ success: true, status: 'verified' });
  const premiumActive = seller?.public_selling_enabled === true
    && Date.parse(seller?.public_plan_expires_at || '') > Date.now();
  if (!premiumActive) return send(res, 403, 'PREMIUM_REQUIRED', 'Activate a Marketplace Premium plan before verifying your seller identity.');
  const pendingSince = Date.parse(seller?.updated_at || '');
  if (seller?.verification_status === 'pending' && Number.isFinite(pendingSince) && pendingSince > Date.now() - 60_000) {
    return send(res, 409, 'VERIFICATION_IN_PROGRESS', 'A verification window was just opened. Finish it or wait one minute before starting again.');
  }
  const reference = `MP-PREMBLY-${randomUUID()}`;
  const changes = { verification_provider: 'prembly_widget', verification_reference: reference, verification_status: 'pending', updated_at: new Date().toISOString() };
  await supabase.from('marketplace_verification_attempts')
    .update({ status: 'expired', failure_code: 'superseded', completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('user_id', actor.userId).eq('status', 'pending');
  const saved = seller
    ? await supabase.from('marketplace_seller_profiles').update(changes).eq('user_id', actor.userId).neq('verification_status', 'verified').select('user_id')
    : await supabase.from('marketplace_seller_profiles').insert({ user_id: actor.userId, ...changes }).select('user_id');
  if (saved.error) throw saved.error;
  if (!saved.data?.length) return send(res, 409, 'VERIFICATION_CHANGED', 'Verification changed. Refresh before trying again.');
  const consentedAt = new Date().toISOString();
  const attempt = await supabase.from('marketplace_verification_attempts').insert({
    reference,
    user_id: actor.userId,
    provider: 'prembly_widget',
    status: 'pending',
    consent_version: verificationConsentVersion,
    adult_confirmed: true,
    consented_at: consentedAt,
    created_at: consentedAt,
    updated_at: consentedAt,
  });
  if (attempt.error) {
    await supabase.from('marketplace_seller_profiles')
      .update({ verification_status: 'unverified', verification_reference: null, updated_at: new Date().toISOString() })
      .eq('user_id', actor.userId).eq('verification_reference', reference);
    throw attempt.error;
  }
  const config = premblyClientConfiguration();
  return res.status(200).json({
    success: true,
    status: 'pending',
    reference,
    widgetKey: config.widgetKey,
    widgetId: config.widgetId,
    isTest: config.isTest,
    consentVersion: verificationConsentVersion,
    email: actor.email,
    firstName: text(actor.clerkUser?.firstName || actor.fullName?.split(' ')[0] || 'Plugsy'),
    lastName: text(actor.clerkUser?.lastName || actor.fullName?.split(' ').slice(1).join(' ')) || 'User',
  });
}

async function finalizeSellerVerification(supabase, { userId, reference, sessionId, status }) {
  if (!['verified', 'rejected'].includes(status)) return false;
  const now = new Date().toISOString();
  const { data: attempts, error: attemptError } = await supabase.from('marketplace_verification_attempts')
    .update({
      status,
      provider_session_id: sessionId || null,
      completed_at: now,
      failure_code: status === 'rejected' ? 'provider_rejected' : null,
      last_provider_check_at: now,
      updated_at: now,
    })
    .eq('user_id', userId).eq('reference', reference).eq('status', 'pending').select('id');
  if (attemptError) throw attemptError;
  if (!attempts?.length) return false;
  const { data: sellers, error: sellerError } = await supabase.from('marketplace_seller_profiles')
    .update({
      verification_status: status,
      verification_provider: 'prembly_widget',
      verification_reference: sessionId || reference,
      updated_at: now,
    })
    .eq('user_id', userId).eq('verification_reference', reference).eq('verification_status', 'pending')
    .select('verification_status');
  if (sellerError) throw sellerError;
  return Boolean(sellers?.length);
}

async function repairRejectedSellerVerification(supabase, { userId, reference, sessionId }) {
  const now = new Date().toISOString();
  const { data: attempts, error: attemptError } = await supabase.from('marketplace_verification_attempts')
    .update({
      status: 'verified',
      provider_session_id: sessionId || null,
      failure_code: null,
      completed_at: now,
      last_provider_check_at: now,
      updated_at: now,
    })
    .eq('user_id', userId).eq('reference', reference).eq('status', 'rejected').select('id');
  if (attemptError) throw attemptError;
  if (!attempts?.length) return false;
  const { data: sellers, error: sellerError } = await supabase.from('marketplace_seller_profiles')
    .update({
      verification_status: 'verified',
      verification_provider: 'prembly_widget',
      verification_reference: sessionId || reference,
      updated_at: now,
    })
    .eq('user_id', userId).eq('verification_status', 'rejected').select('verification_status');
  if (sellerError) throw sellerError;
  return Boolean(sellers?.length);
}

async function completeSellerVerification(req, res) {
  const actor = await requireActor(req, res); if (!actor) return;
  const body = readBody(req);
  const reference = text(body.reference);
  const sessionId = text(body.sessionId);
  if (!/^MP-PREMBLY-[0-9a-f-]{36}$/i.test(reference) || !/^[A-Za-z0-9_-]{8,128}$/.test(sessionId)) {
    return send(res, 400, 'VERIFICATION_SESSION_INVALID', 'Prembly did not return a valid verification session.');
  }
  const supabase = getClient();
  const [{ data: seller, error }, { data: attempt, error: attemptError }] = await Promise.all([
    supabase.from('marketplace_seller_profiles').select('user_id,verification_status,verification_reference')
      .eq('user_id', actor.userId).eq('verification_reference', reference).maybeSingle(),
    supabase.from('marketplace_verification_attempts').select('id,status')
      .eq('user_id', actor.userId).eq('reference', reference).maybeSingle(),
  ]);
  if (error) throw error;
  if (attemptError) throw attemptError;
  if (!seller || !attempt || attempt.status !== 'pending') return send(res, 409, 'VERIFICATION_CHANGED', 'This verification attempt is no longer active.');
  if (seller.verification_status === 'verified') return res.status(200).json({ success: true, status: 'verified' });
  let session;
  try {
    session = await fetchPremblySession(sessionId);
  } catch (providerError) {
    const code = text(providerError?.code || providerError?.message).toUpperCase();
    if (code === 'PREMBLY_SESSION_NOT_FOUND') return send(res, 409, 'VERIFICATION_STILL_PROCESSING', 'Prembly is still preparing the result. Your status will update automatically.');
    if (code === 'PREMBLY_RATE_LIMITED') return send(res, 429, 'VERIFICATION_RATE_LIMITED', 'Prembly is processing too many requests. Please wait a moment.');
    return send(res, 503, 'VERIFICATION_PROVIDER_UNAVAILABLE', 'Prembly could not confirm the result yet. Your status will update automatically.');
  }
  const sessionReference = premblySessionReference(session);
  const belongsToAttempt = sessionReference === reference;
  if (!belongsToAttempt) return send(res, 403, 'VERIFICATION_SESSION_MISMATCH', 'This Prembly session does not belong to your Plugsy account.');
  const status = premblyWidgetOutcome(session);
  if (status === 'pending') {
    await supabase.from('marketplace_verification_attempts')
      .update({ provider_session_id: sessionId, last_provider_check_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('user_id', actor.userId).eq('reference', reference).eq('status', 'pending');
    return res.status(202).json({ success: true, status: 'pending', phase: 'provider_processing' });
  }
  const updated = await finalizeSellerVerification(supabase, { userId: actor.userId, reference, sessionId, status });
  if (!updated) return send(res, 409, 'VERIFICATION_CHANGED', 'Verification was already updated. Refresh your seller workspace.');
  return res.status(200).json({ success: true, status });
}

async function checkSellerVerification(req, res) {
  const actor = await requireActor(req, res); if (!actor) return;
  const supabase = getClient();
  const [{ data: seller, error: sellerError }, { data: attempt, error: attemptError }] = await Promise.all([
    supabase.from('marketplace_seller_profiles').select('verification_status,verification_reference').eq('user_id', actor.userId).maybeSingle(),
    supabase.from('marketplace_verification_attempts')
      .select('reference,provider_session_id,status,last_provider_check_at,created_at')
      .eq('user_id', actor.userId).in('status', ['pending', 'rejected']).order('created_at', { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (sellerError || attemptError) throw sellerError || attemptError;
  if (seller?.verification_status === 'verified') return res.status(200).json({ success: true, status: 'verified', phase: 'complete' });
  if (!attempt) return res.status(200).json({ success: true, status: seller?.verification_status || 'unverified', phase: 'not_started' });
  const lastChecked = Date.parse(attempt.last_provider_check_at || '');
  if (attempt.status === 'pending' && Number.isFinite(lastChecked) && lastChecked > Date.now() - 4_000) {
    return res.status(202).json({ success: true, status: 'pending', phase: attempt.provider_session_id ? 'provider_processing' : 'waiting_for_provider' });
  }
  await supabase.from('marketplace_verification_attempts')
    .update({ last_provider_check_at: new Date().toISOString() })
    .eq('user_id', actor.userId).eq('reference', attempt.reference).eq('status', 'pending');
  let sessionId = text(attempt.provider_session_id);
  if (!sessionId) {
    const found = await findPremblySession({ reference: attempt.reference });
    sessionId = premblySessionId(found);
    if (sessionId) {
      await supabase.from('marketplace_verification_attempts')
        .update({ provider_session_id: sessionId, updated_at: new Date().toISOString() })
        .eq('user_id', actor.userId).eq('reference', attempt.reference).eq('status', 'pending');
    }
  }
  if (!sessionId) return res.status(202).json({ success: true, status: 'pending', phase: 'waiting_for_provider' });
  let session;
  try {
    session = await fetchPremblySession(sessionId);
  } catch (providerError) {
    const code = text(providerError?.code || providerError?.message).toUpperCase();
    if (['PREMBLY_SESSION_NOT_FOUND', 'PREMBLY_RATE_LIMITED', 'PREMBLY_LOOKUP_UNAVAILABLE'].includes(code)) {
      return res.status(202).json({ success: true, status: 'pending', phase: 'provider_processing' });
    }
    throw providerError;
  }
  const sessionReference = premblySessionReference(session);
  if (sessionReference !== attempt.reference) {
    return send(res, 403, 'VERIFICATION_SESSION_MISMATCH', 'Prembly returned a session that does not belong to this account.');
  }
  const status = premblyWidgetOutcome(session);
  if (status === 'pending') {
    if (attempt.status === 'rejected') {
      const now = new Date().toISOString();
      await Promise.all([
        supabase.from('marketplace_verification_attempts')
          .update({ status: 'pending', failure_code: null, completed_at: null, last_provider_check_at: now, updated_at: now })
          .eq('user_id', actor.userId).eq('reference', attempt.reference).eq('status', 'rejected'),
        supabase.from('marketplace_seller_profiles')
          .update({ verification_status: 'pending', verification_reference: attempt.reference, updated_at: now })
          .eq('user_id', actor.userId).eq('verification_status', 'rejected'),
      ]);
    }
    return res.status(202).json({ success: true, status, phase: 'provider_processing' });
  }
  if (status === 'verified' && attempt.status === 'rejected') {
    await repairRejectedSellerVerification(supabase, { userId: actor.userId, reference: attempt.reference, sessionId });
  } else if (attempt.status === 'pending') {
    await finalizeSellerVerification(supabase, { userId: actor.userId, reference: attempt.reference, sessionId, status });
  }
  return res.status(200).json({ success: true, status, phase: 'complete' });
}

async function cancelSellerVerification(req, res) {
  const actor = await requireActor(req, res); if (!actor) return;
  const reference = text(readBody(req).reference);
  if (!/^MP-PREMBLY-[0-9a-f-]{36}$/i.test(reference)) {
    return send(res, 400, 'VERIFICATION_REFERENCE_INVALID', 'Choose a valid verification attempt.');
  }
  const { data, error } = await getClient().from('marketplace_seller_profiles')
    .update({ verification_status: 'unverified', verification_reference: null, updated_at: new Date().toISOString() })
    .eq('user_id', actor.userId)
    .eq('verification_status', 'pending')
    .eq('verification_reference', reference)
    .select('verification_status');
  if (error) throw error;
  if (data?.length) {
    await getClient().from('marketplace_verification_attempts')
      .update({ status: 'cancelled', failure_code: 'user_closed', completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('user_id', actor.userId).eq('reference', reference).eq('status', 'pending');
  }
  return res.status(200).json({ success: true, status: data?.length ? 'unverified' : 'unchanged' });
}

async function activatePremium(req, res) {
  if (process.env.MARKETPLACE_PAYMENTS_ENABLED !== 'true') return send(res,403,'MARKETPLACE_PREVIEW','Paid plans are disabled during the marketplace preview.');
  const actor = await requireActor(req,res); if (!actor) return;
  const body = readBody(req);
  if (!idempotencyPattern.test(text(body.idempotencyKey)) || body.acceptedTermsVersion !== 'marketplace-premium-v1') return send(res,400,'PREMIUM_INPUT_INVALID','Accept the seller plan terms before activation.');
  const planCode = ['monthly', 'yearly'].includes(text(body.planCode)) ? text(body.planCode) : 'monthly';
  const {data,error} = await getClient().rpc('marketplace_activate_premium_v2', {
    p_actor_user_id: actor.userId, p_actor_email: actor.email || '', p_idempotency_key: text(body.idempotencyKey), p_plan_code: planCode,
  });
  if (error) return send(res,409,'PREMIUM_ACTIVATION_UNAVAILABLE',`Activation requires an inactive plan and at least ₦${planCode === 'yearly' ? '13,500' : '1,500'} in your Wallet.`);
  const { error: preferenceError } = await getClient().from('marketplace_seller_profiles').update({
    premium_auto_renew: body.autoRenew === true,
    premium_plan_code: planCode,
    premium_renewal_failure: null,
    updated_at: new Date().toISOString(),
  }).eq('user_id', actor.userId);
  if (preferenceError) console.error('[marketplace] premium renewal preference pending', preferenceError.message || preferenceError);
  return res.status(200).json({success:true,plan:data});
}

async function startPremiumTrial(req, res) {
  if (process.env.MARKETPLACE_PAYMENTS_ENABLED !== 'true') return send(res,403,'MARKETPLACE_PREVIEW','Seller plans are disabled during the marketplace preview.');
  const actor = await requireActor(req,res); if (!actor) return;
  const body = readBody(req);
  if (body.acceptedTermsVersion !== 'marketplace-premium-v1' || body.acceptedAutoRenew !== true) {
    return send(res,400,'PREMIUM_TRIAL_TERMS_REQUIRED','Confirm the free month and ₦1,500 monthly wallet renewal before starting.');
  }
  const { data, error } = await getClient().rpc('marketplace_start_premium_trial_v1', {
    p_actor_user_id: actor.userId,
    p_plan_code: 'monthly',
  });
  if (error) return send(res,409,'PREMIUM_TRIAL_UNAVAILABLE',error.message?.includes('ALREADY_USED') ? 'Your one-time free Premium month has already been used.' : 'The free Premium month could not be started.');
  return res.status(200).json({ success: true, plan: data });
}

async function setPremiumAutoRenew(req, res) {
  const actor = await requireActor(req,res); if (!actor) return;
  const body = readBody(req);
  const planCode = ['monthly','yearly'].includes(text(body.planCode)) ? text(body.planCode) : 'monthly';
  if (typeof body.enabled !== 'boolean') return send(res,400,'PREMIUM_RENEWAL_INPUT_INVALID','Choose whether automatic renewal should be on or off.');
  const { data, error } = await getClient().rpc('marketplace_set_premium_auto_renew_v1', {
    p_actor_user_id: actor.userId,
    p_enabled: body.enabled,
    p_plan_code: planCode,
  });
  if (error) return send(res,409,'PREMIUM_RENEWAL_UNAVAILABLE','Automatic renewal could not be updated.');
  return res.status(200).json({ success: true, renewal: data });
}

async function processPremiumRenewals(req, res) {
  const expectedSecret = text(process.env.CRON_SECRET);
  const receivedSecret = text(req.headers?.authorization).replace(/^Bearer\s+/i, '');
  if (!secretsMatch(expectedSecret, receivedSecret)) return send(res,401,'CRON_UNAUTHORIZED','Not authorized.');
  const { data, error } = await getClient().rpc('marketplace_process_premium_renewals_v1', { p_limit: 250 });
  if (error) throw error;
  return res.status(200).json({ success: true, renewals: data });
}

async function activateStorage(req, res) {
  if (process.env.MARKETPLACE_PAYMENTS_ENABLED !== 'true') return send(res,403,'MARKETPLACE_PREVIEW','Paid plans are disabled during the marketplace preview.');
  const actor = await requireActor(req,res); if (!actor) return;
  const body = readBody(req); const capacityGb = Number(body.capacityGb);
  if (!idempotencyPattern.test(text(body.idempotencyKey)) || !Number.isInteger(capacityGb) || capacityGb < 1 || capacityGb > 10) return send(res,400,'STORAGE_PLAN_INVALID','Choose storage between 1GB and 10GB.');
  const { data, error } = await getClient().rpc('marketplace_activate_storage_v1', { p_actor_user_id: actor.userId, p_actor_email: actor.email || '', p_idempotency_key: text(body.idempotencyKey), p_capacity_gb: capacityGb });
  if (error) return send(res,409,'STORAGE_ACTIVATION_UNAVAILABLE',error.message?.includes('INSUFFICIENT_FUNDS') ? 'You do not have enough money in your Plugsy Wallet for this storage plan.' : 'Storage upgrade is temporarily unavailable.');
  return res.status(200).json({ success: true, plan: data });
}

async function releaseDue(req, res) {
  if (process.env.MARKETPLACE_PAYMENTS_ENABLED !== 'true') return send(res, 403, "MARKETPLACE_PREVIEW", "Marketplace purchases are not enabled yet.");
  const expectedSecret = text(process.env.CRON_SECRET);
  const receivedSecret = text(req.headers?.authorization).replace(/^Bearer\s+/i, "");
  if (!secretsMatch(expectedSecret, receivedSecret)) return send(res, 401, "CRON_UNAUTHORIZED", "Not authorized.");
  const supabase = getClient();
  const [walletResult, guestResult] = await Promise.all([
    supabase.rpc("marketplace_release_due_orders_v1", { p_limit: 250 }),
    supabase.rpc("marketplace_release_due_guest_orders_v1", { p_limit: 250 }),
  ]);
  if (walletResult.error || guestResult.error) throw walletResult.error || guestResult.error;
  let email = { sent: 0, failed: 0, skipped: true };
  try { email = await flushMarketplaceEmails(supabase); }
  catch (emailError) { console.error("[marketplace] payout email pending", emailError?.message || emailError); }
  return res.status(200).json({ success: true, released: Number(walletResult.data || 0) + Number(guestResult.data || 0), email });
}

const secretsMatch = (expected, received) => Boolean(expected) && Buffer.byteLength(expected) === Buffer.byteLength(received) && timingSafeEqual(Buffer.from(expected), Buffer.from(received));

async function flushMarketplaceEmails(supabase, limit = 25) {
  if(process.env.MARKETPLACE_PAYMENTS_ENABLED!=='true' || !text(process.env.RESEND_API_KEY)) return { sent: 0, failed: 0, skipped: true };
  const resend=new Resend(process.env.RESEND_API_KEY);
  const {data:jobs,error}=await supabase.rpc('marketplace_claim_emails_v1',{p_limit:Math.min(25, Math.max(1, Number(limit) || 25))}); if(error) throw error;
  let sent=0; let failed=0;
  for(const job of jobs||[]) {
    let messageId=null; let failure=null;
    try { const result=await resend.emails.send(buildMarketplaceEmail(job),{idempotencyKey:`marketplace-email:${job.id}`}); if(result.error) throw new Error(result.error.name || 'RESEND_SEND_FAILED'); messageId=result.data?.id; if(!messageId) throw new Error('RESEND_MESSAGE_ID_MISSING'); }
    catch(err) { failure=err?.message || 'EMAIL_SEND_FAILED'; }
    const result=await supabase.rpc('marketplace_finish_email_v1',{p_id:job.id,p_lease:job.lease_token,p_message_id:messageId,p_error:failure});
    if(result.error) throw result.error;
    if(messageId&&result.data) sent++; else failed++;
  }
  return { sent, failed, skipped: false };
}

async function flushProductUpdateEmails(supabase, limit = 25) {
  if (!text(process.env.RESEND_API_KEY)) return { sent: 0, failed: 0, skipped: true };
  const { data: jobs, error } = await supabase.from('marketplace_product_update_notifications')
    .select('id,buyer_email,title,message,attempts').in('status', ['pending', 'failed']).lte('next_attempt_at', new Date().toISOString()).order('created_at', { ascending: true }).limit(Math.min(25, Math.max(1, Number(limit) || 25)));
  if (error) throw error;
  const resend = new Resend(process.env.RESEND_API_KEY);
  let sent = 0; let failed = 0;
  for (const job of jobs || []) {
    let messageId = null; let lastError = null;
    try {
      const result = await resend.emails.send(buildMarketplaceProductUpdateEmail({ recipient: job.buyer_email, title: job.title, message: job.message }), { idempotencyKey: `marketplace-product-update:${job.id}` });
      if (result.error) throw new Error(result.error.name || 'PRODUCT_UPDATE_EMAIL_FAILED');
      messageId = result.data?.id || null;
      if (!messageId) throw new Error('RESEND_MESSAGE_ID_MISSING');
    } catch (sendError) { lastError = sendError?.message || 'PRODUCT_UPDATE_EMAIL_FAILED'; }
    const nextAttempts = Number(job.attempts || 0) + 1;
    const { error: updateError } = await supabase.from('marketplace_product_update_notifications').update({ status: messageId ? 'sent' : nextAttempts >= 8 ? 'failed' : 'pending', attempts: nextAttempts, provider_message_id: messageId, last_error: lastError, next_attempt_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(), sent_at: messageId ? new Date().toISOString() : null }).eq('id', job.id);
    if (updateError) throw updateError;
    if (messageId) sent += 1; else failed += 1;
  }
  return { sent, failed, skipped: false };
}

async function scanPendingMarketplaceAssets(supabase, limit = 25) {
  if (!text(process.env.VIRUSTOTAL_API_KEY)) return { checked: 0, approved: 0, rejected: 0, pending: 0, skipped: true };
  const { data: assets, error } = await supabase.from('marketplace_assets')
    .select('id,listing_id,scan_reference')
    .eq('status', 'quarantined')
    .like('scan_reference', 'virustotal_private:%')
    .order('created_at', { ascending: true })
    .limit(Math.min(50, Math.max(1, Number(limit) || 25)));
  if (error) throw error;

  const summary = { checked: 0, approved: 0, rejected: 0, pending: 0, skipped: false };
  for (const asset of assets || []) {
    summary.checked += 1;
    try {
      const scan = await checkMarketplaceAssetScan(asset.scan_reference);
      if (scan.state === 'pending') { summary.pending += 1; continue; }
      if (scan.state !== 'clean' && scan.state !== 'rejected') continue;
      const { data, error: updateError } = await supabase.from('marketplace_assets')
        .update({ status: scan.state, scan_reference: `virustotal_private:${scan.analysisId}`, scanned_at: new Date().toISOString() })
        .eq('id', asset.id).eq('status', 'quarantined').select('id').maybeSingle();
      if (updateError) throw updateError;
      if (!data) continue;
      if (scan.state === 'clean') {
        summary.approved += 1;
        const { data: listing } = await supabase.from('marketplace_listings').select('title').eq('id', asset.listing_id).maybeSingle();
        await queueProductUpdateNotifications(supabase, asset.listing_id, listing?.title || 'Your purchased product');
      } else summary.rejected += 1;
    } catch (scanError) {
      console.error('[marketplace] automatic file review deferred', { assetId: asset.id, message: scanError?.message || scanError });
    }
  }
  return summary;
}

async function processEmails(req,res) {
  const secret=text(req.headers?.authorization).replace(/^Bearer\s+/i,'');
  if(!secretsMatch(text(process.env.CRON_SECRET),secret)) return send(res,401,'CRON_UNAUTHORIZED','Not authorized.');
  const supabase = getClient();
  try { await liftExpiredSellerRestrictions(supabase); }
  catch (restrictionError) { console.error('[marketplace] scheduled restriction expiry check deferred', restrictionError?.message || restrictionError); }
  let fileReviews = { checked: 0, approved: 0, rejected: 0, pending: 0, skipped: true };
  try { fileReviews = await scanPendingMarketplaceAssets(supabase); }
  catch (scanError) { console.error('[marketplace] scheduled file review deferred', scanError?.message || scanError); }
  const result = await flushMarketplaceEmails(supabase);
  const updates = await flushProductUpdateEmails(supabase);
  return res.status(200).json({ success: true, ...result, productUpdates: updates, fileReviews });
}

async function adminWorkspace(req, res) {
  const supabase = getClient();
  const actor = await requireVerifiedClerkAdmin(req, res, supabase);
  if (!actor) return;
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || 'localhost'}`);
  const days = Math.min(365, Math.max(1, Number.parseInt(url.searchParams.get('days') || '30', 10) || 30));
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const results = await Promise.all([
    supabase.from('marketplace_disputes').select('id,order_id,buyer_id,seller_id,reason_code,description,status,resolution_note,created_at').order('created_at', { ascending: false }).limit(100),
    supabase.from('marketplace_seller_profiles').select('user_id,verification_status,verification_provider,verification_reference,public_selling_enabled,public_plan_expires_at,total_sales_count,completed_orders_count,upheld_disputes_count').order('updated_at', { ascending: false }).limit(100),
    supabase.from('marketplace_audit_events').select('id,actor_id,action,entity_id,details,created_at').order('created_at', { ascending: false }).limit(50),
    supabase.from('marketplace_orders').select('id,order_reference,buyer_id,seller_id,listing_id,amount,platform_fee,seller_amount,reseller_amount,payment_status,funds_status,created_at,listing:marketplace_listings(title,category)').gte('created_at', since).order('created_at', { ascending: true }).limit(5000),
    supabase.from('marketplace_guest_orders').select('id,order_reference,seller_id,listing_id,buyer_email,amount,platform_fee,seller_amount,payment_status,funds_status,created_at').gte('created_at', since).order('created_at', { ascending: true }).limit(5000),
    supabase.from('marketplace_listings').select('id,title,category,status,visibility,price,seller_id,created_at').order('created_at', { ascending: false }).limit(1000),
    supabase.from('marketplace_assets').select('id,seller_id,listing_id,original_name,content_type,status,expected_size,actual_size,created_at').order('created_at', { ascending: false }).limit(2000),
  ]);
  if (results.some((result) => result.error)) throw results.find((result) => result.error).error;
  const sellerIds = (results[1].data || []).map((seller) => seller.user_id).filter(Boolean);
  const [sellerProfilesResult, allSellerOrdersResult, allGuestSellerOrdersResult, allDisputesResult, restrictionsResult, sellerMilestonesResult] = await Promise.all([
    sellerIds.length ? supabase.from('profile_directory_v1').select('clerk_id,username,full_name,profile_pic_url,image_url').in('clerk_id', sellerIds) : Promise.resolve({ data: [], error: null }),
    supabase.from('marketplace_orders').select('seller_id,amount,seller_amount,payment_status').eq('payment_status', 'paid').limit(10000),
    supabase.from('marketplace_guest_orders').select('seller_id,amount,seller_amount,payment_status').eq('payment_status', 'paid').limit(10000),
    supabase.from('marketplace_disputes').select('seller_id,status').limit(5000),
    sellerIds.length ? supabase.from('marketplace_seller_restrictions').select('seller_id,id,reason,starts_at,expires_at,status').in('seller_id', sellerIds).eq('status', 'active').gt('expires_at', new Date().toISOString()) : Promise.resolve({ data: [], error: null }),
    sellerIds.length ? supabase.from('marketplace_seller_milestones').select('seller_id,milestone_code,target_amount,reward_summary,cash_reward_amount,fulfilment_status,reached_at,fulfilled_at,fulfilment_note').in('seller_id', sellerIds) : Promise.resolve({ data: [], error: null }),
  ]);
  if (sellerProfilesResult.error || allSellerOrdersResult.error || allGuestSellerOrdersResult.error || allDisputesResult.error) throw sellerProfilesResult.error || allSellerOrdersResult.error || allGuestSellerOrdersResult.error || allDisputesResult.error;
  const profileBySeller = new Map((sellerProfilesResult.data || []).map((profile) => [profile.clerk_id, profile]));
  const sellerTotals = new Map();
  for (const order of [...(allSellerOrdersResult.data || []), ...(allGuestSellerOrdersResult.data || [])]) {
    const total = sellerTotals.get(order.seller_id) || { grossVolume: 0, sellerRevenue: 0, paidOrders: 0 };
    total.grossVolume += Number(order.amount || 0);
    total.sellerRevenue += Number(order.seller_amount || 0);
    total.paidOrders += 1;
    sellerTotals.set(order.seller_id, total);
  }
  const reportTotals = new Map();
  for (const report of allDisputesResult.data || []) {
    const total = reportTotals.get(report.seller_id) || { total: 0, open: 0 };
    total.total += 1;
    if (['open', 'seller_response'].includes(report.status)) total.open += 1;
    reportTotals.set(report.seller_id, total);
  }
  const restrictionBySeller = new Map((restrictionsResult.error ? [] : restrictionsResult.data || []).map((restriction) => [restriction.seller_id, restriction]));
  const milestonesBySeller = new Map();
  for (const row of (sellerMilestonesResult.error ? [] : sellerMilestonesResult.data || [])) {
    const list = milestonesBySeller.get(row.seller_id) || [];
    list.push(row);
    milestonesBySeller.set(row.seller_id, list);
  }
  const sellers = (results[1].data || []).map((seller) => {
    const profile = profileBySeller.get(seller.user_id);
    const totals = sellerTotals.get(seller.user_id) || { grossVolume: 0, sellerRevenue: 0, paidOrders: 0 };
    const storedRows = milestonesBySeller.get(seller.user_id) || [];
    const milestones = SELLER_MILESTONE_DEFINITIONS.map((milestone) => {
      const row = storedRows.find((entry) => entry.milestone_code === milestone.code);
      const reached = Boolean(row) || milestoneMetricValue(milestone, totals) >= milestone.target;
      return {
        ...milestone,
        reached,
        reachedAt: row?.reached_at || null,
        fulfilmentStatus: reached ? (row?.fulfilment_status || 'pending_review') : 'locked',
        fulfilledAt: row?.fulfilled_at || null,
        fulfilmentNote: row?.fulfilment_note || null,
      };
    });
    return { ...seller, name: profile?.full_name || profile?.username || 'Plugsy seller', username: profile?.username || null, avatar: profile?.profile_pic_url || profile?.image_url || null, totals, reports: reportTotals.get(seller.user_id) || { total: 0, open: 0 }, restriction: restrictionBySeller.get(seller.user_id) || null, milestones };
  });
  const orders = results[3].data || [];
  const guestOrders = results[4].data || [];
  const paid = orders.filter((order) => order.payment_status === 'paid');
  const paidGuestOrders = guestOrders.filter((order) => order.payment_status === 'paid');
  const uniqueBuyers = new Set(paid.map((order) => order.buyer_id)).size;
  return res.status(200).json({ success: true, days, generatedAt: new Date().toISOString(), disputes: results[0].data, sellers, events: results[2].data, orders, guestOrders, listings: results[5].data || [], assets: results[6].data || [], summary: {
    grossVolume: [...paid, ...paidGuestOrders].reduce((sum, order) => sum + Number(order.amount || 0), 0),
    platformRevenue: [...paid, ...paidGuestOrders].reduce((sum, order) => sum + Number(order.platform_fee || 0), 0),
    orders: paid.length + paidGuestOrders.length,
    uniqueBuyers,
    heldValue: [...orders, ...guestOrders].filter((order) => order.funds_status === 'held').reduce((sum, order) => sum + Number(order.seller_amount || 0), 0),
    refundedValue: orders.filter((order) => order.payment_status === 'refunded').reduce((sum, order) => sum + Number(order.amount || 0), 0),
  }});
}

async function adminDisputeDetails(req, res) {
  const supabase = getClient();
  const actor = await requireVerifiedClerkAdmin(req, res, supabase);
  if (!actor) return;
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || 'localhost'}`);
  const disputeId = text(req.query?.disputeId || url.searchParams.get('disputeId'));
  if (!/^[0-9a-f-]{36}$/i.test(disputeId)) return send(res, 400, 'DISPUTE_ID_INVALID', 'Choose a valid buyer report.');
  const { data: dispute, error: disputeError } = await supabase.from('marketplace_disputes')
    .select('id,order_id,buyer_id,seller_id,reason_code,description,evidence,status,resolution_note,resolved_by,resolved_at,created_at,updated_at')
    .eq('id', disputeId).maybeSingle();
  if (disputeError) throw disputeError;
  if (!dispute) return send(res, 404, 'DISPUTE_NOT_FOUND', 'That buyer report was not found.');
  const { data: order, error: orderError } = await supabase.from('marketplace_orders')
    .select('id,order_reference,buyer_id,seller_id,listing_id,reseller_user_id,listing_snapshot,amount,platform_fee,seller_amount,reseller_amount,currency,payment_status,funds_status,hold_expires_at,payout_available_at,created_at,updated_at')
    .eq('id', dispute.order_id).maybeSingle();
  if (orderError) throw orderError;
  if (!order) return send(res, 404, 'DISPUTE_ORDER_NOT_FOUND', 'The order linked to this report was not found.');
  const [profilesResult, listingResult, entitlementResult, sellerResult] = await Promise.all([
    supabase.from('profiles').select('clerk_id,full_name,username,email,profile_pic_url,image_url').in('clerk_id', [dispute.buyer_id, dispute.seller_id]),
    supabase.from('marketplace_listings').select('id,seller_id,title,slug,summary,description,category,price,currency,cover_image_url,delivery_label,visibility,status,delivery_url,delivery_asset_id,created_at,updated_at').eq('id', order.listing_id).maybeSingle(),
    supabase.from('marketplace_entitlements').select('access_status,granted_at').eq('order_id', order.id).maybeSingle(),
    supabase.from('marketplace_seller_profiles').select('verification_status,total_sales_count,completed_orders_count,upheld_disputes_count').eq('user_id', dispute.seller_id).maybeSingle(),
  ]);
  const failed = [profilesResult, listingResult, entitlementResult, sellerResult].find((result) => result.error);
  if (failed) throw failed.error;
  const profiles = new Map((profilesResult.data || []).map((profile) => [profile.clerk_id, profile]));
  const profile = (userId) => {
    const row = profiles.get(userId) || {};
    return { id: userId, name: row.full_name || row.username || 'Plugsy user', username: row.username || null, email: row.email || null, avatar: row.profile_pic_url || row.image_url || null };
  };
  const deliveries = await resolveDeliveryItems(supabase, order.listing_id, order.listing_snapshot);
  const { error: auditError } = await supabase.from('marketplace_audit_events').insert({ actor_id: actor.userId, action: 'dispute_review_opened', entity_id: dispute.id, details: { order_id: order.id, listing_id: order.listing_id } });
  if (auditError) throw auditError;
  return res.status(200).json({
    success: true,
    dispute,
    order: { ...order, listing_snapshot: undefined },
    purchasedProduct: order.listing_snapshot || {},
    currentProduct: listingResult.data || null,
    entitlement: entitlementResult.data || null,
    sellerRecord: sellerResult.data || null,
    buyer: profile(dispute.buyer_id),
    seller: profile(dispute.seller_id),
    deliveries,
  });
}

async function resaleWorkspace(req, res) {
  const actor = await requireActor(req,res); if (!actor) return;
  const supabase=getClient();
  const fields='id,listing_id,requester_id,seller_id,requested_commission_percent,status,purchase_code,seller_note,listing:marketplace_listings(id,title,visibility,private_access_token)';
  const [outgoing,incoming,earnings]=await Promise.all([
    supabase.from('marketplace_resale_requests').select(fields).eq('requester_id',actor.userId).order('created_at',{ascending:false}).limit(100),
    supabase.from('marketplace_resale_requests').select(fields).eq('seller_id',actor.userId).order('created_at',{ascending:false}).limit(100),
    supabase.from('marketplace_orders').select('id,order_reference,listing_id,reseller_amount,funds_status,hold_expires_at,payout_available_at,created_at,listing:marketplace_listings(title)').eq('reseller_user_id',actor.userId).eq('payment_status','paid').order('created_at',{ascending:false}).limit(100),
  ]);
  if(outgoing.error || incoming.error || earnings.error) throw outgoing.error || incoming.error || earnings.error;
  return res.status(200).json({success:true,outgoing:outgoing.data,incoming:incoming.data,earnings:earnings.data||[]});
}

async function resaleMutation(req,res,action) {
  const actor=await requireActor(req,res); if(!actor) return;
  const supabase=getClient(); const body=readBody(req); let result;
  if(action==='request-resale') {
    if(!/^[0-9a-f-]{36}$/i.test(text(body.listingId)) || !Number.isFinite(Number(body.percent)) || Number(body.percent)<1 || Number(body.percent)>80) return send(res,400,'RESALE_REQUEST_INVALID','Choose a product and commission between 1% and 80%.');
    result=await supabase.rpc('marketplace_request_resale_v1',{p_actor_id:actor.userId,p_listing_id:body.listingId,p_percent:Number(body.percent),p_private_token:text(body.privateAccessToken)||null});
  } else {
    if(!/^[0-9a-f-]{36}$/i.test(text(body.requestId)) || !['approved','rejected','revoked'].includes(body.status) || text(body.note).length>1000) return send(res,400,'RESALE_DECISION_INVALID','Choose a valid resale request and decision.');
    result=await supabase.rpc('marketplace_decide_resale_v1',{p_actor_id:actor.userId,p_request_id:body.requestId,p_status:body.status,p_note:text(body.note)});
  }
  if(result.error) return send(res,409,'RESALE_UNAVAILABLE','This resale action is unavailable or the request has already changed.');
  return res.status(200).json({success:true,result:result.data});
}

async function fileMutation(req,res,action) {
  const actor=await requireActor(req,res); if(!actor) return;
  const supabase=getClient(); const body=readBody(req);
  if(action==='prepare-upload') {
    let filename; try{filename=validateMarketplaceFile({name:body.name,contentType:body.contentType,size:Number(body.size)});}catch(error){return send(res,400,'FILE_INVALID',error.message);}
    const listingId=text(body.listingId);
    if(!/^[0-9a-f-]{36}$/i.test(listingId)) return send(res,400,'LISTING_ID_INVALID','Choose a listing.');
    const {data:listing,error}=await supabase.from('marketplace_listings').select('id').eq('id',listingId).eq('seller_id',actor.userId).maybeSingle(); if(error) throw error;
    if(!listing) return send(res,404,'LISTING_NOT_FOUND','Listing not found.');
    const asset={id:randomUUID(),seller_id:actor.userId,listing_id:listingId,object_key:`marketplace/${actor.userId}/${randomUUID()}/${filename}`,original_name:filename,content_type:body.contentType,expected_size:Number(body.size)};
    const uploadUrl=await createUploadUrl(asset);
    const result=await supabase.rpc('marketplace_reserve_asset_v1',{p_asset_id:asset.id,p_actor_id:actor.userId,p_listing_id:listingId,p_object_key:asset.object_key,p_name:filename,p_type:asset.content_type,p_size:asset.expected_size});
    if(result.error) {
      const uploadError = text(result.error.message);
      if (uploadError.includes('SELLER_STORAGE_QUOTA')) return send(res,409,'UPLOAD_QUOTA','Your seller storage is full. You have 3GB included; upgrade storage from Seller setup to continue uploading.');
      return send(res,409,'UPLOAD_QUOTA','Upload limit reached or listing access changed. You can upload up to 250MB per file and 20 files can be pending review.');
    }
    return res.status(201).json({success:true,assetId:asset.id,uploadUrl});
  }
  if(!/^[0-9a-f-]{36}$/i.test(text(body.assetId))) return send(res,400,'ASSET_INVALID','Choose a valid upload.');
  const {data:asset,error}=await supabase.from('marketplace_assets').select('*').eq('id',body.assetId).eq('seller_id',actor.userId).maybeSingle(); if(error) throw error;
  if (action === 'check-upload-review') {
    if (!asset) return send(res,404,'ASSET_NOT_FOUND','That uploaded file was not found.');
    if (asset.status === 'quarantined' && automaticallyApproveUploads()) {
      const { error: approvalError } = await supabase.from('marketplace_assets').update({ status:'clean', scan_reference:'automatic_acceptance:validated_upload', scanned_at:new Date().toISOString() }).eq('id', asset.id).eq('status', 'quarantined');
      if (approvalError) throw approvalError;
      return res.status(200).json({ success:true, status:'clean', automatic:true, message:'Uploaded and ready. You can publish this product now.' });
    }
    if (asset.status !== 'quarantined') return res.status(200).json({ success:true, status:asset.status, automatic:false, message:asset.status === 'clean' ? 'This file has passed security review.' : 'This file did not pass security review.' });
    if (!text(asset.scan_reference).startsWith('virustotal_private:')) return res.status(200).json({ success:true, status:'quarantined', automatic:false, message:'This file is in the Marketplace review queue.' });
    let scan;
    try { scan = await checkMarketplaceAssetScan(asset.scan_reference); }
    catch (scanError) { console.error('[marketplace] upload review check deferred', scanError?.message || scanError); return res.status(200).json({ success:true, status:'quarantined', automatic:true, message:'Security scan is still running. We will keep checking automatically.' }); }
    if (scan.state === 'pending') return res.status(200).json({ success:true, status:'quarantined', automatic:true, message:'Security scan is still running. We will keep checking automatically.' });
    if (scan.state === 'manual') {
      await supabase.from('marketplace_assets').update({ scan_reference:`manual_review:${scan.reason || 'scanner_check'}` }).eq('id',asset.id).eq('status','quarantined');
      return res.status(200).json({ success:true, status:'quarantined', automatic:false, message:'This file needs an admin security review.' });
    }
    const { error: updateError } = await supabase.from('marketplace_assets').update({ status:scan.state, scan_reference:`virustotal_private:${scan.analysisId}`, scanned_at:new Date().toISOString() }).eq('id',asset.id).eq('status','quarantined');
    if (updateError) throw updateError;
    if (scan.state === 'clean') return res.status(200).json({ success:true, status:'clean', automatic:true, message:'Uploaded and approved by the Marketplace security scan. You can publish this product now.' });
    return res.status(200).json({ success:true, status:'rejected', automatic:true, message:'This file did not pass the security scan and cannot be sold.' });
  }
  if(!asset||!['uploading','quarantined'].includes(asset.status)) return send(res,409,'UPLOAD_UNAVAILABLE','This upload is not awaiting confirmation.');
  let actualSize; try{actualSize=await verifyUploadedFile(asset);}catch{ return send(res,409,'UPLOAD_MISMATCH','Upload is missing or does not match the expected file.'); }
  const result=await supabase.rpc('marketplace_complete_asset_v1',{p_actor_id:actor.userId,p_asset_id:asset.id,p_size:actualSize}); if(result.error) throw result.error;
  const deliveryTitle = text(body.deliveryTitle || body.deliveryLabel) || asset.original_name;
  const deliveryDescription = text(body.deliveryDescription);
  if (deliveryTitle.length > 120 || deliveryDescription.length > 2000) return send(res, 400, 'DELIVERY_METADATA_INVALID', 'Use a lesson title under 120 characters and description under 2,000 characters.');
  const { error: deliveryInsertError } = await supabase.from('marketplace_listing_deliveries').upsert({ listing_id: asset.listing_id, seller_id: actor.userId, kind: 'file', asset_id: asset.id, label: deliveryTitle, description: deliveryDescription, sort_order: Number.isFinite(Number(body.sortOrder)) ? Math.max(0, Number(body.sortOrder)) : 0 }, { onConflict: 'id' });
  if (deliveryInsertError && deliveryInsertError.code !== '42P01') throw deliveryInsertError;
  if (automaticallyApproveUploads()) {
    const { error: approvalError } = await supabase.from('marketplace_assets').update({ status:'clean', scan_reference:'automatic_acceptance:validated_upload', scanned_at:new Date().toISOString() }).eq('id', asset.id).eq('status', 'quarantined');
    if (approvalError) throw approvalError;
    try {
      const { data: listingInfo } = await supabase.from('marketplace_listings').select('title').eq('id', asset.listing_id).maybeSingle();
      await queueProductUpdateNotifications(supabase, asset.listing_id, listingInfo?.title || 'Your purchased product');
      await flushProductUpdateEmails(supabase);
    } catch (notificationError) { console.error('[marketplace] automatic approval update notifications pending', notificationError?.message || notificationError); }
    return res.status(200).json({ success:true, status:'clean', automatic:true, message:'Uploaded and approved automatically. You can publish this product now.' });
  }
  let scan = { state: 'manual', reason: 'scanner_unavailable' };
  try { scan = await scanMarketplaceAsset({ ...asset, actual_size: actualSize }); } catch (scanError) { const code=text(scanError?.message); console.error('[marketplace] private file scan pending manual review', code || scanError); scan={ state:'manual', reason:code==='VIRUSTOTAL_401'||code==='VIRUSTOTAL_403'?'scanner_access_denied':'scanner_unavailable' }; }
  if (scan.state === 'clean' || scan.state === 'rejected') {
    const scanReference = scan.provider === 'media_signature' ? `media_signature:${scan.analysisId}` : scan.provider === 'cloudmersive' ? `cloudmersive:${scan.analysisId}` : `virustotal_private:${scan.analysisId}`;
    const { error: scanUpdateError } = await supabase.from('marketplace_assets').update({ status: scan.state, scan_reference: scanReference, scanned_at: new Date().toISOString() }).eq('id', asset.id).eq('status', 'quarantined');
    if (scanUpdateError) throw scanUpdateError;
    if (scan.state === 'rejected') return send(res, 422, 'FILE_REJECTED', 'This file did not pass the security scan and cannot be sold.');
    try {
      const { data: listingInfo } = await supabase.from('marketplace_listings').select('title').eq('id', asset.listing_id).maybeSingle();
      await queueProductUpdateNotifications(supabase, asset.listing_id, listingInfo?.title || 'Your purchased product');
      await flushProductUpdateEmails(supabase);
    } catch (notificationError) { console.error('[marketplace] file update notifications pending', notificationError?.message || notificationError); }
    return res.status(200).json({success:true,status:'clean',automatic:true,message:'Uploaded and approved by the Marketplace security scan. You can publish this product now.'});
  }
  if (scan.state === 'pending') {
    await supabase.from('marketplace_assets').update({ scan_reference: `virustotal_private:${scan.analysisId}` }).eq('id', asset.id).eq('status', 'quarantined');
    return res.status(200).json({success:true,status:'quarantined',automatic:true,message:'Uploaded securely. The automatic security scan is still running; Plugsy will keep checking it automatically.'});
  }
  const manualMessage = scan.reason === 'file_too_large' ? 'Uploaded securely. This file is too large for automatic scanning and is awaiting Marketplace security review.' : scan.reason === 'scanner_access_denied' ? 'Uploaded securely, but the automatic scanner could not access your VirusTotal private-scanning plan. This file is awaiting Marketplace security review.' : scan.reason === 'scan_result_incomplete' ? 'Uploaded securely. The scanner returned an incomplete result, so this file is awaiting Marketplace security review.' : 'Uploaded securely. It is awaiting a Marketplace security review before buyers can download it.';
  return res.status(200).json({success:true,status:'quarantined',automatic:false,message:manualMessage});
}

async function addDeliveryLink(req, res) {
  const actor = await requireActor(req, res); if (!actor) return;
  const body = readBody(req); const listingId = text(body.listingId); const url = text(body.url); const label = text(body.label) || 'Open link';
  if (!/^[0-9a-f-]{36}$/i.test(listingId) || !isUrl(url) || label.length > 120) return send(res, 400, 'DELIVERY_LINK_INVALID', 'Add a valid secure link and a short button name.');
  const supabase = getClient();
  const { data: listing, error: listingError } = await supabase.from('marketplace_listings').select('id,title').eq('id', listingId).eq('seller_id', actor.userId).maybeSingle();
  if (listingError) throw listingError;
  if (!listing) return send(res, 404, 'LISTING_NOT_FOUND', 'That listing was not found.');
  const description = text(body.description);
  if (description.length > 2000) return send(res, 400, 'DELIVERY_LINK_INVALID', 'Keep the lesson description under 2,000 characters.');
  const { data, error } = await supabase.from('marketplace_listing_deliveries').insert({ listing_id: listingId, seller_id: actor.userId, kind: 'link', delivery_url: url, label, description, sort_order: Number.isFinite(Number(body.sortOrder)) ? Math.max(0, Number(body.sortOrder)) : 0 }).select('id,kind,delivery_url,label,description,sort_order').single();
  if (error) throw error;
  try { await queueProductUpdateNotifications(supabase, listingId, listing.title); await flushProductUpdateEmails(supabase); } catch (notificationError) { console.error('[marketplace] delivery link update notifications pending', notificationError?.message || notificationError); }
  return res.status(201).json({ success: true, delivery: data });
}

async function updateDeliveries(req, res) {
  const actor = await requireActor(req, res); if (!actor) return;
  const body = readBody(req);
  const listingId = text(body.listingId);
  const items = Array.isArray(body.items) ? body.items : [];
  const removedIds = Array.isArray(body.removedIds) ? body.removedIds.map(text) : [];
  if (!/^[0-9a-f-]{36}$/i.test(listingId) || items.length > 100 || removedIds.length > 100) return send(res, 400, 'DELIVERY_UPDATE_INVALID', 'Choose a valid product and up to 100 course items.');
  const normalized = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] || {};
    const id = text(item.id);
    const kind = text(item.kind);
    const label = text(item.label);
    const description = text(item.description);
    const deliveryUrl = text(item.deliveryUrl);
    if (!/^[0-9a-f-]{36}$/i.test(id) || !['file', 'link'].includes(kind) || label.length < 1 || label.length > 120 || description.length > 2000 || (kind === 'link' && !isUrl(deliveryUrl))) return send(res, 400, 'DELIVERY_UPDATE_INVALID', 'Every course item needs a short title, an optional description under 2,000 characters, and a valid link when applicable.');
    normalized.push({ id, kind, label, description, deliveryUrl, sortOrder: index });
  }
  if (removedIds.some((id) => !/^[0-9a-f-]{36}$/i.test(id))) return send(res, 400, 'DELIVERY_UPDATE_INVALID', 'A course item could not be removed safely.');
  const supabase = getClient();
  const { data: listing, error: listingError } = await supabase.from('marketplace_listings').select('id,title').eq('id', listingId).eq('seller_id', actor.userId).maybeSingle();
  if (listingError) throw listingError;
  if (!listing) return send(res, 404, 'LISTING_NOT_FOUND', 'That listing was not found.');
  for (const item of normalized) {
    const changes = { label: item.label, description: item.description, sort_order: item.sortOrder, updated_at: new Date().toISOString() };
    if (item.kind === 'link') changes.delivery_url = item.deliveryUrl;
    const { data, error } = await supabase.from('marketplace_listing_deliveries').update(changes).eq('id', item.id).eq('listing_id', listingId).eq('seller_id', actor.userId).eq('kind', item.kind).select('id').maybeSingle();
    if (error) throw error;
    if (!data) return send(res, 409, 'DELIVERY_CHANGED', 'A course item changed. Refresh and try again.');
  }
  if (removedIds.length) {
    const { error } = await supabase.from('marketplace_listing_deliveries').delete().in('id', removedIds).eq('listing_id', listingId).eq('seller_id', actor.userId);
    if (error) throw error;
  }
  if (normalized.length || removedIds.length) {
    try { await queueProductUpdateNotifications(supabase, listingId, listing.title); await flushProductUpdateEmails(supabase); } catch (notificationError) { console.error('[marketplace] course update notifications pending', notificationError?.message || notificationError); }
  }
  return res.status(200).json({ success: true });
}

async function adminMutation(req, res, action) {
  const supabase = getClient();
  const actor = await requireVerifiedClerkAdmin(req, res, supabase);
  if (!actor) return;
  const body = readBody(req);
  let result;
  if (action === 'fulfill-seller-milestone') {
    const sellerId = text(body.sellerId);
    const milestoneCode = text(body.milestoneCode);
    const note = text(body.note).slice(0, 1000);
    const def = SELLER_MILESTONE_DEFINITIONS.find((m) => m.code === milestoneCode);
    if (!/^user_[A-Za-z0-9]+$/.test(sellerId) || !def) {
      return send(res, 400, 'MILESTONE_FULFIL_INVALID', 'Choose a valid seller and milestone.');
    }
    const nowIso = new Date().toISOString();
    const { data: upserted, error: upsertError } = await supabase
      .from('marketplace_seller_milestones')
      .upsert({
        seller_id: sellerId,
        milestone_code: def.code,
        target_amount: def.target,
        reward_summary: def.reward,
        cash_reward_amount: def.cashReward,
        fulfilment_status: 'fulfilled',
        fulfilled_at: nowIso,
        fulfilled_by: actor.userId,
        fulfilment_note: note || 'Marked fulfilled by Marketplace admin.',
      }, { onConflict: 'seller_id,milestone_code' })
      .select('seller_id,milestone_code,fulfilment_status,fulfilled_at')
      .single();
    if (upsertError) throw upsertError;
    await supabase.from('marketplace_audit_events').insert({
      actor_id: actor.userId,
      action: 'seller_milestone_fulfilled',
      entity_id: sellerId,
      details: { milestone_code: def.code, reward: def.reward, note: note || null },
    });
    return res.status(200).json({ success: true, milestone: upserted });
  }
  if (action === 'set-seller-restriction') {
    const sellerId = text(body.sellerId);
    const operation = text(body.operation);
    const reason = text(body.reason);
    if (!/^user_[A-Za-z0-9]+$/.test(sellerId) || !['restrict', 'lift'].includes(operation)) return send(res, 400, 'SELLER_RESTRICTION_INVALID', 'Choose a valid seller and action.');
    const { data: seller, error: sellerError } = await supabase.from('marketplace_seller_profiles').select('user_id,public_selling_enabled').eq('user_id', sellerId).maybeSingle();
    if (sellerError) throw sellerError;
    if (!seller) return send(res, 404, 'SELLER_NOT_FOUND', 'That seller is not available.');
    if (operation === 'restrict') {
      const durationDays = Math.min(365, Math.max(1, Number.parseInt(body.durationDays, 10) || 28));
      if (reason.length < 10 || reason.length > 1500) return send(res, 400, 'SELLER_RESTRICTION_REASON_REQUIRED', 'Explain the restriction in 10 to 1,500 characters.');
      const expiresAt = new Date(Date.now() + durationDays * 86400000).toISOString();
      const { error: restrictionError } = await supabase.from('marketplace_seller_restrictions').insert({ seller_id: sellerId, reason, issued_by: actor.userId, public_selling_was_enabled: seller.public_selling_enabled === true, expires_at: expiresAt });
      if (restrictionError) return send(res, 409, 'SELLER_ALREADY_RESTRICTED', 'This seller already has an active Marketplace restriction.');
      const { error: sellerUpdateError } = await supabase.from('marketplace_seller_profiles').update({ public_selling_enabled: false, updated_at: new Date().toISOString() }).eq('user_id', sellerId);
      if (sellerUpdateError) throw sellerUpdateError;
      await supabase.from('marketplace_audit_events').insert({ actor_id: actor.userId, action: 'seller_marketplace_restricted', entity_id: sellerId, details: { reason, duration_days: durationDays, expires_at: expiresAt } });
      return res.status(200).json({ success: true, restriction: { sellerId, expiresAt } });
    }
    const { data: restriction, error: restrictionLookupError } = await supabase.from('marketplace_seller_restrictions').select('id,public_selling_was_enabled').eq('seller_id', sellerId).eq('status', 'active').order('created_at', { ascending: false }).limit(1).maybeSingle();
    if (restrictionLookupError) throw restrictionLookupError;
    if (!restriction) return send(res, 409, 'SELLER_NOT_RESTRICTED', 'This seller has no active Marketplace restriction.');
    const { error: liftError } = await supabase.from('marketplace_seller_restrictions').update({ status: 'lifted', lifted_at: new Date().toISOString(), lifted_by: actor.userId, lift_note: reason || 'Restriction lifted by Marketplace admin.', updated_at: new Date().toISOString() }).eq('id', restriction.id).eq('status', 'active');
    if (liftError) throw liftError;
    if (restriction.public_selling_was_enabled) {
      const { error: restoreError } = await supabase.from('marketplace_seller_profiles').update({ public_selling_enabled: true, updated_at: new Date().toISOString() }).eq('user_id', sellerId);
      if (restoreError) throw restoreError;
    }
    await supabase.from('marketplace_audit_events').insert({ actor_id: actor.userId, action: 'seller_marketplace_restriction_lifted', entity_id: sellerId, details: { note: reason || null } });
    return res.status(200).json({ success: true });
  }
  if (action === 'review-asset') {
    const assetId = text(body.assetId);
    const outcome = text(body.outcome);
    if (!/^[0-9a-f-]{36}$/i.test(assetId) || !['clean', 'rejected'].includes(outcome)) return send(res, 400, 'ASSET_REVIEW_INVALID', 'Choose a valid uploaded file and decision.');
    const { data, error } = await supabase.from('marketplace_assets').update({ status: outcome, scan_reference: `manual_review:${actor.userId}`, scanned_at: new Date().toISOString() }).eq('id', assetId).eq('status', 'quarantined').select('id,status').maybeSingle();
    if (error) throw error;
    if (!data) return send(res, 409, 'ASSET_REVIEW_UNAVAILABLE', 'This file is no longer awaiting review.');
    await supabase.from('marketplace_audit_events').insert({ actor_id: actor.userId, action: `asset_${outcome}`, entity_id: assetId, details: { review: 'manual' } });
    return res.status(200).json({ success: true, result: data });
  }
  if (action === 'resolve-dispute') {
    if (!/^[0-9a-f-]{36}$/i.test(text(body.disputeId)) || !['buyer','seller'].includes(body.outcome) || text(body.note).length < 10 || text(body.note).length > 3000) return send(res, 400, 'RESOLUTION_INVALID', 'Choose an outcome and explain the decision.');
    result = await supabase.rpc('marketplace_resolve_dispute_v1', { p_admin_id: actor.userId, p_dispute_id: body.disputeId, p_outcome: body.outcome, p_note: text(body.note) });
  } else {
    if (!/^user_[A-Za-z0-9]+$/.test(text(body.sellerId)) || typeof body.verified !== 'boolean' || (body.verified && text(body.reference).length < 10)) return send(res, 400, 'SELLER_REVIEW_INVALID', 'Provide a seller and genuine review reference.');
    // Identity review is deliberately isolated from paid Premium entitlements.
    result = await supabase.rpc('marketplace_approve_seller_v1', { p_admin_id: actor.userId, p_seller_id: text(body.sellerId), p_verified: body.verified, p_reference: text(body.reference), p_plan_expires_at: null });
  }
  if (result.error) return send(res, 409, 'ADMIN_ACTION_FAILED', 'The action was not completed. Check the review details and order status.');
  return res.status(200).json({ success: true, result: result.data });
}

export default async function handler(req, res) {
  if (rejectDisallowedOrigin(req, res, {
    methods: "GET, POST, PUT, PATCH, OPTIONS",
    headers: "Content-Type, Authorization, Idempotency-Key",
  })) return;
  if (req.method === "OPTIONS") return res.status(200).end();
  const url = new URL(req.originalUrl || req.url, `http://${req.headers?.host || "localhost"}`);
  const action = text(req.query?.action || url.searchParams.get("action") || "browse");
  try {
    // Temporary restrictions self-expire without requiring an admin to remember
    // to reactivate a seller. This is intentionally best-effort while the
    // additive governance migration is being deployed.
    try { await liftExpiredSellerRestrictions(getClient()); } catch (error) { console.error('[marketplace] restriction cleanup skipped', error?.message || error); }
    if (req.method === "GET" && action === "browse") return await browse(req, res);
    if (req.method === "GET" && action === "product") return await productListing(req,res);
    if (req.method === "GET" && action === "creator") return await creatorProfile(req, res);
    if (req.method === "GET" && action === "following") return await followingFeed(req, res);
    if ((req.method === "GET" || req.method === "POST") && action === "comments") return await listingComments(req, res);
    if (req.method === "GET" && action === "reviews") return await productReviews(req, res);
    if (req.method === "POST" && action === "submit-review") return await submitProductReview(req, res);
    if (req.method === "POST" && action === "submit-guest-review") return await submitProductReview(req, res, true);
    if (req.method === "GET" && action === "admin-workspace") return await adminWorkspace(req, res);
    if (req.method === "GET" && action === "admin-dispute-details") return await adminDisputeDetails(req, res);
    if (req.method === "GET" && action === "resale-workspace") return await resaleWorkspace(req,res);
    if (req.method === "POST" && ['validate-referral','referral-link'].includes(action)) return await marketplaceReferral(req,res,action);
    if (req.method === "POST" && ['request-resale','decide-resale'].includes(action)) return await resaleMutation(req,res,action);
    if (req.method === "POST" && ['prepare-upload','complete-upload','check-upload-review'].includes(action)) return await fileMutation(req,res,action);
    if (req.method === "POST" && action === 'add-delivery-link') return await addDeliveryLink(req, res);
    if (req.method === "PATCH" && action === 'update-deliveries') return await updateDeliveries(req, res);
    if (req.method === "POST" && ['resolve-dispute','review-seller','review-asset','set-seller-restriction','fulfill-seller-milestone'].includes(action)) return await adminMutation(req, res, action);
    if (req.method === "GET" && action === "private-listing") return await privateListing(req, res);
    if (req.method === "GET" && action === "onboarding") return await marketplaceOnboarding(req, res);
    if (req.method === "POST" && action === "accept-onboarding") return await acceptMarketplaceOnboarding(req, res);
    if (req.method === "GET" && action === "workspace") return await sellerWorkspace(req, res);
    if (req.method === "GET" && action === "ad-integrations") return await sellerAdIntegrations(req, res, "GET");
    if (req.method === "PUT" && action === "ad-integrations") return await sellerAdIntegrations(req, res, "PUT");
    if (req.method === "GET" && action === "followed-sellers") return await followedSellers(req, res);
    if (req.method === "GET" && action === "library") return await library(req, res);
    if (req.method === "GET" && action === "delivery") return await delivery(req, res);
    if (req.method === "GET" && action === "guest-delivery") return await guestDelivery(req, res);
    if (req.method === "POST" && action === "guest-checkout") return await guestCheckout(req, res);
    if ((req.method === "GET" || req.method === "POST") && action === "verify-guest-checkout") return await verifyGuestCheckout(req, res);
    if (req.method === "POST" && action === "create-listing") return await createListing(req, res);
    if (req.method === "POST" && action === "update-fee-policy") return await updateSellerFeePolicy(req, res);
    if (req.method === "POST" && action === "seller-contact-preferences") return await updateSellerContactPreferences(req, res);
    if (req.method === "POST" && action === "set-related-products") return await setRelatedProducts(req, res);
    if (req.method === "PATCH" && action === "update-listing") return await updateListing(req, res);
    if (req.method === "POST" && action === "publish") return await publishListing(req, res);
    if (req.method === "POST" && action === "purchase") return await purchase(req, res);
    if (req.method === "POST" && action === "follow-seller") return await setSellerFollow(req, res);
    if (req.method === 'POST' && action === 'activate-premium') return await activatePremium(req,res);
    if (req.method === 'POST' && action === 'start-premium-trial') return await startPremiumTrial(req,res);
    if (req.method === 'POST' && action === 'set-premium-auto-renew') return await setPremiumAutoRenew(req,res);
    if (req.method === 'POST' && action === 'activate-storage') return await activateStorage(req,res);
    if (req.method === 'POST' && action === 'begin-identity-verification') return await beginSellerVerification(req, res);
    if (req.method === 'POST' && action === 'complete-identity-verification') return await completeSellerVerification(req, res);
    if (req.method === 'POST' && action === 'check-identity-verification') return await checkSellerVerification(req, res);
    if (req.method === 'POST' && action === 'cancel-identity-verification') return await cancelSellerVerification(req, res);
    if (req.method === "POST" && action === "open-dispute") return await openDispute(req, res);
    if (["GET", "POST"].includes(req.method) && action === "release-due") return await releaseDue(req, res);
    if (["GET", "POST"].includes(req.method) && action === "process-premium-renewals") return await processPremiumRenewals(req, res);
    if (["GET", "POST"].includes(req.method) && action === "process-emails") return await processEmails(req,res);
    return send(res, 404, "MARKETPLACE_ACTION_NOT_FOUND", "That marketplace action does not exist.");
  } catch (error) {
    console.error("[marketplace] request failed", { action, message: error?.message || error });
    return send(res, 503, "MARKETPLACE_UNAVAILABLE", "Marketplace is temporarily unavailable. Please try again.");
  }
}
