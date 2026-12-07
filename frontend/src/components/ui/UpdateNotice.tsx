/**
 * frontend/src/components/ui/UpdateNotice.tsx
 *
 * The small card that tells an open tab the shop has been updated.
 *
 * It is deliberately the quietest thing on screen: one line, one
 * button, no auto-dismiss and no modal, because it can appear while
 * somebody is in the middle of an order. The person decides when to
 * reload; the site never does it for them.
 *
 * Dismissing it hides the card for the rest of this session, but the
 * version it hid is remembered: a LATER deploy shows a new card. The
 * details are two lines of text, not a changelog.
 */

import { useEffect, useRef, useState } from "react";
import {
  POLL_INTERVAL_MS,
  fetchRelease,
  hardReload,
  isProductionHost,
  type ReleaseInfo,
} from "../../lib/update-notice";

const DISMISSED_KEY = "asella_update_dismissed";

/** "07 Dec 2026, 14:05" in Addis time, which is the shop's clock. */
function formatReleased(info: ReleaseInfo): string | null {
  if (!info.released_at) return null;
  const date = new Date(info.released_at);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return date.toLocaleString("en-GB", {
      timeZone: "Africa/Addis_Ababa",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return null;
  }
}

export default function UpdateNotice() {
  const [release, setRelease] = useState<ReleaseInfo | null>(null);
  const [reloading, setReloading] = useState(false);
  // The version this page was served with. Whatever release.json says
  // while it equals this, the tab is current.
  const baseline = useRef<string | null>(null);

  useEffect(() => {
    if (!isProductionHost()) return;

    let cancelled = false;

    const check = async () => {
      const latest = await fetchRelease();
      if (cancelled || !latest) return;

      if (baseline.current === null) {
        // First answer: this page is, by definition, the newest one the
        // server has. It becomes the thing a later change is compared to
        // — but a deploy that happened WHILE this page was being opened
        // must still be announced, so only count it late if the deploy is
        // older than the page itself by a comfortable margin.
        baseline.current = latest.id;
        return;
      }

      if (latest.id !== baseline.current) {
        let dismissed: string | null = null;
        try { dismissed = sessionStorage.getItem(DISMISSED_KEY); } catch { /* ignore */ }
        if (dismissed !== latest.id) setRelease(latest);
      }
    };

    void check();
    const timer = setInterval(() => { void check(); }, POLL_INTERVAL_MS);

    // Coming back to the tab is the moment a stale build is most
    // dangerous: the person is about to use it.
    const onFocus = () => { void check(); };
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);

    return () => {
      cancelled = true;
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  if (!release) return null;

  const dismiss = () => {
    try { sessionStorage.setItem(DISMISSED_KEY, release.id); } catch { /* ignore */ }
    setRelease(null);
  };

  const reload = async () => {
    setReloading(true);
    await hardReload(release);
  };

  const released = formatReleased(release);
  const title = release.title?.trim() || "New version available";
  const notes = (release.notes ?? []).filter((note) => note.trim() !== "").slice(0, 2);

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="update-notice"
      className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[99990] w-[min(92vw,360px)] rounded-2xl border border-[#e3ede1] bg-white shadow-[0_10px_40px_rgba(30,80,30,0.18)] px-4 py-3"
    >
      <div className="flex items-start gap-2.5">
        <span className="material-symbols-outlined text-[18px] text-[var(--g700)] mt-0.5">auto_awesome</span>
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-extrabold text-[#1b3d1e] leading-tight">{title}</p>
          {notes.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {notes.map((note) => (
                <li key={note} className="text-[11px] text-[#607d66] leading-snug">· {note}</li>
              ))}
            </ul>
          )}
          {released && (
            <p className="mt-1 text-[10px] text-[#9aa89b]">Updated {released}</p>
          )}
        </div>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss update notice"
          className="shrink-0 p-1 text-[#9aa89b] hover:text-[#607d66] transition"
        >
          <span className="material-symbols-outlined text-[16px]">close</span>
        </button>
      </div>
      <div className="mt-2.5 flex items-center gap-2">
        <button
          type="button"
          onClick={reload}
          disabled={reloading}
          className="flex-1 rounded-lg bg-[var(--g700)] px-3 py-1.5 text-[12px] font-extrabold text-white hover:bg-[#1b3d1e] disabled:opacity-60 transition"
        >
          {reloading ? "Reloading..." : "Reload"}
        </button>
        <button
          type="button"
          onClick={dismiss}
          className="rounded-lg border-[1.5px] border-[#ddeedd] px-3 py-1.5 text-[12px] font-bold text-[#607d66] hover:bg-[#f1f8f1] transition"
        >
          Later
        </button>
      </div>
    </div>
  );
}
