import { IconCircleCheck } from '@central-icons-react/round-filled-radius-2-stroke-2/IconCircleCheck';
import { IconExclamationTriangle } from '@central-icons-react/round-filled-radius-2-stroke-2/IconExclamationTriangle';
import { toast } from 'sonner';

type ToastTone = 'success' | 'error' | 'info';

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
  return <IconCircleCheck size={20} aria-hidden="true" className="shrink-0 text-[var(--ok)]" />;
}

function ErrorBadgeIcon() {
  return (
    <IconExclamationTriangle size={20} aria-hidden="true" className="shrink-0 text-[var(--err)]" />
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
      className="relative flex items-center justify-between gap-3 w-full min-h-[54px] px-3.5 py-2.5 rounded-[14px] bg-[var(--surface-elevated)] border border-transparent [box-shadow:var(--surface-shadow)] select-none overflow-hidden"
    >
      <div className="flex items-center gap-3 min-w-0 flex-1">
        {isError ? <ErrorBadgeIcon /> : tone === 'success' ? <SuccessBadgeIcon /> : null}
        <div className="flex flex-col gap-0.5 min-w-0">
          <div className="text-[13.5px] font-medium leading-[1.3] text-[var(--text)] truncate">
            {title}
          </div>
          {description ? (
            <div
              className={`text-[12.5px] font-normal leading-[1.35] text-[var(--muted)] break-words ${
                isError ? 'line-clamp-6' : 'line-clamp-2'
              }`}
            >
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
  /** Neutral heads-up with no badge, e.g. "Voice calls are available in the Eevee desktop app." */
  info(title: string, options: ToastOptions = {}) {
    return toast.custom(
      (id) => (
        <EeveeToast
          toastId={id}
          tone="info"
          title={title}
          description={options.description}
          action={options.action}
        />
      ),
      { id: options.id, duration: options.duration ?? 3500 },
    );
  },
};
