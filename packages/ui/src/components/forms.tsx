'use client';
import { useUiText } from './ui-text';
import {
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useId,
  useState,
} from 'react';
import { formatNaira, parseNairaToKobo } from '../money';

interface Common {
  label: string;
  hint?: string;

  error?: string;
  grow?: boolean;
}

function Wrap({
  id,
  label,
  hint,
  error,
  grow,
  children,
}: Common & { id: string; children: ReactNode }) {
  return (
    <div className={`field${grow ? ' grow' : ''}`}>
      <label htmlFor={id}>{label}</label>
      {children}
      {error ? (
        <small
          id={`${id}-d`}
          className="field-error"
          role="alert"
          style={{ color: 'var(--danger-text)' }}
        >
          {error}
        </small>
      ) : hint ? (
        <small id={`${id}-d`} className="muted">
          {hint}
        </small>
      ) : null}
    </div>
  );
}
const described = (id: string, c: Common) => ({
  'aria-invalid': c.error ? true : undefined,
  'aria-describedby': c.error || c.hint ? `${id}-d` : undefined,
});

export function TextField({
  label,
  hint,
  error,
  grow,
  ...rest
}: Common & InputHTMLAttributes<HTMLInputElement>) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const text = useUiText();
  const secret = rest.type === 'password';
  return (
    <Wrap id={id} label={label} hint={hint} error={error} grow={grow}>
      {secret ? (
        <div className="input-reveal">
          <input
            {...rest}
            id={id}
            className="input"
            type={shown ? 'text' : 'password'}
            {...described(id, { label, hint, error })}
          />
          <button
            type="button"
            className="reveal"
            aria-pressed={shown}
            aria-controls={id}
            onClick={() => setShown((v) => !v)}
          >
            {shown ? text.hide : text.show}
          </button>
        </div>
      ) : (
        <input {...rest} id={id} className="input" {...described(id, { label, hint, error })} />
      )}
    </Wrap>
  );
}

export function SelectField({
  label,
  hint,
  error,
  grow,
  children,
  ...rest
}: Common & SelectHTMLAttributes<HTMLSelectElement>) {
  const id = useId();
  return (
    <Wrap id={id} label={label} hint={hint} error={error} grow={grow}>
      <select {...rest} id={id} className="select" {...described(id, { label, hint, error })}>
        {children}
      </select>
    </Wrap>
  );
}

export function TextAreaField({
  label,
  hint,
  error,
  grow,
  ...rest
}: Common & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const id = useId();
  return (
    <Wrap id={id} label={label} hint={hint} error={error} grow={grow}>
      <textarea {...rest} id={id} className="textarea" {...described(id, { label, hint, error })} />
    </Wrap>
  );
}

export function MoneyField({
  label,
  hint,
  error,
  grow,
  value,
  ...rest
}: Common & Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const id = useId();
  const raw = typeof value === 'string' ? value.trim() : '';
  const kobo = raw ? parseNairaToKobo(raw) : null;
  const preview = kobo !== null && kobo >= 0n ? formatNaira(kobo) : null;
  const effectiveHint = preview ? (hint ? `${preview} · ${hint}` : preview) : hint;
  return (
    <Wrap id={id} label={label} hint={effectiveHint} error={error} grow={grow}>
      <div className="money-input-wrap">
        <span className="money-prefix" aria-hidden="true">
          ₦
        </span>
        <input
          {...rest}
          id={id}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={value}
          className="input money"
          {...described(id, { label, hint: effectiveHint, error })}
        />
      </div>
    </Wrap>
  );
}

/** The States a place picker offers, each with its LGAs: NIGERIA_STATES from @barakah/contracts. */
export type PlaceStates = ReadonlyArray<{ name: string; lgas: readonly string[] }>;

/**
 * A State dropdown and an LGA dropdown that lists only the chosen State's LGAs. Choosing another State clears the
 * LGA, so the pair always matches.
 */
export function PlaceFields({
  states,
  state,
  lga,
  onChange,
  required,
  disabled,
  errors,
  labels,
}: {
  states: PlaceStates;
  state: string;
  lga: string;
  onChange: (next: { state: string; lga: string }) => void;
  required?: boolean;
  disabled?: boolean;
  errors?: { state?: string; lga?: string };
  labels?: {
    state?: string;
    lga?: string;
    chooseState?: string;
    chooseLga?: string;
    stateFirst?: string;
  };
}) {
  const l = {
    state: 'State',
    lga: 'Local government area (LGA)',
    chooseState: 'Choose a state',
    chooseLga: 'Choose an LGA',
    stateFirst: 'Choose a state first',
    ...labels,
  };
  const lgas = states.find((s) => s.name === state)?.lgas ?? [];
  return (
    <>
      <SelectField
        label={l.state}
        name="state"
        value={state}
        required={required}
        disabled={disabled}
        error={errors?.state}
        onChange={(e) => onChange({ state: e.target.value, lga: '' })}
      >
        <option value="">{l.chooseState}</option>
        {states.map((s) => (
          <option key={s.name} value={s.name}>
            {s.name}
          </option>
        ))}
      </SelectField>
      <SelectField
        label={l.lga}
        name="lga"
        value={lga}
        required={required}
        disabled={disabled || !state}
        error={errors?.lga}
        onChange={(e) => onChange({ state, lga: e.target.value })}
      >
        <option value="">{state ? l.chooseLga : l.stateFirst}</option>
        {lgas.map((x) => (
          <option key={x} value={x}>
            {x}
          </option>
        ))}
      </SelectField>
    </>
  );
}
