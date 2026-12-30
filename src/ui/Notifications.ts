export type NotificationType = 'info' | 'success' | 'warning' | 'error';

export class Notifications {
  constructor(private readonly container: HTMLElement) {}

  show(message: string, type: NotificationType = 'info', detail?: string, timeoutMs = 6000): void {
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
    if (timeoutMs > 0) {
      window.setTimeout(() => el.remove(), timeoutMs);
    }
  }
}
