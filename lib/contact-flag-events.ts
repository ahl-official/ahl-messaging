"use client";

// Sync flag toggles from ChatWindow → ContactList in the same frame
// (same pattern as contact-status-events).

const EVENT_NAME = "qht:contact-flag-changed";

export interface ContactFlagChangedDetail {
  contactId: string;
  is_flagged: boolean;
  flagged_at: string | null;
}

export function emitContactFlagChanged(
  detail: ContactFlagChangedDetail,
): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<ContactFlagChangedDetail>(EVENT_NAME, { detail }),
  );
}

export function subscribeContactFlagChanged(
  handler: (detail: ContactFlagChangedDetail) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  function on(e: Event) {
    const ce = e as CustomEvent<ContactFlagChangedDetail>;
    if (ce.detail && typeof ce.detail.contactId === "string") {
      handler(ce.detail);
    }
  }
  window.addEventListener(EVENT_NAME, on);
  return () => window.removeEventListener(EVENT_NAME, on);
}
