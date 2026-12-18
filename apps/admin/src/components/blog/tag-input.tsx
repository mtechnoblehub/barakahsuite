'use client';

import { Icon } from '@barakah/ui';
import { type KeyboardEvent, useId, useState } from 'react';

/**
 * A list of short values as removable chips. Enter or a comma adds what was typed; Backspace in an
 * empty box takes the last chip back for editing. Pasting "a, b, c" adds all three.
 */
export function TagInput({
  label,
  value,
  onChange,
  placeholder,
  suggestions = [],
  max = 12,
  hint,
}: {
  label: string;
  value: string[];
  onChange: (next: string[]) => void;
  placeholder?: string;
  suggestions?: string[];
  max?: number;
  hint?: string;
}) {
  const id = useId();
  const [draft, setDraft] = useState('');

  function add(raw: string) {
    const parts = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!parts.length) return;
    const seen = new Set(value.map((v) => v.toLowerCase()));
    const next = [...value];
    for (const p of parts) {
      if (next.length >= max) break;
      if (!seen.has(p.toLowerCase())) {
        next.push(p.slice(0, 60));
        seen.add(p.toLowerCase());
      }
    }
    onChange(next);
    setDraft('');
  }

  function onKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      add(draft);
    } else if (e.key === 'Backspace' && !draft && value.length) {
      e.preventDefault();
      setDraft(value[value.length - 1]!);
      onChange(value.slice(0, -1));
    }
  }

  const open = suggestions.filter(
    (s) =>
      !value.some((v) => v.toLowerCase() === s.toLowerCase()) &&
      (!draft || s.toLowerCase().includes(draft.toLowerCase())),
  );

  return (
    <div className="be-field">
      <label htmlFor={id} className="be-label">
        {label}
      </label>
      <div className="be-tags">
        {value.map((t, i) => (
          <span key={t} className="be-tag">
            {i === 0 && label.toLowerCase().includes('keyword') && (
              <span className="be-tag-flag">Focus</span>
            )}
            {t}
            <button
              type="button"
              aria-label={`Remove ${t}`}
              onClick={() => onChange(value.filter((v) => v !== t))}
            >
              <Icon name="x" size="sm" />
            </button>
          </span>
        ))}
        <input
          id={id}
          value={draft}
          onChange={(e) => {
            const v = e.target.value;
            if (v.includes(',')) add(v);
            else setDraft(v);
          }}
          onKeyDown={onKeyDown}
          onBlur={() => draft.trim() && add(draft)}
          placeholder={value.length >= max ? '' : placeholder}
          disabled={value.length >= max}
        />
      </div>
      {open.length > 0 && (
        <div className="be-suggest" aria-label={`Suggested ${label.toLowerCase()}`}>
          {open.slice(0, 6).map((s) => (
            <button key={s} type="button" onClick={() => add(s)}>
              <Icon name="plus" size="sm" />
              {s}
            </button>
          ))}
        </div>
      )}
      {hint && <p className="be-hint">{hint}</p>}
    </div>
  );
}
