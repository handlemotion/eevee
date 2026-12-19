import { toast } from 'sonner';

type ToastTone = 'success' | 'error';

export interface ToastOptions {
  description?: string;
  action?: {
    label: string;
    onClick?: () => void;
  };
  id?: string | number;
  duration?: number;
}

function SuccessBadgeIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <path
        d="M10.48 2.63a2.25 2.25 0 0 1 3.04 0l.95.88a2.25 2.25 0 0 0 1.66.6l1.3-.08a2.25 2.25 0 0 1 2.38 2.38l-.08 1.3c-.04.62.18 1.22.6 1.66l.88.95a2.25 2.25 0 0 1 0 3.04l-.88.95a2.25 2.25 0 0 0-.6 1.66l.08 1.3a2.25 2.25 0 0 1-2.38 2.38l-1.3-.08a2.25 2.25 0 0 0-1.66.6l-.95.88a2.25 2.25 0 0 1-3.04 0l-.95-.88a2.25 2.25 0 0 0-1.66-.6l-1.3.08a2.25 2.25 0 0 1-2.38-2.38l.08-1.3a2.25 2.25 0 0 0-.6-1.66l-.88-.95a2.25 2.25 0 0 1 0-3.04l.88-.95a2.25 2.25 0 0 0 .6-1.66l-.08-1.3a2.25 2.25 0 0 1 2.38-2.38l1.3.08c.62.04 1.22-.18 1.66-.6l.95-.88Z"
        fill="#53e64c"
      />
      <path
        d="M8.75 12.25 10.9 14.4 15.5 9.8"
        stroke="#121213"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ErrorBadgeIcon() {
  return (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <path
        d="M10.27 4.24c.77-1.33 2.69-1.33 3.46 0l7.52 13.02c.77 1.33-.19 3-1.73 3H4.48c-1.54 0-2.5-1.67-1.73-3L10.27 4.24Z"
        fill="#f85c54"
      />
      <path
        d="M12 9.25v4.25"
        stroke="#121213"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <circle cx="12" cy="16.5" r="1.1" fill="#121213" />
    </svg>
  );
}

function EeveeToast({
  toastId,
  tone,
  title,
  description,
  action,
}: {
  toastId: string | number;
  tone: ToastTone;
  title: string;
  description?: string;
  action?: ToastOptions['action'];
}) {
  const isError = tone === 'error';

  return (
    <div
      role={isError ? 'alert' : 'status'}
      className="relative flex items-center justify-between gap-3 w-[min(420px,calc(100vw-32px))] min-h-[54px] px-3.5 py-2.5 rounded-[14px] bg-[var(--surface-elevated)] border border-transparent [box-shadow:var(--surface-shadow)] select-none overflow-hidden"
    >
      <div className="flex items-center gap-3 min-w-0 flex-1">
        {isError ? <ErrorBadgeIcon /> : <SuccessBadgeIcon />}
        <div className="flex flex-col gap-0.5 min-w-0">
          <div className="text-[13.5px] font-medium leading-[1.3] text-[var(--text)] truncate">
            {title}
          </div>
          {description ? (
            <div className="text-[12.5px] font-normal leading-[1.35] text-[var(--muted)] line-clamp-2">
              {description}
            </div>
          ) : null}
        </div>
      </div>

      {action ? (
        <button
          type="button"
          onClick={() => {
            action.onClick?.();
            toast.dismiss(toastId);
          }}
          className={`inline-flex items-center justify-center h-[28px] px-3 rounded-[8px] text-[12.5px] font-medium leading-none whitespace-nowrap cursor-pointer shrink-0 transition-[background-color,transform,opacity] duration-150 ease-out active:scale-[0.97] ${
            isError
              ? 'bg-[var(--ink)] text-[var(--bg)] border-0 hover:opacity-90'
              : 'bg-[var(--btn-bg)] text-[var(--text)] border border-[var(--card-border)] hover:bg-[var(--btn-hover)]'
          }`}
        >
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

export const notify = {
  success(title: string, options: ToastOptions = {}) {
    return toast.custom(
      (id) => (
        <EeveeToast
          toastId={id}
          tone="success"
          title={title}
          description={options.description}
          action={options.action}
        />
      ),
      { id: options.id, duration: options.duration ?? 3500 },
    );
  },
  error(title: string, options: ToastOptions = {}) {
    return toast.custom(
      (id) => (
        <EeveeToast
          toastId={id}
          tone="error"
          title={title}
          description={options.description}
          action={options.action}
        />
      ),
      { id: options.id, duration: options.duration ?? 5000 },
    );
  },
};
