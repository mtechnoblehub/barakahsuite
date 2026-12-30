'use client';
import { useId, useRef } from 'react';

function toggleSign(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '-';
  if (trimmed === '-') return '';
  if (trimmed.startsWith('-')) return trimmed.slice(1);
  if (trimmed.startsWith('+')) return `-${trimmed.slice(1)}`;
  return `-${trimmed}`;
}

export interface SignedInputProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
  ariaInvalid?: boolean;
}

/**
 * Signed numeric input designed for phones (especially iOS Safari, whose `inputMode="decimal"`
 * keypad has no minus key). Uses a standard keyboard that always permits `-` AND provides a
 * one-tap `+/-` sign toggle button right beside the field.
 */
export function SignedInput({
  id,
  value,
  onChange,
  ariaLabel,
  placeholder,
  required,
  disabled,
  ariaInvalid,
}: SignedInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const isNegative = value.trim().startsWith('-');

  return (
    <div className="signed-input-wrap">
      <button
        type="button"
        className={`signed-toggle${isNegative ? ' is-negative' : ''}`}
        aria-label={isNegative ? 'Switch to positive number' : 'Switch to negative number'}
        aria-pressed={isNegative}
        disabled={disabled}
        onClick={() => {
          onChange(toggleSign(value));
          inputRef.current?.focus();
        }}
      >
        {isNegative ? '−' : '+'}
      </button>
      <input
        ref={inputRef}
        id={id}
        type="text"
        inputMode="text"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        className="input"
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid || undefined}
        placeholder={placeholder}
        value={value}
        required={required}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

export function SignedTextField({
  label,
  value,
  onChange,
  hint,
  error,
  placeholder,
  required,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hint?: string;
  error?: string;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>
        {label}
        {required ? ' *' : ''}
      </label>
      <SignedInput
        id={id}
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        required={required}
        disabled={disabled}
        ariaInvalid={Boolean(error)}
      />
      {error ? (
        <span className="field-error" role="alert">
          {error}
        </span>
      ) : hint ? (
        <span className="field-hint">{hint}</span>
      ) : null}
    </div>
  );
}
