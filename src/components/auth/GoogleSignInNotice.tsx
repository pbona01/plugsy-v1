import { MailCheck, TriangleAlert } from "lucide-react";

export function GoogleSignInNotice({ mode }: { mode: "signin" | "signup" }) {
  const isSignIn = mode === "signin";

  return (
    <section aria-live="polite" className="mb-5 rounded-2xl border border-amber-500/25 bg-amber-500/[.09] p-4 text-left">
      <div className="flex gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-300">
          <TriangleAlert size={18} />
        </span>
        <div>
          <h2 className="text-sm font-black text-slate-950 dark:text-white">Google {isSignIn ? "sign-in" : "sign-up"} is temporarily unavailable</h2>
          <p className="mt-1 text-xs leading-5 text-slate-600 dark:text-white/65">
            {isSignIn ? "Your Plugsy account is safe. Use a secure email code to access it." : "Use your email address and a secure verification code to create your account."}
          </p>
        </div>
      </div>
      <ol className="mt-4 space-y-2 border-t border-amber-500/15 pt-3 text-xs leading-5 text-slate-700 dark:text-white/72">
        <li><strong className="mr-2 text-amber-700 dark:text-amber-300">1.</strong>Enter {isSignIn ? "the same email address you used for Plugsy." : "your email address."}</li>
        <li><strong className="mr-2 text-amber-700 dark:text-amber-300">2.</strong>Choose <span className="font-bold">Email code</span> or <span className="font-bold">Continue with email</span>.</li>
        <li><strong className="mr-2 text-amber-700 dark:text-amber-300">3.</strong>Check your inbox and enter the code.</li>
      </ol>
      {isSignIn && <p className="mt-3 flex items-center gap-2 text-[11px] font-semibold text-slate-600 dark:text-white/60"><MailCheck size={14} className="text-brand-accent" /> Do not create a new account or use a different email.</p>}
    </section>
  );
}
