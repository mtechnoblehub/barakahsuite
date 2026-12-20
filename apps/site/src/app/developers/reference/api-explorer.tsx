'use client';

import { useEffect, useMemo, useState } from 'react';
import { API_URL } from '@/lib/config';

interface OpenApiParam {
  name: string;
  in: 'path' | 'query' | 'header';
  required?: boolean;
  description?: string;
  schema?: Record<string, unknown>;
}

interface OpenApiOperation {
  tags?: string[];
  summary?: string;
  description?: string;
  'x-required-scope'?: string;
  parameters?: OpenApiParam[];
  requestBody?: {
    required?: boolean;
    content?: Record<string, { schema?: Record<string, unknown> }>;
  };
  responses?: Record<
    string,
    {
      description?: string;
      $ref?: string;
      content?: Record<string, { schema?: Record<string, unknown> }>;
    }
  >;
}

export interface OpenApiDoc {
  openapi: string;
  info: { title: string; version: string; description?: string };
  servers?: Array<{ url: string }>;
  tags?: Array<{ name: string; description?: string }>;
  paths?: Record<string, Record<string, OpenApiOperation>>;
  webhooks?: Record<string, Record<string, OpenApiOperation>>;
  components?: {
    schemas?: Record<string, Record<string, unknown>>;
    responses?: Record<string, { description?: string }>;
  };
}

function resolveSchema(
  schema: Record<string, unknown> | undefined,
  doc: OpenApiDoc,
  depth = 0,
): Record<string, unknown> | undefined {
  if (!schema || depth > 5) return schema;
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith('#/components/schemas/')) {
    const name = schema.$ref.slice('#/components/schemas/'.length);
    return resolveSchema(doc.components?.schemas?.[name], doc, depth + 1);
  }
  return schema;
}

function sampleFromSchema(
  schema: Record<string, unknown> | undefined,
  doc: OpenApiDoc,
  depth = 0,
): unknown {
  const s = resolveSchema(schema, doc, depth);
  if (!s || depth > 4) return {};
  if (s.example !== undefined) return s.example;
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0];
  if (s.type === 'object' || s.properties) {
    const props = (s.properties ?? {}) as Record<string, Record<string, unknown>>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(props)) {
      out[k] = sampleFromSchema(v, doc, depth + 1);
    }
    return out;
  }
  if (s.type === 'array') {
    return [sampleFromSchema(s.items as Record<string, unknown> | undefined, doc, depth + 1)];
  }
  if (s.type === 'integer' || s.type === 'number') return 0;
  if (s.type === 'boolean') return false;
  if (s.format === 'uuid') return '00000000-0000-0000-0000-000000000000';
  if (s.format === 'date') return new Date().toISOString().slice(0, 10);
  if (s.format === 'email') return 'customer@example.com';
  return 'string';
}

function OperationCard({
  method,
  path,
  op,
  doc,
  baseUrl,
  apiKey,
  isWebhook,
}: {
  method: string;
  path: string;
  op: OpenApiOperation;
  doc: OpenApiDoc;
  baseUrl: string;
  apiKey: string;
  isWebhook?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [trying, setTrying] = useState(false);
  const [paramVals, setParamVals] = useState<Record<string, string>>({});
  const reqSchema = op.requestBody?.content?.['application/json']?.schema;
  const [bodyText, setBodyText] = useState(() =>
    reqSchema ? JSON.stringify(sampleFromSchema(reqSchema, doc), null, 2) : '',
  );
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ status: number; body: string } | null>(null);

  const methodLower = method.toLowerCase();
  const params = op.parameters ?? [];

  async function execute() {
    setBusy(true);
    setResult(null);
    try {
      let resolvedPath = path;
      const qs = new URLSearchParams();
      for (const p of params) {
        const val = (paramVals[p.name] ?? '').trim();
        if (!val) continue;
        if (p.in === 'path') {
          resolvedPath = resolvedPath.replace(`{${p.name}}`, encodeURIComponent(val));
        } else if (p.in === 'query') {
          qs.set(p.name, val);
        }
      }
      const url = `${baseUrl.replace(/\/$/, '')}${resolvedPath}${qs.toString() ? `?${qs.toString()}` : ''}`;
      const headers: Record<string, string> = { accept: 'application/json' };
      if (apiKey.trim()) headers.authorization = `Bearer ${apiKey.trim()}`;
      let body: string | undefined;
      if (method.toUpperCase() !== 'GET' && bodyText.trim()) {
        headers['content-type'] = 'application/json';
        body = bodyText;
      }
      const res = await fetch(url, { method: method.toUpperCase(), headers, body });
      const text = await res.text();
      let pretty = text;
      try {
        pretty = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // leave plain text as-is
      }
      setResult({ status: res.status, body: pretty || '(empty body)' });
    } catch (err) {
      setResult({ status: 0, body: (err as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={`swagger-op swagger-op-${methodLower}${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="swagger-op-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className={`dev-method dev-${methodLower}`}>{method.toUpperCase()}</span>
        <code className="swagger-op-path">{path}</code>
        <span className="swagger-op-summary">{op.summary}</span>
        {op['x-required-scope'] && <code className="swagger-scope">{op['x-required-scope']}</code>}
        <span className="swagger-chevron" aria-hidden="true">
          {open ? '▲' : '▼'}
        </span>
      </button>

      {open && (
        <div className="swagger-op-body">
          {op.description && <p className="swagger-op-desc">{op.description}</p>}

          {!isWebhook && (
            <div className="swagger-try-bar">
              <button type="button" className="swagger-btn" onClick={() => setTrying((v) => !v)}>
                {trying ? 'Cancel' : 'Try it out'}
              </button>
            </div>
          )}

          {params.length > 0 && (
            <div className="swagger-section">
              <h4>Parameters</h4>
              <div className="dev-table-wrap">
                <table className="dev-table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>In</th>
                      <th>Type</th>
                      <th>Description</th>
                      {trying && <th>Value</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {params.map((p) => (
                      <tr key={`${p.in}-${p.name}`}>
                        <td>
                          <code>{p.name}</code>
                          {p.required && <span className="swagger-req"> *</span>}
                        </td>
                        <td>{p.in}</td>
                        <td>
                          <code>{String(p.schema?.type ?? 'string')}</code>
                        </td>
                        <td>{p.description ?? '—'}</td>
                        {trying && (
                          <td>
                            <input
                              className="swagger-input"
                              type="text"
                              placeholder={p.name}
                              value={paramVals[p.name] ?? ''}
                              onChange={(e) =>
                                setParamVals((prev) => ({ ...prev, [p.name]: e.target.value }))
                              }
                            />
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {reqSchema && (
            <div className="swagger-section">
              <h4>Request body (application/json)</h4>
              {trying ? (
                <textarea
                  className="swagger-textarea"
                  rows={10}
                  value={bodyText}
                  onChange={(e) => setBodyText(e.target.value)}
                />
              ) : (
                <pre className="swagger-pre">
                  <code>{JSON.stringify(sampleFromSchema(reqSchema, doc), null, 2)}</code>
                </pre>
              )}
            </div>
          )}

          {trying && !isWebhook && (
            <div className="swagger-exec-row">
              <button
                type="button"
                className="swagger-btn swagger-btn-primary"
                onClick={execute}
                disabled={busy}
              >
                {busy ? 'Sending…' : 'Execute'}
              </button>
              {!apiKey.trim() && (
                <span className="swagger-hint">
                  Tip: Paste a Bearer API key in the Authorize box above to test authenticated
                  calls.
                </span>
              )}
            </div>
          )}

          {result && (
            <div className="swagger-section">
              <h4>
                Live response{' '}
                <span
                  className={`swagger-status ${
                    result.status >= 200 && result.status < 300 ? 'is-ok' : 'is-err'
                  }`}
                >
                  {result.status || 'Network error'}
                </span>
              </h4>
              <pre className="swagger-pre">
                <code>{result.body}</code>
              </pre>
            </div>
          )}

          {op.responses && (
            <div className="swagger-section">
              <h4>Responses</h4>
              <div className="dev-table-wrap">
                <table className="dev-table">
                  <thead>
                    <tr>
                      <th>Code</th>
                      <th>Description</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.entries(op.responses).map(([code, r]) => {
                      let desc = r.description;
                      if (!desc && r.$ref?.startsWith('#/components/responses/')) {
                        const key = r.$ref.slice('#/components/responses/'.length);
                        desc = doc.components?.responses?.[key]?.description ?? key;
                      }
                      return (
                        <tr key={code}>
                          <td>
                            <code>{code}</code>
                          </td>
                          <td>{desc ?? '—'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ApiExplorer({
  initialDoc = null,
  specUrl: initialSpecUrl,
}: {
  initialDoc?: OpenApiDoc | null;
  specUrl?: string;
}) {
  const [doc, setDoc] = useState<OpenApiDoc | null>(initialDoc);
  const [error, setError] = useState<string | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);

  const specUrl = initialSpecUrl ?? `${API_URL}/v1/openapi.json`;

  useEffect(() => {
    if (initialDoc) return;
    let active = true;
    const targetUrl =
      specUrl.startsWith('http://localhost') &&
      typeof window !== 'undefined' &&
      !['localhost', '127.0.0.1'].includes(window.location.hostname)
        ? `https://api.${window.location.hostname.replace(/^www\./, '')}/v1/openapi.json`
        : specUrl;
    fetch(targetUrl)
      .then((r) => {
        if (!r.ok) throw new Error(`API returned ${r.status}`);
        return r.json() as Promise<OpenApiDoc>;
      })
      .then((data) => {
        if (active) setDoc(data);
      })
      .catch((err: Error) => {
        if (active) setError(err.message);
      });
    return () => {
      active = false;
    };
  }, [initialDoc, specUrl]);

  const grouped = useMemo(() => {
    if (!doc?.paths) return [];
    const byTag = new Map<string, Array<{ method: string; path: string; op: OpenApiOperation }>>();
    for (const tag of doc.tags ?? []) byTag.set(tag.name, []);
    for (const [path, methods] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(methods)) {
        const tag = op.tags?.[0] ?? 'General';
        const list = byTag.get(tag) ?? [];
        list.push({ method, path, op });
        byTag.set(tag, list);
      }
    }
    return [...byTag.entries()].filter(([, ops]) => ops.length > 0);
  }, [doc]);

  if (error) {
    return (
      <div className="swagger-error">
        <p>Could not load the OpenAPI specification from {specUrl}.</p>
        <p className="swagger-hint">{error}</p>
      </div>
    );
  }

  if (!doc) {
    return <p className="swagger-loading">Loading interactive API reference…</p>;
  }

  const baseUrl = doc.servers?.[0]?.url ?? `${API_URL}/v1`;
  const tagDescriptions = new Map((doc.tags ?? []).map((t) => [t.name, t.description]));

  return (
    <div className="swagger-wrap">
      <div className="swagger-toolbar">
        <div>
          <div className="swagger-meta">
            <strong>{doc.info.title}</strong>
            <span className="swagger-badge">v{doc.info.version}</span>
            <span className="swagger-badge">OpenAPI {doc.openapi}</span>
          </div>
          <div className="swagger-server">
            Base URL: <code>{baseUrl}</code>
          </div>
        </div>
        <div className="swagger-auth">
          <label htmlFor="swagger-api-key">Authorize (Bearer API Key)</label>
          <div className="swagger-auth-row">
            <input
              id="swagger-api-key"
              className="swagger-input"
              type={showKey ? 'text' : 'password'}
              placeholder="bk_live_..."
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              autoComplete="off"
            />
            <button type="button" className="swagger-btn" onClick={() => setShowKey((v) => !v)}>
              {showKey ? 'Hide' : 'Show'}
            </button>
            <a className="swagger-btn" href={specUrl} target="_blank" rel="noreferrer">
              Raw JSON
            </a>
          </div>
        </div>
      </div>

      {doc.info.description && <p className="swagger-intro">{doc.info.description}</p>}

      {grouped.map(([tag, ops]) => (
        <section className="swagger-group" key={tag}>
          <div className="swagger-group-head">
            <h2>{tag}</h2>
            {tagDescriptions.get(tag) && <p>{tagDescriptions.get(tag)}</p>}
          </div>
          <div className="swagger-ops">
            {ops.map((item) => (
              <OperationCard
                key={`${item.method}-${item.path}`}
                method={item.method}
                path={item.path}
                op={item.op}
                doc={doc}
                baseUrl={baseUrl}
                apiKey={apiKey}
              />
            ))}
          </div>
        </section>
      ))}

      {doc.webhooks && Object.keys(doc.webhooks).length > 0 && (
        <section className="swagger-group">
          <div className="swagger-group-head">
            <h2>Webhooks</h2>
            <p>Signed HTTP POST events sent by Barakah Suite to your webhook endpoint.</p>
          </div>
          <div className="swagger-ops">
            {Object.entries(doc.webhooks).flatMap(([event, methods]) =>
              Object.entries(methods).map(([method, op]) => (
                <OperationCard
                  key={`wh-${method}-${event}`}
                  method={method}
                  path={event}
                  op={op}
                  doc={doc}
                  baseUrl={baseUrl}
                  apiKey={apiKey}
                  isWebhook
                />
              )),
            )}
          </div>
        </section>
      )}

      {doc.components?.schemas && Object.keys(doc.components.schemas).length > 0 && (
        <section className="swagger-group">
          <div className="swagger-group-head">
            <h2>Schemas</h2>
            <p>Request and response models returned by the API.</p>
          </div>
          <div className="swagger-schemas">
            {Object.entries(doc.components.schemas).map(([name, schema]) => (
              <details key={name} className="swagger-schema">
                <summary>{name}</summary>
                <pre className="swagger-pre">
                  <code>{JSON.stringify(schema, null, 2)}</code>
                </pre>
              </details>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
