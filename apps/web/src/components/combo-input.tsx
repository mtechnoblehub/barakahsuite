'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

export interface ComboOption {
  value: string;
  label?: string;
  sub?: string;
}

interface ComboInputProps {
  value: string;
  onChange: (value: string) => void;
  options: ComboOption[];
  placeholder?: string;
  ariaLabel?: string;
  ariaInvalid?: boolean;
  id?: string;
  disabled?: boolean;
  maxLength?: number;
  className?: string;
}

/**
 * Mobile-safe searchable combobox that replaces HTML <datalist>.
 * Native <datalist> does not render a usable dropdown on iOS Safari and dumps options into
 * the keyboard toolbar on Android. This renders a portaled dropdown (never clipped by
 * overflow:auto tables) while still allowing any free-text value.
 */
export function ComboInput({
  value,
  onChange,
  options,
  placeholder,
  ariaLabel,
  ariaInvalid,
  id,
  disabled,
  maxLength,
  className = 'input',
}: ComboInputProps) {
  const listId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(-1);
  const [rect, setRect] = useState<{
    top: number;
    left: number;
    width: number;
    above: boolean;
  } | null>(null);

  const filtered = useMemo(() => {
    const q = value.trim().toLowerCase();
    if (!q) return options;
    // If the current text is an exact match for an option, still show all options so the user can switch easily.
    const exact = options.some((o) => o.value.trim().toLowerCase() === q);
    if (exact) return options;
    return options.filter(
      (o) =>
        o.value.toLowerCase().includes(q) ||
        (o.label && o.label.toLowerCase().includes(q)) ||
        (o.sub && o.sub.toLowerCase().includes(q)),
    );
  }, [options, value]);

  const measure = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const spaceBelow = window.innerHeight - r.bottom;
    const above = spaceBelow < 220 && r.top > spaceBelow;
    setRect({
      top: above ? r.top : r.bottom,
      left: Math.max(8, Math.min(r.left, window.innerWidth - Math.max(r.width, 220) - 8)),
      width: Math.max(r.width, 220),
      above,
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    measure();
    const onScrollOrResize = () => measure();
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [open, measure]);

  useEffect(() => {
    setActiveIdx(-1);
  }, [value, open]);

  const pick = (val: string) => {
    onChange(val);
    setOpen(false);
    inputRef.current?.focus();
  };

  const showMenu = open && !disabled && filtered.length > 0 && rect !== null;

  return (
    <div ref={wrapRef} style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={showMenu}
        aria-controls={showMenu ? listId : undefined}
        aria-label={ariaLabel}
        aria-invalid={ariaInvalid}
        className={className}
        placeholder={placeholder}
        value={value}
        disabled={disabled}
        maxLength={maxLength}
        autoComplete="off"
        style={{
          width: '100%',
          paddingInlineEnd: options.length > 0 ? 30 : undefined,
        }}
        onFocus={() => {
          if (options.length > 0) setOpen(true);
        }}
        onBlur={() => {
          // Slight delay lets touch/click selection fire first
          setTimeout(() => setOpen(false), 120);
        }}
        onChange={(e) => {
          onChange(e.target.value);
          if (options.length > 0) setOpen(true);
        }}
        onKeyDown={(e) => {
          if (!showMenu) {
            if (e.key === 'ArrowDown' && options.length > 0) {
              e.preventDefault();
              setOpen(true);
            }
            return;
          }
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActiveIdx((i) => (i + 1) % filtered.length);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActiveIdx((i) => (i <= 0 ? filtered.length - 1 : i - 1));
          } else if (e.key === 'Enter' && activeIdx >= 0 && filtered[activeIdx]) {
            e.preventDefault();
            pick(filtered[activeIdx]!.value);
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
      />
      {options.length > 0 && !disabled && (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Toggle options"
          onMouseDown={(e) => {
            e.preventDefault();
            if (open) {
              setOpen(false);
            } else {
              inputRef.current?.focus();
              setOpen(true);
            }
          }}
          style={{
            position: 'absolute',
            insetInlineEnd: 6,
            background: 'transparent',
            border: 0,
            padding: 4,
            cursor: 'pointer',
            color: 'var(--text-muted)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M6 9l6 6 6-6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      )}
      {showMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <ul
            id={listId}
            role="listbox"
            style={{
              position: 'fixed',
              left: rect.left,
              width: rect.width,
              ...(rect.above
                ? { bottom: window.innerHeight - rect.top + 4 }
                : { top: rect.top + 4 }),
              maxHeight: 240,
              overflowY: 'auto',
              WebkitOverflowScrolling: 'touch',
              margin: 0,
              padding: 4,
              listStyle: 'none',
              background: 'var(--surface, #ffffff)',
              color: 'var(--text, #0a1f3c)',
              border: '1px solid var(--border, #d8d3c5)',
              borderRadius: 10,
              boxShadow: '0 10px 30px rgba(0, 0, 0, 0.22)',
              zIndex: 2147483647,
            }}
          >
            {filtered.slice(0, 80).map((opt, idx) => {
              const selected = opt.value.trim().toLowerCase() === value.trim().toLowerCase();
              const active = idx === activeIdx;
              return (
                <li
                  key={`${opt.value}-${idx}`}
                  role="option"
                  aria-selected={selected}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(opt.value);
                  }}
                  style={{
                    padding: '10px 12px',
                    borderRadius: 7,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    fontSize: 14,
                    lineHeight: 1.3,
                    background:
                      active || selected
                        ? 'var(--surface-subtle, rgba(16,112,80,0.12))'
                        : 'transparent',
                    fontWeight: selected ? 600 : 400,
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {opt.label ?? opt.value}
                  </span>
                  {opt.sub && (
                    <span
                      style={{
                        fontSize: 12,
                        color: 'var(--text-muted, #62666d)',
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                      }}
                    >
                      {opt.sub}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>,
          wrapRef.current?.closest('dialog') ?? document.body,
        )}
    </div>
  );
}

export function ComboField({
  label,
  hint,
  error,
  ...rest
}: ComboInputProps & { label: string; hint?: string; error?: string }) {
  const fieldId = useId();
  return (
    <div className="field">
      <label htmlFor={fieldId}>{label}</label>
      <ComboInput id={fieldId} ariaInvalid={Boolean(error) || undefined} {...rest} />
      {error ? (
        <small role="alert" className="field-err">
          {error}
        </small>
      ) : hint ? (
        <small className="hint">{hint}</small>
      ) : null}
    </div>
  );
}
