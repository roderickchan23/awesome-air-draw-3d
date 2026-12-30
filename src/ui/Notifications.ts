export type NotificationType = 'info' | 'success' | 'warning' | 'error';

const MAX_VISIBLE = 3;
const DEFAULT_TIMEOUT: Record<NotificationType, number> = {
  info: 5000,
  success: 5000,
  warning: 8000,
  error: 9000
};

export class Notifications {
  constructor(private readonly container: HTMLElement) {
    this.container.setAttribute('role', 'status');
    this.container.setAttribute('aria-live', 'polite');
    this.container.setAttribute('aria-atomic', 'false');
  }

  show(message: string, type: NotificationType = 'info', detail?: string, timeoutMs?: number): void {
    // Replace an existing toast with the same title instead of stacking duplicates.
    for (const old of Array.from(this.container.children)) {
      const title = old.querySelector('.toast-title');
      if (title?.textContent === message) old.remove();
    }
    // Bound the stack so it can never cover the workspace or the primary actions.
    while (this.container.children.length >= MAX_VISIBLE) {
      this.container.firstElementChild?.remove();
    }

    const el = document.createElement('div');
    el.className = `toast toast-${type}`;
    const title = document.createElement('div');
    title.className = 'toast-title';
    title.textContent = message;
    el.appendChild(title);
    if (detail) {
      const body = document.createElement('div');
      body.className = 'toast-detail';
      body.textContent = detail;
      el.appendChild(body);
    }
    const close = document.createElement('button');
    close.className = 'toast-close';
    close.textContent = '×';
    close.setAttribute('aria-label', '关闭通知');
    close.onclick = () => el.remove();
    el.appendChild(close);
    this.container.appendChild(el);

    const ms = timeoutMs === undefined ? DEFAULT_TIMEOUT[type] : (timeoutMs === 0 ? DEFAULT_TIMEOUT.error : timeoutMs);
    if (ms > 0) window.setTimeout(() => el.remove(), ms);
  }
}
