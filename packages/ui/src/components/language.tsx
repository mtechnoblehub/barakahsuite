'use client';
import { Icon } from './icon';

export interface LanguageOption {
  value: string;
  /** the language named in itself: "English", "Hausa" */
  label: string;
}

/**
 * A header button that moves to the next language: with two languages it names the one you would switch to.
 * label is the translated word for "Language", read before the current choice by screen readers.
 */
export function LanguageToggle({
  value,
  options,
  onChange,
  label,
  disabled,
  className,
}: {
  value: string;
  options: readonly LanguageOption[];
  onChange: (next: string) => void;
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  const at = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const next = options[(at + 1) % options.length];
  if (!next || options.length < 2) return null;
  // three or more languages: a short list showing the current one, so any language is one choice away
  if (options.length > 2)
    return (
      <span
        className={['theme-toggle', 'lang-toggle', 'lang-select', className]
          .filter(Boolean)
          .join(' ')}
      >
        <Icon name="globe" size="sm" />
        <select
          aria-label={label}
          value={options[at]?.value ?? value}
          disabled={disabled}
          onChange={(e) => onChange(e.target.value)}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value} lang={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <Icon name="chevron-down" size="sm" />
      </span>
    );
  return (
    <button
      type="button"
      className={['theme-toggle', 'lang-toggle', className].filter(Boolean).join(' ')}
      aria-label={`${label}: ${options[at]?.label ?? value}. ${next.label}`}
      lang={next.value}
      disabled={disabled}
      onClick={() => onChange(next.value)}
    >
      <Icon name="globe" size="sm" />
      <span>{next.label}</span>
    </button>
  );
}

/** a segmented choice of language, for menus and settings, laid out like the appearance picker */
export function LanguagePicker({
  value,
  options,
  onChange,
  label,
  disabled,
}: {
  value: string;
  options: readonly LanguageOption[];
  onChange: (next: string) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <div className="theme-pick" role="group" aria-label={label}>
      <span className="muted small">{label}</span>
      <div className="segmented">
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            lang={o.value}
            aria-pressed={value === o.value}
            disabled={disabled}
            onClick={() => value !== o.value && onChange(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}
