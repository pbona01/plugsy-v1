import { Clock3, MessageCircle, Sparkles, X } from "lucide-react";
import { useEffect, useState } from "react";

const CAMPAIGN_END = new Date("2026-12-04T23:59:59+01:00").getTime();
const DISMISS_KEY = "plugsy-black-friday-capcut-2026-dismissed";

export default function BlackFridayCapcutPopup() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (Date.now() >= CAMPAIGN_END) return;
    if (window.localStorage.getItem(DISMISS_KEY)) return;
    const timer = window.setTimeout(() => setOpen(true), 700);
    return () => window.clearTimeout(timer);
  }, []);

  const close = () => {
    window.localStorage.setItem(DISMISS_KEY, "true");
    setOpen(false);
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[100000] flex items-end justify-center bg-black/70 p-3 backdrop-blur-sm sm:items-center sm:p-6">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="black-friday-title"
        className="relative w-full max-w-md overflow-hidden rounded-[2rem] border border-brand-accent/30 bg-brand-bg p-6 shadow-2xl sm:p-8"
      >
        <div className="pointer-events-none absolute -right-16 -top-16 h-44 w-44 rounded-full bg-brand-accent/20 blur-3xl" />
        <button
          onClick={close}
          aria-label="Close Black Friday offer"
          className="absolute right-4 top-4 grid h-10 w-10 place-items-center rounded-xl border border-brand-border bg-brand-surface/80 text-brand-text-secondary transition hover:text-brand-text"
        >
          <X size={18} />
        </button>
        <span className="relative inline-flex items-center gap-2 rounded-full border border-brand-accent/30 bg-brand-accent/10 px-3 py-1.5 text-[10px] font-black uppercase tracking-[.16em] text-brand-accent">
          <Sparkles size={13} /> Black Friday sale
        </span>
        <h2 id="black-friday-title" className="relative mt-5 text-3xl font-black tracking-tight">
          CapCut Pro, from ₦4,000/month
        </h2>
        <p className="relative mt-3 text-sm leading-6 text-brand-text-secondary">
          Get 1 month for <strong className="text-brand-text">₦4,500</strong>. Booking 2 months or more? Get it for <strong className="text-brand-text">₦4,000/month</strong>.
        </p>
        <div className="relative mt-5 flex items-center gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[.08] px-4 py-3 text-xs font-bold text-amber-600 dark:text-amber-300">
          <Clock3 size={16} /> Ends 4 December
        </div>
        <a
          href="https://wa.me/2349043211255?text=Hi%20Plugsy%2C%20I%20want%20the%20Black%20Friday%20CapCut%20Pro%20offer."
          target="_blank"
          rel="noreferrer"
          className="btn-primary relative mt-6 flex h-13 w-full items-center justify-center gap-2 text-xs font-black uppercase tracking-wider"
        >
          <MessageCircle size={17} /> Get the offer on WhatsApp
        </a>
        <button onClick={close} className="relative mt-3 w-full text-center text-xs font-semibold text-brand-text-secondary">
          Not now
        </button>
      </section>
    </div>
  );
}
