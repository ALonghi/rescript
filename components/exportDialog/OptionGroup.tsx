"use client";

/**
 * A labelled row of mutually exclusive choices (a radio group drawn as a
 * segmented control), used by the export dialog's option rows.
 */
export default function OptionGroup<T extends string>({
  label,
  value,
  options,
  columns,
  disabled,
  onChange,
}: {
  label: string;
  value: T;
  options: { value: T; label: string; hint?: string }[];
  /** Cap columns so longer lists wrap instead of crushing labels. */
  columns?: number;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const cols = Math.min(columns ?? options.length, options.length);
  return (
    <div>
      <p className="mb-2 text-[11px] font-medium tracking-wide text-zinc-400 dark:text-zinc-500">
        {label}
      </p>
      <div
        className="grid gap-0.5 rounded-lg bg-zinc-100 p-0.5 dark:bg-zinc-800"
        style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
        role="radiogroup"
        aria-label={label}
      >
        {options.map((opt) => {
          const selected = value === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              onClick={() => onChange(opt.value)}
              className={`flex min-h-8 flex-col items-center justify-center rounded-md px-1 py-1.5 text-xs font-medium transition disabled:opacity-40 ${
                selected
                  ? "bg-white text-zinc-900 shadow-sm dark:bg-zinc-700 dark:text-zinc-50"
                  : "text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
              }`}
            >
              <span className="leading-tight">{opt.label}</span>
              {opt.hint && (
                <span
                  className={`text-[10px] font-normal leading-tight ${
                    selected
                      ? "text-zinc-400 dark:text-zinc-300"
                      : "text-zinc-400 dark:text-zinc-500"
                  }`}
                >
                  {opt.hint}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
