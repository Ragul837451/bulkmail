import React, { useMemo, useState } from 'react';
import * as XLSX from 'xlsx';

const API = import.meta.env.VITE_API_URL || '/api';

function extractEmails(rows) {
  if (!rows.length) return [];
  const first = rows[0].map((value) => String(value ?? '').trim().toLowerCase());
  const column = first.findIndex((value) => ['email', 'e-mail', 'email address', 'mail'].includes(value));
  const index = column >= 0 ? column : 0;
  const values = column >= 0 ? rows.slice(1) : rows;
  return [...new Set(values.map((row) => String(row[index] ?? '').trim().toLowerCase()).filter(Boolean))];
}

export default function App() {
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [recipients, setRecipients] = useState([]);
  const [fileName, setFileName] = useState('');
  const [notice, setNotice] = useState(null);
  const [sending, setSending] = useState(false);
  const invalidCount = useMemo(() => recipients.filter((email) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)).length, [recipients]);

  async function handleFile(event) {
    const file = event.target.files?.[0];
    if (!file) return;
    setNotice(null);
    try {
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      const parsed = extractEmails(XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' }));
      setRecipients(parsed);
      setFileName(file.name);
      setNotice(parsed.length ? { type: 'success', text: `Loaded ${parsed.length} unique email addresses.` } : { type: 'error', text: 'No email addresses found. Use an “Email” column or put addresses in the first column.' });
    } catch {
      setNotice({ type: 'error', text: 'Could not read this spreadsheet. Upload an .xlsx, .xls, or .csv file.' });
    }
    event.target.value = '';
  }

  async function sendMail(event) {
    event.preventDefault();
    if (!subject.trim() || !body.trim() || !recipients.length || invalidCount) {
      setNotice({ type: 'error', text: 'Add a subject, message, and valid recipient list before sending.' });
      return;
    }
    setSending(true);
    setNotice(null);
    try {
      const response = await fetch(`${API}/mail/send`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject, body, recipients }),
      });
      const data = await response.json();
      if (!response.ok && !data.results) throw new Error(data.message || 'Sending failed.');
      const firstFailure = data.results?.find((result) => result.status === 'failed');
      const detail = firstFailure?.error ? ` First error: ${firstFailure.error}` : '';
      setNotice({ type: data.status === 'sent' ? 'success' : 'error', text: `${data.message}${detail}` });
    } catch (error) {
      setNotice({ type: 'error', text: error.message });
    } finally {
      setSending(false);
    }
  }

  return <main className="shell">
    <header className="topbar"><a className="brand" href="#top"><span className="brand-icon">✉</span><span>Bulk Mail</span></a></header>
    <section className="intro" id="top"><h1>Send an email</h1><p>Write your message and upload a spreadsheet of recipients.</p></section>

    <div className="layout">
      <section className="panel compose-panel">
        <div className="panel-heading"><div><h2>Message</h2></div></div>
        <form onSubmit={sendMail}>
          <label className="field-label" htmlFor="subject">SUBJECT</label>
          <input id="subject" value={subject} onChange={(event) => setSubject(event.target.value)} placeholder="A little something for you…" maxLength={180} />
          <div className="label-row"><label className="field-label" htmlFor="body">MESSAGE</label><span className="hint">Plain text email</span></div>
          <textarea id="body" value={body} onChange={(event) => setBody(event.target.value)} placeholder={'Hi there,\n\nWrite your message here…'} rows={9} />
          <div className="divider" />
          <div className="panel-heading recipients-heading"><div><h2>Recipients</h2></div><span className="count-pill">{recipients.length} {recipients.length === 1 ? 'contact' : 'contacts'}</span></div>
          <label className="upload-zone" htmlFor="file-upload"><span className="upload-icon">↑</span><span className="upload-title">{fileName || 'Drop your spreadsheet here'}</span><span className="upload-help">or <span>browse files</span> · XLSX, XLS, CSV</span><input id="file-upload" type="file" accept=".xlsx,.xls,.csv" onChange={handleFile} /></label>
          <p className="file-tip">Use a column named <code>Email</code>, or place addresses in the first column.</p>
          {recipients.length > 0 && <div className="recipient-preview"><div className="preview-title">RECIPIENT PREVIEW <span>{recipients.length} unique</span></div><div className="email-chips">{recipients.slice(0, 5).map((email) => <span className="email-chip" key={email}>{email}</span>)}{recipients.length > 5 && <span className="email-chip more">+{recipients.length - 5} more</span>}</div>{invalidCount > 0 && <p className="invalid-note">{invalidCount} invalid address{invalidCount > 1 ? 'es' : ''} found.</p>}</div>}
          {notice && <div className={`notice ${notice.type}`} role="status">{notice.type === 'success' ? '✓' : '!'} <span>{notice.text}</span></div>}
          <button className="send-button" type="submit" disabled={sending || !recipients.length || invalidCount > 0}>{sending ? <><span className="spinner" /> Sending to {recipients.length} people…</> : <>Send campaign <span>→</span></>}</button>
          <p className="send-footnote">Each recipient receives an individual email.</p>
        </form>
      </section>

    </div>
    <footer>Bulk Mail</footer>
  </main>;
}
