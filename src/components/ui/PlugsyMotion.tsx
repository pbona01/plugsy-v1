import React, { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Check, Copy, Loader2, Plus, Share2, Sparkles, X } from "lucide-react";
import toast from "react-hot-toast";

/* -------------------------------------------------------------------------- */
/* 1. Inline "✓ Copied" Button (Video 2 #7)                                   */
/* -------------------------------------------------------------------------- */

type CopyActionButtonProps = {
  text?: string;
  onCopy?: () => Promise<boolean | void> | boolean | void;
  label?: string;
  copiedLabel?: string;
  className?: string;
  iconSize?: number;
  ariaLabel?: string;
  children?: React.ReactNode;
};

export function CopyActionButton({
  text,
  onCopy,
  label = "Copy",
  copiedLabel = "Copied",
  className = "",
  iconSize = 14,
  ariaLabel,
  children,
}: CopyActionButtonProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const reduceMotion = useReducedMotion();

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleClick = async () => {
    try {
      if (onCopy) {
        const ok = await onCopy();
        if (ok === false) return;
      } else if (text) {
        await navigator.clipboard.writeText(text);
      } else {
        return;
      }
      setCopied(true);
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error("Could not copy to clipboard.");
    }
  };

  return (
    <motion.button
      type="button"
      onClick={() => void handleClick()}
      aria-label={ariaLabel || (copied ? copiedLabel : label)}
      whileTap={reduceMotion ? undefined : { scale: 0.96 }}
      className={className}
    >
      <AnimatePresence mode="wait" initial={false}>
        {copied ? (
          <motion.span
            key="copied"
            initial={reduceMotion ? false : { opacity: 0, scale: 0.85 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.85 }}
            transition={{ duration: 0.16 }}
            className="inline-flex items-center gap-1.5 text-emerald-400"
          >
            <Check size={iconSize} className="stroke-[3px]" />
            <span>{copiedLabel}</span>
          </motion.span>
        ) : (
          <motion.span
            key="idle"
            initial={reduceMotion ? false : { opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9 }}
            transition={{ duration: 0.14 }}
            className="inline-flex items-center gap-1.5"
          >
            {children ?? (
              <>
                <Copy size={iconSize} />
                {label ? <span>{label}</span> : null}
              </>
            )}
          </motion.span>
        )}
      </AnimatePresence>
    </motion.button>
  );
}

/* -------------------------------------------------------------------------- */
/* 2. Smart Action Button: Spinner → Check + "Says why gray" (Video 2 #1, #8) */
/* -------------------------------------------------------------------------- */

type SmartActionButtonProps = {
  state?: "idle" | "loading" | "success";
  disabled?: boolean;
  disabledReason?: string;
  onClick?: () => void;
  className?: string;
  type?: "button" | "submit";
  loadingLabel?: string;
  successLabel?: string;
  children: React.ReactNode;
};

export function SmartActionButton({
  state = "idle",
  disabled = false,
  disabledReason,
  onClick,
  className = "",
  type = "button",
  loadingLabel,
  successLabel = "Done",
  children,
}: SmartActionButtonProps) {
  const [showReason, setShowReason] = useState(false);
  const [shakeCount, setShakeCount] = useState(0);
  const timerRef = useRef<number | null>(null);
  const reduceMotion = useReducedMotion();

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  const isDisabled = disabled || state === "loading";

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (isDisabled) {
      e.preventDefault();
      if (disabledReason) {
        setShowReason(true);
        setShakeCount((c) => c + 1);
        if (timerRef.current) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => setShowReason(false), 2500);
      }
      return;
    }
    onClick?.();
  };

  return (
    <div className="relative inline-flex w-full flex-col items-center">
      <motion.button
        type={type}
        aria-disabled={isDisabled}
        onClick={handleClick}
        animate={
          !reduceMotion && shakeCount > 0
            ? { x: [0, -5, 5, -4, 4, 0] }
            : { x: 0 }
        }
        transition={{ duration: 0.32 }}
        whileTap={isDisabled || reduceMotion ? undefined : { scale: 0.98 }}
        className={`${className} ${isDisabled ? "cursor-not-allowed opacity-55" : ""}`}
      >
        <AnimatePresence mode="wait" initial={false}>
          {state === "loading" ? (
            <motion.span
              key="loading"
              initial={reduceMotion ? false : { opacity: 0, scale: 0.85 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.85 }}
              transition={{ duration: 0.15 }}
              className="inline-flex items-center gap-2"
            >
              <Loader2 size={15} className="animate-spin" />
              {loadingLabel ? <span>{loadingLabel}</span> : null}
            </motion.span>
          ) : state === "success" ? (
            <motion.span
              key="success"
              initial={reduceMotion ? false : { opacity: 0, scale: 0.7 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.85 }}
              transition={{ type: "spring", stiffness: 450, damping: 24 }}
              className="inline-flex items-center gap-1.5"
            >
              <Check size={16} className="stroke-[3px]" />
              <span>{successLabel}</span>
            </motion.span>
          ) : (
            <motion.span
              key="idle"
              initial={reduceMotion ? false : { opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.12 }}
              className="inline-flex items-center justify-center gap-2"
            >
              {children}
            </motion.span>
          )}
        </AnimatePresence>
      </motion.button>

      <AnimatePresence>
        {showReason && disabledReason && (
          <motion.div
            role="status"
            initial={reduceMotion ? false : { opacity: 0, y: 6, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.95 }}
            transition={{ duration: 0.18 }}
            className="mt-2 rounded-xl border border-amber-500/35 bg-amber-500/15 px-3 py-1.5 text-center text-[11px] font-bold text-amber-300 shadow-lg"
          >
            {disabledReason}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 3. Hold to Confirm Button (Video 2 #2)                                     */
/* -------------------------------------------------------------------------- */

type HoldToConfirmButtonProps = {
  label: string;
  holdingLabel?: string;
  confirmedLabel?: string;
  onConfirm: () => void;
  disabled?: boolean;
  busy?: boolean;
  durationMs?: number;
  className?: string;
};

export function HoldToConfirmButton({
  label,
  holdingLabel = "Keep holding…",
  confirmedLabel = "Confirmed",
  onConfirm,
  disabled = false,
  busy = false,
  durationMs = 850,
  className = "",
}: HoldToConfirmButtonProps) {
  const [holding, setHolding] = useState(false);
  const [progress, setProgress] = useState(0);
  const [confirmed, setConfirmed] = useState(false);
  const rafRef = useRef<number | null>(null);
  const startRef = useRef<number>(0);
  const triggeredRef = useRef(false);

  const stopHold = () => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    setHolding(false);
    if (!triggeredRef.current) setProgress(0);
  };

  useEffect(() => {
    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const startHold = () => {
    if (disabled || busy || triggeredRef.current) return;
    setHolding(true);
    startRef.current = performance.now();
    const tick = (now: number) => {
      const pct = Math.min(1, (now - startRef.current) / durationMs);
      setProgress(pct);
      if (pct >= 1) {
        triggeredRef.current = true;
        setConfirmed(true);
        setHolding(false);
        onConfirm();
        window.setTimeout(() => {
          triggeredRef.current = false;
          setConfirmed(false);
          setProgress(0);
        }, 1200);
        return;
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  };

  return (
    <button
      type="button"
      disabled={disabled || busy}
      onPointerDown={startHold}
      onPointerUp={stopHold}
      onPointerLeave={stopHold}
      onPointerCancel={stopHold}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
          e.preventDefault();
          startHold();
        }
      }}
      onKeyUp={(e) => {
        if (e.key === "Enter" || e.key === " ") stopHold();
      }}
      className={`relative select-none overflow-hidden touch-none ${className}`}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 bg-emerald-500/35 transition-[opacity]"
        style={{ width: `${Math.round(progress * 100)}%` }}
      />
      <span className="relative z-10 inline-flex items-center justify-center gap-2">
        {busy ? (
          <>
            <Loader2 size={15} className="animate-spin" />
            <span>Processing…</span>
          </>
        ) : confirmed ? (
          <>
            <Check size={16} className="stroke-[3px] text-emerald-300" />
            <span>{confirmedLabel}</span>
          </>
        ) : holding ? (
          <span>{holdingLabel}</span>
        ) : (
          <span>{label}</span>
        )}
      </span>
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* 4. Animated Receipt Print Modal (Video 1 #2)                               */
/* -------------------------------------------------------------------------- */

export type PlugsyReceiptData = {
  title: string;
  subtitle?: string;
  amount: string;
  statusLabel?: string;
  reference?: string;
  items: Array<{ label: string; value: string }>;
};

export function PlugsyReceiptModal({
  receipt,
  onClose,
}: {
  receipt: PlugsyReceiptData | null;
  onClose: () => void;
}) {
  const reduceMotion = useReducedMotion();

  return (
    <AnimatePresence>
      {receipt && (
        <div className="fixed inset-0 z-[10004] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, y: -48, scaleY: 0.72 }}
            animate={{ opacity: 1, y: 0, scaleY: 1 }}
            exit={reduceMotion ? undefined : { opacity: 0, y: -24, scale: 0.95 }}
            transition={{ type: "spring", stiffness: 280, damping: 24 }}
            style={{ transformOrigin: "top center" }}
            role="dialog"
            aria-modal="true"
            className="w-full max-w-sm overflow-hidden rounded-3xl border border-brand-border bg-brand-surface text-brand-text shadow-2xl"
          >
            {/* Printer Slot Header */}
            <div className="border-b border-dashed border-brand-border bg-brand-bg/70 px-6 py-4 text-center">
              <div className="mx-auto mb-3 h-1.5 w-16 rounded-full bg-brand-border" />
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-3 py-1 text-[11px] font-black uppercase tracking-wider text-emerald-400">
                <Check size={13} className="stroke-[3px]" />
                {receipt.statusLabel || "Paid"}
              </span>
              <h3 className="mt-3 text-lg font-black tracking-tight">{receipt.title}</h3>
              {receipt.subtitle && (
                <p className="mt-0.5 text-xs text-brand-text-secondary">{receipt.subtitle}</p>
              )}
              <p className="mt-3 text-3xl font-black tracking-tight">{receipt.amount}</p>
            </div>

            {/* Itemized Rows */}
            <div className="space-y-2.5 px-6 py-5 text-xs">
              {receipt.items.map((item) => (
                <div key={item.label} className="flex items-center justify-between gap-3">
                  <span className="text-brand-text-secondary">{item.label}</span>
                  <span className="min-w-0 truncate text-right font-bold">{item.value}</span>
                </div>
              ))}
              {receipt.reference && (
                <div className="flex items-center justify-between gap-3 border-t border-dashed border-brand-border pt-2.5">
                  <span className="text-brand-text-secondary">Reference</span>
                  <CopyActionButton
                    text={receipt.reference}
                    label={receipt.reference.slice(0, 14)}
                    copiedLabel="Copied"
                    className="inline-flex items-center gap-1 font-mono text-[11px] font-bold text-brand-accent"
                    iconSize={12}
                  />
                </div>
              )}
            </div>

            <div className="flex gap-2 border-t border-brand-border bg-brand-bg/50 px-6 py-4">
              <button
                type="button"
                onClick={async () => {
                  const summary = `${receipt.title} — ${receipt.amount}${receipt.reference ? ` (Ref: ${receipt.reference})` : ""}`;
                  if (navigator.share) {
                    try {
                      await navigator.share({ title: "Plugsy Receipt", text: summary });
                      return;
                    } catch {
                      /* fallback to copy */
                    }
                  }
                  await navigator.clipboard.writeText(summary);
                  toast.success("Receipt copied.");
                }}
                className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-brand-border text-xs font-black transition hover:border-brand-accent"
              >
                <Share2 size={14} /> Share
              </button>
              <button
                type="button"
                onClick={onClose}
                className="btn-primary h-10 flex-1 text-xs font-black"
              >
                Done
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}

/* -------------------------------------------------------------------------- */
/* 5. Sticker Peel Milestone Badge (Video 1 #6)                               */
/* -------------------------------------------------------------------------- */

export function StickerPeelBadge({
  label,
  fulfilled,
}: {
  label: string;
  fulfilled?: boolean;
}) {
  const reduceMotion = useReducedMotion();

  return (
    <motion.span
      initial={reduceMotion ? false : { scale: 0.65, rotate: -14, opacity: 0, y: -10 }}
      animate={{ scale: 1, rotate: -2, opacity: 1, y: 0 }}
      transition={{ type: "spring", stiffness: 360, damping: 18 }}
      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider shadow-sm ${
        fulfilled
          ? "border-emerald-400/50 bg-emerald-500/20 text-emerald-300"
          : "border-amber-400/50 bg-amber-500/20 text-amber-300"
      }`}
    >
      <Sparkles size={11} />
      {label}
    </motion.span>
  );
}

/* -------------------------------------------------------------------------- */
/* 6. Floating Plus Menu (Video 2 #9)                                         */
/* -------------------------------------------------------------------------- */

export type PlusMenuAction = {
  id: string;
  label: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  onClick: () => void;
};

export function FloatingPlusMenu({
  actions,
  className = "",
}: {
  actions: PlusMenuAction[];
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const reduceMotion = useReducedMotion();

  return (
    <div className={`fixed bottom-24 right-4 z-40 flex flex-col items-end gap-2 ${className}`}>
      <AnimatePresence>
        {open &&
          actions.map((action, index) => {
            const Icon = action.icon;
            return (
              <motion.button
                key={action.id}
                type="button"
                initial={reduceMotion ? false : { opacity: 0, y: 12, scale: 0.85 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: 8, scale: 0.85 }}
                transition={{
                  type: "spring",
                  stiffness: 420,
                  damping: 26,
                  delay: reduceMotion ? 0 : (actions.length - 1 - index) * 0.035,
                }}
                onClick={() => {
                  setOpen(false);
                  action.onClick();
                }}
                className="flex items-center gap-2 rounded-full border border-brand-border bg-brand-surface/95 px-3.5 py-2 text-xs font-black text-brand-text shadow-xl backdrop-blur-xl transition hover:border-brand-accent"
              >
                <Icon size={14} className="text-brand-accent" />
                <span>{action.label}</span>
              </motion.button>
            );
          })}
      </AnimatePresence>

      <motion.button
        type="button"
        aria-label={open ? "Close quick actions" : "Open quick actions"}
        aria-expanded={open}
        whileTap={reduceMotion ? undefined : { scale: 0.92 }}
        onClick={() => setOpen((v) => !v)}
        className="grid h-12 w-12 place-items-center rounded-full bg-brand-accent text-white shadow-[0_10px_28px_rgba(22,119,255,0.45)]"
      >
        <motion.span
          animate={{ rotate: open ? 45 : 0 }}
          transition={{ type: "spring", stiffness: 420, damping: 24 }}
          className="grid place-items-center"
        >
          {open ? <X size={20} /> : <Plus size={20} />}
        </motion.span>
      </motion.button>
    </div>
  );
}
