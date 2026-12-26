import { IconCircleCheck } from '@central-icons-react/round-filled-radius-2-stroke-2/IconCircleCheck';
import { IconExclamationTriangle } from '@central-icons-react/round-filled-radius-2-stroke-2/IconExclamationTriangle';
import { toast } from 'sonner';
import { Button, IconBadge } from './Primitives.js';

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
  return (
    <IconBadge>
      <IconCircleCheck size={16} aria-hidden="true" className="text-[var(--ok)]" />
    </IconBadge>
  );
}

function ErrorBadgeIcon() {
  return (
    <IconBadge>
      <IconExclamationTriangle size={16} aria-hidden="true" className="text-[var(--err)]" />
    </IconBadge>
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
      className="relative flex items-center justify-between gap-3 w-full min-h-[56px] px-3 py-2.5 rounded-[16px] bg-[var(--surface-elevated)] border-[0.75px] border-[var(--card-border)] [box-shadow:var(--toast-shadow)] select-none overflow-hidden"
    >
      <div className="flex items-center gap-3 min-w-0 flex-1">
        {isError ? <ErrorBadgeIcon /> : tone === 'success' ? <SuccessBadgeIcon /> : null}
        <div className="flex flex-col gap-0.5 min-w-0">
          <div className="text-[13.5px] font-medium leading-[1.3] text-[var(--text)] truncate">
            {title}
          </div>
          {description ? (
            <div
              className={`text-[12px] font-normal leading-[1.35] text-[var(--muted)] break-words ${
                isError ? 'line-clamp-6' : 'line-clamp-2'
              }`}
            >
              {description}
            </div>
          ) : null}
        </div>
      </div>

      {action ? (
        <Button
          variant={isError ? 'ink' : 'default'}
          className="px-3"
          onClick={() => {
            action.onClick?.();
            toast.dismiss(toastId);
          }}
        >
          {action.label}
        </Button>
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
