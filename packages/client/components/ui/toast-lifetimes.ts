import type { ToastType } from './ToastProvider';

// Quiet toasts auto-dismiss in 4s; error toasts in 12s (role=alert, aria-live=assertive).
export const TOAST_QUIET_DISMISS_MS = 4000;
export const TOAST_ERROR_DISMISS_MS = 12000;

export function toastAutoDismissMs(type: ToastType): number {
  return type === 'error' ? TOAST_ERROR_DISMISS_MS : TOAST_QUIET_DISMISS_MS;
}

export function toastRole(type: ToastType): 'alert' | 'status' {
  return type === 'error' ? 'alert' : 'status';
}

export function toastAriaLive(type: ToastType): 'assertive' | 'polite' {
  return type === 'error' ? 'assertive' : 'polite';
}

// Only error toasts enter the reviewable notification journal.
export function toastIsReviewable(type: ToastType): boolean {
  return type === 'error';
}
