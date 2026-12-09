import React, { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Copy, Plus, Share2, Sparkles, X } from "lucide-react";
import toast from "react-hot-toast";

const APPLE_EASE = [0.32, 0.72, 0, 1] as const;
const SPRING_SNAPPY = { type: "spring" as const, stiffness: 460, damping: 32, mass: 0.75 };
const SPRING_BOUNCY = { type: "spring" as const, stiffness: 380, damping: 22, mass: 0.8 };

function AnimatedCheck({ size = 15, className = "" }: { size?: number; className?: string }) {
  const reduceMotion = useReducedMotion();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={3}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <motion.path
        d="M5 12.5l4.5 4.5L19 7"
        initial={reduceMotion ? false : { pathLength: 0, opacity: 0 }}
        animate={{ pathLength: 1, opacity: 1 }}
        transition={{ duration: 0.28, ease: APPLE_EASE }}
      />
    </svg>
  );
}

/* -------------------------------------------------------------------------- */
/* 1. Inline "✓ Copied" Button with Specular Depth                            */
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
      timerRef.current = window.setTimeout(() => setCopied(false), 1700);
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
      transition={SPRING_SNAPPY}
      className={`shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] ${className}`}
    >
      <AnimatePresence mode="wait" initial={false}>
        {copied ? (
          <motion.span
            key="copied"
            initial={reduceMotion ? false : { opacity: 0, y: 4, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.9 }}
            transition={SPRING_SNAPPY}
            className="inline-flex items-center gap-1.5 text-emerald-400"
          >
            <AnimatedCheck size={iconSize} />
            <span>{copiedLabel}</span>
          </motion.span>
        ) : (
          <motion.span
            key="idle"
            initial={reduceMotion ? false : { opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16, ease: APPLE_EASE }}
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
/* 2. Smart Action Button: Spinner → Check + "Says why gray"                  */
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
        timerRef.current = window.setTimeout(() => setShowReason(false), 2600);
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
            ? { x: [0, -6, 6, -4, 4, -2, 0] }
            : { x: 0 }
        }
        transition={{ duration: 0.36, ease: APPLE_EASE }}
        whileTap={isDisabled || reduceMotion ? undefined : { scale: 0.97 }}
        className={`shadow-[inset_0_1px_0_rgba(255,255,255,0.18),0_8px_20px_-6px_rgba(0,0,0,0.45)] ${className} ${
          isDisabled ? "cursor-not-allowed opacity-50" : ""
        }`}
      >
        <AnimatePresence mode="wait" initial={false}>
          {state === "loading" ? (
            <motion.span
              key="loading"
              initial={reduceMotion ? false : { opacity: 0, scale: 0.85 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.85 }}
              transition={SPRING_SNAPPY}
              className="inline-flex items-center gap-2"
            >
              <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
                <path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
              </svg>
              {loadingLabel ? <span>{loadingLabel}</span> : null}
            </motion.span>
          ) : state === "success" ? (
            <motion.span
              key="success"
              initial={reduceMotion ? false : { opacity: 0, scale: 0.75 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.85 }}
              transition={SPRING_BOUNCY}
              className="inline-flex items-center gap-1.5"
            >
              <AnimatedCheck size={16} />
              <span>{successLabel}</span>
            </motion.span>
          ) : (
            <motion.span
              key="idle"
              initial={reduceMotion ? false : { opacity: 0, y: 2 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -2 }}
              transition={{ duration: 0.14, ease: APPLE_EASE }}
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
            initial={reduceMotion ? false : { opacity: 0, y: 6, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.94 }}
            transition={SPRING_SNAPPY}
            className="mt-2 rounded-xl border border-amber-400/30 bg-amber-500/15 px-3 py-1.5 text-center text-[11px] font-bold text-amber-300 shadow-[0_8px_24px_rgba(0,0,0,0.35),inset_0_1px_0_rgba(255,255,255,0.1)] backdrop-blur-md"
          >
            {disabledReason}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 3. Hold to Confirm Button (GPU scaleX fill + Tactile Depth)                */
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
  const reduceMotion = useReducedMotion();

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
    <motion.button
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
      animate={reduceMotion ? undefined : { scale: holding ? 0.975 : 1 }}
      transition={SPRING_SNAPPY}
      className={`relative select-none overflow-hidden touch-none shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_10px_26px_-6px_rgba(22,119,255,0.45)] ${className}`}
    >
      {/* GPU-composited scaleX fill */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 origin-left bg-gradient-to-r from-emerald-500/55 via-emerald-400/55 to-emerald-300/60"
        style={{
          transform: `scaleX(${progress})`,
          transition: holding ? "none" : "transform 0.25s cubic-bezier(0.32, 0.72, 0, 1)",
        }}
      />
      <span className="relative z-10 inline-flex items-center justify-center gap-2">
        {busy ? (
          <>
            <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
              <path d="M12 3a9 9 0 0 1 9 9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
            </svg>
            <span>Processing…</span>
          </>
        ) : confirmed ? (
          <>
            <AnimatedCheck size={16} className="text-emerald-200" />
            <span>{confirmedLabel}</span>
          </>
        ) : holding ? (
          <span>{holdingLabel}</span>
        ) : (
          <span>{label}</span>
        )}
      </span>
    </motion.button>
  );
}

/* -------------------------------------------------------------------------- */
/* 4. Physical-Depth Animated Receipt Print Modal                             */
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
        <motion.div
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={reduceMotion ? undefined : { opacity: 0 }}
          transition={{ duration: 0.2 }}
          className="fixed inset-0 z-[10004] flex items-center justify-center bg-black/75 p-4 backdrop-blur-md"
        >
          <div className="relative w-full max-w-sm">
            {/* Printer Slot Lip */}
            <div className="mx-auto h-3 w-[88%] rounded-t-2xl border-x border-t border-white/15 bg-gradient-to-b from-white/10 to-black/80 shadow-[0_-4px_20px_rgba(0,0,0,0.5)]" />

            <motion.div
              initial={reduceMotion ? false : { opacity: 0, y: -36, scaleY: 0.78 }}
              animate={{ opacity: 1, y: 0, scaleY: 1 }}
              exit={reduceMotion ? undefined : { opacity: 0, y: -20, scale: 0.96 }}
              transition={{ type: "spring", stiffness: 260, damping: 24, mass: 0.9 }}
              style={{ transformOrigin: "top center" }}
              role="dialog"
              aria-modal="true"
              className="relative -mt-1 overflow-hidden rounded-3xl border border-white/12 bg-gradient-to-b from-[#111726] via-[#0c111d] to-[#080b13] text-white shadow-[0_32px_80px_rgba(0,0,0,0.7),inset_0_1px_0_rgba(255,255,255,0.14)]"
            >
              {/* Top Printer Shadow */}
              <div className="pointer-events-none absolute inset-x-0 top-0 h-5 bg-gradient-to-b from-black/55 to-transparent" />

              <div className="relative px-6 pb-5 pt-7 text-center">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-3 py-1 text-[11px] font-black uppercase tracking-wider text-emerald-300 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]">
                  <AnimatedCheck size={13} />
                  {receipt.statusLabel || "Paid"}
                </span>
                <h3 className="mt-3 text-base font-black tracking-tight">{receipt.title}</h3>
                {receipt.subtitle && (
                  <p className="mt-0.5 text-xs text-white/55">{receipt.subtitle}</p>
                )}
                <p className="mt-3 text-3xl font-black tracking-tight tabular-nums">{receipt.amount}</p>
              </div>

              {/* Perforated Divider */}
              <div className="relative flex items-center">
                <span className="-ml-2.5 h-5 w-5 rounded-full border border-white/10 bg-[#05070d]" />
                <div className="flex-1 border-t border-dashed border-white/15" />
                <span className="-mr-2.5 h-5 w-5 rounded-full border border-white/10 bg-[#05070d]" />
              </div>

              {/* Itemized Rows */}
              <div className="space-y-2.5 px-6 py-5 text-xs">
                {receipt.items.map((item) => (
                  <div key={item.label} className="flex items-center justify-between gap-3">
                    <span className="text-white/55">{item.label}</span>
                    <span className="min-w-0 truncate text-right font-bold tabular-nums">{item.value}</span>
                  </div>
                ))}
                {receipt.reference && (
                  <div className="flex items-center justify-between gap-3 border-t border-white/10 pt-2.5">
                    <span className="text-white/55">Reference</span>
                    <CopyActionButton
                      text={receipt.reference}
                      label={receipt.reference.slice(0, 14)}
                      copiedLabel="Copied"
                      className="inline-flex items-center gap-1 rounded-lg bg-white/5 px-2 py-1 font-mono text-[11px] font-bold text-blue-300"
                      iconSize={12}
                    />
                  </div>
                )}
              </div>

              <div className="flex gap-2.5 border-t border-white/10 bg-black/30 px-6 py-4">
                <motion.button
                  type="button"
                  whileTap={reduceMotion ? undefined : { scale: 0.96 }}
                  onClick={async () => {
                    const summary = `${receipt.title} — ${receipt.amount}${receipt.reference ? ` (Ref: ${receipt.reference})` : ""}`;
                    if (navigator.share) {
                      try {
                        await navigator.share({ title: "Plugsy Receipt", text: summary });
                        return;
                      } catch {
                        /* fallback */
                      }
                    }
                    await navigator.clipboard.writeText(summary);
                    toast.success("Receipt copied.");
                  }}
                  className="inline-flex h-10 flex-1 items-center justify-center gap-1.5 rounded-xl border border-white/12 bg-white/5 text-xs font-black text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.1)] transition hover:bg-white/10"
                >
                  <Share2 size={14} /> Share
                </motion.button>
                <motion.button
                  type="button"
                  whileTap={reduceMotion ? undefined : { scale: 0.96 }}
                  onClick={onClose}
                  className="btn-primary h-10 flex-1 text-xs font-black shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]"
                >
                  Done
                </motion.button>
              </div>
            </motion.div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/* -------------------------------------------------------------------------- */
/* 5. Glossy Sticker Peel Milestone Badge                                     */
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
      initial={reduceMotion ? false : { scale: 0.6, rotate: -14, opacity: 0, y: -12 }}
      animate={{ scale: 1, rotate: -2, opacity: 1, y: 0 }}
      transition={SPRING_BOUNCY}
      className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider shadow-[0_6px_16px_rgba(0,0,0,0.35),inset_0_1px_0_rgba(255,255,255,0.28)] ${
        fulfilled
          ? "border-emerald-300/45 bg-gradient-to-b from-emerald-400/30 to-emerald-600/20 text-emerald-200"
          : "border-amber-300/45 bg-gradient-to-b from-amber-400/30 to-amber-600/20 text-amber-200"
      }`}
    >
      <Sparkles size={11} />
      {label}
    </motion.span>
  );
}

/* -------------------------------------------------------------------------- */
/* 6. Floating Plus Menu with Spring Depth                                    */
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
                initial={reduceMotion ? false : { opacity: 0, y: 14, scale: 0.85 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={reduceMotion ? undefined : { opacity: 0, y: 10, scale: 0.85 }}
                transition={{
                  ...SPRING_SNAPPY,
                  delay: reduceMotion ? 0 : (actions.length - 1 - index) * 0.035,
                }}
                whileTap={reduceMotion ? undefined : { scale: 0.95 }}
                onClick={() => {
                  setOpen(false);
                  action.onClick();
                }}
                className="flex items-center gap-2 rounded-full border border-white/15 bg-brand-surface/95 px-3.5 py-2 text-xs font-black text-brand-text shadow-[0_12px_28px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.12)] backdrop-blur-xl transition hover:border-brand-accent"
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
        whileTap={reduceMotion ? undefined : { scale: 0.9 }}
        transition={SPRING_SNAPPY}
        onClick={() => setOpen((v) => !v)}
        className="grid h-12 w-12 place-items-center rounded-full bg-gradient-to-b from-[#3388ff] to-[#1262db] text-white shadow-[0_12px_30px_rgba(22,119,255,0.5),inset_0_1px_0_rgba(255,255,255,0.35)]"
      >
        <motion.span
          animate={{ rotate: open ? 45 : 0 }}
          transition={SPRING_BOUNCY}
          className="grid place-items-center"
        >
          {open ? <X size={20} /> : <Plus size={20} />}
        </motion.span>
      </motion.button>
    </div>
  );
}
