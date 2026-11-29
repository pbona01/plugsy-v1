import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useAuth } from "@clerk/clerk-react";
import { Link } from "react-router-dom";
import {
  ArrowLeft,
  Banknote,
  Boxes,
  RefreshCw,
  Loader2,
  Scale,
  ShieldCheck,
  ShoppingBag,
  Users,
  ExternalLink,
  FileText,
  MessageCircle,
  PackageOpen,
  X,
  AlertTriangle,
} from "lucide-react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import toast from "react-hot-toast";
type Dispute = {
  id: string;
  order_id: string;
  buyer_id: string;
  seller_id: string;
  reason_code: string;
  description: string;
  status: string;
  resolution_note?: string;
  created_at: string;
};
type Seller = {
  user_id: string;
  name?: string;
  username?: string;
  verification_status: string;
  verification_reference?: string;
  public_plan_expires_at?: string;
  total_sales_count: number;
  totals?: { grossVolume: number; sellerRevenue: number; paidOrders: number };
  reports?: { total: number; open: number };
  restriction?: { reason: string; expires_at: string } | null;
  milestones?: Array<{
    code: string;
    target: number;
    metric: string;
    label: string;
    reward: string;
    reached: boolean;
    reachedAt: string | null;
    fulfilmentStatus: string;
    fulfilledAt: string | null;
    fulfilmentNote?: string | null;
  }>;
};
type Order = {
  id: string;
  amount: number;
  platform_fee: number;
  payment_status: string;
  funds_status: string;
  created_at: string;
  listing?: { title?: string } | { title?: string }[];
};
const money = (n: number) =>
  `₦${Number(n || 0).toLocaleString("en-NG", { maximumFractionDigits: 0 })}`;
const product = (o: Order) =>
  Array.isArray(o.listing) ? o.listing[0] : o.listing;
export default function AdminMarketplace() {
  const { getToken } = useAuth();
  const [data, setData] = useState<any>({
    disputes: [],
    sellers: [],
    events: [],
    orders: [],
    listings: [],
    assets: [],
    summary: {},
  });
  const [days, setDays] = useState(30);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [decision, setDecision] = useState<{
    dispute: Dispute;
    outcome: "buyer" | "seller";
  } | null>(null);
  const [note, setNote] = useState("");
  const [seller, setSeller] = useState<Seller | null>(null);
  const [reference, setReference] = useState("");
  const [expiry, setExpiry] = useState("");
  const [verified, setVerified] = useState(false);
  const [reviewing, setReviewing] = useState<Dispute | null>(null);
  const [caseFile, setCaseFile] = useState<any>(null);
  const [caseLoading, setCaseLoading] = useState(false);
  const [caseError, setCaseError] = useState("");
  const [restrictionSeller, setRestrictionSeller] = useState<Seller | null>(
    null,
  );
  const [restrictionReason, setRestrictionReason] = useState("");
  const [restrictionDays, setRestrictionDays] = useState(28);
  const [sellerDetails, setSellerDetails] = useState<Seller | null>(null);
  const request = useCallback(
    async (action: string, body?: unknown, query = "") => {
      const token = await getToken();
      const response = await fetch(
        `/api/marketplace?action=${action}${action === "admin-workspace" ? `&days=${days}` : ""}${query}`,
        {
          method: body ? "POST" : "GET",
          cache: "no-store",
          headers: {
            Authorization: `Bearer ${token || ""}`,
            "Content-Type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
        },
      );
      const payload = await response.json();
      if (!response.ok || !payload.success)
        throw new Error(payload.error || "Marketplace data unavailable.");
      return payload;
    },
    [getToken, days],
  );
  const refresh = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setData(await request("admin-workspace"));
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [request]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  const openCase = async (dispute: Dispute) => {
    setReviewing(dispute);
    setCaseFile(null);
    setCaseError("");
    setCaseLoading(true);
    try {
      setCaseFile(
        await request(
          "admin-dispute-details",
          undefined,
          `&disputeId=${encodeURIComponent(dispute.id)}`,
        ),
      );
    } catch (e: any) {
      setCaseError(e.message);
    } finally {
      setCaseLoading(false);
    }
  };
  const chart = useMemo(() => {
    const time = new Map<string, any>(),
      top = new Map<string, any>();
    for (const o of (data.orders || []) as Order[]) {
      if (o.payment_status !== "paid") continue;
      const key = new Date(o.created_at).toLocaleDateString("en-NG", {
          month: "short",
          day: "numeric",
        }),
        point = time.get(key) || { date: key, volume: 0, orders: 0 };
      point.volume += Number(o.amount);
      point.orders++;
      time.set(key, point);
      const name = product(o)?.title || "Unavailable listing",
        row = top.get(name) || { name, sales: 0, volume: 0 };
      row.sales++;
      row.volume += Number(o.amount);
      top.set(name, row);
    }
    return {
      time: [...time.values()],
      top: [...top.values()].sort((a, b) => b.volume - a.volume).slice(0, 8),
    };
  }, [data.orders]);
  const open = (data.disputes || []).filter((x: Dispute) =>
    ["open", "seller_response"].includes(x.status),
  );
  const cards = [
    [Banknote, "Gross sales", money(data.summary?.grossVolume)],
    [ShoppingBag, "Paid orders", data.summary?.orders || 0],
    [Users, "Unique buyers", data.summary?.uniqueBuyers || 0],
    [
      ShieldCheck,
      "Verified sellers",
      (data.sellers || []).filter(
        (x: Seller) => x.verification_status === "verified",
      ).length,
    ],
    [Scale, "Open disputes", open.length],
    [
      Boxes,
      "Published products",
      (data.listings || []).filter((x: any) => x.status === "published").length,
    ],
  ] as const;
  const resolve = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!decision) return;
    setBusy(true);
    try {
      await request("resolve-dispute", {
        disputeId: decision.dispute.id,
        outcome: decision.outcome,
        note,
      });
      toast.success("Decision recorded.");
      setDecision(null);
      setReviewing(null);
      setCaseFile(null);
      setNote("");
      await refresh();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  const review = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!seller) return;
    setBusy(true);
    try {
      await request("review-seller", {
        sellerId: seller.user_id,
        verified,
        reference,
        planExpiresAt: expiry ? new Date(expiry).toISOString() : null,
      });
      toast.success("Seller review recorded.");
      setSeller(null);
      await refresh();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  const setRestriction = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restrictionSeller) return;
    setBusy(true);
    try {
      await request("set-seller-restriction", {
        sellerId: restrictionSeller.user_id,
        operation: restrictionSeller.restriction ? "lift" : "restrict",
        reason: restrictionReason,
        durationDays: restrictionDays,
      });
      toast.success(
        restrictionSeller.restriction
          ? "Seller restriction lifted."
          : "Public Marketplace selling paused.",
      );
      setRestrictionSeller(null);
      setRestrictionReason("");
      await refresh();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  const reviewAsset = async (
    assetId: string,
    outcome: "clean" | "rejected",
  ) => {
    if (
      !window.confirm(
        outcome === "clean"
          ? "Only approve a file you have inspected. Continue?"
          : "Reject this uploaded file?",
      )
    )
      return;
    setBusy(true);
    try {
      await request("review-asset", { assetId, outcome });
      toast.success(
        outcome === "clean"
          ? "File approved. The seller can publish now."
          : "File rejected.",
      );
      await refresh();
    } catch (e: any) {
      toast.error(e.message);
    } finally {
      setBusy(false);
    }
  };
  const input =
    "w-full rounded-xl border border-brand-border bg-brand-bg p-3 text-sm outline-none focus:border-brand-accent";
  return (
    <main className="min-h-screen bg-brand-bg p-4 text-brand-text sm:p-8">
      <div className="mx-auto max-w-[1500px]">
        <header className="flex flex-wrap items-end justify-between gap-5">
          <div>
            <Link
              to="/admin"
              className="inline-flex items-center gap-2 text-sm text-brand-text-secondary"
            >
              <ArrowLeft size={16} />
              Admin dashboard
            </Link>
            <p className="mt-7 text-[10px] font-black uppercase tracking-[.22em] text-brand-accent">
              Marketplace control centre
            </p>
            <h1 className="mt-2 break-words text-2xl sm:text-4xl font-black">Marketplace overview</h1>
            <p className="mt-2 text-sm text-brand-text-secondary">
              Actual marketplace records only · updated{" "}
              {data.generatedAt
                ? new Date(data.generatedAt).toLocaleTimeString()
                : "—"}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1 rounded-xl border border-brand-border bg-brand-surface p-1">
            {[
              [1, "Today"],
              [7, "7 days"],
              [30, "30 days"],
              [365, "1 year"],
            ].map(([v, l]) => (
              <button
                key={v}
                onClick={() => setDays(Number(v))}
                className={`rounded-lg px-3 py-2 text-xs font-black ${days === v ? "bg-brand-accent text-white" : "text-brand-text-secondary"}`}
              >
                {l}
              </button>
            ))}
            <button
              onClick={() => void refresh()}
              className="p-2"
              aria-label="Refresh"
            >
              <RefreshCw size={16} />
            </button>
          </div>
        </header>
        {error && (
          <p
            role="alert"
            className="mt-6 rounded-xl border border-red-500/30 p-4 text-red-500"
          >
            {error}
          </p>
        )}
        <div className="mt-8 grid gap-4 sm:grid-cols-2 xl:grid-cols-6">
          {cards.map(([Icon, label, value]) => (
            <article
              key={label}
              className="rounded-2xl border border-brand-border bg-gradient-to-br from-brand-surface to-brand-accent/[.05] p-5"
            >
              <Icon size={18} className="text-brand-accent" />
              <p className="mt-5 text-[10px] font-black uppercase tracking-wider text-brand-text-secondary">
                {label}
              </p>
              <p className="mt-2 text-2xl font-black">{value}</p>
            </article>
          ))}
        </div>
        {loading ? (
          <Loader2 className="mx-auto mt-20 animate-spin" />
        ) : (
          <>
            <div className="mt-6 grid gap-5 xl:grid-cols-[1.6fr_1fr]">
              <Panel title="Sales volume" sub={`${days}-day paid order value`}>
                {chart.time.length ? (
                  <ResponsiveContainer width="100%" height={280}>
                    <AreaChart data={chart.time}>
                      <defs>
                        <linearGradient id="sales" x1="0" y1="0" x2="0" y2="1">
                          <stop
                            offset="0"
                            stopColor="#1677ff"
                            stopOpacity={0.5}
                          />
                          <stop
                            offset="1"
                            stopColor="#1677ff"
                            stopOpacity={0}
                          />
                        </linearGradient>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" opacity={0.15} />
                      <XAxis dataKey="date" tick={{ fontSize: 10 }} />
                      <YAxis tick={{ fontSize: 10 }} />
                      <Tooltip formatter={(v: any) => money(Number(v))} />
                      <Area
                        type="monotone"
                        dataKey="volume"
                        stroke="#1677ff"
                        fill="url(#sales)"
                        strokeWidth={3}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                ) : (
                  <Empty />
                )}
              </Panel>
              <Panel title="Top products" sub="Ranked by paid sales value">
                {chart.top.length ? (
                  <ResponsiveContainer width="100%" height={280}>
                    <BarChart data={chart.top} layout="vertical">
                      <CartesianGrid strokeDasharray="3 3" opacity={0.15} />
                      <XAxis type="number" tick={{ fontSize: 10 }} />
                      <YAxis
                        dataKey="name"
                        type="category"
                        width={90}
                        tick={{ fontSize: 10 }}
                      />
                      <Tooltip formatter={(v: any) => money(Number(v))} />
                      <Bar
                        dataKey="volume"
                        fill="#1677ff"
                        radius={[0, 8, 8, 0]}
                      />
                    </BarChart>
                  </ResponsiveContainer>
                ) : (
                  <Empty />
                )}
              </Panel>
            </div>
            <div className="mt-5 grid gap-5 xl:grid-cols-2">
              <Panel
                title="Seller reports"
                sub="Open a case and review both sides before deciding"
              >
                <div className="max-h-[470px] space-y-3 overflow-y-auto">
                  {(data.disputes || []).length ? (
                    (data.disputes as Dispute[]).map((x) => (
                      <article
                        key={x.id}
                        className="rounded-xl border border-brand-border p-4"
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div>
                            <b className="capitalize">
                              {x.reason_code.replaceAll("_", " ")}
                            </b>
                            <p className="mt-2 text-xs text-brand-text-secondary">
                              {new Date(x.created_at).toLocaleString()}
                            </p>
                          </div>
                          <button
                            onClick={() => void openCase(x)}
                            className="rounded-lg bg-brand-accent/10 px-3 py-2 text-xs font-black capitalize text-brand-accent"
                          >
                            {["open", "seller_response"].includes(x.status)
                              ? "Review case"
                              : x.status.replaceAll("_", " ")}
                          </button>
                        </div>
                        <p className="mt-3 line-clamp-2 text-sm">
                          {x.description}
                        </p>
                      </article>
                    ))
                  ) : (
                    <Empty />
                  )}
                </div>
              </Panel>
              <Panel
                title="Seller management"
                sub="Sales, reports and public-selling controls"
              >
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search seller name or ID"
                  className={input}
                />
                <div className="mt-4 max-h-[410px] space-y-3 overflow-y-auto">
                  {(data.sellers as Seller[])
                    .filter((x) =>
                      `${x.name || ""} ${x.username || ""} ${x.user_id}`
                        .toLowerCase()
                        .includes(search.toLowerCase()),
                    )
                    .map((x) => (
                      <div
                        key={x.user_id}
                        className="rounded-xl border border-brand-border p-4"
                      >
                        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-bold">
                              {x.name || x.user_id}
                            </p>
                            <p className="truncate text-[10px] text-brand-text-secondary">
                              {x.username ? `@${x.username} · ` : ""}
                              {x.user_id}
                            </p>
                            <p className="mt-2 text-xs text-brand-text-secondary">
                              {money(x.totals?.grossVolume || 0)} volume ·{" "}
                              {x.totals?.paidOrders || 0} paid sales ·{" "}
                              {x.reports?.total || 0} reports
                              {x.reports?.open
                                ? ` (${x.reports.open} open)`
                                : ""}
                            </p>
                            {x.restriction && (
                              <p className="mt-2 text-[10px] font-black uppercase tracking-wider text-amber-500">
                                Public selling paused until{" "}
                                {new Date(
                                  x.restriction.expires_at,
                                ).toLocaleDateString()}
                              </p>
                            )}
                            {(x.milestones || []).some((m) => m.reached && m.fulfilmentStatus !== "fulfilled") && (
                              <p className="mt-1.5 text-[10px] font-black uppercase tracking-wider text-brand-accent">
                                {(x.milestones || []).filter((m) => m.reached && m.fulfilmentStatus !== "fulfilled").length} milestone reward pending fulfilment
                              </p>
                            )}
                          </div>
                          <div className="flex flex-wrap shrink-0 gap-2">
                            <button
                              onClick={() => setSellerDetails(x)}
                              className="rounded-lg border border-brand-border px-3 py-2 text-xs"
                            >
                              Details
                            </button>
                            <button
                              onClick={() => {
                                setSeller(x);
                                setReference(x.verification_reference || "");
                                setVerified(
                                  x.verification_status === "verified",
                                );
                                setExpiry("");
                              }}
                              className="rounded-lg border border-brand-border px-3 py-2 text-xs"
                            >
                              Review
                            </button>
                            <button
                              onClick={() => {
                                setRestrictionSeller(x);
                                setRestrictionReason("");
                                setRestrictionDays(28);
                              }}
                              className={`rounded-lg px-3 py-2 text-xs font-black ${x.restriction ? "border border-emerald-500/30 text-emerald-500" : "bg-amber-500/10 text-amber-500"}`}
                            >
                              {x.restriction ? "Restore" : "Manage"}
                            </button>
                          </div>
                        </div>
                      </div>
                    ))}
                </div>
              </Panel>
            </div>
          </>
        )}
        {reviewing && (
          <CaseReview
            dispute={reviewing}
            data={caseFile}
            loading={caseLoading}
            error={caseError}
            close={() => {
              setReviewing(null);
              setCaseFile(null);
            }}
            retry={() => void openCase(reviewing)}
            decide={(outcome: "buyer" | "seller") => {
              setDecision({ dispute: reviewing, outcome });
              setNote("");
            }}
          />
        )}
        {(decision || seller) && (
          <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-black/70 p-4">
            <form
              onSubmit={decision ? resolve : review}
              className="w-full max-w-lg rounded-2xl border border-brand-border bg-brand-bg p-6"
            >
              <h2 className="text-xl font-black">
                {decision ? "Resolve buyer report" : "Review seller identity"}
              </h2>
              {decision ? (
                <textarea
                  required
                  minLength={10}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Explain the decision"
                  className={`${input} mt-5 min-h-32`}
                />
              ) : (
                <>
                  <p className="mt-4 text-sm leading-6 text-brand-text-secondary">
                    This review changes identity status only. It cannot grant,
                    shorten, or remove Marketplace Premium.
                    {seller?.public_plan_expires_at
                      ? ` Current Premium expiry: ${new Date(seller.public_plan_expires_at).toLocaleDateString()}.`
                      : ""}
                  </p>
                  <label className="mt-5 flex gap-3 text-sm">
                    <input
                      type="checkbox"
                      checked={verified}
                      onChange={(e) => setVerified(e.target.checked)}
                    />
                    Identity review completed
                  </label>
                  <input
                    required={verified}
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    placeholder="Prembly/review reference"
                    className={`${input} mt-4`}
                  />
                </>
              )}
              <div className="mt-6 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setDecision(null);
                    setSeller(null);
                  }}
                  className="rounded-xl border border-brand-border px-4 py-3"
                >
                  Cancel
                </button>
                <button disabled={busy} className="btn-primary px-4 py-3">
                  {busy ? "Saving…" : "Confirm"}
                </button>
              </div>
            </form>
          </div>
        )}
        {sellerDetails && (
          <div className="fixed inset-0 z-[10000] overflow-y-auto bg-black/70 p-4">
            <section className="mx-auto my-6 w-full max-w-2xl rounded-2xl border border-brand-border bg-brand-bg p-6 shadow-2xl">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className="text-[10px] font-black uppercase tracking-[.18em] text-brand-accent">
                    Seller record
                  </p>
                  <h2 className="mt-1 text-xl font-black">
                    {sellerDetails.name || sellerDetails.user_id}
                  </h2>
                  <p className="mt-1 text-xs text-brand-text-secondary">
                    {sellerDetails.username
                      ? `@${sellerDetails.username} · `
                      : ""}
                    {sellerDetails.user_id}
                  </p>
                </div>
                <button
                  onClick={() => setSellerDetails(null)}
                  className="grid h-10 w-10 place-items-center rounded-xl border border-brand-border"
                  aria-label="Close seller record"
                >
                  <X size={18} />
                </button>
              </div>
              <div className="mt-5 grid gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-brand-border p-3">
                  <p className="text-[10px] font-black uppercase tracking-wider text-brand-text-secondary">
                    Gross volume
                  </p>
                  <p className="mt-1 font-black">
                    {money(sellerDetails.totals?.grossVolume || 0)}
                  </p>
                </div>
                <div className="rounded-xl border border-brand-border p-3">
                  <p className="text-[10px] font-black uppercase tracking-wider text-brand-text-secondary">
                    Paid sales
                  </p>
                  <p className="mt-1 font-black">
                    {sellerDetails.totals?.paidOrders || 0}
                  </p>
                </div>
                <div className="rounded-xl border border-brand-border p-3">
                  <p className="text-[10px] font-black uppercase tracking-wider text-brand-text-secondary">
                    Reports
                  </p>
                  <p className="mt-1 font-black">
                    {sellerDetails.reports?.total || 0}
                    {sellerDetails.reports?.open
                      ? ` · ${sellerDetails.reports.open} open`
                      : ""}
                  </p>
                </div>
              </div>
              <div className="mt-6">
                <h3 className="text-sm font-black">Milestones & rewards</h3>
                <div className="mt-3 space-y-2">
                  {(sellerDetails.milestones || []).map((m) => (
                    <div
                      key={m.code}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brand-border p-3"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-bold">{m.label}</p>
                        <p className="text-xs text-brand-accent">{m.reward}</p>
                        <p className="mt-1 text-[11px] text-brand-text-secondary">
                          {m.reached
                            ? m.fulfilmentStatus === "fulfilled"
                              ? `Fulfilled${m.fulfilledAt ? ` · ${new Date(m.fulfilledAt).toLocaleDateString()}` : ""}`
                              : `Reached${m.reachedAt ? ` · ${new Date(m.reachedAt).toLocaleDateString()}` : ""} · Pending admin fulfilment`
                            : "Not yet reached"}
                        </p>
                      </div>
                      {m.reached && m.fulfilmentStatus !== "fulfilled" && (
                        <button
                          disabled={busy}
                          onClick={async () => {
                            setBusy(true);
                            try {
                              await request("fulfill-seller-milestone", {
                                sellerId: sellerDetails.user_id,
                                milestoneCode: m.code,
                              });
                              toast.success("Milestone reward marked fulfilled.");
                              await load();
                              setSellerDetails((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      milestones: (prev.milestones || []).map((item) =>
                                        item.code === m.code
                                          ? {
                                              ...item,
                                              fulfilmentStatus: "fulfilled",
                                              fulfilledAt: new Date().toISOString(),
                                            }
                                          : item,
                                      ),
                                    }
                                  : null,
                              );
                            } catch (e: any) {
                              toast.error(e?.message || "Could not update milestone.");
                            } finally {
                              setBusy(false);
                            }
                          }}
                          className="shrink-0 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-black text-white transition hover:brightness-110 disabled:opacity-50"
                        >
                          Mark fulfilled
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
              <div className="mt-6">
                <h3 className="text-sm font-black">Products</h3>
                <div className="mt-3 max-h-48 space-y-2 overflow-y-auto">
                  {(data.listings || [])
                    .filter(
                      (listing: any) =>
                        listing.seller_id === sellerDetails.user_id,
                    )
                    .map((listing: any) => (
                      <div
                        key={listing.id}
                        className="flex items-center justify-between gap-3 rounded-xl border border-brand-border p-3"
                      >
                        <span className="min-w-0 truncate text-sm font-bold">
                          {listing.title}
                        </span>
                        <span className="shrink-0 text-xs capitalize text-brand-text-secondary">
                          {listing.status} · {money(listing.price)}
                        </span>
                      </div>
                    ))}
                  {!(data.listings || []).some(
                    (listing: any) =>
                      listing.seller_id === sellerDetails.user_id,
                  ) && (
                    <p className="rounded-xl border border-dashed border-brand-border p-4 text-sm text-brand-text-secondary">
                      No products found in this view.
                    </p>
                  )}
                </div>
              </div>
              <div className="mt-6">
                <h3 className="text-sm font-black">Reports</h3>
                <div className="mt-3 max-h-48 space-y-2 overflow-y-auto">
                  {(data.disputes || [])
                    .filter(
                      (report: Dispute) =>
                        report.seller_id === sellerDetails.user_id,
                    )
                    .map((report: Dispute) => (
                      <button
                        key={report.id}
                        onClick={() => {
                          setSellerDetails(null);
                          void openCase(report);
                        }}
                        className="flex w-full items-center justify-between gap-3 rounded-xl border border-brand-border p-3 text-left"
                      >
                        <span className="min-w-0 truncate text-sm font-bold capitalize">
                          {report.reason_code.replaceAll("_", " ")}
                        </span>
                        <span className="shrink-0 text-xs capitalize text-brand-text-secondary">
                          {report.status.replaceAll("_", " ")}
                        </span>
                      </button>
                    ))}
                  {!(data.disputes || []).some(
                    (report: Dispute) =>
                      report.seller_id === sellerDetails.user_id,
                  ) && (
                    <p className="rounded-xl border border-dashed border-brand-border p-4 text-sm text-brand-text-secondary">
                      No reports against this seller.
                    </p>
                  )}
                </div>
              </div>
            </section>
          </div>
        )}
        {restrictionSeller && (
          <div className="fixed inset-0 z-[10001] flex items-center justify-center bg-black/70 p-4">
            <form
              onSubmit={setRestriction}
              className="w-full max-w-lg rounded-2xl border border-brand-border bg-brand-bg p-6 shadow-2xl"
            >
              <div className="flex items-start gap-3">
                <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-amber-500/10 text-amber-500">
                  <AlertTriangle size={20} />
                </span>
                <div>
                  <h2 className="text-xl font-black">
                    {restrictionSeller.restriction
                      ? "Restore public Marketplace selling"
                      : "Pause public Marketplace selling"}
                  </h2>
                  <p className="mt-2 text-sm leading-6 text-brand-text-secondary">
                    {restrictionSeller.restriction
                      ? "Restore access now. It will only restore public selling if it was enabled before the pause."
                      : "This hides public listings and blocks new public Marketplace purchases for the selected period. Private links and previous buyer deliveries are not affected."}
                  </p>
                </div>
              </div>
              {!restrictionSeller.restriction && (
                <>
                  <label className="mt-5 block text-xs font-black uppercase tracking-wider text-brand-text-secondary">
                    Reason
                  </label>
                  <textarea
                    required
                    minLength={10}
                    value={restrictionReason}
                    onChange={(e) => setRestrictionReason(e.target.value)}
                    placeholder="Explain the policy or safety reason"
                    className={`${input} mt-2 min-h-28`}
                  />
                  <label className="mt-5 block text-xs font-black uppercase tracking-wider text-brand-text-secondary">
                    Pause duration
                  </label>
                  <select
                    value={restrictionDays}
                    onChange={(e) => setRestrictionDays(Number(e.target.value))}
                    className={`${input} mt-2`}
                  >
                    {[
                      [7, "7 days"],
                      [14, "14 days"],
                      [28, "4 weeks (recommended)"],
                      [60, "60 days"],
                      [90, "90 days"],
                    ].map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </>
              )}
              {restrictionSeller.restriction && (
                <>
                  <label className="mt-5 block text-xs font-black uppercase tracking-wider text-brand-text-secondary">
                    Audit note (optional)
                  </label>
                  <textarea
                    value={restrictionReason}
                    onChange={(e) => setRestrictionReason(e.target.value)}
                    placeholder="Why this access is being restored"
                    className={`${input} mt-2 min-h-24`}
                  />
                </>
              )}
              <div className="mt-6 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setRestrictionSeller(null);
                    setRestrictionReason("");
                  }}
                  className="rounded-xl border border-brand-border px-4 py-3"
                >
                  Cancel
                </button>
                <button
                  disabled={busy}
                  className={
                    restrictionSeller.restriction
                      ? "rounded-xl bg-emerald-500 px-4 py-3 font-black text-black disabled:opacity-60"
                      : "rounded-xl bg-amber-500 px-4 py-3 font-black text-black disabled:opacity-60"
                  }
                >
                  {busy
                    ? "Saving…"
                    : restrictionSeller.restriction
                      ? "Restore seller"
                      : "Pause public selling"}
                </button>
              </div>
            </form>
          </div>
        )}
      </div>
    </main>
  );
}
function Panel({
  title,
  sub,
  children,
}: {
  title: string;
  sub: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-2xl border border-brand-border bg-brand-surface p-5 sm:p-6">
      <h2 className="text-lg font-black">{title}</h2>
      <p className="mb-5 mt-1 text-xs text-brand-text-secondary">{sub}</p>
      {children}
    </section>
  );
}
function Empty() {
  return (
    <div className="flex h-56 items-center justify-center rounded-xl border border-dashed border-brand-border text-sm text-brand-text-secondary">
      No real data in this period
    </div>
  );
}

function CaseReview({
  dispute,
  data,
  loading,
  error,
  close,
  retry,
  decide,
}: any) {
  const order = data?.order || {};
  const current = data?.currentProduct || {};
  const purchased = data?.purchasedProduct || {};
  const active = ["open", "seller_response"].includes(dispute.status);
  const person = (label: string, user: any) => (
    <article className="rounded-2xl border border-brand-border bg-brand-surface p-4">
      <p className="text-[9px] font-black uppercase tracking-[.16em] text-brand-text-secondary">
        {label}
      </p>
      <div className="mt-3 flex items-center gap-3">
        {user?.avatar ? (
          <img
            src={user.avatar}
            alt=""
            className="h-11 w-11 rounded-full object-cover"
          />
        ) : (
          <span className="grid h-11 w-11 place-items-center rounded-full bg-brand-accent/10 font-black text-brand-accent">
            {user?.name?.[0] || "P"}
          </span>
        )}
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-black">
            {user?.name || "Plugsy user"}
          </p>
          <p className="truncate text-xs text-brand-text-secondary">
            {user?.username ? `@${user.username}` : user?.email || user?.id}
          </p>
        </div>
      </div>
      <a
        href={`/admin/chats?user_id=${encodeURIComponent(user?.id || "")}`}
        target="_blank"
        rel="noreferrer"
        className="mt-4 flex h-10 items-center justify-center gap-2 rounded-xl border border-brand-border text-xs font-black"
      >
        <MessageCircle size={15} />
        Message through Support
      </a>
    </article>
  );
  return (
    <div className="fixed inset-0 z-[9000] overflow-y-auto bg-black/75 p-3 backdrop-blur-sm sm:p-6">
      <section className="mx-auto my-3 w-full max-w-5xl overflow-hidden rounded-[28px] border border-brand-border bg-brand-bg shadow-2xl">
        <header className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-brand-border bg-brand-bg/95 p-5 backdrop-blur-xl sm:p-6">
          <div>
            <p className="text-[10px] font-black uppercase tracking-[.18em] text-brand-accent">
              Marketplace investigation
            </p>
            <h2 className="mt-1 text-2xl font-black capitalize">
              {dispute.reason_code.replaceAll("_", " ")}
            </h2>
            <p className="mt-1 text-xs text-brand-text-secondary">
              Report opened {new Date(dispute.created_at).toLocaleString()}
            </p>
          </div>
          <button
            onClick={close}
            className="grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-brand-border"
          >
            <X size={18} />
          </button>
        </header>
        {loading ? (
          <div className="grid min-h-[420px] place-items-center">
            <Loader2 className="animate-spin text-brand-accent" />
          </div>
        ) : error ? (
          <div className="m-6 rounded-2xl border border-red-500/25 bg-red-500/5 p-6 text-center">
            <p className="text-sm text-red-500">{error}</p>
            <button
              onClick={retry}
              className="mt-4 rounded-xl border border-brand-border px-4 py-2 text-xs font-black"
            >
              Try again
            </button>
          </div>
        ) : (
          <div className="space-y-5 p-5 sm:p-6">
            <section className="rounded-2xl border border-amber-500/25 bg-amber-500/[.06] p-5">
              <p className="text-[9px] font-black uppercase tracking-[.16em] text-amber-500">
                Buyer statement
              </p>
              <p className="mt-3 whitespace-pre-wrap text-sm leading-6">
                {data?.dispute?.description}
              </p>
            </section>
            <div className="grid gap-4 md:grid-cols-2">
              {person("Buyer", data?.buyer)}
              {person("Seller", data?.seller)}
            </div>
            <section className="rounded-2xl border border-brand-border bg-brand-surface p-5">
              <div className="flex items-center gap-2">
                <FileText size={18} className="text-brand-accent" />
                <h3 className="font-black">Order and payment</h3>
              </div>
              <div className="mt-4 grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
                <Fact label="Reference" value={order.order_reference} />
                <Fact label="Amount paid" value={money(order.amount)} />
                <Fact label="Payment" value={order.payment_status} />
                <Fact label="Funds" value={order.funds_status} />
                <Fact
                  label="Seller receives"
                  value={money(order.seller_amount)}
                />
                <Fact label="Platform fee" value={money(order.platform_fee)} />
                <Fact
                  label="Purchased"
                  value={
                    order.created_at
                      ? new Date(order.created_at).toLocaleString()
                      : "—"
                  }
                />
                <Fact
                  label="Buyer access"
                  value={data?.entitlement?.access_status || "Unavailable"}
                />
              </div>
            </section>
            <section className="rounded-2xl border border-brand-border bg-brand-surface p-5">
              <div className="flex items-start gap-4">
                {current.cover_image_url ? (
                  <img
                    src={current.cover_image_url}
                    alt=""
                    className="h-20 w-20 rounded-xl object-cover"
                  />
                ) : (
                  <span className="grid h-20 w-20 shrink-0 place-items-center rounded-xl bg-brand-accent/10 text-brand-accent">
                    <PackageOpen />
                  </span>
                )}
                <div className="min-w-0">
                  <p className="text-[9px] font-black uppercase tracking-[.16em] text-brand-text-secondary">
                    Product under review
                  </p>
                  <h3 className="mt-1 text-xl font-black">
                    {purchased.title || current.title || "Unavailable product"}
                  </h3>
                  <p className="mt-1 text-xs text-brand-text-secondary">
                    Sold for {money(purchased.price ?? order.amount)} ·{" "}
                    {purchased.category || current.category || "Uncategorised"}{" "}
                    · currently {current.status || "unavailable"}
                  </p>
                </div>
              </div>
              <p className="mt-5 whitespace-pre-wrap text-sm leading-6 text-brand-text-secondary">
                {current.description ||
                  current.summary ||
                  purchased.summary ||
                  "The seller has not provided a detailed description."}
              </p>
              <div className="mt-5 border-t border-brand-border pt-5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <h4 className="text-sm font-black">
                      Inspect purchased content
                    </h4>
                    <p className="mt-1 text-xs text-brand-text-secondary">
                      Admin access is temporary and recorded in the audit log.
                    </p>
                  </div>
                  <span className="rounded-full bg-brand-accent/10 px-3 py-1 text-[9px] font-black uppercase text-brand-accent">
                    {data?.deliveries?.length || 0} items
                  </span>
                </div>
                <div className="mt-4 grid gap-2 sm:grid-cols-2">
                  {data?.deliveries?.length ? (
                    data.deliveries.map((item: any) => (
                      <a
                        key={item.id}
                        href={item.deliveryUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="flex items-center justify-between gap-3 rounded-xl border border-brand-border p-4 text-sm font-bold hover:border-brand-accent/40"
                      >
                        <span className="truncate">
                          {item.label || item.originalName || "Open product"}
                        </span>
                        <ExternalLink
                          size={15}
                          className="shrink-0 text-brand-accent"
                        />
                      </a>
                    ))
                  ) : (
                    <p className="col-span-full rounded-xl border border-dashed border-brand-border p-5 text-center text-xs text-brand-text-secondary">
                      No reviewable delivery is currently available.
                    </p>
                  )}
                </div>
              </div>
            </section>
            {data?.dispute?.resolution_note && (
              <section className="rounded-2xl border border-brand-border p-5">
                <p className="text-[9px] font-black uppercase tracking-[.16em] text-brand-text-secondary">
                  Resolution note
                </p>
                <p className="mt-2 text-sm">{data.dispute.resolution_note}</p>
              </section>
            )}
            {active && (
              <footer className="flex flex-col gap-3 rounded-2xl border border-brand-border bg-brand-surface p-5 sm:flex-row sm:items-center sm:justify-between">
                <p className="max-w-xl text-xs leading-5 text-brand-text-secondary">
                  Review the order, contact both sides through official Support,
                  and inspect the delivery before recording a final decision.
                </p>
                <div className="flex gap-2">
                  <button
                    onClick={() => decide("buyer")}
                    className="rounded-xl bg-red-500/10 px-4 py-3 text-xs font-black text-red-500"
                  >
                    Refund buyer
                  </button>
                  <button
                    onClick={() => decide("seller")}
                    className="rounded-xl border border-brand-border px-4 py-3 text-xs font-black"
                  >
                    Resolve for seller
                  </button>
                </div>
              </footer>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
function Fact({ label, value }: { label: string; value: any }) {
  return (
    <div className="rounded-xl bg-brand-bg p-3">
      <p className="text-[9px] font-black uppercase tracking-wider text-brand-text-secondary">
        {label}
      </p>
      <p className="mt-1 break-words font-bold capitalize">{value ?? "—"}</p>
    </div>
  );
}
