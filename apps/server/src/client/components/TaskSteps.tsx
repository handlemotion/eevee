import type { TaskStep } from '@eevee/shared';

/** A task's to-do list, for the dark task preview. Once the task stops, no step is still in progress. */
export function TaskSteps({ steps, active }: { steps: TaskStep[]; active: boolean }) {
  return (
    <ol className="m-0 flex list-none flex-col gap-2 p-0">
      {steps.map((step, idx) => (
        <li
          key={`${idx}-${step.content}`}
          className="flex items-start gap-2.5 text-[13px] leading-[1.35]"
        >
          {step.status === 'completed' ? (
            <svg
              aria-hidden="true"
              className="mt-[1.5px] size-3.5 shrink-0 text-[#30d158]"
              viewBox="0 0 16 16"
              fill="none"
            >
              <circle cx="8" cy="8" r="7" fill="currentColor" />
              <path
                d="M5.1 8.2L7.1 10.2L11 6.1"
                stroke="#ffffff"
                strokeWidth="1.65"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : active && step.status === 'in_progress' ? (
            <span
              aria-hidden="true"
              className="mt-[4.5px] ml-[3px] mr-[3px] size-2 shrink-0 rounded-full bg-[#ff9f0a] shadow-[0_0_6px_rgba(255,159,10,0.7)]"
            />
          ) : (
            <svg
              aria-hidden="true"
              className="mt-[1.5px] size-3.5 shrink-0 text-white/30"
              viewBox="0 0 16 16"
              fill="none"
            >
              <circle
                cx="8"
                cy="8"
                r="5.5"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeDasharray="2.4 2.2"
              />
            </svg>
          )}
          <span
            className={
              active && step.status === 'in_progress'
                ? 'font-medium text-white/95'
                : step.status === 'completed'
                  ? 'text-white/55'
                  : 'text-white/45'
            }
          >
            {step.content}
          </span>
        </li>
      ))}
    </ol>
  );
}
