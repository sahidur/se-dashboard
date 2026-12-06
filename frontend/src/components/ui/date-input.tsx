'use client';

import { useId, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { RequiredMark, splitRequiredLabel } from '@/components/ui/input';

export interface DateInputProps {
  label?: string;
  id?: string;
  /** ISO date (yyyy-mm-dd) or '' */
  value: string;
  /** Called with an ISO date (yyyy-mm-dd) or '' */
  onChange: (iso: string) => void;
  min?: string;
  max?: string;
  disabled?: boolean;
  error?: string;
  required?: boolean;
  className?: string;
  placeholder?: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** Keystroke mask: 26082026 -> 26-08-2026 */
const maskDmy = (raw: string) => {
  const digits = raw.replace(/\D/g, '').slice(0, 8);
  let out = digits.slice(0, 2);
  if (digits.length > 2) out += `-${digits.slice(2, 4)}`;
  if (digits.length > 4) out += `-${digits.slice(4, 8)}`;
  return out;
};

/** DD-MM-YYYY -> ISO yyyy-mm-dd, or null when not a real calendar date. */
const parseDmy = (text: string): string | null => {
  const m = text.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (!m) return null;
  const [, dd, mm, yyyy] = m;
  const day = Number(dd);
  const month = Number(mm);
  const year = Number(yyyy);
  const d = new Date(year, month - 1, day);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
  return `${yyyy}-${mm}-${dd}`;
};

const isoToDmy = (iso: string) => {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
};

/**
 * Date field that always displays DD-MM-YYYY regardless of the browser
 * locale — a native <input type="date"> renders mm/dd/yyyy on US-locale
 * browsers and its display format cannot be overridden. The visible text
 * input takes masked keyboard entry; the calendar icon on the right opens
 * the native picker. The value passed up stays ISO yyyy-mm-dd, so forms and
 * the API are unaffected.
 */
export function DateInput({
  label,
  id,
  value,
  onChange,
  min,
  max,
  disabled,
  error,
  required,
  className,
  placeholder = 'DD-MM-YYYY',
}: DateInputProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const { text: labelText, isRequired: labelRequires } = splitRequiredLabel(label);
  const isRequired = required || labelRequires;
  const errorId = error ? `${inputId}-error` : undefined;
  const [text, setText] = useState(() => isoToDmy(value));
  const [prevValue, setPrevValue] = useState(value);
  const nativeRef = useRef<HTMLInputElement>(null);

  // External value changes (form reset, cleared state) re-sync the text —
  // adjusted during render per the React "derive state from props" pattern.
  if (prevValue !== value) {
    setPrevValue(value);
    setText(isoToDmy(value));
  }

  const commit = () => {
    if (text === '') {
      if (value !== '') onChange('');
      return;
    }
    const iso = parseDmy(text);
    // Revert on anything that is not a real date or outside min/max — a
    // typo must never silently become a different date.
    if (iso && (!min || iso >= min) && (!max || iso <= max)) {
      if (iso !== value) onChange(iso);
      setText(isoToDmy(iso));
    } else {
      setText(isoToDmy(value));
    }
  };

  const openPicker = () => {
    const el = nativeRef.current;
    if (!el) return;
    if (typeof el.showPicker === 'function') {
      try {
        el.showPicker();
        return;
      } catch {
        // fall through to focus (older browsers / no transient activation)
      }
    }
    el.focus();
  };

  return (
    <div className="w-full">
      {label && (
        <label htmlFor={inputId} className="mb-1.5 block text-sm font-medium text-gray-700">
          {labelText}
          {isRequired && <RequiredMark />}
        </label>
      )}
      <div className="relative">
        <input
          type="text"
          id={inputId}
          inputMode="numeric"
          autoComplete="off"
          required={isRequired || undefined}
          aria-required={isRequired || undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={errorId}
          value={text}
          onChange={(e) => setText(maskDmy(e.target.value))}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              commit();
              (e.target as HTMLInputElement).blur();
            }
          }}
          placeholder={placeholder}
          disabled={disabled}
          className={cn(
            'flex h-11 w-full rounded-lg border border-gray-300 bg-white py-2 pl-3 pr-9 text-sm placeholder:text-gray-400 transition-all duration-150 focus:border-brand-500 focus:outline-none focus:ring-4 focus:ring-brand-500/15 disabled:cursor-not-allowed disabled:opacity-50',
            error && 'border-red-500 focus:border-red-500 focus:ring-red-500/20',
            className,
          )}
        />
        <input
          ref={nativeRef}
          type="date"
          tabIndex={-1}
          aria-hidden="true"
          value={value}
          min={min}
          max={max}
          onChange={(e) => onChange(e.target.value)}
          className="pointer-events-none absolute right-1 top-1/2 h-8 w-8 -translate-y-1/2 opacity-0"
        />
        <button
          type="button"
          tabIndex={-1}
          aria-label="Open calendar"
          onClick={openPicker}
          className="absolute right-1 top-1/2 flex h-11 w-11 -translate-y-1/2 items-center justify-center rounded-lg text-gray-400 hover:text-gray-600"
        >
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
            <rect width="18" height="18" x="3" y="4" rx="2" />
            <path d="M16 2v4M8 2v4M3 10h18" />
          </svg>
        </button>
      </div>
      {error && (
        <p id={errorId} role="alert" className="mt-1 text-xs text-red-600">
          {error}
        </p>
      )}
    </div>
  );
}
