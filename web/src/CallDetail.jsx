import React, { useEffect } from 'react';
import { TreeSection } from './JsonTree.jsx';
import BodyView, { tryParseJson } from './BodyView.jsx';

/**
 * Modal overlay showing one recorded call in full: meta line plus
 * expandable trees for headers, query params and the body. The body shows
 * a parsed-JSON tree when the payload is JSON (Tree ⇄ Raw toggle) and raw
 * text otherwise. All data comes from the row the list API already loaded.
 */

function hasKeys(o) {
  return o && typeof o === 'object' && Object.keys(o).length > 0;
}

export default function CallDetail({ row, onClose }) {
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const body = row.body || {};
  // Text bodies store raw; binary payloads store base64 in rawB64 (src/raw-body.js).
  const raw = typeof body.raw === 'string' ? body.raw : typeof body.rawB64 === 'string' ? body.rawB64 : '';
  const parsed = body.json !== null && body.json !== undefined ? body.json : tryParseJson(raw);
  const formViews = { ...(hasKeys(body.url) ? body.url : {}), ...(hasKeys(body.post) ? body.post : {}) };
  const statusCls = `status s${String(row.status).startsWith('2') ? '2' : String(row.status).startsWith('4') ? '4' : '5'}`;

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true">
        <div className="modal-head">
          <span className="modal-title">
            call <code>#{row.id}</code>
          </span>
          <button className="modal-close" onClick={onClose} title="close (Esc)">✕</button>
        </div>

        <div className="meta-grid">
          <span>webhook <b>{row.webhook}</b></span>
          <span>method <b>{row.method}</b></span>
          <span>path <b>{row.path}</b></span>
          <span>status <b className={statusCls}>{row.status}</b></span>
          <span>auth <b>{row.auth}</b></span>
          <span>ms <b>{row.durationMs ?? '—'}</b></span>
          <span>at <b title={row.createdAt}>{new Date(row.createdAt).toLocaleString()}</b></span>
          {row.replayedFromId != null && <span>replay of <b>#{row.replayedFromId}</b></span>}
        </div>

        <TreeSection title={`headers (${row.headers ? Object.keys(row.headers).length : 0})`} value={row.headers || {}} hint="auth values are redacted at rest" />

        {hasKeys(row.query) && <TreeSection title={`query params (${Object.keys(row.query).length})`} value={row.query} />}

        <BodyView title="body" raw={raw} parsed={parsed} />

        {hasKeys(formViews) && <TreeSection title={`form fields (${Object.keys(formViews).length})`} value={formViews} />}
      </div>
    </div>
  );
}
