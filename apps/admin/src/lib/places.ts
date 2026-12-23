'use client';
import { useEffect, useState } from 'react';
import { get } from '@/lib/api';

/** A Nigerian State and its Local Government Areas, as the API's place list gives them. */
export interface PlaceState {
  code: string;
  name: string;
  lgas: string[];
}

// the list never changes while the console is open: fetched once and shared by every picker
let cached: Promise<PlaceState[]> | null = null;
function load(): Promise<PlaceState[]> {
  cached ??= get<{ states: PlaceState[] }>('/admin/places')
    .then((r) => r.states)
    .catch((e) => {
      cached = null; // try again next time
      throw e;
    });
  return cached;
}

/** Nigeria's States with their LGAs; empty until it has loaded. */
export function usePlaces(): PlaceState[] {
  const [states, setStates] = useState<PlaceState[]>([]);
  useEffect(() => {
    let live = true;
    load()
      .then((s) => live && setStates(s))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, []);
  return states;
}

export const lgasIn = (states: PlaceState[], state: string | undefined): string[] =>
  states.find((s) => s.name === state)?.lgas ?? [];
