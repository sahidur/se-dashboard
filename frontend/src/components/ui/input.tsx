import * as React from 'react';
import { useId } from 'react';
import { cn } from '@/lib/utils';

export interface InputProps
  extends React.InputHTMLAttributes<HTMLInputElement> {
  error?: string;
  label?: string;
  hint?: string;
}

/**
 * Strips a trailing "*" from a label ("Full Name *") and reports the field
 * as required — legacy call sites marked required fields only in the label
 * text, which screen readers announce inconsistently. Keeping this here lets
 * every existing usage become programmatically required without touching
 * dozens of files.
 */
export function splitRequiredLabel(label?: string): {
  text?: string;
  isRequired: boolean;
} {
  if (!label) return { text: undefined, isRequired: false };
  const isRequired = /\s*\*\s*$/.test(label);
  return {
    text: isRequired ? label.replace(/\s*\*\s*$/, '') : label,
    isRequired,
  };
}

/** Required-marker ("*") kept visible but silenced for screen readers. */
export function RequiredMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn('ml-0.5 text-red-600', className)}
    >
      *
    </span>
  );
}

const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type, error, label, hint, id, required, ...props }, ref) => {
    const autoId = useId();
    const inputId = id ?? autoId;
    const { text: labelText, isRequired: labelRequires } = splitRequiredLabel(label);
    const isRequired = required || labelRequires;
    const errorId = error ? `${inputId}-error` : undefined;
    const hintId = hint ? `${inputId}-hint` : undefined;
    return (
      <div className="w-full">
        {label && (
          <label
            htmlFor={inputId}
            className="mb-1.5 block text-sm font-medium text-gray-700"
          >
            {labelText}
            {isRequired && <RequiredMark />}
          </label>
        )}
        <input
          type={type}
          id={inputId}
          required={isRequired || undefined}
          aria-required={isRequired || undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={
            [hintId, errorId].filter(Boolean).join(' ') || undefined
          }
          className={cn(
            'flex h-11 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm placeholder:text-gray-400 transition-all duration-150 focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-500/15 disabled:cursor-not-allowed disabled:opacity-50',
            error && 'border-red-500 focus:border-red-500 focus:ring-red-500/20',
            className,
          )}
          ref={ref}
          {...props}
        />
        {hint && (
          <p id={hintId} className="mt-1 text-xs text-gray-500">
            {hint}
          </p>
        )}
        {error && (
          <p id={errorId} role="alert" className="mt-1 text-xs text-red-600">
            {error}
          </p>
        )}
      </div>
    );
  },
);
Input.displayName = 'Input';

export { Input };
