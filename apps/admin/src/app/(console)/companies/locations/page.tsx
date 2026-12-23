'use client';
import { Alert, Card, EmptyState, PageHead, Skeleton } from '@barakah/ui';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { ApiError, get, qs } from '@/lib/api';

interface Place {
  place: string | null;
  businesses: number;
  paying: number;
  trialing: number;
  active30d: number;
  funding: number;
}

/**
 * Businesses grouped by where they are, for cluster-based financing: every State, then the LGAs of one State.
 * Each count opens the companies list filtered to that place.
 */
function Locations() {
  const state = useSearchParams().get('state') ?? '';
  const [places, setPlaces] = useState<Place[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setPlaces(null);
    get<{ places: Place[] }>(`/admin/companies/locations${qs({ state: state || undefined })}`)
      .then((r) => live && setPlaces(r.places))
      .catch((e: ApiError) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [state]);

  // a place's companies: a State, an LGA of the State shown, or the ones that have not said where they are
  const companiesHref = (p: string | null) =>
    `/companies${qs(
      state ? (p ? { state, lga: p } : { state: 'none' }) : p ? { state: p } : { state: 'none' },
    )}`;
  const total = places?.reduce((n, p) => n + p.businesses, 0) ?? 0;

  return (
    <>
      <PageHead
        title={state ? `Businesses in ${state}` : 'Businesses by location'}
        sub={
          state
            ? 'Each Local Government Area of the State, for cluster-based financing.'
            : 'Every State, for cluster-based financing. Open a State to see its LGAs.'
        }
        actions={
          <Link className="btn btn-secondary" href={state ? '/companies/locations' : '/companies'}>
            {state ? 'All States' : 'Companies list'}
          </Link>
        }
      />
      {error ? (
        <Alert tone="danger">{error}</Alert>
      ) : !places ? (
        <Skeleton lines={8} />
      ) : places.length === 0 ? (
        <EmptyState icon="map-pin" title="No businesses here yet" />
      ) : (
        <Card>
          <p className="muted small">
            {total} business{total === 1 ? '' : 'es'}, not counting deleted or closed ones. Paying
            means on a paid plan whose paid period is running.
          </p>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{state ? 'LGA' : 'State'}</th>
                  <th className="num">Businesses</th>
                  <th className="num">Paying</th>
                  <th className="num">On a trial</th>
                  <th className="num">Used in the last 30 days</th>
                  <th className="num">Funding applications</th>
                </tr>
              </thead>
              <tbody>
                {places.map((p) => (
                  <tr key={p.place ?? '-'}>
                    <td>
                      {p.place && !state ? (
                        <Link
                          className="link"
                          href={`/companies/locations${qs({ state: p.place })}`}
                        >
                          <strong>{p.place}</strong>
                        </Link>
                      ) : (
                        <strong>
                          {p.place ?? (state ? 'LGA not given yet' : 'Not given yet')}
                        </strong>
                      )}
                    </td>
                    <td className="num">
                      <Link className="link" href={companiesHref(p.place)}>
                        {p.businesses}
                      </Link>
                    </td>
                    <td className="num">{p.paying}</td>
                    <td className="num">{p.trialing}</td>
                    <td className="num">{p.active30d}</td>
                    <td className="num">{p.funding}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </>
  );
}

export default function LocationsPage() {
  return (
    <Suspense>
      <Locations />
    </Suspense>
  );
}
